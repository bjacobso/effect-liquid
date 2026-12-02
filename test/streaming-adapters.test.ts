import { Context, Data, Deferred, Effect, Layer, Ref, Result, Stream } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import { toNodeReadable, toNodeReadableEffect } from "../src/node.js";
import * as Render from "../src/Render.js";
import * as StreamAdapter from "../src/StreamAdapter.js";
import * as Loader from "../src/TemplateLoader.js";

class BoomError extends Data.TaggedError("BoomError")<{ readonly at: number }> {}
class TagPrefix extends Context.Service<TagPrefix, string>()("test/TagPrefix") {}

describe("pull-driven renderStream", () => {
  it("evaluates only as many loop iterations as the consumer pulls via Stream.take", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "count", {
      run: (value) =>
        Effect.sync(() => {
          evaluations++;
          return `[${value}]`;
        }),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..10000) %}{{ i | count }}{% endfor %}"),
    );
    const chunks = await Effect.runPromise(
      Stream.runCollect(Liquid.renderStream(doc, {}, registry).pipe(Stream.take(3))).pipe(
        Effect.provide(Liquid.layer),
      ),
    );
    expect(Array.from(chunks)).toEqual(["[1]", "[2]", "[3]"]);
    expect(evaluations).toBe(3);
  });

  it("pulls strictly on demand via Stream.toPull without pre-evaluating upstream", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "step", {
      run: (value) =>
        Effect.sync(() => {
          evaluations++;
          return `item-${value}`;
        }),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..500) %}{{ i | step }}{% endfor %}"),
    );
    const observed = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(Liquid.renderStream(doc, {}, registry));
          const before = evaluations;
          const first = yield* pull;
          const afterFirst = evaluations;
          const second = yield* pull;
          const afterSecond = evaluations;
          return {
            before,
            first: Array.from(first),
            afterFirst,
            second: Array.from(second),
            afterSecond,
          };
        }),
      ).pipe(Effect.provide(Liquid.layer)),
    );
    expect(observed).toEqual({
      before: 0,
      first: ["item-1"],
      afterFirst: 1,
      second: ["item-2"],
      afterSecond: 2,
    });
  });

  it("matches buffered render output across loops, captures, partials, and layouts", async () => {
    const templates = {
      base: "<main>{% block body %}default{% endblock %}</main>",
      item: "<li>{{ value }}</li>",
    };
    const source =
      '{% layout "base" %}{% block body %}{% capture intro %}Hi {{ name }}:{% endcapture %}{{ intro }}<ul>{% for x in items %}{% render "item", value: x %}{% endfor %}</ul>{% endblock %}';
    const services = Layer.merge(Render.layer(), Loader.memory(templates));
    const doc = await Effect.runPromise(Liquid.parse(source));
    const context = { name: "Ada", items: ["a", "b", "c"] };

    const [buffered, streamed] = await Effect.runPromise(
      Effect.all([
        Liquid.render(doc, context),
        Stream.runCollect(Liquid.renderStream(doc, context)).pipe(
          Effect.map((c) => Array.from(c).join("")),
        ),
      ]).pipe(Effect.provide(services)),
    );
    expect(streamed).toBe(buffered);
    expect(streamed).toBe("<main>Hi Ada:<ul><li>a</li><li>b</li><li>c</li></ul></main>");
  });

  it("preserves late-failure semantics after earlier chunks have already been emitted", async () => {
    const registry = Filter.add(Builtins.registry, "fail_on_3", {
      run: (value) =>
        value === 3 ? Effect.fail(new BoomError({ at: 3 })) : Effect.succeed(`${value},`),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..5) %}{{ i | fail_on_3 }}{% endfor %}"),
    );
    const seen: string[] = [];
    const result = await Effect.runPromise(
      Effect.result(
        Stream.runForEach(Liquid.renderStream(doc, {}, registry), (chunk) =>
          Effect.sync(() => {
            seen.push(chunk);
          }),
        ),
      ).pipe(Effect.provide(Liquid.layer)),
    );
    expect(seen).toEqual(["1,", "2,"]);
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("FilterFailure");
      if (result.failure._tag === "FilterFailure") {
        expect(result.failure.cause).toEqual(new BoomError({ at: 3 }));
      }
    }
  });
});

describe("bounded buffering for capture and layout", () => {
  it("bounds capture via maxCaptureBytes before evaluating remaining loop iterations", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "chunk10", {
      run: () =>
        Effect.sync(() => {
          evaluations++;
          return "0123456789";
        }),
    });
    const doc = await Effect.runPromise(
      Liquid.parse(
        "{% capture buf %}{% for i in (1..1000) %}{{ i | chunk10 }}{% endfor %}{% endcapture %}{{ buf }}",
      ),
    );
    const result = await Effect.runPromise(
      Effect.result(Liquid.render(doc, {}, registry)).pipe(
        Effect.provide(Layer.merge(Render.layer({ maxCaptureBytes: 25 }), Loader.memory({}))),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result)) {
      expect(result.failure._tag).toBe("RenderError");
      if (result.failure._tag === "RenderError") {
        expect(result.failure.code).toBe("ResourceLimitExceeded");
        expect(result.failure.message).toContain("Capture buffer limit");
      }
    }
    // 2 chunks = 20 bytes (ok), 3rd chunk = 30 bytes > 25 -> fails on 3rd iteration without running 4..1000
    expect(evaluations).toBe(3);
  });

  it("bounds capture against maxOutputBytes when maxCaptureBytes is unset without double-counting", async () => {
    const doc = await Effect.runPromise(
      Liquid.parse("{% capture x %}0123456789{% endcapture %}{{ x }}"),
    );
    // 10 bytes captured + 10 bytes emitted fits within maxOutputBytes: 12 (no double counting)
    const ok = await Effect.runPromise(
      Liquid.render(doc).pipe(
        Effect.provide(Layer.merge(Render.layer({ maxOutputBytes: 12 }), Loader.memory({}))),
      ),
    );
    expect(ok).toBe("0123456789");

    // 10 bytes captured exceeds maxOutputBytes: 8
    const fail = await Effect.runPromise(
      Effect.result(Liquid.render(doc)).pipe(
        Effect.provide(Layer.merge(Render.layer({ maxOutputBytes: 8 }), Loader.memory({}))),
      ),
    );
    expect(Result.isFailure(fail)).toBe(true);
    if (Result.isFailure(fail) && fail.failure._tag === "RenderError") {
      expect(fail.failure.code).toBe("ResourceLimitExceeded");
    }
  });

  it("bounds layout body and block.super buffering cleanly before excessive allocation", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "chunk10", {
      run: () =>
        Effect.sync(() => {
          evaluations++;
          return "abcdefghij";
        }),
    });
    const templates = {
      base: "HEADER{% block %}fallback{% endblock %}FOOTER",
      superBase:
        "{% block title %}{% for i in (1..100) %}{{ i | chunk10 }}{% endfor %}{% endblock %}",
    };

    // Layout implicit body exceeds maxCaptureBytes
    const layoutDoc = await Effect.runPromise(
      Liquid.parse('{% layout "base" %}{% for i in (1..1000) %}{{ i | chunk10 }}{% endfor %}'),
    );
    const layoutResult = await Effect.runPromise(
      Effect.result(Liquid.render(layoutDoc, {}, registry)).pipe(
        Effect.provide(
          Layer.merge(Render.layer({ maxCaptureBytes: 25 }), Loader.memory(templates)),
        ),
      ),
    );
    expect(Result.isFailure(layoutResult)).toBe(true);
    if (Result.isFailure(layoutResult) && layoutResult.failure._tag === "RenderError") {
      expect(layoutResult.failure.code).toBe("ResourceLimitExceeded");
      expect(layoutResult.failure.message).toContain("Layout buffer limit");
    }
    expect(evaluations).toBe(3);

    // Block super capture exceeds maxCaptureBytes
    evaluations = 0;
    const superDoc = await Effect.runPromise(
      Liquid.parse('{% layout "superBase" %}{% block title %}{{ block.super }}{% endblock %}'),
    );
    const superResult = await Effect.runPromise(
      Effect.result(Liquid.render(superDoc, {}, registry)).pipe(
        Effect.provide(
          Layer.merge(Render.layer({ maxCaptureBytes: 25 }), Loader.memory(templates)),
        ),
      ),
    );
    expect(Result.isFailure(superResult)).toBe(true);
    if (Result.isFailure(superResult) && superResult.failure._tag === "RenderError") {
      expect(superResult.failure.code).toBe("ResourceLimitExceeded");
      expect(superResult.failure.message).toContain("Layout buffer limit");
    }
    expect(evaluations).toBe(3);
  });

  it("rejects invalid maxCaptureBytes configuration", async () => {
    const doc = await Effect.runPromise(Liquid.parse("hi"));
    const result = await Effect.runPromise(
      Effect.result(Liquid.render(doc)).pipe(
        Effect.provide(Layer.merge(Render.layer({ maxCaptureBytes: 0 }), Loader.memory({}))),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result) && result.failure._tag === "RenderError") {
      expect(result.failure.code).toBe("InvalidOperation");
      expect(result.failure.message).toContain("maxCaptureBytes");
    }
  });
});

describe("Web ReadableStream adapters", () => {
  it("reads string chunks and UTF-8 bytes with exact output and strict pull backpressure", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "tag", {
      run: (value) =>
        Effect.sync(() => {
          evaluations++;
          return `😀${value}`;
        }),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..100) %}{{ i | tag }}{% endfor %}"),
    );

    // String ReadableStream with strict zero-prefetch pull
    const stringStream = StreamAdapter.toReadableStream(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
    );
    expect(evaluations).toBe(0);
    const reader = stringStream.getReader();
    const first = await reader.read();
    expect(first).toEqual({ done: false, value: "😀1" });
    expect(evaluations).toBe(1);
    const second = await reader.read();
    expect(second).toEqual({ done: false, value: "😀2" });
    expect(evaluations).toBe(2);
    await reader.cancel();
    expect(evaluations).toBe(2);

    // Byte ReadableStream full decode
    const shortDoc = await Effect.runPromise(Liquid.parse("Hello, 😀 {{ name }}!"));
    const byteStream = StreamAdapter.toByteReadableStream(
      Liquid.renderStream(shortDoc, { name: "世界" }).pipe(Stream.provide(Liquid.layer)),
    );
    const byteReader = byteStream.getReader();
    const chunks: Uint8Array[] = [];
    while (true) {
      const next = await byteReader.read();
      if (next.done) break;
      expect(next.value).toBeInstanceOf(Uint8Array);
      chunks.push(next.value);
    }
    const decoder = new TextDecoder();
    const decoded =
      chunks.map((c) => decoder.decode(c, { stream: true })).join("") + decoder.decode();
    expect(decoded).toBe("Hello, 😀 世界!");
  });

  it("propagates typed Effect failures to Web ReadableStream readers", async () => {
    const registry = Filter.add(Builtins.registry, "boom", {
      run: (value) =>
        value === 2 ? Effect.fail(new BoomError({ at: 2 })) : Effect.succeed(`v${value}`),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..4) %}{{ i | boom }}{% endfor %}"),
    );
    const webStream = Liquid.toReadableStream(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
    );
    const reader = webStream.getReader();
    expect(await reader.read()).toEqual({ done: false, value: "v1" });
    await expect(reader.read()).rejects.toMatchObject({
      _tag: "FilterFailure",
      name: "boom",
      cause: new BoomError({ at: 2 }),
    });
  });

  it("interrupts in-flight Effect fibers and runs finalizers on reader.cancel()", async () => {
    const started = await Effect.runPromise(Deferred.make<void>());
    const released = await Effect.runPromise(Ref.make(false));
    const registry = Filter.add(Builtins.registry, "hang", {
      run: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Ref.set(released, true)),
        ),
    });
    const doc = await Effect.runPromise(Liquid.parse("prefix-{{ 1 | hang }}"));
    const webStream = Liquid.toReadableStream(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
    );
    const reader = webStream.getReader();
    expect(await reader.read()).toEqual({ done: false, value: "prefix-" });

    const pendingRead = reader.read();
    await Effect.runPromise(Deferred.await(started));
    await reader.cancel("stop");
    await pendingRead;

    expect(await Effect.runPromise(Ref.get(released))).toBe(true);
  });

  it("captures Effect services automatically with toReadableStreamEffect", async () => {
    const registry = Filter.add(Builtins.registry, "with_prefix", {
      run: (value) => Effect.map(TagPrefix, (prefix) => `${prefix}:${value}`),
    });
    const doc = await Effect.runPromise(Liquid.parse('{{ "ok" | with_prefix }}'));
    const webStream = await Effect.runPromise(
      Liquid.toReadableStreamEffect(Liquid.renderStream(doc, {}, registry)).pipe(
        Effect.provide(Liquid.layer),
        Effect.provideService(TagPrefix, "svc"),
      ),
    );
    const reader = webStream.getReader();
    expect(await reader.read()).toEqual({ done: false, value: "svc:ok" });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });
});

describe("Node Readable adapter", () => {
  it("streams UTF-8 strings and raw Buffers matching render()", async () => {
    const doc = await Effect.runPromise(Liquid.parse("Hello, 😀 {{ name }}!"));
    const textReadable = toNodeReadable(
      Liquid.renderStream(doc, { name: "Node" }).pipe(Stream.provide(Liquid.layer)),
    );
    let text = "";
    for await (const chunk of textReadable) {
      expect(typeof chunk).toBe("string");
      text += chunk;
    }
    expect(text).toBe("Hello, 😀 Node!");

    const bufferReadable = toNodeReadable(
      Liquid.renderStream(doc, { name: "Buf" }).pipe(Stream.provide(Liquid.layer)),
      { encoding: null },
    );
    const buffers: Buffer[] = [];
    for await (const chunk of bufferReadable) {
      expect(Buffer.isBuffer(chunk)).toBe(true);
      buffers.push(chunk as Buffer);
    }
    expect(Buffer.concat(buffers).toString("utf8")).toBe("Hello, 😀 Buf!");
  });

  it("applies backpressure and stops upstream evaluation when paused/destroyed", async () => {
    let evaluations = 0;
    const registry = Filter.add(Builtins.registry, "pad", {
      run: (value) =>
        Effect.sync(() => {
          evaluations++;
          return `${String(value).padStart(16, "0")}`;
        }),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..1000) %}{{ i | pad }}{% endfor %}"),
    );
    const readable = toNodeReadable(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
      { highWaterMark: 16 },
    );

    const firstChunk = await new Promise<string>((resolve, reject) => {
      readable.once("data", (chunk: string) => {
        readable.pause();
        resolve(chunk);
      });
      readable.once("error", reject);
    });
    expect(firstChunk).toBe("0000000000000001");
    // Give the event loop a tick to verify upstream is paused by backpressure
    await new Promise((r) => setTimeout(r, 25));
    expect(evaluations).toBeLessThan(10);

    await new Promise<void>((resolve) => {
      readable.once("close", resolve);
      readable.destroy();
    });
    const countAfterDestroy = evaluations;
    await new Promise((r) => setTimeout(r, 25));
    expect(evaluations).toBe(countAfterDestroy);
  });

  it("propagates typed Effect failures to Node Readable consumers", async () => {
    const registry = Filter.add(Builtins.registry, "boom", {
      run: (value) =>
        value === 2 ? Effect.fail(new BoomError({ at: 2 })) : Effect.succeed(`n${value}`),
    });
    const doc = await Effect.runPromise(
      Liquid.parse("{% for i in (1..4) %}{{ i | boom }}{% endfor %}"),
    );
    const readable = toNodeReadable(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
    );
    const seen: string[] = [];
    let caught: unknown;
    try {
      for await (const chunk of readable) {
        seen.push(chunk as string);
      }
    } catch (err) {
      caught = err;
    }
    expect(seen).toEqual(["n1"]);
    expect(caught).toMatchObject({
      _tag: "FilterFailure",
      name: "boom",
      cause: new BoomError({ at: 2 }),
    });
  });

  it("interrupts in-flight Effect fibers and runs finalizers on stream.destroy()", async () => {
    const started = await Effect.runPromise(Deferred.make<void>());
    const released = await Effect.runPromise(Ref.make(false));
    const registry = Filter.add(Builtins.registry, "hang", {
      run: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Ref.set(released, true)),
        ),
    });
    const doc = await Effect.runPromise(Liquid.parse("{{ 1 | hang }}"));
    const readable = toNodeReadable(
      Liquid.renderStream(doc, {}, registry).pipe(Stream.provide(Liquid.layer)),
    );
    // Kick off reading
    readable.resume();
    await Effect.runPromise(Deferred.await(started));

    await new Promise<void>((resolve) => {
      readable.once("close", resolve);
      readable.destroy();
    });

    expect(await Effect.runPromise(Ref.get(released))).toBe(true);
  });

  it("captures Effect services automatically with toNodeReadableEffect", async () => {
    const registry = Filter.add(Builtins.registry, "with_prefix", {
      run: (value) => Effect.map(TagPrefix, (prefix) => `${prefix}:${value}`),
    });
    const doc = await Effect.runPromise(Liquid.parse('{{ "node" | with_prefix }}'));
    const readable = await Effect.runPromise(
      toNodeReadableEffect(Liquid.renderStream(doc, {}, registry)).pipe(
        Effect.provide(Liquid.layer),
        Effect.provideService(TagPrefix, "svc"),
      ),
    );
    let output = "";
    for await (const chunk of readable) {
      output += chunk;
    }
    expect(output).toBe("svc:node");
  });
});

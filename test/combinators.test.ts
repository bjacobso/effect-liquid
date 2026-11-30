import { Context, Data, Effect, pipe, type Runtime, Stream } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Root from "../src/index.js";
import * as Liquid from "../src/Liquid.js";
import { toNodeReadable, toNodeReadableEffect } from "../src/node.js";
import * as StreamAdapter from "../src/StreamAdapter.js";
import * as Tag from "../src/Tag.js";
import * as Type from "../src/Type.js";

class PrefixService extends Context.Tag("test/PrefixService")<PrefixService, string>() {}
class SuffixService extends Context.Tag("test/SuffixService")<SuffixService, string>() {}
class CustomFilterError extends Data.TaggedError("CustomFilterError")<{
  readonly reason: string;
}> {}

async function readAllWebStrings(stream: ReadableStream<string>): Promise<string[]> {
  const reader = stream.getReader();
  const out: string[] = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    out.push(next.value);
  }
  return out;
}

async function readAllWebBytes(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    out += decoder.decode(next.value, { stream: true });
  }
  return out + decoder.decode();
}

describe("Filter Pipeable & Function.dual combinators", () => {
  it("supports Filter.empty.pipe(Filter.add(...), Filter.merge(...)) with E/R union tracking", async () => {
    const other = Filter.empty.pipe(
      Filter.add("suffix", {
        run: (v) => Effect.map(SuffixService, (s) => `${v}${s}`),
      }),
    );

    const combined = Filter.empty.pipe(
      Filter.merge(Builtins.registry),
      Filter.add("prefix", {
        run: (v) =>
          v === "bad"
            ? Effect.fail(new CustomFilterError({ reason: "bad input" }))
            : Effect.map(PrefixService, (p) => `${p}${v}`),
      }),
      Filter.merge(other),
    );

    // Original registries remain untouched
    expect(Filter.empty.filters.size).toBe(0);
    expect(other.filters.has("prefix")).toBe(false);
    expect(combined.filters.has("upcase")).toBe(true);
    expect(combined.filters.has("prefix")).toBe(true);
    expect(combined.filters.has("suffix")).toBe(true);

    // Direct .pipe(...) on Builtins.registry
    const directFromBuiltins = Builtins.registry.pipe(
      Filter.add("prefix", {
        run: (v) => Effect.map(PrefixService, (p) => `${p}${v}`),
      }),
      Filter.merge(other),
    );
    expect(directFromBuiltins.filters.has("upcase")).toBe(true);
    expect(directFromBuiltins.filters.has("prefix")).toBe(true);
    expect(directFromBuiltins.filters.has("suffix")).toBe(true);
    expect(Builtins.registry.filters.has("prefix")).toBe(false);

    const output = await Effect.runPromise(
      Liquid.parse("{{ name | upcase | prefix | suffix }}").pipe(
        Effect.flatMap(Liquid.render({ name: "ada" }, combined)),
        Effect.provide(Liquid.layer),
        Effect.provideService(PrefixService, "["),
        Effect.provideService(SuffixService, "]"),
      ),
    );
    expect(output).toBe("[ADA]");
  });

  it("supports data-first Filter.add and Filter.merge with right-hand override", () => {
    const first = Filter.add(Filter.empty, "fmt", {
      run: (v) => Effect.succeed(`first:${v}`),
    });
    const second = Filter.add(Filter.empty, "fmt", {
      run: (v) => Effect.succeed(`second:${v}`),
    });
    const merged = Filter.merge(first, second);
    expect(merged.filters.get("fmt")).toBe(second.filters.get("fmt"));
  });
});

describe("Type Function.dual combinators", () => {
  it("supports assignable and equals in data-first and data-last pipe styles", () => {
    const litAda = Type.literal("ada");
    const recFull = Type.record({ name: Type.string, age: Type.number });
    const recNarrow = Type.record({ name: Type.string });

    // Data-first
    expect(Type.assignable(litAda, Type.string)).toBe(true);
    expect(Type.assignable(Type.string, litAda)).toBe(false);
    expect(Type.assignable(recFull, recNarrow)).toBe(true);
    expect(Type.equals(Type.string, Type.string)).toBe(true);
    expect(Type.equals(Type.string, Type.number)).toBe(false);
    expect(Type.equals(undefined, undefined)).toBe(true);
    expect(Type.equals(Type.string, undefined)).toBe(false);

    // Data-last
    expect(pipe(litAda, Type.assignable(Type.string))).toBe(true);
    expect(pipe(Type.string, Type.assignable(litAda))).toBe(false);
    expect(pipe(recFull, Type.assignable(recNarrow))).toBe(true);
    expect(pipe(Type.string, Type.equals(Type.string))).toBe(true);
    expect(pipe(Type.string, Type.equals(Type.number))).toBe(false);
    expect(pipe(undefined, Type.equals(undefined))).toBe(true);
    expect(pipe(Type.string, Type.equals(undefined))).toBe(false);

    // Unused internal helper is no longer exported
    expect("widenLiteral" in Type).toBe(false);
  });
});

describe("StreamAdapter & node Function.dual combinators and shared PullDriver", () => {
  it("supports data-last piping for Web ReadableStream adapters and skips empty chunks consistently", async () => {
    const source = Stream.fromIterable(["", "hello", "", " ", "world", ""]);

    // Data-last toReadableStream (with and without options)
    const webChunks = await readAllWebStrings(source.pipe(StreamAdapter.toReadableStream()));
    expect(webChunks).toEqual(["hello", " ", "world"]);

    const webChunksWithOpts = await readAllWebStrings(
      source.pipe(StreamAdapter.toReadableStream({ highWaterMark: 1 })),
    );
    expect(webChunksWithOpts).toEqual(["hello", " ", "world"]);

    // Data-last toByteReadableStream
    const webBytes = await readAllWebBytes(source.pipe(StreamAdapter.toByteReadableStream()));
    expect(webBytes).toBe("hello world");

    // Data-last toReadableStreamEffect & toByteReadableStreamEffect with Effect service
    const serviceStream = Stream.fromEffect(Effect.map(PrefixService, (p) => `${p}:ok`));
    const effStringStream = await Effect.runPromise(
      serviceStream.pipe(
        StreamAdapter.toReadableStreamEffect({ highWaterMark: 0 }),
        Effect.provideService(PrefixService, "web"),
      ),
    );
    expect(await readAllWebStrings(effStringStream)).toEqual(["web:ok"]);

    const effByteStream = await Effect.runPromise(
      serviceStream.pipe(
        StreamAdapter.toByteReadableStreamEffect(),
        Effect.provideService(PrefixService, "bytes"),
      ),
    );
    expect(await readAllWebBytes(effByteStream)).toBe("bytes:ok");

    // Data-last with explicit Runtime
    const customRuntime = await Effect.runPromise(
      Effect.runtime<PrefixService>().pipe(Effect.provideService(PrefixService, "rt")),
    );
    expect(
      await readAllWebStrings(
        serviceStream.pipe(StreamAdapter.toReadableStream({ runtime: customRuntime })),
      ),
    ).toEqual(["rt:ok"]);
  });

  it("supports data-last piping for Node Readable adapters", async () => {
    const source = Stream.fromIterable(["", "alpha", "", "beta"]);

    // Data-last toNodeReadable (default utf8 string)
    const readable = source.pipe(toNodeReadable());
    const parts: string[] = [];
    for await (const chunk of readable) {
      expect(typeof chunk).toBe("string");
      parts.push(chunk as string);
    }
    expect(parts.join("")).toBe("alphabeta");

    // Data-last toNodeReadable with encoding: null (raw Buffer)
    const bufReadable = source.pipe(toNodeReadable({ encoding: null, highWaterMark: 64 }));
    const buffers: Buffer[] = [];
    for await (const chunk of bufReadable) {
      expect(Buffer.isBuffer(chunk)).toBe(true);
      buffers.push(chunk as Buffer);
    }
    expect(Buffer.concat(buffers).toString("utf8")).toBe("alphabeta");

    // Data-last toNodeReadableEffect with service
    const serviceStream = Stream.fromEffect(Effect.map(PrefixService, (p) => `${p}:node`));
    const effReadable = await Effect.runPromise(
      serviceStream.pipe(
        toNodeReadableEffect({ encoding: "utf8" }),
        Effect.provideService(PrefixService, "svc"),
      ),
    );
    let text = "";
    for await (const chunk of effReadable) {
      text += chunk;
    }
    expect(text).toBe("svc:node");

    // Data-last with explicit Runtime
    const customRuntime: Runtime.Runtime<PrefixService> = await Effect.runPromise(
      Effect.runtime<PrefixService>().pipe(Effect.provideService(PrefixService, "rt")),
    );
    const rtReadable = serviceStream.pipe(toNodeReadable({ runtime: customRuntime }));
    let rtText = "";
    for await (const chunk of rtReadable) {
      rtText += chunk;
    }
    expect(rtText).toBe("rt:node");
  });
});

describe("Liquid Function.dual pipeable wrappers", () => {
  it("supports data-first and data-last render, renderStream, analyze, and check", async () => {
    const template = "Hello, {{ user.name | upcase }}!";
    const contract = Type.record({ user: Type.record({ name: Type.string }) });

    // Pipeable analyze
    const analysis = await Effect.runPromise(
      Liquid.parse(template).pipe(Effect.flatMap(Liquid.analyze())),
    );
    expect(analysis.externalRoots).toEqual(["user"]);

    // Passing Liquid.analyze directly as unary callback also works
    const analysisUnary = await Effect.runPromise(
      Liquid.parse(template).pipe(Effect.flatMap(Liquid.analyze)),
    );
    expect(analysisUnary.externalRoots).toEqual(["user"]);

    // Pipeable check
    const checkResult = await Effect.runPromise(
      Liquid.parse(template).pipe(Effect.flatMap(Liquid.check(contract))),
    );
    expect(checkResult.passed).toBe(true);

    // Pipeable render
    const rendered = await Effect.runPromise(
      Liquid.parse(template).pipe(
        Effect.flatMap(Liquid.render({ user: { name: "Ada" } })),
        Effect.provide(Liquid.layer),
      ),
    );
    expect(rendered).toBe("Hello, ADA!");

    // Pipeable renderStream -> toReadableStreamEffect
    const webStream = await Effect.runPromise(
      Liquid.parse(template).pipe(
        Effect.map(Liquid.renderStream({ user: { name: "Ada" } })),
        Stream.unwrap,
        StreamAdapter.toReadableStreamEffect(),
        Effect.provide(Liquid.layer),
      ),
    );
    expect((await readAllWebStrings(webStream)).join("")).toBe("Hello, ADA!");

    // Pipeable render with custom tag (undefined registry + tags)
    const tags = Tag.add(
      Tag.empty,
      "shout",
      Tag.inline({
        run: (ctx) => Effect.succeed(ctx.rawArgs.trim().toUpperCase()),
      }),
    );
    const tagRendered = await Effect.runPromise(
      Liquid.parse("{% shout hello %}", { tags }).pipe(
        Effect.flatMap(Liquid.render({}, undefined, tags)),
        Effect.provide(Liquid.layer),
      ),
    );
    expect(tagRendered).toBe("HELLO");
  });
});

describe("Effect-style root barrel (src/index.ts)", () => {
  it("exports all top-level Liquid helpers and all consistent module namespaces", async () => {
    // Namespaces
    const namespaces = {
      Analyze: Root.Analyze,
      Ast: Root.Ast,
      Binding: Root.Binding,
      Builtins: Root.Builtins,
      Check: Root.Check,
      CheckProject: Root.CheckProject,
      Diagnostic: Root.Diagnostic,
      Filter: Root.Filter,
      Lexer: Root.Lexer,
      Liquid: Root.Liquid,
      Parser: Root.Parser,
      Project: Root.Project,
      Render: Root.Render,
      Schema: Root.Schema,
      Source: Root.Source,
      StreamAdapter: Root.StreamAdapter,
      Tag: Root.Tag,
      TemplateLoader: Root.TemplateLoader,
      Type: Root.Type,
      TypedLiquid: Root.TypedLiquid,
      Value: Root.Value,
    };

    for (const [name, ns] of Object.entries(namespaces)) {
      expect(typeof ns, `namespace ${name}`).toBe("object");
    }

    // TemplateCacheService and cacheLayer are accessible via TemplateLoader, Liquid, and root barrel
    expect(Root.TemplateCacheService).toBe(Root.TemplateLoader.TemplateCacheService);
    expect(Root.cacheLayer).toBe(Root.TemplateLoader.cacheLayer);
    expect(Root.Liquid.TemplateCacheService).toBe(Root.TemplateLoader.TemplateCacheService);
    expect(Root.Liquid.cacheLayer).toBe(Root.TemplateLoader.cacheLayer);

    // End-to-end pipeline using only root barrel imports
    const filters = Root.Builtins.registry.pipe(
      Root.Filter.add("bang", {
        run: (v) => Effect.succeed(`${v}!`),
        signature: { input: "any", output: "string", minArgs: 0, maxArgs: 0 },
      }),
    );
    const contract = Root.Type.record({ name: Root.Type.string });
    const doc = await Effect.runPromise(Root.parse("Hi {{ name | bang }}"));
    const checked = await Effect.runPromise(Root.check(doc, contract, {}, filters));
    expect(checked.passed).toBe(true);

    const rendered = await Effect.runPromise(
      Root.render(doc, { name: "World" }, filters).pipe(Effect.provide(Root.layer)),
    );
    expect(rendered).toBe("Hi World!");
  });
});

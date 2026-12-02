import { Context, Data, Deferred, Effect, Result, Fiber, Layer, Stream } from "effect";
import { describe, expect, it } from "vitest";
import type { CustomTagNode } from "../src/Ast.js";
import * as Binding from "../src/Binding.js";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Tag from "../src/Tag.js";
import * as TemplateLoader from "../src/TemplateLoader.js";
import * as T from "../src/Type.js";

class GreetingError extends Data.TaggedError("GreetingError")<{
  readonly reason: string;
}> {}

class PermissionError extends Data.TaggedError("PermissionError")<{
  readonly role: string;
}> {}

class FilterBoomError extends Data.TaggedError("FilterBoomError")<{
  readonly detail: string;
}> {}

class Translator extends Context.Service<
  Translator,
  { readonly translate: (key: string) => Effect.Effect<string> }
>()("test/Translator") {}

class FeatureFlags extends Context.Service<
  FeatureFlags,
  { readonly isEnabled: (flag: string) => Effect.Effect<boolean> }
>()("test/FeatureFlags") {}

describe("custom tags", () => {
  describe("registry operations", () => {
    it("supports empty, add, lookup, and merge without mutating existing registries", () => {
      const a = Tag.inline({ run: () => Effect.succeed("a") });
      const b = Tag.block({ run: (ctx) => ctx.renderBody() });

      const r1 = Tag.add(Tag.empty, "alpha", a);
      const r2 = Tag.add(Tag.empty, "beta", b);
      const merged = Tag.merge(r1, r2);

      expect(Tag.lookup(Tag.empty, "alpha")).toBeUndefined();
      expect(Tag.lookup(r1, "alpha")).toBe(a);
      expect(Tag.lookup(r1, "beta")).toBeUndefined();
      expect(Tag.lookup(merged, "alpha")).toBe(a);
      expect(Tag.lookup(merged, "beta")).toBe(b);
      expect(Liquid.Tag.empty.tags.size).toBe(0);
    });
  });

  describe("parsing and AST", () => {
    it("parses registered inline and block tags with accurate spans and rejects unregistered tags", async () => {
      const tags = Tag.add(
        Tag.add(Tag.empty, "badge", Tag.inline({ run: () => Effect.succeed("") })),
        "card",
        Tag.block({ run: (ctx) => ctx.renderBody() }),
      );

      const source =
        '{% badge "new", size: 2 %}{% card title: user.name %}Hi {{ user.name }}{% endcard %}';
      const doc = await Effect.runPromise(Liquid.parse(source, { tags }));
      expect(doc.body).toHaveLength(2);

      const inlineNode = doc.body[0] as CustomTagNode;
      expect(inlineNode._tag).toBe("CustomTag");
      expect(inlineNode.name).toBe("badge");
      expect(inlineNode.kind).toBe("inline");
      expect(inlineNode.rawArgs).toBe('"new", size: 2');
      expect(source.slice(inlineNode.span.start, inlineNode.span.end)).toBe(
        '{% badge "new", size: 2 %}',
      );
      expect(source.slice(inlineNode.argsSpan.start, inlineNode.argsSpan.end)).toBe(
        '"new", size: 2',
      );
      expect(inlineNode.body).toBeUndefined();

      const blockNode = doc.body[1] as CustomTagNode;
      expect(blockNode._tag).toBe("CustomTag");
      expect(blockNode.name).toBe("card");
      expect(blockNode.kind).toBe("block");
      expect(blockNode.rawArgs).toBe("title: user.name");
      expect(source.slice(blockNode.span.start, blockNode.span.end)).toBe(
        "{% card title: user.name %}Hi {{ user.name }}{% endcard %}",
      );
      expect(blockNode.body).toHaveLength(2);

      // Unregistered tags must still fail as syntax errors
      const unknownNoTags = await Effect.runPromise(Effect.result(Liquid.parse("{% badge %}")));
      expect(Result.isFailure(unknownNoTags)).toBe(true);
      if (Result.isFailure(unknownNoTags)) {
        expect(unknownNoTags.failure._tag).toBe("ParseError");
        expect(unknownNoTags.failure.message).toContain("Unsupported tag 'badge'");
      }

      const unknownWithRegistry = await Effect.runPromise(
        Effect.result(Liquid.parse("{% mystery %}", { tags })),
      );
      expect(Result.isFailure(unknownWithRegistry)).toBe(true);
      if (Result.isFailure(unknownWithRegistry)) {
        expect(unknownWithRegistry.failure._tag).toBe("ParseError");
        expect(unknownWithRegistry.failure.message).toContain("Unsupported tag 'mystery'");
      }

      // Unclosed custom block tag fails with ParseError
      const unclosed = await Effect.runPromise(
        Effect.result(Liquid.parse("{% card %}hello", { tags })),
      );
      expect(Result.isFailure(unclosed)).toBe(true);
      if (Result.isFailure(unclosed)) {
        expect(unclosed.failure._tag).toBe("ParseError");
        expect(unclosed.failure.message).toContain("Expected endcard");
      }
    });
  });

  describe("runtime execution (inline & block)", () => {
    it("executes inline tags with evaluated args, rawArgs, scope, set, evaluate, and config", async () => {
      const tags = Tag.add(
        Tag.add(
          Tag.add(
            Tag.empty,
            "greet",
            Tag.inline({
              run: (ctx) =>
                Effect.succeed(
                  `${ctx.named.prefix ?? "Hello"}, ${ctx.args[0]}! (strict=${ctx.config.strictFilters})`,
                ),
            }),
          ),
          "set_double",
          Tag.inline({
            run: (ctx) =>
              Effect.gen(function* () {
                const target = String(ctx.args[0]);
                const val = yield* ctx.evaluate(ctx.rawArgs.split(",")[1]!.trim());
                ctx.set(target, Number(val) * 2);
              }),
          }),
        ),
        "raw_note",
        Tag.inline({
          rawArgsOnly: true,
          run: (ctx) => Effect.succeed(`[note:${ctx.rawArgs}:${ctx.get("who")}]`),
        }),
      );

      const template =
        '{% greet user.name | upcase, prefix: "Hi" %} | {% set_double "n", base %}{{ n }} | {% raw_note a = b + c %}';
      const output = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template, { tags });
          return yield* Liquid.render(
            doc,
            { user: { name: "ada" }, base: 21, who: "dev" },
            undefined,
            tags,
          );
        }).pipe(Effect.provide(Liquid.layer)),
      );

      expect(output).toBe("Hi, ADA! (strict=true) | 42 | [note:a = b + c:dev]");
    });

    it("executes nested block tags with local scope isolation and works inside {% liquid %} and partials", async () => {
      const tags = Tag.add(
        Tag.add(
          Tag.empty,
          "box",
          Tag.block({
            run: (ctx) =>
              Effect.gen(function* () {
                const label = ctx.named.label ?? ctx.args[0] ?? "box";
                const inner = yield* ctx.renderBody({ box_label: label });
                return `<${label}>${inner}</${label}>`;
              }),
          }),
        ),
        "shout",
        Tag.inline({
          run: (ctx) => Effect.succeed(String(ctx.args[0] ?? "").toUpperCase()),
        }),
      );

      const template = [
        '{% box "outer" %}{{ box_label }}:{% box label: "inner" %}{{ box_label }}{% endbox %}:{{ box_label }}{% endbox %}',
        "|after:{{ box_label }}|",
        '{% liquid\n  shout "ok"\n%}',
        '|{% render "snippet" %}',
      ].join("");

      const services = Layer.merge(
        Render.layer(),
        TemplateLoader.memory({ snippet: '{% box "p" %}{% shout "hi" %}{% endbox %}' }),
      );

      const output = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template, { tags });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(Effect.provide(services)),
      );

      expect(output).toBe("<outer>outer:<inner>inner</inner>:outer</outer>|after:|OK|<p>HI</p>");
    });

    it("fails with RenderError(UnknownTag) if a parsed custom tag is missing at render time", async () => {
      const tags = Tag.add(
        Tag.empty,
        "only_at_parse",
        Tag.inline({ run: () => Effect.succeed("ok") }),
      );
      const result = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% only_at_parse %}", { tags });
            return yield* Liquid.render(doc, {});
          }).pipe(Effect.provide(Liquid.layer)),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("RenderError");
        if (result.failure._tag === "RenderError") {
          expect(result.failure.code).toBe("UnknownTag");
        }
      }
    });
  });

  describe("typed Effect errors (E) and service requirements (R)", () => {
    it("preserves typed TagFailure<E> errors alongside custom filter errors", async () => {
      const filters = Filter.add(Builtins.registry, "fail_filter", {
        run: () => Effect.fail(new FilterBoomError({ detail: "boom" })),
      });
      const tags = Tag.merge(
        Tag.add(
          Tag.empty,
          "checked_greet",
          Tag.inline({
            run: (ctx) =>
              ctx.args[0] === ""
                ? Effect.fail(new GreetingError({ reason: "empty name" }))
                : Effect.succeed(`Hi ${ctx.args[0]}`),
          }),
        ),
        Tag.add(
          Tag.empty,
          "require_admin",
          Tag.block({
            run: (ctx) =>
              ctx.get("role") === "admin"
                ? ctx.renderBody()
                : Effect.fail(new PermissionError({ role: String(ctx.get("role") ?? "guest") })),
          }),
        ),
      );

      const renderEffect = Effect.gen(function* () {
        const doc = yield* Liquid.parse('{% checked_greet "" %}', { tags });
        return yield* Liquid.render(doc, { role: "guest" }, filters, tags);
      });

      // Compile-time verification of typed error channel propagation
      type RenderErr = Effect.Error<typeof renderEffect>;
      type TagCause = Extract<RenderErr, { readonly _tag: "TagFailure" }>["cause"];
      type FilterCause = Extract<RenderErr, { readonly _tag: "FilterFailure" }>["cause"];
      const _checkTagError: TagCause = new GreetingError({ reason: "check" });
      const _checkPermError: TagCause = new PermissionError({ role: "guest" });
      const _checkFilterError: FilterCause = new FilterBoomError({ detail: "check" });
      expect(_checkTagError._tag).toBe("GreetingError");
      expect(_checkPermError._tag).toBe("PermissionError");
      expect(_checkFilterError._tag).toBe("FilterBoomError");

      const result = await Effect.runPromise(
        Effect.result(renderEffect.pipe(Effect.provide(Liquid.layer))),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure._tag).toBe("TagFailure");
        if (result.failure._tag === "TagFailure") {
          expect(result.failure.name).toBe("checked_greet");
          expect(result.failure.cause).toEqual(new GreetingError({ reason: "empty name" }));
        }
      }

      // Block tag error
      const blockResult = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% require_admin %}secret{% endrequire_admin %}", {
              tags,
            });
            return yield* Liquid.render(doc, { role: "viewer" }, filters, tags);
          }).pipe(Effect.provide(Liquid.layer)),
        ),
      );
      expect(Result.isFailure(blockResult)).toBe(true);
      if (Result.isFailure(blockResult) && blockResult.failure._tag === "TagFailure") {
        expect(blockResult.failure.name).toBe("require_admin");
        expect(blockResult.failure.cause).toEqual(new PermissionError({ role: "viewer" }));
      }
    });

    it("propagates Effect Context.Tag service requirements (R) at compile time and runtime", async () => {
      const tags = Tag.merge(
        Tag.add(
          Tag.empty,
          "t",
          Tag.inline({
            run: (ctx) =>
              Effect.gen(function* () {
                const translator = yield* Translator;
                return yield* translator.translate(String(ctx.args[0] ?? ""));
              }),
          }),
        ),
        Tag.add(
          Tag.empty,
          "feature",
          Tag.block({
            run: (ctx) =>
              Effect.gen(function* () {
                const flags = yield* FeatureFlags;
                const enabled = yield* flags.isEnabled(String(ctx.args[0] ?? ""));
                return enabled ? yield* ctx.renderBody() : "";
              }),
          }),
        ),
      );

      const program = Effect.gen(function* () {
        const doc = yield* Liquid.parse(
          '{% feature "banner" %}{% t "welcome" %}{% endfeature %}{% feature "hidden" %}NO{% endfeature %}',
          { tags },
        );
        return yield* Liquid.render(doc, {}, undefined, tags);
      });

      // Compile-time check: program requires Translator and FeatureFlags in R
      type RequiredServices = Effect.Services<typeof program>;
      const _requiresTranslator: Translator extends RequiredServices ? true : false = true;
      const _requiresFlags: FeatureFlags extends RequiredServices ? true : false = true;
      expect(_requiresTranslator).toBe(true);
      expect(_requiresFlags).toBe(true);

      const appLayer = Layer.mergeAll(
        Liquid.layer,
        Layer.succeed(Translator, {
          translate: (key) => Effect.succeed(key === "welcome" ? "Bonjour!" : key),
        }),
        Layer.succeed(FeatureFlags, {
          isEnabled: (flag) => Effect.succeed(flag === "banner"),
        }),
      );

      const output = await Effect.runPromise(program.pipe(Effect.provide(appLayer)));
      expect(output).toBe("Bonjour!");
    });
  });

  describe("streaming equivalence and output budgets", () => {
    it("produces identical output between render and renderStream", async () => {
      const tags = Tag.add(
        Tag.add(
          Tag.empty,
          "tag_a",
          Tag.inline({ run: (ctx) => Effect.succeed(`[${ctx.args[0]}]`) }),
        ),
        "wrap",
        Tag.block({
          run: (ctx) => Effect.map(ctx.renderBody(), (inner) => `(${inner})`),
        }),
      );

      const template = 'start-{% tag_a "x" %}-{% wrap %}mid-{% tag_a name %}{% endwrap %}-end';
      const [rendered, streamed] = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template, { tags });
          const full = yield* Liquid.render(doc, { name: "y" }, undefined, tags);
          const chunks = yield* Stream.runCollect(
            Liquid.renderStream(doc, { name: "y" }, undefined, tags),
          );
          return [full, Array.from(chunks).join("")] as const;
        }).pipe(Effect.provide(Liquid.layer)),
      );

      expect(rendered).toBe("start-[x]-(mid-[y])-end");
      expect(streamed).toBe(rendered);
    });

    it("enforces maxOutputBytes on custom tag output and nested renderBody", async () => {
      const tags = Tag.add(
        Tag.add(Tag.empty, "big", Tag.inline({ run: () => Effect.succeed("a".repeat(64)) })),
        "wrap",
        Tag.block({ run: (ctx) => ctx.renderBody() }),
      );

      const limitedLayer = Layer.merge(
        Render.layer({ maxOutputBytes: 32 }),
        TemplateLoader.memory(),
      );

      const inlineFail = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% big %}", { tags });
            return yield* Liquid.render(doc, {}, undefined, tags);
          }).pipe(Effect.provide(limitedLayer)),
        ),
      );
      expect(Result.isFailure(inlineFail)).toBe(true);
      if (Result.isFailure(inlineFail)) {
        expect(inlineFail.failure._tag).toBe("RenderError");
        if (inlineFail.failure._tag === "RenderError") {
          expect(inlineFail.failure.code).toBe("ResourceLimitExceeded");
        }
      }

      // Inner body exceeding maxOutputBytes propagates as exact RenderError (not wrapped in TagFailure)
      const blockFail = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% wrap %}{% big %}{% endwrap %}", { tags });
            return yield* Liquid.render(doc, {}, undefined, tags);
          }).pipe(Effect.provide(limitedLayer)),
        ),
      );
      expect(Result.isFailure(blockFail)).toBe(true);
      if (Result.isFailure(blockFail)) {
        expect(blockFail.failure._tag).toBe("RenderError");
        if (blockFail.failure._tag === "RenderError") {
          expect(blockFail.failure.code).toBe("ResourceLimitExceeded");
        }
      }
    });
  });

  describe("static analysis (Analyze.ts) and metadata", () => {
    it("surfaces OpaqueTag when custom tag omits metadata and analyze hooks", async () => {
      let ran = false;
      const tags = Tag.add(
        Tag.empty,
        "opaque",
        Tag.inline({
          run: () =>
            Effect.sync(() => {
              ran = true;
              return "x";
            }),
        }),
      );

      const doc = await Effect.runPromise(Liquid.parse("{% opaque user.name %}", { tags }));
      const analysis = await Effect.runPromise(Liquid.analyze(doc, undefined, tags));

      expect(ran).toBe(false);
      expect(analysis.coverage).toBe("partial");
      expect(analysis.diagnostics).toHaveLength(1);
      expect(analysis.diagnostics[0]?.code).toBe("OpaqueTag");
      expect(Binding.tagMetadata(doc.body[0]!, tags)).toBeUndefined();
    });

    it("uses declarative metadata and analyze hooks without ever invoking run", async () => {
      let ran = false;
      const tags = Tag.add(
        Tag.add(
          Tag.empty,
          "bind_upper",
          Tag.inline({
            metadata: {
              scope: "template",
              bindings: ["assign"],
              readsBeforeWrite: true,
            },
            analyze: (ctx) => {
              if (ctx.args[1]) ctx.read(ctx.args[1]);
              if (ctx.args[0]?._tag === "Literal" && typeof ctx.args[0].value === "string") {
                ctx.write(ctx.args[0].value, "assign");
              }
            },
            run: () =>
              Effect.sync(() => {
                ran = true;
                return "never";
              }),
          }),
        ),
        "with_item",
        Tag.block({
          metadata: {
            scope: "local",
            bindings: ["loop"],
            restoresShadowedLocals: true,
          },
          analyze: (ctx) => {
            if (ctx.args[0]) ctx.read(ctx.args[0]);
            ctx.writeLocal("item", "loop");
            ctx.analyzeBody();
          },
          run: () =>
            Effect.sync(() => {
              ran = true;
              return "never";
            }),
        }),
      );

      const template =
        '{% bind_upper "greeting", user.name %}{{ greeting }}{% with_item product %}{{ item.title }}{% endwith_item %}{{ item }}';
      const doc = await Effect.runPromise(Liquid.parse(template, { tags }));
      const analysis = await Effect.runPromise(Liquid.analyze(doc, undefined, tags));

      expect(ran).toBe(false);
      expect(analysis.coverage).toBe("complete");
      expect(analysis.diagnostics).toEqual([]);
      expect([...analysis.externalRoots].sort()).toEqual(["item", "product", "user"]);
      expect(analysis.bindings.map((b) => b.name)).toEqual(["greeting", "item"]);

      const greetingRead = analysis.occurrences.find((o) => o.path === "greeting");
      expect(greetingRead?.external).toBe(false);

      const insideItem = analysis.occurrences.find((o) => o.path === "item.title");
      expect(insideItem?.external).toBe(false);

      const outsideItem = analysis.occurrences.find((o) => o.path === "item");
      expect(outsideItem?.external).toBe(true);

      const meta = Binding.tagMetadata(doc.body[0]!, tags);
      expect(meta?.tag).toBe("CustomTag");
      expect(meta?.scope).toBe("template");
      expect(meta?.readsBeforeWrite).toBe(true);
    });
  });

  describe("static type checker (Check.ts)", () => {
    it("reports UnknownCoverage when check hook is omitted, and typechecks without invoking run when provided", async () => {
      let ran = false;
      const contract = T.record({
        user: T.record({ name: T.string, age: T.number }),
      });

      const uncheckedTags = Tag.add(
        Tag.empty,
        "mystery",
        Tag.inline({
          run: () =>
            Effect.sync(() => {
              ran = true;
              return "nope";
            }),
        }),
      );

      const uncheckedDoc = await Effect.runPromise(
        Liquid.parse("{% mystery user.name %}", { tags: uncheckedTags }),
      );
      const uncheckedResult = await Effect.runPromise(
        Liquid.check(uncheckedDoc, contract, { mode: "strict" }, undefined, uncheckedTags),
      );
      expect(ran).toBe(false);
      expect(uncheckedResult.passed).toBe(false);
      expect(uncheckedResult.coverage).toBe("partial");
      expect(uncheckedResult.diagnostics[0]?.code).toBe("UnknownCoverage");

      const checkedTags = Tag.add(
        Tag.add(
          Tag.empty,
          "set_label",
          Tag.inline({
            check: (ctx) => {
              const nameArg = ctx.args[0];
              const valueArg = ctx.args[1];
              if (nameArg?._tag !== "Literal" || typeof nameArg.value !== "string") {
                ctx.report("InvalidTagArg", "Expected literal binding name");
                return;
              }
              const valueType = valueArg ? ctx.infer(valueArg) : T.nil;
              if (T.kind(valueType) !== "string") {
                ctx.report("TypeMismatch", "set_label expects a string value", valueArg?.span);
              }
              ctx.set(nameArg.value, T.string);
            },
            run: () =>
              Effect.sync(() => {
                ran = true;
                return "never";
              }),
          }),
        ),
        "scoped",
        Tag.block({
          metadata: { scope: "local" },
          check: (ctx) => {
            ctx.checkBody({ badge: T.string });
          },
          run: () =>
            Effect.sync(() => {
              ran = true;
              return "never";
            }),
        }),
      );

      const validDoc = await Effect.runPromise(
        Liquid.parse(
          '{% set_label "title", user.name %}{{ title | upcase }}{% scoped %}{{ badge | downcase }}{% endscoped %}',
          { tags: checkedTags },
        ),
      );
      const validResult = await Effect.runPromise(
        Liquid.check(validDoc, contract, { mode: "strict" }, undefined, checkedTags),
      );
      expect(ran).toBe(false);
      expect(validResult.passed).toBe(true);
      expect(validResult.coverage).toBe("complete");
      expect(validResult.diagnostics).toEqual([]);

      const invalidDoc = await Effect.runPromise(
        Liquid.parse('{% set_label "title", user.age %}', { tags: checkedTags }),
      );
      const invalidResult = await Effect.runPromise(
        Liquid.check(invalidDoc, contract, { mode: "strict" }, undefined, checkedTags),
      );
      expect(ran).toBe(false);
      expect(invalidResult.passed).toBe(false);
      expect(invalidResult.diagnostics.some((d) => d.code === "TypeMismatch")).toBe(true);
    });
  });

  describe("interruption and resource cleanup", () => {
    it("runs Effect finalizers when a custom tag or its renderBody is interrupted", async () => {
      const started = await Effect.runPromise(Deferred.make<void>());
      const released = await Effect.runPromise(Deferred.make<string>());

      const tags = Tag.add(
        Tag.add(
          Tag.empty,
          "hold_resource",
          Tag.inline({
            run: () =>
              Effect.scoped(
                Effect.acquireRelease(Deferred.succeed(started, undefined), () =>
                  Deferred.succeed(released, "cleaned-up"),
                ).pipe(Effect.andThen(Effect.never)),
              ),
          }),
        ),
        "outer_block",
        Tag.block({
          run: (ctx) => ctx.renderBody({ temp: "scoped" }),
        }),
      );

      const doc = await Effect.runPromise(
        Liquid.parse("{% outer_block %}{% hold_resource %}{% endouter_block %}", { tags }),
      );

      const result = await Effect.runPromise(
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(
            Liquid.render(doc, {}, undefined, tags).pipe(Effect.provide(Liquid.layer)),
          );
          yield* Deferred.await(started);
          yield* Fiber.interrupt(fiber);
          return yield* Deferred.await(released);
        }),
      );

      expect(result).toBe("cleaned-up");
    });

    it("enforces maxCaptureBytes inside custom block renderBody without double-counting outputBytes", async () => {
      const tags = Tag.add(
        Tag.empty,
        "box",
        Tag.block({
          run: (ctx) => ctx.renderBody(),
        }),
      );

      const doc = await Effect.runPromise(
        Liquid.parse("{% box %}{{ body }}{% endbox %}", { tags }),
      );

      const ok = await Effect.runPromise(
        Liquid.render(doc, { body: "123456" }, undefined, tags).pipe(
          Effect.provide(
            Layer.merge(
              TemplateLoader.memory(),
              Render.layer({ maxCaptureBytes: 6, maxOutputBytes: 6 }),
            ),
          ),
        ),
      );
      expect(ok).toBe("123456");

      const failure = await Effect.runPromise(
        Effect.result(
          Stream.runCollect(
            Liquid.renderStream(doc, { body: "1234567" }, undefined, tags).pipe(
              Stream.provide(
                Layer.merge(
                  TemplateLoader.memory(),
                  Render.layer({ maxCaptureBytes: 6, maxOutputBytes: 100 }),
                ),
              ),
            ),
          ),
        ),
      );
      expect(Result.isFailure(failure)).toBe(true);
      if (Result.isFailure(failure)) {
        expect(failure.failure._tag).toBe("RenderError");
        expect((failure.failure as { code?: string }).code).toBe("ResourceLimitExceeded");
      }
    });
  });
});

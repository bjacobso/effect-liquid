import { Context, Data, Duration, Effect, Layer, Result, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it } from "vitest";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Tag from "../src/Tag.js";
import * as TemplateLoader from "../src/TemplateLoader.js";

class CustomTagError extends Data.TaggedError("CustomTagError")<{
  readonly reason: string;
}> {}

class SecondaryTagError extends Data.TaggedError("SecondaryTagError")<{
  readonly code: number;
}> {}

class PrefixService extends Context.Service<PrefixService, { readonly prefix: string }>()(
  "test/PrefixService",
) {}

describe("Effect-native runtime idioms", () => {
  describe("TestClock determinism", () => {
    it("controls 'now' and 'today' in date filters via TestClock", async () => {
      const program = Effect.gen(function* () {
        // 2025-06-15T12:34:56.000Z
        yield* TestClock.setTime(Date.UTC(2025, 5, 15, 12, 34, 56));
        const doc = yield* Liquid.parse(
          '{{ "now" | date: "%Y-%m-%d %H:%M:%S" }}|{{ "today" | date: "%Y-%m-%d" }}|{{ "now" | date_to_xmlschema }}',
        );
        const first = yield* Liquid.render(doc, {});

        // Advance clock by 2 days and 1 hour
        yield* TestClock.adjust(Duration.hours(49));
        const second = yield* Liquid.render(doc, {});

        return { first, second };
      }).pipe(Effect.provide(Layer.merge(Liquid.layer, TestClock.layer())));

      const result = await Effect.runPromise(program);
      expect(result.first).toBe("2025-06-15 12:34:56|2025-06-15|2025-06-15T12:34:56+00:00");
      expect(result.second).toBe("2025-06-17 13:34:56|2025-06-17|2025-06-17T13:34:56+00:00");
    });

    it("enforces maxRenderMs deterministically using Effect Clock / TestClock", async () => {
      const tags = Tag.empty.pipe(
        Tag.add(
          "advance_clock",
          Tag.inline({
            run: (ctx) =>
              Effect.gen(function* () {
                const ms = Number(ctx.args[0] ?? 0);
                yield* TestClock.adjust(Duration.millis(ms));
                return `advanced:${ms}`;
              }),
          }),
        ),
      );

      // Exceeding maxRenderMs fails deterministically on the next tick
      const exceeded = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            yield* TestClock.setTime(1_000_000);
            const doc = yield* Liquid.parse('{% advance_clock 50 %}{{ "after" }}', { tags });
            return yield* Liquid.render(doc, {}, undefined, tags);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Render.layer({ maxRenderMs: 25 }),
                TemplateLoader.memory(),
                TestClock.layer(),
              ),
            ),
          ),
        ),
      );

      expect(Result.isFailure(exceeded)).toBe(true);
      if (Result.isFailure(exceeded)) {
        expect(exceeded.failure._tag).toBe("RenderError");
        if (exceeded.failure._tag === "RenderError") {
          expect(exceeded.failure.code).toBe("ResourceLimitExceeded");
          expect(exceeded.failure.message).toBe("Render time limit exceeded");
        }
      }

      // Staying within maxRenderMs succeeds deterministically
      const withinBudget = await Effect.runPromise(
        Effect.gen(function* () {
          yield* TestClock.setTime(1_000_000);
          const doc = yield* Liquid.parse('{% advance_clock 50 %}{{ "ok" }}', { tags });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Render.layer({ maxRenderMs: 100 }),
              TemplateLoader.memory(),
              TestClock.layer(),
            ),
          ),
        ),
      );

      expect(withinBudget).toBe("advanced:50ok");
    });
  });

  describe("TemplateCacheService optional layer in render()", () => {
    it("automatically reuses cached parsed documents for partials and layouts when provided", async () => {
      const cache = TemplateLoader.makeCache();
      const loader = TemplateLoader.memory({
        shell: "<shell>{% block content %}default{% endblock %}</shell>",
        greeting: "Hello, {{ who }}!",
      });

      const env = Layer.mergeAll(
        Render.layer(),
        loader,
        Layer.succeed(TemplateLoader.TemplateCacheService, cache),
      );

      const template =
        '{% layout "shell" %}{% block content %}{% render "greeting", who: a %}|{% render "greeting", who: b %}{% endblock %}';

      const [first, second] = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template);
          const r1 = yield* Liquid.render(doc, { a: "Ada", b: "Grace" });
          const r2 = yield* Liquid.render(doc, { a: "Alan", b: "Linus" });
          return [r1, r2] as const;
        }).pipe(Effect.provide(env)),
      );

      expect(first).toBe("<shell>Hello, Ada!|Hello, Grace!</shell>");
      expect(second).toBe("<shell>Hello, Alan!|Hello, Linus!</shell>");

      const stats = cache.stats();
      // 2 unique templates ("shell" and "greeting") parsed once each
      expect(stats.parseMisses).toBe(2);
      // Render 1: greeting hit once on second {% render %}; Render 2: shell + 2x greeting = 3 hits => 4 total
      expect(stats.parseHits).toBe(4);
      expect(stats.parseSize).toBe(2);
    });

    it("works with TemplateLoader.cacheLayer() helper and remains optional when omitted", async () => {
      const loader = TemplateLoader.memory({ item: "[{{ x }}]" });
      const template = '{% render "item", x: 1 %}{% render "item", x: 2 %}';

      const withCacheLayer = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template);
          return yield* Liquid.render(doc, {});
        }).pipe(
          Effect.provide(Layer.mergeAll(Render.layer(), loader, TemplateLoader.cacheLayer())),
        ),
      );
      expect(withCacheLayer).toBe("[1][2]");

      const withoutCacheLayer = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse(template);
          return yield* Liquid.render(doc, {});
        }).pipe(Effect.provide(Layer.merge(Render.layer(), loader))),
      );
      expect(withoutCacheLayer).toBe("[1][2]");
    });

    it("separates cache entries by custom tag registry", async () => {
      const cache = TemplateLoader.makeCache();
      const tagsA = Tag.empty.pipe(
        Tag.add("badge", Tag.inline({ run: () => Effect.succeed("A") })),
      );
      const tagsB = Tag.empty.pipe(Tag.add("badge", Tag.block({ run: (ctx) => ctx.renderBody() })));

      const loader = TemplateLoader.memory({
        inlinePartial: "{% badge %}",
        blockPartial: "{% badge %}B{% endbadge %}",
      });
      const env = Layer.mergeAll(
        Render.layer(),
        loader,
        Layer.succeed(TemplateLoader.TemplateCacheService, cache),
      );

      const [outA, outB] = await Effect.runPromise(
        Effect.gen(function* () {
          const docA = yield* Liquid.parse('{% render "inlinePartial" %}', { tags: tagsA });
          const docB = yield* Liquid.parse('{% render "blockPartial" %}', { tags: tagsB });
          const rA = yield* Liquid.render(docA, {}, undefined, tagsA);
          const rB = yield* Liquid.render(docB, {}, undefined, tagsB);
          return [rA, rB] as const;
        }).pipe(Effect.provide(env)),
      );

      expect(outA).toBe("A");
      expect(outB).toBe("B");
      expect(cache.stats().parseMisses).toBe(2);
    });
  });

  describe("Pipeable TagRegistry and dual combinators", () => {
    it("supports Tag.empty.pipe(Tag.add(...), Tag.merge(...)) and dual Tag.lookup", async () => {
      const tagA = Tag.inline({
        run: (ctx) =>
          Effect.gen(function* () {
            const svc = yield* PrefixService;
            if (ctx.args[0] === "bad") {
              return yield* Effect.fail(new CustomTagError({ reason: "bad input" }));
            }
            return `${svc.prefix}:${ctx.args[0]}`;
          }),
      });

      const tagB = Tag.block({
        run: (ctx) =>
          ctx.args[0] === "deny"
            ? Effect.fail(new SecondaryTagError({ code: 403 }))
            : Effect.map(ctx.renderBody(), (body) => `[${body}]`),
      });

      const other = Tag.empty.pipe(Tag.add("wrap", tagB));
      const combined = Tag.empty.pipe(Tag.add("prefixed", tagA), Tag.merge(other));

      // Dual lookup (data-last via pipe and data-first)
      expect(combined.pipe(Tag.lookup("prefixed"))).toBe(tagA);
      expect(combined.pipe(Tag.lookup("wrap"))).toBe(tagB);
      expect(Tag.lookup(combined, "missing")).toBeUndefined();
      expect(Tag.empty.pipe(Tag.lookup("prefixed"))).toBeUndefined();

      const program = Effect.gen(function* () {
        const doc = yield* Liquid.parse('{% wrap %}{% prefixed "hello" %}{% endwrap %}', {
          tags: combined,
        });
        return yield* Liquid.render(doc, {}, undefined, combined);
      });

      // Compile-time verification of E and R accumulation through pipe + dual combinators
      type ProgramError = Effect.Error<typeof program>;
      type TagCause = Extract<ProgramError, { readonly _tag: "TagFailure" }>["cause"];
      const _e1: TagCause = new CustomTagError({ reason: "ok" });
      const _e2: TagCause = new SecondaryTagError({ code: 403 });
      expect(_e1._tag).toBe("CustomTagError");
      expect(_e2._tag).toBe("SecondaryTagError");

      type ProgramContext = Effect.Services<typeof program>;
      const _requiresPrefix: PrefixService extends ProgramContext ? true : false = true;
      expect(_requiresPrefix).toBe(true);

      const output = await Effect.runPromise(
        program.pipe(
          Effect.provide(Layer.merge(Liquid.layer, Layer.succeed(PrefixService, { prefix: "P" }))),
        ),
      );
      expect(output).toBe("[P:hello]");
    });
  });

  describe("Typed custom-tag evaluate and renderBody errors (no defect smuggling)", () => {
    it("allows custom tags to catch ParseError and RenderError from ctx.evaluate with Effect.catchTag", async () => {
      const tags = Tag.empty.pipe(
        Tag.add(
          "safe_eval",
          Tag.inline({
            rawArgsOnly: true,
            run: (ctx) =>
              ctx.evaluate(ctx.rawArgs).pipe(
                Effect.map((val) => `ok:${String(val)}`),
                Effect.catchTag("ParseError", (err) => Effect.succeed(`caught-parse:${err._tag}`)),
                Effect.catchTag("RenderError", (err) =>
                  Effect.succeed(`caught-render:${err.code}`),
                ),
              ),
          }),
        ),
        Tag.add(
          "raw_eval",
          Tag.inline({
            rawArgsOnly: true,
            run: (ctx) => ctx.evaluate(ctx.rawArgs).pipe(Effect.map((val) => String(val ?? ""))),
          }),
        ),
      );

      // Catching ParseError from invalid expression string
      const caughtParse = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse("{% safe_eval foo | %}", { tags });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(Effect.provide(Liquid.layer)),
      );
      expect(caughtParse).toBe("caught-parse:ParseError");

      // Catching RenderError (MissingVariable) under strictVariables: true
      const caughtRender = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse("{% safe_eval nonexistent %}", { tags });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(
          Effect.provide(
            Layer.merge(Render.layer({ strictVariables: true }), TemplateLoader.memory()),
          ),
        ),
      );
      expect(caughtRender).toBe("caught-render:MissingVariable");

      // Uncaught RenderError from ctx.evaluate propagates as RenderError (not wrapped in TagFailure)
      const propagatedRender = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% raw_eval nonexistent %}", { tags });
            return yield* Liquid.render(doc, {}, undefined, tags);
          }).pipe(
            Effect.provide(
              Layer.merge(Render.layer({ strictVariables: true }), TemplateLoader.memory()),
            ),
          ),
        ),
      );
      expect(Result.isFailure(propagatedRender)).toBe(true);
      if (Result.isFailure(propagatedRender)) {
        expect(propagatedRender.failure._tag).toBe("RenderError");
        if (propagatedRender.failure._tag === "RenderError") {
          expect(propagatedRender.failure.code).toBe("MissingVariable");
        }
      }
    });

    it("allows block tags to catch typed errors from ctx.renderBody or propagate them cleanly", async () => {
      const tags = Tag.empty.pipe(
        Tag.add(
          "boom",
          Tag.inline({
            run: () => Effect.fail(new CustomTagError({ reason: "inner-boom" })),
          }),
        ),
        Tag.add(
          "try_body",
          Tag.block({
            run: (ctx) =>
              ctx.renderBody().pipe(
                Effect.catchTag("RenderError", (err) =>
                  Effect.succeed(`recovered-render:${err.code}`),
                ),
                Effect.catchTag("TagFailure", (err) => Effect.succeed(`recovered-tag:${err.name}`)),
              ),
          }),
        ),
        Tag.add(
          "passthrough",
          Tag.block({
            run: (ctx) => ctx.renderBody(),
          }),
        ),
      );

      // Catching RenderError from body
      const caughtRender = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse("{% try_body %}{{ missing_var }}{% endtry_body %}", {
            tags,
          });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(
          Effect.provide(
            Layer.merge(Render.layer({ strictVariables: true }), TemplateLoader.memory()),
          ),
        ),
      );
      expect(caughtRender).toBe("recovered-render:MissingVariable");

      // Catching inner TagFailure from body
      const caughtTag = await Effect.runPromise(
        Effect.gen(function* () {
          const doc = yield* Liquid.parse("{% try_body %}{% boom %}{% endtry_body %}", { tags });
          return yield* Liquid.render(doc, {}, undefined, tags);
        }).pipe(Effect.provide(Liquid.layer)),
      );
      expect(caughtTag).toBe("recovered-tag:boom");

      // Uncaught inner TagFailure propagates directly without double-wrapping
      const propagatedInner = await Effect.runPromise(
        Effect.result(
          Effect.gen(function* () {
            const doc = yield* Liquid.parse("{% passthrough %}{% boom %}{% endpassthrough %}", {
              tags,
            });
            return yield* Liquid.render(doc, {}, undefined, tags);
          }).pipe(Effect.provide(Liquid.layer)),
        ),
      );
      expect(Result.isFailure(propagatedInner)).toBe(true);
      if (Result.isFailure(propagatedInner)) {
        expect(propagatedInner.failure._tag).toBe("TagFailure");
        if (propagatedInner.failure._tag === "TagFailure") {
          expect(propagatedInner.failure.name).toBe("boom");
          expect(propagatedInner.failure.cause).toEqual(
            new CustomTagError({ reason: "inner-boom" }),
          );
        }
      }
    });
  });

  describe("hoisted dateOptionsRef & streaming parity", () => {
    it("applies RenderConfig date options consistently across render and renderStream", async () => {
      const env = Layer.merge(
        Render.layer({ dateFormat: "%Y/%m/%d", timezoneOffset: 0 }),
        TemplateLoader.memory(),
      );
      const doc = await Effect.runPromise(Liquid.parse('{{ "2025-01-02T03:04:05Z" | date }}'));

      const [rendered, streamed] = await Effect.runPromise(
        Effect.gen(function* () {
          const a = yield* Liquid.render(doc, {});
          const b = yield* Stream.mkString(Liquid.renderStream(doc, {}));
          return [a, b] as const;
        }).pipe(Effect.provide(env)),
      );

      expect(rendered).toBe("2025/01/02");
      expect(streamed).toBe("2025/01/02");
    });
  });
});

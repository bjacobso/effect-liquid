import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import type { Expression as AstExpression } from "../src/Ast.js";
import { LoadError, RenderError } from "../src/Diagnostic.js";
import { embeddedExpression } from "../src/EmbeddedExpression.js";
import * as Liquid from "../src/Liquid.js";
import { fileLoader } from "../src/node.js";
import { parsePropertyPath, propertyKeys, readPropertyPath } from "../src/PropertyPath.js";
import * as Source from "../src/Source.js";
import { TemplateLoader } from "../src/TemplateLoader.js";
import * as T from "../src/Type.js";
import { Expression, liquid } from "../src/TypedLiquid.js";
import * as Value from "../src/Value.js";

describe("Type.isType", () => {
  it("accepts valid primitives, literals, arrays, tuples, unions, and records", () => {
    expect(T.isType(T.unknown)).toBe(true);
    expect(T.isType(T.never)).toBe(true);
    expect(T.isType(T.nil)).toBe(true);
    expect(T.isType(T.missing)).toBe(true);
    expect(T.isType(T.string)).toBe(true);
    expect(T.isType(T.number)).toBe(true);
    expect(T.isType(T.boolean)).toBe(true);

    expect(T.isType(T.literal("hi"))).toBe(true);
    expect(T.isType(T.literal(0))).toBe(true);
    expect(T.isType(T.literal(-3.14))).toBe(true);
    expect(T.isType(T.literal(false))).toBe(true);

    expect(T.isType(T.array(T.string))).toBe(true);
    expect(T.isType(T.tuple())).toBe(true);
    expect(T.isType(T.tuple(T.string, T.number))).toBe(true);
    expect(T.isType(T.record({ a: T.string, b: T.optional(T.number) }))).toBe(true);
    expect(T.isType(T.record({}, T.boolean))).toBe(true);
    expect(T.isType({ _tag: "Record", fields: {}, index: undefined })).toBe(true);
    expect(T.isType(T.union(T.string, T.number, T.nil))).toBe(true);
  });

  it("rejects malformed objects, unknown tags, and non-finite literals", () => {
    expect(T.isType(null)).toBe(false);
    expect(T.isType(undefined)).toBe(false);
    expect(T.isType("String")).toBe(false);
    expect(T.isType(42)).toBe(false);
    expect(T.isType({})).toBe(false);
    expect(T.isType({ _tag: "Bogus" })).toBe(false);

    // Non-finite and non-primitive literals
    expect(T.isType({ _tag: "Literal", value: Number.NaN })).toBe(false);
    expect(T.isType({ _tag: "Literal", value: Number.POSITIVE_INFINITY })).toBe(false);
    expect(T.isType({ _tag: "Literal", value: Number.NEGATIVE_INFINITY })).toBe(false);
    expect(T.isType({ _tag: "Literal", value: null })).toBe(false);
    expect(T.isType({ _tag: "Literal", value: {} })).toBe(false);
    expect(T.isType({ _tag: "Literal" })).toBe(false);

    // Malformed composite types
    expect(T.isType({ _tag: "Array" })).toBe(false);
    expect(T.isType({ _tag: "Array", item: { _tag: "Bogus" } })).toBe(false);
    expect(T.isType({ _tag: "Tuple", items: "not-array" })).toBe(false);
    expect(T.isType({ _tag: "Tuple", items: [{ _tag: "Bogus" }] })).toBe(false);
    expect(T.isType({ _tag: "Union", members: "not-array" })).toBe(false);
    expect(T.isType({ _tag: "Union", members: [{ _tag: "Bogus" }] })).toBe(false);
    expect(T.isType({ _tag: "Record", fields: null })).toBe(false);
    expect(T.isType({ _tag: "Record", fields: [] })).toBe(false);
    expect(T.isType({ _tag: "Record", fields: { a: { _tag: "Bogus" } } })).toBe(false);
    expect(T.isType({ _tag: "Record", fields: {}, index: { _tag: "Bogus" } })).toBe(false);
  });

  it("enforces the 32-member union limit", () => {
    const exactly32 = {
      _tag: "Union",
      members: Array.from({ length: 32 }, (_, i) => T.literal(i)),
    };
    const over32 = {
      _tag: "Union",
      members: Array.from({ length: 33 }, (_, i) => T.literal(i)),
    };
    expect(T.isType(exactly32)).toBe(true);
    expect(T.isType(over32)).toBe(false);
  });

  it("enforces the depth > 64 nesting guard", () => {
    let at64: T.Type = T.string;
    for (let i = 0; i < 64; i++) at64 = T.array(at64);
    expect(T.isType(at64)).toBe(true);

    const at65 = T.array(at64);
    expect(T.isType(at65)).toBe(false);
  });
});

describe("Value.normalize", () => {
  const at = Source.span("test", 0, 1);

  const expectRenderError = async (
    input: unknown,
    expectedCode: RenderError["code"],
    expectedMessage: string,
    maxNodes?: number,
  ) => {
    const exit = await Effect.runPromiseExit(Value.normalize(input, at, maxNodes));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(failure.value).toBeInstanceOf(RenderError);
        expect(failure.value.code).toBe(expectedCode);
        expect(failure.value.message).toBe(expectedMessage);
        expect(failure.value.span).toEqual(at);
      }
    }
  };

  it("rejects cyclic objects and cyclic arrays while allowing shared DAG references", async () => {
    const cyclicObj: Record<string, unknown> = {};
    cyclicObj.self = cyclicObj;
    await expectRenderError(cyclicObj, "InvalidContext", "Cyclic context");

    const cyclicArr: unknown[] = [];
    cyclicArr.push(cyclicArr);
    await expectRenderError(cyclicArr, "InvalidContext", "Cyclic context");

    const shared = { x: 1 };
    const dag = await Effect.runPromise(Value.normalize({ a: shared, b: shared }, at));
    expect(dag).toEqual({ a: { x: 1 }, b: { x: 1 } });
  });

  it("rejects non-plain prototypes and class instances while accepting null-prototype records", async () => {
    class Widget {
      value = 1;
    }
    await expectRenderError(new Widget(), "InvalidContext", "Expected plain record");
    await expectRenderError(new Map(), "InvalidContext", "Expected plain record");
    await expectRenderError(new Set(), "InvalidContext", "Expected plain record");
    await expectRenderError(
      Object.create({ inherited: true }),
      "InvalidContext",
      "Expected plain record",
    );

    const nullProto = Object.assign(Object.create(null), {
      ok: true,
      nil: null,
      undef: undefined,
    });
    const normalized = await Effect.runPromise(Value.normalize(nullProto, at));
    expect(normalized).toEqual({ ok: true, nil: null });
    expect("undef" in (normalized as Record<string, unknown>)).toBe(false);
  });

  it("rejects getter and setter accessors on objects and arrays", async () => {
    const withGetter = {};
    Object.defineProperty(withGetter, "x", { get: () => 1, enumerable: true });
    await expectRenderError(withGetter, "InvalidContext", "Accessors are unsupported");

    const withSetter = {};
    Object.defineProperty(withSetter, "x", { set: () => {}, enumerable: true });
    await expectRenderError(withSetter, "InvalidContext", "Accessors are unsupported");

    const arrWithGetter: unknown[] = [1];
    Object.defineProperty(arrWithGetter, "0", { get: () => 1, enumerable: true });
    await expectRenderError(arrWithGetter, "InvalidContext", "Accessors are unsupported");
  });

  it("rejects NaN, Infinity, -Infinity, and unsupported primitives", async () => {
    await expectRenderError(Number.NaN, "InvalidContext", "Unsupported context value");
    await expectRenderError(
      Number.POSITIVE_INFINITY,
      "InvalidContext",
      "Unsupported context value",
    );
    await expectRenderError(
      Number.NEGATIVE_INFINITY,
      "InvalidContext",
      "Unsupported context value",
    );
    await expectRenderError(Symbol("s"), "InvalidContext", "Unsupported context value");
    await expectRenderError(1n, "InvalidContext", "Unsupported context value");
    await expectRenderError(() => {}, "InvalidContext", "Unsupported context value");
  });

  it("enforces the >10M character string limit and array-length / node-depth limits", async () => {
    const fiveMillion = "a".repeat(5_000_000);
    // Exactly 10,000,000 characters succeeds
    const ok = await Effect.runPromise(Value.normalize([fiveMillion, fiveMillion], at));
    expect(Array.isArray(ok)).toBe(true);

    // 10,000,001 characters fails
    await expectRenderError(
      [fiveMillion, fiveMillion, "x"],
      "ResourceLimitExceeded",
      "Context string size limit exceeded",
    );

    // Array length exceeding remaining maxNodes
    await expectRenderError(
      [1, 2, 3, 4, 5],
      "ResourceLimitExceeded",
      "Array size limit exceeded",
      4,
    );

    // Depth > 128
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 130; i++) deep = { next: deep };
    await expectRenderError(deep, "ResourceLimitExceeded", "Context size/depth limit exceeded");
  });
});

describe("Source.location", () => {
  it("handles CRLF splits, standalone CR, LF, and mixed line endings", () => {
    const crlf = Source.make("ab\r\ncd\r\nef");
    expect(Source.location(crlf, 0)).toEqual({ line: 1, column: 1 });
    expect(Source.location(crlf, 2)).toEqual({ line: 1, column: 3 }); // at \r
    expect(Source.location(crlf, 3)).toEqual({ line: 1, column: 4 }); // between \r and \n (CRLF split)
    expect(Source.location(crlf, 4)).toEqual({ line: 2, column: 1 }); // at 'c'
    expect(Source.location(crlf, 8)).toEqual({ line: 3, column: 1 }); // at 'e'

    const standaloneCr = Source.make("a\rb\rc");
    expect(Source.location(standaloneCr, 0)).toEqual({ line: 1, column: 1 });
    expect(Source.location(standaloneCr, 1)).toEqual({ line: 1, column: 2 });
    expect(Source.location(standaloneCr, 2)).toEqual({ line: 2, column: 1 });
    expect(Source.location(standaloneCr, 4)).toEqual({ line: 3, column: 1 });
  });

  it("clamps negative, out-of-bounds, fractional, NaN, and Infinity offsets", () => {
    const src = Source.make("hi\nthere");
    expect(Source.location(src, -10)).toEqual({ line: 1, column: 1 });
    expect(Source.location(src, 999)).toEqual({ line: 2, column: 6 });
    expect(Source.location(src, 4.9)).toEqual({ line: 2, column: 2 });
    expect(Source.location(src, Number.NaN)).toEqual({ line: 1, column: 1 });
    expect(Source.location(src, Number.POSITIVE_INFINITY)).toEqual({ line: 1, column: 1 });
    expect(Source.location(src, Number.NEGATIVE_INFINITY)).toEqual({ line: 1, column: 1 });
  });
});

describe("TypedLiquid", () => {
  type Context = {
    user: { name: string };
    items: readonly string[];
  };

  it("supports downcase() and size() filters in rendering and checking", async () => {
    const L = liquid<Context>();
    const tpl = L.template`{{ ${L.path("user.name").downcase()} }}:{{ ${L.path("user.name").size()} }}:{{ ${L.path("items").size()} }}`;
    expect(tpl.source).toBe("{{ user.name | downcase }}:{{ user.name | size }}:{{ items | size }}");

    const rendered = await Effect.runPromise(
      tpl.render({ user: { name: "ADA" }, items: ["a", "b"] }).pipe(Effect.provide(Liquid.layer)),
    );
    expect(rendered).toBe("ada:3:2");

    const checked = await Effect.runPromise(
      tpl.check(
        T.record({
          user: T.record({ name: T.string }),
          items: T.array(T.string),
        }),
      ),
    );
    expect(checked.diagnostics).toEqual([]);
  });

  it("throws on invalid Expression.path inputs and accepts valid hyphen/underscore paths", () => {
    expect(Expression.path("user_1.first-name").source).toBe("user_1.first-name");
    for (const invalid of ["", "123", ".user", "user.", "user..name", "user name", "user[0]"]) {
      expect(() => Expression.path(invalid)).toThrow(/Invalid Liquid path/);
    }
  });

  it("forwards ParseOptions in Template.parse(options)", async () => {
    const L = liquid<Context>();
    const tpl = L.template`[[ ${L.path("user.name")} ]]`;
    const doc = await Effect.runPromise(
      tpl.parse({ outputDelimiterLeft: "[[", outputDelimiterRight: "]]" }),
    );
    expect(doc.body).toHaveLength(1);
    expect(doc.body[0]?._tag).toBe("Output");

    const rendered = await Effect.runPromise(
      tpl
        .render(
          { user: { name: "Grace" }, items: [] },
          { outputDelimiterLeft: "[[", outputDelimiterRight: "]]" },
        )
        .pipe(Effect.provide(Liquid.layer)),
    );
    expect(rendered).toBe("Grace");
  });
});

describe("EmbeddedExpression", () => {
  const at = Source.span("embedded.liquid", 10, 25);

  function collectSpans(expr: AstExpression): Source.Span[] {
    const spans: Source.Span[] = [expr.span];
    switch (expr._tag) {
      case "Access":
        spans.push(...collectSpans(expr.receiver));
        for (const s of expr.segments) spans.push(...collectSpans(s));
        break;
      case "Lookup":
      case "SelfLookup":
        for (const s of expr.segments) spans.push(...collectSpans(s));
        break;
      case "Range":
        spans.push(...collectSpans(expr.from), ...collectSpans(expr.to));
        break;
      case "Binary":
        spans.push(...collectSpans(expr.left), ...collectSpans(expr.right));
        break;
      case "Not":
        spans.push(...collectSpans(expr.value));
        break;
      case "Filter":
        spans.push(...collectSpans(expr.input));
        for (const a of expr.args) spans.push(...collectSpans(a));
        for (const v of Object.values(expr.named)) spans.push(...collectSpans(v));
        break;
    }
    return spans;
  }

  it("rewrites spans across Access, Lookup, SelfLookup, Range, Binary, Not, and Filter (including named args)", () => {
    const access = embeddedExpression("'hello'[idx]", at);
    expect(access._tag).toBe("Access");
    expect(collectSpans(access)).toEqual([at, at, at]);

    const selfLookup = embeddedExpression("[item.key].title", at);
    expect(selfLookup._tag).toBe("SelfLookup");
    expect(collectSpans(selfLookup)).toEqual([at, at, at, at]);

    const range = embeddedExpression("(1..limit)", at);
    expect(range._tag).toBe("Range");
    expect(collectSpans(range)).toEqual([at, at, at]);

    const binary = embeddedExpression("a.b == c and d != e", at);
    expect(binary._tag).toBe("Binary");
    const binarySpans = collectSpans(binary);
    expect(binarySpans.length).toBeGreaterThanOrEqual(7);
    expect(binarySpans.every((s) => s === at)).toBe(true);

    const notExpr = embeddedExpression("not item.active", at);
    expect(notExpr._tag).toBe("Not");
    expect(collectSpans(notExpr)).toEqual([at, at, at]);

    const filter = embeddedExpression('item.title | replace: "a", "b", limit: max', at);
    expect(filter._tag).toBe("Filter");
    if (filter._tag === "Filter") {
      expect(filter.named.limit?.span).toEqual(at);
    }
    const filterSpans = collectSpans(filter);
    expect(filterSpans.length).toBeGreaterThanOrEqual(6);
    expect(filterSpans.every((s) => s === at)).toBe(true);
  });
});

describe("node.ts fileLoader", () => {
  it("resolves relative to referrer inside root and fails with LoadError on unreadable files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-liquid-loader-"));
    try {
      const root = join(dir, "templates");
      const sub = join(root, "sub");
      await mkdir(sub, { recursive: true });
      await writeFile(join(root, "child.liquid"), "root-child");
      await writeFile(join(sub, "child.liquid"), "sub-child");
      await writeFile(join(sub, "parent.liquid"), '{% render "child" %}');
      // A directory matching the template path passes realPath/containment checks and fails readFileString.
      await mkdir(join(root, "unreadable.liquid"));

      const canonicalRoot = await realpath(root);
      const loaderLayer = fileLoader(root, ".liquid").pipe(
        Layer.provide(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
      );

      // Relative-referrer resolution: referrer inside sub/ resolves sub/child.liquid
      const fromSub = await Effect.runPromise(
        Effect.gen(function* () {
          const loader = yield* TemplateLoader;
          return yield* loader.load("child", join(canonicalRoot, "sub", "parent.liquid"), "render");
        }).pipe(Effect.provide(loaderLayer)),
      );
      expect(fromSub.text).toBe("sub-child");

      // Non-root referrer falls back to canonicalRoot
      const fromVirtual = await Effect.runPromise(
        Effect.gen(function* () {
          const loader = yield* TemplateLoader;
          return yield* loader.load("child", "<template>", "render");
        }).pipe(Effect.provide(loaderLayer)),
      );
      expect(fromVirtual.text).toBe("root-child");

      // Unreadable template (directory) produces LoadError("Cannot read template")
      const unreadableExit = await Effect.runPromiseExit(
        Effect.gen(function* () {
          const loader = yield* TemplateLoader;
          return yield* loader.load("unreadable", "<template>", "render");
        }).pipe(Effect.provide(loaderLayer)),
      );
      expect(Exit.isFailure(unreadableExit)).toBe(true);
      if (Exit.isFailure(unreadableExit)) {
        const failure = Cause.findErrorOption(unreadableExit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(LoadError);
          expect(failure.value.message).toBe("Cannot read template");
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("PropertyPath", () => {
  it("enforces MAX_KEY_DEPTH guard on deeply nested dynamic keys", () => {
    const item = { k: "k", obj: { k: "k" } };
    const buildNested = (depth: number) => {
      let expr = "k";
      for (let i = 0; i < depth; i++) expr = `obj[${expr}]`;
      return `obj[${expr}]`;
    };

    // Exactly at MAX_KEY_DEPTH (32) succeeds
    expect(readPropertyPath(item, buildNested(32))).toEqual({ found: true, value: "k" });
    // Exceeding MAX_KEY_DEPTH (33) returns missing instead of recursing further
    expect(readPropertyPath(item, buildNested(33))).toEqual({ found: false, value: undefined });
  });

  it("evaluates Access segments inside dynamic bracket keys", () => {
    const item = {
      items: ["zero", "one", "two", "three"],
      byChar: { b: "bravo" },
      idx: 1,
    };
    // 'abc'.size produces an Access expression: receiver Literal("abc"), segments [Literal("size")]
    expect(readPropertyPath(item, "items['abc'.size]")).toEqual({ found: true, value: "three" });
    // 'abc'[idx] produces an Access expression with dynamic segment Lookup("idx")
    expect(readPropertyPath(item, "byChar['abc'[idx]]")).toEqual({ found: true, value: "bravo" });
    // Missing property on Access receiver returns missing
    expect(readPropertyPath(item, "items['abc'.nope]")).toEqual({
      found: false,
      value: undefined,
    });
  });

  it("falls back to dot-splitting for non-identifier keys with spaces and rejects malformed brackets", () => {
    const item = { "first name": { "last name": "Lovelace" } };
    expect(readPropertyPath(item, "first name.last name")).toEqual({
      found: true,
      value: "Lovelace",
    });
    expect(propertyKeys("first name.last name")).toEqual(["first name", "last name"]);

    // Malformed bracket syntax cannot fall back and returns undefined / missing
    expect(parsePropertyPath("a[b")).toBeUndefined();
    expect(propertyKeys("a[b")).toBeUndefined();
    expect(readPropertyPath({ a: { b: 1 } }, "a[b")).toEqual({ found: false, value: undefined });
  });
});

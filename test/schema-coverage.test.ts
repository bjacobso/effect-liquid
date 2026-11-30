import { Cause, Effect, Exit, Option, ParseResult, Schema } from "effect";
import { describe, expect, it } from "vitest";
import { decode, fromSchema } from "../src/Schema.js";
import * as T from "../src/Type.js";

describe("Schema.fromSchema", () => {
  it("projects primitives, literals, null, undefined, void, never, and unions", async () => {
    const schema = Schema.Struct({
      str: Schema.String,
      num: Schema.Number,
      bool: Schema.Boolean,
      litStr: Schema.Literal("active"),
      litNum: Schema.Literal(42),
      litBool: Schema.Literal(true),
      nilVal: Schema.Null,
      undefVal: Schema.Undefined,
      voidVal: Schema.Void,
      neverVal: Schema.Never,
      unionVal: Schema.Union(Schema.String, Schema.Number, Schema.Null),
    });

    const projection = await Effect.runPromise(fromSchema(schema));
    expect(projection.coverage).toBe("complete");
    expect(projection.reasons).toEqual([]);
    expect(projection.type).toEqual(
      T.record({
        str: T.string,
        num: T.number,
        bool: T.boolean,
        litStr: T.literal("active"),
        litNum: T.literal(42),
        litBool: T.literal(true),
        nilVal: T.nil,
        undefVal: T.missing,
        voidVal: T.missing,
        neverVal: T.never,
        unionVal: T.union(T.string, T.number, T.nil),
      }),
    );
  });

  it("projects non-recursive Schema.suspend transparently", async () => {
    const Lazy = Schema.suspend(() => Schema.Struct({ title: Schema.String }));
    const projection = await Effect.runPromise(fromSchema(Lazy));
    expect(projection.coverage).toBe("complete");
    expect(projection.reasons).toEqual([]);
    expect(projection.type).toEqual(T.record({ title: T.string }));
  });

  it("guards recursive Schema.suspend with partial coverage", async () => {
    interface Category {
      readonly name: string;
      readonly children: readonly Category[];
    }
    const Category: Schema.Schema<Category> = Schema.Struct({
      name: Schema.String,
      children: Schema.Array(Schema.suspend(() => Category)),
    });

    const projection = await Effect.runPromise(fromSchema(Category));
    expect(projection.coverage).toBe("partial");
    expect(projection.reasons).toEqual(["Recursive schema requires a bounded explicit contract"]);
    expect(projection.type).toEqual(
      T.record({
        name: T.string,
        children: T.array(T.unknown),
      }),
    );
  });

  it("guards deeply nested non-cyclic schemas exceeding depth 64", async () => {
    let deep: Schema.Schema.Any = Schema.String;
    for (let i = 0; i < 70; i++) {
      deep = Schema.Struct({ next: deep });
    }

    const projection = await Effect.runPromise(fromSchema(deep));
    expect(projection.coverage).toBe("partial");
    expect(projection.reasons).toEqual(["Recursive schema requires a bounded explicit contract"]);
    // Walk down 65 levels and verify the inner node was truncated to Unknown.
    let current: T.Type = projection.type;
    let depth = 0;
    while (current._tag === "Record" && current.fields.next) {
      current = current.fields.next;
      depth++;
    }
    expect(depth).toBe(65);
    expect(current).toEqual(T.unknown);
  });

  it("allows shared non-cyclic schema references without falsely triggering cycle guard", async () => {
    const Address = Schema.Struct({ city: Schema.String });
    const Customer = Schema.Struct({ billing: Address, shipping: Address });

    const projection = await Effect.runPromise(fromSchema(Customer));
    expect(projection.coverage).toBe("complete");
    expect(projection.reasons).toEqual([]);
    expect(projection.type).toEqual(
      T.record({
        billing: T.record({ city: T.string }),
        shipping: T.record({ city: T.string }),
      }),
    );
  });

  it("rejects BigInt literals with partial coverage", async () => {
    const bigLit = await Effect.runPromise(fromSchema(Schema.Literal(1n)));
    expect(bigLit.coverage).toBe("partial");
    expect(bigLit.type).toEqual(T.unknown);
    expect(bigLit.reasons).toEqual(["BigInt is not a Liquid value"]);

    const mixedLit = await Effect.runPromise(fromSchema(Schema.Literal(1n, "ok")));
    expect(mixedLit.coverage).toBe("partial");
    expect(mixedLit.reasons).toEqual(["BigInt is not a Liquid value"]);
    expect(mixedLit.type).toEqual(T.union(T.unknown, T.literal("ok")));
  });

  it("skips Symbol property keys and reports partial coverage", async () => {
    const symA = Symbol("a");
    const symB = Symbol("b");
    const schema = Schema.Struct({
      name: Schema.String,
      [symA]: Schema.Number,
      [symB]: Schema.Boolean,
    });

    const projection = await Effect.runPromise(fromSchema(schema));
    expect(projection.coverage).toBe("partial");
    // Duplicate reasons are deduplicated.
    expect(projection.reasons).toEqual(["Symbol keys are unsupported"]);
    expect(projection.type).toEqual(T.record({ name: T.string }));
  });

  it("projects fixed tuples, optional tuple elements, arrays, and rejects mixed variadic tuples", async () => {
    const fixed = await Effect.runPromise(
      fromSchema(Schema.Tuple(Schema.String, Schema.Number, Schema.Boolean)),
    );
    expect(fixed.coverage).toBe("complete");
    expect(fixed.type).toEqual(T.tuple(T.string, T.number, T.boolean));

    const withOptional = await Effect.runPromise(
      fromSchema(Schema.Tuple(Schema.String, Schema.optionalElement(Schema.Number))),
    );
    expect(withOptional.coverage).toBe("complete");
    expect(withOptional.type).toEqual(T.tuple(T.string, T.optional(T.number)));

    const empty = await Effect.runPromise(fromSchema(Schema.Tuple()));
    expect(empty.coverage).toBe("complete");
    expect(empty.type).toEqual(T.tuple());

    const arr = await Effect.runPromise(fromSchema(Schema.Array(Schema.Number)));
    expect(arr.coverage).toBe("complete");
    expect(arr.type).toEqual(T.array(T.number));

    const variadic = await Effect.runPromise(
      fromSchema(Schema.Tuple([Schema.String], Schema.Number)),
    );
    expect(variadic.coverage).toBe("partial");
    expect(variadic.type).toEqual(T.unknown);
    expect(variadic.reasons).toEqual(["Mixed variadic tuples are unsupported"]);
  });

  it("projects Schema.Record and structs with single or multiple index signatures", async () => {
    const rec = await Effect.runPromise(
      fromSchema(Schema.Record({ key: Schema.String, value: Schema.Number })),
    );
    expect(rec.coverage).toBe("complete");
    expect(rec.type).toEqual(T.record({}, T.number));

    const hybrid = await Effect.runPromise(
      fromSchema(
        Schema.Struct(
          { fixed: Schema.String },
          Schema.Record({ key: Schema.String, value: Schema.Boolean }),
        ),
      ),
    );
    expect(hybrid.coverage).toBe("complete");
    expect(hybrid.type).toEqual(T.record({ fixed: T.string }, T.boolean));

    const multiIndex = await Effect.runPromise(
      fromSchema(
        Schema.Struct(
          { id: Schema.String },
          { key: Schema.TemplateLiteral("n_", Schema.String), value: Schema.Number },
          { key: Schema.TemplateLiteral("b_", Schema.String), value: Schema.Boolean },
        ),
      ),
    );
    expect(multiIndex.coverage).toBe("complete");
    expect(multiIndex.type).toEqual(T.record({ id: T.string }, T.union(T.number, T.boolean)));
  });

  it("reports unsupported AST nodes with partial coverage", async () => {
    enum Color {
      Red = "red",
      Blue = "blue",
    }
    const cases: ReadonlyArray<readonly [Schema.Schema.Any, string]> = [
      [Schema.Unknown, "Unsupported schema node: UnknownKeyword"],
      [Schema.Any, "Unsupported schema node: AnyKeyword"],
      [Schema.BigIntFromSelf, "Unsupported schema node: BigIntKeyword"],
      [Schema.SymbolFromSelf, "Unsupported schema node: SymbolKeyword"],
      [Schema.Object, "Unsupported schema node: ObjectKeyword"],
      [Schema.Enums(Color), "Unsupported schema node: Enums"],
      [
        Schema.TemplateLiteral("prefix_", Schema.String),
        "Unsupported schema node: TemplateLiteral",
      ],
    ];

    for (const [schema, expectedReason] of cases) {
      const projection = await Effect.runPromise(fromSchema(schema));
      expect(projection.coverage).toBe("partial");
      expect(projection.type).toEqual(T.unknown);
      expect(projection.reasons).toEqual([expectedReason]);
    }
  });
});

describe("Schema.decode", () => {
  const UserSchema = Schema.Struct({
    name: Schema.String,
    age: Schema.NumberFromString,
  });

  it("decodes valid input including transformations", async () => {
    const decoded = await Effect.runPromise(decode(UserSchema, { name: "Ada", age: "36" }));
    expect(decoded).toEqual({ name: "Ada", age: 36 });
  });

  it("fails with ParseError on invalid input", async () => {
    const exit = await Effect.runPromiseExit(decode(UserSchema, { name: 123, age: "not-a-num" }));
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.failureOption(exit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(ParseResult.isParseError(failure.value)).toBe(true);
      }
    }
  });
});

import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import type { CoercionKind, Signature, ValueKind } from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Type from "../src/Type.js";

const DATE_FILTERS = new Set([
  "date",
  "date_to_xmlschema",
  "date_to_rfc822",
  "date_to_string",
  "date_to_long_string",
]);

const VALID_INPUTS = new Set<Signature["input"]>(["any", "string", "number", "array"]);
const VALID_OUTPUTS = new Set<Signature["output"]>([
  "string",
  "number",
  "boolean",
  "array",
  "input",
  "unknown",
]);
const VALID_VALUE_KINDS = new Set<ValueKind>(["string", "number", "boolean", "any"]);
const VALID_COERCIONS = new Set<CoercionKind>(["none", "string", "number", "array", "boolean"]);

const check = (
  source: string,
  contract: Type.Type = Type.record({}),
  mode: "strict" | "compatibility" = "strict",
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (doc) => Liquid.check(doc, contract, { mode })),
  );

const render = (source: string, context: Record<string, unknown> = {}) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (doc) => Liquid.render(doc, context)).pipe(
      Effect.provide(Liquid.layer),
    ),
  );

describe("built-in filter signatures", () => {
  it("provides a complete, well-formed signature for every filter in Builtins.registry", () => {
    expect(Builtins.registry.filters.size).toBeGreaterThan(50);

    for (const [name, filter] of Builtins.registry.filters) {
      const signature = filter.signature;
      expect(signature, `${name} should declare a signature`).toBeDefined();
      if (!signature) continue;

      expect(Number.isInteger(signature.minArgs), `${name} minArgs`).toBe(true);
      expect(Number.isInteger(signature.maxArgs), `${name} maxArgs`).toBe(true);
      expect(signature.minArgs, `${name} minArgs >= 0`).toBeGreaterThanOrEqual(0);
      expect(signature.maxArgs, `${name} maxArgs >= minArgs`).toBeGreaterThanOrEqual(
        signature.minArgs,
      );
      expect(VALID_INPUTS.has(signature.input), `${name} input`).toBe(true);
      expect(VALID_OUTPUTS.has(signature.output), `${name} output`).toBe(true);

      if (signature.positionalArguments) {
        expect(signature.positionalArguments.length, `${name} positionalArguments length`).toBe(
          signature.maxArgs,
        );
        for (const kind of signature.positionalArguments) {
          expect(VALID_VALUE_KINDS.has(kind), `${name} positional kind ${kind}`).toBe(true);
        }
      }

      if (DATE_FILTERS.has(name)) continue;

      expect(signature.coercion, `${name} should declare coercion expectations`).toBeDefined();
      expect(VALID_COERCIONS.has(signature.coercion!.input), `${name} coercion.input`).toBe(true);

      if (signature.maxArgs > 0) {
        expect(
          signature.positionalArguments,
          `${name} should declare positionalArguments for all ${signature.maxArgs} args`,
        ).toHaveLength(signature.maxArgs);
        expect(
          signature.coercion!.arguments,
          `${name} should declare coercion.arguments for all ${signature.maxArgs} args`,
        ).toHaveLength(signature.maxArgs);
        for (const kind of signature.coercion!.arguments!) {
          expect(VALID_COERCIONS.has(kind), `${name} coercion arg ${kind}`).toBe(true);
        }
      } else {
        expect(
          signature.positionalArguments,
          `${name} zero-arg positionalArguments`,
        ).toBeUndefined();
        expect(
          signature.coercion!.arguments,
          `${name} zero-arg coercion.arguments`,
        ).toBeUndefined();
      }
    }
  });

  it("declares accurate positional argument and coercion metadata across filter families", () => {
    const sig = (name: string) => Builtins.registry.filters.get(name)?.signature;

    expect(sig("slice")).toEqual({
      input: "any",
      output: "unknown",
      minArgs: 1,
      maxArgs: 2,
      argument: "number",
      positionalArguments: ["number", "number"],
      coercion: { input: "none", arguments: ["number", "number"] },
    });

    expect(sig("truncate")).toEqual({
      input: "any",
      output: "unknown",
      minArgs: 0,
      maxArgs: 2,
      positionalArguments: ["number", "string"],
      coercion: { input: "string", arguments: ["number", "string"] },
    });

    expect(sig("truncatewords")).toEqual({
      input: "any",
      output: "string",
      minArgs: 0,
      maxArgs: 2,
      positionalArguments: ["number", "string"],
      coercion: { input: "string", arguments: ["number", "string"] },
    });

    expect(sig("slugify")).toEqual({
      input: "any",
      output: "string",
      minArgs: 0,
      maxArgs: 2,
      positionalArguments: ["string", "boolean"],
      coercion: { input: "string", arguments: ["string", "boolean"] },
    });

    expect(sig("divided_by")).toEqual({
      input: "number",
      output: "number",
      minArgs: 1,
      maxArgs: 2,
      positionalArguments: ["number", "boolean"],
      coercion: { input: "number", arguments: ["number", "boolean"] },
    });

    expect(sig("has")).toEqual({
      input: "any",
      output: "boolean",
      minArgs: 1,
      maxArgs: 2,
      positionalArguments: ["string", "any"],
      coercion: { input: "array", arguments: ["string", "none"] },
    });

    expect(sig("has_exp")).toEqual({
      input: "any",
      output: "boolean",
      minArgs: 2,
      maxArgs: 2,
      argument: "string",
      positionalArguments: ["string", "string"],
      coercion: { input: "array", arguments: ["none", "none"] },
    });

    expect(sig("array_to_sentence_string")).toEqual({
      input: "array",
      output: "unknown",
      minArgs: 0,
      maxArgs: 1,
      argument: "string",
      positionalArguments: ["string"],
      coercion: { input: "none", arguments: ["string"] },
    });

    expect(sig("to_integer")).toEqual({
      input: "any",
      output: "number",
      minArgs: 0,
      maxArgs: 0,
      coercion: { input: "number" },
    });

    expect(sig("hmac_sha256")).toEqual({
      input: "any",
      output: "string",
      minArgs: 0,
      maxArgs: 1,
      argument: "string",
      positionalArguments: ["string"],
      coercion: { input: "string", arguments: ["string"] },
    });
  });

  it("enforces positional argument types in strict mode and downgrades coercions to warnings in compatibility mode", async () => {
    const contract = Type.record({
      text: Type.string,
      items: Type.array(Type.record({ name: Type.string, count: Type.number })),
    });

    for (const valid of [
      "{{ text | slice: 0, 3 }}",
      '{{ text | truncate: 10, "..." }}',
      '{{ text | truncatewords: 5, "..." }}',
      '{{ text | slugify: "latin", true }}',
      '{{ items | where: "name", "a" | size }}',
      '{{ items | where: "count", 2 | size }}',
      '{{ items | has_exp: "i", "i.count > 1" }}',
      '{{ text | append: "!" | prepend: ">" }}',
      '{{ text | replace: "a", "b" | remove: "c" }}',
    ]) {
      const result = await check(valid, contract, "strict");
      expect(
        result.diagnostics.filter((d) => d.code === "FilterArgument"),
        valid,
      ).toEqual([]);
    }

    for (const [invalid, badSpan] of [
      ['{{ text | slice: "0", 3 }}', '"0"'],
      ['{{ text | slice: 0, "3" }}', '"3"'],
      ['{{ text | truncate: "10", "..." }}', '"10"'],
      ["{{ text | truncate: 10, 99 }}", "99"],
      ['{{ text | truncatewords: "5", "..." }}', '"5"'],
      ["{{ text | slugify: 42, true }}", "42"],
      ['{{ text | slugify: "ascii", "yes" }}', '"yes"'],
      ['{{ items | where: 123, "a" }}', "123"],
      ["{{ text | append: 123 }}", "123"],
    ] as const) {
      const strict = await check(invalid, contract, "strict");
      const strictDiag = strict.diagnostics.find((d) => d.code === "FilterArgument");
      expect(strictDiag, `${invalid} strict FilterArgument`).toBeDefined();
      expect(strictDiag!.severity).toBe("error");
      expect(invalid.slice(strictDiag!.span.start, strictDiag!.span.end)).toBe(badSpan);

      const compat = await check(invalid, contract, "compatibility");
      const compatDiag = compat.diagnostics.find((d) => d.code === "FilterArgument");
      expect(compatDiag, `${invalid} compat FilterArgument`).toBeDefined();
      expect(compatDiag!.severity).toBe("warning");
    }
  });

  it("models default filter signature metadata, checking behavior, and runtime allow_false semantics", async () => {
    expect(Builtins.registry.filters.get("default")?.signature).toEqual({
      input: "any",
      output: "input",
      minArgs: 1,
      maxArgs: 1,
      positionalArguments: ["any"],
      namedArguments: { allow_false: "boolean" },
      coercion: { input: "none", arguments: ["none"] },
      defaultBehavior: {
        fallbackOn: ["nil", "empty", "false"],
        allowFalseOption: "allow_false",
      },
    });

    const contract = Type.record({
      nickname: Type.optional(Type.string),
      enabled: Type.boolean,
    });
    const checked = await check('{{ nickname | default: "guest" | upcase }}', contract, "strict");
    expect(checked.passed).toBe(true);
    expect(checked.diagnostics).toEqual([]);

    const withAllowFalse = await check(
      "{{ enabled | default: true, allow_false: true }}",
      contract,
      "strict",
    );
    expect(withAllowFalse.passed).toBe(true);
    expect(withAllowFalse.diagnostics).toEqual([]);

    expect(
      await render(
        '{{ a | default: "x" }}|{{ b | default: "x" }}|{{ c | default: "x" }}|{{ d | default: "x" }}|{{ d | default: "x", allow_false: true }}',
        { a: null, b: "", c: [], d: false },
      ),
    ).toBe("x|x|x|x|false");
  });
});

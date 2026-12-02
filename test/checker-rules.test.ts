import { Context, Data, Effect } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import type { CheckOptions } from "../src/Check.js";
import type { BuiltinFilterError } from "../src/Diagnostic.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Loader from "../src/TemplateLoader.js";
import * as Type from "../src/Type.js";

const check = <E = never, R = never>(
  source: string,
  contract: Type.Type,
  options: CheckOptions = {},
  registry: Filter.Registry<E | BuiltinFilterError, R> = Builtins.registry,
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (doc) => Liquid.check(doc, contract, options, registry)),
  );

describe("SPEC §11 required checker examples", () => {
  const baseContract = Type.record({
    user: Type.record({
      name: Type.string,
      address: Type.optional(Type.record({ city: Type.string })),
    }),
    products: Type.array(Type.record({ title: Type.string, price: Type.number })),
  });

  it("rejects misspelled property user.nmae against { user: { name: string } } with exact span", async () => {
    const source = "{{ user.nmae }}";
    const result = await check(source, baseContract);
    expect(result.passed).toBe(false);
    const diag = result.diagnostics.find((d) => d.code === "UnknownProperty");
    expect(diag).toBeDefined();
    expect(source.slice(diag!.span.start, diag!.span.end)).toBe("nmae");
  });

  it("requires a supported guard for declared optional nested record in strict mode", async () => {
    const unguarded = await check("{{ user.address.city }}", baseContract);
    expect(unguarded.passed).toBe(false);
    expect(unguarded.diagnostics.some((d) => d.code === "OptionalAccess")).toBe(true);

    const guardedIf = await check(
      "{% if user.address %}{{ user.address.city }}{% endif %}",
      baseContract,
    );
    expect(guardedIf.passed).toBe(true);
    expect(guardedIf.coverage).toBe("complete");
    expect(guardedIf.diagnostics).toEqual([]);
  });

  it("infers collection element type for loop items", async () => {
    const ok = await check(
      "{% for p in products %}{{ p.title | upcase }}: {{ p.price | plus: 1 }}{% endfor %}",
      baseContract,
    );
    expect(ok.passed).toBe(true);
    expect(ok.coverage).toBe("complete");

    const bad = await check("{% for p in products %}{{ p.titel }}{% endfor %}", baseContract);
    expect(bad.passed).toBe(false);
    expect(bad.diagnostics.some((d) => d.code === "UnknownProperty")).toBe(true);
  });

  it("marks custom filter without a type signature as partial coverage and fails strict mode", async () => {
    const registry = Filter.add(Builtins.registry, "untyped_custom", {
      run: (value) => Effect.succeed(value),
    });
    const strict = await check("{{ user.name | untyped_custom }}", baseContract, {}, registry);
    expect(strict.coverage).toBe("partial");
    expect(strict.passed).toBe(false);
    expect(strict.coverageReasons).toContain("Missing filter signature: untyped_custom");

    const compat = await check(
      "{{ user.name | untyped_custom }}",
      baseContract,
      { mode: "compatibility" },
      registry,
    );
    expect(compat.coverage).toBe("partial");
    expect(compat.passed).toBe(true);
    expect(compat.diagnostics.every((d) => d.severity === "warning")).toBe(true);
  });

  it("reports incompatible partial argument pointing to both caller and callee contract", async () => {
    const source = '{% render "card", item: user.name %}';
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Liquid.parse(source);
        return yield* Liquid.checkProject(doc, baseContract, {
          contracts: {
            card: Type.record({ item: Type.record({ title: Type.string }) }),
          },
        });
      }).pipe(Effect.provide(Loader.memory({ card: "{{ item.title }}" }))),
    );
    expect(result.passed).toBe(false);
    const diag = result.diagnostics.find((d) => d.code === "PartialArgument");
    expect(diag).toBeDefined();
    expect(source.slice(diag!.span.start, diag!.span.end)).toBe(source);
    expect(diag!.related?.[0]?.span.sourceId).toBe("card");
  });
});

describe("custom Effect filter run handlers never execute during check()", () => {
  it("never invokes native filter run handlers (sync, failing, or service-requiring)", async () => {
    class SecretService extends Context.Service<SecretService, string>()("test/SecretService") {}
    class BoomError extends Data.TaggedError("BoomError")<Record<never, never>> {}

    let sideEffectCalls = 0;
    let serviceCalls = 0;
    let throwingCalls = 0;

    const registry = Filter.add(
      Filter.add(
        Filter.add(
          Filter.add(Builtins.registry, "spy_typed", {
            signature: { input: "string", output: "string", minArgs: 0, maxArgs: 0 },
            run: (v) =>
              Effect.sync(() => {
                sideEffectCalls++;
                return v;
              }),
          }),
          "spy_service",
          {
            signature: { input: "string", output: "string", minArgs: 0, maxArgs: 0 },
            run: (v) =>
              Effect.map(SecretService, (secret) => {
                serviceCalls++;
                return `${secret}:${v}`;
              }),
          },
        ),
        "spy_throw",
        {
          signature: { input: "any", output: "string", minArgs: 0, maxArgs: 0 },
          run: () => {
            throwingCalls++;
            throw new Error("must never be called during check()");
          },
        },
      ),
      "spy_fail_untyped",
      {
        run: () =>
          Effect.suspend(() => {
            sideEffectCalls++;
            return Effect.fail(new BoomError());
          }),
      },
    );

    const contract = Type.record({ name: Type.string });
    const typedResult = await check(
      "{{ name | spy_typed | spy_service | spy_throw }}",
      contract,
      {},
      registry,
    );
    expect(typedResult.passed).toBe(true);
    expect(typedResult.coverage).toBe("complete");

    const untypedResult = await check("{{ name | spy_fail_untyped }}", contract, {}, registry);
    expect(untypedResult.passed).toBe(false);
    expect(untypedResult.coverage).toBe("partial");

    expect(sideEffectCalls).toBe(0);
    expect(serviceCalls).toBe(0);
    expect(throwingCalls).toBe(0);
  });
});

describe("Liquid truthiness and equality guards", () => {
  const contract = Type.record({
    user: Type.optional(
      Type.record({
        name: Type.string,
        nickname: Type.union(Type.string, Type.nil),
        address: Type.optional(Type.record({ city: Type.string })),
        flag: Type.boolean,
        count: Type.number,
      }),
    ),
    label: Type.optional(Type.string),
  });

  it("narrows optional/nullable fields in if, elsif, else, unless, and/or, not, and ==/!=", async () => {
    // Nested prefix narrowing in if
    const nestedIf = await check(
      "{% if user.address %}{{ user.address.city }}{% endif %}",
      contract,
    );
    expect(nestedIf.passed).toBe(true);
    expect(nestedIf.coverage).toBe("complete");

    // Narrowing preserved across unrelated assignment inside if
    const unrelatedAssign = await check(
      '{% if user.address %}{% assign prefix = "City: " %}{{ prefix }}{{ user.address.city }}{% endif %}',
      contract,
    );
    expect(unrelatedAssign.passed).toBe(true);

    // Narrowing in unless ... else
    const unlessElse = await check(
      "{% unless user.address %}none{% else %}{{ user.address.city }}{% endunless %}",
      contract,
    );
    expect(unlessElse.passed).toBe(true);

    // Accessing absent field inside unless body still fails in strict mode
    const unlessBodyFail = await check(
      "{% unless user.address %}{{ user.address.city }}{% endunless %}",
      contract,
    );
    expect(unlessBodyFail.passed).toBe(false);
    expect(unlessBodyFail.diagnostics.some((d) => d.code === "OptionalAccess")).toBe(true);

    // Inequality guard != nil
    const neqNil = await check(
      "{% if user.address != nil %}{{ user.address.city }}{% endif %}",
      contract,
    );
    expect(neqNil.passed).toBe(true);

    // Equality guard == nil narrows else branch
    const eqNilElse = await check(
      "{% if user.address == nil %}missing{% else %}{{ user.address.city }}{% endif %}",
      contract,
    );
    expect(eqNilElse.passed).toBe(true);

    // Conjunction with and
    const andGuard = await check(
      "{% if user and user.nickname %}{{ user.nickname | upcase }}{% endif %}",
      contract,
    );
    expect(andGuard.passed).toBe(true);

    // Negated disjunction: unless a or b -> else narrows? No; if not a and not b -> else doesn't,
    // but if a == nil or b == nil -> else narrows BOTH a and b to non-nullish!
    const orNilElse = await check(
      "{% if user == nil or label == nil %}missing{% else %}{{ user.name }}:{{ label | upcase }}{% endif %}",
      contract,
    );
    expect(orNilElse.passed).toBe(true);
  });

  it("preserves Liquid truthiness for empty string, zero, and empty array", () => {
    expect(Type.present(Type.literal(""))).toEqual(Type.literal(""));
    expect(Type.present(Type.literal(0))).toEqual(Type.literal(0));
    expect(Type.present(Type.array(Type.string))).toEqual(Type.array(Type.string));
    expect(Type.falsy(Type.literal(""))).toEqual(Type.never);
    expect(Type.falsy(Type.literal(0))).toEqual(Type.never);
    expect(Type.falsy(Type.string)).toEqual(Type.never);
    expect(Type.falsy(Type.number)).toEqual(Type.never);
    expect(Type.falsy(Type.boolean)).toEqual(Type.literal(false));
    expect(Type.falsy(Type.optional(Type.string))).toEqual(Type.missing);
  });

  it("models default filter with and without allow_false", async () => {
    const c = Type.record({
      maybeText: Type.optional(Type.string),
      maybeFlag: Type.optional(Type.boolean),
    });

    const defaulted = await check('{{ maybeText | default: "Guest" | upcase }}', c);
    expect(defaulted.passed).toBe(true);

    // allow_false: true still strips Missing/Nil while keeping boolean false
    const allowFalseTrue = await check('{{ maybeFlag | default: "unset", allow_false: true }}', c);
    expect(allowFalseTrue.passed).toBe(true);
    expect(allowFalseTrue.diagnostics).toEqual([]);

    // allow_false: false strips false as well as Missing/Nil
    const allowFalseFalse = await check(
      '{{ false | default: "fallback", allow_false: false | upcase }}',
      c,
    );
    expect(allowFalseFalse.passed).toBe(true);
  });
});

describe("assignments, branch joins, loops, and bounded widening", () => {
  const contract = Type.record({
    flag: Type.boolean,
    name: Type.string,
    items: Type.array(Type.record({ price: Type.number, tag: Type.string })),
    dict: Type.record({ a: Type.number, b: Type.number }),
  });

  it("infers assignments, captures, and branch joins accurately", async () => {
    // Definite assignment across both branches
    const definite = await check(
      '{% if flag %}{% assign x = "a" %}{% else %}{% assign x = "b" %}{% endif %}{{ x | upcase }}',
      contract,
    );
    expect(definite.passed).toBe(true);

    // Partial assignment only in one branch -> optional after join
    const partial = await check('{% if flag %}{% assign y = "a" %}{% endif %}{{ y }}', contract);
    expect(partial.passed).toBe(false);
    expect(partial.diagnostics.some((d) => d.code === "OptionalValue")).toBe(true);

    // Overriding a required contract field in one branch stays non-optional after join
    const overrideRequired = await check(
      '{% if flag %}{% assign name = "override" %}{% endif %}{{ name | upcase }}',
      contract,
    );
    expect(overrideRequired.passed).toBe(true);

    // Capture always produces string
    const captured = await check(
      "{% capture out %}{{ name }}{% endcapture %}{{ out | upcase }}",
      contract,
    );
    expect(captured.passed).toBe(true);
  });

  it("handles loop-carried accumulators via bounded fixed-point widening", async () => {
    const acc = await check(
      "{% assign total = 0 %}{% for item in items %}{% assign total = total | plus: item.price %}{% endfor %}{{ total | plus: 1 }}",
      contract,
    );
    expect(acc.passed).toBe(true);
    expect(acc.coverage).toBe("complete");
    expect(acc.diagnostics).toEqual([]);

    // Loop-only assignment remains optional after loop (0-iteration path)
    const loopOnly = await check(
      "{% for item in items %}{% assign lastTag = item.tag %}{% endfor %}{{ lastTag }}",
      contract,
    );
    expect(loopOnly.passed).toBe(false);
    expect(loopOnly.diagnostics.some((d) => d.code === "OptionalValue")).toBe(true);
  });

  it("supports record iteration tuple item types and clears outer refinements on loop variable", async () => {
    const recLoop = await check(
      "{% for pair in dict %}{{ pair[0] | default: '' | upcase }}={{ pair[1] | default: 0 | plus: 1 }}{% endfor %}",
      contract,
    );
    expect(recLoop.passed).toBe(true);

    // Loop variable shadows outer refinement of same name
    const shadow = await check(
      "{% if name %}{% for name in items %}{{ name.tag | upcase }}{% endfor %}{% endif %}",
      contract,
    );
    expect(shadow.passed).toBe(true);
  });

  it("widens large literal unions to primitive and emits coverage reason if structural union exceeds bound", async () => {
    // 35 string literals widen cleanly to T.string
    const litUnion = Type.union(...Array.from({ length: 35 }, (_, i) => Type.literal(`k${i}`)));
    expect(litUnion).toEqual(Type.string);

    // >32 distinct structural record shapes exceed MAX_UNION_MEMBERS and widen to Unknown
    const hugeStructUnion = Type.union(
      ...Array.from({ length: 35 }, (_, i) => Type.record({ [`f${i}`]: Type.number })),
    );
    expect(hugeStructUnion).toEqual(Type.unknown);

    // Template constructing >32 distinct structural record types across branches triggers coverage reason
    const fields: Record<string, Type.Type> = { flag: Type.boolean };
    for (let i = 0; i < 34; i++) fields[`r${i}`] = Type.record({ [`k${i}`]: Type.number });
    const branches = Array.from(
      { length: 34 },
      (_, i) => `${i === 0 ? "{% if flag %}" : "{% elsif flag %}"}{% assign x = r${i} %}`,
    ).join("");
    const result = await check(
      `${branches}{% else %}{% assign x = r0 %}{% endif %}`,
      Type.record(fields),
    );
    expect(result.coverage).toBe("partial");
    expect(result.passed).toBe(false);
    expect(result.coverageReasons).toContain("Union type exceeded maximum size");
  });
});

describe("property, index, operator, filter, and mode diagnostics", () => {
  const contract = Type.record({
    num: Type.number,
    str: Type.string,
    flag: Type.boolean,
    arr: Type.array(Type.number),
    tup: Type.tuple(Type.string, Type.number),
    maybeStr: Type.optional(Type.string),
  });

  it("diagnoses invalid receiver, invalid index, and invalid string properties", async () => {
    const invalidReceiver = await check("{{ num.foo }}", contract);
    expect(invalidReceiver.passed).toBe(false);
    expect(invalidReceiver.diagnostics.some((d) => d.code === "InvalidReceiver")).toBe(true);

    const invalidIndex = await check('{{ arr["bad"] }}', contract);
    expect(invalidIndex.passed).toBe(false);
    expect(invalidIndex.diagnostics.some((d) => d.code === "InvalidIndex")).toBe(true);

    const badStrProp = await check("{{ str.first }}", contract);
    expect(badStrProp.passed).toBe(false);
    expect(badStrProp.diagnostics.some((d) => d.code === "UnknownProperty")).toBe(true);
  });

  it("diagnoses operator domain errors for comparisons, contains, and ranges", async () => {
    const badCmp = await check("{% if num > str %}x{% endif %}", contract);
    expect(badCmp.passed).toBe(false);
    expect(badCmp.diagnostics.some((d) => d.code === "InvalidComparison")).toBe(true);

    const okCmp = await check("{% if num > 1 and str < 'z' %}x{% endif %}", contract);
    expect(okCmp.passed).toBe(true);

    const badContainsReceiver = await check("{% if num contains '1' %}x{% endif %}", contract);
    expect(badContainsReceiver.passed).toBe(false);
    expect(badContainsReceiver.diagnostics.some((d) => d.code === "InvalidOperator")).toBe(true);

    const badContainsOperand = await check("{% if str contains num %}x{% endif %}", contract);
    expect(badContainsOperand.passed).toBe(false);
    expect(badContainsOperand.diagnostics.some((d) => d.code === "InvalidOperator")).toBe(true);

    const okContains = await check(
      "{% if str contains 'a' and arr contains num %}x{% endif %}",
      contract,
    );
    expect(okContains.passed).toBe(true);

    const badRange = await check("{% for i in (str..5) %}{{ i }}{% endfor %}", contract);
    expect(badRange.passed).toBe(false);
    expect(badRange.diagnostics.some((d) => d.code === "InvalidRange")).toBe(true);
  });

  it("checks built-in collection filters cleanly in strict mode", async () => {
    const result = await check(
      "{{ arr | uniq | sort | compact | push: 5 | slice: 0, 2 | first | default: 0 | plus: 1 }}",
      contract,
    );
    expect(result.passed).toBe(true);
    expect(result.coverage).toBe("complete");
  });

  it("enforces strict mode vs relaxes coercion/presence diagnostics in compatibility mode", async () => {
    const template = '{{ maybeStr }}{{ str | plus: "2" }}{% if num > str %}x{% endif %}';

    const strict = await check(template, contract, { mode: "strict" });
    expect(strict.passed).toBe(false);
    expect(
      strict.diagnostics.some((d) => d.code === "OptionalValue" && d.severity === "error"),
    ).toBe(true);
    expect(strict.diagnostics.some((d) => d.code === "FilterInput" && d.severity === "error")).toBe(
      true,
    );
    expect(
      strict.diagnostics.some((d) => d.code === "FilterArgument" && d.severity === "error"),
    ).toBe(true);
    expect(
      strict.diagnostics.some((d) => d.code === "InvalidComparison" && d.severity === "error"),
    ).toBe(true);

    const compat = await check(template, contract, { mode: "compatibility" });
    expect(compat.passed).toBe(true);
    expect(compat.diagnostics.length).toBeGreaterThan(0);
    expect(compat.diagnostics.every((d) => d.severity === "warning")).toBe(true);
  });

  it("orders diagnostics deterministically by span, code, and message", async () => {
    const source = "{{ num.b }}{{ num.a }}{{ arr['x'] }}";
    const r1 = await check(source, contract);
    const r2 = await check(source, contract);
    expect(r1.diagnostics).toEqual(r2.diagnostics);
    for (let i = 1; i < r1.diagnostics.length; i++) {
      const prev = r1.diagnostics[i - 1]!;
      const curr = r1.diagnostics[i]!;
      expect(prev.span.start).toBeLessThanOrEqual(curr.span.start);
    }
  });

  it("refuses to pass strict mode when local check encounters an unchecked partial", async () => {
    const strict = await check('{% render "child" %}', contract, { mode: "strict" });
    expect(strict.coverage).toBe("partial");
    expect(strict.passed).toBe(false);
    expect(strict.coverageReasons).toContain("Partial contract has not been checked");

    const compat = await check('{% render "child" %}', contract, { mode: "compatibility" });
    expect(compat.coverage).toBe("partial");
    expect(compat.passed).toBe(true);
  });
});

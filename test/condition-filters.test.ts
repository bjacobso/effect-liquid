import { Cause, Effect, Exit, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import { RenderError } from "../src/Diagnostic.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";
import * as Type from "../src/Type.js";
import { isArray, stringify } from "../src/Value.js";

const containsFilter: Filter.NativeFilter = {
  run: (input, args) => {
    const needle = args[0];
    if (isArray(input)) {
      return Effect.succeed(input.some((item) => item === needle));
    }
    if (typeof input === "string") {
      return Effect.succeed(input.includes(stringify(needle)));
    }
    return Effect.succeed(false);
  },
  signature: {
    minArgs: 1,
    maxArgs: 1,
    input: "any",
    output: "boolean",
    argument: "string",
  },
};

const customFilters = Builtins.registry.pipe(Filter.add("contains", containsFilter));

const render = (
  source: string,
  context: Record<string, unknown> = {},
  filters: typeof customFilters = Builtins.registry,
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (doc) => Liquid.render(doc, context, filters)).pipe(
      Effect.provide(Liquid.layer),
    ),
  );

describe("filter pipelines inside conditions", () => {
  it("supports onboarded multi-select contains filter pattern in if", async () => {
    const template =
      '{%- if form.multi_select_7574 | contains: "Option 1" -%}matched{%- else -%}missed{%- endif -%}';
    expect(
      await render(
        template,
        { form: { multi_select_7574: ["Option 1", "Option 2"] } },
        customFilters,
      ),
    ).toBe("matched");
    expect(
      await render(template, { form: { multi_select_7574: ["Option 2"] } }, customFilters),
    ).toBe("missed");
    expect(await render(template, { form: {} }, customFilters)).toBe("missed");
  });

  it("supports built-in filters in if, elsif, and unless conditions", async () => {
    expect(await render('{% if a | upcase == "X" %}yes{% else %}no{% endif %}', { a: "x" })).toBe(
      "yes",
    );
    expect(
      await render("{% if a == b | upcase %}yes{% else %}no{% endif %}", { a: "X", b: "x" }),
    ).toBe("yes");
    expect(
      await render("{% if a | downcase == b | downcase %}yes{% else %}no{% endif %}", {
        a: "Hello",
        b: "HELLO",
      }),
    ).toBe("yes");
    expect(
      await render('{% if name | strip | downcase == "alice" %}yes{% else %}no{% endif %}', {
        name: "  Alice  ",
      }),
    ).toBe("yes");
    expect(
      await render(
        '{% if role | downcase == "admin" %}admin{% elsif role | downcase == "editor" %}editor{% else %}guest{% endif %}',
        { role: "EDITOR" },
      ),
    ).toBe("editor");
    expect(
      await render(
        '{% unless form.multi_select_7574 | contains: "Blocked" %}allowed{% else %}denied{% endunless %}',
        { form: { multi_select_7574: ["Option 1"] } },
        customFilters,
      ),
    ).toBe("allowed");
    expect(
      await render(
        '{% unless form.multi_select_7574 | contains: "Blocked" %}allowed{% else %}denied{% endunless %}',
        { form: { multi_select_7574: ["Blocked"] } },
        customFilters,
      ),
    ).toBe("denied");
  });

  it("supports logical and, or, not, contains operator, and named filter args with condition filters", async () => {
    expect(
      await render('{% if a | default: "b" and c | size > 0 %}yes{% else %}no{% endif %}', {
        a: null,
        c: [1, 2],
      }),
    ).toBe("yes");
    expect(
      await render('{% if a | default: "b" and c | size > 0 %}yes{% else %}no{% endif %}', {
        a: null,
        c: [],
      }),
    ).toBe("no");
    expect(
      await render(
        '{% if form.multi_select_7574 | contains: "Option 1" and form.multi_select_7574 | contains: "Option 2" %}both{% else %}not-both{% endif %}',
        { form: { multi_select_7574: ["Option 1", "Option 2"] } },
        customFilters,
      ),
    ).toBe("both");
    expect(
      await render("{% if a | size == 2 or b | size == 1 %}yes{% else %}no{% endif %}", {
        a: [1],
        b: [2],
      }),
    ).toBe("yes");
    expect(
      await render(
        '{% if not form.multi_select_7574 | contains: "Option 3" %}absent{% else %}present{% endif %}',
        { form: { multi_select_7574: ["Option 1"] } },
        customFilters,
      ),
    ).toBe("absent");
    expect(
      await render('{% if csv | split: "," contains "b" %}yes{% else %}no{% endif %}', {
        csv: "a,b,c",
      }),
    ).toBe("yes");
    expect(
      await render("{% if flag | default: true, allow_false: true %}yes{% else %}no{% endif %}", {
        flag: false,
      }),
    ).toBe("no");
  });

  it("continues rejecting malformed filter syntax in conditions", async () => {
    for (const source of [
      "{% if x | %}{% endif %}",
      "{% if x || y %}{% endif %}",
      "{% if | %}{% endif %}",
      "{% unless x | %}{% endunless %}",
      "{% if x and x | %}{% endif %}",
    ]) {
      await expect(Effect.runPromise(Liquid.parse(source))).rejects.toThrow();
    }
  });

  it("extracts variable reads from condition filter pipelines during analysis", async () => {
    const source =
      "{%- if form.multi_select_7574 | contains: target -%}" +
      "ok" +
      "{%- elsif user.name | default: fallback | upcase == expected -%}" +
      "alt" +
      "{%- endif -%}" +
      "{%- unless items | size > min_count -%}small{%- endunless -%}";
    const doc = await Effect.runPromise(Liquid.parse(source));
    const analysis = await Effect.runPromise(Liquid.analyze(doc, customFilters));

    expect(analysis.externalPaths).toEqual([
      "form.multi_select_7574",
      "target",
      "user.name",
      "fallback",
      "expected",
      "items",
      "min_count",
    ]);
    expect(analysis.coverage).toBe("complete");
    const firstOcc = analysis.occurrences[0]!;
    expect(source.slice(firstOcc.span.start, firstOcc.span.end)).toBe("form.multi_select_7574");
  });

  it("typechecks condition filter pipelines cleanly and reports real errors", async () => {
    const contract = Type.record({
      form: Type.record({
        multi_select_7574: Type.optional(Type.array(Type.string)),
      }),
      user: Type.record({
        name: Type.string,
        nickname: Type.optional(Type.string),
      }),
      items: Type.array(Type.string),
    });

    const validTemplate =
      '{%- if form.multi_select_7574 | contains: "Option 1" -%}' +
      "one" +
      '{%- elsif user.name | upcase == "ALICE" and items | size > 0 -%}' +
      "two" +
      '{%- elsif user.nickname | default: "" | downcase == "ali" -%}' +
      "three" +
      "{%- endif -%}";
    const validDoc = await Effect.runPromise(Liquid.parse(validTemplate));
    const validCheck = await Effect.runPromise(Liquid.check(validDoc, contract, {}, customFilters));
    expect(validCheck.passed).toBe(true);
    expect(validCheck.diagnostics).toEqual([]);

    const badPropertyDoc = await Effect.runPromise(
      Liquid.parse('{% if form.missing_field | contains: "Option 1" %}x{% endif %}'),
    );
    const badPropertyCheck = await Effect.runPromise(
      Liquid.check(badPropertyDoc, contract, {}, customFilters),
    );
    expect(badPropertyCheck.passed).toBe(false);
    expect(badPropertyCheck.diagnostics.some((d) => d.code === "UnknownProperty")).toBe(true);

    const badInputDoc = await Effect.runPromise(
      Liquid.parse('{% if user.name | array_to_sentence_string == "X" %}x{% endif %}'),
    );
    const badInputCheck = await Effect.runPromise(
      Liquid.check(badInputDoc, contract, {}, customFilters),
    );
    expect(badInputCheck.passed).toBe(false);
    expect(badInputCheck.diagnostics.some((d) => d.code === "FilterInput")).toBe(true);

    const badComparisonDoc = await Effect.runPromise(
      Liquid.parse('{% if items | size > "nope" %}x{% endif %}'),
    );
    const badComparisonCheck = await Effect.runPromise(
      Liquid.check(badComparisonDoc, contract, {}, customFilters),
    );
    expect(badComparisonCheck.passed).toBe(false);
    expect(badComparisonCheck.diagnostics.some((d) => d.code === "InvalidComparison")).toBe(true);
  });

  it("integrates jsTruthy, lenientIf, preserveTimezones, Date host values, undefined vs null, FilterCallContext.get, and condition filters", async () => {
    const onboardedFilters = customFilters.pipe(
      Filter.add("format_money", {
        run: (input, _args, _named, ctx) => {
          const locale = ctx?.get?.("localeWithRegion") ?? "en-US";
          return Effect.succeed(`${String(locale)}:$${String(input)}`);
        },
        signature: { input: "any", output: "string", minArgs: 0, maxArgs: 0 },
      }),
    );

    const onboardedLayer = Layer.merge(
      Render.layer({
        jsTruthy: true,
        strictVariables: true,
        lenientIf: true,
        preserveTimezones: true,
      }),
      Loader.memory(),
    );

    const template = [
      '{%- if form.multi_select | contains: "Option 1" -%}',
      'Start {{ employee.startDate | date: "%Y-%m-%d %H:%M %z" }}',
      " | {% if employee.note %}note{% else %}no-note{% endif %}",
      " | {% if payment.amount %}paid{% else %}unpaid{% endif %}",
      " | {{ payment.amount | default: 0 | format_money }}",
      "{%- endif -%}",
    ].join("");

    const doc = await Effect.runPromise(Liquid.parse(template));
    const baseContext = {
      localeWithRegion: "en-CA",
      form: { multi_select: ["Option 1", "Option 2"] },
      employee: {
        startDate: new Date("2025-06-01T14:00:00.000Z"),
        note: "",
      },
    };

    // With { amount: null }: jsTruthy treats "" and null as falsy, lenientIf + strictVariables allows null,
    // Date formats with preserveTimezones, and format_money reads localeWithRegion via ctx.get.
    const withNull = await Effect.runPromise(
      Liquid.render(doc, { ...baseContext, payment: { amount: null } }, onboardedFilters).pipe(
        Effect.provide(onboardedLayer),
      ),
    );
    expect(withNull).toBe("Start 2025-06-01 14:00 +0000 | no-note | unpaid | en-CA:$0");

    // With { amount: undefined }: lenientIf allows undefined in `if` and before `default`, producing the same fallback.
    const withUndefined = await Effect.runPromise(
      Liquid.render(doc, { ...baseContext, payment: { amount: undefined } }, onboardedFilters).pipe(
        Effect.provide(onboardedLayer),
      ),
    );
    expect(withUndefined).toBe("Start 2025-06-01 14:00 +0000 | no-note | unpaid | en-CA:$0");

    // In bare output under strictVariables + lenientIf, { amount: null } succeeds while { amount: undefined } fails with MissingVariable.
    const bareDoc = await Effect.runPromise(Liquid.parse("{{ payment.amount }}"));
    expect(
      await Effect.runPromise(
        Liquid.render(bareDoc, { payment: { amount: null } }, onboardedFilters).pipe(
          Effect.provide(onboardedLayer),
        ),
      ),
    ).toBe("");

    const undefinedExit = await Effect.runPromiseExit(
      Liquid.render(bareDoc, { payment: { amount: undefined } }, onboardedFilters).pipe(
        Effect.provide(onboardedLayer),
      ),
    );
    expect(Exit.isFailure(undefinedExit)).toBe(true);
    if (Exit.isFailure(undefinedExit)) {
      const failure = Cause.findErrorOption(undefinedExit.cause);
      expect(Option.isSome(failure)).toBe(true);
      if (Option.isSome(failure)) {
        expect(failure.value).toBeInstanceOf(RenderError);
        expect((failure.value as RenderError).code).toBe("MissingVariable");
      }
    }
  });
});

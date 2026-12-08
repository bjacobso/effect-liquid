import { Cause, Effect, Exit, Layer, Option } from "effect";
import { Liquid as LiquidJS } from "liquidjs";
import { describe, expect, it } from "vitest";
import { RenderError } from "../src/Diagnostic.js";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Source from "../src/Source.js";
import * as Loader from "../src/TemplateLoader.js";
import * as Value from "../src/Value.js";

const renderWith = (template: string, context: unknown, config: Partial<Render.Config> = {}) =>
  Effect.runPromise(
    Liquid.parse(template).pipe(
      Effect.flatMap((doc) => Liquid.render(doc, context)),
      Effect.provide(Layer.merge(Render.layer(config), Loader.memory())),
    ),
  );

const renderExitWith = (template: string, context: unknown, config: Partial<Render.Config> = {}) =>
  Effect.runPromiseExit(
    Liquid.parse(template).pipe(
      Effect.flatMap((doc) => Liquid.render(doc, context)),
      Effect.provide(Layer.merge(Render.layer(config), Loader.memory())),
    ),
  );

describe("Date host values", () => {
  const sample = new Date("2025-03-15T12:30:45.000Z");

  it("renders raw Date instances via String(date) matching LiquidJS", async () => {
    const jsEngine = new LiquidJS({ timezoneOffset: 0 });
    const expected = await jsEngine.parseAndRender("{{ d }}", { d: sample });
    const actual = await renderWith("{{ d }}", { d: sample });
    expect(actual).toBe(expected);
  });

  it("supports Date instances across all date filters", async () => {
    const jsEngine = new LiquidJS({ timezoneOffset: 0 });
    const templates = [
      '{{ d | date: "%Y-%m-%d" }}',
      '{{ d | date: "%Y-%m-%d %H:%M:%S %z" }}',
      "{{ d | date }}",
      '{{ d | date: "%Y-%m-%d %H:%M", "America/New_York" }}',
      "{{ d | date_to_xmlschema }}",
      "{{ d | date_to_rfc822 }}",
      "{{ d | date_to_string }}",
      '{{ d | date_to_string: "ordinal", "US" }}',
      "{{ d | date_to_long_string }}",
      '{{ d | date_to_long_string: "ordinal" }}',
    ];
    for (const template of templates) {
      const expected = await jsEngine.parseAndRender(template, { d: sample });
      const actual = await renderWith(template, { d: sample });
      expect(actual, template).toBe(expected);
    }
  });

  it("supports Date instances with timezoneOffset and preserveTimezones", async () => {
    expect(
      await renderWith(
        '{{ d | date: "%Y-%m-%d %H:%M %z" }}',
        { d: sample },
        { timezoneOffset: 300 },
      ),
    ).toBe("2025-03-15 07:30 -0500");

    expect(
      await renderWith(
        '{{ d | date: "%Y-%m-%d %H:%M %z" }}',
        { d: sample },
        { preserveTimezones: true },
      ),
    ).toBe("2025-03-15 12:30 +0000");

    expect(
      await renderWith(
        '{{ d | date: "%Y-%m-%d %H:%M %z" }}',
        { d: sample },
        { preserveTimezones: true, timezoneOffset: -120 },
      ),
    ).toBe("2025-03-15 14:30 +0200");
  });

  it("supports Date instances nested in Prisma-like records and arrays", async () => {
    const context = {
      employee: {
        id: "emp_1",
        name: "Ada Lovelace",
        startDate: new Date("2025-06-01T00:00:00.000Z"),
        milestones: [
          { label: "Kickoff", dueAt: new Date("2025-06-02T09:00:00.000Z") },
          { label: "Review", dueAt: new Date("2025-09-01T17:30:00.000Z") },
        ],
      },
    };
    const out = await renderWith(
      '{{ employee.name }} starts {{ employee.startDate | date: "%Y-%m-%d" }}: {% for m in employee.milestones %}{{ m.label }}={{ m.dueAt | date: "%b %d" }};{% endfor %}',
      context,
    );
    expect(out).toBe("Ada Lovelace starts 2025-06-01: Kickoff=Jun 02;Review=Sep 01;");
  });

  it("clones Date instances during normalization so caller mutation cannot affect normalized values", async () => {
    const at = Source.span("test", 0, 1);
    const original = new Date("2025-03-15T12:30:00.000Z");
    const normalized = (await Effect.runPromise(Value.normalize({ d: original }, at))) as {
      readonly d: Date;
    };
    expect(Value.isDate(normalized.d)).toBe(true);
    expect(normalized.d).not.toBe(original);
    expect(normalized.d.getTime()).toBe(original.getTime());

    original.setUTCFullYear(1999);
    expect(normalized.d.getUTCFullYear()).toBe(2025);
  });

  it("handles invalid Date (NaN) safely and consistently with LiquidJS", async () => {
    const jsEngine = new LiquidJS({ timezoneOffset: 0 });
    const bad = new Date(Number.NaN);
    for (const template of [
      "{{ d }}",
      '{{ d | date: "%Y-%m-%d" }}',
      "{{ d | json }}",
      "{% if d %}truthy{% else %}falsy{% endif %}",
    ]) {
      const expected = await jsEngine.parseAndRender(template, { d: bad });
      const actual = await renderWith(template, { d: bad });
      expect(actual, template).toBe(expected);
    }
  });

  it("supports json filter, comparisons, numeric coercion, and default on Date instances", async () => {
    const jsEngine = new LiquidJS({ timezoneOffset: 0 });
    const d1 = new Date("2025-03-15T12:30:00.000Z");
    const d2 = new Date("2025-03-15T12:30:00.000Z");
    const d3 = new Date("2025-03-16T12:30:00.000Z");

    const cases: readonly [string, Record<string, unknown>][] = [
      ["{{ d1 | json }}", { d1 }],
      ["{% if d1 == d2 %}eq{% else %}ne{% endif %}", { d1, d2 }],
      ["{% assign copy = d1 %}{% if copy == d1 %}eq{% else %}ne{% endif %}", { d1 }],
      ["{% if d1 < d3 %}lt{% else %}ge{% endif %}", { d1, d3 }],
      ["{% if d3 > d1 %}gt{% else %}le{% endif %}", { d1, d3 }],
      ['{{ d1 | default: "fallback" }}', { d1 }],
      ["{{ d1 | plus: 0 }}", { d1 }],
      ["{{ d1 | size }}:{{ d1.size }}", { d1 }],
    ];
    for (const [template, ctx] of cases) {
      const expected = await jsEngine.parseAndRender(template, ctx);
      const actual = await renderWith(template, ctx);
      expect(actual, template).toBe(expected);
    }
  });

  it("returns false without throwing for ordered comparisons on objects or arrays", async () => {
    const jsEngine = new LiquidJS();
    const cases: readonly [string, Record<string, unknown>][] = [
      ["{% if x > 0 %}yes{% else %}no{% endif %}", { x: { a: 1 } }],
      ["{% if x < 0 %}yes{% else %}no{% endif %}", { x: { a: 1 } }],
      ["{% if x >= 0 %}yes{% else %}no{% endif %}", { x: { a: 1 } }],
      ["{% if x <= 0 %}yes{% else %}no{% endif %}", { x: { a: 1 } }],
      ["{% if 0 < x %}yes{% else %}no{% endif %}", { x: { a: 1 } }],
      ["{% if x > y %}yes{% else %}no{% endif %}", { x: { a: 1 }, y: { a: 2 } }],
      ["{% if x > 0 %}yes{% else %}no{% endif %}", { x: [{ a: 1 }] }],
    ];
    for (const [template, ctx] of cases) {
      const actual = await renderWith(template, ctx);
      expect(actual, template).toBe("no");
      if (!Array.isArray(ctx.x)) {
        const expected = await jsEngine.parseAndRender(template, ctx);
        expect(actual, template).toBe(expected);
      }
    }
  });

  it("still rejects Date subclasses, fake Date prototypes, arbitrary class instances, getters, and cycles", async () => {
    const at = Source.span("test", 0, 1);
    const expectInvalid = async (input: unknown, message: string) => {
      const exit = await Effect.runPromiseExit(Value.normalize(input, at));
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(RenderError);
          expect(failure.value.code).toBe("InvalidContext");
          expect(failure.value.message).toBe(message);
        }
      }
    };

    class SubDate extends Date {}
    class CustomClass {
      x = 1;
    }
    const fakeDate = Object.create(Date.prototype);
    const withGetter = {};
    Object.defineProperty(withGetter, "x", { get: () => 1, enumerable: true });
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;

    await expectInvalid(new SubDate(), "Expected plain record");
    await expectInvalid(fakeDate, "Expected plain record");
    await expectInvalid(new CustomClass(), "Expected plain record");
    await expectInvalid(new Map(), "Expected plain record");
    await expectInvalid(withGetter, "Accessors are unsupported");
    await expectInvalid(cyclic, "Cyclic context");
  });
});

describe("undefined vs null own properties under strictVariables", () => {
  it("treats { amount: undefined } as MissingVariable before filters under strictVariables: true", async () => {
    for (const [template, ctx] of [
      ["{{ amount }}", { amount: undefined }],
      ["{{ amount | default: 0 }}", { amount: undefined }],
      ["{{ amount | plus: 1 }}", { amount: undefined }],
      ["{{ payment.amount }}", { payment: { amount: undefined } }],
      ["{{ payment.amount | default: 0 }}", { payment: { amount: undefined } }],
    ] as const) {
      const exit = await renderExitWith(template, ctx, { strictVariables: true });
      expect(Exit.isFailure(exit), template).toBe(true);
      if (Exit.isFailure(exit)) {
        const failure = Cause.findErrorOption(exit.cause);
        expect(Option.isSome(failure)).toBe(true);
        if (Option.isSome(failure)) {
          expect(failure.value).toBeInstanceOf(RenderError);
          expect((failure.value as RenderError).code).toBe("MissingVariable");
        }
      }
    }
  });

  it("passes { amount: null } through to output and filters under strictVariables: true", async () => {
    expect(await renderWith("{{ amount }}", { amount: null }, { strictVariables: true })).toBe("");
    expect(
      await renderWith("{{ amount | default: 0 }}", { amount: null }, { strictVariables: true }),
    ).toBe("0");
    expect(
      await renderWith("{{ amount | json }}", { amount: null }, { strictVariables: true }),
    ).toBe("null");
    expect(
      await renderWith(
        "{{ payment.amount | default: 'N/A' }}",
        { payment: { amount: null } },
        { strictVariables: true },
      ),
    ).toBe("N/A");
  });

  it("handles { amount: undefined } and { amount: null } consistently under strictVariables: false", async () => {
    const jsEngine = new LiquidJS({ strictVariables: false });
    const cases: readonly [string, Record<string, unknown>][] = [
      ["{{ amount }}", { amount: undefined }],
      ["{{ amount }}", { amount: null }],
      ["{{ amount | default: 0 }}", { amount: undefined }],
      ["{{ amount | default: 0 }}", { amount: null }],
      ["{{ amount | json }}", { amount: undefined }],
      ["{{ amount | json }}", { amount: null }],
      ["{% if amount %}yes{% else %}no{% endif %}", { amount: undefined }],
      ["{% if amount %}yes{% else %}no{% endif %}", { amount: null }],
    ];
    for (const [template, ctx] of cases) {
      const expected = await jsEngine.parseAndRender(template, ctx);
      const actual = await renderWith(template, ctx, { strictVariables: false });
      expect(actual, template).toBe(expected);
    }
  });

  it("preserves array holes and [undefined] as null", async () => {
    const at = Source.span("test", 0, 1);
    const sparse: unknown[] = [];
    sparse[1] = "b";
    expect(await Effect.runPromise(Value.normalize([undefined, null, 1], at))).toEqual([
      null,
      null,
      1,
    ]);
    expect(await Effect.runPromise(Value.normalize(sparse, at))).toEqual([null, "b"]);
  });
});

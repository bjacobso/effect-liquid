import { Effect, Result, Layer } from "effect";
import { Liquid as Reference } from "liquidjs";
import { describe, expect, it } from "vitest";
import * as DateFilters from "../src/DateFilters.js";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";
import * as Type from "../src/Type.js";

const run = (source: string, context: object = {}, options: Partial<Render.Config> = {}) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) => Liquid.render(document, context)).pipe(
      Effect.provide(Layer.merge(Render.layer(options), Loader.memory())),
    ),
  );

describe("date filters", () => {
  it.each([
    "{{ '2020-06-15 14:30:45' | date: '%Y-%m-%d %H:%M:%S' }}",
    "{{ '2020-03-01' | date: '%A %j %U %W' }}",
    "{{ 1152098955 | date: '%Y-%m-%d' }}",
    "{{ '2020-06-15' | date: '%-d %_d %0d %#B' }}",
    "{{ '2020-06-15' | date_to_string: 'ordinal', 'US' }}",
    "{{ 'invalid' | date: '%Y' }}",
  ])("matches pinned date behavior for %s", async (source) => {
    expect(await run(source)).toBe(
      await new Reference({ timezoneOffset: 0 }).parseAndRender(source),
    );
  });
  it("exposes date output to the checker", async () => {
    const document = await Effect.runPromise(Liquid.parse("{{ timestamp | date: '%Y' | upcase }}"));
    const result = await Effect.runPromise(
      Liquid.check(document, Type.record({ timestamp: Type.string })),
    );
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain("UnknownCoverage");
  });
  it.each([
    '{{ "1990-12-31T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S %z %s", 360 }}',
    '{{ "1990-12-31T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S %Z", "Asia/Colombo" }}',
    '{{ "2021-01-01T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S %z", "America/New_York" }}',
    '{{ "2021-06-01T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S %z", "America/New_York" }}',
    '{{ "2022-12-08T03:22:18.000Z" | date: nil, "America/Cayman" }}',
  ])("formats the requested timezone for %s", async (source) => {
    expect(await run(source)).toBe(
      await new Reference({ timezoneOffset: 0 }).parseAndRender(source),
    );
  });
  it("reports an invalid timezone as a located filter error", async () => {
    const result = await Effect.runPromise(
      Effect.result(
        Effect.flatMap(
          Liquid.parse('{{ "2021-01-01" | date: "%Y", "Invalid/Timezone" }}'),
          (document) => Liquid.render(document, {}),
        ).pipe(Effect.provide(Liquid.layer)),
      ),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({ _tag: "FilterFailure", name: "date" });
  });

  describe("render date options", () => {
    it.each([
      {
        name: "dateFormat default override with numeric timezoneOffset",
        source: '{{ "2022-12-08T13:30:18.000Z" | date }}',
        options: { timezoneOffset: -330, dateFormat: "%d%q of %b %Y at %I:%M %P" },
      },
      {
        name: "explicit format argument overrides dateFormat",
        source: '{{ "1990-12-31T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S" }}',
        options: { timezoneOffset: -330, dateFormat: "%d%q of %b %Y at %I:%M %P" },
      },
      {
        name: "numeric timezoneOffset with default format",
        source: '{{ "2022-12-08T03:22:18.000Z" | date }}',
        options: { timezoneOffset: 360 },
      },
      {
        name: "numeric timezoneOffset leaves %s invariant",
        source: '{{ "2026-06-30T21:00:00Z" | date: "%s" }}',
        options: { timezoneOffset: 360 },
      },
      {
        name: "negative numeric timezoneOffset",
        source: '{{ "2021-10-06T07:31:00Z" | date: "%Y-%m-%d %H:%M %p %z" }}',
        options: { timezoneOffset: -600 },
      },
      {
        name: "IANA timezoneOffset with %Z",
        source: '{{ "1990-12-31T23:00:00.000Z" | date: "%Y-%m-%dT%H:%M:%S %Z" }}',
        options: { timezoneOffset: "Australia/Brisbane" },
      },
      {
        name: "Etc/GMT timezoneOffset",
        source: '{{ "2023-04-05T12:00:00Z" | date: "%Y-%m-%dT%H:%M:%S%z" }}',
        options: { timezoneOffset: "Etc/GMT" },
      },
      {
        name: "locale zh-CN short weekday",
        source: '{{ "2024-07-21T20:24:00.000Z" | date: "%a", "America/New_York" }}',
        options: { locale: "zh-CN" },
      },
      {
        name: "locale zh-CN short month",
        source: '{{ "2024-07-31T20:24:00.000Z" | date: "%b", "Asia/Shanghai" }}',
        options: { locale: "zh-CN" },
      },
      {
        name: "empty string locale falls back safely",
        source: '{{ "2024-07-31T20:24:00.000Z" | date: "%b", "Asia/Shanghai" }}',
        options: { locale: "" },
      },
      {
        name: "preserveTimezones with ISO offset +02:30",
        source: '{{ "1990-12-31T23:00:00+02:30" | date: "%Y-%m-%dT%H:%M:%S %z" }}',
        options: { preserveTimezones: true, locale: "en-US" },
      },
      {
        name: "preserveTimezones with RFC2822 offset -0100",
        source: '{{ "2025-01-02 03:04:05 -0100" | date }}',
        options: { preserveTimezones: true, locale: "en-US" },
      },
      {
        name: "preserveTimezones with naive datetime",
        source: '{{ "1990-12-31T23:00:00" | date: "%Y-%m-%dT%H:%M:%S" }}',
        options: { preserveTimezones: true, locale: "en-US" },
      },
      {
        name: "preserveTimezones wins over timezoneOffset",
        source: '{{ "1990-12-31T23:00:00+02:30" | date: "%Y-%m-%dT%H:%M:%S" }}',
        options: { timezoneOffset: 600, preserveTimezones: true },
      },
      {
        name: "explicit timezone arg overrides preserveTimezones",
        source: '{{ "1990-12-31T23:00:00Z" | date: "%Y-%m-%dT%H:%M:%S %Z", "Asia/Colombo" }}',
        options: { preserveTimezones: true },
      },
      {
        name: "preserveTimezones with %:Z offset fallback",
        source: '{{ "1990-12-31T23:00:00+02:30" | date: "%Y-%m-%dT%H:%M:%S %:Z" }}',
        options: { preserveTimezones: true },
      },
      {
        name: "date_to_xmlschema respects preserveTimezones",
        source: '{{ "2008-11-07T13:07:54-08:00" | date_to_xmlschema }}',
        options: { preserveTimezones: true },
      },
      {
        name: "date_to_rfc822 respects preserveTimezones",
        source: '{{ "2008-11-07T13:07:54-08:00" | date_to_rfc822 }}',
        options: { preserveTimezones: true },
      },
      {
        name: "date_to_string respects preserveTimezones",
        source: '{{ "2008-11-07T13:07:54-08:00" | date_to_string: "ordinal", "US" }}',
        options: { preserveTimezones: true },
      },
      {
        name: "date_to_long_string respects preserveTimezones",
        source: '{{ "2008-11-07T13:07:54-08:00" | date_to_long_string: "ordinal" }}',
        options: { preserveTimezones: true },
      },
    ])("matches liquidjs for $name", async ({ source, options }) => {
      expect(await run(source, {}, options)).toBe(
        await new Reference(options).parseAndRender(source),
      );
    });

    it("reports an invalid timezoneOffset option as a located filter error", async () => {
      const result = await Effect.runPromise(
        Effect.result(
          Effect.flatMap(Liquid.parse('{{ "2021-01-01Z" | date: "%Y" }}'), (document) =>
            Liquid.render(document, {}),
          ).pipe(
            Effect.provide(
              Layer.merge(Render.layer({ timezoneOffset: "Invalid/Timezone" }), Loader.memory()),
            ),
          ),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result))
        expect(result.failure).toMatchObject({ _tag: "FilterFailure", name: "date" });
    });
  });

  describe("date filter signatures", () => {
    it("provides complete signatures for every date filter", () => {
      expect(DateFilters.filters.map(([name]) => name)).toEqual([
        "date",
        "date_to_xmlschema",
        "date_to_rfc822",
        "date_to_string",
        "date_to_long_string",
      ]);
      for (const [, filter] of DateFilters.filters) {
        expect(filter.signature).toBeDefined();
        expect(filter.signature?.input).toBe("any");
        expect(filter.signature?.output).toBe("unknown");
        expect(filter.signature?.minArgs).toBe(0);
      }
    });

    it("validates arity and argument types in the checker", async () => {
      const badArity = await Effect.runPromise(
        Liquid.parse('{{ timestamp | date_to_xmlschema: "extra" }}'),
      );
      const arityResult = await Effect.runPromise(
        Liquid.check(badArity, Type.record({ timestamp: Type.string })),
      );
      expect(arityResult.diagnostics.map((d) => d.code)).toContain("FilterArity");

      const badArg = await Effect.runPromise(Liquid.parse("{{ timestamp | date_to_string: 123 }}"));
      const argResult = await Effect.runPromise(
        Liquid.check(badArg, Type.record({ timestamp: Type.string })),
      );
      expect(argResult.diagnostics.map((d) => d.code)).toContain("FilterArgument");

      const validDate = await Effect.runPromise(Liquid.parse("{{ timestamp | date: nil, 360 }}"));
      const validResult = await Effect.runPromise(
        Liquid.check(validDate, Type.record({ timestamp: Type.string })),
      );
      expect(validResult.diagnostics.map((d) => d.code)).not.toContain("FilterArity");
      expect(validResult.diagnostics.map((d) => d.code)).not.toContain("FilterArgument");
    });
  });
});

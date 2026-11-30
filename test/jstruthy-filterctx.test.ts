import { Effect, Layer } from "effect";
import { Liquid as Reference } from "liquidjs";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";
import type { Value } from "../src/Value.js";

const run = (
  source: string,
  context: Record<string, unknown> = {},
  renderOptions: Partial<Render.Config> = {},
  templates: Record<string, string> = {},
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) => Liquid.render(document, context)).pipe(
      Effect.provide(Layer.merge(Render.layer(renderOptions), Loader.memory(templates))),
    ),
  );

const runWithRegistry = <E, R>(
  source: string,
  registry: Filter.Registry<E, R>,
  context: Record<string, unknown> = {},
  renderOptions: Partial<Render.Config> = {},
  templates: Record<string, string> = {},
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) =>
      Liquid.render(document, context, registry as Filter.Registry<E, never>),
    ).pipe(Effect.provide(Layer.merge(Render.layer(renderOptions), Loader.memory(templates)))),
  );

describe("jsTruthy option", () => {
  const cases: readonly (readonly [string, unknown, boolean, boolean])[] = [
    // [label, value, liquidTruthy, jsTruthy]
    ["empty string", "", true, false],
    ["zero", 0, true, false],
    ["false", false, false, false],
    ["null", null, false, false],
    ["undefined", undefined, false, false],
    ["empty array", [], true, true],
    ["empty object", {}, true, true],
    ["non-empty string", "hello", true, true],
    ["non-zero number", 42, true, true],
    ["true", true, true, true],
  ];

  it.each(cases)(
    "evaluates %s across if, elsif, unless, and not for both jsTruthy: false and true",
    async (_label, value, expectedLiquid, expectedJs) => {
      const source =
        "{% if v %}T{% else %}F{% endif %}" +
        "{% if false %}X{% elsif v %}T{% else %}F{% endif %}" +
        "{% unless v %}F{% else %}T{% endunless %}" +
        "{% if not v %}F{% else %}T{% endif %}";
      const context = value === undefined ? {} : { v: value };

      const liquidOut = await run(source, context, { jsTruthy: false });
      const jsOut = await run(source, context, { jsTruthy: true });

      expect(liquidOut).toBe((expectedLiquid ? "T" : "F").repeat(4));
      expect(jsOut).toBe((expectedJs ? "T" : "F").repeat(4));

      // Verify parity with LiquidJS oracle
      expect(liquidOut).toBe(
        await new Reference({ jsTruthy: false }).parseAndRender(source, context),
      );
      expect(jsOut).toBe(await new Reference({ jsTruthy: true }).parseAndRender(source, context));
    },
  );

  it("defaults jsTruthy to false (Liquid truthiness unchanged)", async () => {
    const source = '{% if "" %}str{% endif %}{% if 0 %}zero{% endif %}{% if arr %}arr{% endif %}';
    expect(await run(source, { arr: [] })).toBe("strzeroarr");
  });

  it("applies jsTruthy to boolean and / or operators", async () => {
    const source =
      "{% if empty_str and one %}T{% else %}F{% endif %}" +
      "{% if zero and one %}T{% else %}F{% endif %}" +
      "{% if zero or empty_str %}T{% else %}F{% endif %}" +
      "{% if zero or arr %}T{% else %}F{% endif %}" +
      "{% if empty_str or obj %}T{% else %}F{% endif %}" +
      "{% if arr and obj %}T{% else %}F{% endif %}";
    const context = { empty_str: "", zero: 0, one: 1, arr: [], obj: {} };

    const liquidOut = await run(source, context, { jsTruthy: false });
    const jsOut = await run(source, context, { jsTruthy: true });

    expect(liquidOut).toBe("TTTTTT");
    expect(jsOut).toBe("FFFTTT");
    expect(liquidOut).toBe(
      await new Reference({ jsTruthy: false }).parseAndRender(source, context),
    );
    expect(jsOut).toBe(await new Reference({ jsTruthy: true }).parseAndRender(source, context));
  });

  it("applies jsTruthy inside embedded expression filters (where_exp, reject_exp, find_exp, find_index_exp, has_exp)", async () => {
    const items = [
      { k: "empty_str", v: "" },
      { k: "zero", v: 0 },
      { k: "false", v: false },
      { k: "null", v: null },
      { k: "undef" },
      { k: "empty_arr", v: [] },
      { k: "empty_obj", v: {} },
      { k: "one", v: 1 },
      { k: "str", v: "hi" },
    ];
    const context = { items };
    const source = [
      '{{ items | where_exp: "x", "x.v and true" | map: "k" | join: "," }}',
      '{{ items | where_exp: "x", "not x.v" | map: "k" | join: "," }}',
      '{{ items | reject_exp: "x", "x.v and true" | map: "k" | join: "," }}',
      '{{ items | find_exp: "x", "x.v and true" | json }}',
      '{{ items | find_index_exp: "x", "x.v and true" }}',
      '{{ items | has_exp: "x", "x.v and true" }}',
    ].join("|");

    const liquidOut = await run(source, context, { jsTruthy: false });
    const jsOut = await run(source, context, { jsTruthy: true });

    expect(liquidOut).toBe(
      await new Reference({ jsTruthy: false }).parseAndRender(source, context),
    );
    expect(jsOut).toBe(await new Reference({ jsTruthy: true }).parseAndRender(source, context));

    expect(jsOut).toBe(
      'empty_arr,empty_obj,one,str|empty_str,zero,false,null,undef|empty_str,zero,false,null,undef|{"k":"empty_arr","v":[]}|5|true',
    );
  });

  it("propagates jsTruthy across included and rendered partials", async () => {
    const templates = {
      child: "{% if x %}T{% else %}F{% endif %}",
    };
    const source = '{% include "child" %}|{% render "child", x: x %}';
    expect(await run(source, { x: "" }, { jsTruthy: false }, templates)).toBe("T|T");
    expect(await run(source, { x: "" }, { jsTruthy: true }, templates)).toBe("F|F");
  });
});

describe("FilterCallContext read-only scope access", () => {
  const withScopeFilters = Builtins.registry.pipe(
    Filter.add("format_money", {
      run: (input, _args, _named, ctx) => {
        const locale = ctx?.get?.("localeWithRegion") ?? "en-US";
        const currency = ctx?.get?.("currency") ?? "USD";
        return Effect.succeed(`${String(locale)}:${String(currency)}:${String(input)}`);
      },
    }),
    Filter.add("read_scope_keys", {
      run: (_input, _args, _named, ctx) => {
        const keys = ctx?.scope ? Object.keys(ctx.scope).sort().join(",") : "";
        return Effect.succeed(keys);
      },
    }),
    Filter.add("mutate_scope_attempt", {
      run: (input, _args, _named, ctx) => {
        if (ctx?.scope) {
          (ctx.scope as Record<string, Value>).localeWithRegion = "MUTATED";
          (ctx.scope as Record<string, Value>).injected = "BAD";
        }
        return Effect.succeed(String(ctx?.get?.("localeWithRegion") ?? input));
      },
    }),
  );

  it("reads root context, globals, assign, and capture values via ctx.get", async () => {
    const source = [
      "{{ 100 | format_money }}",
      '{% assign localeWithRegion = "fr-FR" %}',
      "{{ 200 | format_money }}",
      "{% capture currency %}EUR{% endcapture %}",
      "{{ 300 | format_money }}",
    ].join("|");

    const out = await runWithRegistry(
      source,
      withScopeFilters,
      { localeWithRegion: "en-GB" },
      { globals: { currency: "GBP" } },
    );
    expect(out).toBe("en-GB:GBP:100||fr-FR:GBP:200||fr-FR:EUR:300");
  });

  it("reads loop locals and restores outer scope after loop exits", async () => {
    const source =
      "{% for localeWithRegion in locales %}{{ forloop.index | format_money }};{% endfor %}{{ 0 | format_money }}";
    const out = await runWithRegistry(source, withScopeFilters, {
      localeWithRegion: "en-US",
      locales: ["de-DE", "ja-JP"],
    });
    expect(out).toBe("de-DE:USD:1;ja-JP:USD:2;en-US:USD:0");
  });

  it("respects isolated render scopes vs shared include scopes", async () => {
    const templates = {
      price: "{{ amount | format_money }}",
    };
    const source = [
      '{% assign localeWithRegion = "es-ES" %}',
      '{% include "price", amount: 10 %}',
      '{% render "price", amount: 20 %}',
      '{% render "price", amount: 30, localeWithRegion: "pt-BR" %}',
    ].join("|");

    const out = await runWithRegistry(
      source,
      withScopeFilters,
      { localeWithRegion: "en-GB" },
      { globals: { currency: "USD" } },
      templates,
    );
    // include sees caller's assign ("es-ES"); render does NOT see caller's root/assign (falls back to "en-US") unless passed explicitly ("pt-BR"); globals ("USD") are visible in both
    expect(out).toBe("|es-ES:USD:10|en-US:USD:20|pt-BR:USD:30");
  });

  it("provides a read-only scope snapshot that does not mutate render state", async () => {
    const source =
      "{{ 1 | mutate_scope_attempt }}|{{ localeWithRegion }}|{{ injected }}|{{ 1 | read_scope_keys }}";
    const out = await runWithRegistry(source, withScopeFilters, {
      localeWithRegion: "en-CA",
    });
    expect(out).toBe("en-CA|en-CA||localeWithRegion");
  });

  it("handles nil/missing variables and prototype keys safely in ctx.get", async () => {
    const probeRegistry = Builtins.registry.pipe(
      Filter.add("probe", {
        run: (_input, args, _named, ctx) => {
          const name = String(args[0] ?? "");
          const val = ctx?.get?.(name);
          return Effect.succeed(val === undefined ? "UNDEF" : val === null ? "NULL" : String(val));
        },
      }),
    );
    const source =
      '{% assign nilVar = nil %}{{ "" | probe: "nilVar" }}|{{ "" | probe: "missing" }}|{{ "" | probe: "__proto__" }}|{{ "" | probe: "constructor" }}';
    const out = await runWithRegistry(source, probeRegistry, {});
    expect(out).toBe("NULL|UNDEF|UNDEF|UNDEF");
  });

  it("exposes jsTruthy flag on FilterCallContext", async () => {
    const flagRegistry = Builtins.registry.pipe(
      Filter.add("check_jstruthy", {
        run: (_input, _args, _named, ctx) => Effect.succeed(String(Boolean(ctx?.jsTruthy))),
      }),
    );
    expect(await runWithRegistry("{{ 1 | check_jstruthy }}", flagRegistry, {}, {})).toBe("false");
    expect(
      await runWithRegistry("{{ 1 | check_jstruthy }}", flagRegistry, {}, { jsTruthy: true }),
    ).toBe("true");
  });
});

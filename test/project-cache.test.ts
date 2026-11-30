import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import * as Loader from "../src/TemplateLoader.js";
import * as T from "../src/Type.js";

describe("bounded parsed-template cache", () => {
  it("caches parsed documents by source revision, parse options, and registry, and evicts LRU entries", async () => {
    const cache = Liquid.makeCache({ maxEntries: 2, maxSummaries: 4 });
    const srcA1 = { id: "a", text: "{{ x }}", revision: "v1" };
    const srcA2 = { id: "a", text: "{{ y }}", revision: "v2" };
    const srcB = { id: "b", text: "{{ b }}", revision: "v1" };
    const srcC = { id: "c", text: "{{ c }}", revision: "v1" };

    const docA1First = await Effect.runPromise(cache.getOrParse(srcA1));
    const docA1Second = await Effect.runPromise(cache.getOrParse(srcA1));
    expect(docA1Second).toBe(docA1First);
    expect(cache.stats().parseHits).toBe(1);
    expect(cache.stats().parseMisses).toBe(1);

    // Different parse options -> cache miss
    const docA1Trim = await Effect.runPromise(cache.getOrParse(srcA1, { trimTagLeft: true }));
    expect(docA1Trim).not.toBe(docA1First);
    expect(cache.stats().parseSize).toBe(2);

    // Touch srcA1 again so it becomes most recently used, then insert srcB -> evicts srcA1Trim
    expect(await Effect.runPromise(cache.getOrParse(srcA1))).toBe(docA1First);
    await Effect.runPromise(cache.getOrParse(srcB));
    expect(cache.stats().parseEvictions).toBe(1);
    expect(cache.stats().parseSize).toBe(2);

    // srcA1 is still cached; srcC evicts srcB (or srcA1 if srcB was newer)
    expect(await Effect.runPromise(cache.getOrParse(srcA1))).toBe(docA1First);
    await Effect.runPromise(cache.getOrParse(srcC));
    expect(cache.stats().parseEvictions).toBe(2);

    // Revision change misses cache
    const docA2 = await Effect.runPromise(cache.getOrParse(srcA2));
    expect(docA2).not.toBe(docA1First);

    // Different registry misses cache
    const customRegistry = Filter.add(Builtins.registry, "shout", {
      run: (input) => Effect.succeed(String(input)),
      signature: { minArgs: 0, maxArgs: 0, input: "string", output: "string" },
    });
    const docWithBuiltins = await Effect.runPromise(
      cache.getOrParse(srcC, undefined, Builtins.registry),
    );
    const docWithCustom = await Effect.runPromise(
      cache.getOrParse(srcC, undefined, customRegistry),
    );
    expect(docWithCustom).not.toBe(docWithBuiltins);
  });

  it("rejects non-positive cache limits", () => {
    expect(() => Liquid.makeCache({ maxEntries: 0 })).toThrow(RangeError);
    expect(() => Liquid.makeCache({ maxSummaries: -1 })).toThrow(RangeError);
  });

  it("transitively invalidates project analysis and check summaries when a child partial changes", async () => {
    const cache = Liquid.makeCache({ maxEntries: 16, maxSummaries: 8 });
    const store: Record<string, { text: string; revision: string }> = {
      middle: { text: '{% render "leaf", item: box.item %}', revision: "m1" },
      leaf: { text: "{{ item.name }}", revision: "l1" },
    };
    const dynamicLoader = Layer.succeed(Loader.TemplateLoader, {
      load: (name) => {
        const entry = store[name];
        return entry
          ? Effect.succeed({ id: name, text: entry.text, revision: entry.revision })
          : Effect.fail(new (class extends Error {})() as never);
      },
    });

    const entryDoc = await Effect.runPromise(
      Liquid.parse({ id: "entry", text: '{% render "middle", box: order %}', revision: "e1" }),
    );
    const contract = T.record({
      order: T.record({
        item: T.record({ name: T.string, count: T.number }),
      }),
    });

    // Cold run for analyzeProject & checkProject
    const a1 = await Effect.runPromise(
      Liquid.analyzeProject(entryDoc, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    expect(a1.externalPaths).toContain("order.item.name");
    expect(a1.coverage).toBe("complete");

    const c1 = await Effect.runPromise(
      Liquid.checkProject(entryDoc, contract, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    expect(c1.passed).toBe(true);
    expect(c1.coverage).toBe("complete");

    // Warm runs hit summary cache
    const a2 = await Effect.runPromise(
      Liquid.analyzeProject(entryDoc, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    const c2 = await Effect.runPromise(
      Liquid.checkProject(entryDoc, contract, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    expect(a2).toBe(a1);
    expect(c2).toBe(c1);
    expect(cache.stats().summaryHits).toBe(2);

    // Mutate transitive leaf partial revision -> both summaries must invalidate!
    store.leaf = { text: "{{ item.count | plus: 1 }}{{ item.missing_field }}", revision: "l2" };

    const a3 = await Effect.runPromise(
      Liquid.analyzeProject(entryDoc, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    expect(a3).not.toBe(a1);
    expect(a3.externalPaths).toContain("order.item.count");
    expect(a3.externalPaths).toContain("order.item.missing_field");
    expect(a3.externalPaths).not.toContain("order.item.name");

    const c3 = await Effect.runPromise(
      Liquid.checkProject(entryDoc, contract, { cache }).pipe(Effect.provide(dynamicLoader)),
    );
    expect(c3).not.toBe(c1);
    expect(c3.passed).toBe(false);
    expect(c3.diagnostics.some((d) => d.code === "UnknownProperty")).toBe(true);
    expect(cache.stats().summaryInvalidations).toBeGreaterThanOrEqual(2);

    // Explicit invalidation of a leaf drops cached summaries
    const beforeInvalidations = cache.stats().summaryInvalidations;
    cache.invalidate("leaf");
    expect(cache.stats().summaryInvalidations).toBeGreaterThan(beforeInvalidations);
  });
});

describe("shared include flow summaries and checking", () => {
  it("tracks assignments from included partials and caller pre-assignments", async () => {
    const templates = {
      init: "{% assign greeting = prefix | append: user.name %}",
    };
    const doc = await Effect.runPromise(
      Liquid.parse('{% assign prefix = "Hi " %}{% include "init" %}{{ greeting | upcase }}'),
    );

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(analysis.coverage).toBe("complete");
    expect(analysis.externalPaths).toContain("user.name");
    expect(analysis.externalPaths).not.toContain("prefix");
    expect(analysis.externalPaths).not.toContain("greeting");
    expect(analysis.includeSummaries).toEqual([
      {
        id: "init",
        reads: ["user.name"],
        mustAssign: ["greeting"],
        mayAssign: ["greeting"],
      },
    ]);
    expect(analysis.edges).toHaveLength(1);
    expect(analysis.edges[0]).toMatchObject({
      to: "init",
      mode: "include",
      resolved: true,
      cyclic: false,
    });

    const checkedOk = await Effect.runPromise(
      Liquid.checkProject(doc, T.record({ user: T.record({ name: T.string }) })).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(checkedOk.passed).toBe(true);
    expect(checkedOk.coverage).toBe("complete");
    expect(checkedOk.diagnostics).toEqual([]);

    // Type mismatch after include is caught
    const badDoc = await Effect.runPromise(
      Liquid.parse('{% assign prefix = "Hi " %}{% include "init" %}{{ greeting | plus: 1 }}'),
    );
    const checkedBad = await Effect.runPromise(
      Liquid.checkProject(badDoc, T.record({ user: T.record({ name: T.string }) })).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(checkedBad.passed).toBe(false);
    expect(checkedBad.diagnostics.some((d) => d.code === "FilterInput")).toBe(true);
  });

  it("preserves external dependency and optionality for conditional include assignments", async () => {
    const templates = {
      maybe: '{% if flag %}{% assign label = "ready" %}{% endif %}',
    };
    const doc = await Effect.runPromise(Liquid.parse('{% include "maybe" %}{{ label }}'));

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(analysis.coverage).toBe("complete");
    expect(analysis.externalPaths).toContain("flag");
    expect(analysis.externalPaths).toContain("label");
    expect(analysis.includeSummaries[0]?.mustAssign).toEqual([]);
    expect(analysis.includeSummaries[0]?.mayAssign).toEqual(["label"]);

    // Strict check flags unguarded read of conditionally assigned include variable
    const strictCheck = await Effect.runPromise(
      Liquid.checkProject(doc, T.record({ flag: T.boolean })).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(strictCheck.passed).toBe(false);
    expect(strictCheck.diagnostics.some((d) => d.code === "OptionalValue")).toBe(true);

    // Guarded read passes strict check
    const guardedDoc = await Effect.runPromise(
      Liquid.parse('{% include "maybe" %}{% if label %}{{ label | upcase }}{% endif %}'),
    );
    const guardedCheck = await Effect.runPromise(
      Liquid.checkProject(guardedDoc, T.record({ flag: T.boolean })).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(guardedCheck.passed).toBe(true);
    expect(guardedCheck.coverage).toBe("complete");
  });

  it("propagates nested includes and include arguments cleanly", async () => {
    const templates = {
      outer: '{% include "inner", suffix: label %}',
      inner: "{% assign result = base | append: suffix %}",
    };
    const doc = await Effect.runPromise(
      Liquid.parse('{% include "outer", label: tag %}{{ result | size }}'),
    );

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(analysis.coverage).toBe("complete");
    expect(analysis.externalPaths).toContain("base");
    expect(analysis.externalPaths).toContain("tag");
    expect(analysis.externalPaths).not.toContain("result");
    expect(analysis.externalPaths).not.toContain("label");
    expect(analysis.externalPaths).not.toContain("suffix");

    const checked = await Effect.runPromise(
      Liquid.checkProject(doc, T.record({ base: T.string, tag: T.string })).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(checked.passed).toBe(true);
    expect(checked.coverage).toBe("complete");
  });
});

describe("bounded cyclic summaries and isolated render diagnostics", () => {
  it("produces bounded cyclic summaries for mutual cycles and maps cyclic call arguments", async () => {
    const templates = {
      a: '{{ x }}{% render "b", y: z %}',
      b: '{{ y }}{% render "a", x: next_x %}',
    };
    const doc = await Effect.runPromise(Liquid.parse({ id: "a", text: templates.a }));

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(analysis.coverage).toBe("partial");
    expect(analysis.coverageReasons).toContain("Cyclic dependency: a");
    expect(analysis.edges.some((e) => e.from === "b" && e.to === "a" && e.cyclic)).toBe(true);
    expect(analysis.externalPaths).toContain("x");
    expect(analysis.externalPaths).toContain("z");

    // checkProject also bounds the cycle and validates explicit contracts on the cyclic call
    const checked = await Effect.runPromise(
      Liquid.checkProject(doc, T.record({ x: T.string, z: T.string }), {
        contracts: {
          a: T.record({ x: T.string }),
          b: T.record({ y: T.string, next_x: T.number }),
        },
      }).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(checked.passed).toBe(false);
    expect(checked.coverage).toBe("partial");
    expect(checked.diagnostics.some((d) => d.code === "PartialArgument")).toBe(true);
    expect(checked.diagnostics.some((d) => d.code === "UnknownCoverage")).toBe(true);
  });

  it("reports isolated render missing arguments with callee provenance and respects globals", async () => {
    const templates = {
      card: "{{ title }} {{ secret }} {{ site_name }}",
    };
    const doc = await Effect.runPromise(Liquid.parse('{% render "card", title: post.title %}'));

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc, { globals: ["site_name"] }).pipe(
        Effect.provide(Loader.memory(templates)),
      ),
    );
    expect(analysis.externalPaths).toContain("post.title");
    expect(analysis.externalPaths).toContain("site_name");
    expect(analysis.externalPaths).not.toContain("secret");
    expect(analysis.diagnostics).toHaveLength(1);
    expect(analysis.diagnostics[0]?.code).toBe("MissingPartialArgument");
    expect(analysis.diagnostics[0]?.related?.[0]?.span.sourceId).toBe("card");
  });
});

describe("layout and block inheritance project analysis and checking", () => {
  it("tracks layout dependency edges, overridden blocks, argument provenance, and checks layout templates", async () => {
    const templates = {
      base: "<title>{{ page_title }} | {{ site.name }}</title>{% block content %}Default{% endblock %}",
    };
    const doc = await Effect.runPromise(
      Liquid.parse(
        '{% layout "base", page_title: post.title %}{% block content %}{{ post.body }}{% endblock %}',
      ),
    );

    const analysis = await Effect.runPromise(
      Liquid.analyzeProject(doc).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(analysis.coverage).toBe("complete");
    expect(analysis.externalPaths).toContain("post.title");
    expect(analysis.externalPaths).toContain("post.body");
    expect(analysis.externalPaths).toContain("site.name");
    expect(analysis.externalPaths).not.toContain("page_title");
    expect(analysis.edges).toEqual([
      expect.objectContaining({
        to: "base",
        mode: "layout",
        resolved: true,
        cyclic: false,
        blocks: ["content"],
      }),
    ]);

    const checkedOk = await Effect.runPromise(
      Liquid.checkProject(
        doc,
        T.record({
          post: T.record({ title: T.string, body: T.string }),
          site: T.record({ name: T.string }),
        }),
      ).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(checkedOk.passed).toBe(true);
    expect(checkedOk.coverage).toBe("complete");
    expect(checkedOk.diagnostics).toEqual([]);

    // Missing site property in layout is caught by checkProject
    const checkedMissing = await Effect.runPromise(
      Liquid.checkProject(
        doc,
        T.record({ post: T.record({ title: T.string, body: T.string }) }),
      ).pipe(Effect.provide(Loader.memory(templates))),
    );
    expect(checkedMissing.passed).toBe(false);
    expect(
      checkedMissing.diagnostics.some(
        (d) => d.code === "UnknownProperty" && d.span.sourceId === "base",
      ),
    ).toBe(true);
  });

  it("handles nested layouts, dynamic layouts, and cyclic layouts", async () => {
    const nestedTemplates = {
      outer: "{{ brand }}{% block main %}{% endblock %}",
      inner: '{% layout "outer" %}{% block main %}{{ subtitle }}{% endblock %}',
    };
    const nestedDoc = await Effect.runPromise(
      Liquid.parse('{% layout "inner" %}{% block main %}{{ heading }}{% endblock %}'),
    );
    const nestedAnalysis = await Effect.runPromise(
      Liquid.analyzeProject(nestedDoc).pipe(Effect.provide(Loader.memory(nestedTemplates))),
    );
    expect(nestedAnalysis.coverage).toBe("complete");
    expect(nestedAnalysis.externalPaths).toEqual(
      expect.arrayContaining(["heading", "subtitle", "brand"]),
    );
    expect(nestedAnalysis.edges.filter((e) => e.mode === "layout")).toHaveLength(2);

    const dynamicDoc = await Effect.runPromise(
      Liquid.parse("{% layout theme %}{% block main %}hi{% endblock %}"),
    );
    const dynamicAnalysis = await Effect.runPromise(
      Liquid.analyzeProject(dynamicDoc).pipe(Effect.provide(Loader.memory({}))),
    );
    expect(dynamicAnalysis.coverage).toBe("partial");
    expect(dynamicAnalysis.edges[0]).toMatchObject({
      mode: "layout",
      resolved: false,
      cyclic: false,
    });

    const cyclicTemplates = {
      a: '{% layout "b" %}A',
      b: '{% layout "a" %}B',
    };
    const cyclicDoc = await Effect.runPromise(Liquid.parse({ id: "a", text: cyclicTemplates.a }));
    const cyclicAnalysis = await Effect.runPromise(
      Liquid.analyzeProject(cyclicDoc).pipe(Effect.provide(Loader.memory(cyclicTemplates))),
    );
    expect(cyclicAnalysis.coverage).toBe("partial");
    expect(cyclicAnalysis.edges.some((e) => e.mode === "layout" && e.cyclic)).toBe(true);
  });
});

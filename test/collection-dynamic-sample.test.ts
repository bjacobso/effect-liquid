import { Effect, Layer, Random } from "effect";
import { Liquid as Reference } from "liquidjs";
import { describe, expect, it } from "vitest";
import * as Builtins from "../src/Builtins.js";
import * as Liquid from "../src/Liquid.js";
import { parsePropertyPath, propertyKeys, readPropertyPath } from "../src/PropertyPath.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";
import * as Type from "../src/Type.js";

const render = (
  source: string,
  context: object = {},
  options?: Parameters<typeof Render.layer>[0],
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) => Liquid.render(document, context)).pipe(
      Effect.provide(
        options ? Layer.merge(Render.layer(options), Loader.memory({})) : Liquid.layer,
      ),
    ),
  );

const renderWithSeed = (source: string, context: object, seed: string | number) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) => Liquid.render(document, context)).pipe(
      Effect.provide(Liquid.layer),
      Effect.withRandom(Random.make(seed)),
    ),
  );

const check = (source: string, contract: Type.Type, mode: "strict" | "compatibility" = "strict") =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (doc) => Liquid.check(doc, contract, { mode })),
  );

describe("PropertyPath parsing and evaluation", () => {
  it("resolves static nested brackets, quoted keys with dots/spaces, and numeric indices", () => {
    const item = {
      a: {
        b: { c: "deep" },
        "dot.key": { "space key": 42 },
      },
      list: [{ name: "first" }, { name: "last" }],
      matrix: [
        [10, 20],
        [30, 40],
      ],
      "": "empty-root",
    };

    expect(readPropertyPath(item, "a['b']['c']")).toEqual({ found: true, value: "deep" });
    expect(readPropertyPath(item, 'a["b"]["c"]')).toEqual({ found: true, value: "deep" });
    expect(readPropertyPath(item, "a['dot.key']['space key']")).toEqual({ found: true, value: 42 });
    expect(readPropertyPath(item, "list[0].name")).toEqual({ found: true, value: "first" });
    expect(readPropertyPath(item, "list[-1].name")).toEqual({ found: true, value: "last" });
    expect(readPropertyPath(item, "matrix.0.1")).toEqual({ found: true, value: 20 });
    expect(readPropertyPath(item, "matrix[1][0]")).toEqual({ found: true, value: 30 });
    expect(readPropertyPath(item, "")).toEqual({ found: true, value: "empty-root" });
    expect(readPropertyPath(item, "['']")).toEqual({ found: true, value: "empty-root" });
    expect(propertyKeys("a['b'][0].c")).toEqual(["a", "b", 0, "c"]);
  });

  it("resolves dynamic and nested dynamic bracket keys against the item", () => {
    const item = {
      key: "target",
      meta: { key: "nested" },
      ptr: "inner",
      map: { inner: "deep" },
      a: {
        target: "hit-1",
        nested: "hit-2",
        deep: "hit-3",
      },
    };

    expect(readPropertyPath(item, "a[key]")).toEqual({ found: true, value: "hit-1" });
    expect(readPropertyPath(item, "a[meta.key]")).toEqual({ found: true, value: "hit-2" });
    expect(readPropertyPath(item, "a[map[ptr]]")).toEqual({ found: true, value: "hit-3" });
    expect(readPropertyPath(item, "a[['key']]")).toEqual({ found: true, value: "hit-1" });
    expect(propertyKeys("a[key]")).toBeUndefined();
  });

  it("distinguishes missing properties from explicit nil values and blocks forbidden keys", () => {
    const explicitNil = { a: null, k: "a", nested: { v: null } };
    const missing = { k: "a" };

    expect(readPropertyPath(explicitNil, "a")).toEqual({ found: true, value: null });
    expect(readPropertyPath(missing, "a")).toEqual({ found: false, value: undefined });
    expect(readPropertyPath(explicitNil, "[k]")).toEqual({ found: true, value: null });
    expect(readPropertyPath(missing, "[k]")).toEqual({ found: false, value: undefined });
    expect(readPropertyPath(explicitNil, "a.b")).toEqual({ found: false, value: undefined });
    expect(readPropertyPath(explicitNil, "nested['v']")).toEqual({ found: true, value: null });
    expect(readPropertyPath(explicitNil, "constructor")).toEqual({
      found: false,
      value: undefined,
    });
    expect(readPropertyPath(explicitNil, "['__proto__']")).toEqual({
      found: false,
      value: undefined,
    });
    expect(parsePropertyPath("a[")).toBeUndefined();
    expect(readPropertyPath(explicitNil, "a[")).toEqual({ found: false, value: undefined });
  });
});

describe("collection filters with dynamic and nested bracket paths", () => {
  const items = [
    {
      id: 1,
      key: "primary",
      a: { primary: "alpha", secondary: "beta", "dot.key": { "with space": "Charlie" } },
      scores: [{ val: 30 }, { val: 5 }],
      tag: { name: "x" },
    },
    {
      id: 2,
      key: "secondary",
      a: { primary: "gamma", secondary: "alpha", "dot.key": { "with space": "alpha" } },
      scores: [{ val: 10 }, { val: 15 }],
      tag: { name: "y" },
    },
    {
      id: 3,
      key: "primary",
      a: { primary: "delta", secondary: "epsilon", "dot.key": { "with space": "Bravo" } },
      scores: [{ val: 20 }, { val: 25 }],
      tag: { name: "x" },
    },
  ];

  it("supports dynamic/nested bracket paths in where, reject, find, find_index, has, and group_by", async () => {
    const oracle = new Reference();
    const cases = [
      "{{ items | where: 'a[key]', 'alpha' | map: 'id' | json }}",
      "{{ items | reject: 'a[key]', 'alpha' | map: 'id' | json }}",
      "{{ items | find: 'a[key]', 'delta' | json }}",
      "{{ items | find_index: 'a[key]', 'delta' | json }}",
      "{{ items | has: 'a[key]', 'delta' | json }}",
      "{{ items | has: 'a[key]', 'missing' | json }}",
      "{{ items | where: \"a['dot.key']['with space']\", 'Bravo' | map: 'id' | json }}",
      "{{ items | where: 'scores[0].val', 10 | map: 'id' | json }}",
      "{{ items | group_by: 'a[key]' | json }}",
    ];

    for (const source of cases) {
      expect(await render(source, { items }), source).toBe(
        await oracle.parseAndRender(source, { items }),
      );
    }
  });

  it("supports dynamic/nested bracket paths in map, sort, sort_natural, sum, and uniq", async () => {
    expect(await render("{{ items | map: 'a[key]' | json }}", { items })).toBe(
      '["alpha","alpha","delta"]',
    );
    expect(await render("{{ items | map: 'scores[-1].val' | json }}", { items })).toBe("[5,15,25]");
    expect(
      await render("{{ items | map: \"a['dot.key']['with space']\" | json }}", { items }),
    ).toBe('["Charlie","alpha","Bravo"]');

    expect(await render("{{ items | sort: 'scores[0].val' | map: 'id' | json }}", { items })).toBe(
      "[2,3,1]",
    );
    expect(
      await render(
        "{{ items | sort_natural: \"a['dot.key']['with space']\" | map: 'id' | json }}",
        { items },
      ),
    ).toBe("[2,3,1]");

    expect(await render("{{ items | sum: 'scores[0].val' }}", { items })).toBe("60");
    expect(await render("{{ items | sum: 'scores[-1].val' }}", { items })).toBe("45");

    expect(await render("{{ items | uniq: 'a[key]' | map: 'id' | json }}", { items })).toBe(
      "[1,3]",
    );
    expect(await render("{{ items | uniq: \"tag['name']\" | map: 'id' | json }}", { items })).toBe(
      "[1,2]",
    );
    expect(await render("{{ nums | uniq | json }}", { nums: [1, 2, 1, 3, 2] })).toBe("[1,2,3]");
  });
});

describe("missing vs explicit nil collection semantics", () => {
  const records = [
    { id: 1, a: null },
    { id: 2 },
    { id: 3, a: false },
    { id: 4, a: "" },
    { id: 5, a: "ok" },
  ];

  it("matches LiquidJS semantics for where, reject, find, find_index, has, and group_by", async () => {
    const oracle = new Reference();
    for (const source of [
      "{{ records | where: 'a', nil | map: 'id' | json }}",
      "{{ records | where: 'a', missing | map: 'id' | json }}",
      "{{ records | where: 'a' | map: 'id' | json }}",
      "{{ records | reject: 'a', nil | map: 'id' | json }}",
      "{{ records | find: 'a', nil | json }}",
      "{{ records | find_index: 'a', nil | json }}",
      "{{ records | has: 'a', nil | json }}",
      "{{ records | group_by: 'a' | json }}",
    ]) {
      expect(await render(source, { records }), source).toBe(
        await oracle.parseAndRender(source, { records }),
      );
    }
  });

  it("distinguishes explicit nil from missing property under jekyllWhere", async () => {
    const oracle = new Reference({ jekyllWhere: true });
    for (const source of [
      "{{ records | where: 'a', missing | map: 'id' | json }}",
      "{{ records | where: 'a', nil | map: 'id' | json }}",
      "{{ records | reject: 'a', missing | map: 'id' | json }}",
    ]) {
      expect(await render(source, { records }, { jekyllWhere: true }), source).toBe(
        await oracle.parseAndRender(source, { records }),
      );
    }
    expect(
      await render(
        "{{ records | where: 'a', missing | map: 'id' | json }}",
        { records },
        {
          jekyllWhere: true,
        },
      ),
    ).toBe("[2]");
    expect(
      await render(
        "{{ records | where: 'a', nil | map: 'id' | json }}",
        { records },
        {
          jekyllWhere: true,
        },
      ),
    ).toBe("[1,2]");
  });

  it("keeps explicit nil and missing property distinct in group_by and uniq", async () => {
    const grouped = JSON.parse(
      await render("{{ records | group_by: 'a' | json }}", {
        records: [{ id: 1, a: null }, { id: 2 }, { id: 3, a: null }, { id: 4 }],
      }),
    ) as Array<{ name?: unknown; items: Array<{ id: number }> }>;

    expect(grouped).toEqual([
      {
        name: null,
        items: [
          { id: 1, a: null },
          { id: 3, a: null },
        ],
      },
      { items: [{ id: 2 }, { id: 4 }] },
    ]);

    const deduped = JSON.parse(
      await render("{{ records | uniq: 'a' | map: 'id' | json }}", {
        records: [{ id: 1, a: null }, { id: 2 }, { id: 3, a: null }, { id: 4 }],
      }),
    ) as number[];
    expect(deduped).toEqual([1, 2]);
  });
});

describe("sample filter", () => {
  it("is deterministic with Effect Random and selects distinct elements without mutating input", async () => {
    const items = ["a", "b", "c", "d", "e"];
    const snapshot = [...items];

    const single1 = await renderWithSeed("{{ items | sample | json }}", { items }, "seed-1");
    const single2 = await renderWithSeed("{{ items | sample | json }}", { items }, "seed-1");
    expect(single1).toBe(single2);
    expect(items).toContain(JSON.parse(single1));

    const multi1 = await renderWithSeed("{{ items | sample: 3 | json }}", { items }, "seed-42");
    const multi2 = await renderWithSeed("{{ items | sample: 3 | json }}", { items }, "seed-42");
    expect(multi1).toBe(multi2);

    const picked = JSON.parse(multi1) as string[];
    expect(picked).toHaveLength(3);
    expect(new Set(picked).size).toBe(3);
    for (const entry of picked) expect(items).toContain(entry);

    // Input array must never be mutated.
    expect(items).toEqual(snapshot);

    // Different seeds should not all produce the same sequence.
    const distinctOutputs = new Set<string>();
    for (let s = 0; s < 10; s++) {
      distinctOutputs.add(
        await renderWithSeed("{{ items | sample: 3 | json }}", { items }, `seed-${s}`),
      );
    }
    expect(distinctOutputs.size).toBeGreaterThan(1);
  });

  it("handles edge cases: empty, nil, n=0, n=1, n>length, negative n, strings, and scalars", async () => {
    const items = [1, 2, 3];

    expect(await renderWithSeed("{{ arr | sample | json }}", { arr: [] }, "s")).toBe("null");
    expect(await renderWithSeed("{{ arr | sample: 2 | json }}", { arr: [] }, "s")).toBe("[]");
    expect(await renderWithSeed("{{ arr | sample | json }}", { arr: null }, "s")).toBe("null");
    expect(await renderWithSeed("{{ arr | sample: 2 | json }}", { arr: null }, "s")).toBe("[]");

    expect(await renderWithSeed("{{ items | sample: 0 | json }}", { items }, "s")).toBe("[]");
    expect(await renderWithSeed("{{ items | sample: -3 | json }}", { items }, "s")).toBe("[]");

    const one = JSON.parse(
      await renderWithSeed("{{ items | sample: 1 | json }}", { items }, "s"),
    ) as number[];
    expect(one).toHaveLength(1);
    expect(items).toContain(one[0]);

    const all = JSON.parse(
      await renderWithSeed("{{ items | sample: 10 | json }}", { items }, "s"),
    ) as number[];
    expect(all).toHaveLength(3);
    expect([...all].sort()).toEqual([1, 2, 3]);

    // Missing argument behaves as 0-arg sample.
    const missingArg = JSON.parse(
      await renderWithSeed("{{ items | sample: missing | json }}", { items }, "s"),
    ) as number;
    expect(items).toContain(missingArg);

    // String & scalar coercion.
    const char = JSON.parse(
      await renderWithSeed("{{ text | sample | json }}", { text: "xyz" }, "s"),
    ) as string;
    expect(["x", "y", "z"]).toContain(char);

    const chars = JSON.parse(
      await renderWithSeed("{{ text | sample: 2 | json }}", { text: "xyz" }, "s"),
    ) as string[];
    expect(chars).toHaveLength(2);
    expect(new Set(chars).size).toBe(2);
    for (const c of chars) expect(["x", "y", "z"]).toContain(c);

    expect(await renderWithSeed("{{ text | sample | json }}", { text: "" }, "s")).toBe("null");
    expect(await renderWithSeed("{{ text | sample: 2 | json }}", { text: "" }, "s")).toBe("[]");

    const digit = JSON.parse(
      await renderWithSeed("{{ num | sample | json }}", { num: 789 }, "s"),
    ) as string;
    expect(["7", "8", "9"]).toContain(digit);
  });

  it("declares Filter.signature metadata and validates with Liquid.check", async () => {
    expect(Builtins.registry.filters.get("sample")?.signature).toEqual({
      input: "any",
      output: "unknown",
      minArgs: 0,
      maxArgs: 1,
      argument: "number",
      positionalArguments: ["number"],
      coercion: { input: "none", arguments: ["number"] },
    });

    const contract = Type.record({
      items: Type.array(Type.string),
    });

    expect(
      (await check("{{ items | sample }}", contract, "strict")).diagnostics.filter(
        (d) => d.code === "FilterArgument" || d.code === "FilterArity",
      ),
    ).toEqual([]);
    expect(
      (await check("{{ items | sample: 2 }}", contract, "strict")).diagnostics.filter(
        (d) => d.code === "FilterArgument" || d.code === "FilterArity",
      ),
    ).toEqual([]);

    const badArgStrict = await check('{{ items | sample: "2" }}', contract, "strict");
    expect(
      badArgStrict.diagnostics.some((d) => d.code === "FilterArgument" && d.severity === "error"),
    ).toBe(true);

    const badArgCompat = await check('{{ items | sample: "2" }}', contract, "compatibility");
    expect(
      badArgCompat.diagnostics.some((d) => d.code === "FilterArgument" && d.severity === "warning"),
    ).toBe(true);

    const tooManyArgs = await check("{{ items | sample: 1, 2 }}", contract, "strict");
    expect(tooManyArgs.diagnostics.some((d) => d.code === "FilterArity")).toBe(true);
  });
});

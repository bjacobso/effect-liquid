import { Effect, Result, Layer } from "effect";
import { Liquid as Reference } from "liquidjs";
import { describe, expect, it } from "vitest";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";

const run = (
  source: string,
  context: unknown = {},
  templates: Record<string, string> = {},
  renderConfig: Partial<Render.Config> = {},
  parseOptions: Parameters<typeof Liquid.parse>[1] = {},
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source, parseOptions), (document) =>
      Liquid.render(document, context),
    ).pipe(Effect.provide(Layer.merge(Render.layer(renderConfig), Loader.memory(templates)))),
  );

const runEither = (
  source: string,
  context: unknown = {},
  templates: Record<string, string> = {},
  renderConfig: Partial<Render.Config> = {},
  parseOptions: Parameters<typeof Liquid.parse>[1] = {},
) =>
  Effect.runPromise(
    Effect.result(
      Effect.flatMap(Liquid.parse(source, parseOptions), (document) =>
        Liquid.render(document, context),
      ).pipe(Effect.provide(Layer.merge(Render.layer(renderConfig), Loader.memory(templates)))),
    ),
  );

describe("include partial bindings (with/for/as)", () => {
  it("supports include with ... as alias for static and dynamic templates", async () => {
    const templates = { card: "Card: {{ item }}" };
    expect(
      await run("{% include 'card' with featured as item %}", { featured: "Widget" }, templates),
    ).toBe("Card: Widget");
    expect(
      await run(
        "{% assign tpl = 'card' %}{% include tpl with featured as item %}",
        { featured: "Widget" },
        templates,
      ),
    ).toBe("Card: Widget");
  });

  it("supports include for ... with implicit template-name alias and explicit as alias", async () => {
    expect(
      await run(
        "{% include 'item' for items %}",
        { items: ["a", "b", "c"] },
        { item: "[{{ item }}]" },
      ),
    ).toBe("[a][b][c]");
    expect(
      await run(
        "{% assign tpl = 'card' %}{% include tpl for products as product %}",
        { products: ["Widget", "Gadget"] },
        { card: "[{{ product }}]" },
      ),
    ).toBe("[Widget][Gadget]");
  });

  it("renders a single object once for include ... for object", async () => {
    expect(
      await run(
        "{% include template for product %}",
        { template: "product", product: { title: "Draft 151cm" } },
        { product: "Product: {{ product.title }} " },
      ),
    ).toBe("Product: Draft 151cm ");
  });

  it("does not inject forloop in include ... for and shares assign scope", async () => {
    expect(
      await run(
        "{% include 'item' for items %}",
        { items: ["a", "b", "c"] },
        { item: "[{{ forloop.index }}]" },
      ),
    ).toBe("[][][]");
    expect(
      await run(
        "{% include 'counter' for items %}{{ count }}",
        { items: ["a", "b", "c"] },
        { counter: "{% assign count = count | default: 0 | plus: 1 %}" },
      ),
    ).toBe("3");
  });

  it("propagates break from include ... for into enclosing for loops", async () => {
    expect(
      await run(
        "{% for outer in (1..2) %}{% include 'iterator' for items as item %}{{ outer }}{% endfor %}",
        { items: ["a", "b", "c"] },
        { iterator: "{% if item == 'b' %}{% break %}{% endif %}{{ item }}" },
      ),
    ).toBe("a");
  });
});

describe("comment-body lexical scanning", () => {
  it("skips raw blocks containing endcomment inside comments", async () => {
    const cases = [
      "{% comment %}\n  {% raw %}\n    {% endcomment %}\n  {% endraw %}\n{% endcomment %}",
      "{% comment %}{% raw %} {{%%%%}}  }} { {% endcomment %} {% comment {% endraw %} {% endcomment %}",
    ];
    for (const source of cases) {
      expect(await run(source)).toBe("");
      expect(await run(source)).toBe(await new Reference().parseAndRender(source));
    }
  });

  it("rejects unclosed raw blocks and unclosed output delimiters inside comments", async () => {
    const rawUnclosed = await Effect.runPromise(
      Effect.result(Liquid.parse("{% comment %}{% raw %}hello{% endcomment %}")),
    );
    expect(Result.isFailure(rawUnclosed)).toBe(true);
    if (Result.isFailure(rawUnclosed)) {
      expect(rawUnclosed.failure._tag).toBe("ParseError");
      expect(rawUnclosed.failure.message).toBe("Unclosed raw");
    }

    const outputUnclosed = await Effect.runPromise(
      Effect.result(
        Liquid.parse("{% comment %}this is {{{ not }}} valid{{ liquid{% endcomment %}"),
      ),
    );
    expect(Result.isFailure(outputUnclosed)).toBe(true);
    if (Result.isFailure(outputUnclosed)) {
      expect(outputUnclosed.failure._tag).toBe("ParseError");
      expect(outputUnclosed.failure.message).toBe("Unclosed output");
    }
  });

  it("still allows closed output delimiters inside comments and rejects invalid comment headers", async () => {
    expect(await run("{% comment %}this is {{{ valid }}} text{% endcomment %}")).toBe("");
    const bad = await Effect.runPromise(
      Effect.result(Liquid.parse("{% comment foo %}hello{% endcomment %}")),
    );
    expect(Result.isFailure(bad)).toBe(true);
  });
});

describe("resource limits and orderedFilterParameters", () => {
  it("enforces maxSourceLength (parseLimit)", async () => {
    const source = "{% capture bar %}{{ foo | bar: 3, a[3] }}{% endcapture %}";
    const tooSmall = await runEither(
      source,
      {},
      {},
      { strictFilters: false },
      { maxSourceLength: 10 },
    );
    expect(Result.isFailure(tooSmall)).toBe(true);
    if (Result.isFailure(tooSmall)) expect(tooSmall.failure._tag).toBe("ParseError");

    expect(await run(source, {}, {}, { strictFilters: false }, { maxSourceLength: 90 })).toBe("");
  });

  it("enforces maxRenderMs (renderLimit)", async () => {
    const source = "{% for i in (1..1000) %}{{i}},{% endfor %}";
    const timedOut = await runEither(source, {}, {}, { maxRenderMs: 0.001 });
    expect(Result.isFailure(timedOut)).toBe(true);
    if (Result.isFailure(timedOut)) {
      expect(timedOut.failure._tag).toBe("RenderError");
      expect(timedOut.failure.message).toContain("limit exceeded");
    }

    const ok = await run(source, {}, {}, { maxRenderMs: 20_000 });
    expect(ok.startsWith("1,2,3,")).toBe(true);
    expect(ok.endsWith("999,1000,")).toBe(true);
  });

  it("enforces maxMemory (memoryLimit)", async () => {
    const source =
      "{% for i in (1..count) %}{% assign array = array | concat: array %}{% endfor %}{{ array | join }}";
    expect(await run(source, { array: ["a"], count: 3 }, {}, { maxMemory: 100 })).toBe(
      "a a a a a a a a",
    );

    const exceeded = await runEither(source, { array: ["a"], count: 100 }, {}, { maxMemory: 100 });
    expect(Result.isFailure(exceeded)).toBe(true);
    if (Result.isFailure(exceeded)) {
      expect(exceeded.failure._tag).toBe("RenderError");
      expect(exceeded.failure.message).toContain("Memory limit exceeded");
    }
  });

  it("rejects invalid maxRenderMs and maxMemory values", async () => {
    const badMs = await runEither("ok", {}, {}, { maxRenderMs: 0 });
    expect(Result.isFailure(badMs)).toBe(true);
    const badMem = await runEither("ok", {}, {}, { maxMemory: 0 });
    expect(Result.isFailure(badMem)).toBe(true);
  });

  it("supports orderedFilterParameters for for-loop modifiers", async () => {
    const source = "{% for i in (1..8) offset:2 reversed limit:3 %}{{ i }}{% endfor %}";
    expect(await run(source, {}, {}, { orderedFilterParameters: false })).toBe("543");
    expect(await run(source, {}, {}, { orderedFilterParameters: true })).toBe("876");
    expect(await run(source, {}, {}, { orderedFilterParameters: true })).toBe(
      await new Reference({ orderedFilterParameters: true }).parseAndRender(source),
    );
  });
});

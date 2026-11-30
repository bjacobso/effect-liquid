import { Effect, Either, Layer } from "effect";
import { Liquid as Reference } from "liquidjs";
import { describe, expect, it } from "vitest";
import * as Liquid from "../src/Liquid.js";
import * as Render from "../src/Render.js";
import * as Loader from "../src/TemplateLoader.js";

const run = (
  source: string,
  context: unknown = {},
  templates: Record<string, string> = {},
  config: Partial<Render.Config> = {},
) =>
  Effect.runPromise(
    Effect.flatMap(Liquid.parse(source), (document) => Liquid.render(document, context)).pipe(
      Effect.provide(Layer.merge(Render.layer(config), Loader.memory(templates))),
    ),
  );

const parseEither = (source: string) => Effect.runPromise(Effect.either(Liquid.parse(source)));

const oracle = (
  source: string,
  context: object = {},
  templates: Record<string, string> = {},
  options: Record<string, unknown> = {},
) => new Reference({ templates, ...options }).parseAndRender(source, structuredClone(context));

describe("liquid block comment and raw edge cases", () => {
  it("supports nested comment blocks inside {% liquid %}", async () => {
    const source = [
      "{% liquid",
      'echo "A"',
      "comment",
      "  comment",
      "    nested comment",
      "  endcomment",
      "  still in outer comment",
      "endcomment",
      'echo "B"',
      "%}",
    ].join("\n");
    expect(await run(source)).toBe("AB");
  });

  it("skips raw blocks containing endcomment inside {% liquid %} comment blocks", async () => {
    const source = [
      "{% liquid",
      'echo "start-"',
      "comment",
      "  raw",
      "    endcomment",
      "  endraw",
      "  still commented",
      "endcomment",
      'echo "end"',
      "%}",
    ].join("\n");
    expect(await run(source)).toBe("start-end");
  });

  it("rejects unclosed nested comment and unclosed raw inside {% liquid %} comment", async () => {
    const unclosedNested = await parseEither("{% liquid\ncomment\n  comment\n  endcomment\n%}");
    expect(Either.isLeft(unclosedNested)).toBe(true);
    if (Either.isLeft(unclosedNested)) expect(unclosedNested.left.message).toBe("Unclosed comment");

    const unclosedRaw = await parseEither("{% liquid\ncomment\n  raw\n  endcomment\n%}");
    expect(Either.isLeft(unclosedRaw)).toBe(true);
    if (Either.isLeft(unclosedRaw)) expect(unclosedRaw.left.message).toBe("Unclosed raw");

    const bareRaw = await parseEither("{% liquid\nraw\n  hello\nendraw\n%}");
    expect(Either.isLeft(bareRaw)).toBe(true);
  });

  it("handles comment delimiter with extra strings while still rejecting malformed comment args", async () => {
    const source = "{%comment}{% assign a = 1 %}{%endcomment}{% endif %}";
    expect(await run(source)).toBe("");
    expect(await run(source)).toBe(await oracle(source));

    const bad = await parseEither("{% comment foo %}hello{% endcomment %}");
    expect(Either.isLeft(bad)).toBe(true);
    if (Either.isLeft(bad)) expect(bad.left.message).toContain("Invalid comment syntax");
  });
});

describe("tablerow attribute coercion and control flow", () => {
  it("treats missing offset and limit variables as omitted (matching LiquidJS)", async () => {
    const offsetSource = "{% tablerow i in (1..3) offset:missing %}{{ i }}{% endtablerow %}";
    const limitSource = "{% tablerow i in (1..3) limit:missing %}{{ i }}{% endtablerow %}";
    const forLimitSource = "{% for i in (1..3) limit:missing %}{{ i }}{% endfor %}";

    expect(await run(offsetSource)).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td><td class="col3">3</td></tr>',
    );
    expect(await run(offsetSource)).toBe(await oracle(offsetSource));

    expect(await run(limitSource)).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td><td class="col3">3</td></tr>',
    );
    expect(await run(limitSource)).toBe(await oracle(limitSource));

    expect(await run(forLimitSource)).toBe("123");
    expect(await run(forLimitSource)).toBe(await oracle(forLimitSource));
  });

  it("coerces float, string, zero, negative, and invalid cols safely without NaN or fractional columns", async () => {
    expect(await run("{% tablerow i in (1..4) cols:2.9 %}{{ i }}{% endtablerow %}")).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td></tr><tr class="row2"><td class="col1">3</td><td class="col2">4</td></tr>',
    );
    expect(await run('{% tablerow i in (1..4) cols:"2" %}{{ i }}{% endtablerow %}')).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td></tr><tr class="row2"><td class="col1">3</td><td class="col2">4</td></tr>',
    );
    expect(await run("{% tablerow i in (1..3) cols:-2 %}{{ i }}{% endtablerow %}")).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td><td class="col3">3</td></tr>',
    );
    expect(
      await run("{% tablerow i in (1..3) cols:bad %}{{ i }}{% endtablerow %}", { bad: "nope" }),
    ).toBe(
      '<tr class="row1"><td class="col1">1</td><td class="col2">2</td><td class="col3">3</td></tr>',
    );
  });

  it("reports complete tablerowloop metadata across multi-row and partial-final-row tables", async () => {
    const source =
      "{% tablerow i in (1..5) cols:2 %}{{tablerowloop.index}}/{{tablerowloop.index0}}/{{tablerowloop.rindex}}/{{tablerowloop.rindex0}}/{{tablerowloop.first}}/{{tablerowloop.last}}/{{tablerowloop.length}}/{{tablerowloop.row}}/{{tablerowloop.col}}/{{tablerowloop.col0}}/{{tablerowloop.col_first}}/{{tablerowloop.col_last}}{% endtablerow %}";
    expect(await run(source)).toBe(await oracle(source));
  });

  it("preserves LiquidJS-compatible break and continue behavior inside tablerow", async () => {
    const breakSrc =
      "{% tablerow item in items cols:2 %}{% if item == 'b' %}{% break %}{% endif %}{{ item }}{% endtablerow %}";
    const continueSrc =
      "{% tablerow item in items cols:2 %}{% if item == 'b' %}{% continue %}{% endif %}{{ item }}{% endtablerow %}";
    const ctx = { items: ["a", "b", "c"] };
    expect(await run(breakSrc, ctx)).toBe(await oracle(breakSrc, ctx));
    expect(await run(continueSrc, ctx)).toBe(await oracle(continueSrc, ctx));
  });
});

describe("partial, include, render, and layout filename and scoping edge cases", () => {
  it("interpolates quoted filenames in include, render, and layout with both output and tag delimiters", async () => {
    const templates = {
      "cards/ada": "Card:{{ name }}",
      "layouts/dark": "DARK[{% block body %}default{% endblock %}]",
      "cards/yes": "YES",
    };
    const ctx = { name: "Ada", theme: "dark", ok: true };

    const includeSrc = '{% include "cards/{{ name | downcase }}" %}';
    expect(await run(includeSrc, ctx, templates)).toBe("Card:Ada");
    expect(await run(includeSrc, ctx, templates)).toBe(await oracle(includeSrc, ctx, templates));

    const renderSrc = '{% render "cards/{{ name | downcase }}", name: name %}';
    expect(await run(renderSrc, ctx, templates)).toBe("Card:Ada");
    expect(await run(renderSrc, ctx, templates)).toBe(await oracle(renderSrc, ctx, templates));

    const layoutSrc = '{% layout "layouts/{{ theme }}" %}{% block body %}Hi{% endblock %}';
    expect(await run(layoutSrc, ctx, templates)).toBe("DARK[Hi]");
    expect(await run(layoutSrc, ctx, templates)).toBe(await oracle(layoutSrc, ctx, templates));

    const tagInterpSrc = '{% include "cards/{% if ok %}yes{% else %}no{% endif %}" %}';
    expect(await run(tagInterpSrc, ctx, templates)).toBe("YES");
  });

  it("never interpolates untrusted variable values in dynamic partial lookups", async () => {
    const templates = {
      "{{ secret }}": "LITERAL",
      leaked: "LEAKED",
    };
    expect(
      await run("{% include tpl %}", { tpl: "{{ secret }}", secret: "leaked" }, templates),
    ).toBe("LITERAL");
  });

  it("supports dynamicPartials: false for unquoted static partial and layout names", async () => {
    const templates = {
      card: "Card:{{ x }}",
      "card.liquid": "CardExt:{{ x }}",
      base: "Base[{% block %}empty{% endblock %}]",
    };
    const ctx = { card: "wrong", base: "wrong", x: 7 };

    expect(await run("{% include card, x: x %}", ctx, templates, { dynamicPartials: false })).toBe(
      "Card:7",
    );
    expect(await run("{% include card, x: x %}", ctx, templates, { dynamicPartials: false })).toBe(
      await oracle("{% include card, x: x %}", ctx, templates, { dynamicPartials: false }),
    );

    expect(await run("{% render card, x: x %}", ctx, templates, { dynamicPartials: false })).toBe(
      "Card:7",
    );

    expect(
      await run("{% include card.liquid, x: x %}", ctx, templates, { dynamicPartials: false }),
    ).toBe("CardExt:7");

    expect(await run("{% layout base %}Hello", ctx, templates, { dynamicPartials: false })).toBe(
      "Base[Hello]",
    );
  });

  it("preserves include vs render scoping, counter, and cycle isolation", async () => {
    const templates = {
      inc: "{% assign shared = 'from-include' %}{% increment c %}{% cycle 'a', 'b' %}",
      ren: "{% assign isolated = 'from-render' %}{% increment c %}{% cycle 'a', 'b' %}",
    };
    const source =
      "{% increment c %}{% cycle 'a', 'b' %}|{% include 'inc' %}|{% render 'ren' %}|{{ shared }}|{{ isolated }}|{% increment c %}";
    expect(await run(source, {}, templates)).toBe("0a|1b|0a|from-include||2");
    expect(await run(source, {}, templates)).toBe(await oracle(source, {}, templates));
  });
});

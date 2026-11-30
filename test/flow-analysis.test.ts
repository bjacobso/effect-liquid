import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import type { Document } from "../src/Ast.js";
import * as Binding from "../src/Binding.js";
import * as Builtins from "../src/Builtins.js";
import * as Filter from "../src/Filter.js";
import * as Liquid from "../src/Liquid.js";
import { make } from "../src/Source.js";

const analyze = (source: string, id = "test.liquid") =>
  Effect.runPromise(Effect.flatMap(Liquid.parse(make(source, id)), Liquid.analyze));

describe("SPEC §8 acceptance examples", () => {
  it("extracts external paths and filter arguments with exact spans", async () => {
    const source = "{{ user.name | default: fallback }}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.coverageReasons).toEqual([]);
    expect(result.externalRoots).toEqual(["user", "fallback"]);
    expect(result.externalPaths).toEqual(["user.name", "fallback"]);
    expect(result.occurrences.map((o) => source.slice(o.span.start, o.span.end))).toEqual([
      "user.name",
      "fallback",
    ]);
  });

  it("distinguishes local assign read from external source with derived provenance", async () => {
    const source = "{% assign x = user.name %}{{ x }}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["user"]);
    expect(result.externalPaths).toEqual(["user.name"]);
    expect(result.derivedInputPaths).toEqual(["user.name"]);
    expect(result.bindings).toHaveLength(1);
    expect(result.bindings[0]?.kind).toBe("assign");
    expect(result.bindings[0]?.name).toBe("x");
    const [rhs, read] = result.occurrences;
    expect(rhs?.external).toBe(true);
    expect(read?.external).toBe(false);
    expect(read?.bindings).toEqual([result.bindings[0]!.id]);
    expect(read?.derivedPaths).toEqual(["user.name"]);
    expect(source.slice(read!.span.start, read!.span.end)).toBe("x");
  });

  it("keeps read before write external even when assigned later", async () => {
    const source = "{{ x }}{% assign x = 1 %}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["x"]);
    expect(result.occurrences).toHaveLength(1);
    expect(result.occurrences[0]?.external).toBe(true);
    expect(result.occurrences[0]?.bindings).toEqual([]);
    expect(source.slice(result.occurrences[0]!.span.start, result.occurrences[0]!.span.end)).toBe(
      "x",
    );
  });

  it("preserves may-be-external read after conditional assignment", async () => {
    const source = "{% if flag %}{% assign x = 1 %}{% endif %}{{ x }}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["flag", "x"]);
    const readX = result.occurrences.find((o) => o.path === "x")!;
    expect(readX.external).toBe(true);
    expect(readX.bindings).toEqual([result.bindings[0]!.id]);
  });

  it("tracks loop item local read and derived element path", async () => {
    const source = "{% for p in products %}{{ p.title }}{% endfor %}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["products"]);
    expect(result.externalPaths).toEqual(["products"]);
    expect(result.derivedInputPaths).toEqual(["products[*].title"]);
    const readP = result.occurrences.find((o) => o.path === "p.title")!;
    expect(readP.external).toBe(false);
    expect(readP.derivedPaths).toEqual(["products[*].title"]);
    expect(source.slice(readP.span.start, readP.span.end)).toBe("p.title");
  });

  it("records computed bracket access plus independent index read", async () => {
    const source = "{{ labels[locale] }}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["labels", "locale"]);
    expect(result.externalPaths).toEqual(["labels[locale]", "locale"]);
    expect(result.occurrences.map((o) => source.slice(o.span.start, o.span.end))).toEqual([
      "labels[locale]",
      "locale",
    ]);
  });

  it("produces no reads inside raw or comment blocks", async () => {
    const result = await analyze(
      "{% raw %}{{ ignored }}{% endraw %}{% comment %}{{ also_ignored }}{% endcomment %}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.occurrences).toEqual([]);
    expect(result.externalRoots).toEqual([]);
  });
});

describe("reads before writes and capture timing", () => {
  it("evaluates assign RHS before binding target name", async () => {
    const result = await analyze("{% assign x = x %}{{ x }}");
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["x"]);
    expect(result.occurrences.map((o) => o.external)).toEqual([true, false]);
    expect(result.occurrences[1]?.derivedPaths).toEqual(["x"]);
  });

  it("evaluates capture body before binding capture target and exposes inner assigns", async () => {
    const source =
      "{% capture msg %}{{ msg }}{% assign helper = user.name %}{{ helper }}{% endcapture %}{{ msg }}{{ helper }}";
    const result = await analyze(source);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["msg", "user"]);
    const msgReads = result.occurrences.filter((o) => o.path === "msg");
    expect(msgReads).toHaveLength(2);
    expect(msgReads[0]?.external).toBe(true);
    expect(msgReads[0]?.bindings).toEqual([]);
    expect(msgReads[1]?.external).toBe(false);
    expect(msgReads[1]?.bindings).toHaveLength(1);
    const helperReads = result.occurrences.filter((o) => o.path === "helper");
    expect(helperReads).toHaveLength(2);
    expect(helperReads.every((o) => !o.external)).toBe(true);
    expect(helperReads[1]?.derivedPaths).toEqual(["user.name"]);
  });
});

describe("branch joins (if/elsif/else, unless, case/when)", () => {
  it("joins definite writes across if/elsif/else and preserves uncertainty when any branch omits write", async () => {
    const definite = await analyze(
      "{% if a %}{% assign x = 1 %}{% elsif b %}{% assign x = 2 %}{% else %}{% assign x = 3 %}{% endif %}{{ x }}",
    );
    expect(definite.coverage).toBe("complete");
    expect(definite.externalRoots).toEqual(["a", "b"]);
    const readDef = definite.occurrences.find((o) => o.path === "x")!;
    expect(readDef.external).toBe(false);
    expect(readDef.bindings).toHaveLength(3);

    const partial = await analyze(
      "{% if a %}{% assign x = 1 %}{% elsif b %}{% else %}{% assign x = 3 %}{% endif %}{{ x }}",
    );
    expect(partial.coverage).toBe("complete");
    expect(partial.externalRoots).toEqual(["a", "b", "x"]);
    const readPart = partial.occurrences.find((o) => o.path === "x")!;
    expect(readPart.external).toBe(true);
    expect(readPart.bindings).toHaveLength(2);
  });

  it("handles unless and unless/else joins", async () => {
    const withoutElse = await analyze("{% unless flag %}{% assign x = 1 %}{% endunless %}{{ x }}");
    expect(withoutElse.coverage).toBe("complete");
    expect(withoutElse.externalRoots).toEqual(["flag", "x"]);

    const withElse = await analyze(
      "{% unless flag %}{% assign x = 1 %}{% else %}{% assign x = 2 %}{% endunless %}{{ x }}",
    );
    expect(withElse.coverage).toBe("complete");
    expect(withElse.externalRoots).toEqual(["flag"]);
    expect(withElse.occurrences.find((o) => o.path === "x")?.external).toBe(false);
  });

  it("handles case/when definite joins, missing-branch uncertainty, and multi-match propagation", async () => {
    const definite = await analyze(
      '{% case kind %}{% when "a" %}{% assign x = 1 %}{% when "b" %}{% assign x = 2 %}{% else %}{% assign x = 3 %}{% endcase %}{{ x }}',
    );
    expect(definite.coverage).toBe("complete");
    expect(definite.externalRoots).toEqual(["kind"]);
    const defX = definite.occurrences.find((o) => o.path === "x")!;
    expect(defX.external).toBe(false);
    expect(defX.bindings).toHaveLength(3);

    const missingInWhen = await analyze(
      '{% case kind %}{% when "a" %}{% assign x = 1 %}{% when "b" %}{% assign y = 2 %}{% else %}{% assign x = 3 %}{% endcase %}{{ x }}',
    );
    expect(missingInWhen.coverage).toBe("complete");
    expect(missingInWhen.externalRoots).toEqual(["kind", "x"]);

    const multiMatch = await analyze(
      '{% case a %}{% when "x" %}{% assign next = a %}{% when next %}{{ next }}{% endcase %}',
    );
    expect(multiMatch.coverage).toBe("complete");
    const whenReads = multiMatch.occurrences.filter((o) => o.path === "next");
    expect(whenReads).toHaveLength(2);
    // Earlier `when "x"` may or may not have matched, so `next` carries both binding and external possibility.
    expect(whenReads[0]?.bindings).toHaveLength(1);
    expect(whenReads[0]?.external).toBe(true);
    expect(whenReads[0]?.derivedPaths).toEqual(["a", "next"]);

    const elseOnly = await analyze("{% case a %}{% else %}{% assign x = 1 %}{% endcase %}{{ x }}");
    expect(elseOnly.coverage).toBe("complete");
    expect(elseOnly.externalRoots).toEqual(["a"]);
  });
});

describe("zero-iteration loops and built-in loop scopes", () => {
  it("models empty-collection else vs limit/offset slicing to zero", async () => {
    const withElse = await analyze(
      "{% for p in products %}{% assign x = p.name %}{% else %}{% assign x = fallback %}{% endfor %}{{ x }}",
    );
    expect(withElse.coverage).toBe("complete");
    expect(withElse.externalRoots).toEqual(["products", "fallback"]);
    const xAfter = withElse.occurrences.find((o) => o.path === "x")!;
    expect(xAfter.external).toBe(false);
    expect(xAfter.bindings).toHaveLength(2);
    expect(xAfter.derivedPaths).toEqual(["products[*].name", "fallback"]);

    // With limit/offset, a nonempty collection can be sliced to 0 items, skipping both body and else.
    const withLimit = await analyze(
      "{% for p in products limit: max %}{% assign x = p.name %}{% else %}{% assign x = fallback %}{% endfor %}{{ x }}",
    );
    expect(withLimit.coverage).toBe("complete");
    expect(withLimit.externalRoots).toEqual(["products", "max", "fallback", "x"]);
    expect(withLimit.occurrences.find((o) => o.path === "x")?.external).toBe(true);
  });

  it("scopes forloop and tablerowloop strictly to loop bodies", async () => {
    const forRes = await analyze(
      "{% for p in items %}{{ forloop.index }}{% else %}{{ forloop }}{% endfor %}{{ forloop }}",
    );
    expect(forRes.coverage).toBe("complete");
    const reads = forRes.occurrences.filter((o) => o.expression.root === "forloop");
    expect(reads.map((o) => o.external)).toEqual([false, true, true]);
    expect(forRes.externalRoots).toEqual(["items", "forloop"]);

    const tableRes = await analyze(
      "{% tablerow p in items %}{{ tablerowloop.col }}{% assign x = 1 %}{% endtablerow %}{{ tablerowloop }}{{ x }}",
    );
    expect(tableRes.coverage).toBe("complete");
    expect(tableRes.externalRoots).toEqual(["items", "tablerowloop", "x"]);
    const trReads = tableRes.occurrences.filter((o) => o.expression.root === "tablerowloop");
    expect(trReads.map((o) => o.external)).toEqual([false, true]);
  });
});

describe("bounded fixed-point loop-carried assignments", () => {
  it("resolves loop-carried read-before-write with complete coverage", async () => {
    const result = await analyze(
      "{% for p in products %}{{ acc }}{% assign acc = p.title %}{% endfor %}{{ acc }}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.coverageReasons).toEqual([]);
    expect(result.externalRoots).toEqual(["products", "acc"]);
    const accReads = result.occurrences.filter((o) => o.path === "acc");
    expect(accReads).toHaveLength(2);
    // Inside loop: external on iter 1, bound to loop assign on iter 2+.
    expect(accReads[0]?.external).toBe(true);
    expect(accReads[0]?.bindings).toHaveLength(1);
    expect(accReads[0]?.derivedPaths).toEqual(["products[*].title", "acc"]);
    // After loop: same merged state (0 iterations vs >=1 iterations).
    expect(accReads[1]?.external).toBe(true);
    expect(accReads[1]?.bindings).toEqual(accReads[0]?.bindings);
  });

  it("converges pre-initialized loop-carried variables without spurious externals", async () => {
    const result = await analyze(
      "{% assign prev = first %}{% for p in products %}{{ prev }}{% assign prev = p %}{% endfor %}{{ prev }}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["first", "products"]);
    const prevReads = result.occurrences.filter((o) => o.path === "prev");
    expect(prevReads).toHaveLength(2);
    expect(prevReads[0]?.external).toBe(false);
    expect(prevReads[0]?.bindings).toHaveLength(2);
    expect(prevReads[0]?.derivedPaths).toEqual(["first", "products[*]"]);
    expect(prevReads[1]?.external).toBe(false);
    expect(prevReads[1]?.bindings).toHaveLength(2);
    expect([...(prevReads[1]?.derivedPaths ?? [])].sort()).toEqual(["first", "products[*]"]);
  });

  it("converges multi-iteration shift chains and nested loops", async () => {
    const chain = await analyze(
      "{% assign a = init %}{% for p in products %}{{ c }}{% assign c = b %}{% assign b = a %}{% assign a = p %}{% endfor %}",
    );
    expect(chain.coverage).toBe("complete");
    expect(chain.externalRoots).toEqual(["init", "products", "c", "b"]);
    const readC = chain.occurrences.find((o) => o.path === "c")!;
    expect(readC.derivedPaths).toContain("init");
    expect(readC.derivedPaths).toContain("products[*]");

    const nested = await analyze(
      "{% assign total = seed %}{% for g in groups %}{% for p in g.items %}{{ total }}{% assign total = p.price %}{% endfor %}{% endfor %}{{ total }}",
    );
    expect(nested.coverage).toBe("complete");
    expect(nested.externalRoots).toEqual(["seed", "groups"]);
    const totalReads = nested.occurrences.filter((o) => o.path === "total");
    expect(totalReads).toHaveLength(2);
    expect(totalReads.every((o) => !o.external)).toBe(true);
    expect([...(totalReads[1]?.derivedPaths ?? [])].sort()).toEqual([
      "groups[*].items[*].price",
      "seed",
    ]);
  });

  it("widens recursive origin growth cleanly without non-termination", async () => {
    const result = await analyze(
      "{% assign node = root %}{% for p in steps %}{% assign node = node.next %}{% endfor %}{{ node }}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["root", "steps"]);
    const readNode = result.occurrences.filter((o) => o.path === "node").at(-1)!;
    expect(readNode.external).toBe(false);
    expect(readNode.bindings).toHaveLength(2);
    // 0-iteration path preserves `root`, while recursive `node.next` paths are widened without fabricating chains.
    expect(readNode.derivedPaths).toEqual(["root"]);
  });
});

describe("control transfers (break and continue)", () => {
  it("excludes break branch from post-if fallthrough while keeping it in loop exit", async () => {
    const result = await analyze(
      "{% for p in products %}{% if flag %}{% break %}{% else %}{% assign x = 1 %}{% endif %}{{ x }}{% endfor %}{{ x }}",
    );
    expect(result.coverage).toBe("complete");
    const xReads = result.occurrences.filter((o) => o.path === "x");
    expect(xReads).toHaveLength(2);
    // Inside loop after endif: only the else branch reaches here.
    expect(xReads[0]?.external).toBe(false);
    expect(xReads[0]?.bindings).toHaveLength(1);
    // After loop: break or 0 iterations can leave x unassigned.
    expect(xReads[1]?.external).toBe(true);
    expect(xReads[1]?.bindings).toHaveLength(1);
  });

  it("propagates continue state to both next iteration and loop exit, but not fallthrough", async () => {
    const result = await analyze(
      "{% for p in products %}{{ x }}{% if flag %}{% assign x = p.a %}{% continue %}{% else %}{% assign x = p.b %}{% endif %}{{ x }}{% endfor %}{{ x }}",
    );
    expect(result.coverage).toBe("complete");
    const xReads = result.occurrences.filter((o) => o.path === "x");
    expect(xReads).toHaveLength(3);
    const assignA = result.bindings.find((b) => b.kind === "assign" && b.name === "x")!;
    const assignB = result.bindings.filter((b) => b.kind === "assign" && b.name === "x")[1]!;
    // Top of loop: external (iter 1) + assignA (from continue) + assignB (from normal end).
    expect(xReads[0]?.external).toBe(true);
    expect(xReads[0]?.bindings).toContain(assignA.id);
    expect(xReads[0]?.bindings).toContain(assignB.id);
    // After endif inside loop: only else branch (assignB) falls through!
    expect(xReads[1]?.external).toBe(false);
    expect(xReads[1]?.bindings).toEqual([assignB.id]);
    expect(xReads[1]?.derivedPaths).toEqual(["products[*].b"]);
    // After loop: 0-iter + assignA (last iter continue) + assignB (normal exit).
    expect(xReads[2]?.external).toBe(true);
    expect(xReads[2]?.bindings).toContain(assignA.id);
    expect(xReads[2]?.bindings).toContain(assignB.id);
  });

  it("does not feed break assignments into the loop back-edge", async () => {
    const result = await analyze(
      "{% for p in products %}{{ found }}{% if p.match %}{% assign found = p.name %}{% break %}{% endif %}{% endfor %}{{ found }}",
    );
    expect(result.coverage).toBe("complete");
    const foundReads = result.occurrences.filter((o) => o.path === "found");
    expect(foundReads).toHaveLength(2);
    // Top of loop: break never loops back, so found is NEVER bound from the break branch!
    expect(foundReads[0]?.bindings).toEqual([]);
    expect(foundReads[0]?.external).toBe(true);
    // After loop: break DOES reach loop exit!
    expect(foundReads[1]?.bindings).toHaveLength(1);
    expect(foundReads[1]?.external).toBe(true);
    expect(foundReads[1]?.derivedPaths).toEqual(["products[*].name", "found"]);
  });

  it("stops traversal in unreachable code after unconditional break and preserves capture writes", async () => {
    const unreachable = await analyze(
      "{% for p in products %}{% if flag %}{% break %}{% else %}{% break %}{% endif %}{{ dead }}{% endfor %}",
    );
    expect(unreachable.coverage).toBe("complete");
    expect(unreachable.externalRoots).toEqual(["products", "flag"]);

    const captureBreak = await analyze(
      "{% for p in products %}{% capture out %}hi{% break %}{% endcapture %}{% endfor %}{{ out }}",
    );
    expect(captureBreak.coverage).toBe("complete");
    const outRead = captureBreak.occurrences.find((o) => o.path === "out")!;
    expect(outRead.bindings).toHaveLength(1);
    expect(outRead.external).toBe(true);
  });

  it("propagates break in for-else to enclosing loop and marks tablerow control conservative", async () => {
    const forElseBreak = await analyze(
      "{% for outer in outers %}{% for inner in inners %}{{ inner }}{% else %}{% assign hit = outer %}{% break %}{% endfor %}{% endfor %}{{ hit }}",
    );
    expect(forElseBreak.coverage).toBe("complete");
    const hitRead = forElseBreak.occurrences.find((o) => o.path === "hit")!;
    expect(hitRead.bindings).toHaveLength(1);
    expect(hitRead.derivedPaths).toEqual(["outers[*]", "hit"]);

    const tableBreak = await analyze("{% tablerow p in items %}{% break %}{% endtablerow %}");
    expect(tableBreak.coverage).toBe("partial");
    expect(tableBreak.coverageReasons.some((r) => r.includes("TableRow loop control flow"))).toBe(
      true,
    );
  });
});

describe("shadow restoration", () => {
  it("keeps loop local shadowing assign inside loop and restores template frame after loop", async () => {
    const result = await analyze(
      "{% assign p = 9 %}{% for p in items %}{% assign p = 4 %}{{ p }}{% endfor %}{{ p }}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["items"]);
    const pReads = result.occurrences.filter((o) => o.path === "p");
    expect(pReads).toHaveLength(2);
    const loopBinding = result.bindings.find((b) => b.kind === "loop" && b.name === "p")!;
    const assignBindings = result.bindings.filter((b) => b.kind === "assign" && b.name === "p");
    expect(pReads[0]?.bindings).toEqual([loopBinding.id]);
    expect(pReads[0]?.derivedPaths).toEqual(["items[*]"]);
    expect([...(pReads[1]?.bindings ?? [])].sort()).toEqual(assignBindings.map((b) => b.id).sort());
    expect(pReads[1]?.external).toBe(false);
  });

  it("restores outer loop locals after nested loops with the same variable name", async () => {
    const result = await analyze(
      "{% for x in outer %}{% for x in inner %}{{ x }}{% endfor %}{{ x }}{{ forloop.index }}{% endfor %}{{ x }}",
    );
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["outer", "inner", "x"]);
    const xReads = result.occurrences.filter((o) => o.path === "x");
    expect(xReads).toHaveLength(3);
    expect(xReads[0]?.derivedPaths).toEqual(["inner[*]"]);
    expect(xReads[1]?.derivedPaths).toEqual(["outer[*]"]);
    expect(xReads[2]?.external).toBe(true);
    expect(xReads[2]?.bindings).toEqual([]);
  });

  it("restores loop shadowing after capture targeting the loop variable name", async () => {
    const result = await analyze(
      "{% for x in items %}{% capture x %}v:{{ x }}{% endcapture %}{{ x }}{% endfor %}{{ x }}",
    );
    expect(result.coverage).toBe("complete");
    const xReads = result.occurrences.filter((o) => o.path === "x");
    expect(xReads).toHaveLength(3);
    const loopBinding = result.bindings.find((b) => b.kind === "loop" && b.name === "x")!;
    const captureBinding = result.bindings.find((b) => b.kind === "capture" && b.name === "x")!;
    expect(xReads[0]?.bindings).toEqual([loopBinding.id]);
    expect(xReads[1]?.bindings).toEqual([loopBinding.id]);
    expect(xReads[2]?.bindings).toEqual([captureBinding.id]);
    expect(xReads[2]?.external).toBe(true);
  });
});

describe("tag metadata, opaque tags, and filter isolation", () => {
  it("provides explicit traversal and scope metadata for every built-in AST tag", () => {
    const expectedTags: readonly Binding.TagKind[] = [
      "Text",
      "Output",
      "Counter",
      "Cycle",
      "Assign",
      "Capture",
      "If",
      "Case",
      "For",
      "TableRow",
      "Break",
      "Continue",
      "Block",
      "Layout",
      "Partial",
    ];
    for (const tag of expectedTags) {
      const meta = Binding.tagMetadata({ _tag: tag });
      expect(meta?.tag).toBe(tag);
    }
    expect(Binding.builtinTagMetadata.Assign.readsBeforeWrite).toBe(true);
    expect(Binding.builtinTagMetadata.Capture.writesAfterBody).toBe(true);
    expect(Binding.builtinTagMetadata.For.restoresShadowedLocals).toBe(true);
    expect(Binding.builtinTagMetadata.TableRow.restoresShadowedLocals).toBe(true);
    expect(Binding.tagMetadata({ _tag: "CustomOpaqueTag" })).toBeUndefined();
  });

  it("surfaces opaque custom tags with diagnostic and partial coverage", async () => {
    const source = make("{% custom %}", "opaque.liquid");
    const doc = {
      _tag: "Document",
      source,
      body: [{ _tag: "CustomOpaqueTag", span: { sourceId: source.id, start: 0, end: 12 } }],
    } as unknown as Document;
    const result = await Effect.runPromise(Liquid.analyze(doc));
    expect(result.coverage).toBe("partial");
    expect(result.diagnostics).toHaveLength(1);
    expect(result.diagnostics[0]?.code).toBe("OpaqueTag");
    expect(result.coverageReasons[0]).toContain("Opaque tag without analysis metadata");
  });

  it("never invokes custom filter runtime handlers and does not fabricate provenance across filters", async () => {
    let called = false;
    const registry = Filter.add(Builtins.registry, "boom", {
      run: () =>
        Effect.sync(() => {
          called = true;
          return "never";
        }),
    });
    const doc = await Effect.runPromise(Liquid.parse("{% assign x = user.name | boom %}{{ x }}"));
    const result = await Effect.runPromise(Liquid.analyze(doc, registry));
    expect(called).toBe(false);
    expect(result.coverage).toBe("complete");
    expect(result.externalRoots).toEqual(["user"]);
    const readX = result.occurrences.find((o) => o.path === "x")!;
    expect(readX.external).toBe(false);
    expect(readX.derivedPaths).toEqual([]);
  });
});

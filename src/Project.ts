import { Effect } from "effect";
import { type Analysis, analyze, path } from "./Analyze.js";
import type { Document, Expression, Node } from "./Ast.js";
import * as Binding from "./Binding.js";
import { registry as builtins } from "./Builtins.js";
import type { BuiltinFilterError, Diagnostic, LoadError, ParseError } from "./Diagnostic.js";
import { ParseError as ParseErrorClass } from "./Diagnostic.js";
import { embeddedExpression } from "./EmbeddedExpression.js";
import type { Registry } from "./Filter.js";
import type { ParseOptions } from "./Lexer.js";
import { parse } from "./Parser.js";
import type { Span } from "./Source.js";
import {
  type DependencyRevision,
  parseOptionsKey,
  registryRevision,
  sourceRevision,
  type TemplateCache,
  TemplateLoader,
} from "./TemplateLoader.js";

export interface DependencyEdge {
  readonly from: string;
  readonly to: string | undefined;
  readonly specifier: string | undefined;
  readonly mode: "render" | "include" | "layout";
  readonly span: Span;
  readonly resolved: boolean;
  readonly cyclic: boolean;
  readonly blocks?: readonly string[];
}

export interface IncludeFlowSummary {
  readonly id: string;
  readonly reads: readonly string[];
  readonly mustAssign: readonly string[];
  readonly mayAssign: readonly string[];
}

export interface ProjectAnalysis {
  readonly entry: Analysis;
  readonly documents: readonly { readonly id: string; readonly analysis: Analysis }[];
  readonly edges: readonly DependencyEdge[];
  readonly includeSummaries: readonly IncludeFlowSummary[];
  readonly externalPaths: readonly string[];
  readonly diagnostics: readonly Diagnostic[];
  readonly coverage: "complete" | "partial";
  readonly coverageReasons: readonly string[];
}

export interface ProjectOptions {
  readonly maxDepth?: number;
  readonly maxDocuments?: number;
  readonly globals?: readonly string[];
  readonly cache?: TemplateCache;
}

interface ProjectSlot {
  readonly external: boolean;
  readonly origins: readonly string[];
}

const unique = <T>(values: readonly T[]): T[] => [...new Set(values)];

const mergeSlots = (slots: readonly (ProjectSlot | undefined)[]): ProjectSlot => ({
  external: slots.some((s) => !s || s.external),
  origins: unique(slots.flatMap((s) => s?.origins ?? [])),
});

const docParseOptions = (doc: Document): ParseOptions => ({
  ...doc.whitespace,
  ...doc.delimiters,
  groupedExpressions: doc.groupedExpressions ?? false,
});

const staticTemplateName = (expr: Expression, doc: Document): string | undefined => {
  const outputLeft = doc.delimiters?.outputDelimiterLeft ?? "{{";
  return expr._tag === "Literal" &&
    typeof expr.value === "string" &&
    !expr.value.includes(outputLeft)
    ? expr.value
    : undefined;
};

const collectBlocks = (nodes: readonly Node[]): string[] => {
  const names = new Set<string>();
  const walk = (list: readonly Node[]): void => {
    for (const node of list) {
      switch (node._tag) {
        case "Block":
          names.add(node.name);
          walk(node.body);
          break;
        case "Capture":
        case "Layout":
        case "TableRow":
          walk(node.body);
          break;
        case "If":
          for (const branch of node.branches) walk(branch.body);
          walk(node.otherwise);
          break;
        case "Case":
          for (const branch of node.branches) walk(branch.body);
          walk(node.otherwise);
          break;
        case "For":
          walk(node.body);
          walk(node.otherwise);
          break;
      }
    }
  };
  walk(nodes);
  return [...names];
};

const summarizeAssignments = (
  nodes: readonly Node[],
): { readonly must: Set<string>; readonly may: Set<string> } => {
  const must = new Set<string>();
  const may = new Set<string>();
  const intersect = (sets: readonly Set<string>[]): Set<string> => {
    if (!sets.length) return new Set();
    const out = new Set(sets[0]!);
    for (let i = 1; i < sets.length; i++) {
      for (const name of out) if (!sets[i]!.has(name)) out.delete(name);
    }
    return out;
  };
  for (const node of nodes) {
    switch (node._tag) {
      case "Assign":
      case "Counter":
        must.add(node.name);
        may.add(node.name);
        break;
      case "Capture": {
        const inner = summarizeAssignments(node.body);
        for (const name of inner.must) must.add(name);
        for (const name of inner.may) may.add(name);
        must.add(node.name);
        may.add(node.name);
        break;
      }
      case "If":
      case "Case": {
        const branchResults = [
          ...node.branches.map((b) => summarizeAssignments(b.body)),
          summarizeAssignments(node.otherwise),
        ];
        for (const name of intersect(branchResults.map((r) => r.must))) must.add(name);
        for (const r of branchResults) for (const name of r.may) may.add(name);
        break;
      }
      case "For": {
        const bodyRes = summarizeAssignments(node.body);
        const elseRes = summarizeAssignments(node.otherwise);
        for (const name of intersect([bodyRes.must, elseRes.must])) must.add(name);
        for (const name of bodyRes.may) may.add(name);
        for (const name of elseRes.may) may.add(name);
        break;
      }
      case "TableRow": {
        const bodyRes = summarizeAssignments(node.body);
        for (const name of bodyRes.may) may.add(name);
        break;
      }
      case "Block":
      case "Layout": {
        const inner = summarizeAssignments(node.body);
        for (const name of inner.must) must.add(name);
        for (const name of inner.may) may.add(name);
        break;
      }
    }
  }
  return { must, may };
};

/** Bounded project-wide dependency traversal with shared include flow summaries, layout edges, and cache invalidation. */
export const analyzeProject = <E = never, R = never>(
  document: Document,
  options: ProjectOptions = {},
  registry: Registry<E | BuiltinFilterError, R> = builtins,
): Effect.Effect<ProjectAnalysis, LoadError | ParseError, TemplateLoader> =>
  Effect.gen(function* () {
    const loader = yield* TemplateLoader;
    const entryOptions = docParseOptions(document);
    const summaryKey = options.cache
      ? JSON.stringify([
          "analyzeProject",
          document.source.id,
          sourceRevision(document.source),
          parseOptionsKey(entryOptions),
          registryRevision(registry),
          options.maxDepth ?? 32,
          options.maxDocuments ?? 128,
          [...(options.globals ?? [])].sort(),
        ])
      : undefined;

    if (options.cache && summaryKey) {
      const cached = yield* options.cache.getSummary<ProjectAnalysis>(summaryKey, loader);
      if (cached) return cached;
    }

    const documents: { id: string; analysis: Analysis }[] = [];
    const analyzedById = new Map<string, Analysis>();
    const edges: DependencyEdge[] = [];
    const includeSummaries: IncludeFlowSummary[] = [];
    const diagnostics: Diagnostic[] = [];
    const seenDiagnostics = new Set<string>();
    const reasons = new Set<string>();
    const externalPaths = new Set<string>();
    const dependencyRevisions: DependencyRevision[] = [];
    const seenDeps = new Set<string>();
    let visited = 0;

    const recordDep = (
      specifier: string,
      referrer: string,
      kind: "render" | "include" | "layout",
      id: string,
      revision: string,
    ) => {
      const key = `${specifier}\0${referrer}\0${kind}`;
      if (!seenDeps.has(key)) {
        seenDeps.add(key);
        dependencyRevisions.push({ specifier, referrer, kind, id, revision });
      }
    };

    const parseChild = (
      source: {
        readonly id: string;
        readonly text: string;
        readonly revision?: string;
      },
      opts: ParseOptions,
    ) => (options.cache ? options.cache.getOrParse(source, opts, registry) : parse(source, opts));

    const addDiagnostic = (diagnostic: Diagnostic) => {
      const key = `${diagnostic.code}:${diagnostic.span.sourceId}:${diagnostic.span.start}:${diagnostic.message}`;
      if (!seenDiagnostics.has(key)) {
        seenDiagnostics.add(key);
        diagnostics.push(diagnostic);
      }
    };

    const entry = yield* analyze(document, registry);
    analyzedById.set(document.source.id, entry);

    type Resolver = (p: string, at: Span, emit?: boolean) => readonly string[];

    const exprOrigins = (
      e: Expression,
      env: Binding.Flow<ProjectSlot>,
      resolve: Resolver,
    ): readonly string[] => {
      if (e._tag !== "Lookup") return [];
      const slot = Binding.read(env, e.root);
      const suffix = path(e).slice(e.root.length);
      return unique([
        ...(slot?.origins ?? []).map((o) => o + suffix),
        ...(!slot || slot.external ? resolve(path(e), e.span, false) : []),
      ]);
    };

    const visit = (
      doc: Document,
      analysis: Analysis,
      env: Binding.Flow<ProjectSlot>,
      ancestors: readonly string[],
      resolve: Resolver,
      readCollector?: Set<string>,
    ): Effect.Effect<
      { readonly must: Set<string>; readonly may: Set<string> },
      LoadError | ParseError,
      TemplateLoader
    > =>
      Effect.gen(function* () {
        yield* Effect.yieldNow();
        documents.push({ id: doc.source.id, analysis });
        analyzedById.set(doc.source.id, analysis);
        for (const reason of analysis.coverageReasons) {
          if (
            !reason.startsWith("Unanalyzed ") &&
            !reason.startsWith("Layout dependency analysis is partial") &&
            !reason.startsWith("Block inheritance analysis is partial")
          ) {
            reasons.add(reason);
          }
        }

        let embeddedDepth = 0;

        const visitExpr = (e: Expression, currentEnv: Binding.Flow<ProjectSlot>): void => {
          switch (e._tag) {
            case "Access":
              visitExpr(e.receiver, currentEnv);
              for (const seg of e.segments) visitExpr(seg, currentEnv);
              break;
            case "SelfLookup": {
              const [first, ...rest] = e.segments;
              if (first?._tag === "Literal" && typeof first.value === "string") {
                visitExpr(
                  { _tag: "Lookup", root: first.value, segments: rest, span: e.span },
                  currentEnv,
                );
              } else {
                for (const seg of e.segments) visitExpr(seg, currentEnv);
              }
              break;
            }
            case "Lookup": {
              const slot = Binding.read(currentEnv, e.root);
              const fullPath = path(e);
              const suffix = fullPath.slice(e.root.length);
              if (!slot || slot.external) {
                if (readCollector) readCollector.add(fullPath);
                for (const resolved of resolve(fullPath, e.span, true)) {
                  externalPaths.add(resolved);
                }
              }
              if (slot) {
                for (const origin of slot.origins) {
                  externalPaths.add(origin + suffix);
                }
              }
              for (const seg of e.segments) visitExpr(seg, currentEnv);
              break;
            }
            case "Filter": {
              visitExpr(e.input, currentEnv);
              for (const arg of [...e.args, ...Object.values(e.named)]) visitExpr(arg, currentEnv);
              const filter = registry.filters.get(e.name);
              if (filter && "expression" in filter) {
                const alias = e.args[0];
                const predicate = e.args[1];
                if (
                  embeddedDepth < 32 &&
                  alias?._tag === "Literal" &&
                  typeof alias.value === "string" &&
                  predicate?._tag === "Literal" &&
                  typeof predicate.value === "string"
                ) {
                  const next = Binding.fork(currentEnv);
                  next.locals.set(alias.value, {
                    external: false,
                    origins: exprOrigins(e.input, currentEnv, resolve).map((p) => `${p}[*]`),
                  });
                  embeddedDepth++;
                  try {
                    visitExpr(
                      embeddedExpression(predicate.value, predicate.span, doc.groupedExpressions),
                      next,
                    );
                  } catch (error) {
                    if (!(error instanceof ParseErrorClass)) throw error;
                  } finally {
                    embeddedDepth--;
                  }
                }
              }
              break;
            }
            case "Binary":
              visitExpr(e.left, currentEnv);
              visitExpr(e.right, currentEnv);
              break;
            case "Range":
              visitExpr(e.from, currentEnv);
              visitExpr(e.to, currentEnv);
              break;
            case "Not":
              visitExpr(e.value, currentEnv);
              break;
          }
        };

        const childMust = new Set<string>();
        const childMay = new Set<string>();

        const walkNodes = (
          nodes: readonly Node[],
          currentEnv: Binding.Flow<ProjectSlot>,
        ): Effect.Effect<void, LoadError | ParseError, TemplateLoader> =>
          Effect.gen(function* () {
            for (const n of nodes) {
              switch (n._tag) {
                case "Text":
                  break;
                case "Output":
                  visitExpr(n.expression, currentEnv);
                  break;
                case "Counter": {
                  if (readCollector) readCollector.add(n.name);
                  for (const resolved of resolve(n.name, n.nameSpan, true)) {
                    externalPaths.add(resolved);
                  }
                  if (!currentEnv.values.has(n.name)) {
                    currentEnv.values.set(n.name, { external: false, origins: [] });
                  }
                  break;
                }
                case "Cycle":
                  if (n.group) visitExpr(n.group, currentEnv);
                  for (const val of n.values) visitExpr(val, currentEnv);
                  break;
                case "Assign":
                  visitExpr(n.expression, currentEnv);
                  currentEnv.values.set(n.name, {
                    external: false,
                    origins: exprOrigins(n.expression, currentEnv, resolve),
                  });
                  break;
                case "Capture":
                  yield* walkNodes(n.body, currentEnv);
                  currentEnv.values.set(n.name, { external: false, origins: [] });
                  break;
                case "If": {
                  const branchEnvs: Binding.Flow<ProjectSlot>[] = [];
                  for (const b of n.branches) {
                    visitExpr(b.condition, currentEnv);
                    const next = Binding.fork(currentEnv);
                    yield* walkNodes(b.body, next);
                    branchEnvs.push(next);
                  }
                  const otherwise = Binding.fork(currentEnv);
                  yield* walkNodes(n.otherwise, otherwise);
                  Binding.join(currentEnv, [...branchEnvs, otherwise], mergeSlots);
                  break;
                }
                case "Case": {
                  visitExpr(n.expression, currentEnv);
                  const branchEnvs: Binding.Flow<ProjectSlot>[] = [];
                  for (const b of n.branches) {
                    for (const e of b.values) visitExpr(e, currentEnv);
                    const next = Binding.fork(currentEnv);
                    yield* walkNodes(b.body, next);
                    branchEnvs.push(next);
                  }
                  const otherwise = Binding.fork(currentEnv);
                  yield* walkNodes(n.otherwise, otherwise);
                  Binding.join(currentEnv, [...branchEnvs, otherwise], mergeSlots);
                  break;
                }
                case "For":
                case "TableRow": {
                  visitExpr(n.collection, currentEnv);
                  if (n.limit) visitExpr(n.limit, currentEnv);
                  if (n.offset) visitExpr(n.offset, currentEnv);
                  if (n._tag === "TableRow" && n.cols) visitExpr(n.cols, currentEnv);
                  const next = Binding.fork(currentEnv);
                  next.locals.set(n.name, {
                    external: false,
                    origins: exprOrigins(n.collection, currentEnv, resolve).map((p) => `${p}[*]`),
                  });
                  next.locals.set(n._tag === "TableRow" ? "tablerowloop" : "forloop", {
                    external: false,
                    origins: [],
                  });
                  yield* walkNodes(n.body, next);
                  const otherwise = Binding.fork(currentEnv);
                  if (n._tag === "For") yield* walkNodes(n.otherwise, otherwise);
                  Binding.join(currentEnv, [next, otherwise], mergeSlots);
                  break;
                }
                case "Block": {
                  const next = Binding.fork(currentEnv);
                  next.locals.set("block", { external: false, origins: [] });
                  yield* walkNodes(n.body, next);
                  break;
                }
                case "Layout": {
                  if (n.template) visitExpr(n.template, currentEnv);
                  for (const value of Object.values(n.args)) visitExpr(value, currentEnv);
                  const overriddenBlocks = collectBlocks(n.body);
                  yield* walkNodes(n.body, currentEnv);
                  if (!n.template) break;
                  const target = staticTemplateName(n.template, doc);
                  if (target === undefined) {
                    edges.push({
                      from: doc.source.id,
                      to: undefined,
                      specifier: undefined,
                      mode: "layout",
                      span: n.span,
                      resolved: false,
                      cyclic: false,
                      blocks: overriddenBlocks,
                    });
                    reasons.add(`Dynamic layout dependency in ${doc.source.id}`);
                    break;
                  }
                  if (
                    ancestors.length >= (options.maxDepth ?? 32) ||
                    ++visited > (options.maxDocuments ?? 128)
                  ) {
                    reasons.add("Project traversal limit exceeded");
                    break;
                  }
                  const source = yield* loader.load(target, doc.source.id, "layout");
                  recordDep(target, doc.source.id, "layout", source.id, sourceRevision(source));
                  if (ancestors.includes(source.id)) {
                    edges.push({
                      from: doc.source.id,
                      to: source.id,
                      specifier: target,
                      mode: "layout",
                      span: n.span,
                      resolved: true,
                      cyclic: true,
                      blocks: overriddenBlocks,
                    });
                    reasons.add(`Cyclic dependency: ${source.id}`);
                    break;
                  }
                  edges.push({
                    from: doc.source.id,
                    to: source.id,
                    specifier: target,
                    mode: "layout",
                    span: n.span,
                    resolved: true,
                    cyclic: false,
                    blocks: overriddenBlocks,
                  });
                  const layoutDoc = yield* parseChild(source, docParseOptions(doc));
                  const layoutAnalysis = yield* analyze(layoutDoc, registry);
                  const layoutEnv = Binding.fork(currentEnv);
                  for (const [argName, argExpr] of Object.entries(n.args)) {
                    layoutEnv.locals.set(argName, {
                      external: false,
                      origins: exprOrigins(argExpr, currentEnv, resolve),
                    });
                  }
                  yield* visit(
                    layoutDoc,
                    layoutAnalysis,
                    layoutEnv,
                    [...ancestors, source.id],
                    resolve,
                  );
                  break;
                }
                case "Partial": {
                  visitExpr(n.template, currentEnv);
                  for (const e of Object.values(n.args)) visitExpr(e, currentEnv);
                  if (n.with) visitExpr(n.with.value, currentEnv);
                  if (n.for) visitExpr(n.for.value, currentEnv);
                  const target = staticTemplateName(n.template, doc);
                  const args: Record<string, Expression> = Object.assign(
                    Object.create(null),
                    n.args,
                  );
                  if (n.with && (n.with.alias ?? target) !== undefined) {
                    args[n.with.alias ?? target!] = n.with.value;
                  }
                  const iteration = n.for
                    ? { name: n.for.alias ?? "undefined", collection: n.for.value }
                    : undefined;
                  if (iteration) args[iteration.name] = iteration.collection;

                  if (target === undefined) {
                    edges.push({
                      from: doc.source.id,
                      to: undefined,
                      specifier: undefined,
                      mode: n.mode,
                      span: n.span,
                      resolved: false,
                      cyclic: false,
                    });
                    reasons.add(`Dynamic dependency in ${doc.source.id}`);
                    if (n.mode === "include") {
                      for (const [name, slot] of currentEnv.values) {
                        currentEnv.values.set(name, { ...slot, external: true, origins: [] });
                      }
                    }
                    break;
                  }
                  if (
                    ancestors.length >= (options.maxDepth ?? 32) ||
                    ++visited > (options.maxDocuments ?? 128)
                  ) {
                    reasons.add("Project traversal limit exceeded");
                    break;
                  }
                  const source = yield* loader.load(target, doc.source.id, n.mode);
                  recordDep(target, doc.source.id, n.mode, source.id, sourceRevision(source));

                  const buildRenderResolve =
                    (): Resolver =>
                    (p, at, emit = true) => {
                      const root = /^[^.[]+/.exec(p)?.[0] ?? p;
                      const suffix = p.slice(root.length);
                      if (iteration && root === "forloop") return [];
                      const argument = Object.getOwnPropertyDescriptor(args, root)?.value as
                        | Expression
                        | undefined;
                      if (argument) {
                        const origins = exprOrigins(argument, currentEnv, resolve);
                        return origins.map(
                          (origin) => origin + (iteration?.name === root ? "[*]" : "") + suffix,
                        );
                      }
                      if (options.globals?.includes(root)) return [p];
                      if (emit) {
                        addDiagnostic({
                          code: "MissingPartialArgument",
                          severity: "error",
                          message: `'${root}' is not supplied to ${source.id}`,
                          span: n.span,
                          related: [
                            {
                              message: `Unbound parameter '${root}' read in ${source.id}`,
                              span: at,
                            },
                          ],
                        });
                      }
                      return [];
                    };

                  if (ancestors.includes(source.id)) {
                    edges.push({
                      from: doc.source.id,
                      to: source.id,
                      specifier: target,
                      mode: n.mode,
                      span: n.span,
                      resolved: true,
                      cyclic: true,
                    });
                    reasons.add(`Cyclic dependency: ${source.id}`);
                    // Bounded cyclic summary: map already-known external paths of the cycle target through this call's arguments.
                    const existingAnalysis = analyzedById.get(source.id);
                    if (existingAnalysis && n.mode === "render") {
                      const cyclicResolve = buildRenderResolve();
                      for (const extPath of existingAnalysis.externalPaths) {
                        for (const mapped of cyclicResolve(extPath, n.span, false)) {
                          externalPaths.add(mapped);
                        }
                      }
                    }
                    break;
                  }

                  edges.push({
                    from: doc.source.id,
                    to: source.id,
                    specifier: target,
                    mode: n.mode,
                    span: n.span,
                    resolved: true,
                    cyclic: false,
                  });

                  const child = yield* parseChild(source, docParseOptions(doc));
                  const childAnalysis = yield* analyze(child, registry);

                  if (n.mode === "render") {
                    yield* visit(
                      child,
                      childAnalysis,
                      Binding.make(),
                      [...ancestors, source.id],
                      buildRenderResolve(),
                    );
                  } else {
                    // Shared include flow summary: share caller's variable scope and propagate assignments back.
                    const includeEnv = Binding.fork(currentEnv);
                    for (const [argName, argExpr] of Object.entries(args)) {
                      includeEnv.locals.set(argName, {
                        external: false,
                        origins: exprOrigins(argExpr, currentEnv, resolve),
                      });
                    }
                    const includeReads = new Set<string>();
                    const includeEffects = yield* visit(
                      child,
                      childAnalysis,
                      includeEnv,
                      [...ancestors, source.id],
                      resolve,
                      includeReads,
                    );
                    for (const [name, slot] of includeEnv.values) {
                      currentEnv.values.set(name, slot);
                    }
                    for (const name of includeEffects.must) childMust.add(name);
                    for (const name of includeEffects.may) childMay.add(name);
                    includeSummaries.push({
                      id: source.id,
                      reads: [...includeReads],
                      mustAssign: [...includeEffects.must],
                      mayAssign: [...includeEffects.may],
                    });
                  }
                  break;
                }
                case "Break":
                case "Continue":
                  return;
              }
            }
          });

        const localEffects = summarizeAssignments(doc.body);
        yield* walkNodes(doc.body, env);
        for (const name of localEffects.must) childMust.add(name);
        for (const name of localEffects.may) childMay.add(name);
        return { must: childMust, may: childMay };
      });

    yield* visit(document, entry, Binding.make(), [document.source.id], (p) => [p]);

    const result: ProjectAnalysis = {
      entry,
      documents,
      edges,
      includeSummaries,
      externalPaths: [...externalPaths],
      diagnostics,
      coverage: reasons.size ? ("partial" as const) : ("complete" as const),
      coverageReasons: [...reasons],
    };

    if (options.cache && summaryKey) {
      options.cache.setSummary(
        summaryKey,
        result,
        document.source.id,
        sourceRevision(document.source),
        dependencyRevisions,
      );
    }

    return result;
  }).pipe(Effect.withSpan("liquid.analyzeProject"));

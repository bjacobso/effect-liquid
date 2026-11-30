import { Effect } from "effect";
import type { Document, Expression, Node } from "./Ast.js";
import { registry as builtins } from "./Builtins.js";
import { type CheckOptions, check } from "./Check.js";
import type { BuiltinFilterError, Diagnostic, LoadError, ParseError } from "./Diagnostic.js";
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
import * as T from "./Type.js";

export interface ProjectCheckOptions extends CheckOptions {
  readonly contracts?: Readonly<Record<string, T.Type>>;
  readonly globals?: Readonly<Record<string, T.Type>>;
  readonly maxDocuments?: number;
  readonly maxDepth?: number;
  readonly cache?: TemplateCache;
}

export interface ProjectCheckResult {
  readonly passed: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly coverage: "complete" | "partial";
  readonly coverageReasons: readonly string[];
}

const LOCAL_ONLY_REASONS = new Set([
  "Partial contract has not been checked",
  "Layout contract has not been checked",
  "Block inheritance requires project checking",
]);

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

const mergeRecordType = (base: T.Type, extra: Readonly<Record<string, T.Type>>): T.Type => {
  const entries = Object.entries(extra);
  if (entries.length === 0) return base;
  if (base._tag === "Record") {
    const fields: Record<string, T.Type> = Object.assign(Object.create(null), base.fields);
    for (const [k, v] of entries) fields[k] = v;
    return T.record(fields, base.index);
  }
  return T.record(extra);
};

const mergeAssignedIntoContext = (base: T.Type, assigned: ReadonlyMap<string, T.Type>): T.Type => {
  if (assigned.size === 0) return base;
  const fields: Record<string, T.Type> =
    base._tag === "Record" ? Object.assign(Object.create(null), base.fields) : Object.create(null);
  for (const [name, assignedType] of assigned) {
    const members = T.members(assignedType);
    const isConditional = members.some((m) => m._tag === "Missing");
    if (!isConditional) {
      fields[name] = assignedType;
    } else {
      const existing = Object.getOwnPropertyDescriptor(fields, name)?.value as T.Type | undefined;
      const definedParts = members.filter((m) => m._tag !== "Missing");
      fields[name] = existing
        ? T.union(...definedParts, existing)
        : T.union(...definedParts, T.missing);
    }
  }
  return base._tag === "Record" ? T.record(fields, base.index) : T.record(fields);
};

const joinAssignedMaps = (maps: readonly ReadonlyMap<string, T.Type>[]): Map<string, T.Type> => {
  const names = new Set<string>();
  for (const m of maps) for (const k of m.keys()) names.add(k);
  const out = new Map<string, T.Type>();
  for (const name of names) {
    const types = maps.map((m) => m.get(name) ?? T.missing);
    out.set(name, T.union(...types));
  }
  return out;
};

const applyAssignedMap = (
  target: Map<string, T.Type>,
  delta: ReadonlyMap<string, T.Type>,
): void => {
  for (const [name, type] of delta) {
    const members = T.members(type);
    const isConditional = members.some((m) => m._tag === "Missing");
    if (!isConditional) {
      target.set(name, type);
    } else {
      const existing = target.get(name);
      const definedParts = members.filter((m) => m._tag !== "Missing");
      target.set(
        name,
        existing ? T.union(...definedParts, existing) : T.union(...definedParts, T.missing),
      );
    }
  }
};

const collectAssignedFromSegment = (
  nodes: readonly Node[],
  expressionTypes: Readonly<Record<string, T.Type>>,
): Map<string, T.Type> => {
  const walk = (list: readonly Node[], env: Map<string, T.Type>): void => {
    for (const node of list) {
      switch (node._tag) {
        case "Assign": {
          const type =
            expressionTypes[`${node.expression.span.start}:${node.expression.span.end}`] ??
            T.unknown;
          env.set(node.name, type);
          break;
        }
        case "Capture":
          walk(node.body, env);
          env.set(node.name, T.string);
          break;
        case "Counter":
          if (!env.has(node.name)) env.set(node.name, T.number);
          break;
        case "If":
        case "Case": {
          const branches = [
            ...node.branches.map((b) => {
              const next = new Map(env);
              walk(b.body, next);
              return next;
            }),
            (() => {
              const otherwise = new Map(env);
              walk(node.otherwise, otherwise);
              return otherwise;
            })(),
          ];
          const joined = joinAssignedMaps(branches);
          env.clear();
          for (const [k, v] of joined) env.set(k, v);
          break;
        }
        case "For": {
          const bodyEnv = new Map(env);
          walk(node.body, bodyEnv);
          const elseEnv = new Map(env);
          walk(node.otherwise, elseEnv);
          const joined = joinAssignedMaps([bodyEnv, elseEnv]);
          env.clear();
          for (const [k, v] of joined) env.set(k, v);
          break;
        }
        case "TableRow": {
          const bodyEnv = new Map(env);
          walk(node.body, bodyEnv);
          const joined = joinAssignedMaps([bodyEnv, new Map(env)]);
          env.clear();
          for (const [k, v] of joined) env.set(k, v);
          break;
        }
        case "Block":
        case "Layout":
          walk(node.body, env);
          break;
      }
    }
  };
  const result = new Map<string, T.Type>();
  walk(nodes, result);
  return result;
};

const containsProjectNodes = (nodes: readonly Node[]): boolean =>
  nodes.some((n) => {
    if (n._tag === "Partial" || n._tag === "Layout") return true;
    switch (n._tag) {
      case "Capture":
      case "Block":
      case "TableRow":
        return containsProjectNodes(n.body);
      case "If":
      case "Case":
        return (
          n.branches.some((b) => containsProjectNodes(b.body)) || containsProjectNodes(n.otherwise)
        );
      case "For":
        return containsProjectNodes(n.body) || containsProjectNodes(n.otherwise);
      default:
        return false;
    }
  });

const iterationItemType = (type: T.Type): T.Type =>
  T.union(
    ...T.members(type).map((member) =>
      member._tag === "Array"
        ? member.item
        : member._tag === "Tuple"
          ? T.union(...member.items)
          : member._tag === "String"
            ? T.string
            : T.unknown,
    ),
  );

const forloopType = T.record({
  index: T.number,
  index0: T.number,
  rindex: T.number,
  rindex0: T.number,
  first: T.boolean,
  last: T.boolean,
  length: T.number,
});

export const checkProject = <E = never, R = never>(
  document: Document,
  contract: T.Type,
  options: ProjectCheckOptions = {},
  registry: Registry<E | BuiltinFilterError, R> = builtins,
): Effect.Effect<ProjectCheckResult, LoadError | ParseError, TemplateLoader> =>
  Effect.gen(function* () {
    const loader = yield* TemplateLoader;
    const entryOptions = docParseOptions(document);
    const summaryKey = options.cache
      ? JSON.stringify([
          "checkProject",
          document.source.id,
          sourceRevision(document.source),
          parseOptionsKey(entryOptions),
          registryRevision(registry),
          contract,
          options.mode ?? "strict",
          options.contracts ?? null,
          options.globals ?? null,
          options.maxDepth ?? 32,
          options.maxDocuments ?? 128,
        ])
      : undefined;

    if (options.cache && summaryKey) {
      const cached = yield* options.cache.getSummary<ProjectCheckResult>(summaryKey, loader);
      if (cached) return cached;
    }

    const diagnostics: Diagnostic[] = [];
    const reasons = new Set<string>();
    const dependencyRevisions: DependencyRevision[] = [];
    const seenDeps = new Set<string>();
    let count = 0;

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
      source: { readonly id: string; readonly text: string; readonly revision?: string },
      opts: ParseOptions,
    ) => (options.cache ? options.cache.getOrParse(source, opts, registry) : parse(source, opts));

    const incomplete = (message: string, span: Span) => {
      reasons.add(message);
      diagnostics.push({
        code: "UnknownCoverage",
        severity: options.mode === "compatibility" ? "warning" : "error",
        message,
        span,
      });
    };

    const runLocalCheck = (
      doc: Document,
      nodes: readonly Node[],
      context: T.Type,
      filterLocalPartialReasons: boolean,
    ) =>
      Effect.map(check({ ...doc, body: nodes }, context, options, registry), (res) => {
        for (const d of res.diagnostics) {
          if (filterLocalPartialReasons && LOCAL_ONLY_REASONS.has(d.message)) continue;
          diagnostics.push(d);
        }
        for (const reason of res.coverageReasons) {
          if (filterLocalPartialReasons && LOCAL_ONLY_REASONS.has(reason)) continue;
          reasons.add(reason);
        }
        return res;
      });

    const visit = (
      doc: Document,
      context: T.Type,
      ancestors: readonly string[],
    ): Effect.Effect<Map<string, T.Type>, LoadError | ParseError, TemplateLoader> =>
      Effect.gen(function* () {
        yield* Effect.yieldNow();

        const processNodes = (
          nodes: readonly Node[],
          initialContext: T.Type,
        ): Effect.Effect<Map<string, T.Type>, LoadError | ParseError, TemplateLoader> =>
          Effect.gen(function* () {
            const assigned = new Map<string, T.Type>();
            let currentContext = initialContext;
            let segment: Node[] = [];

            const flushSegment = (): Effect.Effect<void, LoadError | ParseError, TemplateLoader> =>
              Effect.gen(function* () {
                if (segment.length === 0) return;
                const batch = segment;
                segment = [];
                const res = yield* runLocalCheck(doc, batch, currentContext, true);
                const segAssigned = collectAssignedFromSegment(batch, res.expressionTypes);
                applyAssignedMap(assigned, segAssigned);
                currentContext = mergeAssignedIntoContext(currentContext, segAssigned);
              });

            for (const node of nodes) {
              if (node._tag === "Partial") {
                yield* flushSegment();
                const res = yield* runLocalCheck(doc, [node], currentContext, true);
                const target = staticTemplateName(node.template, doc);
                if (!target) {
                  incomplete("Dynamic partial contract cannot be resolved", node.span);
                  continue;
                }
                if (
                  ++count > (options.maxDocuments ?? 128) ||
                  ancestors.length >= (options.maxDepth ?? 32)
                ) {
                  incomplete("Project check limit exceeded", node.span);
                  continue;
                }
                const source = yield* loader.load(target, doc.source.id, node.mode);
                recordDep(target, doc.source.id, node.mode, source.id, sourceRevision(source));

                const args: Record<string, Expression> = Object.assign(
                  Object.create(null),
                  node.args,
                );
                if (node.with) args[node.with.alias ?? target] = node.with.value;
                const iteration = node.for
                  ? { name: node.for.alias ?? "undefined", collection: node.for.value }
                  : undefined;
                if (iteration) args[iteration.name] = iteration.collection;

                const argFields: Record<string, T.Type> = Object.create(null);
                for (const [name, arg] of Object.entries(args)) {
                  const type =
                    res.expressionTypes[`${arg.span.start}:${arg.span.end}`] ?? T.unknown;
                  argFields[name] = iteration?.name === name ? iterationItemType(type) : type;
                }
                if (iteration) argFields.forloop = forloopType;

                const explicitContract =
                  options.contracts?.[source.id] ?? options.contracts?.[target];

                if (node.mode === "render") {
                  const fields: Record<string, T.Type> = Object.assign(
                    Object.create(null),
                    options.globals,
                    argFields,
                  );
                  const actual = T.record(fields);
                  const expected = explicitContract ?? actual;
                  if (!T.assignable(actual, expected)) {
                    diagnostics.push({
                      code: "PartialArgument",
                      severity: "error",
                      message: `Arguments do not satisfy the contract for ${source.id}`,
                      related: [
                        {
                          message: "Callee contract",
                          span: { sourceId: source.id, start: 0, end: 0 },
                        },
                      ],
                      span: node.span,
                    });
                  }
                  if (ancestors.includes(source.id)) {
                    incomplete(`Cyclic partial contract: ${source.id}`, node.span);
                    continue;
                  }
                  const child = yield* parseChild(source, docParseOptions(doc));
                  yield* visit(child, expected, [...ancestors, source.id]);
                } else {
                  // Shared include flow checking: merge caller context, globals, and include args.
                  const includeContext = mergeRecordType(currentContext, {
                    ...options.globals,
                    ...argFields,
                  });
                  const expected = explicitContract ?? includeContext;
                  if (explicitContract && !T.assignable(includeContext, explicitContract)) {
                    diagnostics.push({
                      code: "PartialArgument",
                      severity: "error",
                      message: `Arguments do not satisfy the contract for ${source.id}`,
                      related: [
                        {
                          message: "Callee contract",
                          span: { sourceId: source.id, start: 0, end: 0 },
                        },
                      ],
                      span: node.span,
                    });
                  }
                  if (ancestors.includes(source.id)) {
                    incomplete(`Cyclic partial contract: ${source.id}`, node.span);
                    continue;
                  }
                  const child = yield* parseChild(source, docParseOptions(doc));
                  const childAssigned = yield* visit(child, expected, [...ancestors, source.id]);
                  applyAssignedMap(assigned, childAssigned);
                  currentContext = mergeAssignedIntoContext(currentContext, childAssigned);
                }
                continue;
              }

              if (node._tag === "Layout") {
                yield* flushSegment();
                const headerCheck = yield* runLocalCheck(
                  doc,
                  [{ ...node, body: [] }],
                  currentContext,
                  true,
                );
                const bodyAssigned = yield* processNodes(node.body, currentContext);
                applyAssignedMap(assigned, bodyAssigned);
                currentContext = mergeAssignedIntoContext(currentContext, bodyAssigned);
                if (!node.template) continue;
                const target = staticTemplateName(node.template, doc);
                if (!target) {
                  incomplete("Dynamic layout contract cannot be resolved", node.span);
                  continue;
                }
                if (
                  ++count > (options.maxDocuments ?? 128) ||
                  ancestors.length >= (options.maxDepth ?? 32)
                ) {
                  incomplete("Project check limit exceeded", node.span);
                  continue;
                }
                const source = yield* loader.load(target, doc.source.id, "layout");
                recordDep(target, doc.source.id, "layout", source.id, sourceRevision(source));
                const layoutArgs: Record<string, T.Type> = Object.create(null);
                for (const [name, expr] of Object.entries(node.args)) {
                  layoutArgs[name] =
                    headerCheck.expressionTypes[`${expr.span.start}:${expr.span.end}`] ?? T.unknown;
                }
                const layoutContext = mergeRecordType(currentContext, {
                  ...options.globals,
                  ...layoutArgs,
                });
                const explicitContract =
                  options.contracts?.[source.id] ?? options.contracts?.[target];
                const expected = explicitContract ?? layoutContext;
                if (explicitContract && !T.assignable(layoutContext, explicitContract)) {
                  diagnostics.push({
                    code: "PartialArgument",
                    severity: "error",
                    message: `Arguments do not satisfy the contract for ${source.id}`,
                    related: [
                      {
                        message: "Layout contract",
                        span: { sourceId: source.id, start: 0, end: 0 },
                      },
                    ],
                    span: node.span,
                  });
                }
                if (ancestors.includes(source.id)) {
                  incomplete(`Cyclic layout contract: ${source.id}`, node.span);
                  continue;
                }
                const layoutDoc = yield* parseChild(source, docParseOptions(doc));
                yield* visit(layoutDoc, expected, [...ancestors, source.id]);
                continue;
              }

              if (node._tag === "If" && containsProjectNodes([node])) {
                yield* flushSegment();
                const branchMaps: Map<string, T.Type>[] = [];
                for (const branch of node.branches) {
                  yield* runLocalCheck(
                    doc,
                    [
                      {
                        _tag: "If",
                        branches: [{ condition: branch.condition, body: [] }],
                        otherwise: [],
                        span: node.span,
                      },
                    ],
                    currentContext,
                    true,
                  );
                  const branchAssigned = yield* processNodes(branch.body, currentContext);
                  branchMaps.push(branchAssigned);
                }
                const elseAssigned = yield* processNodes(node.otherwise, currentContext);
                branchMaps.push(elseAssigned);
                const joined = joinAssignedMaps(branchMaps);
                applyAssignedMap(assigned, joined);
                currentContext = mergeAssignedIntoContext(currentContext, joined);
                continue;
              }

              if (node._tag === "Case" && containsProjectNodes([node])) {
                yield* flushSegment();
                const branchMaps: Map<string, T.Type>[] = [];
                yield* runLocalCheck(
                  doc,
                  [
                    {
                      _tag: "Case",
                      expression: node.expression,
                      branches: node.branches.map((b) => ({ values: b.values, body: [] })),
                      otherwise: [],
                      span: node.span,
                    },
                  ],
                  currentContext,
                  true,
                );
                for (const branch of node.branches) {
                  branchMaps.push(yield* processNodes(branch.body, currentContext));
                }
                branchMaps.push(yield* processNodes(node.otherwise, currentContext));
                const joined = joinAssignedMaps(branchMaps);
                applyAssignedMap(assigned, joined);
                currentContext = mergeAssignedIntoContext(currentContext, joined);
                continue;
              }

              if (
                (node._tag === "For" || node._tag === "TableRow") &&
                containsProjectNodes([node])
              ) {
                yield* flushSegment();
                const headerRes = yield* runLocalCheck(
                  doc,
                  [{ ...node, body: [], ...(node._tag === "For" ? { otherwise: [] } : {}) }],
                  currentContext,
                  true,
                );
                const colType =
                  headerRes.expressionTypes[
                    `${node.collection.span.start}:${node.collection.span.end}`
                  ] ?? T.unknown;
                const loopContext = mergeRecordType(currentContext, {
                  [node.name]: iterationItemType(colType),
                  [node._tag === "TableRow" ? "tablerowloop" : "forloop"]: forloopType,
                });
                const bodyAssigned = yield* processNodes(node.body, loopContext);
                const elseAssigned =
                  node._tag === "For"
                    ? yield* processNodes(node.otherwise, currentContext)
                    : new Map<string, T.Type>();
                const joined = joinAssignedMaps([bodyAssigned, elseAssigned]);
                applyAssignedMap(assigned, joined);
                currentContext = mergeAssignedIntoContext(currentContext, joined);
                continue;
              }

              if (node._tag === "Block" && containsProjectNodes(node.body)) {
                yield* flushSegment();
                const blockContext = mergeRecordType(currentContext, {
                  block: T.record({ super: T.string }),
                });
                const blockAssigned = yield* processNodes(node.body, blockContext);
                applyAssignedMap(assigned, blockAssigned);
                currentContext = mergeAssignedIntoContext(currentContext, blockAssigned);
                continue;
              }

              if (node._tag === "Capture" && containsProjectNodes(node.body)) {
                yield* flushSegment();
                const capAssigned = yield* processNodes(node.body, currentContext);
                capAssigned.set(node.name, T.string);
                applyAssignedMap(assigned, capAssigned);
                currentContext = mergeAssignedIntoContext(currentContext, capAssigned);
                continue;
              }

              segment.push(node);
            }

            yield* flushSegment();
            return assigned;
          });

        return yield* processNodes(doc.body, context);
      });

    yield* visit(document, contract, [document.source.id]);

    const deduped = [
      ...new Map(
        diagnostics.map((d) => [`${d.code}:${d.span.sourceId}:${d.span.start}:${d.message}`, d]),
      ).values(),
    ];

    const result: ProjectCheckResult = {
      passed: !deduped.some((d) => d.severity === "error"),
      diagnostics: deduped,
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
  }).pipe(Effect.withSpan("liquid.checkProject"));

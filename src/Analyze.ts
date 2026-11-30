import { Effect } from "effect";
import type { Document, Expression, Node } from "./Ast.js";
import * as Binding from "./Binding.js";
import { registry as builtins } from "./Builtins.js";
import type { Diagnostic } from "./Diagnostic.js";
import { type BuiltinFilterError, ParseError } from "./Diagnostic.js";
import { embeddedExpression } from "./EmbeddedExpression.js";
import type { Registry } from "./Filter.js";
import { assemblePartialArgs, staticTemplateName } from "./ProjectCommon.js";
import type { Span } from "./Source.js";
import { type AnyTagRegistry, parseTagArgs } from "./Tag.js";
export interface Declaration {
  readonly id: string;
  readonly name: string;
  readonly kind: "assign" | "capture" | "loop" | "builtin" | "counter" | "filter";
  readonly span: Span;
}
export interface Occurrence {
  readonly id: string;
  readonly path: string;
  readonly expression: Extract<Expression, { _tag: "Lookup" }>;
  readonly span: Span;
  readonly bindings: readonly string[];
  readonly external: boolean;
  readonly derivedPaths: readonly string[];
  readonly control: readonly string[];
}
export interface Dependency {
  readonly mode: "render" | "include";
  readonly target: string | undefined;
  readonly span: Span;
  readonly args: Readonly<Record<string, Expression>>;
  readonly iteration?: { readonly name: string; readonly collection: Expression };
}
export interface Analysis {
  readonly occurrences: readonly Occurrence[];
  readonly bindings: readonly Declaration[];
  readonly externalRoots: readonly string[];
  readonly externalPaths: readonly string[];
  readonly derivedInputPaths: readonly string[];
  readonly dependencies: readonly Dependency[];
  readonly diagnostics: readonly Diagnostic[];
  readonly coverage: "complete" | "partial";
  readonly coverageReasons: readonly string[];
}
interface Slot {
  ids: string[];
  external: boolean;
  origins: string[];
}
interface FlowResult {
  readonly normal: Binding.Flow<Slot> | undefined;
  readonly breaks: readonly Binding.Flow<Slot>[];
  readonly continues: readonly Binding.Flow<Slot>[];
}
const MAX_LOOP_ITERATIONS = 32;
const WIDEN_ORIGINS_AFTER = 8;
const MAX_ORIGIN_COUNT = 32;
const MAX_ORIGIN_DEPTH = 16;
const MAX_FIXED_POINT_STEPS = 50_000;
const sameStrings = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const slotEquals = (a: Slot | undefined, b: Slot | undefined): boolean =>
  a === b ||
  (a !== undefined &&
    b !== undefined &&
    a.external === b.external &&
    sameStrings(a.ids, b.ids) &&
    sameStrings(a.origins, b.origins));
const originDepth = (p: string): number => (p.match(/[.[]/g)?.length ?? 0) + 1;
export function path(e: Expression): string {
  switch (e._tag) {
    case "Access":
      return (
        path(e.receiver) +
        e.segments
          .map((s) =>
            s._tag === "Literal" && typeof s.value === "string" && /^[\w-]+$/.test(s.value)
              ? `.${s.value}`
              : `[${path(s)}]`,
          )
          .join("")
      );
    case "SelfLookup":
      return e.segments.map((segment) => `[${path(segment)}]`).join("");
    case "Lookup":
      return (
        e.root +
        e.segments
          .map((s) =>
            s._tag === "Literal"
              ? typeof s.value === "string" && /^[\w-]+$/.test(s.value)
                ? `.${s.value}`
                : `[${JSON.stringify(s.value)}]`
              : `[${path(s)}]`,
          )
          .join("")
      );
    case "Literal":
      return JSON.stringify(e.value);
    case "Special":
      return e.value;
    case "Range":
      return `(${path(e.from)}..${path(e.to)})`;
    case "Not":
      return `not ${path(e.value)}`;
    case "Binary":
      return `${path(e.left)} ${e.operator} ${path(e.right)}`;
    case "Filter":
      return `${path(e.input)} | ${e.name}`;
  }
}
const unique = <T>(values: readonly T[]) => [...new Set(values)];
export const analyze = <E = never, R = never>(
  document: Document,
  registry: Registry<E | BuiltinFilterError, R> = builtins,
  tags?: AnyTagRegistry,
): Effect.Effect<Analysis> =>
  Effect.sync((): Analysis => {
    const occurrences: Occurrence[] = [];
    const bindings: Declaration[] = [];
    const dependencies: Dependency[] = [];
    const diagnostics: Diagnostic[] = [];
    const reasons: string[] = [];
    const declIds = new Map<object, Map<string, string>>();
    const recordedDecls = new Set<string>();
    let nextBindingId = 0;
    let embeddedDepth = 0;
    let dryRunSteps = 0;
    let budgetExceeded = false;
    const reads = new Map<string, number>();
    const boundOrigins = (origins: readonly string[]): string[] => {
      const deduped = unique(origins);
      if (deduped.length > MAX_ORIGIN_COUNT) return [];
      if (deduped.some((p) => originDepth(p) > MAX_ORIGIN_DEPTH)) return [];
      return deduped;
    };
    const merge = (slots: readonly (Slot | undefined)[]): Slot => ({
      ids: unique(slots.flatMap((s) => s?.ids ?? [])),
      external: slots.some((s) => !s || s.external),
      origins: boundOrigins(slots.flatMap((s) => s?.origins ?? [])),
    });
    const declare = (
      owner: object,
      name: string,
      kind: Declaration["kind"],
      span: Span,
      origins: string[] = [],
      recording = true,
    ): Slot => {
      let byKind = declIds.get(owner);
      if (!byKind) {
        byKind = new Map();
        declIds.set(owner, byKind);
      }
      const declKey = `${kind}:${name}`;
      let id = byKind.get(declKey);
      if (!id) {
        id = `${document.source.id}:binding:${nextBindingId++}`;
        byKind.set(declKey, id);
      }
      if (recording && !recordedDecls.has(id)) {
        recordedDecls.add(id);
        bindings.push({ id, name, kind, span });
      }
      return { ids: [id], external: false, origins: boundOrigins(origins) };
    };
    const provenance = (e: Expression, env: Binding.Flow<Slot>, recording = true): string[] => {
      if (e._tag === "Filter") {
        const metadata = registry.filters.get(e.name)?.analysis;
        if (metadata?.provenance === "input") return provenance(e.input, env, recording);
        if (recording && (!metadata || metadata.provenance === "unknown")) {
          const message = `Unknown transformation provenance: ${e.name} at ${e.span.start}`;
          reasons.push(message);
          diagnostics.push({
            code: "UnknownTransformation",
            severity: "warning",
            message,
            span: e.span,
          });
        }
        return [];
      }
      if (e._tag === "Access") {
        const base = provenance(e.receiver, env, recording);
        if (!base.length) return [];
        const suffix = path(e).slice(path(e.receiver).length);
        return boundOrigins(base.map((p) => p + suffix));
      }
      if (e._tag !== "Lookup") return [];
      const slot = Binding.read(env, e.root);
      const suffix = path(e).slice(e.root.length);
      return boundOrigins([
        ...(slot?.origins ?? []).map((p) => p + suffix),
        ...(!slot || slot.external ? [path(e)] : []),
      ]);
    };
    const expression = (
      e: Expression,
      env: Binding.Flow<Slot>,
      control: readonly string[],
      recording: boolean,
    ): void => {
      if (!recording) return;
      switch (e._tag) {
        case "Access":
          expression(e.receiver, env, control, recording);
          for (const segment of e.segments) expression(segment, env, control, recording);
          break;
        case "SelfLookup": {
          const [first, ...rest] = e.segments;
          if (first?._tag === "Literal" && typeof first.value === "string") {
            expression(
              { _tag: "Lookup", root: first.value, segments: rest, span: e.span },
              env,
              control,
              recording,
            );
          } else {
            for (const segment of e.segments) expression(segment, env, control, recording);
            reasons.push(`Dynamic context-root lookup at ${e.span.start}`);
          }
          break;
        }
        case "Lookup": {
          const slot = Binding.read(env, e.root);
          const key = `${e.span.start}:${e.span.end}:${path(e)}:${control.join("/")}`;
          const previousIndex = reads.get(key);
          const previous = previousIndex === undefined ? undefined : occurrences[previousIndex];
          const occurrence: Occurrence = {
            id: previous?.id ?? `${document.source.id}:read:${occurrences.length}`,
            path: path(e),
            expression: e,
            span: e.span,
            bindings: unique([...(previous?.bindings ?? []), ...(slot?.ids ?? [])]),
            external: !!previous?.external || !slot || slot.external,
            derivedPaths: unique([
              ...(previous?.derivedPaths ?? []),
              ...(slot ? provenance(e, env) : []),
            ]),
            control,
          };
          if (previousIndex === undefined) {
            reads.set(key, occurrences.length);
            occurrences.push(occurrence);
          } else occurrences[previousIndex] = occurrence;
          for (const s of e.segments) expression(s, env, control, recording);
          break;
        }
        case "Filter": {
          expression(e.input, env, control, recording);
          for (const arg of [...e.args, ...Object.values(e.named)])
            expression(arg, env, control, recording);
          const filter = registry.filters.get(e.name);
          if (filter && "expression" in filter) {
            const alias = e.args[0],
              predicate = e.args[1];
            if (
              embeddedDepth >= 32 ||
              alias?._tag !== "Literal" ||
              typeof alias.value !== "string" ||
              predicate?._tag !== "Literal" ||
              typeof predicate.value !== "string"
            ) {
              reasons.push(`Dynamic or deeply nested expression filter at ${e.span.start}`);
            } else {
              const next = Binding.fork(env);
              next.locals.set(
                alias.value,
                declare(
                  e,
                  alias.value,
                  "filter",
                  alias.span,
                  provenance(e.input, env).map((p) => `${p}[*]`),
                  recording,
                ),
              );
              embeddedDepth++;
              try {
                expression(
                  embeddedExpression(predicate.value, predicate.span, document.groupedExpressions),
                  next,
                  [...control, `filter:${e.span.start}`],
                  recording,
                );
              } catch (error) {
                if (!(error instanceof ParseError)) throw error;
                reasons.push(`Invalid expression filter at ${e.span.start}: ${error.message}`);
              } finally {
                embeddedDepth--;
              }
              reasons.push(
                `Embedded expression locations use the containing argument span at ${predicate.span.start}`,
              );
            }
          }
          break;
        }
        case "Binary":
          expression(e.left, env, control, recording);
          expression(e.right, env, control, recording);
          break;
        case "Range":
          expression(e.from, env, control, recording);
          expression(e.to, env, control, recording);
          break;
        case "Not":
          expression(e.value, env, control, recording);
          break;
      }
    };
    const body = (
      nodes: readonly Node[],
      env: Binding.Flow<Slot>,
      control: readonly string[],
      recording: boolean,
    ): FlowResult => {
      let current: Binding.Flow<Slot> | undefined = env;
      const breaks: Binding.Flow<Slot>[] = [];
      const continues: Binding.Flow<Slot>[] = [];
      for (const n of nodes) {
        if (!current) break;
        if (!recording && ++dryRunSteps > MAX_FIXED_POINT_STEPS) {
          budgetExceeded = true;
          return { normal: current, breaks, continues };
        }
        if (n._tag === "CustomTag") {
          const custom = tags?.tags.get(n.name);
          const customMeta = custom?.metadata;
          const customAnalyze = custom?.analyze;
          if (!customMeta && !customAnalyze) {
            if (recording) {
              diagnostics.push({
                code: "OpaqueTag",
                severity: "warning",
                message: `Opaque tag '${n.name}' has no analysis metadata`,
                span: n.span,
              });
              reasons.push(`Opaque tag without analysis metadata at ${n.span.start}`);
            }
            continue;
          }
          const parsedArgs = custom?.rawArgsOnly
            ? undefined
            : parseTagArgs(n.rawArgs, n.argsSpan, document.groupedExpressions);
          const argList = parsedArgs?.positional ?? [];
          const namedArgs: Readonly<Record<string, Expression>> =
            parsedArgs?.named ?? Object.create(null);
          if (customAnalyze) {
            const activeEnv = current;
            const localBindings: {
              name: string;
              kind: Declaration["kind"];
              origins: string[];
            }[] = [];
            let bodyAnalyzed = false;
            const readExpr = (expr: string | Expression) => {
              if (typeof expr === "string") {
                try {
                  expression(
                    embeddedExpression(expr, n.argsSpan, document.groupedExpressions),
                    activeEnv,
                    control,
                    recording,
                  );
                } catch (error) {
                  if (!(error instanceof ParseError)) throw error;
                  if (recording)
                    reasons.push(
                      `Invalid custom tag expression at ${n.span.start}: ${error.message}`,
                    );
                }
              } else {
                expression(expr, activeEnv, control, recording);
              }
            };
            const analyzeBody = (locals?: Readonly<Record<string, readonly string[]>>) => {
              if (!n.body) return;
              bodyAnalyzed = true;
              const useLocal =
                customMeta?.scope === "local" || locals !== undefined || localBindings.length > 0;
              const bodyEnv = useLocal ? Binding.fork(activeEnv) : activeEnv;
              for (const b of localBindings) {
                bodyEnv.locals.set(
                  b.name,
                  declare(n, b.name, b.kind, n.span, b.origins, recording),
                );
              }
              if (locals) {
                for (const [k, origins] of Object.entries(locals)) {
                  bodyEnv.locals.set(k, declare(n, k, "loop", n.span, [...origins], recording));
                }
              }
              const res = body(
                n.body,
                bodyEnv,
                [...control, `tag:${n.name}:${n.span.start}`],
                recording,
              );
              breaks.push(...res.breaks);
              continues.push(...res.continues);
              if (useLocal) {
                if (res.normal) {
                  for (const [k, v] of res.normal.values) activeEnv.values.set(k, v);
                } else {
                  current = undefined;
                }
              } else {
                current = res.normal;
              }
            };
            customAnalyze({
              node: n,
              args: argList,
              named: namedArgs,
              read: readExpr,
              write: (name, kind = "assign", origins = []) => {
                activeEnv.values.set(name, declare(n, name, kind, n.span, [...origins], recording));
              },
              writeLocal: (name, kind = "loop", origins = []) => {
                localBindings.push({ name, kind, origins: [...origins] });
              },
              analyzeBody,
              reportDiagnostic: (d) => {
                if (recording) diagnostics.push(d);
              },
              addCoverageReason: (r) => {
                if (recording) reasons.push(r);
              },
            });
            if (n.body && !bodyAnalyzed) {
              analyzeBody();
            }
          } else {
            for (const arg of argList) expression(arg, current, control, recording);
            for (const arg of Object.values(namedArgs))
              expression(arg, current, control, recording);
            if (n.body) {
              const useLocal = customMeta?.scope === "local";
              const bodyEnv = useLocal ? Binding.fork(current) : current;
              const res = body(
                n.body,
                bodyEnv,
                [...control, `tag:${n.name}:${n.span.start}`],
                recording,
              );
              breaks.push(...res.breaks);
              continues.push(...res.continues);
              if (useLocal) {
                if (res.normal) {
                  for (const [k, v] of res.normal.values) current.values.set(k, v);
                } else {
                  current = undefined;
                }
              } else {
                current = res.normal;
              }
            }
          }
          continue;
        }
        const meta = Binding.tagMetadata(n, tags);
        if (!meta) {
          if (recording) {
            const unknownNode = n as { readonly _tag: string; readonly span: Span };
            diagnostics.push({
              code: "OpaqueTag",
              severity: "warning",
              message: `Opaque tag '${unknownNode._tag}' has no analysis metadata`,
              span: unknownNode.span,
            });
            reasons.push(`Opaque tag without analysis metadata at ${unknownNode.span.start}`);
          }
          continue;
        }
        switch (n._tag) {
          case "Text":
            break;
          case "Output":
            expression(n.expression, current, control, recording);
            break;
          case "Counter": {
            // A numeric caller input seeds the register even if an assignment shadows it.
            expression(
              { _tag: "Lookup", root: n.name, segments: [], span: n.nameSpan },
              Binding.make(),
              control,
              recording,
            );
            const slot = declare(n, n.name, "counter", n.span, [], recording);
            if (!current.values.has(n.name)) current.values.set(n.name, slot);
            if (recording)
              reasons.push(`Counter seed dependencies are conservative at ${n.span.start}`);
            break;
          }
          case "Cycle":
            if (n.group) expression(n.group, current, control, recording);
            for (const value of n.values)
              expression(value, current, [...control, `cycle:${n.span.start}`], recording);
            break;
          case "Assign":
            expression(n.expression, current, control, recording);
            current.values.set(
              n.name,
              declare(
                n,
                n.name,
                "assign",
                n.span,
                provenance(n.expression, current, recording),
                recording,
              ),
            );
            break;
          case "Capture": {
            const res = body(n.body, current, control, recording);
            const slot = declare(n, n.name, "capture", n.span, [], recording);
            if (res.normal) res.normal.values.set(n.name, slot);
            for (const b of res.breaks) b.values.set(n.name, slot);
            for (const c of res.continues) c.values.set(n.name, slot);
            breaks.push(...res.breaks);
            continues.push(...res.continues);
            current = res.normal;
            break;
          }
          case "If": {
            const normalExits: Binding.Flow<Slot>[] = [];
            for (let i = 0; i < n.branches.length; i++) {
              const b = n.branches[i]!;
              expression(b.condition, current, control, recording);
              const res = body(
                b.body,
                Binding.fork(current),
                [...control, `if:${n.span.start}:${i}`],
                recording,
              );
              if (res.normal) normalExits.push(res.normal);
              breaks.push(...res.breaks);
              continues.push(...res.continues);
            }
            const elseRes = body(
              n.otherwise,
              Binding.fork(current),
              [...control, `else:${n.span.start}`],
              recording,
            );
            if (elseRes.normal) normalExits.push(elseRes.normal);
            breaks.push(...elseRes.breaks);
            continues.push(...elseRes.continues);
            current = normalExits.length
              ? Binding.joinInto(current, normalExits, merge)
              : undefined;
            break;
          }
          case "Case": {
            expression(n.expression, current, control, recording);
            const entry = Binding.fork(current);
            let someMatched: Binding.Flow<Slot> | undefined;
            for (let i = 0; i < n.branches.length; i++) {
              const b = n.branches[i]!;
              const branchInput = someMatched
                ? Binding.joinInto(entry, [entry, someMatched], merge)
                : Binding.fork(entry);
              for (const e of b.values) expression(e, branchInput, control, recording);
              const res = body(
                b.body,
                Binding.fork(branchInput),
                [...control, `when:${n.span.start}:${i}`],
                recording,
              );
              breaks.push(...res.breaks);
              continues.push(...res.continues);
              if (res.normal) {
                someMatched = someMatched
                  ? Binding.joinInto(entry, [someMatched, res.normal], merge)
                  : res.normal;
              }
            }
            const elseRes = body(
              n.otherwise,
              Binding.fork(entry),
              [...control, `else:${n.span.start}`],
              recording,
            );
            breaks.push(...elseRes.breaks);
            continues.push(...elseRes.continues);
            const normalExits = [
              ...(someMatched ? [someMatched] : []),
              ...(elseRes.normal ? [elseRes.normal] : []),
            ];
            current = normalExits.length
              ? Binding.joinInto(current, normalExits, merge)
              : undefined;
            break;
          }
          case "For":
          case "TableRow": {
            expression(n.collection, current, control, recording);
            if (n.limit) expression(n.limit, current, control, recording);
            if (n.offset) expression(n.offset, current, control, recording);
            if (n._tag === "TableRow" && n.cols) expression(n.cols, current, control, recording);
            const shape = Binding.loopShape(n);
            let header = Binding.fork(current);
            header.locals.set(
              n.name,
              declare(
                n,
                n.name,
                "loop",
                n.span,
                provenance(n.collection, current, recording).map((p) => `${p}[*]`),
                recording,
              ),
            );
            const loopName = n._tag === "TableRow" ? "tablerowloop" : "forloop";
            header.locals.set(loopName, declare(n, loopName, "builtin", n.span, [], recording));
            const loopControl = [
              ...control,
              `${n._tag === "TableRow" ? "tablerow" : "for"}:${n.span.start}`,
            ];
            let loopExits: Binding.Flow<Slot>[] = [];
            if (shape.body) {
              let widenedOrigins = false;
              let converged = !shape.repeat;
              if (shape.repeat) {
                for (let iter = 0; iter < MAX_LOOP_ITERATIONS; iter++) {
                  const iterRes = body(n.body, Binding.fork(header), loopControl, false);
                  if (budgetExceeded) break;
                  const backEdges = [
                    ...(iterRes.normal ? [iterRes.normal] : []),
                    ...iterRes.continues,
                  ];
                  if (backEdges.length === 0) {
                    converged = true;
                    break;
                  }
                  const nextHeader = Binding.joinInto(header, [header, ...backEdges], merge);
                  if (Binding.valuesEqual(header, nextHeader, slotEquals)) {
                    converged = true;
                    break;
                  }
                  if (iter >= WIDEN_ORIGINS_AFTER) {
                    for (const [name, nextSlot] of nextHeader.values) {
                      const prevSlot = header.values.get(name);
                      if (
                        prevSlot &&
                        prevSlot.external === nextSlot.external &&
                        sameStrings(prevSlot.ids, nextSlot.ids) &&
                        !sameStrings(prevSlot.origins, nextSlot.origins)
                      ) {
                        nextHeader.values.set(name, { ...nextSlot, origins: [] });
                        widenedOrigins = true;
                      }
                    }
                  }
                  header = nextHeader;
                }
              }
              if (widenedOrigins && recording) {
                reasons.push(`Loop provenance widening at ${n.span.start}`);
              }
              if (!converged) {
                for (const [name, slot] of header.values) {
                  if (!slotEquals(slot, current.values.get(name))) {
                    header.values.set(name, { ...slot, external: true, origins: [] });
                  }
                }
                if (recording) {
                  reasons.push(
                    budgetExceeded
                      ? `Analysis fixed-point work limit exceeded at ${n.span.start}`
                      : `Loop provenance widening at ${n.span.start}`,
                  );
                }
              }
              const finalRes = body(n.body, Binding.fork(header), loopControl, recording);
              if (
                n._tag === "TableRow" &&
                recording &&
                (finalRes.breaks.length > 0 || finalRes.continues.length > 0)
              ) {
                reasons.push(`TableRow loop control flow is conservative at ${n.span.start}`);
              }
              loopExits = [
                ...(finalRes.normal ? [finalRes.normal] : []),
                ...finalRes.breaks,
                ...finalRes.continues,
              ];
            }
            if (n._tag === "For") {
              if (shape.empty) {
                const otherwiseRes = body(
                  n.otherwise,
                  Binding.fork(current),
                  [...control, `else:${n.span.start}`],
                  recording,
                );
                if (otherwiseRes.normal) loopExits.push(otherwiseRes.normal);
                breaks.push(...otherwiseRes.breaks);
                continues.push(...otherwiseRes.continues);
              }
              if (n.limit || n.offset || n.offsetContinue) {
                loopExits.push(Binding.fork(current));
              }
            } else if (shape.empty) {
              loopExits.push(Binding.fork(current));
            }
            current = loopExits.length ? Binding.joinInto(current, loopExits, merge) : undefined;
            break;
          }
          case "Block": {
            const next = Binding.fork(current);
            next.locals.set("block", declare(n, "block", "builtin", n.span, [], recording));
            const res = body(n.body, next, [...control, `block:${n.name}`], recording);
            if (recording) reasons.push(`Block inheritance analysis is partial at ${n.span.start}`);
            breaks.push(...res.breaks);
            continues.push(...res.continues);
            const exits = [Binding.fork(current), ...(res.normal ? [res.normal] : [])];
            current = Binding.joinInto(current, exits, merge);
            break;
          }
          case "Layout": {
            if (n.template) expression(n.template, current, control, recording);
            for (const value of Object.values(n.args))
              expression(value, current, control, recording);
            const res = body(n.body, current, [...control, `layout:${n.span.start}`], recording);
            if (recording) reasons.push(`Layout dependency analysis is partial at ${n.span.start}`);
            breaks.push(...res.breaks);
            continues.push(...res.continues);
            current = res.normal;
            break;
          }
          case "Partial": {
            expression(n.template, current, control, recording);
            for (const e of Object.values(n.args)) expression(e, current, control, recording);
            if (n.with) expression(n.with.value, current, control, recording);
            if (n.for) expression(n.for.value, current, control, recording);
            if (recording) {
              const target = staticTemplateName(n.template, document);
              const { args, iteration } = assemblePartialArgs(n, target);
              if (iteration && iteration.collection._tag !== "Lookup") {
                reasons.push(`Render collection provenance is conservative at ${n.span.start}`);
              }
              dependencies.push({
                mode: n.mode,
                target,
                span: n.span,
                args,
                ...(iteration ? { iteration } : {}),
              });
              reasons.push(`Unanalyzed ${n.mode} dependency at ${n.span.start}`);
            }
            if (n.mode === "include") {
              for (const [name, slot] of current.values)
                current.values.set(name, { ...slot, external: true, origins: [] });
            }
            break;
          }
          case "Break":
            breaks.push(current);
            current = undefined;
            break;
          case "Continue":
            continues.push(current);
            current = undefined;
            break;
        }
      }
      return { normal: current, breaks, continues };
    };
    body(document.body, Binding.make(), [], true);
    const external = occurrences.filter((o) => o.external);
    return {
      occurrences,
      bindings,
      externalRoots: unique(external.map((o) => o.expression.root)),
      externalPaths: unique(external.map((o) => o.path)),
      derivedInputPaths: unique(occurrences.flatMap((o) => o.derivedPaths)),
      dependencies: [
        ...new Map(dependencies.map((d) => [`${d.span.start}:${d.span.end}`, d])).values(),
      ],
      diagnostics: [
        ...new Map(diagnostics.map((d) => [`${d.code}:${d.span.start}:${d.message}`, d])).values(),
      ],
      coverage: reasons.length ? "partial" : "complete",
      coverageReasons: unique(reasons),
    };
  }).pipe(Effect.withSpan("liquid.analyze"));

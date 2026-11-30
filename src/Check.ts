import { Effect } from "effect";
import { path } from "./Analyze.js";
import type { Document, Expression, Node } from "./Ast.js";
import * as Binding from "./Binding.js";
import { registry as builtins } from "./Builtins.js";
import type { BuiltinFilterError, Diagnostic } from "./Diagnostic.js";
import { ParseError } from "./Diagnostic.js";
import { embeddedExpression } from "./EmbeddedExpression.js";
import type { Registry } from "./Filter.js";
import {
  checkForloopType,
  diagnosticKey,
  sequenceElementMembers,
  tablerowloopType,
} from "./ProjectCommon.js";
import type { Span } from "./Source.js";
import { type AnyTagRegistry, parseTagArgs } from "./Tag.js";
import * as T from "./Type.js";

const MAX_LOOP_ITERATIONS = 4;

export interface CheckOptions {
  readonly mode?: "strict" | "compatibility";
}
export interface CheckResult {
  readonly passed: boolean;
  readonly diagnostics: readonly Diagnostic[];
  readonly coverage: "complete" | "partial";
  readonly coverageReasons: readonly string[];
  readonly expressionTypes: Readonly<Record<string, T.Type>>;
}
export const check = <E = never, R = never>(
  document: Document,
  contract: T.Type,
  options: CheckOptions = {},
  registry: Registry<E | BuiltinFilterError, R> = builtins,
  tags?: AnyTagRegistry,
): Effect.Effect<CheckResult> =>
  Effect.sync((): CheckResult => {
    const expressionTypes: Record<string, T.Type> = Object.create(null);
    const diagnostics: Diagnostic[] = [];
    const reasons = new Set<string>();
    let embeddedDepth = 0;
    let flowWork = 0;
    const strict = options.mode !== "compatibility";
    const report = (
      code: string,
      message: string,
      span: Span,
      severity: "error" | "warning" = "error",
    ) => diagnostics.push({ code, message, span, severity });
    const unknown = (reason: string, span: Span) => {
      reasons.add(reason);
      report("UnknownCoverage", reason, span, strict ? "error" : "warning");
      return T.unknown;
    };
    const boundedUnion = (types: readonly T.Type[], at: Span): T.Type => {
      const hadUnknown = types.some((t) => T.members(t).some((m) => m._tag === "Unknown"));
      const result = T.union(...types);
      if (!hadUnknown && result._tag === "Unknown")
        return unknown("Union type exceeded maximum size", at);
      return result;
    };
    const invalidate = (env: Binding.Flow<T.Type>, name: string): void => {
      for (const key of env.locals.keys())
        if (
          key === `@${name}` ||
          key.startsWith(`@${name}.`) ||
          key.startsWith(`@${name}[`) ||
          (key.startsWith("@") && key.includes("["))
        )
          env.locals.delete(key);
    };
    const contractRoot = (name: string): T.Type =>
      T.union(
        ...T.members(contract).map((t) => {
          if (t._tag === "Record") {
            const field = Object.getOwnPropertyDescriptor(t.fields, name)?.value as
              | T.Type
              | undefined;
            return field ?? t.index ?? T.missing;
          }
          if (t._tag === "Unknown") return T.unknown;
          return T.missing;
        }),
      );
    const property = (type: T.Type, key: T.Type, at: Span, guard = false, silent = false): T.Type =>
      boundedUnion(
        T.members(type).map((t) => {
          if (t._tag === "Never") return T.never;
          if (t._tag === "Unknown")
            return silent ? T.unknown : unknown("Unknown receiver type", at);
          if (t._tag === "Nil" || t._tag === "Missing") {
            if (!guard && !silent)
              report("OptionalAccess", "Receiver may be absent", at, strict ? "error" : "warning");
            return T.missing;
          }
          if (t._tag === "Record") {
            if (key._tag === "Literal") {
              const k = String(key.value);
              const field = Object.getOwnPropertyDescriptor(t.fields, k)?.value as
                | T.Type
                | undefined;
              if (field)
                return k === "size"
                  ? T.union(
                      ...T.members(field).map((member) =>
                        member._tag === "Missing" ? T.number : member,
                      ),
                    )
                  : field;
              if (k === "size") return t.index ? T.union(t.index, T.number) : T.number;
              if (t.index) return t.index;
              if (!silent) report("UnknownProperty", `Unknown property '${k}'`, at);
              return T.unknown;
            }
            if (t.index) return t.index;
            return silent ? T.unknown : unknown("Computed record key cannot be resolved", at);
          }
          if (
            t._tag === "Array" ||
            t._tag === "Tuple" ||
            t._tag === "String" ||
            (t._tag === "Literal" && typeof t.value === "string")
          ) {
            if (key._tag === "Literal" && (key.value === "size" || key.value === "length"))
              return T.number;
            if (key._tag === "Literal" && (key.value === "first" || key.value === "last")) {
              if (t._tag === "Array") return T.optional(t.item);
              if (t._tag === "Tuple") {
                const item = key.value === "first" ? t.items[0] : t.items.at(-1);
                return item ? T.optional(item) : T.missing;
              }
              if (!silent) report("UnknownProperty", `Unknown property '${key.value}'`, at);
              return T.unknown;
            }
            const indexKey = (k: T.Type) =>
              k._tag === "Never" ||
              T.kind(k) === "number" ||
              (k._tag === "Literal" &&
                typeof k.value === "string" &&
                /^(?:0|[1-9]\d*)$/.test(k.value));
            if (!T.members(key).every(indexKey)) {
              if (!silent) report("InvalidIndex", "Expected numeric index", at);
              return T.unknown;
            }
            return t._tag === "Array"
              ? T.optional(t.item)
              : t._tag === "Tuple"
                ? T.optional(
                    key._tag === "Literal"
                      ? (t.items[
                          typeof key.value === "number" && key.value < 0
                            ? t.items.length + key.value
                            : Number(key.value)
                        ] ?? T.missing)
                      : T.union(...t.items),
                  )
                : T.optional(T.string);
          }
          if (!silent) report("InvalidReceiver", `Cannot access a property on ${T.kind(t)}`, at);
          return T.unknown;
        }),
        at,
      );
    const sequenceElement = (type: T.Type, at: Span): T.Type =>
      boundedUnion(sequenceElementMembers(type), at);
    const resolveLookup = (
      e: Extract<Expression, { _tag: "Lookup" }>,
      env: Binding.Flow<T.Type>,
    ): T.Type => {
      const refined = env.locals.get(`@${path(e)}`);
      if (refined) return refined;
      let type =
        env.locals.get(`@${e.root}`) ??
        Binding.read(env, e.root) ??
        property(contract, T.literal(e.root), e.span, true, true);
      for (let i = 0; i < e.segments.length; i++) {
        const segment = e.segments[i]!;
        const prefix = path({ ...e, segments: e.segments.slice(0, i + 1) });
        const segType =
          segment._tag === "Literal"
            ? segment.value === null
              ? T.nil
              : T.literal(segment.value)
            : (expressionTypes[`${segment.span.start}:${segment.span.end}`] ?? T.unknown);
        type = env.locals.get(`@${prefix}`) ?? property(type, segType, segment.span, true, true);
      }
      return type;
    };
    const inferRaw = (e: Expression, env: Binding.Flow<T.Type>, guard = false): T.Type => {
      switch (e._tag) {
        case "Access": {
          let type = infer(e.receiver, env);
          for (const segment of e.segments)
            type = property(type, infer(segment, env), segment.span, guard);
          return type;
        }
        case "Literal":
          return e.value === null ? T.nil : T.literal(e.value);
        case "Special":
          return T.unknown;
        case "SelfLookup": {
          const [first, ...rest] = e.segments;
          if (first?._tag === "Literal" && typeof first.value === "string")
            return inferRaw(
              { _tag: "Lookup", root: first.value, segments: rest, span: e.span },
              env,
              guard,
            );
          for (const segment of e.segments) infer(segment, env);
          unknown("Dynamic context-root lookup", e.span);
          return T.unknown;
        }
        case "Lookup": {
          const refined = env.locals.get(`@${path(e)}`);
          let type: T.Type;
          if (refined) {
            type = refined;
          } else {
            const rootSpan: Span =
              e.segments.length > 0
                ? {
                    sourceId: e.span.sourceId,
                    start: e.span.start,
                    end: Math.min(e.span.end, e.span.start + e.root.length),
                  }
                : e.span;
            type =
              env.locals.get(`@${e.root}`) ??
              Binding.read(env, e.root) ??
              property(contract, T.literal(e.root), rootSpan, guard);
            for (let i = 0; i < e.segments.length; i++) {
              const segment = e.segments[i]!;
              const prefix = path({ ...e, segments: e.segments.slice(0, i + 1) });
              type =
                env.locals.get(`@${prefix}`) ??
                property(type, infer(segment, env), segment.span, guard);
            }
          }
          if (!guard && T.members(type).some((t) => t._tag === "Missing" || t._tag === "Nil"))
            report(
              "OptionalValue",
              `'${path(e)}' may be absent`,
              e.span,
              strict ? "error" : "warning",
            );
          if (type._tag === "Unknown") unknown(`Unknown type for '${path(e)}'`, e.span);
          return type;
        }
        case "Range": {
          const from = infer(e.from, env);
          const to = infer(e.to, env);
          for (const [endpoint, type] of [
            [e.from, from],
            [e.to, to],
          ] as const) {
            if (
              T.members(type).some(
                (t) => t._tag !== "Never" && t._tag !== "Unknown" && T.kind(t) !== "number",
              )
            )
              report(
                "InvalidRange",
                "Range endpoint expects number",
                endpoint.span,
                strict ? "error" : "warning",
              );
          }
          return T.array(T.number);
        }
        case "Not":
          infer(e.value, env, true);
          return T.boolean;
        case "Binary": {
          const left = infer(e.left, env, true);
          const right = infer(e.right, env, true);
          if ([">", "<", ">=", "<="].includes(e.operator)) {
            const leftMembers = T.members(left).filter(
              (t) => t._tag !== "Never" && t._tag !== "Unknown",
            );
            const rightMembers = T.members(right).filter(
              (t) => t._tag !== "Never" && t._tag !== "Unknown",
            );
            const hasAbsent =
              leftMembers.some((t) => t._tag === "Nil" || t._tag === "Missing") ||
              rightMembers.some((t) => t._tag === "Nil" || t._tag === "Missing");
            const incompatible =
              leftMembers.length > 0 &&
              rightMembers.length > 0 &&
              !leftMembers.every((a) =>
                rightMembers.every(
                  (b) => T.kind(a) === T.kind(b) && ["number", "string"].includes(T.kind(a)),
                ),
              );
            if (hasAbsent)
              report(
                "InvalidComparison",
                "Comparison operand may be absent",
                e.span,
                strict ? "error" : "warning",
              );
            else if (incompatible)
              report(
                "InvalidComparison",
                "Comparison requires compatible strings or numbers",
                e.span,
                strict ? "error" : "warning",
              );
          } else if (e.operator === "contains") {
            const leftMembers = T.members(left).filter(
              (t) => t._tag !== "Never" && t._tag !== "Unknown",
            );
            if (leftMembers.some((t) => t._tag === "Nil" || t._tag === "Missing")) {
              report(
                "OptionalAccess",
                "Receiver of 'contains' may be absent",
                e.left.span,
                strict ? "error" : "warning",
              );
            } else if (
              leftMembers.some(
                (t) =>
                  t._tag !== "String" &&
                  !(t._tag === "Literal" && typeof t.value === "string") &&
                  t._tag !== "Array" &&
                  t._tag !== "Tuple",
              )
            ) {
              report(
                "InvalidOperator",
                "'contains' requires a string or array receiver",
                e.left.span,
                strict ? "error" : "warning",
              );
            } else if (
              leftMembers.length > 0 &&
              leftMembers.every(
                (t) => t._tag === "String" || (t._tag === "Literal" && typeof t.value === "string"),
              ) &&
              T.members(right).some(
                (t) => t._tag !== "Never" && t._tag !== "Unknown" && T.kind(t) !== "string",
              )
            ) {
              report(
                "InvalidOperator",
                "'contains' on a string expects a string operand",
                e.right.span,
                strict ? "error" : "warning",
              );
            }
          }
          return T.boolean;
        }
        case "Filter": {
          const filter = registry.filters.get(e.name);
          const signature = filter?.signature;
          const input = infer(
            e.input,
            env,
            e.name === "default" || (guard && signature?.input === "any"),
          );
          const args = e.args.map((a) => infer(a, env));
          for (const a of Object.values(e.named)) infer(a, env);
          if (!signature) return unknown(`Missing filter signature: ${e.name}`, e.span);
          if (args.length < signature.minArgs || args.length > signature.maxArgs)
            report("FilterArity", `Invalid argument count for '${e.name}'`, e.span);
          if (
            signature.input !== "any" &&
            T.members(input).some(
              (t) =>
                t._tag !== "Never" &&
                t._tag !== "Unknown" &&
                T.kind(t) !== signature.input &&
                !(signature.input === "array" && t._tag === "Tuple"),
            )
          )
            report(
              "FilterInput",
              `'${e.name}' expects ${signature.input}`,
              e.input.span,
              strict ? "error" : "warning",
            );
          args.forEach((argument, index) => {
            const expected = signature.positionalArguments?.[index] ?? signature.argument;
            if (
              expected &&
              expected !== "any" &&
              T.members(argument).some(
                (t) => t._tag !== "Never" && t._tag !== "Unknown" && T.kind(t) !== expected,
              )
            )
              report(
                "FilterArgument",
                `'${e.name}' expects ${expected} at argument ${index + 1}`,
                e.args[index]!.span,
                strict ? "error" : "warning",
              );
          });
          if (filter && "expression" in filter) {
            const item = boundedUnion(
              T.members(input).map((t) => {
                if (t._tag === "Array") return t.item;
                if (t._tag === "Tuple") return T.union(...t.items);
                if (t._tag === "Nil" || t._tag === "Missing" || t._tag === "Never") return T.never;
                if (filter.expression === "group_by") {
                  if (t._tag === "Record")
                    return T.tuple(
                      T.string,
                      T.union(...Object.values(t.fields), t.index ?? T.never),
                    );
                  if (t._tag !== "String" && !(t._tag === "Literal" && typeof t.value === "string"))
                    return T.unknown;
                }
                return t;
              }),
              e.span,
            );
            const alias = e.args[0],
              predicate = e.args[1];
            if (
              embeddedDepth >= 32 ||
              alias?._tag !== "Literal" ||
              typeof alias.value !== "string" ||
              predicate?._tag !== "Literal" ||
              typeof predicate.value !== "string"
            )
              return unknown("Dynamic or deeply nested filter predicate", e.span);
            const next = Binding.fork(env);
            next.locals.set(alias.value, item);
            invalidate(next, alias.value);
            let key: T.Type;
            embeddedDepth++;
            try {
              key = infer(
                embeddedExpression(predicate.value, predicate.span, document.groupedExpressions),
                next,
              );
            } catch (error) {
              if (!(error instanceof ParseError)) throw error;
              return unknown(`Invalid filter predicate: ${error.message}`, predicate.span);
            } finally {
              embeddedDepth--;
            }
            if (filter.expression === "where" || filter.expression === "reject")
              return T.array(item);
            if (filter.expression === "find") return T.optional(item);
            if (filter.expression === "has") return T.boolean;
            if (filter.expression === "find_index") return T.optional(T.number);
            return T.array(T.record({ name: key, items: T.array(item) }));
          }
          if (e.name === "default") {
            const allowFalseExpr = e.named.allow_false;
            const keepFalse =
              allowFalseExpr !== undefined &&
              !(allowFalseExpr._tag === "Literal" && allowFalseExpr.value === false);
            return boundedUnion(
              [keepFalse ? T.nonNullish(input) : T.present(input), args[0] ?? T.nil],
              e.span,
            );
          }
          if (e.name === "array_to_sentence_string")
            return boundedUnion(
              T.members(input).map((t) =>
                t._tag === "Tuple"
                  ? t.items.length === 1
                    ? t.items[0]!
                    : T.string
                  : t._tag === "Array"
                    ? T.union(T.string, t.item)
                    : T.unknown,
              ),
              e.span,
            );
          if (e.name === "map") {
            const name = e.args[0];
            const keys =
              name?._tag === "Literal" && typeof name.value === "string"
                ? name.value.split(".")
                : undefined;
            if (!keys) return unknown("Dynamic or unsupported map property path", e.span);
            return T.array(
              boundedUnion(
                T.members(input).map((t) => {
                  const item =
                    t._tag === "Array" ? t.item : t._tag === "Tuple" ? T.union(...t.items) : t;
                  return keys.reduce((value, key) => property(value, T.literal(key), e.span), item);
                }),
                e.span,
              ),
            );
          }
          if (e.name === "first" || e.name === "last")
            return T.optional(
              boundedUnion(
                T.members(input).map((t) => {
                  if (t._tag === "Array") return t.item;
                  if (t._tag === "Tuple") {
                    const item = e.name === "first" ? t.items[0] : t.items.at(-1);
                    return item ?? T.nil;
                  }
                  if (t._tag === "String" || (t._tag === "Literal" && typeof t.value === "string"))
                    return T.string;
                  return unknown("Unknown collection element type", e.span);
                }),
                e.span,
              ),
            );
          if (e.name === "compact") return T.array(T.nonNullish(sequenceElement(input, e.span)));
          if (
            e.name === "uniq" ||
            e.name === "sort" ||
            e.name === "sort_natural" ||
            e.name === "pop" ||
            e.name === "shift" ||
            e.name === "where" ||
            e.name === "reject"
          )
            return T.array(sequenceElement(input, e.span));
          if (e.name === "push" || e.name === "unshift")
            return T.array(
              boundedUnion([sequenceElement(input, e.span), args[0] ?? T.nil], e.span),
            );
          if (e.name === "concat")
            return T.array(
              boundedUnion(
                [
                  sequenceElement(input, e.span),
                  ...(args[0] ? [sequenceElement(args[0], e.span)] : []),
                ],
                e.span,
              ),
            );
          if (e.name === "find") return T.optional(sequenceElement(input, e.span));
          if (e.name === "find_index") return T.optional(T.number);
          if (e.name === "has") return T.boolean;
          if (e.name === "slice")
            return boundedUnion(
              T.members(input).map((t) => {
                if (t._tag === "Array") return T.array(t.item);
                if (t._tag === "Tuple") return T.array(T.union(...t.items));
                if (t._tag === "Nil" || t._tag === "Missing") return T.array(T.never);
                if (t._tag === "Unknown") return unknown("Unknown result type for 'slice'", e.span);
                return T.string;
              }),
              e.span,
            );
          switch (signature.output) {
            case "string":
              return T.string;
            case "number":
              return T.number;
            case "boolean":
              return T.boolean;
            case "array":
              if (e.name === "split") return T.array(T.string);
              if (e.name === "reverse") return T.array(sequenceElement(input, e.span));
              return unknown(`Unknown element type after '${e.name}'`, e.span);
            case "input":
              return input;
            default:
              return unknown(`Unknown result type for '${e.name}'`, e.span);
          }
        }
      }
    };
    const infer = (e: Expression, env: Binding.Flow<T.Type>, guard = false): T.Type => {
      const type = inferRaw(e, env, guard);
      const key = `${e.span.start}:${e.span.end}`;
      expressionTypes[key] = T.union(expressionTypes[key] ?? T.never, type);
      return type;
    };
    const narrowPrefixes = (
      e: Extract<Expression, { _tag: "Lookup" }>,
      env: Binding.Flow<T.Type>,
      transform: (t: T.Type) => T.Type,
    ): void => {
      const rootNode: Extract<Expression, { _tag: "Lookup" }> = {
        _tag: "Lookup",
        root: e.root,
        segments: [],
        span: e.span,
      };
      const rootType = transform(resolveLookup(rootNode, env));
      if (rootType._tag !== "Never") env.locals.set(`@${e.root}`, rootType);
      for (let i = 0; i < e.segments.length; i++) {
        const prefixNode: Extract<Expression, { _tag: "Lookup" }> = {
          ...e,
          segments: e.segments.slice(0, i + 1),
        };
        const prefixType = transform(resolveLookup(prefixNode, env));
        if (prefixType._tag !== "Never") env.locals.set(`@${path(prefixNode)}`, prefixType);
      }
    };
    const excludeLiteral = (type: T.Type, value: string | number | boolean): T.Type =>
      T.union(
        ...T.members(type).flatMap((t) => {
          if (t._tag === "Literal" && t.value === value) return [];
          if (t._tag === "Boolean" && typeof value === "boolean") return [T.literal(!value)];
          return [t];
        }),
      );
    const narrow = (e: Expression, env: Binding.Flow<T.Type>, truthy = true): void => {
      if (e._tag === "Not") {
        narrow(e.value, env, !truthy);
        return;
      }
      if (e._tag === "Lookup") {
        if (truthy) {
          narrowPrefixes(e, env, T.present);
        } else {
          const falsyType = T.falsy(resolveLookup(e, env));
          if (falsyType._tag !== "Never") env.locals.set(`@${path(e)}`, falsyType);
        }
        return;
      }
      if (e._tag === "Binary") {
        if (e.operator === "and" && truthy) {
          narrow(e.left, env, true);
          narrow(e.right, env, true);
          return;
        }
        if (e.operator === "or" && !truthy) {
          narrow(e.left, env, false);
          narrow(e.right, env, false);
          return;
        }
        if (e.operator === "==" || e.operator === "!=") {
          const eq = (e.operator === "==") === truthy;
          const pair =
            e.left._tag === "Lookup" && e.right._tag === "Literal"
              ? ([e.left, e.right] as const)
              : e.right._tag === "Lookup" && e.left._tag === "Literal"
                ? ([e.right, e.left] as const)
                : undefined;
          if (!pair) return;
          const [target, lit] = pair;
          const current = resolveLookup(target, env);
          if (lit.value === null) {
            if (eq) {
              const narrowed = T.nullish(current);
              if (narrowed._tag !== "Never") env.locals.set(`@${path(target)}`, narrowed);
            } else {
              narrowPrefixes(target, env, T.nonNullish);
            }
          } else if (eq) {
            narrowPrefixes(target, env, T.nonNullish);
            const litType = T.literal(lit.value);
            if (current._tag === "Unknown" || T.assignable(litType, current))
              env.locals.set(`@${path(target)}`, litType);
          } else {
            const narrowed = excludeLiteral(current, lit.value);
            if (narrowed._tag !== "Never") env.locals.set(`@${path(target)}`, narrowed);
          }
        }
      }
    };
    const joinFlow = (
      target: Binding.Flow<T.Type>,
      branches: readonly Binding.Flow<T.Type>[],
      at: Span,
    ): void => {
      const names = new Set(branches.flatMap((b) => [...b.values.keys()]));
      for (const name of names) {
        const value = boundedUnion(
          branches.map((b) => b.values.get(name) ?? contractRoot(name)),
          at,
        );
        if (!T.equals(value, target.values.get(name))) invalidate(target, name);
        target.values.set(name, value);
      }
    };
    const body = (
      nodes: readonly Node[],
      env: Binding.Flow<T.Type>,
    ): Binding.Completion<T.Type> => {
      const breaks: Binding.Flow<T.Type>[] = [];
      const continues: Binding.Flow<T.Type>[] = [];
      const absorb = (result: Binding.Completion<T.Type>) => {
        breaks.push(...result.breaks);
        continues.push(...result.continues);
      };
      for (const n of nodes) {
        if (++flowWork > 100_000) {
          unknown("Check traversal limit exceeded", n.span);
          return { normal: env, breaks, continues };
        }
        if (n._tag !== "CustomTag" && !Binding.tagMetadata(n, tags)) {
          unknown("Opaque custom tag", n.span);
          continue;
        }
        switch (n._tag) {
          case "Text":
            break;
          case "Break":
            breaks.push(Binding.fork(env));
            return { normal: undefined, breaks, continues };
          case "Continue":
            continues.push(Binding.fork(env));
            return { normal: undefined, breaks, continues };
          case "Output":
            infer(n.expression, env);
            break;
          case "Counter":
            if (!env.values.has(n.name)) {
              env.values.set(n.name, T.number);
              invalidate(env, n.name);
            }
            break;
          case "Cycle":
            if (n.group) infer(n.group, env);
            for (const value of n.values) infer(value, env);
            break;
          case "Assign": {
            const type = infer(n.expression, env);
            env.values.set(n.name, type);
            invalidate(env, n.name);
            break;
          }
          case "Capture": {
            const result = body(n.body, env);
            for (const next of [
              ...(result.normal ? [result.normal] : []),
              ...result.breaks,
              ...result.continues,
            ]) {
              next.values.set(n.name, T.string);
              invalidate(next, n.name);
            }
            absorb(result);
            if (!result.normal) return { normal: undefined, breaks, continues };
            break;
          }
          case "If": {
            const elseEnv = Binding.fork(env);
            const branches = n.branches.map((b) => {
              infer(b.condition, elseEnv, true);
              const next = Binding.fork(elseEnv);
              narrow(b.condition, next, true);
              const res = body(b.body, next);
              narrow(b.condition, elseEnv, false);
              return res;
            });
            branches.push(body(n.otherwise, elseEnv));
            for (const result of branches) absorb(result);
            const normal = branches.flatMap((result) => (result.normal ? [result.normal] : []));
            if (!normal.length) return { normal: undefined, breaks, continues };
            joinFlow(env, normal, n.span);
            break;
          }
          case "Case": {
            infer(n.expression, env, true);
            const branches = n.branches.map((b) => {
              for (const e of b.values) infer(e, env, true);
              const next = Binding.fork(env);
              if (n.expression._tag === "Lookup" && b.values.length > 0) {
                const literals = b.values.filter(
                  (v): v is Extract<Expression, { _tag: "Literal" }> => v._tag === "Literal",
                );
                if (literals.length === b.values.length) {
                  const matched = T.union(
                    ...literals.map((l) => (l.value === null ? T.nil : T.literal(l.value))),
                  );
                  next.locals.set(`@${path(n.expression)}`, matched);
                }
              }
              return body(b.body, next);
            });
            const otherwise = Binding.fork(env);
            branches.push(body(n.otherwise, otherwise));
            for (const result of branches) absorb(result);
            const normal = branches.flatMap((result) => (result.normal ? [result.normal] : []));
            if (!normal.length) return { normal: undefined, breaks, continues };
            joinFlow(env, normal, n.span);
            break;
          }
          case "For":
          case "TableRow": {
            const type = infer(n.collection, env);
            if (n.limit) infer(n.limit, env);
            if (n.offset) infer(n.offset, env);
            if (n._tag === "TableRow" && n.cols) infer(n.cols, env);
            const item = boundedUnion(
              T.members(type).map((t) => {
                if (t._tag === "Array") return t.item;
                if (t._tag === "Tuple") return T.union(...t.items);
                if (t._tag === "Record")
                  return T.tuple(T.string, T.union(...Object.values(t.fields), t.index ?? T.never));
                if (t._tag === "Nil" || t._tag === "Missing" || t._tag === "Never") return T.never;
                if (t._tag === "Unknown")
                  return unknown("Unknown loop element type", n.collection.span);
                return t;
              }),
              n.collection.span,
            );
            const loopVar = n._tag === "TableRow" ? "tablerowloop" : "forloop";
            const loopMeta = n._tag === "TableRow" ? tablerowloopType : checkForloopType;
            const shape = Binding.loopShape(n);
            const loopExits: Binding.Flow<T.Type>[] = [];
            if (shape.body) {
              if (!shape.repeat) {
                const iter = Binding.fork(env);
                Binding.shadow(iter, n.name, item);
                Binding.shadow(iter, loopVar, loopMeta);
                const single = body(n.body, iter);
                if (n._tag === "TableRow" && (single.breaks.length || single.continues.length))
                  unknown(
                    "Table-row control propagation requires a runtime-specific summary",
                    n.span,
                  );
                if (single.normal) loopExits.push(single.normal);
                loopExits.push(...single.breaks, ...single.continues);
              } else {
                const loopState = Binding.fork(env);
                let lastResult: Binding.Completion<T.Type> = Binding.completion(loopState);
                let converged = false;
                for (let iteration = 0; iteration < MAX_LOOP_ITERATIONS; iteration++) {
                  const diagLen = diagnostics.length;
                  const reasonSnapshot = new Set(reasons);
                  const iter = Binding.fork(loopState);
                  Binding.shadow(iter, n.name, item);
                  Binding.shadow(iter, loopVar, loopMeta);
                  const res = body(n.body, iter);
                  lastResult = res;
                  const backEdges = Binding.successors(res);
                  let changed = false;
                  const nextValues = new Map(loopState.values);
                  const names = new Set(backEdges.flatMap((b) => [...b.values.keys()]));
                  for (const name of names) {
                    const prev = loopState.values.get(name) ?? contractRoot(name);
                    const incoming = boundedUnion(
                      backEdges.map((b) => b.values.get(name) ?? contractRoot(name)),
                      n.span,
                    );
                    const widened = iteration >= 1 ? T.widen(incoming) : incoming;
                    const merged = boundedUnion([prev, widened], n.span);
                    if (!T.equals(merged, loopState.values.get(name))) {
                      changed = true;
                      nextValues.set(name, merged);
                    }
                  }
                  if (!changed) {
                    converged = true;
                    break;
                  }
                  if (iteration < MAX_LOOP_ITERATIONS - 1) {
                    diagnostics.length = diagLen;
                    reasons.clear();
                    for (const r of reasonSnapshot) reasons.add(r);
                    loopState.values.clear();
                    for (const [name, t] of nextValues) loopState.values.set(name, t);
                  }
                }
                if (
                  n._tag === "TableRow" &&
                  (lastResult.breaks.length || lastResult.continues.length)
                )
                  unknown(
                    "Table-row control propagation requires a runtime-specific summary",
                    n.span,
                  );
                const exits = [
                  ...(lastResult.normal ? [lastResult.normal] : []),
                  ...lastResult.breaks,
                  ...lastResult.continues,
                ];
                if (!converged) {
                  for (const exit of exits) {
                    for (const [name, assigned] of exit.values) {
                      if (!T.equals(assigned, loopState.values.get(name)))
                        exit.values.set(name, T.unknown);
                    }
                  }
                  unknown("Loop-carried assignment did not converge within bound", n.span);
                }
                loopExits.push(...exits);
              }
            }
            const otherwise =
              n._tag === "For"
                ? shape.empty
                  ? body(n.otherwise, Binding.fork(env))
                  : Binding.completion<T.Type>(undefined)
                : shape.empty
                  ? Binding.completion(Binding.fork(env))
                  : Binding.completion<T.Type>(undefined);
            absorb(otherwise);
            const allExits = [...loopExits, ...(otherwise.normal ? [otherwise.normal] : [])];
            if (!allExits.length) return { normal: undefined, breaks, continues };
            joinFlow(env, allExits, n.span);
            break;
          }
          case "Block": {
            const next = Binding.fork(env);
            Binding.shadow(next, "block", T.record({ super: T.string }));
            body(n.body, next);
            unknown("Block inheritance requires project checking", n.span);
            break;
          }
          case "Layout":
            if (n.template) infer(n.template, env);
            for (const value of Object.values(n.args)) infer(value, env);
            body(n.body, env);
            unknown("Layout contract has not been checked", n.span);
            break;
          case "Partial":
            infer(n.template, env);
            for (const e of Object.values(n.args)) infer(e, env);
            if (n.with) infer(n.with.value, env);
            if (n.for) infer(n.for.value, env);
            unknown("Partial contract has not been checked", n.span);
            break;
          case "CustomTag": {
            const custom = tags?.tags.get(n.name);
            if (!custom?.check) {
              unknown(`Custom tag '${n.name}' has no type checker`, n.span);
              break;
            }
            const parsedArgs = custom.rawArgsOnly
              ? undefined
              : parseTagArgs(n.rawArgs, n.argsSpan, document.groupedExpressions);
            const argList = parsedArgs?.positional ?? [];
            const namedArgs: Readonly<Record<string, Expression>> =
              parsedArgs?.named ?? Object.create(null);
            let bodyChecked = false;
            const checkBody = (locals?: Readonly<Record<string, T.Type>>) => {
              if (!n.body) return;
              bodyChecked = true;
              const useLocal = custom.metadata?.scope === "local" || locals !== undefined;
              const bodyEnv = useLocal ? Binding.fork(env) : env;
              if (locals) {
                for (const [k, t] of Object.entries(locals)) {
                  bodyEnv.locals.set(k, t);
                  invalidate(bodyEnv, k);
                }
              }
              const res = body(n.body, bodyEnv);
              absorb(res);
              if (useLocal && res.normal) {
                for (const [k, v] of res.normal.values) {
                  if (!T.equals(v, env.values.get(k))) invalidate(env, k);
                  env.values.set(k, v);
                }
              }
            };
            custom.check({
              node: n,
              args: argList,
              named: namedArgs,
              mode: strict ? "strict" : "compatibility",
              infer: (expr, guard = false) => {
                if (typeof expr === "string") {
                  try {
                    return infer(
                      embeddedExpression(expr, n.argsSpan, document.groupedExpressions),
                      env,
                      guard,
                    );
                  } catch (error) {
                    if (!(error instanceof ParseError)) throw error;
                    return unknown(`Invalid custom tag expression: ${error.message}`, n.argsSpan);
                  }
                }
                return infer(expr, env, guard);
              },
              lookup: (name) =>
                env.locals.get(`@${name}`) ?? Binding.read(env, name) ?? contractRoot(name),
              set: (name, type) => {
                env.values.set(name, type);
                invalidate(env, name);
              },
              checkBody,
              report: (code, message, at = n.span, severity = "error") =>
                report(code, message, at, severity),
              markUnknown: (reason, at = n.span) => {
                unknown(reason, at);
              },
            });
            if (n.body && !bodyChecked) {
              checkBody();
            }
            break;
          }
          default:
            unknown("Opaque custom tag", (n as Node).span);
        }
      }
      return { normal: env, breaks, continues };
    };
    body(document.body, Binding.make());
    const sorted = [...new Map(diagnostics.map((d) => [diagnosticKey(d), d])).values()].sort(
      (a, b) =>
        a.span.sourceId.localeCompare(b.span.sourceId) ||
        a.span.start - b.span.start ||
        a.span.end - b.span.end ||
        a.code.localeCompare(b.code) ||
        a.message.localeCompare(b.message),
    );
    return {
      passed: !sorted.some((d) => d.severity === "error") && (!strict || reasons.size === 0),
      diagnostics: sorted,
      coverage: reasons.size ? "partial" : "complete",
      coverageReasons: [...reasons].sort(),
      expressionTypes,
    };
  }).pipe(Effect.withSpan("liquid.check"));

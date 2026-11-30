import { type Clock, Context, Effect, Layer, Option, Stream } from "effect";
import type { Document, Expression, Node } from "./Ast.js";
import { registry as builtins } from "./Builtins.js";
import { type DateOptions, DEFAULT_DATE_FORMAT, dateOptionsRef } from "./DateFilters.js";
import {
  BuiltinFilterError,
  FilterFailure,
  LoadError,
  ParseError,
  RenderError,
  TagFailure,
} from "./Diagnostic.js";
import { embeddedExpression } from "./EmbeddedExpression.js";
import type { FilterCallContext, Registry } from "./Filter.js";
import type { DelimiterOptions, WhitespaceOptions } from "./Lexer.js";
import { parse } from "./Parser.js";
import type { Source, Span } from "./Source.js";
import {
  empty as emptyTags,
  parseTagArgs,
  type TagEvalError,
  type TagRegistry,
  type TagRuntimeError,
} from "./Tag.js";
import { type TemplateCache, TemplateCacheService, TemplateLoader } from "./TemplateLoader.js";
import {
  blank,
  empty,
  isArray,
  lookup,
  normalize,
  stringify,
  truthy,
  type Value,
} from "./Value.js";
export interface Config {
  readonly strictVariables: boolean;
  readonly strictFilters: boolean;
  readonly dynamicPartials: boolean;
  readonly jekyllWhere: boolean;
  readonly jsTruthy: boolean;
  readonly lenientIf: boolean;
  readonly orderedFilterParameters: boolean;
  readonly outputEscape: "escape" | "json" | undefined;
  readonly dateFormat: string;
  readonly locale: string | undefined;
  readonly preserveTimezones: boolean;
  readonly timezoneOffset: number | string | undefined;
  readonly maxSteps: number;
  readonly maxIterations: number;
  readonly maxOutputBytes: number;
  readonly maxCaptureBytes: number | undefined;
  readonly maxDepth: number;
  readonly maxRenderMs: number | undefined;
  readonly maxMemory: number | undefined;
  readonly globals: Readonly<Record<string, Value>>;
}
export const defaults: Config = {
  strictVariables: false,
  strictFilters: true,
  dynamicPartials: true,
  jekyllWhere: false,
  jsTruthy: false,
  lenientIf: false,
  orderedFilterParameters: false,
  outputEscape: undefined,
  dateFormat: DEFAULT_DATE_FORMAT,
  locale: undefined,
  preserveTimezones: false,
  timezoneOffset: undefined,
  maxSteps: 1_000_000,
  maxIterations: 100_000,
  maxOutputBytes: 10_000_000,
  maxCaptureBytes: undefined,
  maxDepth: 64,
  maxRenderMs: undefined,
  maxMemory: undefined,
  globals: {},
};
export class RenderConfig extends Context.Tag("effect-liquid/RenderConfig")<
  RenderConfig,
  Config
>() {}
export const layer = (config: Partial<Config> = {}) =>
  Layer.succeed(RenderConfig, { ...defaults, ...config });
interface State {
  whitespace: WhitespaceOptions;
  delimiters: DelimiterOptions;
  groupedExpressions: boolean;
  scopes: Record<string, Value>[];
  cycles: Map<string, number>;
  continuations: Map<string, number>;
  steps: number;
  iterations: number;
  outputBytes: number;
  bufferedBytes: number;
  bufferingDepth: number;
  memoryAlloc: number;
  clock: Clock.Clock;
  deadline: number | undefined;
  cache: TemplateCache | undefined;
  control: "break" | "continue" | undefined;
  depth: number;
  filterDepth: number;
  lenientDepth: number;
  layoutStore: boolean;
  layoutBlocks: Map<string, readonly Node[]>;
  config: Config;
}
type Failure<EF, ET = never> =
  | RenderError
  | ParseError
  | LoadError
  | FilterFailure<EF | BuiltinFilterError>
  | TagFailure<ET>;

function isTagRuntimeError(error: unknown): error is TagRuntimeError {
  return (
    error instanceof RenderError ||
    error instanceof ParseError ||
    error instanceof LoadError ||
    error instanceof FilterFailure ||
    error instanceof TagFailure
  );
}

function locallyDateOptions<A, E, R>(
  stream: Stream.Stream<A, E, R>,
  options: DateOptions,
): Stream.Stream<A, E, R> {
  return Stream.fromPull(
    Stream.toPull(stream).pipe(
      Effect.locally(dateOptionsRef, options),
      Effect.map((pull) => Effect.locally(pull, dateOptionsRef, options)),
    ),
  );
}

function parseLoadedSource<EF, RF, ET, RT>(
  source: Source,
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<Document, ParseError> {
  const parseOptions = {
    ...state.whitespace,
    ...state.delimiters,
    groupedExpressions: state.groupedExpressions,
    tags,
  };
  return state.cache
    ? state.cache.getOrParse(source, parseOptions, registry)
    : parse(source, parseOptions);
}

function snapshotScope(state: State): Record<string, Value> {
  const out: Record<string, Value> = Object.create(null);
  for (const frame of state.scopes) {
    for (const key of Object.keys(frame)) {
      out[key] = frame[key]!;
    }
  }
  return out;
}
function tick(state: State, at: Span): Effect.Effect<void, RenderError> {
  if (++state.steps > state.config.maxSteps)
    return Effect.fail(
      new RenderError({ code: "ResourceLimitExceeded", message: "Work limit exceeded", span: at }),
    );
  if (state.deadline !== undefined && state.clock.unsafeCurrentTimeMillis() > state.deadline)
    return Effect.fail(
      new RenderError({
        code: "ResourceLimitExceeded",
        message: "Render time limit exceeded",
        span: at,
      }),
    );
  return state.steps % 256 === 0 ? Effect.yieldNow() : Effect.void;
}
function alloc(state: State, count: number, at: Span): Effect.Effect<void, RenderError> {
  if (state.config.maxMemory === undefined || count <= 0) return Effect.void;
  state.memoryAlloc += count;
  if (state.memoryAlloc > state.config.maxMemory)
    return Effect.fail(
      new RenderError({
        code: "ResourceLimitExceeded",
        message: "Memory limit exceeded",
        span: at,
      }),
    );
  return Effect.void;
}
function get(state: State, name: string): Value | undefined {
  for (let i = state.scopes.length - 1; i >= 0; i--) {
    const value = Object.getOwnPropertyDescriptor(state.scopes[i]!, name)?.value as
      | Value
      | undefined;
    if (value !== undefined) return value;
  }
  return undefined;
}
function enumerable(value: Value | undefined): readonly Value[] {
  if (isArray(value)) return value;
  if (typeof value === "string") return value ? [value] : [];
  if (value && typeof value === "object")
    return Object.entries(value).map(([key, item]) => [key, item]);
  return [];
}
function loopInfo(index: number, length: number, name?: string): Record<string, Value> {
  return {
    ...(name === undefined ? {} : { name }),
    index: index + 1,
    index0: index,
    rindex: length - index,
    rindex0: length - index - 1,
    first: index === 0,
    last: index === length - 1,
    length,
  };
}
function isTruthy(state: State, value: Value | undefined): boolean {
  return state.config.jsTruthy ? Boolean(value) : truthy(value);
}
function equal(a: Value | undefined, b: Value | undefined): boolean {
  if (a == null && b == null) return true;
  if (isArray(a) && isArray(b)) return a.length === b.length && a.every((v, i) => equal(v, b[i]));
  return a === b;
}
function evaluateLenient<E, R>(
  expression: Expression,
  state: State,
  registry: Registry<E, R>,
): Effect.Effect<Value | undefined, RenderError | FilterFailure<E | BuiltinFilterError>, R> {
  return Effect.gen(function* () {
    state.lenientDepth++;
    return yield* evaluate(expression, state, registry).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          state.lenientDepth--;
        }),
      ),
    );
  });
}
function evaluate<E, R>(
  expression: Expression,
  state: State,
  registry: Registry<E, R>,
): Effect.Effect<Value | undefined, RenderError | FilterFailure<E | BuiltinFilterError>, R> {
  return Effect.gen(function* () {
    yield* tick(state, expression.span);
    switch (expression._tag) {
      case "Literal":
        return expression.value;
      case "Special":
        return null;
      case "Access": {
        let value = yield* evaluate(expression.receiver, state, registry);
        for (const segment of expression.segments)
          value = lookup(value, yield* evaluate(segment, state, registry));
        return value;
      }
      case "Lookup": {
        let value = get(state, expression.root);
        for (const segment of expression.segments)
          value = lookup(value, yield* evaluate(segment, state, registry));
        if (value === undefined && state.config.strictVariables && state.lenientDepth === 0)
          return yield* Effect.fail(
            new RenderError({
              code: "MissingVariable",
              message: `Missing variable: ${expression.root}`,
              span: expression.span,
            }),
          );
        return value;
      }
      case "SelfLookup": {
        const [first, ...rest] = expression.segments;
        let value = get(state, stringify(yield* evaluate(first!, state, registry)));
        for (const segment of rest)
          value = lookup(value, yield* evaluate(segment, state, registry));
        if (value === undefined && state.config.strictVariables && state.lenientDepth === 0)
          return yield* Effect.fail(
            new RenderError({
              code: "MissingVariable",
              message: "Missing variable: context lookup",
              span: expression.span,
            }),
          );
        return value;
      }
      case "Not":
        return !isTruthy(state, yield* evaluate(expression.value, state, registry));
      case "Range": {
        const from = Number(yield* evaluate(expression.from, state, registry));
        const to = Number(yield* evaluate(expression.to, state, registry));
        if (Number.isNaN(from) || Number.isNaN(to)) return [];
        const length = Math.max(0, Math.ceil(to + 1 - from));
        if (!Number.isFinite(length) || length > state.config.maxIterations)
          return yield* Effect.fail(
            new RenderError({
              code: "ResourceLimitExceeded",
              message: "Range limit exceeded",
              span: expression.span,
            }),
          );
        yield* alloc(state, length, expression.span);
        return Array.from({ length }, (_, i) => from + i);
      }
      case "Binary": {
        const left = yield* evaluate(expression.left, state, registry);
        if (expression.operator === "and")
          return (
            isTruthy(state, left) &&
            isTruthy(state, yield* evaluate(expression.right, state, registry))
          );
        if (expression.operator === "or")
          return (
            isTruthy(state, left) ||
            isTruthy(state, yield* evaluate(expression.right, state, registry))
          );
        const right = yield* evaluate(expression.right, state, registry);
        const eq =
          expression.left._tag === "Special" && expression.right._tag === "Special"
            ? false
            : expression.right._tag === "Special"
              ? expression.right.value === "empty"
                ? empty(left)
                : blank(left)
              : expression.left._tag === "Special"
                ? expression.left.value === "empty"
                  ? empty(right)
                  : blank(right)
                : equal(left, right);
        switch (expression.operator) {
          case "==":
            return eq;
          case "!=":
            return !eq;
          case "contains":
            return typeof left === "string"
              ? left.includes(stringify(right))
              : isArray(left) && left.some((x) => equal(x, right));
          case ">":
            return left != null && right != null && left > right;
          case "<":
            return left != null && right != null && left < right;
          case ">=":
            return left != null && right != null && left >= right;
          case "<=":
            return left != null && right != null && left <= right;
          default:
            return false;
        }
      }
      case "Filter": {
        const rawInput = yield* state.config.lenientIf && expression.name === "default"
          ? evaluateLenient(expression.input, state, registry)
          : evaluate(expression.input, state, registry);
        const input = rawInput ?? null;
        const args: Value[] = [];
        const missingArguments: boolean[] = [];
        const specialArguments: ("empty" | "blank" | undefined)[] = [];
        for (const arg of expression.args) {
          const value = yield* evaluate(arg, state, registry);
          args.push(value ?? null);
          missingArguments.push(value === undefined);
          specialArguments.push(arg._tag === "Special" ? arg.value : undefined);
        }
        const named: Record<string, Value> = Object.create(null);
        for (const [key, arg] of Object.entries(expression.named))
          named[key] = (yield* evaluate(arg, state, registry)) ?? null;
        const filter = registry.filters.get(expression.name);
        if (
          ["json", "jsonify", "inspect"].includes(expression.name) &&
          rawInput === undefined &&
          filter === builtins.filters.get(expression.name)
        )
          return undefined;
        if (!filter) {
          if (!state.config.strictFilters) return input;
          return yield* Effect.fail(
            new RenderError({
              code: "UnknownFilter",
              message: `Unknown filter: ${expression.name}`,
              span: expression.span,
            }),
          );
        }
        if ("expression" in filter) {
          if (state.filterDepth >= state.config.maxDepth)
            return yield* Effect.fail(
              new RenderError({
                code: "ResourceLimitExceeded",
                message: "Expression filter nesting limit exceeded",
                span: expression.span,
              }),
            );
          const predicateText = stringify(args[1]);
          state.steps += predicateText.length;
          yield* tick(state, expression.span);
          const predicate = yield* Effect.try({
            try: () =>
              embeddedExpression(
                predicateText,
                expression.args[1]?.span ?? expression.span,
                state.groupedExpressions,
              ),
            catch: (cause) => {
              if (cause instanceof ParseError)
                return new FilterFailure({
                  name: expression.name,
                  cause: new BuiltinFilterError({ message: cause.message }),
                  span: expression.span,
                });
              throw cause;
            },
          });
          const alias = stringify(args[0]);
          const values =
            filter.expression === "group_by"
              ? enumerable(input)
              : input === null
                ? []
                : isArray(input)
                  ? input
                  : [input];
          const result: Value[] = [];
          const groups = new Map<Value | undefined, Value[]>();
          state.filterDepth++;
          return yield* Effect.gen(function* () {
            for (let index = 0; index < values.length; index++) {
              if (++state.iterations > state.config.maxIterations)
                return yield* Effect.fail(
                  new RenderError({
                    code: "ResourceLimitExceeded",
                    message: "Iteration limit exceeded",
                    span: expression.span,
                  }),
                );
              state.scopes.push({ [alias]: values[index]! });
              const selected = yield* evaluate(predicate, state, registry).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    state.scopes.pop();
                  }),
                ),
              );
              if (filter.expression === "group_by") {
                const bucket = groups.get(selected);
                if (bucket) bucket.push(values[index]!);
                else groups.set(selected, [values[index]!]);
              } else if (filter.expression === "where" || filter.expression === "reject") {
                if (selected === (filter.expression === "where")) result.push(values[index]!);
              } else if (selected) {
                return filter.expression === "has"
                  ? true
                  : filter.expression === "find_index"
                    ? index
                    : values[index];
              }
            }
            if (filter.expression === "group_by")
              return [...groups].map(([name, items]) => ({
                ...(name !== undefined ? { name } : {}),
                items,
              }));
            if (filter.expression === "where" || filter.expression === "reject") return result;
            return filter.expression === "has" ? false : undefined;
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                state.filterDepth--;
              }),
            ),
          );
        }
        let cachedScope: Record<string, Value> | undefined;
        const filterContext: FilterCallContext = {
          missingArguments,
          specialArguments,
          jekyllWhere: state.config.jekyllWhere,
          jsTruthy: state.config.jsTruthy,
          get: (name: string) => get(state, name),
          get scope(): Readonly<Record<string, Value>> {
            cachedScope ??= snapshotScope(state);
            return cachedScope;
          },
        };
        const result = yield* filter
          .run(input, args, named, filterContext)
          .pipe(
            Effect.mapError(
              (cause) => new FilterFailure({ name: expression.name, cause, span: expression.span }),
            ),
          );
        if (result === undefined) return undefined;
        const normalized = yield* normalize(result, expression.span);
        if (isArray(normalized)) yield* alloc(state, normalized.length, expression.span);
        else if (typeof normalized === "string")
          yield* alloc(state, normalized.length, expression.span);
        return normalized;
      }
    }
  });
}
function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
function collectBounded<EF, RF, ET, RT>(
  stream: Stream.Stream<string, Failure<EF, ET>, RF | RT | TemplateLoader>,
  state: State,
  span: Span,
  kind: "capture" | "layout",
): Effect.Effect<string, Failure<EF, ET>, RF | RT | TemplateLoader> {
  const maxBytes = state.config.maxCaptureBytes ?? state.config.maxOutputBytes;
  return Effect.suspend(() => {
    const parts: string[] = [];
    state.bufferingDepth++;
    return Stream.runForEach(stream, (chunk) =>
      Effect.gen(function* () {
        const chunkBytes = utf8ByteLength(chunk);
        if (state.bufferedBytes + chunkBytes > maxBytes) {
          return yield* Effect.fail(
            new RenderError({
              code: "ResourceLimitExceeded",
              message:
                kind === "capture"
                  ? "Capture buffer limit exceeded"
                  : "Layout buffer limit exceeded",
              span,
            }),
          );
        }
        state.bufferedBytes += chunkBytes;
        yield* alloc(state, chunk.length, span);
        parts.push(chunk);
      }),
    ).pipe(
      Effect.map(() => parts.join("")),
      Effect.ensuring(
        Effect.sync(() => {
          state.bufferingDepth--;
        }),
      ),
    );
  });
}
function resolveTemplateName<EF, RF, ET, RT>(
  template: Expression,
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
  span: Span,
): Effect.Effect<string, Failure<EF, ET>, RF | RT | TemplateLoader> {
  return Effect.gen(function* () {
    if (!state.config.dynamicPartials) {
      if (template._tag === "Literal") return stringify(template.value);
      if (template._tag === "Lookup") {
        let staticName = template.root;
        for (const segment of template.segments) {
          if (segment._tag === "Literal" && typeof segment.value === "string")
            staticName += `.${segment.value}`;
        }
        return staticName;
      }
    }
    let name = stringify(yield* evaluate(template, state, registry));
    const outputLeft = state.delimiters.outputDelimiterLeft ?? "{{";
    const tagLeft = state.delimiters.tagDelimiterLeft ?? "{%";
    if (
      state.config.dynamicPartials &&
      template._tag === "Literal" &&
      typeof template.value === "string" &&
      (name.includes(outputLeft) || name.includes(tagLeft))
    ) {
      const nameDocument = yield* parse(name, {
        ...state.whitespace,
        ...state.delimiters,
        groupedExpressions: state.groupedExpressions,
        tags,
      });
      name = yield* collectBounded(
        nodes(nameDocument.body, state, registry, tags),
        state,
        span,
        "capture",
      );
    }
    return name;
  });
}
function nodes<EF, RF, ET, RT>(
  body: readonly Node[],
  state: State,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
  allowInterruptedFirst = false,
): Stream.Stream<string, Failure<EF, ET>, RF | RT | TemplateLoader> {
  return Stream.unfold(0, (index) =>
    index < body.length ? Option.some([index, index + 1] as const) : Option.none(),
  ).pipe(
    Stream.flatMap((index) => {
      const node = body[index]!;
      return Stream.suspend(() =>
        state.control && !(allowInterruptedFirst && index === 0)
          ? Stream.empty
          : Stream.unwrap(
              Effect.gen(function* () {
                yield* tick(state, node.span);
                const ev = (e: Expression) => evaluate(e, state, registry);
                const output = (text: string) =>
                  Stream.fromEffect(
                    Effect.gen(function* () {
                      if (state.bufferingDepth === 0) {
                        const bytes = utf8ByteLength(text);
                        if (state.outputBytes + bytes > state.config.maxOutputBytes)
                          return yield* Effect.fail(
                            new RenderError({
                              code: "ResourceLimitExceeded",
                              message: "Output limit exceeded",
                              span: node.span,
                            }),
                          );
                        state.outputBytes += bytes;
                        yield* alloc(state, text.length, node.span);
                      }
                      return text;
                    }),
                  );
                switch (node._tag) {
                  case "Text":
                    return output(node.value);
                  case "Output": {
                    const value = yield* ev(node.expression);
                    if (
                      !state.config.outputEscape ||
                      (node.expression._tag === "Filter" && node.expression.name === "raw")
                    )
                      return output(stringify(value));
                    const escaped =
                      state.config.outputEscape === "json"
                        ? (JSON.stringify(value) ?? "")
                        : stringify(value).replace(
                            /[&<>"']/g,
                            (character) =>
                              ({
                                "&": "&amp;",
                                "<": "&lt;",
                                ">": "&gt;",
                                '"': "&#34;",
                                "'": "&#39;",
                              })[character]!,
                          );
                    return output(escaped);
                  }
                  case "Counter": {
                    const environment = state.scopes[1]!;
                    const previous = Object.getOwnPropertyDescriptor(environment, node.name)?.value;
                    const current = typeof previous === "number" ? previous : 0;
                    environment[node.name] = current + node.direction;
                    return output(String(node.direction === 1 ? current : current - 1));
                  }
                  case "Cycle": {
                    const group = node.group ? yield* ev(node.group) : undefined;
                    const key = JSON.stringify([String(group), node.key]);
                    const index = state.cycles.get(key) ?? 0;
                    state.cycles.set(key, (index + 1) % node.values.length);
                    return output(stringify(yield* ev(node.values[index]!)));
                  }
                  case "Assign":
                    state.scopes[2]![node.name] = (yield* ev(node.expression)) ?? null;
                    return Stream.empty;
                  case "Capture": {
                    const value = yield* collectBounded(
                      nodes(node.body, state, registry, tags),
                      state,
                      node.span,
                      "capture",
                    );
                    state.scopes[2]![node.name] = value;
                    return Stream.empty;
                  }
                  case "Break":
                    state.control = "break";
                    return Stream.empty;
                  case "Continue":
                    state.control = "continue";
                    return Stream.empty;
                  case "If": {
                    for (const branch of node.branches)
                      if (
                        isTruthy(
                          state,
                          yield* state.config.lenientIf
                            ? evaluateLenient(branch.condition, state, registry)
                            : ev(branch.condition),
                        )
                      )
                        return nodes(branch.body, state, registry, tags);
                    return nodes(node.otherwise, state, registry, tags);
                  }
                  case "Case": {
                    const value =
                      node.expression._tag === "Special" ? "" : yield* ev(node.expression);
                    let branchHit = false;
                    const branches = Stream.unfold(0, (index) =>
                      index < node.branches.length
                        ? Option.some([index, index + 1] as const)
                        : Option.none(),
                    ).pipe(
                      Stream.flatMap((index) => {
                        const branch = node.branches[index]!;
                        return Stream.unwrap(
                          Effect.gen(function* () {
                            for (const test of branch.values) {
                              const matched =
                                test._tag === "Special"
                                  ? test.value === "blank"
                                    ? blank(value)
                                    : empty(value)
                                  : equal(value, yield* ev(test));
                              if (matched) {
                                branchHit = true;
                                return nodes(branch.body, state, registry, tags);
                              }
                            }
                            return Stream.empty;
                          }),
                        );
                      }),
                    );
                    return Stream.concat(
                      branches,
                      Stream.suspend(() =>
                        branchHit ? Stream.empty : nodes(node.otherwise, state, registry, tags),
                      ),
                    );
                  }
                  case "For":
                  case "TableRow": {
                    const collection = yield* ev(node.collection);
                    let values = enumerable(collection);
                    if (node._tag === "For" && !values.length)
                      return nodes(node.otherwise, state, registry, tags);
                    const rawOffset =
                      node._tag === "For" && node.offsetContinue
                        ? (state.continuations.get(node.key) ?? 0)
                        : node.offset
                          ? yield* ev(node.offset)
                          : 0;
                    const offset = rawOffset === undefined ? 0 : Number(rawOffset);
                    const rawLimit = node.limit ? yield* ev(node.limit) : undefined;
                    const limit = rawLimit === undefined ? values.length : Number(rawLimit);
                    if (
                      node._tag === "For" &&
                      state.config.orderedFilterParameters &&
                      node.modifierOrder
                    ) {
                      for (const mod of node.modifierOrder) {
                        if (mod === "offset") values = values.slice(offset);
                        else if (mod === "limit") values = values.slice(0, limit);
                        else if (mod === "reversed") values = [...values].reverse();
                      }
                      state.continuations.set(node.key, offset + values.length);
                    } else {
                      values =
                        node._tag === "For"
                          ? values.slice(offset).slice(0, limit)
                          : values.slice(offset, offset + limit);
                      if (node._tag === "For")
                        state.continuations.set(node.key, offset + values.length);
                      if (node._tag === "For" && node.reversed) values = [...values].reverse();
                    }
                    const rawCols =
                      node._tag === "TableRow" && node.cols
                        ? Number(stringify(yield* ev(node.cols)))
                        : Number.NaN;
                    const cols =
                      Number.isFinite(rawCols) && rawCols >= 1
                        ? Math.floor(rawCols)
                        : values.length;
                    if (!values.length) return Stream.empty;
                    let stopped = false;
                    return Stream.unfold(0, (index) =>
                      index < values.length && !stopped
                        ? Option.some([index, index + 1] as const)
                        : Option.none(),
                    ).pipe(
                      Stream.flatMap((index) =>
                        Stream.unwrapScoped(
                          Effect.gen(function* () {
                            if (stopped) return Stream.empty;
                            if (++state.iterations > state.config.maxIterations)
                              return yield* Effect.fail(
                                new RenderError({
                                  code: "ResourceLimitExceeded",
                                  message: "Iteration limit exceeded",
                                  span: node.span,
                                }),
                              );
                            const value = values[index]!;
                            yield* Effect.acquireRelease(
                              Effect.sync(() => {
                                state.scopes.push({
                                  [node.name]: value,
                                  [node._tag === "TableRow" ? "tablerowloop" : "forloop"]: {
                                    ...loopInfo(index, values.length, node.loopName),
                                    ...(node._tag === "TableRow"
                                      ? {
                                          row: Math.floor(index / cols) + 1,
                                          col: (index % cols) + 1,
                                          col0: index % cols,
                                          col_first: index % cols === 0,
                                          col_last: (index % cols) + 1 === cols,
                                        }
                                      : {}),
                                  },
                                });
                              }),
                              () =>
                                Effect.sync(() => {
                                  state.scopes.pop();
                                  if (node._tag === "For" && state.control === "break")
                                    stopped = true;
                                  if (node._tag === "For") state.control = undefined;
                                }),
                            );
                            let content = nodes(
                              node.body,
                              state,
                              registry,
                              tags,
                              node._tag === "TableRow",
                            );
                            if (node._tag === "TableRow") {
                              const prefix =
                                (index % cols === 0
                                  ? `<tr class="row${Math.floor(index / cols) + 1}">`
                                  : "") + `<td class="col${(index % cols) + 1}">`;
                              const suffix =
                                "</td>" +
                                ((index + 1) % cols === 0 || index === values.length - 1
                                  ? "</tr>"
                                  : "");
                              content = Stream.concat(
                                Stream.concat(output(prefix), content),
                                output(suffix),
                              );
                            }
                            return content;
                          }),
                        ),
                      ),
                    );
                  }
                  case "Block": {
                    if (state.layoutStore) {
                      state.layoutBlocks.set(node.name, node.body);
                      return Stream.empty;
                    }
                    const override = state.layoutBlocks.get(node.name);
                    if (!override) return nodes(node.body, state, registry, tags);
                    const parent = yield* collectBounded(
                      nodes(node.body, state, registry, tags),
                      state,
                      node.span,
                      "layout",
                    );
                    state.scopes.push({ block: { super: parent } });
                    return nodes(override, state, registry, tags).pipe(
                      Stream.ensuring(
                        Effect.sync(() => {
                          state.scopes.pop();
                        }),
                      ),
                    );
                  }
                  case "Layout": {
                    if (!node.template) return nodes(node.body, state, registry, tags);
                    if (state.depth >= state.config.maxDepth)
                      return Stream.fail(
                        new RenderError({
                          code: "ResourceLimitExceeded",
                          message: "Template recursion limit exceeded",
                          span: node.span,
                        }),
                      );
                    const name = yield* resolveTemplateName(
                      node.template,
                      state,
                      registry,
                      tags,
                      node.span,
                    );
                    const previousStore = state.layoutStore;
                    const previousBlocks = state.layoutBlocks;
                    state.layoutStore = true;
                    state.layoutBlocks = new Map();
                    const html = yield* collectBounded(
                      nodes(node.body, state, registry, tags),
                      state,
                      node.span,
                      "layout",
                    ).pipe(
                      Effect.onError(() =>
                        Effect.sync(() => {
                          state.layoutBlocks = previousBlocks;
                        }),
                      ),
                      Effect.ensuring(
                        Effect.sync(() => {
                          state.layoutStore = previousStore;
                        }),
                      ),
                    );
                    const blocks = state.layoutBlocks;
                    if (!blocks.has(""))
                      blocks.set("", [{ _tag: "Text", value: html, span: node.span }]);
                    for (const [key, value] of previousBlocks) blocks.set(key, value);
                    state.layoutBlocks = blocks;
                    const args: Record<string, Value> = Object.create(null);
                    for (const [key, value] of Object.entries(node.args))
                      args[key] = (yield* ev(value)) ?? null;
                    const loader = yield* TemplateLoader;
                    const source = yield* loader.load(name, node.span.sourceId, "layout");
                    const document = yield* parseLoadedSource(source, state, registry, tags);
                    state.scopes.push(args);
                    state.depth++;
                    return nodes(document.body, state, registry, tags).pipe(
                      Stream.ensuring(
                        Effect.sync(() => {
                          state.scopes.pop();
                          state.depth--;
                          state.layoutStore = previousStore;
                          state.layoutBlocks = previousBlocks;
                        }),
                      ),
                    );
                  }
                  case "Partial": {
                    if (state.depth >= state.config.maxDepth)
                      return Stream.fail(
                        new RenderError({
                          code: "ResourceLimitExceeded",
                          message: "Template recursion limit exceeded",
                          span: node.span,
                        }),
                      );
                    const name = yield* resolveTemplateName(
                      node.template,
                      state,
                      registry,
                      tags,
                      node.span,
                    );
                    const args: Record<string, Value> = Object.create(null);
                    for (const [key, value] of Object.entries(node.args))
                      args[key] = (yield* ev(value)) ?? null;
                    if (node.with)
                      args[node.with.alias ?? name] = (yield* ev(node.with.value)) ?? null;
                    let items: readonly Value[];
                    if (node.for) {
                      const forValue = yield* ev(node.for.value);
                      items =
                        node.mode === "include"
                          ? isArray(forValue)
                            ? forValue
                            : forValue === undefined || forValue === null
                              ? []
                              : [forValue]
                          : enumerable(forValue);
                    } else items = [null];
                    if (!items.length) return Stream.empty;
                    const loader = yield* TemplateLoader;
                    const source = yield* loader.load(name, node.span.sourceId, node.mode);
                    const document = yield* parseLoadedSource(source, state, registry, tags);
                    const old = state.scopes;
                    const oldCycles = state.cycles;
                    const oldContinuations = state.continuations;
                    const oldControl = state.control;
                    state.scopes =
                      node.mode === "render"
                        ? [old[0]!, Object.create(null), args]
                        : [...old, args];
                    if (node.mode === "render") {
                      state.cycles = new Map();
                      state.continuations = new Map();
                    }
                    state.depth++;
                    return Stream.unfold(0, (index) =>
                      index < items.length
                        ? Option.some([index, index + 1] as const)
                        : Option.none(),
                    ).pipe(
                      Stream.flatMap((index) =>
                        Stream.suspend(() => {
                          if (node.mode === "include" && state.control) return Stream.empty;
                          const value = items[index]!;
                          if (node.for) {
                            if (++state.iterations > state.config.maxIterations)
                              return Stream.fail(
                                new RenderError({
                                  code: "ResourceLimitExceeded",
                                  message: "Iteration limit exceeded",
                                  span: node.span,
                                }),
                              );
                            // For render, the pinned oracle binds an omitted for-alias to the literal key "undefined".
                            const alias =
                              node.for.alias ?? (node.mode === "include" ? name : "undefined");
                            args[alias] = value;
                            if (node.mode === "render")
                              args.forloop = loopInfo(index, items.length);
                          }
                          return nodes(document.body, state, registry, tags);
                        }),
                      ),
                      Stream.ensuring(
                        Effect.sync(() => {
                          state.scopes = old;
                          state.cycles = oldCycles;
                          state.continuations = oldContinuations;
                          if (node.mode === "render") state.control = oldControl;
                          state.depth--;
                        }),
                      ),
                    );
                  }
                  case "CustomTag": {
                    const tag = tags.tags.get(node.name);
                    if (!tag)
                      return Stream.fail(
                        new RenderError({
                          code: "UnknownTag",
                          message: `Unknown tag: ${node.name}`,
                          span: node.span,
                        }),
                      );
                    if (tag.kind !== node.kind)
                      return Stream.fail(
                        new RenderError({
                          code: "InvalidOperation",
                          message: `Tag '${node.name}' expected ${tag.kind} syntax`,
                          span: node.span,
                        }),
                      );
                    const parsed = tag.rawArgsOnly
                      ? undefined
                      : parseTagArgs(node.rawArgs, node.argsSpan, state.groupedExpressions);
                    const args: Value[] = [];
                    const named: Record<string, Value> = Object.create(null);
                    if (parsed) {
                      for (const expr of parsed.positional) {
                        args.push((yield* ev(expr)) ?? null);
                      }
                      for (const [key, expr] of Object.entries(parsed.named)) {
                        named[key] = (yield* ev(expr)) ?? null;
                      }
                    }
                    const capturedContext = yield* Effect.context<RF | RT | TemplateLoader>();
                    const evaluateExpr = (
                      expr: string | Expression,
                    ): Effect.Effect<Value | undefined, TagEvalError> =>
                      Effect.suspend(() => {
                        if (typeof expr === "string") {
                          return Effect.try({
                            try: () =>
                              embeddedExpression(expr, node.argsSpan, state.groupedExpressions),
                            catch: (error) => {
                              if (error instanceof ParseError) return error;
                              throw error;
                            },
                          }).pipe(
                            Effect.flatMap((astExpr) =>
                              evaluate(astExpr, state, registry).pipe(
                                Effect.provide(capturedContext),
                              ),
                            ),
                          );
                        }
                        return evaluate(expr, state, registry).pipe(
                          Effect.provide(capturedContext),
                        );
                      });
                    const baseCtx = {
                      name: node.name,
                      rawArgs: node.rawArgs,
                      args,
                      named,
                      span: node.span,
                      argsSpan: node.argsSpan,
                      scope: snapshotScope(state),
                      get: (key: string) => get(state, key),
                      set: (key: string, value: Value) => {
                        state.scopes[2]![key] = value;
                      },
                      evaluate: evaluateExpr,
                      config: state.config,
                    };
                    const runEffect =
                      tag.kind === "inline"
                        ? tag.run({ ...baseCtx, kind: "inline" })
                        : tag.run({
                            ...baseCtx,
                            kind: "block",
                            body: node.body ?? [],
                            renderBody: (
                              locals?: Readonly<Record<string, Value>>,
                            ): Effect.Effect<string, TagRuntimeError> =>
                              Effect.suspend(() => {
                                if (locals) state.scopes.push({ ...locals });
                                return collectBounded(
                                  nodes(node.body ?? [], state, registry, tags),
                                  state,
                                  node.span,
                                  "capture",
                                ).pipe(
                                  Effect.provide(capturedContext),
                                  Effect.ensuring(
                                    Effect.sync(() => {
                                      if (locals) state.scopes.pop();
                                    }),
                                  ),
                                );
                              }),
                          });
                    const result = yield* runEffect.pipe(
                      Effect.mapError(
                        (error): Failure<EF, ET> =>
                          isTagRuntimeError(error)
                            ? (error as Failure<EF, ET>)
                            : new TagFailure({
                                name: node.name,
                                cause: error as ET,
                                span: node.span,
                              }),
                      ),
                    );
                    if (typeof result === "string" && result.length > 0) {
                      return output(result);
                    }
                    return Stream.empty;
                  }
                }
              }),
            ),
      );
    }),
  );
}
export function renderStream(
  document: Document,
  context?: unknown,
): Stream.Stream<string, Failure<never>, RenderConfig | TemplateLoader>;
export function renderStream<EF, RF>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
): Stream.Stream<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
export function renderStream<ET, RT>(
  document: Document,
  context: unknown,
  registry: undefined,
  tags: TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
export function renderStream<EF, RF, ET, RT>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
export function renderStream<EF = never, RF = never, ET = never, RT = never>(
  document: Document,
  context: unknown = {},
  registry: Registry<EF | BuiltinFilterError, RF> = builtins,
  tags: TagRegistry<ET, RT> = emptyTags as TagRegistry<ET, RT>,
): Stream.Stream<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const config = yield* RenderConfig;
      const at = { sourceId: document.source.id, start: 0, end: document.source.text.length };
      for (const key of Object.keys(config))
        if (!Object.hasOwn(defaults, key))
          return yield* Effect.fail(
            new RenderError({
              code: "InvalidOperation",
              message: `Unsupported render option: ${key}`,
              span: at,
            }),
          );
      for (const key of ["maxSteps", "maxIterations", "maxOutputBytes", "maxDepth"] as const) {
        if (!Number.isSafeInteger(config[key]) || config[key] < 1)
          return yield* Effect.fail(
            new RenderError({
              code: "InvalidOperation",
              message: `Invalid limit: ${key}`,
              span: at,
            }),
          );
      }
      if (
        config.maxRenderMs !== undefined &&
        (typeof config.maxRenderMs !== "number" ||
          !Number.isFinite(config.maxRenderMs) ||
          config.maxRenderMs <= 0)
      )
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidOperation",
            message: "Invalid limit: maxRenderMs",
            span: at,
          }),
        );
      if (
        config.maxMemory !== undefined &&
        (!Number.isSafeInteger(config.maxMemory) || config.maxMemory < 1)
      )
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidOperation",
            message: "Invalid limit: maxMemory",
            span: at,
          }),
        );
      if (
        config.maxCaptureBytes !== undefined &&
        (!Number.isSafeInteger(config.maxCaptureBytes) || config.maxCaptureBytes < 1)
      )
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidOperation",
            message: "Invalid limit: maxCaptureBytes",
            span: at,
          }),
        );
      const value = yield* normalize(context, at);
      const globals = yield* normalize(config.globals, at);
      if (
        !value ||
        typeof value !== "object" ||
        isArray(value) ||
        !globals ||
        typeof globals !== "object" ||
        isArray(globals)
      )
        return yield* Effect.fail(
          new RenderError({
            code: "InvalidContext",
            message: "Root context and globals must be records",
            span: at,
          }),
        );
      const clock = yield* Effect.clock;
      const cache = Option.getOrUndefined(yield* Effect.serviceOption(TemplateCacheService));
      const state: State = {
        scopes: [
          globals as Record<string, Value>,
          value as Record<string, Value>,
          Object.create(null),
        ],
        cycles: new Map(),
        continuations: new Map(),
        steps: 0,
        iterations: 0,
        outputBytes: 0,
        bufferedBytes: 0,
        bufferingDepth: 0,
        memoryAlloc: 0,
        clock,
        deadline:
          config.maxRenderMs !== undefined
            ? clock.unsafeCurrentTimeMillis() + config.maxRenderMs
            : undefined,
        cache,
        control: undefined,
        depth: 0,
        filterDepth: 0,
        lenientDepth: 0,
        layoutStore: false,
        layoutBlocks: new Map(),
        groupedExpressions: document.groupedExpressions ?? false,
        whitespace: document.whitespace ?? {},
        delimiters: document.delimiters ?? {},
        config,
      };
      return locallyDateOptions(nodes(document.body, state, registry, tags), {
        dateFormat: config.dateFormat,
        locale: config.locale,
        preserveTimezones: config.preserveTimezones,
        timezoneOffset: config.timezoneOffset,
      });
    }),
  ).pipe(
    Stream.withSpan("liquid.renderStream", {
      attributes: {
        "liquid.source_id": document.source.id,
        "liquid.nodes": document.body.length,
      },
    }),
  );
}
export function render(
  document: Document,
  context?: unknown,
): Effect.Effect<string, Failure<never>, RenderConfig | TemplateLoader>;
export function render<EF, RF>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
): Effect.Effect<string, Failure<EF>, RF | RenderConfig | TemplateLoader>;
export function render<ET, RT>(
  document: Document,
  context: unknown,
  registry: undefined,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<never, ET>, RT | RenderConfig | TemplateLoader>;
export function render<EF, RF, ET, RT>(
  document: Document,
  context: unknown,
  registry: Registry<EF, RF>,
  tags: TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader>;
export function render<EF = never, RF = never, ET = never, RT = never>(
  document: Document,
  context: unknown = {},
  registry: Registry<EF | BuiltinFilterError, RF> = builtins,
  tags: TagRegistry<ET, RT> = emptyTags as TagRegistry<ET, RT>,
): Effect.Effect<string, Failure<EF, ET>, RF | RT | RenderConfig | TemplateLoader> {
  return Stream.mkString(renderStream(document, context, registry, tags)).pipe(
    Effect.withSpan("liquid.render", {
      attributes: {
        "liquid.source_id": document.source.id,
        "liquid.nodes": document.body.length,
      },
    }),
  );
}

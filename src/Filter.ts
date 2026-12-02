import { type Effect, Function as Fn, Pipeable } from "effect";
import type { Value } from "./Value.js";

export type ValueKind = "string" | "number" | "boolean" | "any";
export type CoercionKind = "none" | "string" | "number" | "array" | "boolean";
export interface FilterCoercion {
  readonly input: CoercionKind;
  readonly arguments?: readonly CoercionKind[];
}
export interface DefaultBehavior {
  readonly fallbackOn: readonly ("nil" | "empty" | "false")[];
  readonly allowFalseOption: "allow_false";
}
export interface Signature {
  readonly minArgs: number;
  readonly maxArgs: number;
  readonly input: "any" | "string" | "number" | "array";
  readonly output: "string" | "number" | "boolean" | "array" | "input" | "unknown";
  readonly argument?: "string" | "number";
  readonly positionalArguments?: readonly ValueKind[];
  readonly namedArguments?: Readonly<Record<string, ValueKind>>;
  readonly coercion?: FilterCoercion;
  readonly defaultBehavior?: DefaultBehavior;
}
export interface DateOptions {
  readonly timezoneOffset?: number | string | undefined;
  readonly preserveTimezones?: boolean;
  readonly locale?: string | undefined;
  readonly dateFormat?: string;
}
export interface FilterCallContext {
  readonly date?: DateOptions;
  readonly allocationLimit?: number;
  readonly missingArguments: readonly boolean[];
  readonly nilArguments?: readonly boolean[];
  readonly specialArguments: readonly ("empty" | "blank" | undefined)[];
  readonly jekyllWhere: boolean;
  readonly jsTruthy?: boolean;
  readonly get?: (name: string) => Value | undefined;
  readonly scope?: Readonly<Record<string, Value>>;
}
export interface AnalysisMetadata {
  readonly provenance: "input" | "independent" | "unknown";
}
export interface NativeFilter<E = never, R = never> {
  readonly analysis?: AnalysisMetadata;
  readonly allocation?: (
    input: Value,
    args: readonly Value[],
    context: FilterCallContext,
  ) => number;
  readonly run: (
    input: Value,
    args: readonly Value[],
    named: Readonly<Record<string, Value>>,
    context?: FilterCallContext,
  ) => Effect.Effect<Value | undefined, E, R>;
  readonly signature?: Signature;
}
export interface ExpressionFilter {
  readonly analysis?: AnalysisMetadata;
  readonly expression: "where" | "reject" | "find" | "find_index" | "has" | "group_by";
  readonly signature: Signature;
}
export type Filter<E = never, R = never> = NativeFilter<E, R> | ExpressionFilter;
export interface Registry<E = never, R = never> {
  readonly filters: ReadonlyMap<string, Filter<E, R>>;
}
export interface PipeableRegistry<E = never, R = never> extends Registry<E, R>, Pipeable.Pipeable {}

const RegistryProto = {
  pipe() {
    // biome-ignore lint/complexity/noArguments: Pipeable.pipeArguments requires IArguments
    return Pipeable.pipeArguments(this, arguments);
  },
};

const makeRegistry = <E, R>(filters: ReadonlyMap<string, Filter<E, R>>): PipeableRegistry<E, R> =>
  Object.assign(Object.create(RegistryProto), { filters });

export const empty: PipeableRegistry = /*#__PURE__*/ makeRegistry(new Map());

export const add: {
  <E2, R2>(
    name: string,
    filter: Filter<E2, R2>,
  ): <E, R>(registry: Registry<E, R>) => PipeableRegistry<E | E2, R | R2>;
  <E, R, E2, R2>(
    registry: Registry<E, R>,
    name: string,
    filter: Filter<E2, R2>,
  ): PipeableRegistry<E | E2, R | R2>;
} = /*#__PURE__*/ Fn.dual(
  3,
  <E, R, E2, R2>(
    registry: Registry<E, R>,
    name: string,
    filter: Filter<E2, R2>,
  ): PipeableRegistry<E | E2, R | R2> => {
    const filters = new Map<string, Filter<E | E2, R | R2>>(registry.filters);
    filters.set(name, filter);
    return makeRegistry(filters);
  },
);

export const merge: {
  <E2, R2>(
    that: Registry<E2, R2>,
  ): <E, R>(self: Registry<E, R>) => PipeableRegistry<E | E2, R | R2>;
  <E, R, E2, R2>(self: Registry<E, R>, that: Registry<E2, R2>): PipeableRegistry<E | E2, R | R2>;
} = /*#__PURE__*/ Fn.dual(
  2,
  <E, R, E2, R2>(
    self: Registry<E, R>,
    that: Registry<E2, R2>,
  ): PipeableRegistry<E | E2, R | R2> => {
    const filters = new Map<string, Filter<E | E2, R | R2>>(self.filters);
    for (const [name, filter] of that.filters) {
      filters.set(name, filter);
    }
    return makeRegistry(filters);
  },
);

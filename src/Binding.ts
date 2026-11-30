import type { Node } from "./Ast.js";
import type { AnyTagRegistry } from "./Tag.js";

/** Shared environment boundaries: assignments target the template frame; loop names shadow it. */
export interface Flow<T> {
  readonly values: Map<string, T>;
  readonly locals: Map<string, T>;
}

export type BuiltinTagKind = Exclude<Node["_tag"], "CustomTag">;
export type TagKind = Node["_tag"];

export interface TagMetadata {
  readonly tag: TagKind;
  readonly scope: "none" | "template" | "local" | "isolated-partial" | "shared-partial";
  readonly controlFlow: "sequential" | "branch" | "multi-branch" | "loop" | "transfer" | "partial";
  readonly bindings: readonly ("assign" | "capture" | "loop" | "builtin" | "counter")[];
  readonly restoresShadowedLocals: boolean;
  readonly readsBeforeWrite?: boolean;
  readonly writesAfterBody?: boolean;
}

export const builtinTagMetadata: Readonly<Record<BuiltinTagKind, TagMetadata>> = {
  Text: {
    tag: "Text",
    scope: "none",
    controlFlow: "sequential",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Output: {
    tag: "Output",
    scope: "none",
    controlFlow: "sequential",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Counter: {
    tag: "Counter",
    scope: "template",
    controlFlow: "sequential",
    bindings: ["counter"],
    restoresShadowedLocals: false,
    readsBeforeWrite: true,
  },
  Cycle: {
    tag: "Cycle",
    scope: "none",
    controlFlow: "sequential",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Assign: {
    tag: "Assign",
    scope: "template",
    controlFlow: "sequential",
    bindings: ["assign"],
    restoresShadowedLocals: false,
    readsBeforeWrite: true,
  },
  Capture: {
    tag: "Capture",
    scope: "template",
    controlFlow: "sequential",
    bindings: ["capture"],
    restoresShadowedLocals: false,
    writesAfterBody: true,
  },
  If: {
    tag: "If",
    scope: "none",
    controlFlow: "branch",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Case: {
    tag: "Case",
    scope: "none",
    controlFlow: "multi-branch",
    bindings: [],
    restoresShadowedLocals: false,
  },
  For: {
    tag: "For",
    scope: "local",
    controlFlow: "loop",
    bindings: ["loop", "builtin"],
    restoresShadowedLocals: true,
  },
  TableRow: {
    tag: "TableRow",
    scope: "local",
    controlFlow: "loop",
    bindings: ["loop", "builtin"],
    restoresShadowedLocals: true,
  },
  Break: {
    tag: "Break",
    scope: "none",
    controlFlow: "transfer",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Continue: {
    tag: "Continue",
    scope: "none",
    controlFlow: "transfer",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Block: {
    tag: "Block",
    scope: "local",
    controlFlow: "sequential",
    bindings: ["builtin"],
    restoresShadowedLocals: true,
  },
  Layout: {
    tag: "Layout",
    scope: "none",
    controlFlow: "partial",
    bindings: [],
    restoresShadowedLocals: false,
  },
  Partial: {
    tag: "Partial",
    scope: "isolated-partial",
    controlFlow: "partial",
    bindings: [],
    restoresShadowedLocals: false,
  },
};

export const tagMetadata = (
  node: { readonly _tag: string; readonly name?: string },
  tags?: AnyTagRegistry,
): TagMetadata | undefined => {
  if (node._tag === "CustomTag" && typeof node.name === "string") {
    const custom = tags?.tags.get(node.name)?.metadata;
    if (!custom) return undefined;
    return {
      tag: "CustomTag",
      scope: custom.scope,
      controlFlow: custom.controlFlow ?? "sequential",
      bindings: custom.bindings ?? [],
      restoresShadowedLocals: custom.restoresShadowedLocals ?? custom.scope === "local",
      ...(custom.readsBeforeWrite !== undefined
        ? { readsBeforeWrite: custom.readsBeforeWrite }
        : {}),
      ...(custom.writesAfterBody !== undefined ? { writesAfterBody: custom.writesAfterBody } : {}),
    };
  }
  return Object.getOwnPropertyDescriptor(builtinTagMetadata, node._tag)?.value as
    | TagMetadata
    | undefined;
};

export const make = <T>(): Flow<T> => ({ values: new Map(), locals: new Map() });
export const fork = <T>(flow: Flow<T>): Flow<T> => ({
  values: new Map(flow.values),
  locals: new Map(flow.locals),
});
export const read = <T>(flow: Flow<T>, name: string): T | undefined =>
  flow.locals.get(name) ?? flow.values.get(name);
export function join<T>(
  target: Flow<T>,
  branches: readonly Flow<T>[],
  merge: (values: readonly (T | undefined)[], name: string) => T,
): void {
  const names = new Set(branches.flatMap((b) => [...b.values.keys()]));
  for (const name of names) {
    const value = merge(
      branches.map((b) => b.values.get(name)),
      name,
    );
    if (value !== target.values.get(name)) {
      for (const key of target.locals.keys())
        if (key === `@${name}` || key.startsWith(`@${name}.`) || key.startsWith(`@${name}[`))
          target.locals.delete(key);
    }
    target.values.set(name, value);
  }
}

export function joinInto<T>(
  base: Flow<T>,
  branches: readonly Flow<T>[],
  merge: (values: readonly (T | undefined)[], name: string) => T,
): Flow<T> {
  const next = fork(base);
  join(next, branches, merge);
  return next;
}

export function valuesEqual<T>(
  a: Flow<T>,
  b: Flow<T>,
  equals: (left: T | undefined, right: T | undefined) => boolean,
): boolean {
  if (a.values.size !== b.values.size) return false;
  for (const [name, value] of a.values) {
    if (!b.values.has(name) || !equals(value, b.values.get(name))) return false;
  }
  return true;
}

/** Normal and abrupt successors stay separate until the owning loop consumes them. */
export interface Completion<T> {
  readonly normal: Flow<T> | undefined;
  readonly breaks: readonly Flow<T>[];
  readonly continues: readonly Flow<T>[];
}
export const completion = <T>(normal: Flow<T> | undefined): Completion<T> => ({
  normal,
  breaks: [],
  continues: [],
});
export function successors<T>(result: Completion<T>): readonly Flow<T>[] {
  return [...(result.normal ? [result.normal] : []), ...result.continues];
}
/** A loop header includes the first iteration and every reachable back edge. */
export function fixedPoint<T>(
  initial: Flow<T>,
  transfer: (header: Flow<T>) => Completion<T>,
  merge: (values: readonly (T | undefined)[], name: string) => T,
  equal: (left: T | undefined, right: T | undefined) => boolean,
  widen: (value: T, name: string) => T,
  limit = 16,
): { readonly exits: readonly Flow<T>[]; readonly converged: boolean } {
  let header = fork(initial);
  for (let iteration = 0; iteration <= limit; iteration++) {
    const result = transfer(fork(header));
    const next = fork(initial);
    join(next, [initial, ...successors(result)], (values, name) => merge(values, name));
    const names = new Set([...header.values.keys(), ...next.values.keys()]);
    if ([...names].every((name) => equal(header.values.get(name), next.values.get(name))))
      return {
        exits: [...(result.normal ? [result.normal] : []), ...result.breaks, ...result.continues],
        converged: true,
      };
    if (iteration === limit) {
      for (const name of names) next.values.set(name, widen(next.values.get(name)!, name));
      const widened = transfer(next);
      return {
        exits: [
          ...(widened.normal ? [widened.normal] : []),
          ...widened.breaks,
          ...widened.continues,
        ],
        converged: false,
      };
    }
    header = next;
  }
  throw new Error("Unreachable loop solver state");
}

/** Known empty/single collections avoid speculative back edges and impossible else paths. */
export function loopShape(node: Extract<Node, { _tag: "For" | "TableRow" }>): {
  readonly body: boolean;
  readonly empty: boolean;
  readonly repeat: boolean;
} {
  const collection = node.collection;
  let length: number | undefined;
  if (collection._tag === "Literal")
    length = typeof collection.value === "string" && collection.value ? 1 : 0;
  else if (
    collection._tag === "Range" &&
    collection.from._tag === "Literal" &&
    collection.to._tag === "Literal"
  ) {
    const from = Number(collection.from.value),
      to = Number(collection.to.value);
    length = Number.isNaN(from) || Number.isNaN(to) ? 0 : Math.max(0, Math.ceil(to + 1 - from));
  }
  const empty = length === undefined || length === 0;
  if (length !== undefined) {
    if (node.offset?._tag === "Literal") {
      const offset = Math.trunc(Number(node.offset.value)) || 0;
      length = offset < 0 ? Math.min(length, -offset) : Math.max(0, length - offset);
    } else if (node.offset || (node._tag === "For" && node.offsetContinue)) length = undefined;
    if (length !== undefined && node.limit?._tag === "Literal") {
      const limit = Math.trunc(Number(node.limit.value)) || 0;
      length = limit < 0 ? Math.max(0, length + limit) : Math.min(length, limit);
    } else if (node.limit) length = undefined;
  }
  return {
    body: length === undefined || length > 0,
    empty,
    repeat: length === undefined || length > 1,
  };
}

/** Shadow bindings invalidate caller refinements for that name and all its paths. */
export function shadow<T>(flow: Flow<T>, name: string, value: T): void {
  for (const key of flow.locals.keys())
    if (key === `@${name}` || key.startsWith(`@${name}.`) || key.startsWith(`@${name}[`))
      flow.locals.delete(key);
  flow.locals.set(name, value);
}

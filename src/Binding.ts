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
  merge: (values: readonly (T | undefined)[]) => T,
): void {
  const names = new Set(branches.flatMap((b) => [...b.values.keys()]));
  for (const name of names) {
    const value = merge(branches.map((b) => b.values.get(name)));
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
  merge: (values: readonly (T | undefined)[]) => T,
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

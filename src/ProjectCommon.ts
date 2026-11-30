import type { Document, Expression, Node } from "./Ast.js";
import type { Diagnostic } from "./Diagnostic.js";
import type { Registry } from "./Filter.js";
import type { ParseOptions } from "./Lexer.js";
import { parse } from "./Parser.js";
import type { Source } from "./Source.js";
import type { DependencyRevision, TemplateCache } from "./TemplateLoader.js";
import * as T from "./Type.js";

export const docParseOptions = (doc: Document): ParseOptions => ({
  ...(doc.parseLimit === undefined ? {} : { parseLimit: doc.parseLimit }),
  ...doc.whitespace,
  ...doc.delimiters,
  groupedExpressions: doc.groupedExpressions ?? false,
});

export const staticTemplateName = (expr: Expression, doc: Document): string | undefined => {
  const outputLeft = doc.delimiters?.outputDelimiterLeft ?? "{{";
  return expr._tag === "Literal" &&
    typeof expr.value === "string" &&
    !expr.value.includes(outputLeft)
    ? expr.value
    : undefined;
};

export const createDepRecorder = () => {
  const dependencyRevisions: DependencyRevision[] = [];
  const seenDeps = new Set<string>();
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
  return { dependencyRevisions, recordDep };
};

export const parseChild = <E, R>(
  source: Source,
  opts: ParseOptions,
  cache: TemplateCache | undefined,
  registry: Registry<E, R>,
) => (cache ? cache.getOrParse(source, opts, registry) : parse(source, opts));

export const assemblePartialArgs = (
  node: Extract<Node, { _tag: "Partial" }>,
  target: string | undefined,
): {
  readonly args: Record<string, Expression>;
  readonly iteration: { readonly name: string; readonly collection: Expression } | undefined;
} => {
  const args: Record<string, Expression> = Object.assign(Object.create(null), node.args);
  const withKey = node.with ? (node.with.alias ?? target) : undefined;
  if (node.with && withKey !== undefined) {
    args[withKey] = node.with.value;
  }
  const iteration = node.for
    ? {
        name: node.for.alias ?? (node.mode === "include" ? (target ?? "undefined") : "undefined"),
        collection: node.for.value,
      }
    : undefined;
  if (iteration) args[iteration.name] = iteration.collection;
  return { args, iteration };
};

export const diagnosticKey = (diagnostic: Diagnostic): string =>
  `${diagnostic.code}:${diagnostic.span.sourceId}:${diagnostic.span.start}:${diagnostic.span.end}:${diagnostic.message}`;

const baseLoopFields = {
  name: T.string,
  index: T.number,
  index0: T.number,
  rindex: T.number,
  rindex0: T.number,
  first: T.boolean,
  last: T.boolean,
  length: T.number,
} as const;

export const forloopType: T.Type = T.record(baseLoopFields);

export const checkForloopType: T.Type = T.record({
  ...baseLoopFields,
  parentloop: T.unknown,
});

export const tablerowloopType: T.Type = T.record({
  ...baseLoopFields,
  col: T.number,
  col0: T.number,
  row: T.number,
  col_first: T.boolean,
  col_last: T.boolean,
});

export const sequenceElementMembers = (
  type: T.Type,
  onOther: (member: T.Type) => T.Type = (member) =>
    member._tag === "Nil" || member._tag === "Missing" || member._tag === "Never"
      ? T.never
      : member._tag === "Unknown"
        ? T.unknown
        : member,
): readonly T.Type[] =>
  T.members(type).map((member) =>
    member._tag === "Array"
      ? member.item
      : member._tag === "Tuple"
        ? T.union(...member.items)
        : onOther(member),
  );

export const iterationItemType = (type: T.Type, mode: "render" | "include" = "render"): T.Type =>
  T.union(
    ...sequenceElementMembers(type, (member) =>
      mode === "include" && member._tag !== "Nil" && member._tag !== "Missing"
        ? member
        : member._tag === "String"
          ? T.string
          : T.unknown,
    ),
  );

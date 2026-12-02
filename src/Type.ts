import { Function as Fn } from "effect";

export type Type =
  | { readonly _tag: "Unknown" | "Never" | "Nil" | "Missing" | "String" | "Number" | "Boolean" }
  | { readonly _tag: "Literal"; readonly value: string | number | boolean }
  | { readonly _tag: "Array"; readonly item: Type }
  | { readonly _tag: "Tuple"; readonly items: readonly Type[] }
  | {
      readonly _tag: "Record";
      readonly fields: Readonly<Record<string, Type>>;
      readonly index?: Type;
    }
  | { readonly _tag: "Union"; readonly members: readonly Type[] };
export const unknown: Type = { _tag: "Unknown" };
export const never: Type = { _tag: "Never" };
export const nil: Type = { _tag: "Nil" };
export const missing: Type = { _tag: "Missing" };
export const string: Type = { _tag: "String" };
export const number: Type = { _tag: "Number" };
export const boolean: Type = { _tag: "Boolean" };
export const literal = (value: string | number | boolean): Type => ({ _tag: "Literal", value });
export const array = (item: Type): Type => ({ _tag: "Array", item });
export const tuple = (...items: Type[]): Type => ({ _tag: "Tuple", items });
export const record = (fields: Readonly<Record<string, Type>>, index?: Type): Type => ({
  _tag: "Record",
  fields,
  ...(index ? { index } : {}),
});
export const MAX_UNION_MEMBERS = 32;
const widenLiteral = (type: Type): Type =>
  type._tag === "Literal"
    ? typeof type.value === "string"
      ? string
      : typeof type.value === "number"
        ? number
        : boolean
    : type;
export const widen = (type: Type): Type =>
  type._tag === "Union" ? union(...type.members.map(widenLiteral)) : widenLiteral(type);
function dedupeMembers(types: readonly Type[]): Type[] {
  const flat = types
    .flatMap((t) => (t._tag === "Union" ? t.members : [t]))
    .filter((t) => t._tag !== "Never");
  const hasString = flat.some((t) => t._tag === "String");
  const hasNumber = flat.some((t) => t._tag === "Number");
  const hasBoolean = flat.some((t) => t._tag === "Boolean");
  const filtered = flat.filter(
    (t) =>
      t._tag !== "Literal" ||
      !(
        (hasString && typeof t.value === "string") ||
        (hasNumber && typeof t.value === "number") ||
        (hasBoolean && typeof t.value === "boolean")
      ),
  );
  return [...new Map(filtered.map((t) => [JSON.stringify(t), t])).values()];
}
export function union(...types: Type[]): Type {
  let members = dedupeMembers(types);
  if (members.length > MAX_UNION_MEMBERS) members = dedupeMembers(members.map(widenLiteral));
  return members.length === 0
    ? never
    : members.length === 1
      ? members[0]!
      : members.length > MAX_UNION_MEMBERS
        ? unknown
        : { _tag: "Union", members };
}
export const optional = (type: Type): Type => union(type, missing);
export const members = (type: Type): readonly Type[] =>
  type._tag === "Union" ? type.members : [type];
export const present = (type: Type): Type =>
  union(
    ...members(type).flatMap((t) =>
      t._tag === "Nil" || t._tag === "Missing" || (t._tag === "Literal" && t.value === false)
        ? []
        : t._tag === "Boolean"
          ? [literal(true)]
          : [t],
    ),
  );
export const falsy = (type: Type): Type =>
  union(
    ...members(type).flatMap((t) =>
      t._tag === "Nil" ||
      t._tag === "Missing" ||
      t._tag === "Unknown" ||
      (t._tag === "Literal" && t.value === false)
        ? [t]
        : t._tag === "Boolean"
          ? [literal(false)]
          : [],
    ),
  );
export const nonNullish = (type: Type): Type =>
  union(...members(type).filter((t) => t._tag !== "Nil" && t._tag !== "Missing"));
export const nullish = (type: Type): Type =>
  union(
    ...members(type).filter(
      (t) => t._tag === "Nil" || t._tag === "Missing" || t._tag === "Unknown",
    ),
  );
export const equals: {
  (b: Type | undefined): (a: Type | undefined) => boolean;
  (a: Type | undefined, b: Type | undefined): boolean;
} = /*#__PURE__*/ Fn.dual(
  2,
  (a: Type | undefined, b: Type | undefined): boolean =>
    a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b)),
);
export const kind = (type: Type): string =>
  type._tag === "Literal" ? typeof type.value : type._tag.toLowerCase();
function assignableImpl(actual: Type, expected: Type, depth = 0): boolean {
  if (depth > 64 || actual._tag === "Unknown" || expected._tag === "Unknown") return false;
  if (actual._tag === "Never") return true;
  if (actual._tag === "Union")
    return actual.members.every((a) => assignableImpl(a, expected, depth + 1));
  if (expected._tag === "Union")
    return expected.members.some((e) => assignableImpl(actual, e, depth + 1));
  if (expected._tag === "Record" && actual._tag === "Record") {
    const fieldsOk = Object.entries(expected.fields).every(([key, value]) =>
      assignableImpl(
        Object.hasOwn(actual.fields, key) ? actual.fields[key]! : (actual.index ?? missing),
        value,
        depth + 1,
      ),
    );
    if (!fieldsOk) return false;
    if (expected.index) {
      const extraFieldsOk = Object.entries(actual.fields).every(([key, value]) =>
        Object.hasOwn(expected.fields, key)
          ? true
          : assignableImpl(value, expected.index!, depth + 1),
      );
      if (!extraFieldsOk) return false;
      if (actual.index && !assignableImpl(actual.index, expected.index, depth + 1)) return false;
    }
    return true;
  }
  if (expected._tag === "Array" && actual._tag === "Array")
    return assignableImpl(actual.item, expected.item, depth + 1);
  if (expected._tag === "Array" && actual._tag === "Tuple")
    return actual.items.every((a) => assignableImpl(a, expected.item, depth + 1));
  if (expected._tag === "Tuple" && actual._tag === "Tuple")
    return (
      expected.items.length === actual.items.length &&
      actual.items.every((a, i) => assignableImpl(a, expected.items[i]!, depth + 1))
    );
  if (expected._tag === "Literal")
    return actual._tag === "Literal" && actual.value === expected.value;
  return kind(actual) === kind(expected);
}
/** Conservative structural assignment: Unknown never proves compatibility. */
export const assignable: {
  (expected: Type): (actual: Type) => boolean;
  (actual: Type, expected: Type): boolean;
} = /*#__PURE__*/ Fn.dual(2, (actual: Type, expected: Type): boolean =>
  assignableImpl(actual, expected, 0),
);
export function isType(value: unknown, depth = 0): value is Type {
  if (depth > 64 || !value || typeof value !== "object" || !("_tag" in value)) return false;
  const v = value as Record<string, unknown>;
  switch (v._tag) {
    case "Unknown":
    case "Never":
    case "Nil":
    case "Missing":
    case "String":
    case "Number":
    case "Boolean":
      return true;
    case "Literal":
      return (
        typeof v.value === "string" ||
        typeof v.value === "boolean" ||
        (typeof v.value === "number" && Number.isFinite(v.value))
      );
    case "Array":
      return isType(v.item, depth + 1);
    case "Tuple":
      return Array.isArray(v.items) && v.items.every((t) => isType(t, depth + 1));
    case "Union":
      return (
        Array.isArray(v.members) &&
        v.members.length <= 32 &&
        v.members.every((t) => isType(t, depth + 1))
      );
    case "Record":
      return (
        !!v.fields &&
        typeof v.fields === "object" &&
        !Array.isArray(v.fields) &&
        Object.values(v.fields).every((t) => isType(t, depth + 1)) &&
        (v.index === undefined || isType(v.index, depth + 1))
      );
    default:
      return false;
  }
}

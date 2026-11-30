import { Effect } from "effect";
import { BuiltinFilterError } from "./Diagnostic.js";
import type { Filter, Signature } from "./Filter.js";
import { isArray, stringify, type Value } from "./Value.js";

const entries: [string, Filter<BuiltinFilterError>][] = [];
const define = (
  name: string,
  run: (value: Value, args: readonly Value[]) => Value,
  minArgs = 0,
  maxArgs = minArgs,
  output: Signature["output"] = "string",
  extra: Partial<Pick<Signature, "argument" | "positionalArguments" | "coercion">> = {},
) => {
  const positionalArguments =
    extra.positionalArguments ??
    (maxArgs > 0 ? Array.from({ length: maxArgs }, () => "string" as const) : undefined);
  const argument =
    extra.argument ??
    (positionalArguments?.every((kind) => kind === "string") ? "string" : undefined);
  const coercion = extra.coercion ?? {
    input: "string" as const,
    ...(maxArgs > 0 ? { arguments: Array.from({ length: maxArgs }, () => "string" as const) } : {}),
  };
  entries.push([
    name,
    {
      signature: {
        input: "any",
        output,
        minArgs,
        maxArgs,
        ...(argument ? { argument } : {}),
        ...(positionalArguments ? { positionalArguments } : {}),
        coercion,
      },
      run: (value, args) => Effect.sync(() => run(value, args)),
    },
  ]);
};
const text = (
  name: string,
  run: (value: string, args: readonly Value[]) => string,
  min = 0,
  max = min,
  extra?: Partial<Pick<Signature, "argument" | "positionalArguments" | "coercion">>,
) => define(name, (value, args) => run(stringify(value), args), min, max, "string", extra);

text("upcase", (value) => value.toUpperCase());
text("downcase", (value) => value.toLowerCase());
text("capitalize", (value) => value.charAt(0).toUpperCase() + value.slice(1).toLowerCase());
for (const name of ["append", "prepend"] as const)
  entries.push([
    name,
    {
      signature: {
        input: "any",
        output: "string",
        minArgs: 1,
        maxArgs: 1,
        argument: "string",
        positionalArguments: ["string"],
        coercion: { input: "string", arguments: ["string"] },
      },
      run: (value, args) =>
        args.length === 0
          ? Effect.fail(new BuiltinFilterError({ message: `${name} expect 2 arguments` }))
          : Effect.sync(() =>
              name === "append"
                ? stringify(value) + stringify(args[0])
                : stringify(args[0]) + stringify(value),
            ),
    },
  ]);
for (const name of ["strip", "lstrip", "rstrip"] as const) {
  text(
    name,
    (value, args) => {
      if (!args[0])
        return name === "strip"
          ? value.trim()
          : name === "lstrip"
            ? value.trimStart()
            : value.trimEnd();
      const characters = new Set(stringify(args[0]));
      let first = 0,
        last = value.length;
      if (name !== "rstrip") while (first < last && characters.has(value[first]!)) first++;
      if (name !== "lstrip") while (last > first && characters.has(value[last - 1]!)) last--;
      return value.slice(first, last);
    },
    0,
    1,
  );
}
const entities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&#34;",
  "'": "&#39;",
};
const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => entities[character]!);
text("escape", escapeHtml);
text("xml_escape", escapeHtml);
const decoded = new Map(Object.entries(entities).map(([character, entity]) => [entity, character]));
text("escape_once", (value) =>
  escapeHtml(value.replace(/&(amp|lt|gt|#34|#39);/g, (entity) => decoded.get(entity)!)),
);
text("replace", (value, args) => value.split(stringify(args[0])).join(stringify(args[1])), 2);
text("remove", (value, args) => value.split(stringify(args[0])).join(""), 1);
for (const name of ["replace_first", "replace_last", "remove_first", "remove_last"] as const) {
  text(
    name,
    (value, args) => {
      const pattern = stringify(args[0]);
      const index = name.endsWith("first") ? value.indexOf(pattern) : value.lastIndexOf(pattern);
      if (index < 0) return value;
      const replacement = name.startsWith("remove") ? "" : stringify(args[1]);
      return value.slice(0, index) + replacement + value.slice(index + pattern.length);
    },
    name.startsWith("remove") ? 1 : 2,
  );
}
text("strip_newlines", (value) => value.replace(/\r?\n/g, ""));
text("newline_to_br", (value) => value.replace(/\r?\n/g, "<br />\n"));
text("normalize_whitespace", (value) => value.replace(/\s+/g, " "));
text("squish", (value) => value.replace(/\s+/g, " ").trim());
const hostString = (value: Value): string =>
  isArray(value) ? value.map(hostString).join(",") : stringify(value);
entries.push([
  "array_to_sentence_string",
  {
    signature: {
      input: "array",
      output: "unknown",
      minArgs: 0,
      maxArgs: 1,
      argument: "string",
      positionalArguments: ["string"],
      coercion: { input: "none", arguments: ["string"] },
    },
    run: (value, args) =>
      !isArray(value)
        ? Effect.fail(
            new BuiltinFilterError({ message: "array_to_sentence_string expects an array" }),
          )
        : Effect.sync(() => {
            if (value.length === 0) return "";
            if (value.length === 1) return value[0]!;
            const items = value.map(hostString);
            const conjunction = args.length ? stringify(args[0]) : "and";
            return (
              items.slice(0, -1).join(", ") +
              (items.length > 2 ? ", " : " ") +
              conjunction +
              " " +
              items[items.length - 1]
            );
          }),
  },
]);
const numeric = (value: Value | undefined) =>
  Number(
    value == null
      ? 0
      : typeof value === "number" || typeof value === "boolean"
        ? value
        : hostString(value),
  );
define(
  "truncate",
  (value, args) => {
    const source = stringify(value);
    const length = args.length ? numeric(args[0]) : 50;
    const suffix = args.length > 1 ? stringify(args[1]) : "...";
    return source.length <= length ? value : source.substring(0, length - suffix.length) + suffix;
  },
  0,
  2,
  "unknown",
  {
    positionalArguments: ["number", "string"],
    coercion: { input: "string", arguments: ["number", "string"] },
  },
);
text(
  "truncatewords",
  (value, args) => {
    let count = args.length ? numeric(args[0]) : 15;
    if (count <= 0) count = 1;
    const suffix = args.length > 1 ? stringify(args[1]) : "...";
    const words = value.split(/\s+/);
    return words.slice(0, count).join(" ") + (words.length >= count ? suffix : "");
  },
  0,
  2,
  {
    positionalArguments: ["number", "string"],
    coercion: { input: "string", arguments: ["number", "string"] },
  },
);
define(
  "number_of_words",
  (value, args) => {
    const source = stringify(value).trim();
    if (!source) return 0;
    if (args[0] !== "cjk" && args[0] !== "auto") return source.split(/\s+/).length;
    let count = 0,
      inWord = false;
    for (const character of source) {
      if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/u.test(character)) {
        count++;
        inWord = false;
      } else if (/\s/u.test(character)) inWord = false;
      else if (!inWord) {
        count++;
        inWord = true;
      }
    }
    return count;
  },
  0,
  1,
  "number",
  {
    argument: "string",
    positionalArguments: ["string"],
    coercion: { input: "string", arguments: ["none"] },
  },
);

text("strip_html", (source) => {
  // Precompute the final closer positions so malformed openers cannot cause repeated full scans.
  const closers = ["</script>", "</style>", "-->", ">"];
  const last = closers.map((closer) => source.lastIndexOf(closer));
  const parts: string[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const open = source.indexOf("<", cursor);
    if (open < 0) break;
    parts.push(source.slice(cursor, open));
    const kind =
      source.startsWith("<script", open) && last[0]! >= open + 7
        ? 0
        : source.startsWith("<style", open) && last[1]! >= open + 6
          ? 1
          : source.startsWith("<!--", open) && last[2]! >= open + 4
            ? 2
            : 3;
    if (last[kind]! < open + 1) {
      cursor = open;
      break;
    }
    const close = closers[kind]!;
    cursor = source.indexOf(close, open + [7, 6, 4, 1][kind]!) + close.length;
  }
  parts.push(source.slice(cursor));
  return parts.join("");
});
export const filters: readonly (readonly [string, Filter<BuiltinFilterError>])[] = entries;

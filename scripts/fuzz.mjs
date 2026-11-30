import { performance } from "node:perf_hooks";
import { Effect, Stream } from "effect";
import { Liquid as LiquidJS } from "liquidjs";
import * as Liquid from "../dist/Liquid.js";

const parseArg = (name, fallback) => {
  const index = process.argv.indexOf(name);
  if (index === -1 || index + 1 >= process.argv.length) return fallback;
  const parsed = Number(process.argv[index + 1]);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
};

const seed = parseArg("--seed", 0x5eed1234);
const count = parseArg("--count", 200);

const createRng = (initial) => {
  let state = initial >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const rng = createRng(seed);
const pick = (items) => items[Math.floor(rng() * items.length)];
const randInt = (min, max) => min + Math.floor(rng() * (max - min + 1));
const chance = (p) => rng() < p;

const WORDS = [
  "alpha",
  "Beta",
  "gamma-ray",
  "Hello World",
  "  padded  ",
  "one,two,three",
  "foo/bar",
];

const makeContext = () => ({
  name: pick(WORDS),
  emptyStr: "",
  num: randInt(-10, 25),
  small: randInt(1, 5),
  flag: chance(0.5),
  nothing: null,
  user: {
    name: pick(WORDS),
    age: randInt(0, 80),
    active: chance(0.5),
  },
  nums: Array.from({ length: randInt(0, 5) }, () => randInt(-5, 10)),
  words: Array.from({ length: randInt(0, 4) }, () => pick(WORDS)),
  items: Array.from({ length: randInt(0, 4) }, (_, idx) => ({
    id: idx + 1,
    title: pick(["Widget", "Gadget", "Sprocket", "Bolt"]),
    price: randInt(1, 30),
  })),
});

const stringExpr = () =>
  pick(["name", "user.name", "emptyStr", `"${pick(["hi", "world", "a,b,c", "  trim  "])}"`]);

const numExpr = () => pick(["num", "small", "user.age", String(randInt(-3, 8))]);

const arrayExpr = () => pick(["words", "nums"]);

const stringFilterChain = (base) => {
  const filters = [
    "upcase",
    "downcase",
    "capitalize",
    "strip",
    "lstrip",
    "rstrip",
    `append: "!"`,
    `prepend: "["`,
    `replace: "a", "A"`,
    `remove: "e"`,
    `slice: 0, ${randInt(1, 4)}`,
    "size",
    "escape",
    "url_encode",
    `default: "fallback"`,
  ];
  let expr = base;
  const steps = randInt(1, 3);
  for (let i = 0; i < steps; i++) {
    const f = pick(filters);
    expr = `${expr} | ${f}`;
    if (f === "size") break;
  }
  return expr;
};

const numFilterChain = (base) => {
  const filters = [
    `plus: ${randInt(-5, 10)}`,
    `minus: ${randInt(-5, 10)}`,
    `times: ${randInt(-3, 4)}`,
    `modulo: ${randInt(1, 5)}`,
    "abs",
    "ceil",
    "floor",
    "round",
    `at_least: ${randInt(-5, 5)}`,
    `at_most: ${randInt(0, 15)}`,
  ];
  let expr = base;
  const steps = randInt(1, 3);
  for (let i = 0; i < steps; i++) {
    expr = `${expr} | ${pick(filters)}`;
  }
  return expr;
};

const collectionFilterChain = () => {
  const variant = randInt(0, 4);
  if (variant === 0) return `words | reverse | join: "-"`;
  if (variant === 1) return `nums | sort | uniq | join: ","`;
  if (variant === 2) return `items | map: "title" | join: "; "`;
  if (variant === 3) return `words | first | default: "none"`;
  return `${arrayExpr()} | size`;
};

const conditionExpr = () => {
  const leaf = () =>
    pick([
      "flag",
      "user.active",
      "nothing",
      "emptyStr",
      `num > ${randInt(-5, 15)}`,
      `num <= ${randInt(-5, 15)}`,
      `small == ${randInt(1, 5)}`,
      `small != ${randInt(1, 5)}`,
      `user.name contains "a"`,
      `words.size > 0`,
    ]);
  if (chance(0.4)) return `${leaf()} ${pick(["and", "or"])} ${leaf()}`;
  return leaf();
};

const generateStatement = (depth, locals) => {
  const trim = chance(0.25) ? "-" : "";
  const kinds =
    depth >= 2
      ? ["output-str", "output-num", "output-col", "assign", "counter", "cycle", "comment", "raw"]
      : [
          "output-str",
          "output-num",
          "output-col",
          "assign",
          "capture",
          "if",
          "unless",
          "case",
          "for",
          "counter",
          "cycle",
          "comment",
          "raw",
        ];

  const kind = pick(kinds);
  switch (kind) {
    case "output-str": {
      const base = locals.length > 0 && chance(0.4) ? pick(locals) : stringExpr();
      return `{{${trim} ${stringFilterChain(base)} ${trim}}}`;
    }
    case "output-num":
      return `{{${trim} ${numFilterChain(numExpr())} ${trim}}}`;
    case "output-col":
      return `{{${trim} ${collectionFilterChain()} ${trim}}}`;
    case "assign": {
      const name = `v${locals.length}`;
      locals.push(name);
      const rhs = chance(0.5) ? stringFilterChain(stringExpr()) : numFilterChain(numExpr());
      return `{%${trim} assign ${name} = ${rhs} ${trim}%}`;
    }
    case "capture": {
      const name = `c${locals.length}`;
      locals.push(name);
      const body = generateBlock(depth + 1, [...locals], 1, 2);
      return `{%${trim} capture ${name} ${trim}%}${body}{%${trim} endcapture ${trim}%}{{ ${name} }}`;
    }
    case "if": {
      const thenBody = generateBlock(depth + 1, [...locals], 1, 2);
      let out = `{%${trim} if ${conditionExpr()} ${trim}%}${thenBody}`;
      if (chance(0.5)) {
        out += `{%${trim} elsif ${conditionExpr()} ${trim}%}${generateBlock(depth + 1, [...locals], 1, 2)}`;
      }
      if (chance(0.6)) {
        out += `{%${trim} else ${trim}%}${generateBlock(depth + 1, [...locals], 1, 2)}`;
      }
      return `${out}{%${trim} endif ${trim}%}`;
    }
    case "unless": {
      const body = generateBlock(depth + 1, [...locals], 1, 2);
      return `{%${trim} unless ${conditionExpr()} ${trim}%}${body}{%${trim} endunless ${trim}%}`;
    }
    case "case": {
      const target = pick(["small", "flag"]);
      if (target === "small") {
        return `{% case small %}{% when 1 %}one{% when 2, 3 %}two-or-three{% else %}other{% endcase %}`;
      }
      return `{% case flag %}{% when true %}yes{% when false %}no{% endcase %}`;
    }
    case "for": {
      const source = pick(["items", "words", "(1..4)"]);
      const mods = [];
      if (chance(0.35)) mods.push(`limit:${randInt(1, 3)}`);
      if (chance(0.35)) mods.push(`offset:${randInt(0, 2)}`);
      if (chance(0.35)) mods.push("reversed");
      const header = `for el in ${source}${mods.length ? ` ${mods.join(" ")}` : ""}`;
      const itemAccess = source === "items" ? "{{ el.title }}" : "{{ el }}";
      let body = `[{{ forloop.index }}:${itemAccess}]`;
      const loopCtrl = randInt(0, 3);
      if (loopCtrl === 0) body += `{% if forloop.index == 2 %}{% break %}{% endif %}`;
      else if (loopCtrl === 1) body = `{% if forloop.first %}{% continue %}{% endif %}${body}`;
      const elseBranch = chance(0.4) ? "{% else %}EMPTY" : "";
      return `{%${trim} ${header} ${trim}%}${body}${elseBranch}{%${trim} endfor ${trim}%}`;
    }
    case "counter":
      return `{% ${pick(["increment", "decrement"])} cnt %}`;
    case "cycle":
      return `{% cycle "A", "B", "C" %}`;
    case "comment":
      return `{% comment %}ignored text {{ ignored_var }}{% endcomment %}`;
    case "raw":
      return `{% raw %}{{ literal | tag }}{% endraw %}`;
    default:
      return "ok";
  }
};

const generateBlock = (depth, locals, minStmts, maxStmts) => {
  const n = randInt(minStmts, maxStmts);
  const parts = [];
  for (let i = 0; i < n; i++) {
    if (chance(0.4)) parts.push(pick([" ", "|", "\n", "txt:"]));
    parts.push(generateStatement(depth, locals));
  }
  return parts.join("");
};

const generateTemplate = () => generateBlock(0, [], 2, 5);

const engine = new LiquidJS({ strictFilters: true });
const start = performance.now();
const mismatches = [];
let passed = 0;

for (let i = 0; i < count; i++) {
  const template = generateTemplate();
  const context = makeContext();

  let oracleOut;
  let oracleErr = null;
  try {
    oracleOut = await engine.parseAndRender(template, structuredClone(context));
  } catch (error) {
    oracleErr = String(error);
  }

  let actualOut;
  let streamOut;
  let actualErr = null;
  try {
    const doc = await Effect.runPromise(Liquid.parse(template));
    await Effect.runPromise(Liquid.analyze(doc));
    actualOut = await Effect.runPromise(
      Liquid.render(doc, structuredClone(context)).pipe(Effect.provide(Liquid.layer)),
    );
    if (i < 50) {
      const chunks = await Effect.runPromise(
        Stream.runCollect(
          Liquid.renderStream(doc, structuredClone(context)).pipe(
            Stream.provideLayer(Liquid.layer),
          ),
        ),
      );
      streamOut = Array.from(chunks).join("");
    }
  } catch (error) {
    actualErr = String(error);
  }

  const streamMismatch = streamOut !== undefined && streamOut !== actualOut;
  if (oracleErr !== null || actualErr !== null || oracleOut !== actualOut || streamMismatch) {
    mismatches.push({
      index: i,
      template,
      context,
      oracleOut,
      oracleErr,
      actualOut,
      streamOut,
      actualErr,
    });
    if (mismatches.length >= 10) break;
  } else {
    passed++;
  }
}

const elapsedMs = Math.round(performance.now() - start);
const report = {
  seed,
  count,
  passed,
  failed: mismatches.length,
  elapsedMs,
  mismatches,
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
if (mismatches.length > 0) process.exitCode = 1;

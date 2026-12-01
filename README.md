# effect-liquid

An independent Liquid template engine in TypeScript, built around Effect. Parse templates into a source-located AST, render them (buffered or pull-driven streaming), extract flow-aware variable dependencies, and check them against declared data contracts or Effect Schemas.

**Status: M0–M7 technical milestones complete; MIT licensed ([LICENSE](./LICENSE)).** Published on npm as `effect-liquid`. [CONFORMANCE.json](./CONFORMANCE.json) inventories the supported subset and remaining compatibility gaps against LiquidJS 10.29.0. LiquidJS is a development-only comparison engine, never a runtime dependency.

## Install

```sh
pnpm add effect-liquid effect
# or
npm install effect-liquid effect
```

## Develop

```sh
pnpm install
pnpm check
pnpm conformance:check
node scripts/benchmark.mjs --check
node scripts/fuzz.mjs
```

Uses Node.js 22.12+, pnpm 10.20.0, TypeScript 5.9.3, and Effect 3.22.2. CI runs tests on Node 22 and 24, plus separate typecheck, oxlint, and oxfmt checks. The core bundles for browsers without Node builtins; platform filesystem and Node stream adapters live in `effect-liquid/node`. All exports are ESM with TypeScript declarations.

`pnpm check` runs typechecking, tests, linting, and the formatting check locally. Use `pnpm lint:fix` to apply lint fixes and `pnpm format` to format source, tests, scripts, and configuration. `pnpm benchmark` / `node scripts/benchmark.mjs --check` enforces measured local regression budgets, and `scripts/fuzz.mjs` runs bounded differential fuzzing against the pinned oracle.

## Parse and render

```ts
import { Effect } from "effect"
import * as Liquid from "effect-liquid/Liquid"

const program = Effect.gen(function* () {
  const document = yield* Liquid.parse("Hello, {{ user.name | upcase }}!")
  const analysis = yield* Liquid.analyze(document)
  const output = yield* Liquid.render(document, { user: { name: "Ada" } })
  return { output, inputs: analysis.externalRoots }
}).pipe(Effect.provide(Liquid.layer))

console.log(await Effect.runPromise(program))
// { output: "Hello, ADA!", inputs: ["user"] }
```

Parsing, local analysis, and local checking need no services. Rendering requires `RenderConfig` and `TemplateLoader`; `Liquid.layer` provides defaults and an empty in-memory loader. Run Effects at the application boundary. Core modules do not create runtimes.

Implemented tags: `layout`/`block`, `assign`, `capture`, `if`/`elsif`/`else`, `unless`, `case`/`when`, `for`, `tablerow`, `break`, `continue`, `increment`, `decrement`, `cycle`, `raw`, `comment`, `liquid`, `echo`, `render`, and `include`, plus Effect-native custom inline and block tags via `effect-liquid/Tag`. See [CONFORMANCE.json](./CONFORMANCE.json) for exact tag and filter coverage.

Repeated `else` and `elsif` after `else` are syntax errors for `if`. LiquidJS accepts the same syntax in `unless` and ignores later sections; this parser follows that behavior.

Pass `{ groupedExpressions: true }` to `Liquid.parse` to enable parenthesized conditions and filter pipelines, such as `{% if (name | upcase) == "BAR" %}` and `{% for i in (1..(items | size)) %}`. Grouping is disabled by default; ordinary ranges remain supported. Ungrouped filter pipelines inside `if`, `elsif`, and `unless` conditions (such as `{% if items | contains: "Option 1" %}` or `{% if name | downcase == "ada" %}`) are supported by default and participate in analysis and typechecking. The document records the enabled syntax so rendering, loaded partials, embedded filter predicates, project analysis, and typechecking use the same rules. Ungrouped `and`/`or` conditions retain Liquid's right-associative evaluation.

Parsing also accepts `trimTagLeft`, `trimTagRight`, `trimOutputLeft`, and `trimOutputRight` (all default false), plus `greedy` (default true). With `greedy: false`, left trimming removes spaces, tabs, and carriage returns; right trimming additionally removes at most one following newline. Explicit hyphen markers still request trimming. Documents snapshot these whitespace settings and pass them to loaded partials. Global tag trimming and raw/endraw hyphens affect the outside of raw blocks while preserving literal body whitespace. Trimmed endraw delimiters and early malformed endraw openers follow Ruby; their LiquidJS dialect gaps remain recorded. Comment bodies receive a bounded lexical scan for malformed delimiters, without interpreting expressions. Custom tag and output delimiters are available through parse options and propagate to loaded partials.

Bare bracket context lookups such as `{{ ["user"].name }}` and `{{ [key] }}` are supported. Static keys participate in analysis and checking; dynamic context-root keys report partial coverage.

Direct literal receivers also support property access, such as `{{ nil.foo }}`, `{{ blank["x"] }}`, and `{{ "abc".size }}`. Computed keys are evaluated and tracked as dependencies.

Strings and arrays expose `.length` and `.size`; string lengths count UTF-16 code units. Records expose their own `size` field when present, otherwise `.size` counts their own enumerable keys. Numeric negative array indices count from the end, while negative string offsets and string keys such as `"-1"` or `"01"` do not resolve. The checker understands these virtual properties and numeric negative tuple indices. The `size` filter retains its separate pinned behavior: records yield zero.

Defaults use Liquid truthiness, permissive missing variables, strict unknown filters, and unescaped output. `Render.layer({ jsTruthy: true })` switches condition evaluation (including embedded expression filters) to JavaScript truthiness (`""` and `0` are falsy, while `[]` and `{}` remain truthy). `Render.layer({ lenientIf: true })` permits missing variables in condition expressions and before `default` in strict mode. `outputEscape` accepts `escape` or `json`; the `raw` filter opts out per output. Use `escape` when HTML escaping is appropriate. Plain records, arrays, and `Date` instances are accepted (with own `undefined` properties distinguished from `null` under `strictVariables: true`); accessors, other class instances, cyclic data, and non-finite numbers are rejected. Context data is copied into request-local state.

`increment`, `decrement`, and `cycle` use request-local input state independently of `assign` and `capture`; numeric input values seed counters. `include` shares counter/cycle state, while `render` gets isolated state. Rendering never mutates the caller's context.

Collection filters include `group_by`, `sort`, `sort_natural`, `map`, `sum`, `compact`, `concat`, `uniq`, `push`, `pop`, `shift`, `unshift`, `slice`, `sample`, `where`, `reject`, `find`, `find_index`, and `has`. Scalar/nil coercion, dot-separated and dynamic bracket-property paths, nonmutating operations, and missing-versus-nil semantics are supported. `sample` uses Effect's `Random` service so tests can control randomness deterministically. Selectors support `jekyllWhere` through `Render.layer({ jekyllWhere: true })` and distinguish missing comparison values from explicit nil. `json` and `to_integer` support typed output comparisons.

`liquid` blocks support newline-separated tags, nested control flow, `echo`, comments, and raw handling while preserving original source spans. `tablerow` generates row/cell HTML with `cols`, `offset`, `limit`, and scoped `tablerowloop` metadata. Generated markup counts toward the output budget.

`case` renders every matching `when` branch. If none match, it renders the first `else` content; later `else` sections are ignored, matching LiquidJS.

`break` and `continue` stop the current template when used outside a loop. Inside `include`, they can affect a caller loop; `render` isolates them in its child template. In `tablerow`, they stop the remaining cell body while the table markup continues.

```liquid
{% liquid
  # Render two products per row
  tablerow product in products cols:2
    echo product.title | escape
  endtablerow
%}
```

String filters include first/last replacement and removal, custom strip character sets, `truncate`, `truncatewords`, `strip_newlines`, `newline_to_br`, `squish`, `normalize_whitespace`, `number_of_words`, `strip_html`, `escape_once`, and `xml_escape`. Replacement strings are literal; CJK word counting is supported. Truncation and entity handling follow the pinned LiquidJS behavior, including documented conformance differences from Ruby expectations.

`array_to_sentence_string` joins arrays with commas and a final conjunction (default `and`), including an Oxford comma for three or more items. Singleton arrays preserve their element type. This implementation rejects non-array inputs with a typed built-in filter failure, including short strings that the pinned oracle happens to accept. `append` and `prepend` likewise fail when their argument is omitted; explicit nil remains an empty string.

Date filters support UTC and timezone-aware date parsing and formatting, including `date`, `date_to_xmlschema`, `date_to_rfc822`, `date_to_string`, and `date_to_long_string`. The `date` filter accepts a numeric minute offset or an IANA timezone as its second argument; `%s` keeps the original instant. `Render.layer` accepts `timezoneOffset` (numeric minutes or an IANA zone), `preserveTimezones`, `locale`, and `dateFormat`. Preservation keeps the offset written in a date string; an explicit filter timezone overrides it. All date aliases share these options. Locale uses Intl for month/weekday names, with `en-US` as the core default. The implementation remains browser-safe without runtime dependencies.

URL filters include `url_encode`, `url_decode`, `cgi_escape`, `uri_escape`, and `slugify` modes (`default`, `raw`, `pretty`, `ascii`, `latin`, `none`). They follow the pinned LiquidJS behavior: URL decoding replaces plus signs after percent-decoding, and Latin slugification uses its specific transliteration set. Malformed percent encodings and invalid UTF-16 become located `FilterFailure<BuiltinFilterError>` values in the Effect error channel, also during streaming.

Numeric filters follow LiquidJS whole-value coercion: `true` becomes one, and invalid numeric strings become zero. This differs from Ruby Liquid's treatment of booleans and numeric string prefixes. `round` handles negative ties away from zero, decimal multiplication error, and negative or fractional precision. `divided_by` accepts an optional integer-division flag; a flag that coerces to a nonzero number floors the quotient, including negative quotients. Strict checking expects a numeric divisor and a boolean flag. Non-finite results remain rejected by the finite Liquid value boundary.

`base64_encode` and `base64_decode` handle UTF-8 text in Node and browser bundles without requiring `Buffer`. Decoding follows the pinned Node LiquidJS oracle: it accepts unpadded and URL-safe input, ignores invalid characters, stops at padding, preserves a leading BOM, and replaces malformed UTF-8. Encoding replaces lone UTF-16 surrogates. These are permissive text filters, not strict Base64 validators or binary-data APIs.

`sha256` and `hmac_sha256` hash the Liquid string representation of their inputs using Web Crypto in Node and browser bundles. HMAC accepts an empty key, matching LiquidJS.

`json`, `jsonify`, and `inspect` serialize values as JSON with an optional indentation argument. Loop metadata includes the syntactic `forloop.name` or `tablerowloop.name` (for example, `item-products`).

Expression filters include `where_exp`, `reject_exp`, `find_exp`, `find_index_exp`, `has_exp`, and `group_by_exp`. Predicates run as Liquid expressions with a local item alias, caller variables, and registered filters. They share iteration, work, and nesting budgets with the render. Native overrides of these names are respected.

```liquid
{{ products | where_exp: "product", "product.price > minimum" | map: "title" | join: ", " }}
```

Literal predicates participate in variable extraction and checking. Their locations point to the containing string argument, so analysis reports conservative location coverage. Dynamic predicate strings report partial static coverage. `analyze(document, registry)` and `analyzeProject(document, options, registry)` accept the active registry for extension-aware analysis. Filter registry entries are either native callbacks or declarative expression-filter entries; callers inspecting entries should narrow with `"expression" in filter` before accessing `.run`.

## Typed template expressions

`Liquid.liquid<Context>()` creates a tagged template with typed external paths and a typed render context:

```ts
type Context = { user: { name: string; active: boolean } }
const L = Liquid.liquid<Context>()

const greeting = L.template`
{% if ${L.path("user.active")} %}
  Hello, {{ ${L.path("user.name").upcase().escape()} }}!
{% endif %}`

const output = await Effect.runPromise(
  greeting.render({ user: { name: "Ada", active: true } }).pipe(
    Effect.provide(Liquid.layer)
  )
)
```

TypeScript checks paths inserted through `L.path`, expression methods, and the render context. Paths descend through record fields up to six levels; array elements and Liquid locals remain in ordinary template text. Call `greeting.check(contract)` to check that text against an explicit `Type` contract. The tag constructs Liquid source and uses the existing parser and renderer; it does not turn arbitrary Liquid text into TypeScript compile errors.

## Extract variables

```liquid
{% assign heading = user.name | upcase %}
{% for product in catalog.products %}
  {{ heading }}: {{ product.title }} {{ labels[locale] }}
{% endfor %}
```

`Liquid.analyze(document)` returns:

| Field | Meaning |
| --- | --- |
| `externalRoots` | Possible application inputs: `user`, `catalog`, `labels`, `locale` |
| `externalPaths` | Paths such as `user.name`, `catalog.products`, and `labels[locale]` |
| `occurrences` | Every read, its original expression/span, bindings, and control context |
| `bindings` | Assignment, capture, counter, loop, filter item, and built-in declarations |
| `derivedInputPaths` | Simple alias/loop provenance such as `catalog.products[*].title` |
| `dependencies` | Partial calls, expressions, and arguments |
| `coverage`, `coverageReasons` | Explicit gaps in analysis |

Spans use zero-based UTF-16 offsets into the original source. Repeated occurrences remain separate. Reads before assignments and assignments in only one branch remain possible external dependencies. A variable being read does not mean its value must always be present.

Flow analysis implements bounded fixed-point loop analysis with visible provenance widening, structured `break`/`continue` control transfers, known empty/single loop shapes, multi-match `case`/`when` joins, explicit built-in tag metadata, and custom-tag analysis hooks (reporting `OpaqueTag` / `UnknownTransformation` diagnostics when omitted). Dynamic targets, shared includes with unresolved flow, and cyclic dependencies report explicit partial coverage.

## Partials, caching, and streaming

`render` accepts `with value as name` and `for collection as item`, including named arguments and `forloop` metadata. A render loop reuses its isolated child state across items. `include` supports `with value as name` and `for collection as item`, sharing caller assignments. Omitted aliases use the evaluated template name. Scalar records render once; arrays render per item. Include iterations inherit the caller's `forloop`; they do not create one. `Render.layer({ dynamicPartials: true })` (default) enables variable/quoted partial names, and quoted interpolated filenames (`{{ ... }}` / `{% ... %}`) are evaluated in the caller scope. Layouts support named and anonymous blocks, nested layouts, and `block.super`.

`for … offset:continue` resumes a cursor keyed by loop variable and collection source syntax. Includes share cursors; isolated renders get fresh cursors. The cursor advances by the selected slice length even when the body breaks early, matching LiquidJS. Empty-collection `else` tests the input before offset/limit slicing.

```ts
import { Effect, Layer, Stream } from "effect"
import * as Liquid from "effect-liquid/Liquid"
import * as Render from "effect-liquid/Render"
import * as Loader from "effect-liquid/TemplateLoader"

const services = Layer.merge(
  Render.layer({ strictVariables: true }),
  Loader.memory({ card: "{{ person.name }}" })
)

const program = Effect.gen(function* () {
  const document = yield* Liquid.parse('{% render "card", person: user %}')
  const dependencies = yield* Liquid.analyzeProject(document)
  const chunks = yield* Stream.runCollect(
    Liquid.renderStream(document, { user: { name: "Ada" } })
  )
  return { dependencies, output: Array.from(chunks).join("") }
}).pipe(Effect.provide(services))
```

Project analysis loads literal dependencies, maps render/include parameters and layout blocks to caller inputs, reports missing isolated arguments, and bounds cycles and document counts. Dynamic targets and unresolved edges report explicit partial coverage. There is no implicit network loader or persistent disk cache.

Use `makeCache({ maxEntries, maxSummaries })` (exported from `effect-liquid/Liquid` and `effect-liquid/TemplateLoader`) for a bounded parsed-template and project-summary cache keyed by source, parse options, and registry revisions with transitive dependency invalidation.

`Liquid.renderStream` is pull-driven (`Stream.unfold`), preserves output order, enforces global work/output budgets, bounds capture/layout buffers, and cleans up interrupted extensions. An error may follow already-emitted output. Default limits are 1,000,000 evaluation steps, 100,000 loop iterations, 64 partial levels, and 10,000,000 generated UTF-8 bytes; captured content counts when generated and again when output. Parsing defaults to 1,000,000 source code units, 100,000 template tokens, and depth 128 (hard ceiling 256). Normalization bounds input depth, node count, and total string length.

Buffered rendering collects output directly from the shared synchronous AST interpreter. Streams pull bounded batches on demand, preserve order, flush prior output before later effects or failures, bound capture/layout buffers (`maxCaptureBytes`), and clean up interrupted extensions. LiquidJS limit aliases (`parseLimit`, `renderLimit`, `memoryLimit`) retain finite caps alongside `maxSteps`, `maxIterations`, `maxOutputBytes`, `maxDepth`, `maxRenderMs`, and `maxMemory`.

Stream adapters bridge Effect `Stream<string, E, R>` to platform streams while propagating backpressure and cancellation back to Effect fiber interruption:

- **Web streams (`effect-liquid/StreamAdapter`, re-exported from `effect-liquid/Liquid`)**: `toReadableStream`, `toByteReadableStream`, `toReadableStreamEffect`, and `toByteReadableStreamEffect`.
- **Node streams & filesystem (`effect-liquid/node`)**: `toNodeReadable`, `toNodeReadableEffect`, and `fileLoader(root, extension?)` (requiring Effect platform `FileSystem` and `Path` layers, canonicalizing paths and confining resolved templates to the configured root, including symlinks).

## Check a document

```ts
import { Effect } from "effect"
import * as Liquid from "effect-liquid/Liquid"
import * as Type from "effect-liquid/Type"

const result = await Effect.runPromise(Effect.gen(function* () {
  const document = yield* Liquid.parse("{{ user.nmae }}")
  return yield* Liquid.check(document, Type.record({
    user: Type.record({ name: Type.string })
  }))
}))
// result.passed === false; diagnostics include UnknownProperty
```

The gradual checker handles records, optional fields, arrays, tuples, unions, local bindings, Liquid truthiness and equality guards, branch joins, bounded loop widening, custom-tag check hooks, and complete built-in filter signatures (including coercions and `default` metadata). Strict mode is the default; `{ mode: "compatibility" }` relaxes selected coercion and presence findings. Unknown filter signatures and unresolved control/dependency analysis remain visible; strict checks cannot pass with partial coverage. Diagnostics are deterministic, and checking never executes custom filter or tag runtime handlers.

Filter signatures can declare `positionalArguments`, such as `["number", "boolean"]` for `divided_by`. Each entry overrides the shared `argument` type for that position; `"any"` permits any type. Argument diagnostics point to the individual argument expression.

`checkProject(document, contract, { contracts: { card: cardContract } })` checks literal partial dependencies and explicit callee contracts. It reports mismatched arguments at the call and references the callee. Without an explicit callee contract, it derives one from supplied argument types.

The checker does not prove termination, successful I/O, or the runtime behavior of trusted custom extensions.

## Effect Schema

```ts
import { Effect, Schema } from "effect"
import * as Liquid from "effect-liquid/Liquid"
import { fromSchema, decode } from "effect-liquid/Schema"

const Context = Schema.Struct({ user: Schema.Struct({ name: Schema.String }) })
const program = Effect.gen(function* () {
  const { type } = yield* fromSchema(Context)
  const document = yield* Liquid.parse("{{ user.name }}")
  const checked = yield* Liquid.check(document, type)
  const data = yield* decode(Context, { user: { name: "Ada" } })
  return { checked, output: yield* Liquid.render(document, data) }
}).pipe(Effect.provide(Liquid.layer))
```

Projection uses decoded shapes and never executes refinement predicates or transformation handlers. Recursive and opaque schemas produce explicit unknowns. Runtime validation is a separate Effect operation; checking a template does not validate actual data.

## Effectful filters and custom tags

```ts
import { Effect } from "effect"
import * as Builtins from "effect-liquid/Builtins"
import * as Filter from "effect-liquid/Filter"

const filters = Filter.add(Builtins.registry, "greet", {
  run: (value) => Effect.succeed(`Hello, ${value}`),
  signature: { input: "any", output: "string", minArgs: 0, maxArgs: 0 }
})
// Liquid.render(document, context, filters)
```

Composing filter registries preserves extension error (`E`) and service (`R`) types without global type erasure. Custom filter callbacks receive a `FilterCallContext` with read-only scope access via `ctx.get(name)` (and a frozen `ctx.scope` snapshot) for reading ambient context values such as locale or currency without mutating render state. Expected errors become located `FilterFailure<E>` values; defects and interruption remain distinct. The same filter runs in buffered and streaming renders.

Custom inline and block tags follow the same typed registry pattern via `effect-liquid/Tag` (also exported as `Liquid.Tag`):

```ts
import { Effect } from "effect"
import * as Liquid from "effect-liquid/Liquid"
import * as Tag from "effect-liquid/Tag"

const tags = Tag.add(Tag.empty, "shout", {
  kind: "block",
  render: (ctx) => Effect.map(ctx.renderBody(), (text) => text.toUpperCase())
})
// Liquid.parse("{% shout %}hi{% endshout %}", { tags })
// Liquid.render(document, {}, undefined, tags)
```

Custom tags preserve typed `E`/`R` requirements (`TagRegistry<E, R>`), surface expected errors as located `TagFailure<E>`, and support optional `analyze` and `check` hooks (reporting explicit `OpaqueTag` coverage when omitted).

## CLI

After `pnpm build` (or via the `effect-liquid` bin):

```sh
node dist/cli.js analyze template.liquid
node dist/cli.js render template.liquid --context data.json
node dist/cli.js check template.liquid --contract contract.json
node dist/cli.js analyze template.liquid --root ./templates --extname .liquid
node dist/cli.js render template.liquid --context data.json --root ./templates --extname .liquid
node dist/cli.js check template.liquid --contract contract.json --root ./templates --extname .liquid
printf '{{ user.name }}' | node dist/cli.js analyze -
```

Output is JSON. Exit codes: 0 success, 1 findings or operation failure, 2 invalid command usage. Contracts are serialized `Type` values, for example `{"_tag":"Record","fields":{"name":{"_tag":"String"}}}`. Pass `--root <dir>` (and optionally `--extname <ext>`) to enable project-aware `analyze`, `render`, and `check` with the confined filesystem loader.

## Status and remaining work

All planned technical milestones (M0–M7) and Release Gate A preparation (MIT license, publish-ready `package.json`, README/tarball verification) are complete in [PLAN.md](./PLAN.md); [SPEC.md](./SPEC.md) records the architecture and implementation notes. Remaining work is closing the explicit upstream conformance gaps tracked in [CONFORMANCE.json](./CONFORMANCE.json) (`pnpm conformance:strict`) and publishing the package when ready.

## Upstream conformance

`pnpm conformance` compares the checked-in upstream corpus against LiquidJS and effect-liquid, including exact output and error behavior. `pnpm conformance:check` gates changes against explicit known gaps; `pnpm conformance:strict` requires complete agreement with both the oracle and supplied upstream expectations. These are correctness checks without timing measurements.

Fixtures come from pinned LiquidJS, Deepin ruby-liquid, Shopify Liquid, and Shopify liquid-spec sources. [Conformance documentation](conformance/README.md) explains reports, adding cases, regenerating imports, exclusions, and [attribution](conformance/NOTICE.md). Passing the baseline gate is not a claim of full compatibility.

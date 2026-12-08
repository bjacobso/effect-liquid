# effect-liquid

## 0.2.1

### Patch Changes

- 9830e37: Use `effect/crypto` (`Digest`, `Mac`) and `effect/encoding` (`Base64`, `Hex`) in `CryptoFilters` and `Base64Filters`.
- a2bd97a: Return `false` instead of throwing an uncaught `TypeError` when evaluating ordered comparisons (`>`, `<`, `>=`, `<=`) on plain objects or arrays.

## 0.2.0

### Minor Changes

- 1f02045: Migrate to Effect v4 (`effect@^4.2.0` and `@effect/platform-node@^4.2.0`) and remove the `@effect/platform` peer dependency now that `FileSystem` and `Path` are built into `effect`.

  - Migrated service tags to `Context.Service`, date options ref to `Context.Reference`, `Render.renderStream` to `Stream.unwrap` + `Stream.fromPull` with `Cause.Done`, `Schema` projection/decoding to Effect v4 `Schema`/`SchemaAST`, and stream adapters (`PullDriver`, `StreamAdapter`, `node`) from `Runtime` to `Context.Context` with `Effect.runPromiseWith`/`Effect.runForkWith`.
  - Updated `Random.nextIntBetween` calls in `CollectionFilters` to pass `{ halfOpen: true }` for v4's inclusive default.
  - Updated devDependencies (`vitest`, `oxlint`, `oxfmt`, `esbuild`, `@types/node`, `yaml`) while keeping `liquidjs` pinned at `10.29.0`.

### Patch Changes

- bdd0105: Add `/*#__PURE__*/` tree-shaking annotations across barrel and helper modules so unused static analysis and runtime code tree-shakes out, and move `@effect/platform` and `@effect/platform-node` to optional `peerDependencies`.

## 0.1.1

### Patch Changes

- 51b214a: Document npm installation in README and update published package status.

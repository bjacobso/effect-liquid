---
"effect-liquid": minor
---

Migrate to Effect v4 (`effect@^4.2.0` and `@effect/platform-node@^4.2.0`) and remove the `@effect/platform` peer dependency now that `FileSystem` and `Path` are built into `effect`.

- Migrated service tags to `Context.Service`, date options ref to `Context.Reference`, `Render.renderStream` to `Stream.unwrap` + `Stream.fromPull` with `Cause.Done`, `Schema` projection/decoding to Effect v4 `Schema`/`SchemaAST`, and stream adapters (`PullDriver`, `StreamAdapter`, `node`) from `Runtime` to `Context.Context` with `Effect.runPromiseWith`/`Effect.runForkWith`.
- Updated `Random.nextIntBetween` calls in `CollectionFilters` to pass `{ halfOpen: true }` for v4's inclusive default.
- Updated devDependencies (`vitest`, `oxlint`, `oxfmt`, `esbuild`, `@types/node`, `yaml`) while keeping `liquidjs` pinned at `10.29.0`.

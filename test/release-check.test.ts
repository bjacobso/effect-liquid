import { access, readFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Effect, Layer, Schema, Stream } from "effect";
import { build, type Plugin } from "esbuild";
import { describe, expect, it } from "vitest";

interface PackageJson {
  readonly name: string;
  readonly exports: Readonly<Record<string, { readonly types: string; readonly import: string }>>;
  readonly bin: Readonly<Record<string, string>>;
  readonly files: readonly string[];
  readonly engines: Readonly<Record<string, string>>;
  readonly peerDependencies: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, { readonly optional?: boolean }>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
}

const repoRoot = resolve(import.meta.dirname, "..");

const importDist = async <T>(moduleFile: string): Promise<T> =>
  (await import(pathToFileURL(resolve(repoRoot, "dist", moduleFile)).href)) as T;

const readPackageJson = async (): Promise<PackageJson> =>
  JSON.parse(await readFile(resolve(repoRoot, "package.json"), "utf8")) as PackageJson;

const parseSemver = (version: string): readonly [number, number, number] => {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new Error(`Invalid semver: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

describe("release verification", () => {
  it("resolves every package.json export, bin, and release file to built dist artifacts", async () => {
    const pkg = await readPackageJson();

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      expect(target.import, `export ${subpath} import`).toMatch(/^\.\/dist\/.+\.js$/);
      expect(target.types, `export ${subpath} types`).toMatch(/^\.\/dist\/.+\.d\.ts$/);

      const jsPath = resolve(repoRoot, target.import);
      const dtsPath = resolve(repoRoot, target.types);
      await access(jsPath);
      await access(dtsPath);

      const [jsContent, dtsContent] = await Promise.all([
        readFile(jsPath, "utf8"),
        readFile(dtsPath, "utf8"),
      ]);
      expect(jsContent.length, `${target.import} non-empty`).toBeGreaterThan(0);
      expect(dtsContent.length, `${target.types} non-empty`).toBeGreaterThan(0);

      const mod = await import(jsPath);
      expect(typeof mod).toBe("object");
    }

    for (const [binName, binTarget] of Object.entries(pkg.bin)) {
      const binPath = resolve(repoRoot, binTarget);
      await access(binPath);
      const content = await readFile(binPath, "utf8");
      expect(content.startsWith("#!/usr/bin/env node"), `bin ${binName} shebang`).toBe(true);
    }

    for (const entry of pkg.files) {
      await access(resolve(repoRoot, entry));
    }
  });

  it("bundles all core entry points for browser targets via esbuild without Node builtins", async () => {
    const pkg = await readPackageJson();
    const coreEntries = Object.entries(pkg.exports)
      .filter(([subpath]) => subpath !== "./node")
      .map(([, target]) => resolve(repoRoot, target.import));

    expect(coreEntries.length).toBeGreaterThan(0);

    const nodeBuiltinSet = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);
    const forbiddenImports: string[] = [];
    const rejectNodeBuiltins: Plugin = {
      name: "reject-node-builtins",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (args.path.startsWith("node:") || nodeBuiltinSet.has(args.path)) {
            forbiddenImports.push(`${args.importer} -> ${args.path}`);
            return { errors: [{ text: `Node builtin imported in browser bundle: ${args.path}` }] };
          }
          return null;
        });
      },
    };

    const result = await build({
      entryPoints: coreEntries,
      bundle: true,
      platform: "browser",
      format: "esm",
      outdir: "browser-out",
      write: false,
      metafile: true,
      plugins: [rejectNodeBuiltins],
    });

    expect(forbiddenImports).toEqual([]);
    expect(result.errors).toEqual([]);
    const inputPaths = Object.keys(result.metafile!.inputs);
    expect(inputPaths.some((p) => /(?:src|dist)\/node\.(?:ts|js)$/.test(p))).toBe(false);
    expect(inputPaths.some((p) => p.includes("@effect/platform-node"))).toBe(false);
  }, 30_000);

  it("satisfies peer dependency bounds, Node engine requirements, and dev-only oracle separation", async () => {
    const pkg = await readPackageJson();

    // Node engine bound
    const nodeEngine = pkg.engines.node;
    expect(nodeEngine).toBeDefined();
    const minNodeMajor = Number(/>=(\d+)/.exec(nodeEngine ?? "")?.[1] ?? 0);
    const currentNodeMajor = Number(process.versions.node.split(".")[0]);
    expect(minNodeMajor).toBeGreaterThanOrEqual(22);
    expect(currentNodeMajor).toBeGreaterThanOrEqual(minNodeMajor);

    // Peer dependency bound for effect
    const effectPeer = pkg.peerDependencies.effect;
    expect(effectPeer).toMatch(/^\^\d+\.\d+\.\d+$/);
    const effectPkg = JSON.parse(
      await readFile(resolve(repoRoot, "node_modules/effect/package.json"), "utf8"),
    ) as { readonly version: string };
    const [peerMaj, peerMin, peerPatch] = parseSemver(effectPeer!);
    const [instMaj, instMin, instPatch] = parseSemver(effectPkg.version);
    expect(instMaj).toBe(peerMaj);
    expect(
      instMin > peerMin || (instMin === peerMin && instPatch >= peerPatch),
      `installed effect ${effectPkg.version} satisfies ${effectPeer}`,
    ).toBe(true);

    // @effect/platform and @effect/platform-node must be optional peerDependencies, not runtime dependencies
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.peerDependencies["@effect/platform"]).toMatch(/^\^\d+\.\d+\.\d+$/);
    expect(pkg.peerDependencies["@effect/platform-node"]).toMatch(/^\^\d+\.\d+\.\d+$/);
    expect(pkg.peerDependenciesMeta?.["@effect/platform"]?.optional).toBe(true);
    expect(pkg.peerDependenciesMeta?.["@effect/platform-node"]?.optional).toBe(true);

    // LiquidJS must never be a runtime or peer dependency
    expect(pkg.dependencies?.liquidjs).toBeUndefined();
    expect(pkg.peerDependencies.liquidjs).toBeUndefined();
    expect(pkg.devDependencies?.liquidjs).toBeDefined();
  });

  it("tree-shakes unused static analysis and runtime modules from Liquid and root barrels", async () => {
    const bundle = async (contents: string) => {
      const result = await build({
        stdin: { contents, resolveDir: repoRoot, loader: "js" },
        bundle: true,
        minify: true,
        platform: "browser",
        format: "esm",
        external: ["effect", "effect/*"],
        write: false,
        metafile: true,
      });
      expect(result.errors).toEqual([]);
      const output = Object.values(result.metafile!.outputs)[0]!;
      const usedDistModules = Object.entries(output.inputs)
        .filter(([file, info]) => file.startsWith("dist/") && info.bytesInOutput > 0)
        .map(([file]) => file);
      return { bytes: output.bytes, usedDistModules };
    };

    for (const entry of ["./dist/Liquid.js", "./dist/index.js"]) {
      const renderBundle = await bundle(`export { parse, render, layer } from "${entry}";`);
      expect(renderBundle.usedDistModules).not.toContain("dist/Check.js");
      expect(renderBundle.usedDistModules).not.toContain("dist/Analyze.js");
      expect(renderBundle.usedDistModules).not.toContain("dist/Project.js");
      expect(renderBundle.usedDistModules).not.toContain("dist/CheckProject.js");
      expect(renderBundle.usedDistModules).not.toContain("dist/StreamAdapter.js");
      expect(renderBundle.usedDistModules).not.toContain("dist/TypedLiquid.js");
      expect(renderBundle.bytes).toBeLessThan(70 * 1024);

      const parseOnlyBundle = await bundle(`export { parse } from "${entry}";`);
      expect(parseOnlyBundle.usedDistModules).not.toContain("dist/Render.js");
      expect(parseOnlyBundle.usedDistModules).not.toContain("dist/Check.js");
      expect(parseOnlyBundle.usedDistModules).not.toContain("dist/Analyze.js");
      expect(parseOnlyBundle.bytes).toBeLessThan(25 * 1024);
    }
  });

  it("executes README quickstart snippets against the built package exports", async () => {
    const readme = await readFile(resolve(repoRoot, "README.md"), "utf8");
    expect(readme).toContain("Hello, {{ user.name | upcase }}!");
    expect(readme).toContain("Liquid.liquid<Context>()");
    expect(readme).toContain('{% render "card", person: user %}');

    const Liquid = await importDist<typeof import("../src/Liquid.js")>("Liquid.js");
    const Render = await importDist<typeof import("../src/Render.js")>("Render.js");
    const Loader = await importDist<typeof import("../src/TemplateLoader.js")>("TemplateLoader.js");
    const Type = await importDist<typeof import("../src/Type.js")>("Type.js");
    const { fromSchema, decode } = await importDist<typeof import("../src/Schema.js")>("Schema.js");
    const Builtins = await importDist<typeof import("../src/Builtins.js")>("Builtins.js");
    const Filter = await importDist<typeof import("../src/Filter.js")>("Filter.js");

    // 1. Parse and render
    const parseAndRender = await Effect.runPromise(
      Effect.gen(function* () {
        const document = yield* Liquid.parse("Hello, {{ user.name | upcase }}!");
        const analysis = yield* Liquid.analyze(document);
        const output = yield* Liquid.render(document, { user: { name: "Ada" } });
        return { output, inputs: analysis.externalRoots };
      }).pipe(Effect.provide(Liquid.layer)),
    );
    expect(parseAndRender).toEqual({ output: "Hello, ADA!", inputs: ["user"] });

    // 2. Typed template expressions
    type Context = { user: { name: string; active: boolean } };
    const L = Liquid.liquid<Context>();
    const greeting = L.template`{% if ${L.path("user.active")} %}Hello, {{ ${L.path("user.name").upcase().escape()} }}!{% endif %}`;
    const typedOutput = await Effect.runPromise(
      greeting.render({ user: { name: "Ada", active: true } }).pipe(Effect.provide(Liquid.layer)),
    );
    expect(typedOutput).toBe("Hello, ADA!");

    // 3. Extract variables
    const extracted = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Liquid.parse(
          "{% assign heading = user.name | upcase %}\n{% for product in catalog.products %}\n  {{ heading }}: {{ product.title }} {{ labels[locale] }}\n{% endfor %}",
        );
        return yield* Liquid.analyze(doc);
      }),
    );
    expect(extracted.externalRoots).toEqual(["user", "catalog", "labels", "locale"]);
    expect(extracted.derivedInputPaths).toContain("catalog.products[*].title");

    // 4. Partials and streaming
    const services = Layer.merge(
      Render.layer({ strictVariables: true }),
      Loader.memory({ card: "{{ person.name }}" }),
    );
    const partialResult = await Effect.runPromise(
      Effect.gen(function* () {
        const document = yield* Liquid.parse('{% render "card", person: user %}');
        const dependencies = yield* Liquid.analyzeProject(document);
        const chunks = yield* Stream.runCollect(
          Liquid.renderStream(document, { user: { name: "Ada" } }),
        );
        return { dependencies, output: Array.from(chunks).join("") };
      }).pipe(Effect.provide(services)),
    );
    expect(partialResult.output).toBe("Ada");
    expect(partialResult.dependencies.externalPaths).toContain("user.name");

    // 5. Check a document
    const checkResult = await Effect.runPromise(
      Effect.gen(function* () {
        const document = yield* Liquid.parse("{{ user.nmae }}");
        return yield* Liquid.check(
          document,
          Type.record({ user: Type.record({ name: Type.string }) }),
        );
      }),
    );
    expect(checkResult.passed).toBe(false);
    expect(checkResult.diagnostics.some((d) => d.code === "UnknownProperty")).toBe(true);

    // 6. Effect Schema
    const SchemaContext = Schema.Struct({ user: Schema.Struct({ name: Schema.String }) });
    const schemaResult = await Effect.runPromise(
      Effect.gen(function* () {
        const { type } = yield* fromSchema(SchemaContext);
        const document = yield* Liquid.parse("{{ user.name }}");
        const checked = yield* Liquid.check(document, type);
        const data = yield* decode(SchemaContext, { user: { name: "Ada" } });
        return { checked, output: yield* Liquid.render(document, data) };
      }).pipe(Effect.provide(Liquid.layer)),
    );
    expect(schemaResult.checked.passed).toBe(true);
    expect(schemaResult.output).toBe("Ada");

    // 7. Effectful filters
    const filters = Filter.add(Builtins.registry, "greet", {
      run: (value) => Effect.succeed(`Hello, ${value}`),
      signature: { input: "any", output: "string", minArgs: 0, maxArgs: 0 },
    });
    const customOutput = await Effect.runPromise(
      Effect.gen(function* () {
        const doc = yield* Liquid.parse("{{ name | greet }}");
        return yield* Liquid.render(doc, { name: "Ada" }, filters);
      }).pipe(Effect.provide(Liquid.layer)),
    );
    expect(customOutput).toBe("Hello, Ada");
  });
});

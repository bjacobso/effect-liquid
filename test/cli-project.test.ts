import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as T from "../src/Type.js";

const runCli = (args: readonly string[], input?: string) =>
  new Promise<{ readonly status: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      const child = spawn(process.execPath, ["dist/cli.js", ...args], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.on("error", () => {});
      if (input !== undefined) child.stdin.write(input);
      child.stdin.end();
    },
  );

describe("CLI local and project modes", () => {
  it("prints help and rejects invalid usage with exit code 2", async () => {
    const [help, empty, unknownCmd, bogusFlag, missingRootVal, extWithoutRoot, parseWithRoot] =
      await Promise.all([
        runCli(["--help"]),
        runCli([]),
        runCli(["unknown", "-"]),
        runCli(["analyze", "-", "--bogus", "1"]),
        runCli(["analyze", "-", "--root"]),
        runCli(["analyze", "-", "--extname", ".liquid"]),
        runCli(["parse", "-", "--root", "."]),
      ]);

    expect(help.status).toBe(0);
    expect(help.stdout).toContain("--root");
    expect(help.stdout).toContain("--extname");

    expect(empty.status).toBe(2);
    expect(unknownCmd.status).toBe(2);
    expect(bogusFlag.status).toBe(2);
    expect(missingRootVal.status).toBe(2);
    expect(extWithoutRoot.status).toBe(2);
    expect(parseWithRoot.status).toBe(2);
  }, 15_000);

  it("preserves backward-compatible local stdin and file commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-liquid-cli-local-"));
    try {
      const templatePath = join(dir, "hello.liquid");
      const contextPath = join(dir, "context.json");
      const validContractPath = join(dir, "valid-contract.json");
      const invalidContractPath = join(dir, "invalid-contract.json");
      await Promise.all([
        writeFile(templatePath, "Hello, {{ user.name | upcase }}!"),
        writeFile(contextPath, JSON.stringify({ user: { name: "Ada" } })),
        writeFile(
          validContractPath,
          JSON.stringify(T.record({ user: T.record({ name: T.string }) })),
        ),
        writeFile(
          invalidContractPath,
          JSON.stringify(T.record({ user: T.record({ title: T.string }) })),
        ),
      ]);

      const [parsed, analyzed, rendered, checkedOk, checkedBad, parseErr] = await Promise.all([
        runCli(["parse", "-"], "{{ user.name }}"),
        runCli(["analyze", templatePath]),
        runCli(["render", templatePath, "--context", contextPath]),
        runCli(["check", templatePath, "--contract", validContractPath]),
        runCli(["check", templatePath, "--contract", invalidContractPath]),
        runCli(["render", "-"], "{{"),
      ]);

      expect(parsed.status).toBe(0);
      expect(JSON.parse(parsed.stdout).body).toHaveLength(1);

      expect(analyzed.status).toBe(0);
      expect(JSON.parse(analyzed.stdout).externalRoots).toEqual(["user"]);

      expect(rendered.status).toBe(0);
      expect(JSON.parse(rendered.stdout)).toEqual({ output: "Hello, ADA!" });

      expect(checkedOk.status).toBe(0);
      expect(JSON.parse(checkedOk.stdout).passed).toBe(true);

      expect(checkedBad.status).toBe(1);
      const badJson = JSON.parse(checkedBad.stdout);
      expect(badJson.passed).toBe(false);
      expect(badJson.diagnostics.some((d: { code: string }) => d.code === "UnknownProperty")).toBe(
        true,
      );

      expect(parseErr.status).toBe(1);
      expect(JSON.parse(parseErr.stdout).error._tag).toBe("ParseError");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("supports --root and --extname for multi-file render, analyze, and check", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-liquid-cli-project-"));
    try {
      const root = join(dir, "templates");
      await mkdir(root);
      await Promise.all([
        writeFile(join(root, "card.liquid"), "Card: {{ person.name | upcase }}"),
        writeFile(join(root, "entry.liquid"), '{% render "card", person: user %}'),
        writeFile(join(root, "missing-arg.liquid"), "{{ person.name }}{{ leaked }}"),
        writeFile(join(root, "entry-missing.liquid"), '{% render "missing-arg", person: user %}'),
        writeFile(join(dir, "secret.liquid"), "top-secret"),
      ]);
      await symlink(join(dir, "secret.liquid"), join(root, "escape.liquid"));

      const contextPath = join(dir, "context.json");
      const validContractPath = join(dir, "contract.json");
      const invalidContractPath = join(dir, "bad-contract.json");
      await Promise.all([
        writeFile(contextPath, JSON.stringify({ user: { name: "Grace" } })),
        writeFile(
          validContractPath,
          JSON.stringify(T.record({ user: T.record({ name: T.string }) })),
        ),
        writeFile(
          invalidContractPath,
          JSON.stringify(T.record({ user: T.record({ id: T.number }) })),
        ),
      ]);

      const [
        rendered,
        renderedStdin,
        analyzed,
        analyzedMissing,
        checkedOk,
        checkedBad,
        escaped,
        badRoot,
      ] = await Promise.all([
        runCli([
          "render",
          join(root, "entry.liquid"),
          "--root",
          root,
          "--extname",
          ".liquid",
          "--context",
          contextPath,
        ]),
        runCli(
          ["render", "-", "--root", root, "--extname", ".liquid", "--context", contextPath],
          '{% render "card", person: user %}',
        ),
        runCli(["analyze", join(root, "entry.liquid"), "--root", root, "--extname", ".liquid"]),
        runCli([
          "analyze",
          join(root, "entry-missing.liquid"),
          "--root",
          root,
          "--extname",
          ".liquid",
        ]),
        runCli([
          "check",
          join(root, "entry.liquid"),
          "--root",
          root,
          "--extname",
          ".liquid",
          "--contract",
          validContractPath,
        ]),
        runCli([
          "check",
          join(root, "entry.liquid"),
          "--root",
          root,
          "--extname",
          ".liquid",
          "--contract",
          invalidContractPath,
        ]),
        runCli(["render", "-", "--root", root, "--extname", ".liquid"], '{% render "escape" %}'),
        runCli(["render", "-", "--root", join(dir, "does-not-exist")], "hello"),
      ]);

      expect(rendered.status).toBe(0);
      expect(JSON.parse(rendered.stdout)).toEqual({ output: "Card: GRACE" });

      expect(renderedStdin.status).toBe(0);
      expect(JSON.parse(renderedStdin.stdout)).toEqual({ output: "Card: GRACE" });

      expect(analyzed.status).toBe(0);
      const analysisJson = JSON.parse(analyzed.stdout);
      expect(analysisJson.documents).toHaveLength(2);
      expect(analysisJson.externalPaths).toContain("user.name");
      expect(analysisJson.coverage).toBe("complete");

      expect(analyzedMissing.status).toBe(1);
      const missingJson = JSON.parse(analyzedMissing.stdout);
      expect(
        missingJson.diagnostics.some((d: { code: string }) => d.code === "MissingPartialArgument"),
      ).toBe(true);

      expect(checkedOk.status).toBe(0);
      const checkOkJson = JSON.parse(checkedOk.stdout);
      expect(checkOkJson.passed).toBe(true);
      expect(checkOkJson.coverage).toBe("complete");

      expect(checkedBad.status).toBe(1);
      const checkBadJson = JSON.parse(checkedBad.stdout);
      expect(checkBadJson.passed).toBe(false);
      expect(
        checkBadJson.diagnostics.some((d: { code: string }) => d.code === "UnknownProperty"),
      ).toBe(true);

      expect(escaped.status).toBe(1);
      expect(JSON.parse(escaped.stdout).error._tag).toBe("LoadError");

      expect(badRoot.status).toBe(1);
      expect(JSON.parse(badRoot.stdout).error._tag).toBe("LoadError");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);

  it("reports typed CLI errors for missing/invalid contracts, invalid JSON, read errors, duplicate flags, and stdin overflow", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-liquid-cli-errors-"));
    try {
      const templatePath = join(dir, "ok.liquid");
      const malformedJsonPath = join(dir, "malformed.json");
      const malformedContractPath = join(dir, "not-a-type.json");
      const missingTemplatePath = join(dir, "missing.liquid");
      const missingContextPath = join(dir, "missing-context.json");
      const missingContractPath = join(dir, "missing-contract.json");
      await Promise.all([
        writeFile(templatePath, "{{ user.name }}"),
        writeFile(malformedJsonPath, "{not valid json"),
        writeFile(malformedContractPath, JSON.stringify({ _tag: "NotAType", nope: true })),
      ]);

      const [
        dupRoot,
        dupContext,
        missingContract,
        invalidContract,
        badContextJson,
        badContractJson,
        missingTemplate,
        missingContext,
        missingContractFile,
        stdinTooLarge,
      ] = await Promise.all([
        runCli(["analyze", "-", "--root", dir, "--root", dir]),
        runCli(["render", "-", "--context", malformedJsonPath, "--context", malformedJsonPath]),
        runCli(["check", templatePath]),
        runCli(["check", templatePath, "--contract", malformedContractPath]),
        runCli(["render", templatePath, "--context", malformedJsonPath]),
        runCli(["check", templatePath, "--contract", malformedJsonPath]),
        runCli(["parse", missingTemplatePath]),
        runCli(["render", templatePath, "--context", missingContextPath]),
        runCli(["check", templatePath, "--contract", missingContractPath]),
        runCli(["parse", "-"], "a".repeat(1_000_001)),
      ]);

      expect(dupRoot.status).toBe(2);
      expect(dupRoot.stderr).toContain("Usage:");

      expect(dupContext.status).toBe(2);
      expect(dupContext.stderr).toContain("Usage:");

      expect(missingContract.status).toBe(1);
      expect(JSON.parse(missingContract.stdout).error).toMatchObject({
        _tag: "CliContractError",
        code: "MissingContract",
        message: "check requires --contract",
      });

      expect(invalidContract.status).toBe(1);
      expect(JSON.parse(invalidContract.stdout).error).toMatchObject({
        _tag: "CliContractError",
        code: "InvalidContract",
      });

      expect(badContextJson.status).toBe(1);
      expect(JSON.parse(badContextJson.stdout).error).toMatchObject({
        _tag: "CliJsonError",
        code: "InvalidJSON",
      });

      expect(badContractJson.status).toBe(1);
      expect(JSON.parse(badContractJson.stdout).error).toMatchObject({
        _tag: "CliJsonError",
        code: "InvalidJSON",
      });

      expect(missingTemplate.status).toBe(1);
      expect(JSON.parse(missingTemplate.stdout).error).toMatchObject({
        _tag: "CliReadError",
        code: "ReadError",
      });

      expect(missingContext.status).toBe(1);
      expect(JSON.parse(missingContext.stdout).error).toMatchObject({
        _tag: "CliReadError",
        code: "ReadError",
      });

      expect(missingContractFile.status).toBe(1);
      expect(JSON.parse(missingContractFile.stdout).error).toMatchObject({
        _tag: "CliReadError",
        code: "ReadError",
      });

      expect(stdinTooLarge.status).toBe(1);
      const overflowErr = JSON.parse(stdinTooLarge.stdout).error;
      expect(overflowErr).toMatchObject({
        _tag: "CliReadError",
        code: "ReadError",
      });
      expect(overflowErr.message).toContain("Source length limit exceeded");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15_000);
});

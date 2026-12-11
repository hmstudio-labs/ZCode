import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  agentRuntimeEntries,
  assertAgentRuntime,
  buildCliNpmManifest,
  defaultPackageName,
  parseBuildZcodeCliArgs,
  publishAgentDirectory,
  readmeSource,
} from "./build-zcode-cli.mjs";

const exec = promisify(execFile);

const writeBundle = async (agentDirectory) => {
  await mkdir(agentDirectory, { recursive: true });
  await writeFile(
    join(agentDirectory, "zcode.cjs"),
    `#!/usr/bin/env node
const { createRequire } = require("node:module");
const req = createRequire(__filename);
const playwright = req.resolve("playwright-core/package.json");
import("@zcode/tui").then((mod) => {
  process.stdout.write(JSON.stringify({ playwright, tui: mod.marker }));
}).catch((error) => {
  console.error(error);
  process.exit(1);
});
`,
  );
  await mkdir(join(agentDirectory, "node_modules", "@zcode", "tui", "dist"), { recursive: true });
  await writeFile(
    join(agentDirectory, "node_modules", "@zcode", "tui", "package.json"),
    JSON.stringify({
      name: "@zcode/tui",
      version: "0.0.0",
      type: "module",
      main: "./dist/index.js",
      exports: { ".": "./dist/index.js" },
    }),
  );
  await writeFile(
    join(agentDirectory, "node_modules", "@zcode", "tui", "dist", "index.js"),
    "export const marker = \"fixture-tui\";\n",
  );
  await mkdir(join(agentDirectory, "node_modules", "playwright-core"), { recursive: true });
  await writeFile(
    join(agentDirectory, "node_modules", "playwright-core", "package.json"),
    JSON.stringify({ name: "playwright-core", version: "1.59.1", main: "index.js" }),
  );
  await writeFile(join(agentDirectory, "node_modules", "playwright-core", "index.js"), "module.exports = {};\n");
  for (const entry of agentRuntimeEntries()) {
    if (entry.endsWith(`${join("package.json")}`) && !entry.includes("playwright-core")) {
      const file = join(agentDirectory, entry);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, "{}\n");
    }
  }
};

test("npm manifest stays public and has no install-time dependencies", () => {
  const manifest = buildCliNpmManifest({
    name: "@scope/zcode-cli",
    version: "1.2.3",
    repository: "https://github.com/example/zcode",
  });

  assert.equal(manifest.name, "@scope/zcode-cli");
  assert.equal(manifest.version, "1.2.3");
  assert.deepEqual(manifest.bin, { zcode: "./dist/zcode.cjs" });
  assert.deepEqual(manifest.files, ["dist"]);
  assert.deepEqual(manifest.dependencies, {});
  assert.equal(manifest.private, undefined);
  assert.deepEqual(manifest.repository, { type: "git", url: "https://github.com/example/zcode" });
  assert.equal(readmeSource("@scope/zcode-cli").includes("dist/node_modules"), true);
  assert.equal(readmeSource("@scope/zcode-cli").includes("dist/vendor"), false);
});

test("args default to dist/zcode-cli and reject name or version overrides", () => {
  const options = parseBuildZcodeCliArgs([]);
  assert.equal(options.skipBuild, false);
  assert.equal(options.out.endsWith(`${join("dist", "zcode-cli")}`), true);
  assert.equal(defaultPackageName, "@kyvro/zcode-cli");

  const skip = parseBuildZcodeCliArgs(["--skip-build"]);
  assert.equal(skip.skipBuild, true);
  assert.throws(() => parseBuildZcodeCliArgs(["--name", "@scope/zcode-cli"]), /Unknown option/);
  assert.throws(() => parseBuildZcodeCliArgs(["--version", "9.9.9"]), /Unknown option/);
  assert.throws(() => parseBuildZcodeCliArgs(["--mystery"]), /Unknown option/);
});

test("agent runtime assertion lists every missing sibling package", async () => {
  const agentDirectory = await mkdtemp(join(tmpdir(), "zcode-cli-agent-bad-"));
  try {
    await mkdir(join(agentDirectory, "node_modules", "@zcode", "tui", "dist"), { recursive: true });
    await writeFile(join(agentDirectory, "node_modules", "@zcode", "tui", "dist", "index.js"), "");
    await writeFile(join(agentDirectory, "zcode.cjs"), "");
    await assert.rejects(assertAgentRuntime(agentDirectory), (error) => {
      assert.match(error.message, /playwright-core/);
      assert.match(error.message, /opentui-core-linux-x64/);
      assert.doesNotMatch(error.message, /@zcode\/tui/);
      return true;
    });
  } finally {
    await rm(agentDirectory, { force: true, recursive: true });
  }
});

test("npm pack keeps dist/node_modules and an outside install resolves those packages", async () => {
  const parent = await mkdtemp(join(tmpdir(), "zcode-cli-pack-"));
  const agentDirectory = join(parent, "agent");
  const outRoot = join(parent, "pkg");
  const installRoot = join(parent, "install");
  try {
    await writeBundle(agentDirectory);
    await publishAgentDirectory({
      agentDirectory,
      name: "@scope/zcode-cli",
      outRoot,
      repository: "https://github.com/example/zcode",
      version: "1.2.3",
    });

    const { stdout } = await exec("npm", ["pack", "--json", "--dry-run"], { cwd: outRoot });
    const packed = JSON.parse(stdout);
    const result = Array.isArray(packed) ? packed[0] : packed;
    const paths = new Set(result.files.map((file) => file.path));
    assert.equal(paths.has("dist/zcode.cjs"), true);
    assert.equal(paths.has("dist/node_modules/@zcode/tui/dist/index.js"), true);
    assert.equal(paths.has("dist/node_modules/playwright-core/package.json"), true);
    assert.equal([...paths].some((file) => file === "node_modules/hono/package.json" || file.startsWith("dist/vendor/")), false);

    await exec("npm", ["pack", "--pack-destination", parent], { cwd: outRoot });
    const tarball = join(parent, "scope-zcode-cli-1.2.3.tgz");
    await mkdir(installRoot, { recursive: true });
    await exec("npm", ["install", "--ignore-scripts", tarball], { cwd: installRoot });
    const installedBundle = join(installRoot, "node_modules", "@scope", "zcode-cli", "dist", "zcode.cjs");
    const { stdout: resolved } = await exec(process.execPath, [installedBundle], {
      cwd: installRoot,
      env: { ...process.env, NODE_PATH: "" },
    });
    const payload = JSON.parse(resolved);
    assert.equal(payload.tui, "fixture-tui");
    const playwrightPath = await realpath(payload.playwright);
    const expectedPlaywright = await realpath(
      join(installRoot, "node_modules", "@scope", "zcode-cli", "dist", "node_modules", "playwright-core", "package.json"),
    );
    assert.equal(playwrightPath, expectedPlaywright);
    const manifest = JSON.parse(await readFile(join(outRoot, "package.json"), "utf8"));
    assert.deepEqual(manifest.dependencies, {});
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});

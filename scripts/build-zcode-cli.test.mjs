import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
  readKeyringRuntimeDependencies,
  readmeSource,
} from "./build-zcode-cli.mjs";

const exec = promisify(execFile);

// 从安装后的 dist/zcode.cjs 解析，和 CLI 的 Node 查找顺序一致。
// 服务名不用 ZCode 的真实凭据服务，测完删除条目。
const credentialProbe = `
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";

const bundle = process.env.ZCODE_PROBE_BUNDLE;
if (!bundle) throw new Error("ZCODE_PROBE_BUNDLE is required");
const require = createRequire(bundle);
const keyringEntry = realpathSync(require.resolve("@napi-rs/keyring"));
let directory = dirname(keyringEntry);
let manifest;
for (;;) {
  const candidate = resolve(directory, "package.json");
  try {
    const parsed = JSON.parse(readFileSync(candidate, "utf8"));
    if (parsed.name === "@napi-rs/keyring") {
      manifest = parsed;
      break;
    }
  } catch {
    // 继续向上找包根。
  }
  const parent = dirname(directory);
  if (parent === directory) throw new Error("Unable to locate @napi-rs/keyring package root");
  directory = parent;
}
const loadedPlatforms = [];
for (const name of Object.keys(manifest.optionalDependencies ?? {})) {
  try {
    loadedPlatforms.push(realpathSync(require.resolve(name)));
  } catch {
    // 其他平台的 optional 包不会装到当前系统。
  }
}
if (loadedPlatforms.length === 0) {
  throw new Error("No @napi-rs/keyring platform package resolved from the installed bundle");
}
const { AsyncEntry } = require("@napi-rs/keyring");
const account = "probe-" + randomBytes(8).toString("hex");
const password = "probe-" + randomBytes(16).toString("hex");
const entry = new AsyncEntry("zcode-cli-npm-pack-test", account);
let created = false;
let roundTrip = false;
try {
  await entry.setPassword(password);
  created = true;
  roundTrip = (await entry.getPassword()) === password;
} finally {
  if (created) await entry.deletePassword();
}
process.stdout.write(JSON.stringify({ roundTrip, keyringEntry, loadedPlatforms }));
`;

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

test("npm manifest installs keyring from the resolved package and keeps TUI vendored", () => {
  const keyring = readKeyringRuntimeDependencies();
  const manifest = buildCliNpmManifest({
    name: "@scope/zcode-cli",
    version: "1.2.3",
    repository: "https://github.com/example/zcode",
    keyring,
  });

  assert.equal(manifest.name, "@scope/zcode-cli");
  assert.equal(manifest.version, "1.2.3");
  assert.deepEqual(manifest.bin, { zcode: "./dist/zcode.cjs" });
  assert.deepEqual(manifest.files, ["dist"]);
  assert.equal(manifest.private, undefined);
  assert.deepEqual(manifest.repository, { type: "git", url: "https://github.com/example/zcode" });
  assert.deepEqual(manifest.dependencies, { "@napi-rs/keyring": keyring.version });
  assert.deepEqual(manifest.optionalDependencies, keyring.optionalDependencies);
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
    await mkdir(join(agentDirectory, "node_modules", "@napi-rs", "keyring"), { recursive: true });
    await writeFile(join(agentDirectory, "node_modules", "@napi-rs", "keyring", "package.json"), "{}");
    await mkdir(join(agentDirectory, "node_modules", "@napi-rs", "keyring-darwin-arm64"), { recursive: true });
    await writeFile(
      join(agentDirectory, "node_modules", "@napi-rs", "keyring-darwin-arm64", "package.json"),
      "{}",
    );
    await mkdir(join(agentDirectory, "node_modules", "@napi-rs", "not-keyring"), { recursive: true });
    await writeFile(join(agentDirectory, "node_modules", "@napi-rs", "not-keyring", "package.json"), "{}");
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
    assert.equal([...paths].some((file) => file.startsWith("dist/node_modules/@napi-rs/keyring")), false);
    assert.equal(paths.has("dist/node_modules/@napi-rs/not-keyring/package.json"), true);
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
    const { stdout: credential } = await exec(process.execPath, ["--input-type=module", "-e", credentialProbe], {
      cwd: installRoot,
      timeout: 30_000,
      env: { ...process.env, NODE_PATH: "", ZCODE_PROBE_BUNDLE: installedBundle },
    });
    const credentialResult = JSON.parse(credential);
    assert.equal(credentialResult.roundTrip, true);
    const installReal = await realpath(installRoot);
    const keyringReal = await realpath(credentialResult.keyringEntry);
    assert.equal(keyringReal.startsWith(`${installReal}/`), true);
    assert.equal(keyringReal.includes(`${join("dist", "node_modules", "@napi-rs")}`), false);
    assert.equal(credentialResult.loadedPlatforms.length > 0, true);
    for (const platform of credentialResult.loadedPlatforms) {
      const platformReal = await realpath(platform);
      assert.equal(platformReal.startsWith(`${installReal}/`), true);
    }
  } finally {
    await rm(parent, { force: true, recursive: true });
  }
});

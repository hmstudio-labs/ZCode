#!/usr/bin/env node
// npm 发行包只发布官方 Agent 目录。zcode.cjs 与 node_modules 同级，非 SEA 的
// import("@zcode/tui") / import("playwright-core") 不用改加载器。
// 服务端依赖由 copyRuntimeNodeModules 写到临时包根，不进入 npm 包。
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { opentuiNativePackageForTarget } from "../apps/zcode-cli/packages/cli/scripts/sea-tui-assets.mjs";
import { supportedTargets } from "../apps/zcode-cli/packages/cli/scripts/sea-targets.mjs";
import { copyRuntimeNodeModules, stageTuiRuntime } from "./zcode-distribution/assets.mjs";

const root = resolve(import.meta.dirname, "..");
const defaultOutDirectory = resolve(root, "dist", "zcode-cli");
export const defaultPackageName = "@kyvro/zcode-cli";
const bundleTargetEngines = ">=22.16.0";

const usage = `Usage:
  node scripts/build-zcode-cli.mjs
  node scripts/build-zcode-cli.mjs --skip-build
  node scripts/build-zcode-cli.mjs --out dist/zcode-cli

Options:
  --skip-build         Reuse apps/zcode-cli/packages/cli/dist. Still stages dependencies.
  --out <dir>          Staging directory. Defaults to dist/zcode-cli.
  --repository <url>   Optional repository URL written into package.json.
The package name is ${defaultPackageName}. The version is apps/zcode-cli/package.json.
  --help, -h           Show this help.
`;

export const agentRuntimeEntries = () => [
  join("node_modules", "@zcode", "tui", "dist", "index.js"),
  join("node_modules", "playwright-core", "package.json"),
  ...supportedTargets.map((target) =>
    join("node_modules", ...opentuiNativePackageForTarget(target).split("/"), "package.json"),
  ),
];

const readValue = (argv, arg, index) => {
  if (arg.includes("=")) {
    return { nextIndex: index, value: arg.slice(arg.indexOf("=") + 1) };
  }
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) {
    throw new Error(`Missing value for ${arg}`);
  }
  return { nextIndex: index + 1, value };
};

export const parseBuildZcodeCliArgs = (argv) => {
  const options = {
    help: false,
    out: defaultOutDirectory,
    repository: undefined,
    skipBuild: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") continue;
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--skip-build") {
      options.skipBuild = true;
      continue;
    }
    if (arg === "--out" || arg.startsWith("--out=")) {
      const parsed = readValue(argv, arg, index);
      options.out = resolve(root, parsed.value);
      index = parsed.nextIndex;
      continue;
    }
    if (arg === "--repository" || arg.startsWith("--repository=")) {
      const parsed = readValue(argv, arg, index);
      options.repository = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    throw new Error(`Unknown option "${arg}". Run with --help for usage.`);
  }

  return options;
};

const keyringPackageName = "@napi-rs/keyring";

// 版本和平台包列表来自当前解析到的 @napi-rs/keyring，不在脚本里写死。
// 官方 TUI 收集不会带上它的 optionalDependencies，所以交给 npm 安装。
export const readKeyringRuntimeDependencies = () => {
  const cliPackageJson = resolve(root, "apps/zcode-cli/packages/cli/package.json");
  const cliManifest = JSON.parse(readFileSync(cliPackageJson, "utf8"));
  const declared = cliManifest.dependencies?.[keyringPackageName];
  const packageJsonPath = createRequire(cliPackageJson).resolve(`${keyringPackageName}/package.json`);
  const manifest = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  const optionalDependencies = manifest.optionalDependencies ?? {};
  if (typeof manifest.version !== "string" || Object.keys(optionalDependencies).length === 0) {
    throw new Error(`${keyringPackageName} is missing a version or platform packages.`);
  }
  if (declared !== manifest.version) {
    throw new Error(
      `${keyringPackageName} resolved ${manifest.version}, but @zcode/cli depends on ${declared}.`,
    );
  }
  return { version: manifest.version, optionalDependencies: { ...optionalDependencies } };
};

export const buildCliNpmManifest = ({ name, version, repository, keyring }) => ({
  name,
  version,
  description: "zcode CLI as a self-contained npm package. Runtime dependencies sit beside dist/zcode.cjs.",
  license: "Apache-2.0",
  ...(repository ? { repository: { type: "git", url: repository } } : {}),
  bin: { zcode: "./dist/zcode.cjs" },
  files: ["dist"],
  engines: { node: bundleTargetEngines },
  publishConfig: { access: "public" },
  dependencies: { [keyringPackageName]: keyring.version },
  optionalDependencies: keyring.optionalDependencies,
});

export const readmeSource = (name) => `# ${name}

Self-contained npm distribution of the zcode CLI. The official Agent bundle is
\`dist/zcode.cjs\`. Its TUI runtime and Playwright driver are in
\`dist/node_modules\`, next to that file. \`@napi-rs/keyring\` and its platform
packages are installed by npm so the OS credential store can load.

## Install

\`\`\`
npm install -g ${name}
\`\`\`

## Run

\`\`\`
zcode --version
zcode --help
\`\`\`

Requires Node.js ${bundleTargetEngines}.
`;

export const removeStagedKeyringCopies = async (agentDirectory) => {
  const scope = resolve(agentDirectory, "node_modules", "@napi-rs");
  const entries = await readdir(scope).catch(() => []);
  await Promise.all(
    entries
      .filter((entry) => entry === "keyring" || entry.startsWith("keyring-"))
      .map((entry) => rm(resolve(scope, entry), { force: true, recursive: true })),
  );
};

export const assertAgentRuntime = async (agentDirectory) => {
  const missing = [];
  for (const entry of agentRuntimeEntries()) {
    const entryPath = resolve(agentDirectory, entry);
    const entryStat = await stat(entryPath).catch(() => null);
    if (!entryStat?.isFile()) missing.push(entry);
  }
  const bundleStat = await stat(resolve(agentDirectory, "zcode.cjs")).catch(() => null);
  if (!bundleStat?.isFile()) missing.push("zcode.cjs");
  if (missing.length > 0) {
    throw new Error(`Agent runtime is missing required entries:\n  ${missing.join("\n  ")}`);
  }
};

export const publishAgentDirectory = async ({ agentDirectory, outRoot, name, version, repository }) => {
  // 官方收集进来的 Keyring 没有平台二进制，留在 dist/node_modules 会挡住 npm 安装的完整副本。
  await removeStagedKeyringCopies(agentDirectory);
  await assertAgentRuntime(agentDirectory);
  const keyring = readKeyringRuntimeDependencies();
  await rm(outRoot, { force: true, recursive: true });
  await mkdir(outRoot, { recursive: true });
  await cp(agentDirectory, resolve(outRoot, "dist"), { recursive: true });
  await chmod(resolve(outRoot, "dist", "zcode.cjs"), 0o755);
  await writeFile(
    resolve(outRoot, "package.json"),
    `${JSON.stringify(buildCliNpmManifest({ name, version, repository, keyring }), null, 2)}\n`,
  );
  await writeFile(resolve(outRoot, "README.md"), readmeSource(name));
  await cp(resolve(root, "LICENSE"), resolve(outRoot, "LICENSE"));
  return { name, outRoot, version };
};

const run = (command, args) => {
  const rendered = [command, ...args].join(" ");
  console.log(`[zcode-cli] ${rendered}`);
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit" });
  if (result.error) {
    throw new Error(`${rendered} failed: ${result.error.message}`, { cause: result.error });
  }
  if (result.status !== 0) {
    throw new Error(`${rendered} failed`);
  }
};

const assertFile = async (file, label) => {
  const fileStat = await stat(file).catch(() => null);
  if (!fileStat?.isFile()) throw new Error(`Missing ${label}: ${file}`);
};

const readCliVersion = async () => {
  const manifest = JSON.parse(await readFile(resolve(root, "apps/zcode-cli/package.json"), "utf8"));
  if (typeof manifest.version !== "string" || !manifest.version.trim()) {
    throw new Error("apps/zcode-cli/package.json is missing a version.");
  }
  return manifest.version;
};

const buildCliOutputs = () => {
  run("pnpm", ["--filter", "@zcode/cli...", "build"]);
  // 这两个包没有 build script。stageTuiRuntime 读它们的 dist，和统一发行包在
  // pnpm typecheck 之后才能组装是同一前提。
  run("pnpm", ["exec", "tsc", "-b", "packages/shared"]);
  run("pnpm", ["exec", "tsc", "-p", "packages/model-option-map"]);
};

const stageOfficialAgent = async () => {
  const agentBundle = resolve(root, "apps/zcode-cli/packages/cli/dist/zcode.cjs");
  const agentProvider = resolve(root, "apps/zcode-cli/packages/cli/dist/provider");
  await assertFile(agentBundle, "agent bundle");
  await assertFile(resolve(agentProvider, "zcode-builtin.json"), "Agent provider config");
  await assertFile(
    resolve(root, "apps/zcode-cli/packages/cli/dist/THIRD-PARTY-NOTICES.md"),
    "third-party notices",
  );

  const parent = await mkdtemp(join(tmpdir(), "zcode-cli-npm-"));
  const packageRoot = resolve(parent, "zcode");
  try {
    await mkdir(resolve(packageRoot, "agent"), { recursive: true });
    await cp(agentBundle, resolve(packageRoot, "agent", "zcode.cjs"));
    await chmod(resolve(packageRoot, "agent", "zcode.cjs"), 0o755);
    await cp(agentProvider, resolve(packageRoot, "agent/provider"), { recursive: true });
    await cp(
      resolve(root, "apps/zcode-cli/packages/cli/dist/THIRD-PARTY-NOTICES.md"),
      resolve(packageRoot, "agent/THIRD-PARTY-NOTICES.md"),
    );
    await stageTuiRuntime(packageRoot);
    await copyRuntimeNodeModules(packageRoot);
    return { packageRoot, agentDirectory: resolve(packageRoot, "agent") };
  } catch (error) {
    await rm(parent, { force: true, recursive: true });
    throw error;
  }
};

export const buildZcodeCliPackage = async ({
  out = defaultOutDirectory,
  repository,
  skipBuild = false,
} = {}) => {
  if (!skipBuild) buildCliOutputs();
  const publishedVersion = await readCliVersion();
  const { packageRoot, agentDirectory } = await stageOfficialAgent();
  try {
    return await publishAgentDirectory({
      agentDirectory,
      name: defaultPackageName,
      outRoot: resolve(out),
      repository,
      version: publishedVersion,
    });
  } finally {
    await rm(dirname(packageRoot), { force: true, recursive: true });
  }
};

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isDirectRun) {
  try {
    const options = parseBuildZcodeCliArgs(process.argv.slice(2));
    if (options.help) {
      console.log(usage);
    } else {
      const result = await buildZcodeCliPackage(options);
      console.log(`[zcode-cli] staged ${result.name}@${result.version} at ${result.outRoot}`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

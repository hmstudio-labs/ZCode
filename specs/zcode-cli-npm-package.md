# ZCode CLI npm package

## Product rules

- The public package is an npm distribution of the Agent CLI only. It does not include the Web client, the HTTP server, or `bin/zcode.mjs`.
- `zcode` is `dist/zcode.cjs`, the same bundle produced by `pnpm --filter @zcode/cli... build` (`apps/zcode-cli/packages/cli/scripts/build.mjs`). This package does not compile the CLI a second way and does not change esbuild `external` entries.
- Runtime dependencies are the official Agent tree. `stageTuiRuntime` and `copyRuntimeNodeModules` run against a temporary package root. Only that root's `agent/` directory is published, as `dist/`. `dist/zcode.cjs` and `dist/node_modules` are siblings, matching `agent/zcode.cjs` and `agent/node_modules`.
- The Agent runtime loaders stay on the upstream non-SEA imports (`import("@zcode/tui")` and `import("playwright-core")`). This package must not add a vendor path or another loader branch.
- `@zcode/tui` and `playwright-core` ship inside `dist/node_modules`. The server runtime copied to the temporary package root (`hono`, `ssh2`, `node-pty`, and the rest of `copyRuntimeNodeModules`) is not published. `patchNodePtyPrebuilds` stays on the server tree and is not applied to this package.
- `@napi-rs/keyring` stays external in the CLI bundle. The official TUI collector copies the package because `@zcode/shared` depends on it, but it does not copy that package's `optionalDependencies`, so the platform `.node` files are absent and login reports `System credential storage is unavailable`. npm installs `@napi-rs/keyring` and those platform packages instead. Their versions come from the resolved `@napi-rs/keyring` package, and any copy under `dist/node_modules/@napi-rs` is removed so it cannot shadow the npm install. OpenTUI's optional native packages are already collected per target by `stageTuiRuntime`; this package does not publish extra platform packages of its own.
- The npm package name is `@kyvro/zcode-cli`. The version is `apps/zcode-cli/package.json`, the same value embedded as `__CLI_VERSION__`. Neither can be overridden at publish time.

## Ownership

`scripts/build-zcode-cli.mjs` owns npm assembly and the tarball layout. Dependency collection stays in `scripts/zcode-distribution/assets.mjs`. The CLI bundle remains owned by `@zcode/cli`'s build script. No runtime module gains a packaging branch.

```text
pnpm --filter @zcode/cli... build
        │
        ▼
apps/zcode-cli/packages/cli/dist/zcode.cjs
        │
        ▼
temporary package root
  agent/zcode.cjs
  agent/node_modules/     stageTuiRuntime + copyRuntimeNodeModules
  node_modules/           server runtime, discarded
        │
        ▼
dist/zcode-cli/dist/      published agent directory
```

Node resolves external packages from `dist/zcode.cjs` by walking `dist/node_modules` first. An install outside this repository must not fall back to the workspace `node_modules`.

`@zcode/shared` and `@zcode/model-option-map` have no `build` script. Their `dist/` is produced with `tsc` before `stageTuiRuntime`, because that collector reads those built files. This is the same input the unified distribution needs after `pnpm typecheck`.

## Acceptance

1. `npm pack` of the staged directory lists `dist/zcode.cjs`, `dist/node_modules/@zcode/tui/dist/index.js`, and `dist/node_modules/playwright-core/package.json`. It does not list `dist/vendor`, `dist/node_modules/@napi-rs/keyring`, or a package-root `node_modules`.
2. Installing that tarball outside the repository resolves `@zcode/tui` and `playwright-core` from `dist/node_modules`, and loads `@napi-rs/keyring` plus the current platform package from the npm install. A credential write followed by a read returns the same value.
3. Official loader sources match `upstream/main` for `tui-runtime-loader.ts` and `sea-playwright-runtime.ts`.
4. CLI boot (`zcode --version`) is checked on a real staged bundle when the workspace build is available. TUI interaction, headless execution, Playwright browser launch, and session resume need a built bundle and are not implied by the pack fixture.

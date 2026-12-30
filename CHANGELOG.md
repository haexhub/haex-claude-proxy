# Changelog

## [0.9.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.8.1...v0.9.0) (2026-12-30)


### Features

* add Claude 5.6 / Fable 5.2 models and bump-proof the login URL match ([7e24758](https://github.com/haexhub/haex-claude-proxy/commit/7e24758c3f6962a4859518b93af7bab21fec0759))


### Bug Fixes

* remove the temporary credential home when spawning the CLI throws ([efc75e2](https://github.com/haexhub/haex-claude-proxy/commit/efc75e21c1b554b5a013071c3b84c830325cccd9))
* send prompts over 100 KB via stdin and survive a failed spawn ([d85dc46](https://github.com/haexhub/haex-claude-proxy/commit/d85dc463936935fe90f51ee4c91abdc215cafcb7))
* send prompts over 100 KB via stdin and survive a failed spawn ([a7efba4](https://github.com/haexhub/haex-claude-proxy/commit/a7efba496fff4b4b060a8a091c1f2722461a6a0e))
* update the claude CLI to 2.1.358 and let Dependabot bump it ([6a6bee5](https://github.com/haexhub/haex-claude-proxy/commit/6a6bee57372c579653e2d7c5e863d7b571e1837c))

## [0.8.1](https://github.com/haexhub/haex-claude-proxy/compare/v0.8.0...v0.8.1) (2026-10-16)


### Bug Fixes

* give the CLI read access to the request's image directory ([4a35d6f](https://github.com/haexhub/haex-claude-proxy/commit/4a35d6fa3b727c7f724fbb762976238c6994cb8b))
* give the CLI read access to the request's image directory ([c0ce661](https://github.com/haexhub/haex-claude-proxy/commit/c0ce6613f40ab2eeac96ba2fa4502a6cfb4c3b76))
* give the CLI read access to the request's image directory ([adf0470](https://github.com/haexhub/haex-claude-proxy/commit/adf0470bc80a9f30c01cd808472ce47c86b33845))

## [0.8.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.7.0...v0.8.0) (2026-10-13)


### Features

* bump claude CLI to 2.1.296 for Opus 5.5 / Fable 5.1 ([ffff613](https://github.com/haexhub/haex-claude-proxy/commit/ffff613976da8a6caa979bc26c7b2ab8b1a2b9b2))
* bump claude CLI to 2.1.296 for Opus 5.5 / Fable 5.1 ([b5f8d54](https://github.com/haexhub/haex-claude-proxy/commit/b5f8d54f04857725c16a1d0ecd9f0dd731f68e1f))

## [0.7.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.8...v0.7.0) (2026-10-11)


### Features

* advertise the Claude 5.5 / 5.1 models ([3f9d220](https://github.com/haexhub/haex-claude-proxy/commit/3f9d220d5fc55c81f5cecfe4b5d8a0250c6ba47a))
* advertise the Claude 5.5 / 5.1 models ([c8ce5e2](https://github.com/haexhub/haex-claude-proxy/commit/c8ce5e276d9af0a5eab27092e68a47c8bc026aa2))

## [0.6.8](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.7...v0.6.8) (2026-08-31)


### Bug Fixes

* kill orphaned claude CLI subprocess when the client disconnects ([c2b7466](https://github.com/haexhub/haex-claude-proxy/commit/c2b7466b0289c5bd0b0e03ef359a23a051777e5e))
* kill orphaned claude CLI subprocess when the client disconnects ([e0df2eb](https://github.com/haexhub/haex-claude-proxy/commit/e0df2eb3590ef252320e85b60384ce3e633edce2))

## [0.6.7](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.6...v0.6.7) (2026-08-24)


### Bug Fixes

* erkenne 'weekly limit'-Meldung als 429 ([bf98ae6](https://github.com/haexhub/haex-claude-proxy/commit/bf98ae69ddce71ab275ccbc20c052757691fe268))
* erkenne auch 'weekly limit'-Meldung der CLI als 429 ([4e6d053](https://github.com/haexhub/haex-claude-proxy/commit/4e6d0530f5a102da53bcc830f7cfe6108f9ca07d))

## [0.6.6](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.5...v0.6.6) (2026-08-20)


### Bug Fixes

* emailAddress in accountInfo kam nie an ([4a8e2f4](https://github.com/haexhub/haex-claude-proxy/commit/4a8e2f40f2709a1ec2eb4abb0ef8f12575ab6839))
* oauth/profile Response hat kein emailAddress-Feld, nur account.email ([938bc4d](https://github.com/haexhub/haex-claude-proxy/commit/938bc4dcf36ceb0460f2572fa858dadb98139e0c))

## [0.6.5](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.4...v0.6.5) (2026-08-12)


### Bug Fixes

* **home-lock:** retroactive release-please marker for [#47](https://github.com/haexhub/haex-claude-proxy/issues/47) ([62ca51f](https://github.com/haexhub/haex-claude-proxy/commit/62ca51fb8ca693f94cb5d8759dce4224017fa5f6))
* **home-lock:** serialize only near token expiry, otherwise real parallelism ([ef79564](https://github.com/haexhub/haex-claude-proxy/commit/ef79564eacab730a03a3dd7aa9bbf085ea776cc5))

## [0.6.4](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.3...v0.6.4) (2026-07-29)


### Bug Fixes

* **sse:** stream structured output as tool_use, not empty text ([88746ba](https://github.com/haexhub/haex-claude-proxy/commit/88746ba4c9f5c48b84d6d8bb0130a87288fb9dda))
* **sse:** stream structured output as tool_use, not empty text ([88c94dc](https://github.com/haexhub/haex-claude-proxy/commit/88c94dcdc9dbf68a7b26fe46298faabf6721a11d))

## [0.6.3](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.2...v0.6.3) (2026-07-29)


### Bug Fixes

* **models:** update stale model list, reject unknown models before CLI spawn ([1dc25cd](https://github.com/haexhub/haex-claude-proxy/commit/1dc25cd5a0e29dbf0eb8e137eea49c2cedb422ca))
* **models:** update stale model list, reject unknown models before CLI spawn ([ddd96b6](https://github.com/haexhub/haex-claude-proxy/commit/ddd96b6218b6435b3e9f27b66e81e55486338d9c))

## [0.6.2](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.1...v0.6.2) (2026-07-29)


### Bug Fixes

* address CodeRabbit review on PR [#35](https://github.com/haexhub/haex-claude-proxy/issues/35) ([89f6420](https://github.com/haexhub/haex-claude-proxy/commit/89f64204b941189f8f3a97fde8e356d992c15bb2))

## [0.6.1](https://github.com/haexhub/haex-claude-proxy/compare/v0.6.0...v0.6.1) (2026-07-25)


### Bug Fixes

* Healthcheck-Script statt kaputtem Inline-HealthCmd ([2856455](https://github.com/haexhub/haex-claude-proxy/commit/2856455d98f828a176a48db80ec1ca9e26e92580))
* Healthcheck-Script statt kaputtem Inline-HealthCmd ([498b7cc](https://github.com/haexhub/haex-claude-proxy/commit/498b7ccc9dca0088747f2c31f56e7d5654b83bec))

## [0.6.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.5.1...v0.6.0) (2026-07-24)


### Features

* bridge real MCP tool calls through the claude CLI ([d7c46e5](https://github.com/haexhub/haex-claude-proxy/commit/d7c46e5e5be83077ea423c252b0c27b3a93386c7))


### Bug Fixes

* aktualisiere DEFAULT_AVAILABLE_MODELS auf aktuelle Claude-Modelle ([9c57f5d](https://github.com/haexhub/haex-claude-proxy/commit/9c57f5df270017098bedec73b9813816bd9965ad))
* aktualisiere DEFAULT_AVAILABLE_MODELS auf aktuelle Claude-Modelle ([2bdf837](https://github.com/haexhub/haex-claude-proxy/commit/2bdf83784db5bbd29972c46273c5f3990eace945))
* defer MCP bridge config write past image validation ([3c50a0e](https://github.com/haexhub/haex-claude-proxy/commit/3c50a0e7e85a5049e2db514032fb945461d05446))

## [0.5.1](https://github.com/haexhub/haex-claude-proxy/compare/v0.5.0...v0.5.1) (2026-07-21)


### Bug Fixes

* **vision:** close two [@path](https://github.com/path) scan gaps + reject non-base64 image sources ([dc3325c](https://github.com/haexhub/haex-claude-proxy/commit/dc3325c2cbed902eace00d9f29290518b3cf77e2))
* **vision:** reject [@path](https://github.com/path) file mentions in caller text; plug temp-file leak ([1f6f9e4](https://github.com/haexhub/haex-claude-proxy/commit/1f6f9e4af9e60e7e61ed6018c0c1f953e94b4c8a))

## [0.5.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.4.0...v0.5.0) (2026-07-20)


### Features

* expose authenticated account info on /setup/status ([eae7bed](https://github.com/haexhub/haex-claude-proxy/commit/eae7bed177e20b12af3d7511e1047c8032b1601a))

## [0.4.0](https://github.com/haexhub/haex-claude-proxy/compare/v0.3.0...v0.4.0) (2026-06-28)


### Features

* **auth:** DB-backed credentials with RLS + ephemeral tmpfs HOME ([#3](https://github.com/haexhub/haex-claude-proxy/issues/3)) ([79e43fa](https://github.com/haexhub/haex-claude-proxy/commit/79e43fae21447c5c427e07ca84f24aff95b319c9))
* **auth:** forward Anthropic api_key requests instead of spawning claude ([#4](https://github.com/haexhub/haex-claude-proxy/issues/4)) ([291b5dc](https://github.com/haexhub/haex-claude-proxy/commit/291b5dc038a2975caf3da56a10cf951b2c1b753d))
* **auth:** multi-tenant session-token resolver ([4d0e1ab](https://github.com/haexhub/haex-claude-proxy/commit/4d0e1ab15f691e9ae36206f63a41441b1b4d0817))
* **setup:** web-driven `claude auth login` via /setup/* endpoints ([#6](https://github.com/haexhub/haex-claude-proxy/issues/6)) ([d98a91a](https://github.com/haexhub/haex-claude-proxy/commit/d98a91aa94cf65604181ff386f4e752bfe007a20))
* wire structured-output tool schema through to claude --json-schema ([c265416](https://github.com/haexhub/haex-claude-proxy/commit/c2654161e95ba090b56c1b0a13fab32a09d1ccd3))


### Bug Fixes

* bump pinned claude CLI to 2.1.191 ([f1cec44](https://github.com/haexhub/haex-claude-proxy/commit/f1cec44e9fc0f1c0f9b3067e3f7dfe5b502aad0e))
* **cli-format:** add OpenAI&lt;-&gt;Anthropic helpers + drop tool inlining ([#2](https://github.com/haexhub/haex-claude-proxy/issues/2)) ([3d4fb4b](https://github.com/haexhub/haex-claude-proxy/commit/3d4fb4b1e1f6c64a676b19708338a265f12657bf))
* **docker:** chown PROXY_CREDENTIALS_HOME before dropping to node user ([0c2091c](https://github.com/haexhub/haex-claude-proxy/commit/0c2091c5450c36de275c77df1f9b7bba0c3594dc))
* ignore stale exit events from a process reset() already killed ([a2bd760](https://github.com/haexhub/haex-claude-proxy/commit/a2bd760352b174f1ebd93bb23935c802bd1aa466))
* serialize claude invocations sharing a credential HOME ([c5a3cbe](https://github.com/haexhub/haex-claude-proxy/commit/c5a3cbe79e6a2cef80776ce949702ee3c7fb6d4b))
* stop dropping the system prompt on POST /v1/messages ([a43f246](https://github.com/haexhub/haex-claude-proxy/commit/a43f24658cb1f8be06c98a3c2911d10607eca5c9))

## 0.3.0 — Unreleased

**Breaking config change.** `DATABASE_URL` and `SPECIFYR_SECRET_KEY` are no
longer recognised in the proxy core. Pg+AES credential resolution moved to a
separate package, `haex-claude-proxy-resolver-pg`.

### Added

- Pluggable credential resolvers via `PROXY_RESOLVER` env var.
- `file` resolver (new default) — single-user, reads from
  `$PROXY_CREDENTIALS_HOME/.claude/.credentials.json`. No DB, no crypto, no
  token handling.
- `token-map` resolver — static `token → home` map loaded once at boot from a
  JSON file pointed at by `PROXY_TOKEN_MAP`. To rotate tokens, restart the
  proxy.
- External resolver loading: any non-builtin `PROXY_RESOLVER` value is treated
  as an NPM module name (or import specifier) and loaded via dynamic
  `import()`. The module must export `create(env)` returning
  `{ name, resolve, writeback? }`.
- `src/resolvers/types.md` — the resolver contract.
- Contract: `persistent?: boolean` field on the `oauth_claude` result. When
  `true`, the server keeps the resolver's HOME directory across requests
  (used by `file` and `token-map`). Default (`undefined` or `false`) means
  the server `rm -rf`s HOME after the spawn exits.
- Contract: resolvers may attach internal state to result objects using
  `_`-prefixed keys (e.g. `_originalPlaintext`); the server ignores them.
- `.gitignore` entry for `.worktrees/`.

### Removed

- `src/auth.js`, `src/crypto.js`, `test/auth.test.js` — moved to the
  `haex-claude-proxy-resolver-pg` plugin.
- `pg` from `dependencies` — proxy core has no runtime deps.
- Built-in `pg-encrypted` resolver case (now an external module).
- `DATABASE_URL` / `SPECIFYR_SECRET_KEY` / `CREDENTIALS_ROOT` handling in
  `server.js`.

### Migration

- Specifyr-style multi-tenant deploys: install the plugin and set
  `PROXY_RESOLVER=haex-claude-proxy-resolver-pg`. Other env vars
  (`DATABASE_URL`, `SPECIFYR_SECRET_KEY`, `CREDENTIALS_ROOT`) keep their
  meaning inside the plugin.
- Single-user deploys: `PROXY_RESOLVER=file PROXY_CREDENTIALS_HOME=$HOME` is
  the new minimal config.

#!/usr/bin/env node
/**
 * haex-claude-proxy — Anthropic-API-compatible HTTP server that wraps the
 * `claude` CLI as a subprocess. Lets any Anthropic-API client (e.g.
 * hermes-agent) consume a Claude Pro/Max subscription via OAuth tokens
 * instead of a paid API key.
 *
 *   client (--provider              this proxy                   claude CLI
 *           anthropic +                                          (uses OAuth)
 *           ANTHROPIC_BASE_URL=
 *           http://this:8080)       POST /v1/messages    →       api.anthropic.com
 *               ↓ HTTP                  ↓ subprocess
 *               POST /v1/messages   ←   claude --print …
 *                                       (json or stream-json)
 *
 * Endpoints:
 *   POST /v1/messages   Anthropic Messages API. Translates Anthropic body to
 *                       a `claude` invocation and translates the response back.
 *                       A request's structured-output tool (named
 *                       `final_result`, e.g. pydantic-ai's `output_type=`) is
 *                       wired through natively via `--json-schema`, and the
 *                       result comes back as a `tool_use` content block.
 *                       Other, caller-defined function tools (meant for the
 *                       model to call mid-reasoning and get a result back)
 *                       are NOT wired through — that needs a multi-turn
 *                       tool_use ⇄ tool_result loop this single-shot
 *                       `--print` wrapper doesn't implement; claude runs with
 *                       `--allowed-tools ""` and the model just never sees
 *                       those tool definitions at all.
 *   GET  /v1/models     Static list of OAuth-account-available models. Claude
 *                       Code 2.1+ probes this on startup; without it every
 *                       `--model X` fails with a misleading "may not exist"
 *                       error. List is hardcoded (or PROXY_AVAILABLE_MODELS
 *                       env override) — the public endpoint requires an API
 *                       key and isn't reachable from OAuth credentials. The
 *                       same list also gates POST /v1/messages and
 *                       /v1/chat/completions: an unknown `model` is rejected
 *                       immediately instead of reaching the claude subprocess.
 *   GET  /v1/models/{id} Single-model lookup against the same list.
 *   GET  /healthz       Liveness check + a synthetic `claude --version`.
 *
 * Auth (pluggable resolver — see src/resolvers/):
 *   - PROXY_RESOLVER picks the resolver implementation at boot
 *     (default: 'file'). Builtins: 'file', 'token-map'. Any other
 *     value is loaded as an npm module (e.g. the separate
 *     `haex-claude-proxy-resolver-pg` package for multi-tenant
 *     Postgres + AES-GCM).
 *   - The resolver owns request → credentials mapping. The server
 *     just stages the HOME the resolver returns, spawns claude, and
 *     calls resolver.writeback() after exit so refreshed tokens can
 *     be persisted.
 *   - When the resolver returns `persistent: true`, HOME is treated
 *     as its persistent store and the server skips the post-spawn
 *     `rm -rf` step (otherwise the next request would 503).
 *
 * Streaming: when the request has `stream: true`, the proxy spawns claude
 * with `--output-format stream-json --include-partial-messages` and pipes the
 * native Anthropic SSE events claude emits straight back to the caller.
 */
import http from "node:http";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  validateMessagesBody,
  anthropicMessagesToPrompt,
  anthropicMessagesToImagePrompt,
  hasImageBlocks,
  hasCallerPathMention,
  buildClaudeArgs,
  buildMcpBridgeConfig,
  claudeJsonToAnthropic,
  extractFunctionTools,
  extractOutputToolSchema,
  extractToolCallback,
  mapClaudeStreamEvent,
  openAIBodyToAnthropic,
  anthropicToOpenAIResponse,
} from "./cli-format.js";
import { acquireHomeLockIfStale } from "./home-lock.js";
import { createResolver } from "./resolvers/index.js";
import { createSetupController } from "./setup-login.js";
import { createAccountInfoReader } from "./account-info.js";
import { checkBearer, extractBearer } from "./setup-auth.js";

const PORT = Number(process.env.PORT ?? 8080);
const HOST = process.env.HOST ?? "0.0.0.0";
const CLAUDE_BIN = process.env.CLAUDE_BIN ?? "claude";

/**
 * Linux rejects a single command-line argument over 128 KiB (MAX_ARG_STRLEN)
 * with E2BIG. The prompt used to be passed as `--print <prompt>`, so one large
 * request (e.g. ~78k Cyrillic characters = ~156 KB) made `spawn` throw — and
 * because that throw is synchronous inside an async handler, it took the whole
 * process down with every in-flight request. Prompts over this size are now
 * written to the CLI's stdin instead (`claude --print` reads the prompt from
 * stdin when no prompt argument is given); smaller ones keep using argv.
 */
const MAX_ARGV_PROMPT_BYTES = 100_000;

function spawnClaudePrint(cliArgs, promptText, env) {
  const viaStdin = Buffer.byteLength(promptText, "utf8") > MAX_ARGV_PROMPT_BYTES;
  const proc = spawn(CLAUDE_BIN, viaStdin ? [...cliArgs, "--print"] : [...cliArgs, "--print", promptText], {
    stdio: [viaStdin ? "pipe" : "ignore", "pipe", "pipe"],
    env,
  });
  if (viaStdin) {
    // The CLI may exit (or be killed on client disconnect) before reading it all.
    proc.stdin.on("error", () => {});
    proc.stdin.end(promptText);
  }
  return proc;
}

// Models advertised on GET /v1/models. Claude Code 2.1+ probes this endpoint
// at startup; if it returns 404 or an empty list, every `--model X` invocation
// fails with the misleading "selected model may not exist" error — even for
// models the OAuth account actually has access to.
//
// We serve a static list because the proxy is OAuth-only and the per-account
// model entitlements aren't reachable via the public /v1/models endpoint
// (which requires an API key). Override with PROXY_AVAILABLE_MODELS as a
// comma-separated list of `id` or `id:Display Name` entries.
const DEFAULT_AVAILABLE_MODELS = [
  { id: "claude-fable-5-2",          display_name: "Claude Fable 5.2",  created_at: "2026-12-01T00:00:00Z" },
  { id: "claude-opus-5-6",           display_name: "Claude Opus 5.6",   created_at: "2026-12-01T00:00:00Z" },
  { id: "claude-sonnet-5-6",         display_name: "Claude Sonnet 5.6", created_at: "2026-12-01T00:00:00Z" },
  { id: "claude-fable-5-1",          display_name: "Claude Fable 5.1",  created_at: "2026-09-01T00:00:00Z" },
  { id: "claude-opus-5-5",           display_name: "Claude Opus 5.5",   created_at: "2026-09-01T00:00:00Z" },
  { id: "claude-sonnet-5-5",         display_name: "Claude Sonnet 5.5", created_at: "2026-09-01T00:00:00Z" },
  { id: "claude-haiku-5-5",          display_name: "Claude Haiku 5.5",  created_at: "2026-09-01T00:00:00Z" },
  { id: "claude-opus-5",             display_name: "Claude Opus 5",     created_at: "2026-07-01T00:00:00Z" },
  { id: "claude-opus-4-8",           display_name: "Claude Opus 4.8",   created_at: "2026-06-01T00:00:00Z" },
  { id: "claude-fable-5",            display_name: "Claude Fable 5",    created_at: "2026-07-01T00:00:00Z" },
  { id: "claude-sonnet-5",           display_name: "Claude Sonnet 5",   created_at: "2026-05-15T00:00:00Z" },
  { id: "claude-sonnet-4-6",         display_name: "Claude Sonnet 4.6", created_at: "2026-03-01T00:00:00Z" },
  { id: "claude-haiku-4-5-20251001", display_name: "Claude Haiku 4.5",  created_at: "2025-10-01T00:00:00Z" },
];

const AVAILABLE_MODELS = (() => {
  const raw = (process.env.PROXY_AVAILABLE_MODELS ?? "").trim();
  if (!raw) return DEFAULT_AVAILABLE_MODELS;
  const now = new Date().toISOString();
  return raw.split(",").map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const [id, ...labelParts] = entry.split(":");
    return {
      id: id.trim(),
      display_name: labelParts.join(":").trim() || id.trim(),
      created_at: now,
    };
  });
})();

// Anthropic itself has no live model-listing endpoint reachable via OAuth
// (see the /v1/models comment above), so this same static list doubles as
// the dispatch-time allowlist: a caller can no longer slip a typo'd or
// nonexistent model name past us into a `claude` subprocess spawn, where it
// would previously surface as a slow, misleading CLI/upstream error instead
// of an immediate, clear one.
function isKnownModel(modelName) {
  return AVAILABLE_MODELS.some((m) => m.id === modelName);
}

// Resolver picked at boot via PROXY_RESOLVER (default: 'file'). The
// dispatcher's create() is async because resolvers may do I/O at
// startup (read a token map, connect a pool). Errors here surface
// before the HTTP server starts listening — fail-fast on bad config.
const resolver = await createResolver(process.env);
console.log(`[haex-claude-proxy] resolver=${resolver.name}`);

// ────────────────────────────────────────────────────────────────────────────
// Web-driven setup flow (optional).
//
// Enabled when PROXY_SETUP_TOKEN is set AND node-pty loads. Exposes a
// /setup/ HTML page + JSON endpoints that wrap `claude auth login`
// interactively. The page lives in src/setup-ui.html; the controller
// state machine in src/setup-login.js. See those files for details.
//
// Disabled silently when the token is absent (production deploys that
// already have a credentials.json don't want a setup attack-surface).
// Returns a clear 503 when token is set but node-pty couldn't load.
// ────────────────────────────────────────────────────────────────────────────
const SETUP_TOKEN = (process.env.PROXY_SETUP_TOKEN ?? "").trim();
// Allow URL-safe alphanumerics + a few connector chars. We render the
// token into a JS string literal in the served HTML, so anything
// containing `"`, `\`, or a newline would corrupt the page. Validating
// the shape here is the simple defense — `openssl rand -hex 32` (the
// generator we document in roles/kodus/README.md) is well inside it.
const SETUP_TOKEN_RE = /^[A-Za-z0-9._~-]{16,256}$/;
const SETUP_HTML_PATH = (() => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "setup-ui.html");
})();

let setupController = null;
let setupHtmlCache = null;
let setupDisabledReason = null;
let setupCredentialsHome = null;
const accountInfoReader = createAccountInfoReader();

if (SETUP_TOKEN) {
  const credentialsHome = process.env.PROXY_CREDENTIALS_HOME;
  setupCredentialsHome = credentialsHome;
  if (!SETUP_TOKEN_RE.test(SETUP_TOKEN)) {
    setupDisabledReason =
      "PROXY_SETUP_TOKEN must match /^[A-Za-z0-9._~-]{16,256}$/ (URL-safe, no shell or JS-string special chars) — regenerate with `openssl rand -hex 32`";
    console.warn(`[haex-claude-proxy] setup disabled: ${setupDisabledReason}`);
  } else if (!credentialsHome) {
    setupDisabledReason =
      "PROXY_SETUP_TOKEN is set but PROXY_CREDENTIALS_HOME is unset — setup endpoints need somewhere to write credentials.json";
    console.warn(`[haex-claude-proxy] setup disabled: ${setupDisabledReason}`);
  } else {
    try {
      const pty = await import("node-pty");
      setupController = createSetupController({
        spawnPty: pty.spawn,
        credentialsHome,
        claudeBin: CLAUDE_BIN,
      });
      setupHtmlCache = await fsp.readFile(SETUP_HTML_PATH, "utf8");
      console.log(
        `[haex-claude-proxy] setup endpoints enabled at /setup/ (credentialsHome=${credentialsHome})`,
      );
    } catch (e) {
      setupDisabledReason = `node-pty unavailable: ${e.message}`;
      console.warn(`[haex-claude-proxy] setup disabled: ${setupDisabledReason}`);
    }
  }
}

/**
 * Constant-time bearer check against SETUP_TOKEN. Accepts either an
 * `Authorization: Bearer …` header OR a `?token=…` query parameter
 * (latter is the bootstrap path so the operator can click a single
 * URL with the token baked in). Delegates the actual comparison to
 * checkBearer() in setup-auth.js where it can be unit-tested
 * independently.
 */
function checkSetupAuth(req) {
  if (!SETUP_TOKEN) return false;
  return checkBearer(extractBearer(req), SETUP_TOKEN);
}

// Env handed to every spawned `claude`. We strip the parent's HOME
// here so that handlers MUST resolve a per-request HOME — no
// "leaking" the container's default user dir.
const SUBPROCESS_ENV_BASE = (() => {
  const e = { ...process.env };
  delete e.CLAUDECODE;
  delete e.CLAUDE_CODE_ENTRYPOINT;
  delete e.HOME;
  return e;
})();

/**
 * After the spawned `claude` exits, give the resolver a chance to
 * persist a refreshed token (if it changed), then `rm -rf` the
 * staged HOME — EXCEPT when the resolver returned `persistent: true`,
 * which means HOME is its persistent store and wiping it would 503
 * the next request.
 */
async function postSpawnCleanup(ctx) {
  const credPath = path.join(ctx.home, ".claude", ".credentials.json");
  let refreshed = null;
  try {
    refreshed = await fsp.readFile(credPath, "utf8");
  } catch (e) {
    if (e.code !== "ENOENT") {
      console.error("[proxy] refresh-readback failed:", e.message);
    }
  }
  if (refreshed && typeof resolver.writeback === "function") {
    try {
      await resolver.writeback(ctx, refreshed);
    } catch (e) {
      console.error("[proxy] resolver writeback failed:", e.message);
    }
  }
  if (!ctx.persistent) {
    await fsp.rm(ctx.home, { recursive: true, force: true }).catch(() => {});
  }
}

function envForHome(home) {
  return { ...SUBPROCESS_ENV_BASE, HOME: home };
}

const server = http.createServer(async (req, res) => {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "*");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // Strip the query string before routing — Anthropic clients append things
  // like `?beta=true` and our handlers don't care about them. Without this
  // every request with a query string falls through to the catch-all 404,
  // which Claude Code surfaces as the misleading "selected model may not
  // exist" error.
  const pathname = req.url.split("?", 1)[0];

  if (req.method === "GET" && pathname === "/healthz") {
    return handleHealthz(res);
  }
  if (req.method === "POST" && pathname === "/v1/messages") {
    return handleMessages(req, res);
  }
  if (pathname === "/v1/messages/batches" || pathname.startsWith("/v1/messages/batches/")) {
    return handleAnthropicPassthrough(req, res, pathname);
  }
  if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname === "/chat/completions")) {
    return handleChatCompletions(req, res);
  }
  if (req.method === "GET" && pathname === "/v1/models") {
    return handleListModels(req, res);
  }
  if (req.method === "GET" && pathname.startsWith("/v1/models/")) {
    return handleGetModel(req, res, decodeURIComponent(pathname.slice("/v1/models/".length)));
  }

  // Setup flow (optional). All /setup/* routes require the bearer
  // token, except when SETUP_TOKEN is unset (then they all 404 — the
  // surface doesn't even exist).
  if (pathname === "/setup" || pathname === "/setup/" || pathname.startsWith("/setup/")) {
    return handleSetup(req, res, pathname);
  }

  // Catch-all logger so we can spot any other startup probes Claude Code
  // emits that we still need to mock — useful while the proxy's coverage
  // of the Anthropic API surface is incomplete.
  console.log("[proxy] 404 %s %s", req.method, req.url);
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "not_found", message: `${req.method} ${req.url}` } }));
});

server.listen(PORT, HOST, () => {
  console.log(`[haex-claude-proxy] listening on http://${HOST}:${PORT}`);
});

// Graceful shutdown — tini delivers SIGTERM on `docker stop`, then
// SIGKILL after the grace period. Resetting the setup controller
// kills any in-flight `claude auth login` subprocess and clears the
// 10-minute timeout that would otherwise keep the loop alive briefly.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    console.log(`[haex-claude-proxy] received ${sig}, shutting down`);
    try { setupController?.reset(); } catch { /* best-effort */ }
    server.close(() => process.exit(0));
    // Hard stop if connections linger past the grace window.
    setTimeout(() => process.exit(0), 5000).unref();
  });
}

// ────────────────────────────────────────────────────────────────────────────
// /healthz
// ────────────────────────────────────────────────────────────────────────────

function handleHealthz(res) {
  // `--version` doesn't read credentials, so HOME doesn't matter.
  // We point at /tmp anyway so the spawned process never resolves
  // anything outside the container.
  const proc = spawn(CLAUDE_BIN, ["--version"], { stdio: ["ignore", "pipe", "pipe"], env: envForHome("/tmp") });
  let out = "";
  let err = "";
  proc.stdout.on("data", (c) => { out += c.toString(); });
  proc.stderr.on("data", (c) => { err += c.toString(); });
  proc.on("error", (e) => {
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  });
  proc.on("close", (code) => {
    // A failed spawn emits "error" and then "close": the response is already
    // sent, and writing it twice throws ERR_HTTP_HEADERS_SENT (uncaught).
    if (res.headersSent) return;
    if (code === 0) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, claudeVersion: out.trim() }));
    } else {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, exitCode: code, stderr: err.trim() }));
    }
  });
}

// ────────────────────────────────────────────────────────────────────────────
// GET /v1/models  /  GET /v1/models/{id}
// ────────────────────────────────────────────────────────────────────────────

// The list is static and not per-account, so we serve it without
// invoking the resolver. This also keeps the model probe usable in
// configurations where the resolver would 503 (e.g. file resolver
// without PROXY_CREDENTIALS_HOME).
function handleListModels(req, res) {
  const data = AVAILABLE_MODELS.map((m) => ({ type: "model", ...m }));
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    data,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
    has_more: false,
  }));
}

function handleGetModel(req, res, id) {
  const m = AVAILABLE_MODELS.find((x) => x.id === id);
  if (!m) {
    return errorResponse(res, 404, "not_found_error", `model not found: ${id}`);
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "model", ...m }));
}

// ────────────────────────────────────────────────────────────────────────────
// Anthropic api_key forwarding
//
// When the resolved credential is `mode='api_key'` we don't spawn the claude
// CLI — the request is forwarded directly to api.anthropic.com (or a
// per-credential override base URL) with the decrypted key in `x-api-key`.
// This is the V2 closure for api_key mode: the agent container never sees
// the upstream key, only the runner_session token.
// ────────────────────────────────────────────────────────────────────────────

const ANTHROPIC_API_VERSION =
  process.env.ANTHROPIC_API_VERSION ?? "2023-06-01";
const ANTHROPIC_DEFAULT_BASE = "https://api.anthropic.com";

// Hosts the proxy is allowed to forward an api_key credential to.
// `cred.baseUrl` (set by the tenant in the credential row) flows into
// this resolver — without an allowlist a malicious tenant could point
// it at `http://attacker.example` and exfiltrate their own decrypted
// upstream key via the `x-api-key` header. Override / extend via
// PROXY_ALLOWED_FORWARD_HOSTS as a comma-separated host list.
const DEFAULT_ALLOWED_FORWARD_HOSTS = new Set(["api.anthropic.com"]);
const ALLOWED_FORWARD_HOSTS = (() => {
  const raw = (process.env.PROXY_ALLOWED_FORWARD_HOSTS ?? "").trim();
  if (!raw) return DEFAULT_ALLOWED_FORWARD_HOSTS;
  const set = new Set(DEFAULT_ALLOWED_FORWARD_HOSTS);
  for (const h of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    set.add(h);
  }
  return set;
})();

// Hard upstream timeout — protects against slow / hung Anthropic
// responses tying up a proxy worker indefinitely. Tunable via env in
// case a deploy needs a longer budget.
const UPSTREAM_TIMEOUT_MS = Number(process.env.PROXY_UPSTREAM_TIMEOUT_MS ?? 120_000);

// Same idea as UPSTREAM_TIMEOUT_MS, but for the spawned `claude` CLI path
// (OAuth/subscription mode) rather than the api_key fetch-forward path.
// Generous default: a large multimodal request (many scanned-PDF page
// images) has been observed taking ~5min. Only exists as a last-resort
// backstop against a genuinely hung subprocess — see killOnDisconnect.
const CLI_TIMEOUT_MS = Number(process.env.PROXY_CLI_TIMEOUT_MS ?? 600_000);

// The fetch-forward path (forwardAnthropicMessages) already aborts its
// upstream call when the client disconnects — see its onClientClose. The
// spawned-CLI path had no equivalent: an abandoned request (client gave up
// waiting) let `claude` keep running to completion regardless, burning real
// subscription quota on a result nobody would ever read. Confirmed live
// 2026-08-31: a request that legitimately took 288s (large multimodal
// payload) succeeded 48s after the caller's 240s timeout had already given
// up and moved on.
//
// Killing the process here is enough on its own — the caller's existing
// `proc.on("close", ...)` still fires for a killed process exactly like a
// normal exit, so cleanup (temp file unlink, home-lock release) is
// unaffected. Callers must skip writing to `res` once the client is known
// gone (`res.destroyed`) since the underlying socket is already closed.
function killOnDisconnect(res, proc) {
  const timer = setTimeout(() => {
    console.error("[proxy] claude CLI exceeded %dms, killing", CLI_TIMEOUT_MS);
    proc.kill("SIGTERM");
  }, CLI_TIMEOUT_MS);
  // req.on("close") does not fire reliably here once the request body has
  // already been fully read (confirmed empirically against this Node
  // runtime) — res.on("close") does, for both the normal case (fires after
  // our own res.end()) and the premature-disconnect case (fires as soon as
  // the underlying socket dies, with res.destroyed already true by then).
  const onResClose = () => {
    if (res.writableEnded) return; // normal completion, not a disconnect
    console.log("[proxy] client disconnected, killing claude CLI");
    proc.kill("SIGTERM");
  };
  res.on("close", onResClose);
  proc.on("close", () => {
    clearTimeout(timer);
    res.off("close", onResClose);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// MCP tool bridge (see src/mcp-bridge/bridge-server.js + cli-format.js's
// buildMcpBridgeConfig/extractToolCallback). Lets a caller's own function
// tools (not just the structured-output tool) be called mid-task by the
// spawned `claude` CLI and get a real result back, via an authenticated
// HTTP callback into the caller.
// ────────────────────────────────────────────────────────────────────────────

const BRIDGE_SCRIPT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "mcp-bridge",
  "bridge-server.js",
);

// No sane universal default here (unlike ALLOWED_FORWARD_HOSTS's
// api.anthropic.com) — a tool callback target is deployment-specific (e.g.
// an intra-docker-network service name). Empty by default: the bridge is
// inert until a deploy opts in via PROXY_ALLOWED_CALLBACK_HOSTS.
const ALLOWED_CALLBACK_HOSTS = (() => {
  const raw = (process.env.PROXY_ALLOWED_CALLBACK_HOSTS ?? "").trim();
  const set = new Set();
  if (!raw) return set;
  for (const h of raw.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    set.add(h);
  }
  return set;
})();

const TOOL_CALLBACK_TIMEOUT_MS = Number(process.env.PROXY_TOOL_CALLBACK_TIMEOUT_MS ?? 60_000);

/**
 * Write a per-request MCP config to a private 0600 temp file (not an inline
 * `--mcp-config` JSON string) — keeps the callback URL/token out of
 * `ps auxww`, and sidesteps needing to verify inline-JSON support in the
 * pinned CLI build. Caller is responsible for unlinking it once the spawned
 * process exits (every exit path — see handleMessages's `proc.on("close")`).
 */
async function writeMcpConfigFile(config) {
  const filePath = path.join(os.tmpdir(), `hcp-mcp-${randomBytes(8).toString("hex")}.json`);
  await fsp.writeFile(filePath, JSON.stringify(config), { mode: 0o600 });
  return filePath;
}

function resolveForwardTarget(rawBase, targetPath = "/v1/messages", search = "") {
  let parsed;
  try {
    parsed = new URL(rawBase || ANTHROPIC_DEFAULT_BASE);
  } catch {
    return { error: `invalid base URL: ${rawBase}` };
  }
  if (parsed.protocol !== "https:") {
    return { error: `forward target must be https, got ${parsed.protocol}` };
  }
  const host = parsed.hostname.toLowerCase();
  if (!ALLOWED_FORWARD_HOSTS.has(host)) {
    return {
      error: `host '${host}' is not in PROXY_ALLOWED_FORWARD_HOSTS - refusing to forward`,
    };
  }
  let target;
  try {
    target = new URL(`${targetPath}${search}`, parsed.origin);
  } catch {
    return { error: `invalid forward path: ${targetPath}` };
  }
  // Check the normalized pathname (post `.`/`..` resolution), not the raw
  // targetPath — otherwise `/v1/messages/../admin` passes the literal prefix
  // check but resolves to a different, non-allowlisted path once fetch()
  // sends it.
  if (!target.pathname.startsWith("/v1/messages")) {
    return { error: `forward path not allowed: ${targetPath}` };
  }
  return { url: target.toString() };
}

async function forwardAnthropicMessages(req, res, body, ctx) {
  const targetResolution = resolveForwardTarget(ctx.baseUrl);
  if (targetResolution.error) {
    return errorResponse(
      res,
      400,
      "invalid_request_error",
      targetResolution.error,
    );
  }
  const target = targetResolution.url;
  const headers = {
    "content-type": "application/json",
    "x-api-key": ctx.apiKey,
    "anthropic-version":
      req.headers["anthropic-version"] || ANTHROPIC_API_VERSION,
    accept: body.stream === true ? "text/event-stream" : "application/json",
  };
  const beta = req.headers["anthropic-beta"];
  if (typeof beta === "string" && beta) headers["anthropic-beta"] = beta;

  console.log(
    "[proxy] forward api_key model=%s stream=%s target=%s",
    body.model,
    body.stream === true,
    target,
  );

  // Three abort triggers feed one AbortController:
  //   1. hard timeout — caps how long we wait on the upstream.
  //   2. client disconnect — agent went away, no point keeping the
  //      upstream open and burning tokens.
  //   3. error in our own loop — propagate to upstream so it can stop.
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error("upstream timeout")), UPSTREAM_TIMEOUT_MS);
  const onClientClose = () => controller.abort(new Error("client disconnect"));
  req.on("close", onClientClose);

  let upstream;
  try {
    upstream = await fetch(target, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    const isAbort = e.name === "AbortError";
    return errorResponse(
      res,
      isAbort ? 504 : 502,
      "api_error",
      isAbort ? `upstream aborted: ${controller.signal.reason?.message ?? "unknown"}` : `upstream fetch failed: ${e.message}`,
    );
  }

  // Stream pass-through for SSE; buffered pass-through for JSON. We
  // forward the upstream content-type verbatim so the SDK's stream
  // parser still works.
  const contentType =
    upstream.headers.get("content-type") || "application/json";
  res.writeHead(upstream.status, { "content-type": contentType });
  if (!upstream.body) {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    res.end();
    return;
  }
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } catch (e) {
    if (e.name === "AbortError") {
      console.log("[proxy] forward stream aborted:", controller.signal.reason?.message);
    } else {
      console.error("[proxy] forward stream error:", e.message);
    }
  } finally {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    try { reader.cancel(); } catch { /* already closed */ }
    res.end();
  }
}

async function handleAnthropicPassthrough(req, res, pathname) {
  let ctx;
  try {
    ctx = await resolver.resolve(req);
  } catch (e) {
    console.error("[proxy] resolver.resolve threw:", e);
    return errorResponse(res, 500, "api_error", `resolver failure: ${e?.message ?? "unknown error"}`);
  }
  if (ctx.error) {
    return errorResponse(res, ctx.error.status, ctx.error.type, ctx.error.message);
  }
  if (ctx.mode !== "api_key" || ctx.provider !== "anthropic") {
    return errorResponse(
      res,
      400,
      "invalid_request_error",
      "Message Batches require an Anthropic api_key credential; OAuth/claude-CLI credentials only support /v1/messages",
    );
  }
  return forwardAnthropicApiRequest(req, res, ctx, pathname);
}

async function forwardAnthropicApiRequest(req, res, ctx, pathname) {
  const search = new URL(req.url, "http://proxy.local").search;
  const targetResolution = resolveForwardTarget(ctx.baseUrl, pathname, search);
  if (targetResolution.error) {
    return errorResponse(res, 400, "invalid_request_error", targetResolution.error);
  }
  let rawBody = Buffer.alloc(0);
  if (!["GET", "HEAD"].includes(req.method)) {
    try {
      rawBody = await readRawBody(req);
    } catch (e) {
      return errorResponse(res, 400, "invalid_request_error", `body read failed: ${e.message}`);
    }
  }

  const headers = {
    "x-api-key": ctx.apiKey,
    "anthropic-version": typeof req.headers["anthropic-version"] === "string"
      ? req.headers["anthropic-version"]
      : ANTHROPIC_API_VERSION,
    accept: typeof req.headers.accept === "string" ? req.headers.accept : "application/json",
  };
  const contentType = req.headers["content-type"];
  if (typeof contentType === "string" && contentType) headers["content-type"] = contentType;
  const beta = req.headers["anthropic-beta"];
  if (typeof beta === "string" && beta) headers["anthropic-beta"] = beta;

  console.log("[proxy] forward api_key %s %s target=%s", req.method, pathname, targetResolution.url);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(new Error("upstream timeout")), UPSTREAM_TIMEOUT_MS);
  const onClientClose = () => controller.abort(new Error("client disconnect"));
  req.on("close", onClientClose);

  let upstream;
  try {
    upstream = await fetch(targetResolution.url, {
      method: req.method,
      headers,
      body: rawBody.length ? rawBody : undefined,
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    const isAbort = e.name === "AbortError";
    return errorResponse(
      res,
      isAbort ? 504 : 502,
      "api_error",
      isAbort ? `upstream aborted: ${controller.signal.reason?.message ?? "unknown"}` : `upstream fetch failed: ${e.message}`,
    );
  }

  const contentTypeOut = upstream.headers.get("content-type") || "application/json";
  res.writeHead(upstream.status, { "content-type": contentTypeOut });
  if (!upstream.body) {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    res.end();
    return;
  }
  const reader = upstream.body.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) res.write(Buffer.from(value));
    }
  } catch (e) {
    if (e.name !== "AbortError") console.error("[proxy] passthrough stream error:", e.message);
  } finally {
    clearTimeout(timeoutId);
    req.off("close", onClientClose);
    try { reader.cancel(); } catch { /* already closed */ }
    res.end();
  }
}

// ────────────────────────────────────────────────────────────────────────────
// POST /v1/messages
// ────────────────────────────────────────────────────────────────────────────

async function handleMessages(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (e) {
    return errorResponse(res, 400, "invalid_request_error", `body parse failed: ${e.message}`);
  }
  const msgContent0 = typeof body.messages?.[0]?.content === "string" ? body.messages[0].content : JSON.stringify(body.messages?.[0]?.content ?? "");
  console.log("[proxy] /v1/messages model=%s stream=%s messages=%d system_len=%d msg0_len=%d tools=%d msg0_preview=%s", body.model, body.stream, body.messages?.length, (body.system ?? "").length, msgContent0.length, (body.tools ?? []).length, msgContent0.slice(0, 80));
  if (body.tools?.length) console.log("[proxy] first_tool:", body.tools[0]?.name, "schema_len:", JSON.stringify(body.tools[0]?.input_schema ?? {}).length);
  try { fs.writeFileSync("/tmp/last_request.json", JSON.stringify(body, null, 2)); } catch { /* ignore */ }
  const validation = validateMessagesBody(body);
  if (!validation.ok) {
    return errorResponse(res, 400, "invalid_request_error", validation.error);
  }
  if (!isKnownModel(body.model)) {
    return errorResponse(res, 404, "not_found_error", `model not found: ${body.model}`);
  }

  let ctx;
  try {
    ctx = await resolver.resolve(req);
  } catch (e) {
    console.error("[proxy] resolver.resolve threw:", e);
    return errorResponse(res, 500, "api_error", `resolver failure: ${e?.message ?? "unknown error"}`);
  }
  if (ctx.error) {
    return errorResponse(res, ctx.error.status, ctx.error.type, ctx.error.message);
  }

  if (ctx.mode === "api_key") {
    if (ctx.provider !== "anthropic") {
      return errorResponse(
        res,
        400,
        "invalid_request_error",
        `proxy forwarding is only implemented for Anthropic api_key credentials (got '${ctx.provider}')`,
      );
    }
    return forwardAnthropicMessages(req, res, body, ctx);
  }

  // MCP tool bridge: a caller that wants its own function tools (not just
  // the structured-output tool) callable mid-task sends the callback
  // headers below. Absent headers -> today's exact behavior (function tools
  // dropped, --allowed-tools "").
  const toolCallback = extractToolCallback(req.headers, ALLOWED_CALLBACK_HOSTS);
  if (toolCallback?.error) {
    return errorResponse(res, 400, "invalid_request_error", toolCallback.error);
  }
  const bridgeableTools = toolCallback ? extractFunctionTools(body) : [];
  let mcpConfigPath = null;
  let allowedToolNames = null;

  // Image requests can't use flattenContent as-is (it would JSON.stringify the
  // block into the prompt, so the model never sees an actual image). Write
  // each image to a temp file and swap it for an `@path` text mention, which
  // the CLI resolves as a real vision attachment — same cheap non-streaming
  // path as text-only requests, no separate code path needed.
  let imageFiles = [];
  let imageDir = null;
  if (hasImageBlocks(body)) {
    // Image requests skip the <turn> wrapper that keeps `@path` mentions from
    // being resolved by the CLI (see anthropicMessagesToImagePrompt). An
    // `@path` mention in caller text would therefore be read as a real local
    // file — arbitrary file disclosure. Only the proxy's own injected temp
    // mentions are legitimate; reject any in caller text.
    if (hasCallerPathMention(body)) {
      return errorResponse(
        res,
        400,
        "invalid_request_error",
        "image requests must not contain an '@path' file mention in text content",
      );
    }
    try {
      ({ dir: imageDir, paths: imageFiles } = materializeImageBlocks(body));
    } catch (e) {
      // Malformed image block (bad/missing base64 data) — a client error, not
      // a reason to crash the whole process. materializeImageBlocks runs
      // synchronously before any await in this handler, so an uncaught throw
      // here would otherwise take down every in-flight request.
      return errorResponse(res, 400, "invalid_request_error", `invalid image block: ${e.message}`);
    }
  }
  const hasImages = imageFiles.length > 0;
  const effectiveBody = hasImages ? substituteImagePaths(body, imageFiles) : body;

  // Image requests must skip the <turn role="…"> wrapper — see
  // anthropicMessagesToImagePrompt's docstring for why.
  const { promptText, systemText } =
    hasImages ? anthropicMessagesToImagePrompt(effectiveBody) : anthropicMessagesToPrompt(effectiveBody);

  // Write the MCP bridge config only here, past every early-return validation
  // above: the temp file holds the callback token and is unlinked in
  // proc.on("close") below, so writing it before a path that returns without
  // spawning would leak a 0600 secret file into tmp on each such request.
  if (toolCallback && bridgeableTools.length) {
    const bridge = buildMcpBridgeConfig({
      tools: bridgeableTools,
      callbackUrl: toolCallback.url,
      callbackToken: toolCallback.token,
      timeoutMs: TOOL_CALLBACK_TIMEOUT_MS,
      bridgeScriptPath: BRIDGE_SCRIPT_PATH,
    });
    mcpConfigPath = await writeMcpConfigFile(bridge.config);
    allowedToolNames = bridge.allowedToolNames;
  }

  // Always use non-streaming internally: --output-format stream-json requires
  // --verbose which creates ~35K cache tokens per call (charged as "extra
  // usage" on subscription). Non-streaming reads from the warm cache instead.
  const jsonSchema = extractOutputToolSchema(body);
  const cliArgs = buildClaudeArgs({
    model: body.model,
    systemPrompt: systemText,
    streaming: false,
    jsonSchema,
    mcpConfigPath,
    allowedToolNames,
    addDirs: imageDir ? [imageDir] : [],
  });
  console.log("[proxy] prompt_len=%d stream_requested=%s images=%d bridged_tools=%d home=%s", promptText.length, body.stream, imageFiles.length, bridgeableTools.length, ctx.home);

  // Only serialize claude invocations sharing this credential HOME while its
  // token is close enough to expiry that this invocation could trigger a
  // refresh — see home-lock.js for why concurrent refreshes corrupt
  // credentials.json. Requests against a fresh token run fully in parallel.
  const releaseHomeLock = await acquireHomeLockIfStale(ctx.home);
  let proc;
  try {
    proc = spawnClaudePrint(cliArgs, promptText, envForHome(ctx.home));
  } catch (e) {
    // A synchronous spawn failure must fail this request only, never the
    // process (see MAX_ARGV_PROMPT_BYTES), and must not leak the lock/temp files.
    if (imageDir) fsp.rm(imageDir, { recursive: true, force: true }).catch(() => {});
    if (mcpConfigPath) fsp.unlink(mcpConfigPath).catch(() => {});
    await postSpawnCleanup(ctx).catch((err) => console.error("[proxy] postSpawnCleanup failed:", err.message));
    releaseHomeLock();
    return errorResponse(res, 500, "api_error", `claude spawn failed: ${e.message}`);
  }
  killOnDisconnect(res, proc);
  proc.on("close", () => {
    if (imageDir) fsp.rm(imageDir, { recursive: true, force: true }).catch(() => {});
    if (mcpConfigPath) fsp.unlink(mcpConfigPath).catch(() => {});
    postSpawnCleanup(ctx)
      .catch((e) => console.error("[proxy] postSpawnCleanup failed:", e.message))
      .finally(releaseHomeLock);
  });

  if (body.stream === true) {
    return bufferedThenSSE(proc, res, body.model);
  }
  return bufferedResponse(proc, res, body.model);
}

const IMAGE_MEDIA_TYPE_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

/**
 * Write every base64 `image` content block in the request to its own file in
 * a fresh private directory. Returns the directory and the file paths (in
 * message/block order): substituteImagePaths consumes the paths, buildClaudeArgs
 * passes the directory as `--add-dir` (the CLI only reads `@path` files inside
 * its working directory or an added one), and the caller removes the directory
 * once the subprocess exits. The directory is per request and holds nothing
 * but this request's images, so the access it grants stays that narrow.
 */
function materializeImageBlocks(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hcp-img-"));
  const paths = [];
  try {
    for (const m of body.messages) {
      if (!Array.isArray(m.content)) continue;
      for (const block of m.content) {
        if (block?.type !== "image") continue;
        // Only base64 image sources are materialized. URL sources would
        // otherwise silently fall back to flattenContent → JSON.stringify (the
        // pre-fix vision failure mode — model never sees an actual image), so
        // reject them explicitly rather than pretend they're supported.
        if (block.source?.type !== "base64") {
          throw new Error(
            `image block source.type must be 'base64' (got '${block.source?.type ?? "missing"}')`,
          );
        }
        if (typeof block.source.data !== "string" || block.source.data.length === 0) {
          throw new Error("image block source.data must be a non-empty base64 string");
        }
        const ext = IMAGE_MEDIA_TYPE_EXT[block.source.media_type] ?? "bin";
        const filePath = path.join(dir, `image-${paths.length}.${ext}`);
        fs.writeFileSync(filePath, Buffer.from(block.source.data, "base64"));
        paths.push(filePath);
      }
    }
  } catch (e) {
    // A later block threw after earlier ones were already written — the caller
    // never receives the directory, so remove it here rather than leak it.
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return { dir, paths };
}

/**
 * Replace each `image` block with a text block referencing its materialized
 * temp file via an `@path` mention, in the same order materializeImageBlocks
 * produced `imageFiles` — the CLI reads the file and attaches it as a real
 * vision input.
 */
function substituteImagePaths(body, imageFiles) {
  let i = 0;
  return {
    ...body,
    messages: body.messages.map((m) => {
      if (!Array.isArray(m.content)) return m;
      return {
        ...m,
        content: m.content.map((block) =>
          block?.type === "image" && block.source?.type === "base64"
            ? { type: "text", text: `@${imageFiles[i++]}` }
            : block,
        ),
      };
    }),
  };
}

// ────────────────────────────────────────────────────────────────────────────
// POST /v1/chat/completions  (OpenAI-compatible alias)
// ────────────────────────────────────────────────────────────────────────────

async function handleChatCompletions(req, res) {
  let rawBody;
  try {
    rawBody = await readJsonBody(req);
  } catch (e) {
    return errorResponse(res, 400, "invalid_request_error", `body parse failed: ${e.message}`);
  }

  const body = openAIBodyToAnthropic(rawBody);
  const validation = validateMessagesBody(body);
  if (!validation.ok) {
    return errorResponse(res, 400, "invalid_request_error", validation.error);
  }
  if (!isKnownModel(body.model)) {
    return errorResponse(res, 404, "not_found_error", `model not found: ${body.model}`);
  }

  let ctx;
  try {
    ctx = await resolver.resolve(req);
  } catch (e) {
    console.error("[proxy] resolver.resolve threw:", e);
    return errorResponse(res, 500, "api_error", `resolver failure: ${e?.message ?? "unknown error"}`);
  }
  if (ctx.error) {
    return errorResponse(res, ctx.error.status, ctx.error.type, ctx.error.message);
  }

  if (ctx.mode === "api_key") {
    return errorResponse(
      res,
      400,
      "invalid_request_error",
      "OpenAI-shape forwarding for api_key credentials is not implemented yet - use /v1/messages with an Anthropic credential",
    );
  }

  const { promptText, systemText } = anthropicMessagesToPrompt(body);
  const cliArgs = buildClaudeArgs({ model: body.model, systemPrompt: systemText, streaming: body.stream === true });

  // Only serialize while the token is close to expiry — see the matching
  // comment in handleMessages / home-lock.js.
  const releaseHomeLock = await acquireHomeLockIfStale(ctx.home);
  let proc;
  try {
    proc = spawnClaudePrint(cliArgs, promptText, envForHome(ctx.home));
  } catch (e) {
    await postSpawnCleanup(ctx).catch((err) => console.error("[proxy] postSpawnCleanup failed:", err.message));
    releaseHomeLock();
    return errorResponse(res, 500, "api_error", `claude spawn failed: ${e.message}`);
  }
  killOnDisconnect(res, proc);
  proc.on("close", () => {
    postSpawnCleanup(ctx)
      .catch((e) => console.error("[proxy] postSpawnCleanup failed:", e.message))
      .finally(releaseHomeLock);
  });

  if (body.stream === true) {
    return streamResponseOpenAI(proc, res, body.model);
  }

  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (c) => { stdout += c.toString(); });
  proc.stderr.on("data", (c) => { stderr += c.toString(); });
  proc.on("error", (e) => errorResponse(res, 500, "api_error", `claude spawn failed: ${e.message}`));
  proc.on("close", (code) => {
    if (res.writableEnded || res.destroyed) return;
    if (code !== 0) {
      sessionLimitOr502(res, stdout, stderr, `claude exit ${code}: ${stderr.trim() || "no stderr"}`);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(stdout); }
    catch (e) { return errorResponse(res, 502, "api_error", `failed to parse claude output: ${e.message}`); }
    const anthropicResp = claudeJsonToAnthropic(parsed, body.model);
    const openAIResp = anthropicToOpenAIResponse(anthropicResp);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(openAIResp));
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Response handling
// ────────────────────────────────────────────────────────────────────────────

function bufferedResponse(proc, res, model) {
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (c) => { stdout += c.toString(); });
  proc.stderr.on("data", (c) => { stderr += c.toString(); });
  proc.on("error", (e) => errorResponse(res, 500, "api_error", `claude spawn failed: ${e.message}`));
  proc.on("close", (code) => {
    console.log("[proxy] claude exit=%d stdout_len=%d stderr=%s", code, stdout.length, stderr.slice(0, 200));
    // killOnDisconnect already killed proc because the caller went away —
    // res's underlying socket is gone, nothing to write a response to.
    if (res.writableEnded || res.destroyed) return;
    if (code !== 0) {
      sessionLimitOr502(res, stdout, stderr, `claude exit ${code}: ${stderr.trim() || stdout.slice(0,200) || "no output"}`);
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(stdout);
    } catch (e) {
      return errorResponse(res, 502, "api_error", `failed to parse claude json output: ${e.message}`);
    }
    const anthropicResponse = claudeJsonToAnthropic(parsed, model);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(anthropicResponse));
  });
}

/**
 * Call claude non-streaming, then emit the result as Anthropic SSE events so
 * the Anthropic Python SDK on the other end sees a valid streaming response.
 * This avoids --verbose / stream-json which creates ~35K cache tokens per call.
 *
 * Emits whichever block `claudeJsonToAnthropic` produced — text OR the
 * `final_result` tool_use carrying `--json-schema` structured output. Assuming
 * a text block here (regression, fixed 2026-07-29) streamed an EMPTY text
 * block for every structured-output call and dropped the tool_use entirely:
 * a `tool_use` block has no `.text`. Callers like pydantic-ai then saw an
 * empty response with `stop_reason: "tool_use"` but no tool call, retried
 * three times and failed the run ("Exceeded maximum output retries") — while
 * every retry paid for the model's full work.
 */
function bufferedThenSSE(proc, res, model) {
  let stdout = "";
  let stderr = "";
  proc.stdout.on("data", (c) => { stdout += c.toString(); });
  proc.stderr.on("data", (c) => { stderr += c.toString(); });
  proc.on("error", (e) => errorResponse(res, 500, "api_error", `claude spawn failed: ${e.message}`));
  proc.on("close", (code) => {
    console.log("[proxy] bufferedThenSSE claude exit=%d stderr=%s", code, stderr.slice(0, 200));
    if (res.writableEnded || res.destroyed) return;
    if (code !== 0) {
      let detail = stderr.trim();
      try { const j = JSON.parse(stdout); if (j?.is_error && j?.result) detail = j.result; } catch { /* ignore */ }
      sessionLimitOr502(res, stdout, stderr, detail || `claude exit ${code}`);
      return;
    }
    let parsed;
    try { parsed = JSON.parse(stdout); }
    catch (e) { errorResponse(res, 502, "api_error", `failed to parse claude output: ${e.message}`); return; }
    const anthropicResp = claudeJsonToAnthropic(parsed, model);
    const block = anthropicResp.content?.[0] ?? { type: "text", text: "" };
    const u = anthropicResp.usage ?? {};

    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" });
    sendSSE(res, "message_start", {
      type: "message_start",
      message: { id: anthropicResp.id, type: "message", role: "assistant", model: anthropicResp.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: u.input_tokens, output_tokens: 1 } },
    });
    if (block.type === "tool_use") {
      // Anthropic streams a tool call as an empty-input content_block_start
      // followed by input_json_delta chunks; one chunk with the whole JSON is
      // a valid stream and is what SDKs accumulate and parse.
      sendSSE(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: block.id, name: block.name, input: {} } });
      sendSSE(res, "ping", { type: "ping" });
      sendSSE(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input ?? {}) } });
    } else {
      sendSSE(res, "content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      sendSSE(res, "ping", { type: "ping" });
      sendSSE(res, "content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: block.text ?? "" } });
    }
    sendSSE(res, "content_block_stop", { type: "content_block_stop", index: 0 });
    sendSSE(res, "message_delta", { type: "message_delta", delta: { stop_reason: anthropicResp.stop_reason ?? "end_turn", stop_sequence: null }, usage: { output_tokens: u.output_tokens } });
    sendSSE(res, "message_stop", { type: "message_stop" });
    res.end();
  });
}

function streamResponse(proc, res) {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });

  let buffer = "";
  let stderrBuf = "";
  let rawOut = "";
  let lastResultMsg = "";
  proc.stdout.on("data", (chunk) => {
    rawOut += chunk.toString();
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch { continue; }
      const mapped = mapClaudeStreamEvent(evt);
      if (mapped) {
        for (const m of mapped) sendSSE(res, m.event, m.data);
      }
      // Track the result line for error reporting when claude exits non-zero
      if (evt?.type === "result" && typeof evt.result === "string" && evt.is_error) {
        lastResultMsg = evt.result;
      }
    }
  });
  proc.stderr.on("data", (c) => { stderrBuf += c.toString(); });
  proc.on("error", () => {
    sendSSE(res, "error", { type: "error", error: { type: "api_error", message: "claude spawn failed" } });
    res.end();
  });
  proc.on("close", (code) => {
    console.log("[proxy] stream claude exit=%d stderr=%s", code, stderrBuf.slice(0, 200));
    if (code !== 0) {
      const detail = lastResultMsg || stderrBuf.trim() || `claude exit ${code}`;
      console.log("[proxy] stream error detail:", detail.slice(0, 200));
      sendSSE(res, "error", {
        type: "error",
        error: { type: "api_error", message: detail },
      });
    }
    // On clean exit claude already emitted message_stop — no need to add one.
    res.end();
  });
}

function streamResponseOpenAI(proc, res, model) {
  const chatId = `chatcmpl-${randomBytes(12).toString("hex")}`;
  const created = Math.floor(Date.now() / 1000);

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    "connection": "keep-alive",
  });

  const sendChunk = (content) => {
    const chunk = {
      id: chatId, object: "chat.completion.chunk", created, model,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    };
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  };

  let buffer = "";
  let stderrBuf = "";
  proc.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let evt;
      try { evt = JSON.parse(line); } catch { continue; }
      if (evt?.type === "stream_event" && evt.event?.type === "content_block_delta") {
        const text = evt.event?.delta?.text;
        if (text) sendChunk(text);
      }
    }
  });
  proc.stderr.on("data", (c) => { stderrBuf += c.toString(); });
  proc.on("error", () => { if (res.writableEnded || res.destroyed) return; res.write("data: [DONE]\n\n"); res.end(); });
  proc.on("close", () => { if (res.writableEnded || res.destroyed) return; res.write("data: [DONE]\n\n"); res.end(); });
}

function sendSSE(res, event, data) {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk.toString(); });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); }
      catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function readRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => { chunks.push(chunk); });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function errorResponse(res, status, type, message) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

/**
 * Whether a non-zero `claude --print` exit is the CLI's own usage-limit
 * notice ("You've hit your session limit · resets 8:10am (UTC)" or "...
 * weekly limit · resets Aug 28, 3am (UTC)") rather than a genuine per-request
 * failure. It prints this to stdout and still exits non-zero with empty
 * stderr, so callers can't otherwise tell it apart from a real error — every
 * non-streaming handler below used to report it as a plain 502, which a
 * caller can't distinguish from "this specific request is broken" and may
 * end up penalizing (retry lockout, failure counters) the request that
 * happened to be in flight when a temporary, account-wide capacity window
 * closed.
 */
function isSessionLimitMessage(text) {
  return /\b(session|weekly)\s+limit\b/i.test(text);
}

/** 429 lets callers apply their existing rate-limit retry/backoff instead of
 *  treating this like a genuine per-request failure (see isSessionLimitMessage). */
function sessionLimitOr502(res, stdout, stderr, fallbackMessage) {
  if (isSessionLimitMessage(stdout) || isSessionLimitMessage(stderr)) {
    errorResponse(res, 429, "rate_limit_error", (stdout || stderr).trim());
    return true;
  }
  errorResponse(res, 502, "api_error", fallbackMessage);
  return false;
}

// ────────────────────────────────────────────────────────────────────────────
// /setup/* — web-driven `claude auth login` flow
//
// All routes require bearer auth (header or ?token=). Returns:
//   GET  /setup/        → HTML page (substitutes the token so subsequent
//                          fetch() calls can re-send it)
//   GET  /setup/status  → JSON snapshot of the state machine
//   POST /setup/login   → start the spawn, returns { oauthUrl }
//   POST /setup/code    → submit the code copied off Anthropic's page,
//                          resolves once credentials.json is on disk
//   POST /setup/reset   → kill any in-flight flow, return to IDLE
//   POST /setup/logout  → reset() AND delete credentials.json — disconnects
//                          the linked Claude account
// ────────────────────────────────────────────────────────────────────────────

async function handleSetup(req, res, pathname) {
  if (!SETUP_TOKEN) {
    // Surface absent — match the catch-all 404.
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ type: "error", error: { type: "not_found", message: `${req.method} ${req.url}` } }));
    return;
  }
  if (!setupController) {
    return errorResponse(
      res,
      503,
      "configuration_error",
      setupDisabledReason ?? "setup endpoints are not configured",
    );
  }
  if (!checkSetupAuth(req)) {
    res.writeHead(401, {
      "content-type": "application/json",
      "www-authenticate": "Bearer realm=\"haex-claude-proxy setup\"",
    });
    res.end(JSON.stringify({ type: "error", error: { type: "unauthorized", message: "valid PROXY_SETUP_TOKEN required" } }));
    return;
  }

  const sub = pathname.replace(/^\/setup\/?/, "") || "";

  if (req.method === "GET" && (sub === "" || sub === "index.html")) {
    // Render the HTML with the token injected so the page can re-bear
    // it on its own fetch() calls. SETUP_TOKEN was regex-validated at
    // boot (URL-safe alphanumerics + `._~-`), so substituting it into
    // the page's JS string literal `const TOKEN = "..."` and into the
    // HTML attribute context inside the `?token=...` link are both
    // safe by construction — no escaping needed.
    const body = setupHtmlCache.replace(/\{\{TOKEN\}\}/g, SETUP_TOKEN);
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(body);
    return;
  }

  if (req.method === "GET" && sub === "status") {
    const snap = setupController.snapshot();
    const credentialsExist = await setupController.credentialsExist();
    const accountInfo = credentialsExist
      ? await accountInfoReader.get(setupCredentialsHome)
      : null;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ...snap, credentialsExist, accountInfo }));
    return;
  }

  if (req.method === "POST" && sub === "login") {
    try {
      const oauthUrl = await setupController.start();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ oauthUrl, state: setupController.snapshot().state }));
    } catch (e) {
      return errorResponse(res, 500, "setup_error", e.message);
    }
    return;
  }

  if (req.method === "POST" && sub === "code") {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (e) {
      return errorResponse(res, 400, "invalid_request_error", `invalid JSON body: ${e.message}`);
    }
    if (typeof body?.code !== "string" || !body.code.trim()) {
      return errorResponse(res, 400, "invalid_request_error", "body.code must be a non-empty string");
    }
    try {
      const result = await setupController.submitCode(body.code);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, credentialsPath: result.credentialsPath }));
    } catch (e) {
      return errorResponse(res, 500, "setup_error", e.message);
    }
    return;
  }

  if (req.method === "POST" && sub === "reset") {
    setupController.reset();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (req.method === "POST" && sub === "logout") {
    try {
      const result = await setupController.logout();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, ...result }));
    } catch (e) {
      return errorResponse(res, 500, "setup_error", e.message);
    }
    return;
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type: "not_found", message: `${req.method} ${pathname}` } }));
}

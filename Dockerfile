# syntax=docker/dockerfile:1.7
#
# Image:  ghcr.io/haexhub/haex-claude-proxy:<tag>
# Built:  by .github/workflows/build-image.yml on push to main
# Runs:   `node src/server.js` listening on :8080
#
# Resolver-pluggable Anthropic-API-compatible proxy. The HTTP server
# picks a credential resolver at boot via PROXY_RESOLVER (default:
# `file`); builtins are `file` and `token-map`, external plugins are
# loaded as npm packages (e.g. haex-claude-proxy-resolver-pg for
# multi-tenant Postgres + AES-GCM).
#
# Optional web-driven setup flow: when PROXY_SETUP_TOKEN is set, three
# /setup/* routes expose the `claude auth login --claudeai` OAuth flow
# in a browser — start the flow, paste the code copied off
# platform.claude.com, get a credentials.json written to
# PROXY_CREDENTIALS_HOME without ever SSH-ing into the box. Requires
# node-pty (optional dependency built at image-build time).

FROM node:26-bookworm-slim

# Build-time deps for node-pty's native build (python3 + make + g++).
# Runtime deps for the proxy itself (ca-certificates + curl + tini).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl tini \
      python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# pnpm (Node 25+ no longer bundles corepack). Fetch the self-contained pnpm
# distribution — no npm, no shell-profile setup — pinned to match
# package.json's "packageManager" field. The archive holds a bundled-Node
# `pnpm` executable that loads its sibling `dist/`, so extract it whole into a
# dir on PATH. PNPM_HOME is pnpm's global bin dir (where `pnpm add -g` links
# the `claude` binary); it must be on PATH too.
ENV PNPM_HOME=/usr/local/share/pnpm
ENV PATH="/opt/pnpm:$PNPM_HOME/bin:$PATH"
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) PNPM_ARCH=x64 ;; \
      arm64) PNPM_ARCH=arm64 ;; \
      *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && mkdir -p /opt/pnpm \
 && curl -fsSL "https://github.com/pnpm/pnpm/releases/download/v11.11.0/pnpm-linux-${PNPM_ARCH}.tar.gz" \
    | tar -xz -C /opt/pnpm \
 && pnpm --version

# `claude` CLI lives globally so the spawned subprocess can be invoked
# by name. Pin to a specific minor version — 2.1.126 broke --print
# --output-format json (exits 0 with no output); that regression is
# confirmed fixed by 2.1.191 (verified directly: real --print --output-format
# json call returns proper JSON, exit 0). Separately, 2.1.121 itself turned
# out to be too old for Anthropic's current `claude auth login --claudeai`
# OAuth UX — the CLI would print the authorize URL and then hang forever,
# never reaching the "paste code" prompt, both interactively and via PTY
# automation; 2.1.191 reaches the prompt immediately. Bump only after
# verifying both: the --print/json regression and a real OAuth login.
# 2.1.296: required for claude-opus-5-5 (API rejects < 2.1.280) and
# claude-fable-5-1 (< 2.1.251). Verified --print --output-format json against
# claude-opus-5-5 / claude-sonnet-5-5, and that `auth login --claudeai`
# reaches the "Paste code" prompt; it now prints the URL as an OSC 8
# hyperlink, which setup-login.js strips before matching.
# 2.1.358: bumped for claude-fable-5-2 / claude-opus-5-6 / claude-sonnet-5-6.
# --allow-build: claude-code's postinstall fetches its platform-native
# binary; pnpm blocks dependency build scripts by default (global installs
# don't read the project's pnpm-workspace.yaml, so allow it per-command).
# The version is pinned in cli/package.json, where Dependabot can see it.
COPY cli/package.json /tmp/cli-package.json
RUN pnpm add -g --allow-build=@anthropic-ai/claude-code \
      "@anthropic-ai/claude-code@$(node -p "require('/tmp/cli-package.json').dependencies['@anthropic-ai/claude-code']")" \
 && claude --version

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Production install: ships the optional node-pty if its native build
# succeeds (always does on bookworm with the build deps above; its build
# script is allow-listed in pnpm-workspace.yaml). If a future deploy
# doesn't need the web-setup flow, dropping node-pty would only require
# removing PROXY_SETUP_TOKEN at runtime — the resolver paths don't import it.
RUN pnpm install --prod --frozen-lockfile
COPY src/ ./src/

ENV NODE_ENV=production \
    PORT=8080 \
    HOST=0.0.0.0
EXPOSE 8080

# `claude` reads credentials from $HOME/.claude/.credentials.json.
# The default `file` resolver expects PROXY_CREDENTIALS_HOME to point
# at a host bind-mount; the optional /setup/login flow writes into
# the same path when authoring a fresh login interactively.
#
# A fresh named volume (or empty bind-mount target) at that path is
# created by Docker as root:root, mode 0755 — unwritable by the
# non-root `node` user the app actually runs as (entrypoint drops
# privileges after chowning). Without that chown, `claude auth login`
# hangs indefinitely on a brand-new volume instead of failing fast or
# succeeding — confirmed by direct testing. See docker-entrypoint.sh.
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
RUN chmod +x /usr/local/bin/docker-entrypoint.sh

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/docker-entrypoint.sh"]
CMD ["node", "src/server.js"]

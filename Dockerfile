# The sandbox: Node, git and Claude Code, plus the shim @cloudflare/sandbox talks to.
# The donor image's tag must equal the installed @cloudflare/sandbox version (package.json).
ARG SANDBOX_TOOLS_IMAGE=docker.io/cloudflare/sandbox:1.0.3
FROM ${SANDBOX_TOOLS_IMAGE} AS sandbox-tools

FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git ripgrep jq \
  && rm -rf /var/lib/apt/lists/*
# The postinstall script copies the native binary into place, so scripts are not skipped.
RUN npm install --global @anthropic-ai/claude-code@2.1.332
COPY --from=sandbox-tools /usr/local/bin/sandbox-shim /usr/local/bin/sandbox-shim
WORKDIR /workspace
CMD ["sleep", "infinity"]

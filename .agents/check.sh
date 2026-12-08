#!/usr/bin/env bash
# This repo's one "is the work sound?" command: every test passes, the Worker type-checks and the lint finds nothing
# (eslint.config.js: David's coding rules). A few seconds, no network
# once node_modules is there. The factory's gate, git hooks and CI all run it.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
[ -d node_modules ] || npm ci --silent --no-audit --no-fund
out=$(npm test --silent 2>&1) || { printf '%s\n' "$out" | tail -n 60; exit 1; }
npm run --silent typecheck
npm run --silent lint

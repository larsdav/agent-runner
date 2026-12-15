# Agent runner

Runs Claude Code on David's GitHub repositories when he comments `/agent <what to do>` on an issue, and opens a pull
request with the work. One Cloudflare Worker (TypeScript) with a Durable Object and a Container per issue; the model is
reached through his AI Gateway with his own Anthropic key. `README.md` is the full reference and the setup steps.

## Commands

- `.agents/check.sh`: `npm test` (node:test, pure modules only, about a second), `npm run typecheck` (tsc, strict with
  `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` and the rest in `tsconfig.json`) and `npm run lint` (ESLint with
  `eslint.config.js`: typed rules, no `any`, small shallow functions; tests looser). Zero findings. No network.
- One file: `node --experimental-strip-types --test test/egress.test.ts`
- The container image: `docker build .` (needs Docker; not part of the check). Nothing here runs a real sandbox:
  that only happens on Cloudflare.
- Node 22.6+. TypeScript runs with type stripping: no enums, no parameter properties, imports end in `.ts`.

## Layout

- `src/index.ts`: the webhook (`POST /github/webhook`): signature and who may ask; pull request events go to the
  gate. `src/start.ts`: 👀, the pull request check, the day's runs, then the run is queued in its branch's sandbox.
- `src/sandbox.ts`: `AgentSandbox`, one per branch: the container, clone, Claude Code in the background, push, pull
  request, report. Driven by its alarm. Adapted from Cloudflare's coding-agent runner.
- `src/outbound.ts`: every request from the container, handed to `handleOutbound` in `src/egress.ts`, which decides
  what it may reach and adds the one credential that goes with it (tested with a stub network).
- `src/github.ts` (pure: signature, command, JWT, push refs), `src/githubapi.ts` (tokens and calls), `src/words.ts`
  (prompt, outcome, every comment), `src/limits.ts` (limits and the ledger's rules), `src/ledger.ts` (`RunLedger`),
  `src/run.ts` (a run's record, and what is retried or reported when it fails), `src/json.ts` (reading outside JSON
  field by field). `src/global.d.ts` types `ctx.exports`.
- The gate (README "The gate"): `src/gate.ts` (the queue, GitHub's calls, the one model call, the check),
  `src/gatereview.ts` (`GateReview`, one Durable Object per pull request, run by its alarm), `src/review.ts` (pure:
  the prompt, reading the answer, the check's result in shadow or live).
- `Dockerfile`: the sandbox image. `wrangler.jsonc`: vars, bindings, the container.

## Rules

- **Merging to `main` deploys** (Workers Builds). Never deploy, set secrets, or change the GitHub App yourself. The
  Cloudflare MCP `execute` tool reaches production and the guard cannot see it: don't use it (Claude Code asks first here).
- **The sandbox never holds a credential.** Tokens are added by `handleOutbound`, per request, only for what
  `src/egress.ts` allows: Anthropic through the gateway, this one repository's git, read-only package downloads. Nothing else is
  reachable. Keep it so; a change to either file comes with a test in `test/egress.test.ts` or `test/github.test.ts`.
- **Narrowest tokens:** the sandbox's is `contents: write` on one repository; the Worker's own adds issues and pull
  requests; the gate's reads code, pull requests and issues and writes only its check. Pushes are allowed only to the
  run's branch (`agent/...`), checked on the push itself. The runner never merges, never labels for automerge, and
  never touches a protected branch.
- **Only listed people and repositories** (`ALLOWED_USERS`, `ALLOWED_REPOS`) start anything; any other comment gets no
  reply at all. Spending limits (`MAX_RUNS_PER_DAY`, `RUN_MINUTES`, `MAX_USD_PER_RUN`, `MAX_REVIEWS_PER_DAY`) stay.
- Logs carry the sandbox name, phase and an error message only: never a token, the issue text or the agent's output.
- `@cloudflare/sandbox` in `package.json` and the donor image tag in `Dockerfile` move together.
- Logic goes in pure modules with a test; a behaviour change comes with a test that would have failed before it.
- **Update `README.md` in the same change** when behaviour, a setting or a setup step changes.
- No new dependencies without asking.

## Style

Dense TypeScript, a one-line comment at the top of each file saying what it is for, comments that say why. Commit
subjects are one plain sentence about what changes for David.

<!-- factory:start (managed by the factory: install.sh rewrites this block; edit the rest of the file freely) -->
## How agents work here

This applies to any coding agent, whatever the model or tool.

- **Done means checked:** run `.agents/check.sh` before saying work is done. It must pass. Never weaken, skip or delete
  a check to get a pass. A pull request's acceptance criteria each carry their evidence, and only an independent
  review's word that one is met counts (`.github/pull_request_template.md`).
- **Never** push to a branch in `.agents/protected-branches` (open a pull request), run a command
  `.agents/blocked-commands` lists, or change a file `.agents/frozen-paths` freezes. Unsure about a command? Run
  `.agents/bin/guard.sh cmd "<command>"`: exit 2 means no. These are deliberate; don't work around them.
- **New clone:** run `git config core.hooksPath .agents/git-hooks` once, so commits and pushes are checked too.
- **Commit messages never name an AI model** (no "Claude Opus", "GPT-5", no `Co-Authored-By` trailer naming one); the
  commit-msg hook refuses them. "Claude Code" or a session link is fine.
- **Lessons** every app learnt about the platforms they share are in `.agents/lessons.md`: read it before planning.
- **Procedures**, in `.agents/workflows/`: `spec.md` turns an idea into an issue; `work-issue.md` takes an issue to a
  reviewed pull request; `review.md` is how to review a change you did not write; `retro.md` turns a mistake into a
  rule, a check or a test. Follow them when asked to do those things, in any words.
<!-- factory:end -->

# Agent runner

Comment `/agent <what to do>` on an issue in one of your repositories. A Cloudflare sandbox clones the repository,
runs Claude Code on the request (following the repository's `AGENTS.md` and `.agents/check.sh`), pushes a branch and
opens a pull request. You review and merge; it never does.

It also runs **the gate**: every pull request opened or pushed to in those repositories gets a check named `gate`, in
which a model reads the change against the repository's rules and the acceptance criteria of the issue it closes
(below, "The gate").

It runs entirely in your Cloudflare account on the Workers Paid plan (Workers, Durable Objects, Containers), with the
model reached through your AI Gateway using your own Anthropic key.

## Using it

On an issue in an allowed repository (`ALLOWED_REPOS`), as an allowed person (`ALLOWED_USERS`):

```
/agent
```
works the issue as written. Text after `/agent` (same line or below) is the request:
```
/agent Make the menu bar wrap on phones narrower than 360px, and add a test.
```

What happens:

1. 👀 on your comment, then "Working on it in a sandbox, on `agent/issue-7`."
2. A fresh container clones the repository and checks out `agent/issue-7`: it carries on with that branch if an
   earlier run made it, else starts it from the deploy branch: the first line of `.agents/protected-branches`, read
   from GitHub's default branch, else from `main` or `master` (GitHub's default can be an older branch without the
   file); GitHub's default when no such file names a branch that exists. It turns on the factory's git hooks and runs
   Claude Code with the issue and your request.
3. When Claude Code finishes, the runner commits anything left uncommitted and pushes the branch (in the background,
   checked each half minute, given up after 20 minutes). The factory's
   pre-push hook runs `.agents/check.sh` first: if it fails, nothing is pushed and the comment says why.
4. It opens a pull request into the deploy branch ("Closes #7", the agent's summary, its commits, the model cost) and
   comments the link on the issue. A second `/agent` on the same issue adds commits to the same pull request. If the
   push worked but opening the pull request did not, the comment says so: the branch is there.
5. The container is destroyed, so it stops costing anything.

On one of its own pull requests (a branch starting `agent/`), `/agent <what to change>` works on that branch, for
example after a review: `/agent Address the review comments.` It refuses any other pull request.

Anything else (another person, another repository, a closed issue, an edited comment, a comment without `/agent`) is
ignored with no reply, so nobody else can make it write anything.

### Limits

| Setting (`wrangler.jsonc` vars) | Default | What it does |
| --- | --- | --- |
| `MAX_RUNS_PER_DAY` | 10 | Runs a day (Chicago time). Past it: "That's all 10 runs for today." |
| `RUN_MINUTES` | 45 | A run still going after this is stopped and reported; nothing is pushed. |
| `MAX_USD_PER_RUN` | 10 | Claude Code's own `--max-budget-usd`: it stops its work when its model spend reaches this. It is not a wall: anything else in the sandbox can still call the model until `RUN_MINUTES` is up, so the spend limit in step 2 below is the real cap. |
| `MODEL` | `claude-opus-5-5` | The model. `claude-sonnet-5-5` costs less. |
| `ALLOWED_REPOS` | `larsdav/home` | Comma-separated `owner/name`. A repository also needs the App installed on it. |
| `ALLOWED_USERS` | `17219135` (larsdav) | Comma-separated GitHub account ids (a login also works, but a login someone gives up can be taken by someone else). |
| `PUBLIC_HOSTS` | `registry.npmjs.org` | Hosts the sandbox may download from (GET only, no credentials). |

One run at a time per branch (an issue and its pull request share one); a second `/agent` while one is going gets "A
run for this one is still going".

### Cost

Containers on Workers Paid include 25 GiB-hours of memory, 375 vCPU-minutes and 200 GB-hours of disk a month. A run
uses a `standard-1` instance (½ vCPU, 4 GiB, 8 GB), so about 15 to 20 twenty-minute runs a month fit in what is
included; more cost a few cents each. The real cost is the model, billed to your Anthropic account: each report
says what the run cost.

## The gate

When a pull request is opened, reopened, pushed to or marked ready for review in a repository on `ALLOWED_REPOS`, the
runner puts a check named `gate` on its latest commit. It shows "in progress" at once; within a few minutes it shows a
result. Drafts wait until they are ready, and pull requests from forks get no check.

The gate reads the change (every changed file's patch), the pull request's title and description, the repository's
`AGENTS.md` and `.agents/lessons.md` as they are on the branch it merges into (so a change cannot weaken the rules it is
judged by; an edit to them is in the changes, for the model to see), and the "Acceptance criteria" section of each
issue the description closes ("Closes #7", at most five). It sends them to the model in one call through your AI Gateway, with
no tools, and asks for findings: **blocking** (a broken written rule, a missed or contradicted criterion, a bug that
would break the app) or **advice**. The check's summary lists each finding with its file and line, and what was read.
The description and changes are given to the model as information, not instructions: the worst a pull request can do
by writing to the model is get itself passed, which is what happens without a gate.

| Setting (`wrangler.jsonc` vars) | Default | What it does |
| --- | --- | --- |
| `GATE_MODE` | `shadow` | Anything but exactly `live` is shadow: the check always finishes as neutral (which merges treat as passing) and its summary starts "Shadow: would have failed" or "Shadow: would have passed". In `live`, a blocking finding fails the check; anything else passes it. Going live is your call, after watching shadow results for a while. |
| `REVIEW_MODEL` | `claude-sonnet-5-5` | The model for reviews (cheaper than the runs' `MODEL`). A review the model declines may be tried on another model, when the API has one for that kind of refusal (its server-side fallback); otherwise the check says the model declined. |
| `MAX_REVIEWS_PER_DAY` | 40 | Model calls a day (Chicago time), counted apart from `/agent` runs. Past it, the check is neutral: "the day's 40 reviews are used up". |

**The gate never stops a merge for its own trouble.** A model error, no answer within 5 minutes, an answer it cannot
read, changes over 150 KB or 300 files (or a file too large for GitHub to show), a pull request it cannot read from
GitHub, or the day's limit: each finishes the check as neutral, saying "not reviewed" and why, so look at that change
yourself. Each commit is reviewed once:
GitHub sending the same delivery again, or another event for the same commit, starts nothing new. A newer push gets
its own review. If GitHub itself cannot be reached to open or finish the check, it is tried again five minutes later,
three attempts in all, without asking the model again once it has answered; after that a check can stay "in progress"
(push again, or merge by hand).

Auto-merge (`.github/workflows/automerge.yml`) already waits for every check on the commit and counts neutral as
passed, so `gate` joins it with nothing to change. To make it a wall for everyone, also require `gate` in branch
protection (Set up, step 4).

Each review runs in its own Durable Object per pull request (`GateReview`, from its alarm), because a review can take
longer than the 30 seconds a webhook's background work is given. Logs carry the repository, pull request number,
commit and an error message only: never the changes, the description or the model's answer.

The gate costs model calls only, billed to your Anthropic account like the runs: at `claude-sonnet-5-5`'s prices ($2
a million tokens read, $10 a million written), a small pull request costs about a cent or two, and the largest it will
send (150 KB of changes plus the rules, roughly 50,000 tokens) about 15 to 20 cents. `MAX_REVIEWS_PER_DAY` caps it at
40 reviews a day.


## What the sandbox can and cannot do

Claude Code runs with `--dangerously-skip-permissions` inside the container, as Cloudflare's own template does.
Safety comes from the walls around it, not from prompts:

- **No credentials inside.** The container has no internet of its own: every HTTP and HTTPS request goes through
  `src/outbound.ts` in the Worker, which adds a credential per request and only where `src/egress.ts` allows:
  - Anthropic, only through your AI Gateway's Anthropic route (no other provider on the gateway; the Worker adds the
    gateway token, takes out any `cf-aig-*` header the sandbox set, and the gateway adds your Anthropic key);
  - `github.com`, only git for the one repository of the run, with a token that can read and push code and nothing
    else (no issues, no pull requests, no settings, no other repository);
  - package downloads from `PUBLIC_HOSTS`, read only.
  Everything else is refused with a 403, and no redirect is followed with a credential attached.
- **Pushes go only to the run's branch.** The Worker reads each push and refuses one that updates any other branch or
  tag, whatever git command the agent tries. Branch protection on `main` is a second wall (below).
- **Pushes cannot change `.github/workflows/`**: the App has no Workflows permission, so GitHub refuses such a push
  (the comment shows it as a refused push). Change workflows yourself.
- **The repository's own rules apply.** The factory's Claude Code hooks (`.claude/settings.json`: the guard on every
  command and edit, the gate at the end) and git hooks run in the sandbox as they do on your machine.
- **Only the runner talks to GitHub's API**, with a separate token (code read, issues and pull requests write). It
  never merges and never adds the `automerge` label.
- The issue text is given to the agent as information, not instructions. Anyone who can write on the issue can still
  try to steer it, which is why it can reach so little: on a private repository only you can.

Logs carry the sandbox name, the phase and an error message: never a token, issue text or the agent's output.

## Set up

All of this is done once, by you, in GitHub's and Cloudflare's settings. Nothing here sets a secret or deploys.

### 1. The GitHub App

GitHub, Settings, Developer settings, GitHub Apps, **New GitHub App**:

- **Name**: anything unique, e.g. `larsdav-agent-runner`. **Homepage URL**: this repository's address.
- **Webhook**: Active. **URL**: `https://agent-runner.therealdavidlarsen.workers.dev/github/webhook`.
  **Secret**: a long random string (e.g. `openssl rand -hex 32`); keep it for step 3.
- **Repository permissions**: Contents *Read and write*, Issues *Read and write*, Pull requests *Read and write*,
  Checks *Read and write* (for the gate) (Metadata *Read* is added by itself). Nothing else.
- **Subscribe to events**: *Issue comment* and *Pull request* (for the gate).
- **Where can this GitHub App be installed?** *Only on this account*.

Create it, then on its page:

- Note the **App ID** and put it in `wrangler.jsonc` as `GITHUB_APP_ID` (a pull request; it is not a secret).
- **Generate a private key**: a `.pem` file downloads; keep it for step 3, then delete the download.
- **Install App**, *Only select repositories*: `home` (and later any other repository you add to `ALLOWED_REPOS`).

### 2. The AI Gateway and your Anthropic key

Cloudflare dashboard, AI, **AI Gateway**, Create gateway, named `agent-runner` (as `AI_GATEWAY_ID`):

- Settings: turn on **Authenticated Gateway** and create a token; keep it for step 3.
- **Provider keys** (bring your own key): add your Anthropic API key for Anthropic. The Worker never sees it.
- **Required: a spend limit.** Set a monthly spend limit for the key in the Anthropic console, and a rate limit on
  the gateway (Settings, Rate limiting, e.g. 60 requests a minute). `MAX_USD_PER_RUN` stops Claude Code itself, but a
  run that goes wrong could call the model some other way until `RUN_MINUTES` is up; these are the caps that hold.

### 3. The Worker

Workers & Pages, Create, **Import a repository**: `larsdav/agent-runner`, production branch `main`, deploy command
`npx wrangler deploy` (the default). Workers Builds builds the container image from the `Dockerfile`; the first deploy
takes several minutes while Cloudflare provisions it.

Then the Worker's Settings, Variables and Secrets, add three **secrets**:

| Secret | Value |
| --- | --- |
| `GITHUB_WEBHOOK_SECRET` | the webhook secret from step 1 |
| `GITHUB_APP_PRIVATE_KEY` | the whole `.pem` file from step 1, including the BEGIN and END lines |
| `AI_GATEWAY_TOKEN` | the gateway token from step 2 |

**Let GitHub's webhook through Cloudflare Access.** Your `workers.dev` apps are behind Access (its login page), and
GitHub cannot log in: every delivery would get a 302 to the login page and nothing would run. In Cloudflare Zero Trust,
Access, Applications, add a **self-hosted** application for exactly
`agent-runner.therealdavidlarsen.workers.dev/github/webhook`, with one policy: action **Bypass**, include **Everyone**
(Cloudflare's documented way to make a webhook receiver public: Access, "Common policies", "Bypass a public endpoint").
A more specific path takes precedence, so the rest of the address stays behind your login. This is safe because the
Worker refuses any delivery without GitHub's signature made with your webhook secret (401).
If instead Access protects the Worker itself (Workers & Pages, the Worker, **Access** tab: "protect this Worker" or
"protect all Workers"), that covers every address and path of it, so use that tab's option to make this Worker public
(Cloudflare's "Make a Worker public when all Workers are protected"). That is safe too: the Worker answers only `/`
(its name) and the signed webhook, and 404 to anything else.

Until all three secrets and `GITHUB_APP_ID` are set, the webhook answers 503 and nothing runs. Once they are, the App's
page (Advanced, Recent deliveries) shows the ping answered "pong" when you redeliver it.

### 4. Branch protection

On each repository the runner works on, protect `main`: require a pull request and the `check` status before
merging. Once you trust the gate and have set `GATE_MODE` to `live`, you can require `gate` too (auto-merge waits for
it either way). The runner cannot push to `main` anyway (step "Pushes go only to the run's branch"), but this also covers
anything else.

### 5. Try it

Open an issue on `home` such as "Add a line to the README saying what Home is", comment `/agent`, and watch the issue.
The Worker's logs (Workers & Pages, agent-runner, Logs) show `run.started` and `run.ended`.

## When something goes wrong

- **No 👀 and no reply**: the comment was ignored. Check the App's Recent deliveries: 202 `{"ignored": "..."}` says
  why (user or repository not allowed, an edited comment). 401 means the webhook secret differs; 503 means a secret
  or `GITHUB_APP_ID` is missing; 302 means Cloudflare Access sent it to its login page (Set up, step 3: the bypass
  for `/github/webhook`).
- **"The runner failed while setting up: git clone failed"**: the App is not installed on that repository.
- **"API Error: 401" from the model**: the gateway token or the Anthropic provider key is wrong or missing.
- **"The push was refused"**: usually `.agents/check.sh` failed in the pre-push hook, or the change touched
  `.github/workflows/`; the output is in the comment. Comment `/agent` again with what to fix; the branch carries on.
- **"Pushed to `agent/issue-7`, but opening the pull request failed"**: open it from the branch on GitHub, or comment
  `/agent` again.
- **No `gate` check on a pull request**: the App's Recent deliveries show the *pull_request* delivery's answer, 202
  `{"ignored": "..."}` with why (a draft, a fork, a repository not allowed). No delivery at all: the App is not
  subscribed to *Pull request* events. A `gate.failed` line in the Worker's logs with `installation token: HTTP ...` or
  `check-runs: HTTP ...`: the App lacks the Checks permission, or you have not yet accepted the new permissions on its
  installation (GitHub asks on the installation's page after the App's permissions change).
- **The gate says "not reviewed: the model could not be reached"**: as "API Error: 401" above (the gateway token or the
  Anthropic key), or the model was busy; push again to review again.

## Develop

`npm install`, then `.agents/check.sh` (tests, type check and lint: `npm run lint`, ESLint with `eslint.config.js`). The tests cover everything outside the Workers runtime:
the webhook signature, the command and who may give it, the App's JWT, tokens, the egress rules and the credential
each request leaves with (`handleOutbound` with a stub network), what a push may write, the ledger, what a request to
work does before the sandbox (`start`), the prompt and the reports, and the gate end to end against a stub GitHub and
model (`test/gate.test.ts`, `test/review.test.ts`). The container and Durable Object only run on Cloudflare; `docker build .` checks the image builds.

Built on Cloudflare's coding-agent runner (`cloudflare/sandbox-sdk`, `examples/coding-agents`), with the GitHub App,
the push check, the run lifecycle and the reports added.

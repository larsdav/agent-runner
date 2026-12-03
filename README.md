# Agent runner

Comment `/agent <what to do>` on an issue in one of your repositories. A Cloudflare sandbox clones the repository,
runs Claude Code on the request (following the repository's `AGENTS.md` and `.agents/check.sh`), pushes a branch and
opens a pull request. You review and merge; it never does.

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
2. A fresh container clones the repository, checks out `agent/issue-7` (or carries on with it, if an earlier run made
   it), turns on the factory's git hooks, and runs Claude Code with the issue and your request.
3. When Claude Code finishes, the runner commits anything left uncommitted and pushes the branch. The factory's
   pre-push hook runs `.agents/check.sh` first: if it fails, nothing is pushed and the comment says why.
4. It opens a pull request ("Closes #7", the agent's summary, its commits, the model cost) and comments the link on
   the issue. A second `/agent` on the same issue adds commits to the same pull request.
5. The container is destroyed, so it stops costing anything.

On one of its own pull requests (a branch starting `agent/`), `/agent <what to change>` works on that branch, for
example after a review: `/agent Address the review comments.` It refuses any other pull request.

Anything else (another person, another repository, an edited comment, a comment without `/agent`) is ignored with no
reply, so nobody else can make it write anything.

### Limits

| Setting (`wrangler.jsonc` vars) | Default | What it does |
| --- | --- | --- |
| `MAX_RUNS_PER_DAY` | 10 | Runs a day (Chicago time). Past it: "That's all 10 runs for today." |
| `RUN_MINUTES` | 45 | A run still going after this is stopped and reported; nothing is pushed. |
| `MAX_USD_PER_RUN` | 10 | Claude Code's own `--max-budget-usd`: it stops when the model spend reaches this. |
| `MODEL` | `claude-opus-5-5` | The model. `claude-sonnet-5-5` costs less. |
| `ALLOWED_REPOS`, `ALLOWED_USERS` | `larsdav/home`, `larsdav` | Comma-separated. A repository also needs the App installed on it. |
| `PUBLIC_HOSTS` | `registry.npmjs.org` | Hosts the sandbox may download from (GET only, no credentials). |

One run at a time per issue; a second `/agent` while one is going gets "A run for this one is still going".

### Cost

Containers on Workers Paid include 25 GiB-hours of memory, 375 vCPU-minutes and 200 GB-hours of disk a month. A run
uses a `standard-1` instance (½ vCPU, 4 GiB, 8 GB), so about 15 to 20 twenty-minute runs a month fit in what is
included; more cost a few cents each. The real cost is the model, billed to your Anthropic account: each report
says what the run cost.

## What the sandbox can and cannot do

Claude Code runs with `--dangerously-skip-permissions` inside the container, as Cloudflare's own template does.
Safety comes from the walls around it, not from prompts:

- **No credentials inside.** The container has no internet of its own: every HTTP and HTTPS request goes through
  `src/outbound.ts` in the Worker, which adds a credential per request and only where `src/egress.ts` allows:
  - the model, only through your AI Gateway (the Worker adds the gateway token; the gateway adds your Anthropic key);
  - `github.com`, only git for the one repository of the run, with a token that can read and push code and nothing
    else (no issues, no pull requests, no settings, no other repository);
  - package downloads from `PUBLIC_HOSTS`, read only.
  Everything else is refused with a 403.
- **Pushes go only to the run's branch.** The Worker reads each push and refuses one that updates any other branch,
  whatever git command the agent tries. Branch protection on `main` is a second wall (below).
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
- **Repository permissions**: Contents *Read and write*, Issues *Read and write*, Pull requests *Read and write*
  (Metadata *Read* is added by itself). Nothing else.
- **Subscribe to events**: *Issue comment*.
- **Where can this GitHub App be installed?** *Only on this account*.

Create it, then on its page:

- Note the **App ID** and put it in `wrangler.jsonc` as `GITHUB_APP_ID` (a pull request; it is not a secret).
- **Generate a private key**: a `.pem` file downloads; keep it for step 3, then delete the download.
- **Install App**, *Only select repositories*: `home` (and later any other repository you add to `ALLOWED_REPOS`).

### 2. The AI Gateway and your Anthropic key

Cloudflare dashboard, AI, **AI Gateway**, Create gateway, named `agent-runner` (as `AI_GATEWAY_ID`):

- Settings: turn on **Authenticated Gateway** and create a token; keep it for step 3.
- **Provider keys** (bring your own key): add your Anthropic API key for Anthropic. The Worker never sees it.
- Optional: a rate limit on the gateway, and a monthly spend limit in the Anthropic console, as a backstop to
  `MAX_USD_PER_RUN`.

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

Until all three and `GITHUB_APP_ID` are set, the webhook answers 503 and nothing runs. Once they are, the App's page
(Advanced, Recent deliveries) shows the ping answered "pong" when you redeliver it.

### 4. Branch protection

On each repository the runner works on, protect `main`: require a pull request and the `check` status before
merging. The runner cannot push to `main` anyway (step "Pushes go only to the run's branch"), but this also covers
anything else.

### 5. Try it

Open an issue on `home` such as "Add a line to the README saying what Home is", comment `/agent`, and watch the issue.
The Worker's logs (Workers & Pages, agent-runner, Logs) show `run.started` and `run.ended`.

## When something goes wrong

- **No 👀 and no reply**: the comment was ignored. Check the App's Recent deliveries: 202 `{"ignored": "..."}` says
  why (user or repository not allowed, an edited comment). 401 means the webhook secret differs; 503 means a secret
  or `GITHUB_APP_ID` is missing.
- **"The runner failed while setting up: git clone failed"**: the App is not installed on that repository.
- **"API Error: 401" from the model**: the gateway token or the Anthropic provider key is wrong or missing.
- **"The push was refused"**: `.agents/check.sh` failed in the pre-push hook; the output is in the comment. Comment
  `/agent` again with what to fix; the branch carries on.

## Develop

`npm install`, then `.agents/check.sh` (tests and type check). The tests cover the pure parts: the webhook signature,
the command and who may give it, the App's JWT, tokens, the egress rules, what a push writes, the prompt and the
reports. The container and Durable Object only run on Cloudflare; `docker build .` checks the image builds.

Built on Cloudflare's coding-agent runner (`cloudflare/sandbox-sdk`, `examples/coding-agents`), with the GitHub App,
the push check, the run lifecycle and the reports added.

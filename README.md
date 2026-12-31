# SecondEyes — Bitbucket PR Review Copilot

**Docs:** [FAQ](FAQ.md) · [AGENTS.md](AGENTS.md) · [CHANGELOG](CHANGELOG.md)


SecondEyes is an Atlassian Forge app for Bitbucket that reviews pull requests where reviewers already work: on the pull request page, in a Rovo chat, and — through Atlassian MCP (the `rovo:mcp` module) — from the AI client or coding agent a developer already uses. It was built for [Codegeist 2026](https://codegeist2026.devpost.com/).

![License: MIT](https://img.shields.io/badge/license-MIT-green)
![Built with Atlassian Forge](https://img.shields.io/badge/built%20with-Atlassian%20Forge-0052CC)

**Demo video:** https://youtu.be/D9OlxEP6KTY

## What it does

- **PR overview panel** — a verdict (Ready / Needs work / Blocked), a risk score out of 100, and findings with exact file and line references, shown directly on the pull request page.
- **Automatic review comment** — a Forge trigger reviews each newly opened pull request and posts the verdict, risk score, and findings as a comment on the PR. A failed run is reported as a failure, never as a review.
- **Five deterministic checks** — missing tests for changed source files, missing linked Jira issue keys, oversized diffs, risky files, and secret-like strings in the diff (reported by location, never by value). A changed file counts as a test file when it sits in a `test`, `tests`, `__tests__`, `spec`, or `e2e` directory at any depth — including a top-level one, as in `test/helpers.js` — or is named like `*.test.js`, `*.spec.js`, `test_*.py`, `*_test.go`, `*_test.rb`, or a capitalised `*Test`/`*Tests`/`*Spec`/`*Specs` code file such as `FooTest.java`, `FooTest.kt`, `FooTests.swift`, `FooTest.cs`, `FooTest.php`, or `FooSpec.scala` (so `Contest.java` is not a test file).
- **Rovo agent** — "SecondEyes Reviewer" reviews a pull request or answers questions about it in Rovo chat, with four read-only actions, and its prompt requires a file, line, or issue key for every claim and forbids stating a Jira status. Because Bitbucket workspace scopes and Jira site scopes cannot live in one Forge app, the Rovo surface ships as a companion app installed on the Jira site; live invocation of all four actions was verified in Rovo Chat on our demo site on 20 Dec 2026 (see Limitations).
- **MCP tools** — the same four actions are exposed as an MCP server ("SecondEyes MCP"): `review-pull-request`, `list-open-pull-requests`, `get-pr-diff-summary`, `get-linked-jira-issues`. Tool exposure to MCP-compatible apps is enabled in Atlassian Administration; an OAuth invocation from an external MCP client has not yet been exercised end to end (see Limitations).

## How it works

One review engine, four surfaces. The engine is plain JavaScript; everything around it only fetches input and delivers output.

```mermaid
flowchart LR
  PR["Pull request in Bitbucket"]
  Page["Reviewer on the PR page"]
  Chat["Rovo chat"]
  Client["AI client / coding agent"]

  T["Trigger<br/>PR created event"]
  P["PR overview panel<br/>native UI + resolver"]
  A["Rovo agent<br/>SecondEyes Reviewer"]
  M["MCP server<br/>SecondEyes MCP"]

  H["Handlers<br/>src/index.js"]
  F["Fetch layer + trigger run<br/>src/trigger.js"]
  E["Review engine<br/>src/heuristic.js<br/>pure JS, no Forge imports"]
  BB[("Bitbucket API<br/>through Forge api.asApp()")]
  OUT["Verdict, risk score,<br/>findings with file:line"]

  PR -->|"avi:bitbucket:created:pullrequest"| T
  Page --> P
  Chat --> A
  Client --> M

  T --> H
  P --> H
  A -->|"4 actions"| H
  M -->|"same 4 actions, as tools"| H

  H --> F
  F -->|"GET: PR, diffstat, diff"| BB
  F --> E
  E --> OUT
  OUT --> H
  F -->|"POST review comment<br/>trigger path only — the only write"| PR
  H --> P
  H --> A
  H --> M
```

### 1. Trigger — the automatic comment

1. A pull request is created in a repository where the app is installed. Forge fires `avi:bitbucket:created:pullrequest` and invokes `onPrOpened`.
2. The handler always calls Bitbucket as the app (`api.asApp()`). `reviewPrWithClient` reads the workspace, repository, and PR id from the event and fetches the PR, its diffstat, and its diff.
3. The engine runs and returns the verdict, the risk score, and the findings.
4. The trigger posts the first automated review comment on the PR — the only write the app ever makes.
5. It logs the PR id, the repository, and the outcome — never diff content.

If any step fails, the trigger returns `{ ok: false, reason }` and logs the error. It never posts a pretend review.

### 2. Panel — the verdict on the pull request page

1. The PR overview panel (`render: native`) loads on the pull request page and calls the `getReview` resolver.
2. The resolver takes the workspace, repository, and PR id from the panel context and runs `fetchPrReview(api.asApp(), target)` — the same read-only fetch the trigger uses.
3. The panel shows the verdict, risk score, and findings.
4. If the fetch fails, the resolver returns no verdict and a note saying the PR could not be fetched. It never falls back to a placeholder "Ready".

### 3. Rovo agent — review and Q&A in chat (live-verified via companion app)

1. In Rovo chat, the user starts **SecondEyes Reviewer** (companion app installed on the Jira site, since Bitbucket workspace scopes and Jira site scopes cannot be combined in one Forge app) (starters: "Review this pull request", "Is this PR ready to merge?", "What did this PR miss?").
2. The agent calls its actions: `get-pr-diff-summary`, then `get-linked-jira-issues`, then `review-pull-request`.
3. It presents the verdict, the risk score, and the findings ordered by severity, with files and lines.
4. Its prompt forbids inventing a file, a line number, or an issue key, and forbids stating a Jira issue's status — the app cannot read Jira, so the agent must say the status is unverified.

The agent also carries a Rovo skill, `secondeyes-playbook`, loaded from `skills/secondeyes-playbook/`.

### 4. MCP — the same actions as tools (exposure enabled, client invocation unverified)

Each action is declared once in `manifest.yml` and consumed twice: by the Rovo agent and by the `rovo:mcp` module ("SecondEyes MCP"). An AI client calls a tool; Forge invokes the same handler, which resolves the inputs, reads through `api.asApp()`, and returns the result.

| Tool | Inputs | Reads | Returns |
| --- | --- | --- | --- |
| `review-pull-request` | `repository`, `pullRequestId` | PR, diffstat, diff | Verdict, risk score, findings with file:line, linked issue keys |
| `list-open-pull-requests` | `repository` | Open PR list, all pages (max 10) | Open PRs, oldest first, compact fields |
| `get-pr-diff-summary` | `repository`, `pullRequestId` | Diffstat only — no diff text | Files changed, lines added and removed, largest files |
| `get-linked-jira-issues` | `repository`, `pullRequestId` | PR metadata only | Issue keys from the branch name, title, and description |

- `repository` is `"workspace/repo"`. A bare repository slug falls back to the workspace in the invocation context; an explicit `workspace/repo` always wins.
- `pullRequestId` is a positive integer (a numeric string is accepted).
- Every tool is read-only (`actionVerb: GET`). No tool can modify a pull request.
- A Jira issue key's status is always the literal `unknown` — the app reads no Jira data.

**Responses.** Success is `{ ok: true, ...data }`. Failure is `{ ok: false, error: { code, message, status? } }` and carries no verdict, no findings, and no summary, so a failed call can never be mistaken for a review:

| `error.code` | Meaning | Bitbucket was called |
| --- | --- | --- |
| `invalid-input` | The inputs do not identify a repository or PR | No |
| `not-found` | Bitbucket answered 404 | Yes |
| `forbidden` | Bitbucket answered 401 or 403 (scopes or installation) | Yes |
| `fetch-failed` | Anything else: network, 5xx, malformed response | Yes |

Error messages never echo the raw input. When a paginated list or a diffstat stops at the page cap, the response says `truncated: true`.

## Scopes and privacy

| Scope | Used for |
| --- | --- |
| `read:pullrequest:bitbucket`, `read:repository:bitbucket` | Every read: PR metadata, the open-PR list, diffstat, and diff — used by the trigger, the panel, and the four tools |
| `write:pullrequest:bitbucket` | Posting the automatic review comment. Used by the trigger only; nothing else writes |

- **No storage.** The app declares no storage. Everything is fetched when a request is made and discarded when it ends.
- **No third-party egress.** The backend calls only the Bitbucket API through `api.asApp()`. It calls no model and no external service, and `package.json` contains nothing beyond Forge and React packages.
- **Secrets are never echoed.** The secret-like-string check reports where a match is, never what it is. Findings never contain the matched value, so neither does the PR comment, and the logs carry only the PR id and repository. Tool error messages never echo the input. 
- **No Jira access.** Issue keys are extracted by pattern from text the PR already contains. The app holds no Jira scope and reads no Jira data.
- **Reads are made as the app.** Every path uses `api.asApp()`, so what the app can read is bounded by where it is installed and by the scopes above — not by the permissions of the person asking. Data leaves the app only in the response to the caller: the PR panel, Rovo, or the MCP client that made the call.

See [PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).

## Install

Install SecondEyes on your Bitbucket workspace (production environment): https://developer.atlassian.com/console/install/faef5d5c-890c-4191-9ac7-52ee2ff0c249?signature=AYABeEgD5w33WAi%2FgDpAQCeDSx0AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBjMnuV%2Bo3ffkDImXMsC5q5wAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDJEn5RmKpX1R4yPpOQIBEIA7PMNoV%2FjdZYtupfnZUPSPYNEOevRDOHsccZtrMtnPBbUyDtvv%2Fjm1BaXspHRRZyI28lZlr2ZFiyW3gYIAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgE3F4Pw%2BEx1HomAC%2BlRKg37AAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMjtPbPRg4TqTMy1tuAgEQgDvlci1xd1Wb3xyTf7iaSrV%2FGm%2FSmFNuo0tby6kN5WsR6hnIGCpJJIURhK6AixWkXc%2Bv09dWUNK4NQgLVgAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAVHeaQJc5g3nKXxYmyY4RxUAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAxW1RaO0bdxMg3htYwCARCAOxSfI67TK2uvpFWvLZpt2lPZ75OiMxYX%2BEJsrQwSQ3cRQ5wIZIHy1c4znM8jGKH6oLwKWTnSzATi6PAOAgAAAAAMAAAQAAAAAAAAAAAAAAAAAPhUJ7sl1jL8Awcy%2BteAwZH%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADJLHPOXT%2F76zTy%2BrHZzIduDmWJHnjTOy4g1umJINdVw7M84lX2XaXGrUkBS6K5eCeTxgAVkShPi5WaU9knEy%2BYcUVM%3D&product=bitbucket

Demo pull request: https://bitbucket.org/secondeyes-demo-akas/secondeyes-demo/pull-requests/2 — a CSV bulk import with intentionally no tests and no linked Jira issue, showing a live Needs work 40/100 review.

## Local development

You need Node and the [Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/).

```bash
npm install
npm test        # node --test: engine, handlers, trigger, MCP actions
npm run lint    # forge lint
```

`npm test` runs `node --test` on five files: `test/heuristic.test.mjs`, `test/handlers.test.mjs`, `test/trigger.test.mjs`, `test/mcp-actions.test.mjs`, and `test/hardening.test.mjs`. It runs on plain Node — nothing is deployed. 201 tests at the time of writing, all passing.

The engine has no Forge imports, so a new check can be written and tested without the platform. The trigger logic is testable the same way: `reviewPrWithClient(client, event)` takes the Bitbucket client as an argument.

## Deploy

```bash
npm install
forge deploy
forge install
forge logs      # trigger output: PR id, repository, outcome
```

## Limitations

Stated plainly, because a review tool is only useful if you know when not to trust it.

- **The checks are heuristics.** They pattern-match the diff; they do not understand it. Expect false positives — for example a test fixture that looks like an API key, or a team that records Jira issues somewhere other than the branch name, title, or description. Every finding names a file and line so a reviewer can confirm or dismiss it in seconds, and the verdict is advisory: the app has no merge check and never blocks a merge.
- **No measured accuracy.** The checks have not been benchmarked on real repositories; there is no false-positive rate to publish.
- **The secret check is a first-pass flag, not a secret scanner.** It can miss a real credential and is no substitute for dedicated secret scanning.
- **The Rovo agent is a language model under a prompt.** Its rules — answer only from tool results, cite evidence, never state a Jira status — are enforced by the prompt and by the shape of the tool output, not by a hard runtime guarantee. Treat its prose as a reading of the findings, and the findings as the source of truth.
- **The automatic comment reflects the PR as it was when it opened.** The trigger listens only to `avi:bitbucket:created:pullrequest`; later pushes do not re-post it. The panel fetches the PR each time it loads, and the Rovo agent and `review-pull-request` can review the current state on request. 
- **A trigger run can fail.** A network error or a 5xx from Bitbucket means no comment. The failure is returned as `{ ok: false, reason }` and logged; there is no retry.
- **Jira status is never verified.** The app reads no Jira data. Issue keys are extracted by pattern from the branch name, title, and description, and every status is the literal `unknown`. The manifest records this as a platform limitation (ECO-223).
- **Reads are made as the app, not as the user.** Results reflect where the app is installed and its scopes, not the permissions of the person asking. There is no per-user option yet.
- **Lists are capped.** `list-open-pull-requests` reads at most 10 pages of 100 and reports `truncated: true` when it stops early.
- **Live-verified surfaces: the panel, the trigger, and the Rovo agent.** On 20 Dec 2026 the PR panel rendered a fresh review from live data (Needs work, 40/100, findings with file and line) on the public demo PR, matching the trigger comment. The same day, the companion "SecondEyes Reviewer" app (development v2.0.0, installed on our Jira demo site) was invoked live in Rovo Chat and all four actions returned real data: review of PR #2 (Needs work, 40/100, findings at README.md:1 and src/bulk-import.js:1), open PR list (#1 and #2), diff summary (2 files, +285/-0), and linked Jira issues (honestly empty). The companion reads public repositories through the public Bitbucket API; private-repository reads remain served by the panel and trigger of the main app. MCP tool exposure ("Expose tools to MCP-compatible apps") is enabled in Atlassian Administration, but an OAuth invocation from an external MCP client has not yet been exercised end to end — the consent screen did not appear in our test — so we do not claim it. Bitbucket's asynchronous diff response (HTTP 202) for very large diffs is also unverified.

## Repository layout

```text
manifest.yml                 Forge modules: panel, Rovo agent + skill, MCP server, 4 actions, trigger
src/heuristic.js             review engine — pure JavaScript, no Forge imports
src/trigger.js               fetch layer (Bitbucket API) + the PR-opened review run
src/index.js                 Forge handlers: panel resolver, 4 action handlers, trigger handler
src/frontend/index.jsx       PR overview panel (native UI)
skills/secondeyes-playbook/  Rovo skill loaded by the agent
test/*.test.mjs              unit tests (node --test)
```

## License

MIT

Docs: [Architecture](docs/ARCHITECTURE.md) · [FAQ](FAQ.md) · [AGENTS.md](AGENTS.md) · [CHANGELOG](CHANGELOG.md)

**Docs:** [Development guide](docs/DEVELOPMENT.md)

**Docs:** [Troubleshooting](docs/TROUBLESHOOTING.md)

# SecondEyes — Bitbucket PR Review Copilot

SecondEyes is an Atlassian Forge app for Bitbucket that reviews pull requests
where reviewers already work. It was built for
[Codegeist 2026](https://codegeist2026.devpost.com/).

**Demo video:** https://youtu.be/D9OlxEP6KTY

## What it does

- **PR overview panel** — a verdict (Ready / Needs work / Blocked), a risk
  score out of 100, and findings with exact file and line references, shown
  directly on the pull request page.
- **Automatic review comment** — every newly opened pull request gets a
  SecondEyes review comment with the same verdict, risk score, and findings.
- **Heuristic checks** — missing tests for changed source files, missing
  linked Jira issue keys, oversized diffs, risky files, and secret-like
  strings in the diff.
- **Rovo agent** — "SecondEyes Reviewer" answers questions about a pull
  request and reviews it on request, citing evidence (file, line, issue key)
  for every claim and never inventing an issue status.
- **MCP tools** — four tools for AI clients: `review-pull-request`,
  `list-open-pull-requests`, `get-pr-diff-summary`, and
  `get-linked-jira-issues`.

## Install

Installation link: _coming soon (placeholder — the production installation
link will be added here once sharing is enabled in the Atlassian developer
console)._

To build and deploy it yourself you need the
[Forge CLI](https://developer.atlassian.com/platform/forge/getting-started/):

```bash
npm install
forge deploy
forge install
```

## How it works

The review engine (`src/heuristic.js`) is pure JavaScript with no Forge
imports and is covered by unit tests (`npm test`). The Forge handlers in
`src/index.js` and `src/trigger.js` wire that engine to the PR panel, the
PR-opened trigger, the Rovo agent actions, and the MCP tools. The app reads
pull request metadata and diffs through the Forge Bitbucket API and posts
its review as a PR comment; it stores no data of its own. See
[PRIVACY.md](PRIVACY.md) and [TERMS.md](TERMS.md).

## Permissions

- `read:pullrequest:bitbucket`
- `read:repository:bitbucket`
- `write:pullrequest:bitbucket` (to post the review comment)

## License

MIT

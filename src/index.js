// SecondEyes — backend handlers.
//
// The review engine lives in ./heuristic.js (pure JavaScript, no Forge
// imports, fully unit-tested). This file only wires that engine to the
// Forge runtime: the panel resolver, the four Rovo/MCP actions, and the
// PR-opened trigger.
//
// M0/M1 honesty rule: the four actions and the panel resolver below only
// run the engine when the caller already supplied the PR data — with no
// data they return empty findings plus a `note` explaining what is
// missing, and never invent a review. The exception is the PR-opened
// trigger (onPrOpened, wired in ./trigger.js): it fetches the PR itself
// through the Forge Bitbucket API (api.asApp()) and posts a real review
// comment. The engine itself already runs for real whenever a payload
// carries { diff, linkedIssues } or { diff, prMeta } (see the unit tests).
import api from '@forge/api';
import ResolverModule from '@forge/resolver';
import { reviewFromPayload, summarizeDiff, extractLinkedIssues } from './heuristic.js';
import { reviewPrWithClient, fetchPrReview, extractPanelTarget } from './trigger.js';

// @forge/resolver ships a CommonJS build whose default export resolves
// differently per loader: Forge's bundler hands us the Resolver class
// directly (as the official templates use it), while plain Node hands us
// the exports object whose `.default` IS the class. This line works in
// both, so the handlers stay unit-testable with plain `node --test`.
const Resolver = typeof ResolverModule === 'function'
  ? ResolverModule
  : ResolverModule.default;

const resolver = new Resolver();

resolver.define('getReview', async (req) => {
  // Panel fix (19 Dec 2026): the panel used to invoke with no payload and
  // this resolver answered reviewFromPayload({}) — verdict/risk null, the
  // blank panel seen live while the trigger comment showed Needs work
  // 40/100. Now the resolver fetches the PR itself (same read-only fetch
  // as the trigger) using the Forge context / frontend payload.
  const payload = (req && req.payload) || {};
  if (payload.diff && Array.isArray(payload.diff.files)) {
    return reviewFromPayload(payload);
  }
  const target = extractPanelTarget(payload)
    || extractPanelTarget(req && req.context)
    || extractPanelTarget(req);
  if (!target) {
    return reviewFromPayload(payload);
  }
  try {
    return await fetchPrReview(api.asApp(), target);
  } catch (error) {
    return {
      verdict: null, riskScore: null, findings: [],
      summary: { filesChanged: 0, linesAdded: 0, linesRemoved: 0, largestFiles: [] },
      note: `SecondEyes panel could not fetch this PR: ${error && error.message ? error.message : String(error)}`,
    };
  }
});

export const handler = resolver.getDefinitions();

// Action handlers. Each one is wired to an `action` module in manifest.yml
// and is also exposed to external coding agents through the `rovo:mcp` module.
//
// Forge action handlers receive (payload, context); payload is the inputs
// object declared in the manifest (repository, pullRequestId). In M1 the
// fetch layer reads the diff / PR metadata from Bitbucket with .asUser()
// and feeds them to the engine. Until then, the handlers below only run
// the engine when the caller already supplied the data.
export async function reviewPullRequest(payload) {
  return reviewFromPayload(payload);
}

export async function listOpenPullRequests(payload) {
  // TODO (M1): fetch open PRs from Bitbucket via .asUser() using
  // payload.repository, oldest first. Empty result is honest: no data has
  // been fetched yet, so nothing is listed.
  return {
    pullRequests: [],
    note: 'TODO (M1): fetch open pull requests from Bitbucket via .asUser() — no data fetched yet.',
  };
}

export async function getPrDiffSummary(payload) {
  // If the caller already supplied a diff (tests, or the M1 fetch layer),
  // the summary is computed for real. Otherwise the empty shape + note.
  const input = (payload && typeof payload === 'object') ? payload : {};
  if (input.diff && Array.isArray(input.diff.files)) {
    return summarizeDiff(input.diff);
  }
  return {
    filesChanged: 0,
    linesAdded: 0,
    linesRemoved: 0,
    largestFiles: [],
    note: 'TODO (M1): fetch the PR diff from Bitbucket via .asUser() — no data fetched yet.',
  };
}

export async function getLinkedJiraIssues(payload) {
  // Issue keys are extracted from the PR's own metadata (branch, title,
  // description) — never from the Jira API: a Forge Bitbucket app cannot
  // read Jira (workspace scopes cannot be used with site scopes, ECO-223).
  // Status is always 'unknown'; a supplied status is never trusted, it is
  // normalised to 'unknown' so no answer can claim a verified status.
  const input = (payload && typeof payload === 'object') ? payload : {};
  if (input.prMeta && typeof input.prMeta === 'object') {
    return {
      issues: extractLinkedIssues(input.prMeta),
      note: 'Issue keys were extracted from the PR branch, title, and description. Status is always unknown — a Forge Bitbucket app cannot read Jira.',
    };
  }
  if (Array.isArray(input.linkedIssues)) {
    return {
      issues: input.linkedIssues.map((issue) => ({
        key: issue.key,
        status: 'unknown',
        source: issue.source || 'supplied',
      })),
      note: 'Status is always unknown — a Forge Bitbucket app cannot read Jira, so a supplied status is never trusted.',
    };
  }
  return {
    issues: [],
    note: 'TODO (M1): fetch the PR metadata (branch, title, description) from Bitbucket via .asUser() and pass { prMeta } — issue keys are extracted from there, never from the Jira API.',
  };
}

// Trigger handler: runs when a pull request is created. The real work
// lives in ./trigger.js: it fetches the PR metadata + diff through the
// Forge Bitbucket API (api.asApp(), the installed scopes), runs the engine
// above, and posts the first automated review comment on the PR
// (write:pullrequest:bitbucket). A failure is reported honestly as
// { ok: false, reason } — it never pretends the review happened.
//
// Forge calls trigger handlers with (event, context) — the second
// argument is the Forge context object, NOT a Bitbucket client, so it is
// deliberately ignored. The client is ALWAYS api.asApp(). (An earlier
// version used `client || api.asApp()`; because the context is always
// truthy, api.asApp() was never reached and every trigger invocation
// failed with "client.requestBitbucket is not a function" — see
// ~/workspace/codegeist/trigger-diagnosis.md §4.3.)
// The injection point for tests is reviewPrWithClient(client, event)
// in ./trigger.js, which takes the client explicitly.
//
// Entry and failure are logged (PR id + repo only — never diff content
// or secret-like values) so `forge logs` shows whether the trigger ran.
export async function onPrOpened(event, _context) {
  const label = describeEventForLog(event);
  try {
    console.log(`SecondEyes trigger: PR created event received for ${label}`);
    const result = await reviewPrWithClient(api.asApp(), event);
    if (result.ok) {
      const outcome = result.verdict || result.skipped || 'done';
      const risk = typeof result.riskScore === 'number' ? result.riskScore : '?';
      console.log(`SecondEyes trigger: reviewed ${label} — ${outcome} (risk ${risk}/100)`);
    } else {
      console.error(`SecondEyes trigger failed for ${label}: ${result.reason}`);
    }
    return result;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    console.error(`SecondEyes trigger failed for ${label}: ${message}`);
    return {
      ok: false,
      reason: `SecondEyes trigger failed: ${message}`,
    };
  }
}

// Minimal event label for logs: PR number + repo slug only. Never the
// diff, the description, or anything that could carry a secret.
function describeEventForLog(event) {
  const input = (event && typeof event === 'object') ? event : {};
  const data = (input.event && typeof input.event === 'object') ? input.event : input;
  const prId = (data.pullrequest && typeof data.pullrequest.id !== 'undefined')
    ? data.pullrequest.id
    : '?';
  const repo = (data.repository && typeof data.repository.full_name === 'string')
    ? data.repository.full_name
    : 'unknown repo';
  return `PR #${prId} in ${repo}`;
}

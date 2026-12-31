// SecondEyes — backend handlers.
//
// The review engine lives in ./heuristic.js (pure JavaScript, no Forge
// imports, fully unit-tested). This file only wires that engine to the
// Forge runtime: the panel resolver, the four Rovo/MCP actions, and the
// PR-opened trigger.
//
// Every handler works the same way: the PR data is fetched through the
// Forge Bitbucket API (api.asApp(), the installed scopes) by the fetch
// layer in ./trigger.js, and only then does the engine run — nothing is
// invented. The four actions answer a failed call with an explicit error
// shape { ok: false, error: { code, message } } that carries no verdict at
// all, so a failure can never be mistaken for a "Ready" review.
//
// Honesty rules that hold everywhere: a finding never contains a
// secret-like value, and a Jira issue's status is never claimed (a Forge
// Bitbucket app cannot read Jira — ECO-223).
import api from '@forge/api';
import ResolverModule from '@forge/resolver';
import { reviewFromPayload } from './heuristic.js';
import {
  reviewPrWithClient,
  fetchPrReview,
  extractPanelTarget,
  resolveActionTarget,
  fetchOpenPullRequests,
  fetchPrDiffSummary,
  fetchPrLinkedIssues,
} from './trigger.js';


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
// Forge action handlers receive (payload, context): payload is the inputs
// object declared in the manifest (repository, pullRequestId), context is
// the Forge invocation context. resolveActionTarget (./trigger.js) turns
// the inputs into { workspace, repository, pullRequestId }: `repository`
// is "workspace/repo", as the manifest documents, and the context only
// supplies the workspace when `repository` is a bare repo slug. The data
// is then fetched with api.asApp() over the same read-only routes the
// trigger and the panel use. No action ever writes to Bitbucket.
//
// Failure shape (shared by all four):
//   { ok: false, error: { code, message, status? } }
//     invalid-input — the inputs do not identify a repository / PR. No
//                     Bitbucket call is made.
//     not-found     — Bitbucket answered 404 (unknown repo or PR id).
//     forbidden     — Bitbucket answered 401/403 (scopes / installation).
//     fetch-failed  — anything else (network, 5xx, malformed response).
// An error carries no verdict, findings or summary — it can never be
// mistaken for a review. Success shape: { ok: true, ...data }.
export async function reviewPullRequest(payload, context) {
  // The same read-only fetch + engine run the panel resolver uses:
  // verdict, risk score, findings with file:line, linked issues.
  const resolved = resolveActionTarget(payload, context);
  if (!resolved.ok) return resolved;
  return runAction(() => fetchPrReview(api.asApp(), resolved.target));
}


export async function listOpenPullRequests(payload, context) {
  // Open PRs of the repository, oldest first, compact fields only.
  const resolved = resolveActionTarget(payload, context, { needPullRequestId: false });
  if (!resolved.ok) return resolved;
  return runAction(() => fetchOpenPullRequests(api.asApp(), resolved.target));
}


export async function getPrDiffSummary(payload, context) {
  // Files changed, lines added/removed, largest files — from the diffstat.
  const resolved = resolveActionTarget(payload, context);
  if (!resolved.ok) return resolved;
  return runAction(() => fetchPrDiffSummary(api.asApp(), resolved.target));
}


export async function getLinkedJiraIssues(payload, context) {
  // Issue keys from the PR branch, title and description — never from the
  // Jira API. Every status is 'unknown' by construction (extractLinkedIssues).
  const resolved = resolveActionTarget(payload, context);
  if (!resolved.ok) return resolved;
  return runAction(() => fetchPrLinkedIssues(api.asApp(), resolved.target));
}


// Runs one action fetch and normalises its outcome: { ok: true, ...data }
// on success, the error shape above when the fetch throws. api.asApp() is
// called inside the try, so a call outside the Forge runtime is reported
// the same way instead of throwing.
async function runAction(fetch) {
  try {
    return { ok: true, ...(await fetch()) };
  } catch (error) {
    return actionFailure(error);
  }
}


function actionFailure(error) {
  const message = error && error.message ? error.message : String(error);
  const status = error && Number.isInteger(error.status) ? error.status : null;
  if (status === 404) {
    return actionError('not-found', 'Bitbucket returned 404 — check that repository is a real "workspace/repo" the app can see, and that the pull request id exists in it.', { status });
  }
  if (status === 401 || status === 403) {
    return actionError('forbidden', `Bitbucket rejected the request (status ${status}) — check that the app is installed on that workspace with read:pullrequest:bitbucket.`, { status });
  }
  return actionError('fetch-failed', `SecondEyes could not fetch data from Bitbucket: ${message}`);
}


function actionError(code, message, extra = {}) {
  return { ok: false, error: { code, message, ...extra } };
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
  // A missing id must read as "?", not as "PR #undefined". The old check
  // compared the id against the STRING 'undefined', which a missing id
  // never equals, so the log said "PR #undefined".
  const rawId = data.pullrequest ? data.pullrequest.id : undefined;
  const usableId = (typeof rawId === 'number' && Number.isFinite(rawId))
    || (typeof rawId === 'string' && rawId.trim() !== '');
  const prId = usableId ? rawId : '?';
  const repo = (data.repository && typeof data.repository.full_name === 'string')
    ? data.repository.full_name
    : 'unknown repo';
  return `PR #${prId} in ${repo}`;
}

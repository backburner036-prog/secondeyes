// SecondEyes — PR-opened trigger implementation.
//
// Wires the `avi:bitbucket:created:pullrequest` event to the heuristic
// engine in ./heuristic.js and posts the first review comment on the PR.
//
// How it works (all through the Forge Bitbucket API, `api.asApp()`, using
// only the three installed scopes — read:pullrequest, read:repository,
// write:pullrequest):
//   1. The event is normalised (workspace + repository + pull request id).
//      Bitbucket UUIDs arrive wrapped in curly braces and MUST be used
//      exactly like that — Bitbucket answers 404 for the same UUID
//      without braces (verified live 2026-11-18: bare UUID 404 in every
//      position, braced UUID 200). The `route` tag keeps the braces raw
//      in the Route value; the URL parser percent-encodes them to
//      %7B...%7D when the request is sent — exactly the form Bitbucket
//      accepts. If the repository carries a `full_name`
//      ("workspace/repo") that is used instead, it is the canonical slug
//      form. An event without those three pieces cannot be reviewed and
//      returns an honest { ok: false, reason } instead of guessing.
//   2. The PR metadata is fetched (title, description, source branch,
//      state). A PR that is no longer OPEN is skipped, not commented on.
//   3. The diffstat (authoritative per-file added/removed counts) and the
//      raw unified diff (added-line contents + new-file line numbers) are
//      fetched and merged into the engine's diff shape. If the fetched
//      diff does not cover every changed file (e.g. Bitbucket truncated
//      it), the comment says so — the secret check then only ran over the
//      lines that were actually fetched.
//   4. The engine runs (runReview) with issue keys extracted from the PR
//      metadata. Issue status is always 'unknown' (ECO-223). A PR that
//      changes no files gets no verdict and no comment (skipped:
//      'empty-diff'), and a review without a verdict is never posted.
//   5. If the latest SecondEyes review comment on the PR (matched by the
//      REVIEW_MARKER footer) already carries the fingerprint of exactly
//      this review, nothing is posted again — Forge can deliver the same
//      event more than once, and a second comment with identical findings
//      would be noise. Findings that changed do get a new comment. If the
//      comments cannot be read at all, the handler posts anyway: a
//      duplicate comment is less bad than no review at all.
//   6. The review comment is posted (verdict + risk score + findings with
//      file:line + linked issues). It is formatted from a real verdict
//      only — formatReviewComment refuses anything else, so a failed or
//      empty review can never read as "Ready". Finding messages never
//      contain a secret-like value — the engine guarantees that, and this
//      module never adds diff content to the comment.
//
// The Forge-dependent parts are exactly two: the `client` passed to
// reviewPrWithClient (in production `api.asApp()`; in tests a mock with
// the same `requestBitbucket(route, options)` shape), and the route
// objects built with the `route` / `routeFromAbsolute` helpers from
// '@forge/api' (requestBitbucket rejects plain strings — see prRoutes).
// Both helpers are pure, so everything here stays unit-testable in plain
// Node without the Forge runtime.
import { createHash } from 'node:crypto';
import { runReview, extractLinkedIssues, summarizeDiff } from './heuristic.js';
import { route, routeFromAbsolute } from '@forge/api';

// Every SecondEyes review comment ends with this marker, so the handler
// can recognise its own earlier comment and avoid posting twice.
export const REVIEW_MARKER = '<!-- secondeyes-review -->';

// ---------------------------------------------------------------------------
// Event normalisation.
// ---------------------------------------------------------------------------

// Bitbucket UUIDs arrive wrapped in curly braces, e.g.
// "{12345678-90ab-cdef-1234-567890abcdef}". Keep them EXACTLY like
// that: Bitbucket wants the braces (URL-encoded to %7B...%7D by the URL
// parser when the request is sent) and answers 404 for the bare UUID.
// An earlier version stripped the braces here (stripBraces) — that was
// the third live trigger bug (see trigger-diagnosis.md §7): every review
// failed with "Bitbucket request failed with status 404".

// Pull { workspace, repository, pullRequestId } out of a trigger event.
// Accepts both the direct payload shape and a wrapped { event: {...} }
// shape. Returns null when the event does not carry all three pieces —
// the caller then reports the failure honestly instead of guessing.
export function normalizePrEvent(event) {
  const input = (event && typeof event === 'object') ? event : {};
  const data = (input.event && typeof input.event === 'object') ? input.event : input;
  const repository = (data.repository && typeof data.repository === 'object') ? data.repository : {};
  const workspace = (data.workspace && typeof data.workspace === 'object') ? data.workspace : {};
  const pullrequest = (data.pullrequest && typeof data.pullrequest === 'object') ? data.pullrequest : {};

  let workspaceRef = '';
  let repositoryRef = '';
  if (typeof repository.full_name === 'string' && repository.full_name.includes('/')) {
    // Canonical slug form, e.g. "one-atlas-kfzx/secondeyes-demo".
    [workspaceRef, repositoryRef] = repository.full_name.split('/');
  } else {
    // UUID fallback (the real Forge event carries no repository.full_name):
    // use the UUIDs verbatim, braces included — Bitbucket 404s without them.
    workspaceRef = typeof workspace.uuid === 'string' ? workspace.uuid : '';
    repositoryRef = typeof repository.uuid === 'string' ? repository.uuid : '';
  }

  const pullRequestId = Number(pullrequest.id);
  if (!workspaceRef || !repositoryRef || !Number.isInteger(pullRequestId) || pullRequestId <= 0) {
    return null;
  }
  return { workspace: workspaceRef, repository: repositoryRef, pullRequestId };
}

// ---------------------------------------------------------------------------
// Unified diff parsing (pure).
// ---------------------------------------------------------------------------

// Parse a unified diff (the text returned by the Bitbucket diff endpoint)
// into a Map of path -> { addedLines: [{ line, content }], added, removed }.
// `addedLines` carry new-file line numbers, so a secret finding can cite
// the exact line. Binary files have no hunks and simply do not appear in
// the map — the diffstat still carries their counts.
//
// Header lines (`--- ` / `+++ `) are only honoured outside a hunk: a
// removed line whose own content starts with dashes (e.g. content "-- x"
// appears as "--- x") must never be mistaken for a file header.
export function parseUnifiedDiff(diffText) {
  const files = new Map();
  if (typeof diffText !== 'string' || diffText.length === 0) return files;
  const lines = diffText.split('\n');

  let current = null; // { path, addedLines, added, removed }
  let oldPath = null;
  let newPath = null;
  let newLine = 0;
  let inHunk = false;

  const finishFile = () => {
    if (current) {
      files.set(current.path, {
        addedLines: current.addedLines,
        added: current.added,
        removed: current.removed,
      });
      current = null;
    }
  };

  for (const rawLine of lines) {
    if (rawLine.startsWith('diff --git ')) {
      finishFile();
      oldPath = null;
      newPath = null;
      inHunk = false;
      continue;
    }
    if (!inHunk && rawLine.startsWith('--- ')) {
      oldPath = rawLine.slice(4).trim();
      if (oldPath.startsWith('a/')) oldPath = oldPath.slice(2);
      continue;
    }
    if (!inHunk && rawLine.startsWith('+++ ')) {
      newPath = rawLine.slice(4).trim();
      if (newPath.startsWith('b/')) newPath = newPath.slice(2);
      // A deleted file has /dev/null as the new path: keep the old path.
      const path = newPath === '/dev/null' ? oldPath : newPath;
      if (!path || path === '/dev/null') {
        current = null;
        continue;
      }
      current = { path, addedLines: [], added: 0, removed: 0 };
      newLine = 0;
      continue;
    }
    const hunk = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk && current) {
      inHunk = true;
      newLine = Number(hunk[1]);
      continue;
    }
    if (!inHunk || !current) continue;
    if (rawLine.startsWith('+')) {
      current.added += 1;
      current.addedLines.push({ line: newLine, content: rawLine.slice(1) });
      newLine += 1;
    } else if (rawLine.startsWith('-')) {
      current.removed += 1;
    } else if (rawLine.startsWith(' ')) {
      newLine += 1;
    }
    // Lines starting with '\' ("\ No newline at end of file") are ignored.
  }
  finishFile();
  return files;
}

// Merge the diffstat (authoritative counts + file list) with the parsed
// diff (added-line contents). A file the parsed diff never saw (binary, or
// a truncated diff) keeps its counts and gets an empty addedLines list —
// the engine then simply has no line content to check for that file.
export function buildDiff(diffstatValues, parsedDiff) {
  const values = Array.isArray(diffstatValues) ? diffstatValues : [];
  const files = [];
  for (const entry of values) {
    const next = (entry && entry.new && typeof entry.new.path === 'string') ? entry.new.path : null;
    const prev = (entry && entry.old && typeof entry.old.path === 'string') ? entry.old.path : null;
    // Removed files have no new path; renamed files keep the new path.
    const path = next || prev;
    if (!path) continue;
    const parsed = (parsedDiff instanceof Map) ? parsedDiff.get(path) : undefined;
    files.push({
      path,
      linesAdded: (entry && entry.lines_added) || 0,
      linesRemoved: (entry && entry.lines_removed) || 0,
      addedLines: parsed ? parsed.addedLines : [],
    });
  }
  return { files };
}

// ---------------------------------------------------------------------------
// Review comment formatting (pure).
// ---------------------------------------------------------------------------

const VERDICTS = new Set(['Ready', 'Needs work', 'Blocked']);

// No fallbacks. An earlier version rendered a missing verdict as "Ready"
// and a missing risk score as 0, so a failed or empty review would have
// read as a passed one. A comment is now formatted from a real verdict and
// a real score only; anything else is a bug, throws, and the caller reports
// a failure instead of posting.
function requireVerdict(verdict) {
  if (!VERDICTS.has(verdict)) {
    throw new Error('formatReviewComment: the review has no verdict — refusing to format a comment that could read as a review.');
  }
  return verdict;
}

function requireRiskScore(riskScore) {
  if (!Number.isInteger(riskScore) || riskScore < 0 || riskScore > 100) {
    throw new Error('formatReviewComment: the review has no risk score — refusing to format a comment that could read as a review.');
  }
  return riskScore;
}

// Format a review as the markdown comment posted on the PR. The comment
// states the verdict, the risk score, the diff totals, every finding with
// its file:line evidence, and the linked Jira issues (status always
// 'unknown'). It never contains diff content or secret-like values.
//
// `review.verdict` must be a real verdict — there is deliberately no
// fallback to "Ready". `options.partialDiff` adds the note for a diff the
// fetch layer could not get in full; `options.fingerprint` (see
// reviewFingerprint) is stored in the comment for the dedupe check.
export function formatReviewComment(review, linkedIssues, options = {}) {
  const source = (review && typeof review === 'object') ? review : {};
  const verdict = requireVerdict(source.verdict);
  const riskScore = requireRiskScore(source.riskScore);
  const summary = source.summary || { filesChanged: 0, linesAdded: 0, linesRemoved: 0, largestFiles: [] };
  const findings = Array.isArray(source.findings) ? source.findings : [];
  const issues = Array.isArray(linkedIssues) ? linkedIssues : [];
  const truncatedFiles = Array.isArray(source.truncatedFiles) ? source.truncatedFiles : [];

  const out = [];
  out.push(`## 👀 SecondEyes review — ${verdict} (risk ${riskScore}/100)`);
  out.push('');
  // A partial review says so first, above the verdict: the unchecked lines
  // are unknown, and the reader must not take the findings as the whole
  // story.
  if (truncatedFiles.length > 0) {
    const cut = truncatedFiles
      .map((file) => `\`${file.path}\` (checked ${file.scannedLines} of ${file.totalLines} added lines)`)
      .join(', ');
    out.push(`> ⚠️ **Partial review:** ${truncatedFiles.length} file(s) exceeded the per-file scan limit, so the rest of their lines were NOT checked for secret-like strings — ${cut}. Review the unchecked lines by hand.`);
    out.push('');
  }
  out.push('Automated heuristic review of this pull request. Every finding cites the file and line it came from in the diff. A Jira issue status is never verified by this app — a Forge Bitbucket app cannot read Jira.');
  out.push('');
  out.push(`**Diff:** ${summary.filesChanged} file(s) changed, +${summary.linesAdded} / -${summary.linesRemoved} lines.`);
  if (Array.isArray(summary.largestFiles) && summary.largestFiles.length > 0) {
    const biggest = summary.largestFiles
      .map((file) => `\`${file.path}\` (+${file.linesAdded}/-${file.linesRemoved})`)
      .join(', ');
    out.push(`Largest files: ${biggest}.`);
  }
  out.push('');
  if (findings.length === 0) {
    out.push('No findings — nothing in the heuristics flagged this PR. A human reviewer should still give it a read before merging.');
  } else {
    out.push('### Findings');
    out.push('');
    for (const finding of findings) {
      out.push(`- **${finding.severity}** — \`${finding.file}:${finding.line}\` — ${finding.message}`);
    }
  }
  out.push('');
  out.push('### Linked Jira issues');
  out.push('');
  if (issues.length === 0) {
    out.push('None found in the branch name, PR title, or PR description.');
  } else {
    for (const issue of issues) {
      out.push(`- \`${issue.key}\` (from ${issue.source}) — status unverified; confirm it yourself before merging.`);
    }
  }
  if (options.partialDiff) {
    out.push('');
    out.push('_Note: the fetched diff did not cover every changed file, so the secret check ran only over the lines that were fetched._');
  }
  out.push('');
  out.push('---');
  out.push('_SecondEyes is a heuristic copilot, not a human reviewer. Treat findings as pointers, not verdicts._');
  out.push('');
  if (typeof options.fingerprint === 'string' && options.fingerprint.length > 0) {
    out.push(`<!-- secondeyes-review:fingerprint ${options.fingerprint} -->`);
  }
  out.push(REVIEW_MARKER);
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// Dedupe (pure). Decides whether a review is worth a new comment.
// ---------------------------------------------------------------------------
// A SecondEyes comment carries two hidden lines: the REVIEW_MARKER footer
// (unchanged, so comments posted by older versions are still recognised)
// and, right above it, the fingerprint of the review:
//   <!-- secondeyes-review:fingerprint 3f9a1c2e… -->
// The fingerprint is a SHA-256 over the identity of every finding
// (severity, rule, file, line, message) plus the partial flags. Two runs
// over the same diff give the same fingerprint; a run that found something
// else gives a different one. Only the LATEST SecondEyes comment is
// compared — it is the one that describes the current state of the PR.
const FINGERPRINT_PATTERN = /<!-- secondeyes-review:fingerprint ([0-9a-f]{32}) -->/;
const FINGERPRINT_VERSION = 1;

function findingIdentity(finding) {
  return JSON.stringify([finding.severity, finding.rule, finding.file, finding.line, finding.message]);
}

// The fingerprint of one review. `options.partialDiff` carries the
// fetch-level partial flag, which is not part of the review object itself.
// Findings are sorted into the hash, so the order they are listed in does
// not matter.
export function reviewFingerprint(review, options = {}) {
  const findings = Array.isArray(review && review.findings) ? review.findings : [];
  const partial = options.partialDiff === true || Boolean(review && review.partial);
  const identities = findings.map(findingIdentity).sort();
  return createHash('sha256')
    .update(JSON.stringify({ version: FINGERPRINT_VERSION, partial, findings: identities }))
    .digest('hex')
    .slice(0, 32);
}

// Is this comment ours? (It ends with the REVIEW_MARKER footer.)
export function isReviewComment(comment) {
  return Boolean(comment && comment.content
    && typeof comment.content.raw === 'string'
    && comment.content.raw.includes(REVIEW_MARKER));
}

// The fingerprint stored in one of our comments, or null when the comment
// predates fingerprints.
export function commentFingerprint(comment) {
  const raw = (comment && comment.content && typeof comment.content.raw === 'string')
    ? comment.content.raw
    : '';
  const match = raw.match(FINGERPRINT_PATTERN);
  return match ? match[1] : null;
}

// The most recent SecondEyes comment, or null when there is none.
export function latestReviewComment(comments) {
  let latest = null;
  for (const comment of (Array.isArray(comments) ? comments : [])) {
    if (!isReviewComment(comment)) continue;
    if (!latest || isNewerComment(comment, latest)) latest = comment;
  }
  return latest;
}

// Bitbucket lists comments oldest first, but that order is not relied on:
// the created timestamp decides, the numeric id breaks ties, and a comment
// that carries neither counts as newer than the one before it in the list.
function isNewerComment(candidate, current) {
  const candidateTime = Date.parse(candidate.created_on);
  const currentTime = Date.parse(current.created_on);
  if (!Number.isNaN(candidateTime) && !Number.isNaN(currentTime) && candidateTime !== currentTime) {
    return candidateTime > currentTime;
  }
  const candidateId = Number(candidate.id);
  const currentId = Number(current.id);
  if (Number.isFinite(candidateId) && Number.isFinite(currentId) && candidateId !== currentId) {
    return candidateId > currentId;
  }
  return true;
}

// The dedupe decision. `skip` is true only when the latest SecondEyes
// comment describes exactly this review — then a new comment would repeat
// identical findings. A latest comment WITHOUT a fingerprint was posted by
// an older version and cannot be compared: it is skipped as well (which is
// what every version so far did), rather than risk a duplicate.
export function shouldSkipReview(comments, fingerprint) {
  const latest = latestReviewComment(comments);
  if (!latest) return { skip: false, reason: 'no-previous-review' };
  const previous = commentFingerprint(latest);
  if (previous === null) return { skip: true, reason: 'previous-review-has-no-fingerprint' };
  if (previous === fingerprint) return { skip: true, reason: 'identical-review' };
  return { skip: false, reason: 'findings-changed' };
}

// ---------------------------------------------------------------------------
// Forge API helpers (thin wrappers over the injected client).
// ---------------------------------------------------------------------------

// Routes for the Forge Bitbucket API. requestBitbucket (via
// wrapRequestProduct in @forge/api) calls requireSafeUrl on every path
// and REJECTS plain strings with "You must create your route using the
// 'route' export from '@forge/api'" — so every route here is built with
// the `route` tagged template, with the variable parts (workspace,
// repository, PR id) as interpolated parameters (the tag rejects
// '/', '..', '?' and '#' in them, but does not percent-encode the rest).
// UUIDs interpolated here keep their curly braces raw in the Route value;
// the URL parser encodes the braces to %7B...%7D at request time, which
// is the form Bitbucket accepts — see normalizePrEvent. Pagination URLs come
// back as absolute strings and go through routeFromAbsolute. A plain
// string route would fail in production exactly like it fails in plain
// Node — the mock-based tests could not catch that, hence this comment.
function prRoutes(target) {
  const { workspace, repository, pullRequestId } = target;
  return {
    pr: route`/2.0/repositories/${workspace}/${repository}/pullrequests/${pullRequestId}`,
    comments: route`/2.0/repositories/${workspace}/${repository}/pullrequests/${pullRequestId}/comments?pagelen=50`,
    postComment: route`/2.0/repositories/${workspace}/${repository}/pullrequests/${pullRequestId}/comments`,
    diffstat: route`/2.0/repositories/${workspace}/${repository}/pullrequests/${pullRequestId}/diffstat?pagelen=100`,
    diff: route`/2.0/repositories/${workspace}/${repository}/pullrequests/${pullRequestId}/diff`,
  };
}

// Error for a non-2xx Bitbucket response. The message is the same string
// the trigger has always reported; `status` rides along so the action
// handlers can tell a 404 (unknown repo / PR) from other failures.
function httpError(status) {
  const error = new Error(`Bitbucket request failed with status ${status}`);
  error.status = status;
  return error;
}


async function fetchJson(client, path) {
  const response = await client.requestBitbucket(path);
  if (response && response.ok === false) {
    throw httpError(response.status);
  }
  return response.json();
}


async function fetchText(client, path) {
  const response = await client.requestBitbucket(path);
  if (response && response.ok === false) {
    throw httpError(response.status);
  }
  return response.text();
}


// Fetch every page of a paginated Bitbucket endpoint, following `next`
// (at most `maxPages`). The `next` URL is absolute; routeFromAbsolute turns
// it back into a route object that requestBitbucket accepts.
// `truncated` is true when a `next` page was announced but never fetched
// (page cap reached, or the `next` URL was rejected), so callers can say
// so instead of presenting a partial result as the whole one.
async function fetchPages(client, firstRoute, maxPages = 10) {
  const values = [];
  let path = firstRoute;
  let pages = 0;
  let pending = false;
  while (path && pages < maxPages) {
    pages += 1;
    const page = await fetchJson(client, path);
    if (Array.isArray(page.values)) values.push(...page.values);
    pending = Boolean(page && typeof page.next === 'string' && page.next.length > 0);
    path = null;
    if (pending) {
      try {
        path = routeFromAbsolute(page.next);
      } catch {
        path = null;
      }
    }
  }
  return { values, truncated: pending };
}


// The whole diffstat (at most 10 pages of 100 files).
async function fetchDiffstat(client, diffstatRoute) {
  return (await fetchPages(client, diffstatRoute, 10)).values;
}


// ---------------------------------------------------------------------------
// Panel review fetch (shared with the PR overview panel resolver).
// ---------------------------------------------------------------------------

// Extract { workspace, repository, pullRequestId } from a panel invoke.
// The frontend passes the WHOLE Forge view context: the official
// Bitbucket panel context carries only repository.uuid + pullRequest.id
// + location inside `extension` (no workspace there), while the workspace
// id sits at the top level as context.workspaceId. Slug forms
// (workspace.slug, repository.full_name "ws/repo") are accepted too, and
// as a last fallback the workspace/repo/PR id are parsed out of
// extension.location (bitbucket.org/{workspace}/{repo}/pull-requests/{id}).
// Returns null when any piece is still missing — never guess a PR.
export function extractPanelTarget(input) {
  const root = (input && typeof input === 'object') ? input : {};
  const ext = (root.extension && typeof root.extension === 'object') ? root.extension : root;
  const workspace = (ext.workspace && typeof ext.workspace === 'object') ? ext.workspace : {};
  const repository = (ext.repository && typeof ext.repository === 'object') ? ext.repository : {};
  const pullRequest = (ext.pullRequest && typeof ext.pullRequest === 'object')
    ? ext.pullRequest
    : ((ext.pullrequest && typeof ext.pullrequest === 'object') ? ext.pullrequest : {});
  let workspaceRef = workspace.uuid || workspace.slug
    || ext.workspaceId || root.workspaceId || ext.workspaceRef || '';
  let repositoryRef = repository.uuid || repository.slug || ext.repositoryRef || '';
  if (typeof repository.full_name === 'string' && repository.full_name.includes('/')) {
    [workspaceRef, repositoryRef] = repository.full_name.split('/');
  }
  if (typeof ext.repository === 'string' && ext.repository.includes('/')) {
    [workspaceRef, repositoryRef] = ext.repository.split('/');
  }
  let pullRequestId = Number(pullRequest.id ?? ext.pullRequestId);
  // Location fallback: fill only the pieces still missing, so explicit
  // UUIDs above always win over the slugs in the URL.
  const location = ext.location ?? root.location;
  const locationUrl = (typeof location === 'string')
    ? location
    : ((location && typeof location === 'object')
      ? (location.href || location.url || '')
      : '');
  const match = typeof locationUrl === 'string'
    ? locationUrl.match(/bitbucket\.org\/([^/?#]+)\/([^/?#]+)\/pull-requests\/(\d+)/)
    : null;
  if (match) {
    if (!workspaceRef) workspaceRef = decodeURIComponent(match[1]);
    if (!repositoryRef) repositoryRef = decodeURIComponent(match[2]);
    if (!Number.isInteger(pullRequestId) || pullRequestId <= 0) {
      pullRequestId = Number(match[3]);
    }
  }
  if (!workspaceRef || !repositoryRef || !Number.isInteger(pullRequestId) || pullRequestId <= 0) {
    return null;
  }
  return { workspace: workspaceRef, repository: repositoryRef, pullRequestId };
}

// Fetch PR metadata + diff and run the engine — the read-only half of
// reviewPrWithClient, without dedupe or posting. The panel resolver uses
// this so the panel shows the same verdict as the auto-review comment.
// For a PR that changes no files the engine returns verdict null with a
// note; that shape is passed on as is — no verdict is ever invented here.
export async function fetchPrReview(client, target) {
  const routes = prRoutes(target);
  const pr = await fetchJson(client, routes.pr);
  const prMeta = toPrMeta(pr);
  const diffstatValues = await fetchDiffstat(client, routes.diffstat);
  const diffText = await fetchText(client, routes.diff);
  const parsed = parseUnifiedDiff(diffText);
  const diff = buildDiff(diffstatValues, parsed);
  const partialDiff = diff.files.length > 0 && parsed.size < diff.files.length;
  const linkedIssues = extractLinkedIssues(prMeta);
  const review = runReview(diff, linkedIssues);
  return { ...review, linkedIssues, partialDiff, pullRequestId: target.pullRequestId };
}

// ---------------------------------------------------------------------------
// Rovo/MCP action support (shared with the action handlers in ./index.js).
// ---------------------------------------------------------------------------


// The manifest declares two action inputs: `repository` and `pullRequestId`.
// The workspace is NOT looked up from the installation — Forge gives an
// action no such lookup — it comes from the caller, exactly as it does for
// the trigger (event.workspace.uuid, or repository.full_name) and the
// panel (context.workspaceId, or repository.full_name): `repository` is
// "workspace/repo", the form the manifest documents, and a bare repo slug
// falls back to the workspace id of the Forge invocation context.


// The inputs object. Forge passes the manifest inputs directly; a wrapped
// { payload: {...} } is accepted too, the way normalizePrEvent accepts a
// wrapped { event: {...} }.
function actionInputs(payload) {
  let input = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload : {};
  if (input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)) {
    input = input.payload;
  }
  return input;
}


// The `route` tag rejects '/', '..', '?' and '#' inside an interpolated
// parameter. '/' cannot survive the split in parseRepositoryRef; the other
// three are refused here so the caller gets a clear message, not a throw.
function hasRouteForbiddenChars(part) {
  return part.includes('..') || part.includes('?') || part.includes('#');
}


// Parse the `repository` input ("workspace/repo") into
// { workspace, repository }. Slugs and braced UUIDs are both accepted — the
// two forms the trigger and the panel send to Bitbucket. Returns null for
// anything else (bare slug, URL, empty, wrong type).
export function parseRepositoryRef(repository) {
  if (typeof repository !== 'string') return null;
  const parts = repository.split('/').map((part) => part.trim()).filter((part) => part.length > 0);
  if (parts.length !== 2) return null;
  const [workspace, repo] = parts;
  if (hasRouteForbiddenChars(workspace) || hasRouteForbiddenChars(repo)) return null;
  return { workspace, repository: repo };
}


// Workspace id from a Forge invocation context: the same fields the panel
// resolver reads (extractPanelTarget) — context.workspaceId, or the
// workspace object inside context.extension. '' when there is none.
export function workspaceFromContext(context) {
  const root = (context && typeof context === 'object') ? context : {};
  const ext = (root.extension && typeof root.extension === 'object') ? root.extension : {};
  const workspace = (ext.workspace && typeof ext.workspace === 'object') ? ext.workspace : {};
  const ref = workspace.uuid || workspace.slug || ext.workspaceId || root.workspaceId || '';
  return typeof ref === 'string' ? ref : '';
}


// pullRequestId is declared `integer` in the manifest, but an agent may
// send "5" — a numeric string is accepted, the way the trigger and panel
// normalisers pass ids through Number(...).
function parsePullRequestId(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const id = Number(value);
  return Number.isInteger(id) && id > 0 ? id : null;
}


function invalidInput(message) {
  return { ok: false, error: { code: 'invalid-input', message } };
}


// Resolve the action inputs to { workspace, repository, pullRequestId }.
// With needPullRequestId false (list-open-pull-requests) the PR id is not
// required and left out of the target. Returns { ok: true, target }, or the
// action error shape { ok: false, error: { code: 'invalid-input', message } }
// — the message describes what is expected and never echoes the raw input.
export function resolveActionTarget(payload, context, options = {}) {
  const needPullRequestId = options.needPullRequestId !== false;
  const input = actionInputs(payload);
  const raw = typeof input.repository === 'string' ? input.repository.trim() : '';
  let workspaceRef = '';
  let repositoryRef = '';


  const parsed = parseRepositoryRef(raw);
  if (parsed) {
    workspaceRef = parsed.workspace;
    repositoryRef = parsed.repository;
  } else if (raw.length > 0 && !raw.includes('/')) {
    // A bare repo slug: the workspace comes from the Forge context.
    workspaceRef = workspaceFromContext(context);
    repositoryRef = raw;
  }


  if (raw.length === 0) {
    return invalidInput('repository is required — pass it as "workspace/repo".');
  }
  if (repositoryRef.length === 0) {
    return invalidInput('repository must be in workspace/repo format (for example "my-team/my-repo").');
  }
  if (hasRouteForbiddenChars(workspaceRef) || hasRouteForbiddenChars(repositoryRef)) {
    return invalidInput('repository must be in workspace/repo format (for example "my-team/my-repo").');
  }
  if (workspaceRef.length === 0) {
    return invalidInput('repository has no workspace and the invocation context carries none — pass repository as "workspace/repo".');
  }
  if (!needPullRequestId) {
    return { ok: true, target: { workspace: workspaceRef, repository: repositoryRef } };
  }
  const pullRequestId = parsePullRequestId(input.pullRequestId);
  if (!pullRequestId) {
    return invalidInput('pullRequestId is required and must be a positive integer (the pull request number).');
  }
  return { ok: true, target: { workspace: workspaceRef, repository: repositoryRef, pullRequestId } };
}


// The three PR fields issue keys are extracted from. (fetchPrReview and
// reviewPrWithClient use this same mapping.)
function toPrMeta(pr) {
  return {
    branch: (pr && pr.source && pr.source.branch && typeof pr.source.branch.name === 'string') ? pr.source.branch.name : '',
    title: (pr && typeof pr.title === 'string') ? pr.title : '',
    description: (pr && typeof pr.description === 'string') ? pr.description : '',
  };
}


// The compact shape returned per open PR: no description, no diff content —
// only what an agent needs to pick a pull request.
function toPullRequestSummary(pr) {
  const source = (pr.source && pr.source.branch && typeof pr.source.branch === 'object') ? pr.source.branch : {};
  const destination = (pr.destination && pr.destination.branch && typeof pr.destination.branch === 'object') ? pr.destination.branch : {};
  const author = (pr.author && typeof pr.author === 'object') ? pr.author : {};
  const html = (pr.links && pr.links.html && typeof pr.links.html === 'object') ? pr.links.html : {};
  return {
    id: Number(pr.id),
    title: typeof pr.title === 'string' ? pr.title : '',
    state: typeof pr.state === 'string' ? pr.state : '',
    author: typeof author.display_name === 'string' ? author.display_name : '',
    sourceBranch: typeof source.name === 'string' ? source.name : '',
    destinationBranch: typeof destination.name === 'string' ? destination.name : '',
    createdOn: typeof pr.created_on === 'string' ? pr.created_on : '',
    updatedOn: typeof pr.updated_on === 'string' ? pr.updated_on : '',
    url: typeof html.href === 'string' ? html.href : '',
  };
}


// Oldest first. Bitbucket timestamps are ISO 8601 in UTC; the PR id breaks
// ties (and orders entries whose timestamp does not parse) so the order is
// deterministic.
function oldestFirst(a, b) {
  const timeA = Date.parse(a.createdOn);
  const timeB = Date.parse(b.createdOn);
  if (!Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA !== timeB) return timeA - timeB;
  return a.id - b.id;
}


// List the open pull requests of one repository, oldest first. The list
// endpoint is paginated; every page is followed (at most 10 × 50 —
// pagelen=100 is rejected with 400 "Invalid pagelen" on this endpoint,
// verified live 20 Dec 2026; diffstat accepts 100) and the
// result is sorted here, so "oldest first" holds whatever order the API
// returns. When pages remained, `truncated` says so.
export async function fetchOpenPullRequests(client, target) {
  const first = route`/2.0/repositories/${target.workspace}/${target.repository}/pullrequests?state=OPEN&pagelen=50`;
  const { values, truncated } = await fetchPages(client, first, 10);
  const pullRequests = values
    .filter((pr) => pr && typeof pr === 'object')
    .map(toPullRequestSummary)
    .filter((pr) => Number.isInteger(pr.id) && pr.id > 0)
    .sort(oldestFirst);
  return { pullRequests, truncated };
}


// The diff summary of one PR (files changed, lines added/removed, largest
// files) straight from the diffstat — the diff text is not fetched, the
// counts come from the diffstat alone.
export async function fetchPrDiffSummary(client, target) {
  const { values, truncated } = await fetchPages(client, prRoutes(target).diffstat, 10);
  return {
    ...summarizeDiff(buildDiff(values, new Map())),
    pullRequestId: target.pullRequestId,
    truncated,
  };
}


// The Jira issue keys mentioned in one PR's branch, title, and
// description. Status is always 'unknown' — a Forge Bitbucket app cannot
// read Jira (ECO-223) — so nothing here ever claims one.
export async function fetchPrLinkedIssues(client, target) {
  const pr = await fetchJson(client, prRoutes(target).pr);
  return {
    pullRequestId: target.pullRequestId,
    issues: extractLinkedIssues(toPrMeta(pr)),
    note: 'Issue keys were extracted from the PR branch, title, and description. Status is always unknown — a Forge Bitbucket app cannot read Jira.',
  };
}


// ---------------------------------------------------------------------------
// Orchestrator: the whole auto-review for one trigger event.
// ---------------------------------------------------------------------------

// Runs the auto-review for one `avi:bitbucket:created:pullrequest` event
// and posts the review comment. `client` is the Forge Bitbucket client
// (`api.asApp()` in production, a mock in tests) with a
// `requestBitbucket(route, options)` method — `route` here is a Route
// object built with the `route` tag from '@forge/api', never a plain
// string (see prRoutes).
//
// Returns one of:
//   { ok: true, pullRequestId, verdict, riskScore, findings, commentId, dedupe }
//   { ok: true, skipped: 'pr-not-open' | 'empty-diff' | 'no-verdict'
//             | 'already-reviewed', ... }
//   { ok: false, reason } — the event could not be reviewed, or a fetch
//   failed. Nothing is posted in that case (a failed review must not look
//   like a passed one).
//
// Guard rails, in order:
//   - A PR that changes no files gets no comment and no verdict
//     (skipped: 'empty-diff'). A review without a verdict is never posted
//     (skipped: 'no-verdict'), and formatReviewComment refuses to format
//     one — the throw is reported as a failure.
//   - Dedupe is content-based (shouldSkipReview): when the latest
//     SecondEyes comment already carries the fingerprint of exactly this
//     review, nothing is posted (skipped: 'already-reviewed'). When the
//     findings changed, a new comment is posted. When the comments cannot
//     be read at all, the review is posted anyway — a duplicate comment is
//     less bad than no review at all.
export async function reviewPrWithClient(client, event) {
  const target = normalizePrEvent(event);
  if (!target) {
    return {
      ok: false,
      reason: 'Cannot review: the trigger event did not carry a workspace, repository, and pull request id.',
    };
  }
  const routes = prRoutes(target);

  try {
    const pr = await fetchJson(client, routes.pr);
    if (pr.state && pr.state !== 'OPEN') {
      return { ok: true, skipped: 'pr-not-open', state: pr.state, pullRequestId: target.pullRequestId };
    }
    const prMeta = toPrMeta(pr);

    // The existing comments, every page (at most 10 × 50). They are read
    // before the diff so the call order stays what it always was; the
    // dedupe decision is taken further down, once the review — and with it
    // the fingerprint — exists.
    let comments = null;
    try {
      comments = (await fetchPages(client, routes.comments, 10)).values;
    } catch {
      // Fail open: a failed dedupe check must not block the review itself.
      comments = null;
    }

    const diffstatValues = await fetchDiffstat(client, routes.diffstat);
    const diffText = await fetchText(client, routes.diff);
    const parsed = parseUnifiedDiff(diffText);
    const diff = buildDiff(diffstatValues, parsed);

    // Guard rail: no changed files → no review, no comment, no verdict.
    if (diff.files.length === 0) {
      return { ok: true, skipped: 'empty-diff', pullRequestId: target.pullRequestId };
    }
    // The parsed diff should cover every file in the diffstat. If it does
    // not, the diff was truncated (or a file is binary) and the secret
    // check only saw part of the PR — the comment must say so.
    const partialDiff = diff.files.length > 0 && parsed.size < diff.files.length;

    const linkedIssues = extractLinkedIssues(prMeta);
    const review = runReview(diff, linkedIssues);
    // Guard rail: a review without a verdict is never posted.
    if (!review.verdict) {
      return {
        ok: true,
        skipped: 'no-verdict',
        note: review.note,
        pullRequestId: target.pullRequestId,
      };
    }

    // Dedupe: skip only when the latest SecondEyes comment already says
    // exactly this (see shouldSkipReview).
    const fingerprint = reviewFingerprint(review, { partialDiff });
    let dedupe = 'dedupe-check-failed';
    if (comments) {
      const decision = shouldSkipReview(comments, fingerprint);
      if (decision.skip) {
        return {
          ok: true,
          skipped: 'already-reviewed',
          dedupe: decision.reason,
          pullRequestId: target.pullRequestId,
        };
      }
      dedupe = decision.reason;
    }

    const comment = formatReviewComment(review, linkedIssues, { partialDiff, fingerprint });

    const response = await client.requestBitbucket(routes.postComment, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: { raw: comment } }),
    });
    if (response && response.ok === false) {
      throw new Error(`Posting the review comment failed with status ${response.status}`);
    }
    let posted = {};
    try {
      posted = await response.json();
    } catch {
      posted = {};
    }
    return {
      ok: true,
      pullRequestId: target.pullRequestId,
      verdict: review.verdict,
      riskScore: review.riskScore,
      findings: review.findings.length,
      commentId: (posted && posted.id) || null,
      dedupe,
    };
  } catch (error) {
    return {
      ok: false,
      pullRequestId: target.pullRequestId,
      reason: `SecondEyes auto-review failed for PR #${target.pullRequestId}: ${error && error.message ? error.message : String(error)}`,
    };
  }
}

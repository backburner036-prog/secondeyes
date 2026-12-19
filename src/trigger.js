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
//      metadata. Issue status is always 'unknown' (ECO-223).
//   5. If a SecondEyes review comment already exists on the PR (matched
//      by the REVIEW_MARKER footer), nothing is posted again — Forge can
//      deliver the same event more than once, and a second comment would
//      be noise. If that dedupe check itself fails, the handler posts
//      anyway: a duplicate comment is less bad than no review at all.
//   6. The review comment is posted (verdict + risk score + findings with
//      file:line + linked issues). Finding messages never contain a
//      secret-like value — the engine guarantees that, and this module
//      never adds diff content to the comment.
//
// The Forge-dependent parts are exactly two: the `client` passed to
// reviewPrWithClient (in production `api.asApp()`; in tests a mock with
// the same `requestBitbucket(route, options)` shape), and the route
// objects built with the `route` / `routeFromAbsolute` helpers from
// '@forge/api' (requestBitbucket rejects plain strings — see prRoutes).
// Both helpers are pure, so everything here stays unit-testable in plain
// Node without the Forge runtime.
import { runReview, extractLinkedIssues } from './heuristic.js';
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

// Format a review as the markdown comment posted on the PR. The comment
// states the verdict, the risk score, the diff totals, every finding with
// its file:line evidence, and the linked Jira issues (status always
// 'unknown'). It never contains diff content or secret-like values.
export function formatReviewComment(review, linkedIssues, options = {}) {
  const verdict = review.verdict || 'Ready';
  const riskScore = typeof review.riskScore === 'number' ? review.riskScore : 0;
  const summary = review.summary || { filesChanged: 0, linesAdded: 0, linesRemoved: 0, largestFiles: [] };
  const findings = Array.isArray(review.findings) ? review.findings : [];
  const issues = Array.isArray(linkedIssues) ? linkedIssues : [];

  const out = [];
  out.push(`## 👀 SecondEyes review — ${verdict} (risk ${riskScore}/100)`);
  out.push('');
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
  out.push(REVIEW_MARKER);
  return out.join('\n');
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

async function fetchJson(client, path) {
  const response = await client.requestBitbucket(path);
  if (response && response.ok === false) {
    throw new Error(`Bitbucket request failed with status ${response.status}`);
  }
  return response.json();
}

async function fetchText(client, path) {
  const response = await client.requestBitbucket(path);
  if (response && response.ok === false) {
    throw new Error(`Bitbucket request failed with status ${response.status}`);
  }
  return response.text();
}

// Fetch the whole diffstat, following `next` pages (at most 10). The
// `next` URL is absolute; routeFromAbsolute turns it back into a route
// object that requestBitbucket accepts.
async function fetchDiffstat(client, diffstatRoute) {
  const values = [];
  let path = diffstatRoute;
  let pages = 0;
  while (path && pages < 10) {
    pages += 1;
    const page = await fetchJson(client, path);
    if (Array.isArray(page.values)) values.push(...page.values);
    path = null;
    if (typeof page.next === 'string' && page.next.length > 0) {
      try {
        path = routeFromAbsolute(page.next);
      } catch {
        path = null;
      }
    }
  }
  return values;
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
export async function fetchPrReview(client, target) {
  const routes = prRoutes(target);
  const pr = await fetchJson(client, routes.pr);
  const prMeta = {
    branch: (pr.source && pr.source.branch && typeof pr.source.branch.name === 'string') ? pr.source.branch.name : '',
    title: typeof pr.title === 'string' ? pr.title : '',
    description: typeof pr.description === 'string' ? pr.description : '',
  };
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
//   { ok: true, pullRequestId, verdict, riskScore, findings, commentId }
//   { ok: true, skipped: 'pr-not-open' | 'already-reviewed', ... }
//   { ok: false, reason } — the event could not be reviewed, or a fetch
//   failed. Nothing is posted in that case (a failed review must not look
//   like a passed one).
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
    const prMeta = {
      branch: (pr.source && pr.source.branch && typeof pr.source.branch.name === 'string') ? pr.source.branch.name : '',
      title: typeof pr.title === 'string' ? pr.title : '',
      description: typeof pr.description === 'string' ? pr.description : '',
    };

    // Dedupe first: if a SecondEyes review comment is already on this PR,
    // the event was delivered twice and there is nothing new to post.
    let alreadyReviewed = false;
    try {
      const comments = await fetchJson(client, routes.comments);
      const values = Array.isArray(comments.values) ? comments.values : [];
      alreadyReviewed = values.some((comment) => (
        comment && comment.content
        && typeof comment.content.raw === 'string'
        && comment.content.raw.includes(REVIEW_MARKER)
      ));
    } catch {
      // Fail open: a failed dedupe check must not block the review itself.
      alreadyReviewed = false;
    }
    if (alreadyReviewed) {
      return { ok: true, skipped: 'already-reviewed', pullRequestId: target.pullRequestId };
    }

    const diffstatValues = await fetchDiffstat(client, routes.diffstat);
    const diffText = await fetchText(client, routes.diff);
    const parsed = parseUnifiedDiff(diffText);
    const diff = buildDiff(diffstatValues, parsed);
    // The parsed diff should cover every file in the diffstat. If it does
    // not, the diff was truncated (or a file is binary) and the secret
    // check only saw part of the PR — the comment must say so.
    const partialDiff = diff.files.length > 0 && parsed.size < diff.files.length;

    const linkedIssues = extractLinkedIssues(prMeta);
    const review = runReview(diff, linkedIssues);
    const comment = formatReviewComment(review, linkedIssues, { partialDiff });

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
    };
  } catch (error) {
    return {
      ok: false,
      pullRequestId: target.pullRequestId,
      reason: `SecondEyes auto-review failed for PR #${target.pullRequestId}: ${error && error.message ? error.message : String(error)}`,
    };
  }
}

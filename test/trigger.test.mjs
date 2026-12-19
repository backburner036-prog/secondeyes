// SecondEyes — unit tests for the PR-opened trigger (src/trigger.js +
// the onPrOpened wiring in src/index.js).
//
// The Forge API is never touched for real here: reviewPrWithClient takes
// an injected client with the same `requestBitbucket(route, options)` shape
// as `api.asApp()`, so a mock stands in for Bitbucket. The one exception
// is the onPrOpened wiring test, which swaps `api.asApp` itself for the
// mock (and restores it afterwards) — that is exactly what proves the
// handler uses api.asApp() and never the Forge context argument.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import {
  normalizePrEvent,
  parseUnifiedDiff,
  buildDiff,
  formatReviewComment,
  reviewPrWithClient,
  fetchPrReview,
  extractPanelTarget,
  REVIEW_MARKER,
} from '../src/trigger.js';
import { onPrOpened } from '../src/index.js';

// --- Mock Forge Bitbucket client -------------------------------------------

function mockResponse(status, payload, isText = false) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      if (isText) throw new Error('not JSON');
      return payload;
    },
    async text() {
      return isText ? payload : JSON.stringify(payload);
    },
  };
}

// `spec` describes what the fake Bitbucket returns:
//   pr: PR metadata JSON (default: open, no issue key)
//   diffstat: diffstat `values` array
//   diff: raw unified diff text
//   comments: existing comments `values` array (for the dedupe check)
//   failOn: substring of a route that must throw (to simulate an API error)
// Returns { client, calls, posted, rawRoutes } — `posted` collects every
// POST body, `rawRoutes` keeps the route arguments exactly as passed (the
// handler must pass Route objects from the `route` tag, not strings).
function mockClient(spec = {}) {
  const calls = [];
  const posted = [];
  const rawRoutes = [];
  const pr = spec.pr || {
    state: 'OPEN',
    title: 'Add CSV bulk import',
    description: '',
    source: { branch: { name: 'feature/bulk-import' } },
  };
  const diffstat = spec.diffstat || [
    { status: 'added', old: null, new: { path: 'src/bulk-import.js' }, lines_added: 467, lines_removed: 0 },
  ];
  const diff = spec.diff || [
    'diff --git a/src/bulk-import.js b/src/bulk-import.js',
    'new file mode 100644',
    'index 0000000..1111111',
    '--- /dev/null',
    '+++ b/src/bulk-import.js',
    '@@ -0,0 +1,5 @@',
    "+const fs = require('fs');",
    '+function parseRow(line) {',
    '+  return line.split(",");',
    '+}',
    '+module.exports = { parseRow };',
    '',
  ].join('\n');
  const comments = spec.comments || [];

  const client = {
    calls,
    posted,
    rawRoutes,
    async requestBitbucket(routeArg, options = {}) {
      // The handler passes Route objects (built with the `route` tag from
      // '@forge/api'); unwrap them to plain strings for matching, but
      // keep the raw values so tests can assert real Route objects
      // arrived — requestBitbucket rejects plain strings in production.
      const route = (routeArg && typeof routeArg === 'object' && typeof routeArg.value === 'string')
        ? routeArg.value
        : routeArg;
      rawRoutes.push(routeArg);
      const method = options.method || 'GET';
      calls.push({ route, method });
      if (spec.failOn && route.endsWith(spec.failOn)) {
        throw new Error(`mock API failure on ${route}`);
      }
      if (route.endsWith('/diff')) return mockResponse(200, diff, true);
      if (route.includes('/diffstat')) {
        return mockResponse(200, { values: diffstat, pagelen: 100, size: diffstat.length, page: 1 });
      }
      if (route.includes('/comments') && method === 'GET') {
        return mockResponse(200, { values: comments });
      }
      if (route.includes('/comments') && method === 'POST') {
        const body = JSON.parse(options.body);
        posted.push(body);
        return mockResponse(201, { id: 987, content: body.content });
      }
      return mockResponse(200, pr);
    },
  };
  return client;
}

const WS_UUID = '{11111111-2222-3333-4444-555555555555}';
const REPO_UUID = '{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}';

function prEvent(overrides = {}) {
  return {
    workspace: { uuid: WS_UUID },
    repository: { uuid: REPO_UUID },
    pullrequest: { id: 1 },
    ...overrides,
  };
}

// NOTE: there used to be a stripBraces helper that removed the curly
// braces from UUIDs. It was deleted 2026-11-18: Bitbucket 404s on bare
// UUIDs — the braces must stay (see trigger-diagnosis.md §7).

// --- normalizePrEvent -------------------------------------------------------

describe('normalizePrEvent', () => {
  it('keeps the braces on the UUIDs and takes the PR id', () => {
    assert.deepEqual(normalizePrEvent(prEvent()), {
      workspace: '{11111111-2222-3333-4444-555555555555}',
      repository: '{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}',
      pullRequestId: 1,
    });
  });

  it('accepts the wrapped { event: {...} } shape', () => {
    assert.deepEqual(normalizePrEvent({ event: prEvent() }), {
      workspace: '{11111111-2222-3333-4444-555555555555}',
      repository: '{aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee}',
      pullRequestId: 1,
    });
  });

  it('keeps the braces on the real Forge event shape (UUIDs, no full_name, PR #6)', () => {
    // The live Forge event for PR #6 carried braced UUIDs and NO
    // repository.full_name (the log said "unknown repo"). The braces
    // must survive normalisation — Bitbucket 404s without them
    // (verified live 2026-11-18: bare UUID 404 in every position,
    // braced UUID 200).
    const event = {
      workspace: { uuid: '{7e63f475-1111-2222-3333-444444444444}' },
      repository: { uuid: '{03ab2597-1111-2222-3333-444444444444}' },
      pullrequest: { id: 6 },
    };
    assert.deepEqual(normalizePrEvent(event), {
      workspace: '{7e63f475-1111-2222-3333-444444444444}',
      repository: '{03ab2597-1111-2222-3333-444444444444}',
      pullRequestId: 6,
    });
  });

  it('prefers the repository full_name slug form when present', () => {
    const event = prEvent({ repository: { uuid: REPO_UUID, full_name: 'one-atlas-kfzx/secondeyes-demo' } });
    assert.deepEqual(normalizePrEvent(event), {
      workspace: 'one-atlas-kfzx',
      repository: 'secondeyes-demo',
      pullRequestId: 1,
    });
  });

  it('returns null when the PR id, workspace, or repository is missing', () => {
    assert.equal(normalizePrEvent(prEvent({ pullrequest: {} })), null);
    assert.equal(normalizePrEvent(prEvent({ workspace: {} })), null);
    assert.equal(normalizePrEvent(prEvent({ repository: {} })), null);
    assert.equal(normalizePrEvent({}), null);
    assert.equal(normalizePrEvent(null), null);
    assert.equal(normalizePrEvent('nope'), null);
  });
});

// --- parseUnifiedDiff -------------------------------------------------------

const SAMPLE_DIFF = [
  'diff --git a/src/app.js b/src/app.js',
  'index 1234567..89abcde 100644',
  '--- a/src/app.js',
  '+++ b/src/app.js',
  '@@ -10,6 +10,7 @@ function greet() {',
  ' const a = 1;',
  '-const old = true;',
  '+const fresh = true;',
  '+const token = "hunter2-hunter2";',
  ' const b = 2;',
  ' const c = 3;',
  ' const d = 4;',
  'diff --git a/src/deleted.js b/src/deleted.js',
  'deleted file mode 100644',
  'index 1111111..0000000',
  '--- a/src/deleted.js',
  '+++ /dev/null',
  '@@ -1,2 +0,0 @@',
  '-const gone = 1;',
  '-const gone2 = 2;',
  'diff --git a/logo.png b/logo.png',
  'index 2222222..3333333 100644',
  'Binary files a/logo.png and b/logo.png differ',
  '',
].join('\n');

describe('parseUnifiedDiff', () => {
  it('parses added lines with correct new-file line numbers', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    const app = parsed.get('src/app.js');
    assert.ok(app, 'src/app.js must be parsed');
    // Hunk starts at new line 10: context a=10, removed old=11, added fresh=11, added token=12.
    assert.deepEqual(app.addedLines, [
      { line: 11, content: 'const fresh = true;' },
      { line: 12, content: 'const token = "hunter2-hunter2";' },
    ]);
    assert.equal(app.added, 2);
    assert.equal(app.removed, 1);
  });

  it('keeps deleted files under their old path with no added lines', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    const gone = parsed.get('src/deleted.js');
    assert.ok(gone, 'deleted file must be parsed under its old path');
    assert.deepEqual(gone.addedLines, []);
    assert.equal(gone.removed, 2);
  });

  it('skips binary files (no hunks to parse)', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    assert.equal(parsed.has('logo.png'), false);
  });

  it('does not mistake a removed line starting with dashes for a header', () => {
    const tricky = [
      'diff --git a/src/x.js b/src/x.js',
      '--- a/src/x.js',
      '+++ b/src/x.js',
      '@@ -1,3 +1,2 @@',
      ' const keep = 1;',
      '--- foo',
      '+const added = 2;',
      ' const end = 3;',
      '',
    ].join('\n');
    const parsed = parseUnifiedDiff(tricky);
    const file = parsed.get('src/x.js');
    assert.ok(file);
    // The "--- foo" line is a removal (content "-- foo"), not a header.
    assert.equal(file.removed, 1);
    assert.deepEqual(file.addedLines, [{ line: 2, content: 'const added = 2;' }]);
  });

  it('parses a brand-new file starting at line 1', () => {
    const parsed = parseUnifiedDiff([
      'diff --git a/src/new.js b/src/new.js',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/src/new.js',
      '@@ -0,0 +1,2 @@',
      "+const a = 1;",
      "+const b = 2;",
      '',
    ].join('\n'));
    assert.deepEqual(parsed.get('src/new.js').addedLines, [
      { line: 1, content: 'const a = 1;' },
      { line: 2, content: 'const b = 2;' },
    ]);
  });

  it('returns an empty map for empty or non-string input', () => {
    assert.equal(parseUnifiedDiff('').size, 0);
    assert.equal(parseUnifiedDiff(null).size, 0);
  });
});

// --- buildDiff --------------------------------------------------------------

describe('buildDiff', () => {
  it('merges diffstat counts with parsed added lines', () => {
    const parsed = parseUnifiedDiff(SAMPLE_DIFF);
    const diff = buildDiff([
      { status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' }, lines_added: 2, lines_removed: 1 },
      { status: 'removed', old: { path: 'src/deleted.js' }, new: null, lines_added: 0, lines_removed: 2 },
      { status: 'added', old: null, new: { path: 'logo.png' }, lines_added: 0, lines_removed: 0 },
    ], parsed);
    assert.equal(diff.files.length, 3);
    assert.equal(diff.files[0].path, 'src/app.js');
    assert.equal(diff.files[0].linesAdded, 2);
    assert.equal(diff.files[0].addedLines.length, 2);
    assert.equal(diff.files[1].path, 'src/deleted.js');
    assert.equal(diff.files[1].linesRemoved, 2);
    // Binary file: counts kept, no added lines to check.
    assert.equal(diff.files[2].path, 'logo.png');
    assert.deepEqual(diff.files[2].addedLines, []);
  });
});

// --- formatReviewComment ----------------------------------------------------

describe('formatReviewComment', () => {
  const review = {
    verdict: 'Needs work',
    riskScore: 48,
    findings: [
      { severity: 'high', rule: 'missing-tests', file: 'src/bulk-import.js', line: 1, message: '1 source file(s) changed but no test file changed in this PR — add tests, or explain why none are needed.' },
      { severity: 'medium', rule: 'large-diff', file: 'src/bulk-import.js', line: 1, message: 'Large diff: 467 lines changed across 1 files — consider splitting it.' },
    ],
    summary: {
      filesChanged: 1,
      linesAdded: 467,
      linesRemoved: 0,
      largestFiles: [{ path: 'src/bulk-import.js', linesAdded: 467, linesRemoved: 0, linesChanged: 467 }],
    },
  };

  it('states verdict, score, diff totals, and every finding with file:line', () => {
    const comment = formatReviewComment(review, []);
    assert.ok(comment.includes('Needs work'));
    assert.ok(comment.includes('risk 48/100'));
    assert.ok(comment.includes('+467 / -0'));
    assert.ok(comment.includes('`src/bulk-import.js:1`'));
    assert.ok(comment.includes('missing-tests') || comment.includes('no test file changed'));
    assert.ok(comment.includes('None found in the branch name'));
    assert.ok(comment.includes(REVIEW_MARKER));
  });

  it('lists linked issues with status unverified, never a verified status', () => {
    const comment = formatReviewComment(review, [{ key: 'PROJ-123', status: 'unknown', source: 'branch' }]);
    assert.ok(comment.includes('PROJ-123'));
    assert.ok(comment.includes('unverified'));
    assert.ok(!comment.includes('status: Done'));
  });

  it('says "No findings" for a clean review', () => {
    const clean = {
      verdict: 'Ready',
      riskScore: 0,
      findings: [],
      summary: { filesChanged: 1, linesAdded: 1, linesRemoved: 1, largestFiles: [] },
    };
    const comment = formatReviewComment(clean, []);
    assert.ok(comment.includes('Ready (risk 0/100)'));
    assert.ok(comment.includes('No findings'));
  });

  it('warns when the fetched diff did not cover every file', () => {
    const comment = formatReviewComment(review, [], { partialDiff: true });
    assert.ok(comment.includes('did not cover every changed file'));
  });
});

// --- reviewPrWithClient end to end ------------------------------------------

describe('reviewPrWithClient', () => {
  it('reviews PR #1 (bulk import, no tests, no issue) and posts a Needs work comment', async () => {
    const client = mockClient();
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    assert.equal(result.pullRequestId, 1);
    assert.equal(result.verdict, 'Needs work');
    // missing-tests (high, 20) + large-diff (medium, 8) + no-linked-issue (high, 20) = 48.
    assert.equal(result.riskScore, 48);
    assert.equal(result.findings, 3);
    assert.equal(result.commentId, 987);
    assert.equal(client.posted.length, 1);
    const body = client.posted[0].content.raw;
    assert.ok(body.includes('Needs work (risk 48/100)'));
    assert.ok(body.includes('`src/bulk-import.js:1`'));
    assert.ok(body.includes('no test file changed'));
    assert.ok(body.includes('No Jira issue key'));
    assert.ok(body.includes(REVIEW_MARKER));
    // The comment must never contain diff content or secret-like values.
    assert.ok(!body.includes('parseRow'));
    // The routes carry the UUIDs WITH their curly braces (the URL parser
    // encodes them to %7B...%7D on the wire — the form Bitbucket accepts).
    assert.ok(client.calls.some((call) => call.route.includes('{11111111-2222-3333-4444-555555555555}')));
    assert.ok(client.calls.some((call) => call.route.includes('/pullrequests/1/diff')));
  });

  it('reviews a tiny README-only PR and still flags the missing issue link', async () => {
    const client = mockClient({
      pr: {
        state: 'OPEN',
        title: 'Fix README typo',
        description: '',
        source: { branch: { name: 'fix/readme-typo' } },
      },
      diffstat: [
        { status: 'modified', old: { path: 'README.md' }, new: { path: 'README.md' }, lines_added: 1, lines_removed: 1 },
      ],
      diff: [
        'diff --git a/README.md b/README.md',
        '--- a/README.md',
        '+++ b/README.md',
        '@@ -1,3 +1,3 @@',
        ' # SecondEyes demo',
        '-This is a demo repositry.',
        '+This is a demo repository.',
        ' ',
        '',
      ].join('\n'),
    });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    // Docs-only, so no missing-tests — but the linked-issue guard still
    // fires: no key in branch, title, or description (high, 20).
    assert.equal(result.verdict, 'Needs work');
    assert.equal(result.riskScore, 20);
    assert.equal(result.findings, 1);
    assert.equal(client.posted.length, 1);
    assert.ok(client.posted[0].content.raw.includes('Needs work (risk 20/100)'));
    assert.ok(client.posted[0].content.raw.includes('No Jira issue key'));
  });

  it('reviews an empty PR and posts a Ready comment with no findings', async () => {
    const client = mockClient({ diffstat: [], diff: '' });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    assert.equal(result.verdict, 'Ready');
    assert.equal(result.riskScore, 0);
    assert.equal(result.findings, 0);
    assert.equal(client.posted.length, 1);
    assert.ok(client.posted[0].content.raw.includes('Ready (risk 0/100)'));
    assert.ok(client.posted[0].content.raw.includes('No findings'));
  });

  it('flags a secret-like added line (high) and never copies the value into the comment', async () => {
    const client = mockClient({
      diffstat: [
        { status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' }, lines_added: 2, lines_removed: 1 },
      ],
      diff: SAMPLE_DIFF,
    });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    // Quoted secret assignment is high (not critical), so the verdict is
    // Needs work: missing-tests (high) + secret assignment (high) +
    // no-linked-issue (high).
    assert.equal(result.verdict, 'Needs work');
    const body = client.posted[0].content.raw;
    assert.ok(body.includes('Needs work'));
    // The secret-like value must never appear in the comment.
    assert.ok(!body.includes('hunter2-hunter2'));
    assert.ok(body.includes('secret-like value is assigned'));
    assert.ok(body.includes('`src/app.js:12`'));
  });

  it('reports the linked issue key when the branch carries one', async () => {
    const client = mockClient({
      pr: {
        state: 'OPEN',
        title: 'Add login',
        description: '',
        source: { branch: { name: 'feature/PROJ-123-add-login' } },
      },
      diffstat: [
        { status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' }, lines_added: 1, lines_removed: 0 },
      ],
      diff: [
        'diff --git a/src/app.js b/src/app.js',
        '--- a/src/app.js',
        '+++ b/src/app.js',
        '@@ -1,1 +1,2 @@',
        ' const a = 1;',
        '+const b = 2;',
        '',
      ].join('\n'),
    });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    const body = client.posted[0].content.raw;
    assert.ok(body.includes('PROJ-123'));
    assert.ok(body.includes('status unverified'));
    assert.ok(!body.includes('No Jira issue key'));
  });

  it('skips posting when a SecondEyes review comment already exists (dedupe)', async () => {
    const client = mockClient({
      comments: [{ content: { raw: `## 👀 SecondEyes review — Needs work\n\n...${REVIEW_MARKER}` } }],
    });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'already-reviewed');
    assert.equal(client.posted.length, 0);
    // The diff was never fetched: the dedupe check happens first.
    assert.ok(!client.calls.some((call) => call.route.endsWith('/diff')));
  });

  it('skips posting when the PR is no longer open', async () => {
    const client = mockClient({ pr: { state: 'MERGED', title: 'x', description: '', source: { branch: { name: 'b' } } } });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, true);
    assert.equal(result.skipped, 'pr-not-open');
    assert.equal(result.state, 'MERGED');
    assert.equal(client.posted.length, 0);
  });

  it('posts the review for a real Forge-shaped event and sends braced UUIDs (PR #6)', async () => {
    // The live v2.2.0 trigger fired for PR #6 but every Bitbucket fetch
    // 404d: normalizePrEvent had stripped the braces off the UUIDs.
    // With the braces kept, the review must run end to end and the
    // routes must carry the braced UUIDs — the URL parser encodes them
    // to %7B...%7D at request time, the form Bitbucket accepts
    // (verified live 2026-11-18: bare UUID 404, braced UUID 200).
    const client = mockClient();
    const event = {
      workspace: { uuid: WS_UUID },
      repository: { uuid: REPO_UUID },
      pullrequest: { id: 6 },
    };
    const result = await reviewPrWithClient(client, event);
    assert.equal(result.ok, true);
    assert.equal(result.pullRequestId, 6);
    assert.equal(result.verdict, 'Needs work');
    assert.equal(client.posted.length, 1);
    // The routes carry the UUIDs WITH braces (raw in the Route value).
    assert.ok(client.calls.some((call) => call.route.includes(WS_UUID)));
    assert.ok(client.calls.some((call) => call.route.includes(REPO_UUID)));
    // ...and that is exactly what becomes %7B...%7D on the wire.
    const prRoute = client.calls.find((call) => call.route.includes('/pullrequests/6')).route;
    const wirePath = new URL(`https://api.bitbucket.org${prRoute}`).pathname;
    assert.ok(wirePath.includes('%7B11111111-2222-3333-4444-555555555555%7D'));
    assert.ok(wirePath.includes('%7Baaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee%7D'));
    // ...while the same UUIDs WITHOUT braces are never what is sent.
    assert.ok(!client.calls.some((call) => call.route.includes('/11111111-2222-3333-4444-555555555555/')));
    assert.ok(!client.calls.some((call) => call.route.includes('/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/')));
  });

  it('fails honestly (no comment) when the event carries no PR identity', async () => {
    const client = mockClient();
    const result = await reviewPrWithClient(client, {});
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('did not carry'));
    assert.equal(client.calls.length, 0);
    assert.equal(client.posted.length, 0);
  });

  it('fails honestly (no comment) when the diff fetch fails', async () => {
    const client = mockClient({ failOn: '/diff' });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, false);
    assert.ok(result.reason.includes('failed'));
    assert.equal(client.posted.length, 0);
  });

  it('fails honestly (no comment) when the PR metadata fetch fails', async () => {
    const client = mockClient({ failOn: '/pullrequests/1' });
    const result = await reviewPrWithClient(client, prEvent());
    assert.equal(result.ok, false);
    assert.equal(client.posted.length, 0);
  });
});

// --- onPrOpened wrapper (src/index.js) --------------------------------------

describe('onPrOpened trigger (index.js wiring)', () => {
  it('ignores the Forge context argument and reviews via api.asApp()', async () => {
    // This is how Forge really calls the handler: (event, context), where
    // context is a plain object WITHOUT requestBitbucket. The handler must
    // never use that second argument as the Bitbucket client — the bug
    // that made every live trigger fail with
    // "client.requestBitbucket is not a function"
    // (see ~/workspace/codegeist/trigger-diagnosis.md §4.3).
    // The context below carries a requestBitbucket that explodes if ever
    // called: if the handler used it, this test fails loudly.
    const client = mockClient();
    const forgeContext = {
      installContext: 'ari:cloud:ecosystem::app/faef5d5c-890c-4191-9ac7-52ee2ff0c249',
      accountId: '712020:7345fc75-f6ed-4306-85c9-141912523652',
      requestBitbucket() {
        throw new Error('Forge context must never be used as the Bitbucket client');
      },
    };
    const originalAsApp = api.asApp;
    try {
      api.asApp = () => client;
      const result = await onPrOpened(prEvent(), forgeContext);
      assert.equal(result.ok, true);
      assert.equal(result.verdict, 'Needs work');
      assert.equal(result.pullRequestId, 1);
      assert.equal(client.posted.length, 1);
      assert.ok(client.calls.length > 0, 'the review must have gone through the api.asApp() client');
      // The handler must pass real Route objects (from the `route` tag),
      // never plain strings — requestBitbucket rejects plain strings.
      assert.ok(client.rawRoutes.length > 0);
      assert.ok(client.rawRoutes.every((r) => r && typeof r.value === 'string'),
        'every request must carry a Route object with a .value string');
    } finally {
      api.asApp = originalAsApp;
    }
  });

  it('works with the wrapped { event } payload shape through the same Forge call', async () => {
    const client = mockClient();
    const originalAsApp = api.asApp;
    try {
      api.asApp = () => client;
      const result = await onPrOpened({ event: prEvent() }, { installContext: 'ari:cloud:ecosystem::app/x' });
      assert.equal(result.ok, true);
      assert.equal(result.verdict, 'Needs work');
      assert.equal(client.posted.length, 1);
    } finally {
      api.asApp = originalAsApp;
    }
  });

  it('works when the Forge context has no requestBitbucket at all', async () => {
    // The plain production shape: a context object with no client methods
    // whatsoever. The handler must still reach api.asApp().
    const client = mockClient();
    const originalAsApp = api.asApp;
    try {
      api.asApp = () => client;
      const result = await onPrOpened(prEvent(), {});
      assert.equal(result.ok, true);
      assert.equal(result.verdict, 'Needs work');
      assert.equal(client.posted.length, 1);
    } finally {
      api.asApp = originalAsApp;
    }
  });

  it('fails honestly when called without an event (no Forge client in tests)', async () => {
    // Outside the Forge runtime api.asApp() cannot run; the wrapper must
    // still answer with { ok: false, reason } instead of throwing.
    const result = await onPrOpened();
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  });
});


describe('panel review fetch (blank-panel fix)', () => {
  it('extractPanelTarget reads Forge extension context with braced UUIDs', () => {
    const target = extractPanelTarget({
      extension: {
        workspace: { uuid: '{ws-uuid}' },
        repository: { uuid: '{repo-uuid}' },
        pullRequest: { id: 2 },
      },
    });
    assert.deepEqual(target, { workspace: '{ws-uuid}', repository: '{repo-uuid}', pullRequestId: 2 });
  });

  it('extractPanelTarget reads slug payload and rejects incomplete input', () => {
    assert.deepEqual(
      extractPanelTarget({ repository: 'secondeyes-demo-akas/secondeyes-demo', pullRequestId: 2 }),
      { workspace: 'secondeyes-demo-akas', repository: 'secondeyes-demo', pullRequestId: 2 },
    );
    assert.equal(extractPanelTarget({}), null);
    assert.equal(extractPanelTarget(null), null);
  });

  it('extractPanelTarget reads the official panel context (no workspace in extension)', () => {
    // Official Bitbucket PR panel context: extension carries only
    // repository.uuid + pullRequest.id + location; the workspace id is
    // top-level context.workspaceId (the frontend forwards it whole).
    const target = extractPanelTarget({
      workspaceId: '{ws-uuid}',
      extension: {
        repository: { uuid: '{repo-uuid}' },
        pullRequest: { id: 2 },
        location: 'https://bitbucket.org/secondeyes-demo-akas/secondeyes-demo/pull-requests/2',
      },
    });
    assert.deepEqual(target, { workspace: '{ws-uuid}', repository: '{repo-uuid}', pullRequestId: 2 });
  });

  it('extractPanelTarget falls back to extension.location without any workspace id', () => {
    const target = extractPanelTarget({
      extension: {
        repository: { uuid: '{repo-uuid}' },
        pullRequest: { id: 2 },
        location: 'https://bitbucket.org/secondeyes-demo-akas/secondeyes-demo/pull-requests/2/overview',
      },
    });
    assert.deepEqual(target, {
      workspace: 'secondeyes-demo-akas', repository: '{repo-uuid}', pullRequestId: 2,
    });
    // Location alone is enough; a non-PR location is not.
    assert.deepEqual(
      extractPanelTarget({
        extension: {
          location: 'https://bitbucket.org/secondeyes-demo-akas/secondeyes-demo/pull-requests/7',
        },
      }),
      { workspace: 'secondeyes-demo-akas', repository: 'secondeyes-demo', pullRequestId: 7 },
    );
    assert.equal(
      extractPanelTarget({
        extension: {
          repository: { uuid: '{repo-uuid}' },
          pullRequest: { id: 2 },
          location: 'https://bitbucket.org/secondeyes-demo-akas/secondeyes-demo/src/main/',
        },
      }),
      null,
    );
  });

  it('fetchPrReview returns the same verdict shape as the comment review', async () => {
    const client = mockClient();
    const review = await fetchPrReview(client, {
      workspace: 'secondeyes-demo-akas', repository: 'secondeyes-demo', pullRequestId: 2,
    });
    assert.equal(review.verdict, 'Needs work');
    assert.equal(typeof review.riskScore, 'number');
    assert.ok(review.findings.length > 0);
    assert.equal(client.posted.length, 0, 'panel fetch must not post a comment');
  });
});

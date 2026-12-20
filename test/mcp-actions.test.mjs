// SecondEyes — unit tests for the four Rovo/MCP actions: the handlers in
// src/index.js (reviewPullRequest, listOpenPullRequests, getPrDiffSummary,
// getLinkedJiraIssues) and their fetch layer in src/trigger.js.
//
// No network, no Forge runtime. Every fetch goes through an injected mock
// client with the same `requestBitbucket(route, options)` shape as
// `api.asApp()` — the pattern test/trigger.test.mjs already uses. The
// handler tests swap `api.asApp` itself for the mock (restored in
// `finally`), which is what proves the handlers fetch through
// api.asApp(), never through the Forge context argument.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import api from '@forge/api';
import {
  reviewPullRequest,
  listOpenPullRequests,
  getPrDiffSummary,
  getLinkedJiraIssues,
} from '../src/index.js';
import {
  parseRepositoryRef,
  workspaceFromContext,
  resolveActionTarget,
  fetchOpenPullRequests,
  fetchPrDiffSummary,
  fetchPrLinkedIssues,
} from '../src/trigger.js';


const REPO = { workspace: 'ws', repository: 'repo' };
const TARGET = { ...REPO, pullRequestId: 1 };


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


const OPEN_PR = {
  id: 1,
  state: 'OPEN',
  title: 'Add CSV bulk import',
  description: '',
  source: { branch: { name: 'feature/bulk-import' } },
};


// One new 5-line source file: no test file, no issue key → the engine
// reports missing-tests + no-linked-issue (Needs work, 40/100), and the
// parsed diff covers the one diffstat file (partialDiff false).
const ONE_FILE_DIFFSTAT = [
  { status: 'added', old: null, new: { path: 'src/bulk-import.js' }, lines_added: 5, lines_removed: 0 },
];
const ONE_FILE_DIFF = [
  'diff --git a/src/bulk-import.js b/src/bulk-import.js',
  'new file mode 100644',
  '--- /dev/null',
  '+++ b/src/bulk-import.js',
  '@@ -0,0 +1,5 @@',
  "+const fs = require('fs');",
  '+function parseRow(row) {',
  '+  return row.split(",");',
  '+}',
  '+module.exports = { parseRow };',
  '',
].join('\n');


// `spec` describes the fake Bitbucket:
//   pr:        PR metadata JSON (default OPEN_PR)
//   diffstat:  diffstat `values` array (default ONE_FILE_DIFFSTAT)
//   diff:      raw unified diff text (default ONE_FILE_DIFF)
//   pages:     pull-request list pages, served in order ({ values, next? })
//   failures:  [{ match, status }] — a route matching `match` (string
//              substring or RegExp) is answered with that HTTP status
//   throwOn:   [{ match }] — the client throws instead of answering
// Returns the client plus what it saw: `calls` ({ route, method }) and
// `rawRoutes` (the route arguments exactly as passed).
function mockClient(spec = {}) {
  const calls = [];
  const rawRoutes = [];
  const pr = spec.pr || OPEN_PR;
  const diffstat = spec.diffstat || ONE_FILE_DIFFSTAT;
  const diff = spec.diff || ONE_FILE_DIFF;
  const pages = spec.pages || [{ values: [] }];
  let pageIndex = 0;


  const matches = (route, entry) => (entry.match instanceof RegExp
    ? entry.match.test(route)
    : route.includes(entry.match));


  return {
    calls,
    rawRoutes,
    async requestBitbucket(routeArg, options = {}) {
      // Unwrap Route objects (built with the `route` tag from
      // '@forge/api') to plain strings for matching, but keep the raw
      // values: requestBitbucket rejects plain strings in production, so
      // tests assert real Route objects arrived.
      const route = (routeArg && typeof routeArg === 'object' && typeof routeArg.value === 'string')
        ? routeArg.value
        : routeArg;
      rawRoutes.push(routeArg);
      calls.push({ route, method: options.method || 'GET' });
      for (const failure of spec.failures || []) {
        if (matches(route, failure)) return mockResponse(failure.status, { error: { message: 'mock error' } });
      }
      for (const failure of spec.throwOn || []) {
        if (matches(route, failure)) throw new Error(`mock API failure on ${route}`);
      }
      // List endpoint: ".../pullrequests" or ".../pullrequests?state=OPEN…"
      // — matched without the query, so the test does not depend on
      // whether routeFromAbsolute keeps it on a `next` page.
      if (/\/pullrequests(\?|$)/.test(route)) {
        const page = pages[Math.min(pageIndex, pages.length - 1)];
        pageIndex += 1;
        return mockResponse(200, page);
      }
      if (route.endsWith('/diff')) return mockResponse(200, diff, true);
      if (route.includes('/diffstat')) {
        return mockResponse(200, { values: diffstat, pagelen: 100, size: diffstat.length, page: 1 });
      }
      return mockResponse(200, pr);
    },
  };
}


// Swap api.asApp for the mock for the duration of `run`, and restore it
// afterwards — the same seam test/trigger.test.mjs uses for onPrOpened.
async function withMockClient(spec, run) {
  const client = mockClient(spec);
  const originalAsApp = api.asApp;
  api.asApp = () => client;
  try {
    return await run(client);
  } finally {
    api.asApp = originalAsApp;
  }
}


// Assert the explicit error shape: { ok: false, error: { code, message } }
// and nothing else — in particular no verdict/findings/summary that could
// be mistaken for a review.
function assertActionError(result, code) {
  assert.deepEqual(Object.keys(result), ['ok', 'error']);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, code);
  assert.equal(typeof result.error.message, 'string');
  assert.ok(result.error.message.length > 0);
}


async function assertRefusedBeforeFetch(handler, payload, expected) {
  await withMockClient({}, async (client) => {
    const result = await handler(payload);
    assertActionError(result, 'invalid-input');
    assert.ok(result.error.message.includes(expected), result.error.message);
    assert.equal(client.calls.length, 0, 'no Bitbucket call may be made for invalid input');
  });
}


// --- parseRepositoryRef -----------------------------------------------------


describe('parseRepositoryRef', () => {
  it('splits "workspace/repo" into its two parts', () => {
    assert.deepEqual(parseRepositoryRef('ws/repo'), { workspace: 'ws', repository: 'repo' });
  });


  it('tolerates surrounding whitespace and slashes, and accepts braced UUIDs', () => {
    assert.deepEqual(parseRepositoryRef('  ws/repo/  '), { workspace: 'ws', repository: 'repo' });
    assert.deepEqual(parseRepositoryRef('{ws-uuid}/{repo-uuid}'), { workspace: '{ws-uuid}', repository: '{repo-uuid}' });
  });


  it('rejects everything that is not exactly workspace/repo', () => {
    const bad = ['repo', '', '  ', 'a/b/c', 'https://bitbucket.org/ws/repo', 'ws/repo?tab=x', 'ws/repo#frag', 'ws/..', null, undefined, 42, {}];
    for (const value of bad) {
      assert.equal(parseRepositoryRef(value), null, String(value));
    }
  });
});


// --- workspaceFromContext ---------------------------------------------------


describe('workspaceFromContext', () => {
  it('reads the same fields as the panel resolver', () => {
    assert.equal(workspaceFromContext({ workspaceId: '{ws-uuid}' }), '{ws-uuid}');
    assert.equal(workspaceFromContext({ extension: { workspaceId: 'ws' } }), 'ws');
    assert.equal(workspaceFromContext({ extension: { workspace: { uuid: '{ws-uuid}' } } }), '{ws-uuid}');
    assert.equal(workspaceFromContext({ extension: { workspace: { slug: 'ws' } } }), 'ws');
  });


  it('returns an empty string when the context carries no workspace', () => {
    assert.equal(workspaceFromContext({}), '');
    assert.equal(workspaceFromContext(undefined), '');
    assert.equal(workspaceFromContext('nope'), '');
    assert.equal(workspaceFromContext({ accountId: 'x', workspaceId: 42 }), '');
  });
});


// --- resolveActionTarget ----------------------------------------------------


describe('resolveActionTarget', () => {
  it('resolves repository "workspace/repo" + a pull request id', () => {
    assert.deepEqual(resolveActionTarget({ repository: 'ws/repo', pullRequestId: 5 }), {
      ok: true,
      target: { workspace: 'ws', repository: 'repo', pullRequestId: 5 },
    });
  });


  it('accepts a numeric-string pull request id and a wrapped { payload }', () => {
    const expected = { ok: true, target: { workspace: 'ws', repository: 'repo', pullRequestId: 5 } };
    assert.deepEqual(resolveActionTarget({ repository: 'ws/repo', pullRequestId: '5' }), expected);
    assert.deepEqual(resolveActionTarget({ payload: { repository: 'ws/repo', pullRequestId: '5' } }), expected);
  });


  it('takes the workspace from the Forge context only for a bare repo slug', () => {
    assert.deepEqual(
      resolveActionTarget({ repository: 'repo', pullRequestId: 2 }, { workspaceId: '{ws-uuid}' }),
      { ok: true, target: { workspace: '{ws-uuid}', repository: 'repo', pullRequestId: 2 } },
    );
    // An explicit "ws/repo" always wins over the context workspace.
    assert.deepEqual(
      resolveActionTarget({ repository: 'other/repo', pullRequestId: 2 }, { workspaceId: '{ws-uuid}' }),
      { ok: true, target: { workspace: 'other', repository: 'repo', pullRequestId: 2 } },
    );
    // No context workspace: the bare slug cannot be resolved.
    const unresolved = resolveActionTarget({ repository: 'repo', pullRequestId: 2 });
    assertActionError(unresolved, 'invalid-input');
    assert.ok(unresolved.error.message.includes('workspace/repo'));
  });


  it('does not require a pull request id when needPullRequestId is false', () => {
    assert.deepEqual(resolveActionTarget({ repository: 'ws/repo' }, undefined, { needPullRequestId: false }), {
      ok: true,
      target: { workspace: 'ws', repository: 'repo' },
    });
  });


  it('rejects a missing or malformed repository without echoing it', () => {
    const bad = [undefined, '', '   ', 42, {}, 'https://bitbucket.org/ws/repo', 'a/b/c', 'ws/repo?x'];
    for (const value of bad) {
      const result = resolveActionTarget({ repository: value, pullRequestId: 1 });
      assertActionError(result, 'invalid-input');
      if (typeof value === 'string' && value.trim()) {
        assert.ok(!result.error.message.includes(value.trim()), result.error.message);
      }
    }
    assertActionError(resolveActionTarget(undefined), 'invalid-input');
  });


  it('rejects a missing or invalid pull request id', () => {
    const bad = [undefined, null, 0, -1, 1.5, 'abc', '', true, [5]];
    for (const value of bad) {
      const result = resolveActionTarget({ repository: 'ws/repo', pullRequestId: value });
      assertActionError(result, 'invalid-input');
      assert.ok(result.error.message.includes('pullRequestId'), String(value));
    }
  });
});


// --- fetch layer (src/trigger.js) -------------------------------------------


const nextPage = (page) => `https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests?state=OPEN&pagelen=50&page=${page}`;
const listPr = (id, createdOn) => ({ id, title: `PR ${id}`, state: 'OPEN', created_on: createdOn });


describe('fetchOpenPullRequests', () => {
  // Ids are ordered OPPOSITE to the dates, so the assertion only passes if
  // the list is really sorted by created_on (Bitbucket's 6-digit format).
  const OLDEST = listPr(3, '2026-11-01T10:00:00.000000+00:00');
  const MIDDLE = listPr(2, '2026-11-10T10:00:00.000000+00:00');
  const NEWEST = listPr(1, '2026-11-20T10:00:00.000000+00:00');


  it('lists open PRs oldest first, with compact fields only', async () => {
    const detailed = {
      ...NEWEST,
      title: 'Newest',
      description: 'not carried into the list',
      author: { display_name: 'Ada Lovelace' },
      source: { branch: { name: 'feature/newest' } },
      destination: { branch: { name: 'main' } },
      updated_on: '2026-11-21T10:00:00.000000+00:00',
      links: { html: { href: 'https://bitbucket.org/ws/repo/pull-requests/1' } },
    };
    const client = mockClient({ pages: [{ values: [MIDDLE, detailed, OLDEST] }] });
    const result = await fetchOpenPullRequests(client, REPO);
    assert.deepEqual(result.pullRequests.map((pr) => pr.id), [3, 2, 1]);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.pullRequests[2], {
      id: 1,
      title: 'Newest',
      state: 'OPEN',
      author: 'Ada Lovelace',
      sourceBranch: 'feature/newest',
      destinationBranch: 'main',
      createdOn: '2026-11-20T10:00:00.000000+00:00',
      updatedOn: '2026-11-21T10:00:00.000000+00:00',
      url: 'https://bitbucket.org/ws/repo/pull-requests/1',
    });
    // The description is never carried into the list.
    assert.ok(!JSON.stringify(result).includes('not carried'));
    // One GET to the open-PR list of that repository.
    assert.equal(client.calls.length, 1);
    assert.ok(client.calls[0].route.includes('/repositories/ws/repo/pullrequests?'));
    assert.ok(client.calls[0].route.includes('state=OPEN'));
    // The list endpoint rejects pagelen=100 (400 Invalid pagelen, verified
    // live 20 Dec 2026); 50 is its maximum.
    assert.ok(client.calls[0].route.includes('pagelen=50'));
    assert.ok(!client.calls[0].route.includes('pagelen=100'));
  });


  it('follows next pages and merges them', async () => {
    const client = mockClient({
      pages: [
        { values: [MIDDLE], next: nextPage(2) },
        { values: [OLDEST], next: nextPage(3) },
        { values: [NEWEST] },
      ],
    });
    const result = await fetchOpenPullRequests(client, REPO);
    assert.deepEqual(result.pullRequests.map((pr) => pr.id), [3, 2, 1]);
    assert.equal(result.truncated, false);
    assert.equal(client.calls.length, 3);
  });


  it('reports truncation when the page cap is hit', async () => {
    const pages = Array.from({ length: 10 }, (_, index) => ({
      values: [listPr(index + 1, `2026-11-${String(index + 1).padStart(2, '0')}T10:00:00.000000+00:00`)],
      next: nextPage(index + 2),
    }));
    const client = mockClient({ pages });
    const result = await fetchOpenPullRequests(client, REPO);
    assert.equal(result.pullRequests.length, 10);
    assert.equal(result.truncated, true);
    assert.equal(client.calls.length, 10, 'the page cap stops the loop');
  });


  it('returns an empty, complete list for a repository with no open PRs', async () => {
    const client = mockClient({ pages: [{ values: [] }] });
    const result = await fetchOpenPullRequests(client, REPO);
    assert.deepEqual(result, { pullRequests: [], truncated: false });
  });


  it('throws an error carrying .status on a non-2xx response', async () => {
    const client = mockClient({ failures: [{ match: '/pullrequests?', status: 404 }] });
    await assert.rejects(
      fetchOpenPullRequests(client, REPO),
      (error) => error.status === 404 && /status 404/.test(error.message),
    );
  });
});


describe('fetchPrDiffSummary', () => {
  it('summarises the diffstat without fetching the diff text or the PR', async () => {
    const client = mockClient();
    const result = await fetchPrDiffSummary(client, TARGET);
    assert.deepEqual(result, {
      filesChanged: 1,
      linesAdded: 5,
      linesRemoved: 0,
      largestFiles: [{ path: 'src/bulk-import.js', linesAdded: 5, linesRemoved: 0, linesChanged: 5 }],
      pullRequestId: 1,
      truncated: false,
    });
    assert.equal(client.calls.length, 1);
    assert.ok(client.calls[0].route.includes('/repositories/ws/repo/pullrequests/1/diffstat'));
  });


  it('throws an error carrying .status on a non-2xx response', async () => {
    const client = mockClient({ failures: [{ match: '/diffstat', status: 404 }] });
    await assert.rejects(
      fetchPrDiffSummary(client, TARGET),
      (error) => error.status === 404 && /status 404/.test(error.message),
    );
  });
});


describe('fetchPrLinkedIssues', () => {
  it('extracts issue keys from branch, title and description — status always unknown', async () => {
    const client = mockClient({
      pr: {
        ...OPEN_PR,
        title: 'PROJ-9: Add CSV bulk import',
        description: 'Follow-up tracked in ABC-9.',
        source: { branch: { name: 'feature/PROJ-123-add-login' } },
      },
    });
    const result = await fetchPrLinkedIssues(client, TARGET);
    assert.deepEqual(result.issues, [
      { key: 'PROJ-123', status: 'unknown', source: 'branch' },
      { key: 'PROJ-9', status: 'unknown', source: 'title' },
      { key: 'ABC-9', status: 'unknown', source: 'description' },
    ]);
    assert.equal(result.pullRequestId, 1);
    assert.ok(result.note.includes('unknown'));
    // Only the PR metadata is fetched.
    assert.equal(client.calls.length, 1);
    assert.ok(client.calls[0].route.endsWith('/pullrequests/1'));
  });


  it('returns an empty list when the PR mentions no issue key', async () => {
    const client = mockClient();
    const result = await fetchPrLinkedIssues(client, TARGET);
    assert.deepEqual(result.issues, []);
  });


  it('throws an error carrying .status on a non-2xx response', async () => {
    const client = mockClient({ failures: [{ match: '/pullrequests/1', status: 404 }] });
    await assert.rejects(
      fetchPrLinkedIssues(client, TARGET),
      (error) => error.status === 404 && /status 404/.test(error.message),
    );
  });
});


// --- Action handlers (src/index.js) -----------------------------------------


// Inputs the three PR actions must refuse before any Bitbucket call, with
// the fragment each error message must carry.
const INVALID_PR_INPUTS = [
  [{}, 'repository is required'],
  [undefined, 'repository is required'],
  [{ repository: 'https://bitbucket.org/ws/repo', pullRequestId: 1 }, 'workspace/repo'],
  [{ repository: 'a/b/c', pullRequestId: 1 }, 'workspace/repo'],
  [{ repository: 'repo', pullRequestId: 1 }, 'no workspace'],
  [{ repository: 'ws/repo' }, 'pullRequestId'],
  [{ repository: 'ws/repo', pullRequestId: 0 }, 'pullRequestId'],
  [{ repository: 'ws/repo', pullRequestId: 'abc' }, 'pullRequestId'],
];


const VALID = { repository: 'ws/repo', pullRequestId: 1 };


describe('reviewPullRequest action', () => {
  it('fetches the PR + diff through api.asApp() and returns the real review', async () => {
    await withMockClient({}, async (client) => {
      const result = await reviewPullRequest(VALID);
      assert.equal(result.ok, true);
      assert.equal(result.verdict, 'Needs work');
      assert.equal(result.riskScore, 40);
      assert.equal(result.pullRequestId, 1);
      assert.deepEqual(
        result.findings.map((finding) => finding.rule).sort(),
        ['missing-tests', 'no-linked-issue'],
      );
      assert.equal(result.partialDiff, false);
      assert.deepEqual(result.linkedIssues, []);
      assert.deepEqual(result.summary, {
        filesChanged: 1,
        linesAdded: 5,
        linesRemoved: 0,
        largestFiles: [{ path: 'src/bulk-import.js', linesAdded: 5, linesRemoved: 0, linesChanged: 5 }],
      });
      // Read-only: GET requests only — an action never posts a comment.
      assert.ok(client.calls.length > 0);
      assert.ok(client.calls.every((call) => call.method === 'GET'));
      assert.ok(!client.calls.some((call) => call.route.includes('/comments')));
      // Real Route objects (requestBitbucket rejects plain strings).
      assert.ok(client.rawRoutes.every((r) => r && typeof r.value === 'string'));
      // The routes carry the workspace/repo + PR id from the inputs.
      assert.ok(client.calls.some((call) => call.route.includes('/repositories/ws/repo/pullrequests/1/diff')));
    });
  });


  it('never uses the Forge context as the Bitbucket client', async () => {
    await withMockClient({}, async () => {
      const result = await reviewPullRequest(VALID, {
        workspaceId: 'ignored-because-the-input-has-a-workspace',
        requestBitbucket() {
          throw new Error('Forge context must never be used as the Bitbucket client');
        },
      });
      assert.equal(result.ok, true);
    });
  });


  it('resolves a bare repo slug from the context workspaceId', async () => {
    await withMockClient({}, async (client) => {
      const result = await reviewPullRequest({ repository: 'repo', pullRequestId: 1 }, { workspaceId: '{ws-uuid}' });
      assert.equal(result.ok, true);
      assert.ok(client.calls.some((call) => call.route.includes('{ws-uuid}/repo/pullrequests/1')));
    });
  });


  it('returns not-found (and no verdict) when Bitbucket answers 404', async () => {
    await withMockClient({ failures: [{ match: '/pullrequests/1', status: 404 }] }, async (client) => {
      const result = await reviewPullRequest(VALID);
      assertActionError(result, 'not-found');
      assert.equal(result.error.status, 404);
      assert.equal(client.calls.length, 1, 'stops at the first failed fetch');
    });
  });


  it('returns forbidden on 401/403', async () => {
    await withMockClient({ failures: [{ match: '/pullrequests/1', status: 403 }] }, async () => {
      const result = await reviewPullRequest(VALID);
      assertActionError(result, 'forbidden');
      assert.equal(result.error.status, 403);
    });
  });


  it('returns fetch-failed when the diff fetch fails with a 5xx', async () => {
    await withMockClient({ failures: [{ match: /\/diff$/, status: 500 }] }, async () => {
      const result = await reviewPullRequest(VALID);
      assertActionError(result, 'fetch-failed');
      assert.ok(result.error.message.includes('500'));
    });
  });


  it('returns fetch-failed when the client throws', async () => {
    await withMockClient({ throwOn: [{ match: '/diffstat' }] }, async () => {
      const result = await reviewPullRequest(VALID);
      assertActionError(result, 'fetch-failed');
      assert.ok(result.error.message.includes('mock API failure'));
    });
  });


  it('returns fetch-failed, instead of throwing, when api.asApp() itself fails', async () => {
    const originalAsApp = api.asApp;
    api.asApp = () => {
      throw new Error('asApp unavailable');
    };
    try {
      const result = await reviewPullRequest(VALID);
      assertActionError(result, 'fetch-failed');
      assert.ok(result.error.message.includes('asApp unavailable'));
    } finally {
      api.asApp = originalAsApp;
    }
  });


  it('refuses invalid inputs before any Bitbucket call', async () => {
    for (const [payload, expected] of INVALID_PR_INPUTS) {
      await assertRefusedBeforeFetch(reviewPullRequest, payload, expected);
    }
  });
});


describe('listOpenPullRequests action', () => {
  it('lists open PRs oldest first through api.asApp()', async () => {
    const client0 = mockClient(); // only to build page fixtures below
    void client0;
    const pages = [{
      values: [
        listPr(1, '2026-11-20T10:00:00.000000+00:00'),
        listPr(2, '2026-11-01T10:00:00.000000+00:00'),
      ],
    }];
    await withMockClient({ pages }, async (client) => {
      const result = await listOpenPullRequests({ repository: 'ws/repo' });
      assert.equal(result.ok, true);
      assert.deepEqual(result.pullRequests.map((pr) => pr.id), [2, 1]);
      assert.equal(result.truncated, false);
      assert.equal(client.calls.length, 1);
      assert.ok(client.calls[0].route.includes('/repositories/ws/repo/pullrequests?'));
      assert.ok(client.calls[0].route.includes('state=OPEN'));
    });
  });


  it('resolves a bare repo slug from the context workspaceId', async () => {
    await withMockClient({}, async (client) => {
      const result = await listOpenPullRequests({ repository: 'repo' }, { workspaceId: '{ws-uuid}' });
      assert.equal(result.ok, true);
      assert.ok(client.calls.some((call) => call.route.includes('{ws-uuid}/repo/pullrequests?')));
    });
  });


  it('returns an empty list when the repository has no open PRs', async () => {
    await withMockClient({ pages: [{ values: [] }] }, async () => {
      const result = await listOpenPullRequests({ repository: 'ws/repo' });
      assert.deepEqual(result, { ok: true, pullRequests: [], truncated: false });
    });
  });


  it('reports truncation instead of presenting a partial list as complete', async () => {
    const pages = Array.from({ length: 10 }, (_, index) => ({
      values: [listPr(index + 1, `2026-11-${String(index + 1).padStart(2, '0')}T10:00:00.000000+00:00`)],
      next: nextPage(index + 2),
    }));
    await withMockClient({ pages }, async (client) => {
      const result = await listOpenPullRequests({ repository: 'ws/repo' });
      assert.equal(result.ok, true);
      assert.equal(result.truncated, true);
      assert.equal(result.pullRequests.length, 10);
      assert.equal(client.calls.length, 10);
    });
  });


  it('returns not-found on 404 and fetch-failed when the client throws', async () => {
    await withMockClient({ failures: [{ match: '/pullrequests?', status: 404 }] }, async () => {
      assertActionError(await listOpenPullRequests({ repository: 'ws/repo' }), 'not-found');
    });
    await withMockClient({ throwOn: [{ match: '/pullrequests?' }] }, async () => {
      assertActionError(await listOpenPullRequests({ repository: 'ws/repo' }), 'fetch-failed');
    });
  });


  it('refuses invalid inputs before any Bitbucket call', async () => {
    const bad = [
      [{}, 'repository is required'],
      [{ repository: 'https://bitbucket.org/ws/repo' }, 'workspace/repo'],
      [{ repository: 'repo' }, 'no workspace'],
    ];
    for (const [payload, expected] of bad) {
      await assertRefusedBeforeFetch(listOpenPullRequests, payload, expected);
    }
  });
});


describe('getPrDiffSummary action', () => {
  it('summarises the diffstat through api.asApp()', async () => {
    const diffstat = [
      { status: 'modified', old: { path: 'src/app.js' }, new: { path: 'src/app.js' }, lines_added: 120, lines_removed: 30 },
      { status: 'added', old: null, new: { path: 'README.md' }, lines_added: 10, lines_removed: 0 },
    ];
    await withMockClient({ diffstat }, async (client) => {
      const result = await getPrDiffSummary(VALID);
      assert.deepEqual(result, {
        ok: true,
        pullRequestId: 1,
        filesChanged: 2,
        linesAdded: 130,
        linesRemoved: 30,
        largestFiles: [
          { path: 'src/app.js', linesAdded: 120, linesRemoved: 30, linesChanged: 150 },
          { path: 'README.md', linesAdded: 10, linesRemoved: 0, linesChanged: 10 },
        ],
        truncated: false,
      });
      // Only the diffstat is fetched — not the diff text, not the PR.
      assert.equal(client.calls.length, 1);
      assert.ok(client.calls[0].route.includes('/pullrequests/1/diffstat'));
    });
  });


  it('returns not-found on 404 and fetch-failed when the client throws', async () => {
    await withMockClient({ failures: [{ match: '/diffstat', status: 404 }] }, async () => {
      assertActionError(await getPrDiffSummary(VALID), 'not-found');
    });
    await withMockClient({ throwOn: [{ match: '/diffstat' }] }, async () => {
      assertActionError(await getPrDiffSummary(VALID), 'fetch-failed');
    });
  });


  it('refuses invalid inputs before any Bitbucket call', async () => {
    for (const [payload, expected] of INVALID_PR_INPUTS) {
      await assertRefusedBeforeFetch(getPrDiffSummary, payload, expected);
    }
  });
});


describe('getLinkedJiraIssues action', () => {
  it('extracts issue keys from the fetched PR — status always unknown', async () => {
    const pr = {
      ...OPEN_PR,
      title: 'PROJ-9: Add CSV bulk import',
      description: 'Follow-up tracked in ABC-9.',
      source: { branch: { name: 'feature/PROJ-123-add-login' } },
    };
    await withMockClient({ pr }, async (client) => {
      const result = await getLinkedJiraIssues(VALID);
      assert.equal(result.ok, true);
      assert.deepEqual(result.issues, [
        { key: 'PROJ-123', status: 'unknown', source: 'branch' },
        { key: 'PROJ-9', status: 'unknown', source: 'title' },
        { key: 'ABC-9', status: 'unknown', source: 'description' },
      ]);
      assert.ok(result.note.includes('unknown'));
      // Only the PR metadata is fetched.
      assert.equal(client.calls.length, 1);
      assert.ok(client.calls[0].route.endsWith('/pullrequests/1'));
    });
  });


  it('returns an empty list when the PR mentions no issue key', async () => {
    await withMockClient({}, async () => {
      const result = await getLinkedJiraIssues(VALID);
      assert.equal(result.ok, true);
      assert.deepEqual(result.issues, []);
    });
  });


  it('returns not-found on 404 and fetch-failed when the client throws', async () => {
    await withMockClient({ failures: [{ match: '/pullrequests/1', status: 404 }] }, async () => {
      assertActionError(await getLinkedJiraIssues(VALID), 'not-found');
    });
    await withMockClient({ throwOn: [{ match: '/pullrequests/1' }] }, async () => {
      assertActionError(await getLinkedJiraIssues(VALID), 'fetch-failed');
    });
  });


  it('refuses invalid inputs before any Bitbucket call', async () => {
    for (const [payload, expected] of INVALID_PR_INPUTS) {
      await assertRefusedBeforeFetch(getLinkedJiraIssues, payload, expected);
    }
  });
});

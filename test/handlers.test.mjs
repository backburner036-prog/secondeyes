// SecondEyes — unit tests for the Forge handler wiring (src/index.js).
// These import the real handlers, so they need the Forge dependencies
// installed (npm install). They never touch the network or the Forge
// platform: with no PR data the handlers answer honestly (empty + note),
// and with supplied data they run the pure engine from heuristic.js.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  reviewPullRequest,
  listOpenPullRequests,
  getPrDiffSummary,
  getLinkedJiraIssues,
  onPrOpened,
} from '../src/index.js';
// Importing the panel resolver module must not throw: it defines the same
// getReview logic as index.js, and a load failure here would break the app.
import { handler as panelHandler } from '../src/resolvers/index.js';

const smallDiff = {
  files: [
    {
      path: 'src/auth.js',
      linesAdded: 10,
      linesRemoved: 0,
      addedLines: [],
    },
  ],
};

describe('reviewPullRequest action', () => {
  it('answers honestly (empty + note) when no PR data was supplied', async () => {
    const result = await reviewPullRequest({});
    assert.equal(result.verdict, null);
    assert.equal(result.riskScore, null);
    assert.deepEqual(result.findings, []);
    assert.ok(result.note.includes('TODO (M1)'));
  });

  it('runs the engine for real when diff + issues are supplied', async () => {
    const result = await reviewPullRequest({
      diff: smallDiff,
      linkedIssues: [{ key: 'PROJ-1', status: 'unknown', source: 'branch' }],
    });
    assert.equal(result.verdict, 'Needs work');
    // missing-tests (high) + linked-issue status unverified (low).
    assert.equal(result.findings.length, 2);
    assert.ok(result.findings.some((f) => f.rule === 'missing-tests'));
    assert.ok(result.findings.some((f) => f.rule === 'linked-issue-status-unverified'));
  });
});

describe('getPrDiffSummary action', () => {
  it('returns the empty shape + note without data', async () => {
    const result = await getPrDiffSummary({});
    assert.equal(result.filesChanged, 0);
    assert.equal(result.linesAdded, 0);
    assert.deepEqual(result.largestFiles, []);
    assert.ok(result.note.includes('TODO (M1)'));
  });

  it('computes a real summary when a diff is supplied', async () => {
    const result = await getPrDiffSummary({ diff: smallDiff });
    assert.equal(result.filesChanged, 1);
    assert.equal(result.linesAdded, 10);
    assert.equal(result.largestFiles[0].path, 'src/auth.js');
  });
});

describe('getLinkedJiraIssues action', () => {
  it('returns the empty shape + note without data', async () => {
    const result = await getLinkedJiraIssues({});
    assert.deepEqual(result.issues, []);
    assert.ok(result.note.includes('TODO (M1)'));
  });

  it('extracts issue keys from prMeta (branch, title, description)', async () => {
    const result = await getLinkedJiraIssues({
      prMeta: {
        branch: 'feature/PROJ-123-add-login',
        title: 'Add login',
        description: 'See ABC-9 for the follow-up.',
      },
    });
    assert.deepEqual(result.issues, [
      { key: 'PROJ-123', status: 'unknown', source: 'branch' },
      { key: 'ABC-9', status: 'unknown', source: 'description' },
    ]);
    assert.ok(result.note.includes('unknown'));
  });

  it('never trusts a supplied status — it is normalised to unknown', async () => {
    const result = await getLinkedJiraIssues({
      linkedIssues: [{ key: 'PROJ-1', summary: 'Add login', status: 'Done' }],
    });
    assert.deepEqual(result.issues, [
      { key: 'PROJ-1', status: 'unknown', source: 'supplied' },
    ]);
    assert.ok(result.note.includes('unknown'));
  });
});

describe('listOpenPullRequests action', () => {
  it('returns an empty list + note (no data fetched yet)', async () => {
    const result = await listOpenPullRequests({ repository: 'ws/repo' });
    assert.deepEqual(result.pullRequests, []);
    assert.ok(result.note.includes('TODO (M1)'));
  });
});

describe('onPrOpened trigger', () => {
  // The real trigger behaviour (fetch diff, run engine, post comment) is
  // tested in test/trigger.test.mjs with a mock Forge client. Here only
  // the wrapper's honesty is checked: without an event (and without the
  // Forge runtime) it must answer { ok: false, reason } instead of
  // throwing or pretending the review happened.
  it('fails honestly when called without an event', async () => {
    const result = await onPrOpened();
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  });
});

describe('panel resolver module', () => {
  it('loads and exports a handler', () => {
    assert.ok(panelHandler, 'resolvers/index.js must export a handler');
  });
});

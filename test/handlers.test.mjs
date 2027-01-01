// SecondEyes — unit tests for the Forge handler wiring (src/index.js) that
// need no Bitbucket client: the trigger wrapper's honesty without an event,
// and the panel resolver module. The four Rovo/MCP actions (which always
// fetch) are tested with a mock client in test/mcp-actions.test.mjs.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { onPrOpened } from '../src/index.js';
// Importing the panel resolver module must not throw: it defines the same
// getReview logic as index.js, and a load failure here would break the app.
import { handler as panelHandler } from '../src/resolvers/index.js';

// Runs `fn` with console.log / console.error captured, so a test can read
// what the trigger would print to `forge logs`. Output is swallowed.
async function captureLogs(fn) {
  const captured = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => captured.push(args.join(' '));
  console.error = (...args) => captured.push(args.join(' '));
  try {
    await fn();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return captured;
}


describe('onPrOpened trigger', () => {
  it('fails honestly when called without an event', async () => {
    const result = await onPrOpened();
    assert.equal(result.ok, false);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0);
  });

  it('logs "?" rather than "undefined" when the event carries no PR id', async () => {
    const logged = await captureLogs(() => onPrOpened({
      event: { pullrequest: { title: 'no id here' }, repository: { full_name: 'acme/repo' } },
    }, {}));
    assert.ok(logged.length > 0, 'the trigger must log something');
    for (const entry of logged) {
      assert.ok(!entry.includes('undefined'),
        `log line must not contain "undefined": ${entry}`);
    }
    assert.ok(logged[0].includes('PR #? in acme/repo'), logged[0]);
  });

  it('logs the real PR id and repo slug when the event carries them', async () => {
    const logged = await captureLogs(() => onPrOpened({
      event: { pullrequest: { id: 7 }, repository: { full_name: 'acme/repo' } },
    }, {}));
    assert.ok(logged[0].includes('PR #7 in acme/repo'), logged[0]);
  });
});


describe('panel resolver module', () => {
  it('loads and exports a handler', () => {
    assert.ok(panelHandler, 'resolvers/index.js must export a handler');
  });
});

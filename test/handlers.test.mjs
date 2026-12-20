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


describe('onPrOpened trigger', () => {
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

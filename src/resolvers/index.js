// SecondEyes — panel resolver.
//
// This file is the resolver module the PR overview panel talks to (the
// panel resource in manifest.yml points at the `resolver` function, whose
// handler is index.handler — this module mirrors the same logic so the
// panel and the actions never drift apart). The review itself is computed
// by the pure engine in ../heuristic.js; see that file for the rules.
//
// M0 honesty rule: until milestone M1 wires the panel to the real
// Bitbucket API, a call without PR data returns empty findings plus
// a `note` — it never invents a review.
import ResolverModule from '@forge/resolver';
import api from '@forge/api';
import { reviewFromPayload } from '../heuristic.js';
import { fetchPrReview, extractPanelTarget } from '../trigger.js';

// Same loader note as in src/index.js: Forge's bundler gives us the
// Resolver class directly, plain Node gives us the exports object whose
// `.default` is the class. This works in both.
const Resolver = typeof ResolverModule === 'function'
  ? ResolverModule
  : ResolverModule.default;

const resolver = new Resolver();

resolver.define('getReview', async (req) => {
  // Mirrors src/index.js: fetch the PR itself so the panel shows the same
  // verdict as the auto-review comment (blank-panel fix, 19 Dec 2026).
  const payload = (req && req.payload) || {};
  if (payload.diff && Array.isArray(payload.diff.files)) {
    return reviewFromPayload(payload);
  }
  const target = extractPanelTarget(payload)
    || extractPanelTarget(req && req.context)
    || extractPanelTarget(req);
  if (!target) return reviewFromPayload(payload);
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

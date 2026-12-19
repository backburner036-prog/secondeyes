import React from 'react';
import ForgeReconciler, { Box, Heading, Text, Lozenge } from '@forge/react';
import { invoke, view } from '@forge/bridge';
import { useEffect, useState } from 'react';

// SecondEyes review panel (Bitbucket PR overview panel, UI Kit).
// Blank-panel fix (19 Dec 2026): pass the WHOLE Forge view context to
// the resolver, which fetches the PR itself and returns the same verdict
// as the auto-review comment. The official Bitbucket panel context only
// carries repository.uuid + pullRequest.id + location inside `extension`;
// the workspace id lives at the TOP level (context.workspaceId), so
// forwarding only context.extension dropped the workspace and the
// resolver could not build a target (blank verdict/risk).
const App = () => {
  const [review, setReview] = useState(null);

  useEffect(() => {
    (async () => {
      let payload = {};
      try {
        const context = await view.getContext();
        payload = context || {};
      } catch {
        payload = {};
      }
      setReview(await invoke('getReview', payload));
    })();
  }, []);

  if (!review) {
    return <Text>Loading review…</Text>;
  }

  const findings = Array.isArray(review.findings) ? review.findings : [];
  return (
    <Box>
      <Heading as="h3">SecondEyes review</Heading>
      <Lozenge appearance="new">{review.verdict || 'No verdict yet'}</Lozenge>
      <Text>
        Risk score: {typeof review.riskScore === 'number' ? review.riskScore : '—'} / 100
      </Text>
      {review.note ? <Text>{review.note}</Text> : null}
      {findings.map((finding, index) => (
        <Text key={index}>
          {finding.severity} — {finding.file}:{finding.line} — {finding.message}
        </Text>
      ))}
    </Box>
  );
};

ForgeReconciler.render(<App />);

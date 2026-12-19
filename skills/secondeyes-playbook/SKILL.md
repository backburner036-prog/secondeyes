---
name: secondeyes-playbook
description: Review playbook for the SecondEyes Rovo agent — how to review a Bitbucket pull request with evidence.
---

# SecondEyes review playbook

Review a Bitbucket pull request the way a careful senior reviewer would.

## Loop

1. Get the diff summary (`get-pr-diff-summary`).
2. Get the Jira issue keys mentioned in the PR branch, title, or description (`get-linked-jira-issues`) — their status is always unknown.
3. Run the heuristic checks (`review-pull-request`).
4. Write the verdict: Ready, Needs work, or Blocked — with the evidence for each finding.

## Rules

- Every finding cites a file and a line, or a Jira issue key. No citation, no finding.
- Missing tests on changed logic is always a finding, never a pass.
- A diff over 400 lines is a finding by itself: ask for it to be split.
- Never approve on the author's word alone; check the diff.
- Never state a Jira issue's status — it cannot be verified from a Bitbucket app (Forge platform limitation: workspace scopes cannot be used with site scopes, ECO-223). If no issue key appears in the branch, title, or description, flag it: the PR has no traceable work item.

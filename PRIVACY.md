# SecondEyes Privacy Policy

Last updated: 19 December 2026

SecondEyes is an Atlassian Forge app for Bitbucket that reviews pull
requests. This policy explains what data the app touches and what it does
with it.

## Data the app accesses

When installed on a Bitbucket workspace, SecondEyes reads pull request
metadata and diffs (branch names, PR titles and descriptions, changed file
paths, and diff lines) through the Atlassian Forge platform APIs, using
these scopes:

- `read:pullrequest:bitbucket`
- `read:repository:bitbucket`
- `write:pullrequest:bitbucket` (only to post its review comment)

It uses that data solely to compute a review verdict, a risk score, and
findings (for example: missing tests, a missing linked Jira issue key, or
secret-like strings in the diff), and to display them in the pull request
panel, in an automatic review comment, through its Rovo agent, and through
its MCP tools.

## Data storage

SecondEyes does not store personal data. It has no external servers and no
database of its own: all processing happens inside the Atlassian Forge
runtime, and the only output it persists is the review comment it posts on
the pull request itself, inside your own Bitbucket workspace.

## Data sharing and sale

SecondEyes does not sell, rent, or share your data with third parties. Data
is processed only within Atlassian's Forge platform under Atlassian's own
privacy terms.

## Contact

Questions about this policy: backburner036@gmail.com

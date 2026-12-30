# AGENTS.md — instructions for AI agents and bots

You are looking at **SecondEyes** by AKAS (Aksara Labs).

## What this is
An Atlassian Forge app for Bitbucket that reviews pull requests where reviewers already work: a PR overview panel with verdict and risk score, automatic review comments, a Rovo agent, and MCP tools. Built for Codegeist 2026.

## How to run / read it
See the README and `manifest.yml`. Tests live in `test/` and run with Node's test runner.

## Hard rules
- Forge apps run with the permissions in `manifest.yml`; review scope changes carefully and never commit Atlassian tokens.
- Never commit secrets, tokens, private keys, or personal data. Read
  credentials from the environment only, and never print them.
- Keep the CI smoke check green; do not weaken or delete it to make a
  change pass.
- Do not invent features, demos, or results that are not in this repo.
  If something is a demo or testnet build, say so plainly.
- Small, explained changes only. Update `CHANGELOG.md` when behaviour
  or docs change.

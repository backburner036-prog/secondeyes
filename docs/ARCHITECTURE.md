# Architecture — secondeyes

**Docs:** [FAQ](FAQ.md) · [AGENTS.md](AGENTS.md) · [CHANGELOG](CHANGELOG.md)

## Layout

Top-level entries: `.github`, `.gitignore`, `AGENTS.md`, `CHANGELOG.md`, `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `FAQ.md`, `PRIVACY.md`, `README.md`, `SECURITY.md`, `TERMS.md`, `manifest.yml`, `package-lock.json`, `package.json`, `skills`, `src`, `test`.

Key files:

- `AGENTS.md`
- `CHANGELOG.md`
- `CODE_OF_CONDUCT.md`
- `CONTRIBUTING.md`
- `FAQ.md`
- `PRIVACY.md`
- `README.md`
- `SECURITY.md`
- `TERMS.md`
- `package-lock.json`
- `package.json`
- `skills/secondeyes-playbook/SKILL.md`
- `src/heuristic.js`
- `src/index.js`
- `src/resolvers/index.js`
- `src/trigger.js`

## Notes for contributors

- Keep changes small and covered by the existing CI smoke/test workflow.
- Never commit secrets, tokens, or personal data; use environment variables.
- Update `CHANGELOG.md` and the README Docs links when behaviour or layout changes.
- See `AGENTS.md` for agent-specific guardrails and `FAQ.md` for common questions.

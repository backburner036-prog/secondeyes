# Changelog — SecondEyes

## Unreleased — 2026-12-30
- Fixed the private-key rule of the secret check: it now recognises the armor
  lines `openssl`, `ssh-keygen` and `gpg` actually write — encrypted PKCS#8
  (`-----BEGIN ENCRYPTED PRIVATE KEY-----`), SSH2, and PGP
  (`-----BEGIN PGP PRIVATE KEY BLOCK-----`). Before, a committed PGP or
  encrypted private key produced no finding at all, so the review could say
  "Ready".
- Added `AGENTS.md` (instructions for AI agents and bots), `FAQ.md`,
  and this changelog; README now links all three under Docs.
- Added CI smoke check and community health files
  (CONTRIBUTING/SECURITY/CODE_OF_CONDUCT, templates, FUNDING).

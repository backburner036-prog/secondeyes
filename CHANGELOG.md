# Changelog — SecondEyes

## Unreleased — 2026-12-31
- Fixed three heuristic false positives/negatives:
  - `isTestFile` now recognises camel-case test classes in more languages
    (`FooTest.kt`, `FooTests.swift`, `FooTest.cs`, `FooTest.php`,
    `FooSpec.scala`), so a PR that ships those tests no longer gets a false
    "missing tests" finding. The marker must be the capitalised word
    `Test`/`Tests`/`Spec`/`Specs` on a code file, so `Contest.java` stays a
    normal source file.
  - `extractIssueKeys` no longer reads standards and hash identifiers as Jira
    keys: the prefixes `UTF`, `SHA`, `CVE`, and `RFC` are excluded, so
    `SHA-256`, `CVE-2021-44228`, and `RFC-2119` are ignored while a real key
    such as `ABC-123` is still extracted.
  - The trigger log label printed `PR #undefined` when the event carried no
    pull request id (the old code compared the id against the string
    `'undefined'`); it now prints `PR #?`.
- README: test-file naming list and test count (201) updated.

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

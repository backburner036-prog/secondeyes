// SecondEyes — heuristic review engine (pure JavaScript, no external calls).
//
// This module is the whole "brain" of SecondEyes for milestone M0. It is
// deliberately boring, deterministic JavaScript: it takes plain JS objects
// describing a pull-request diff and its linked Jira issues, and returns
// structured findings with a verdict and a risk score.
//
// Design rules that matter for the rest of the app:
//   - No network, no API keys, no egress, no Forge LLM. The engine only
//     looks at the data it is handed, so it costs nothing to run and it
//     cannot leak anything.
//   - Every finding carries evidence: the file path and the line number it
//     came from. A finding without evidence is never produced. (Aggregate
//     findings, such as "diff too large", are attached to the largest
//     changed file, line 1, and their message states the totals.)
//   - A finding NEVER contains a secret. When a secret-like string is
//     detected, the message names the pattern ("possible AWS access key")
//     and never echoes the matched value itself.
//   - The engine never invents data, and it never fills a gap with "Ready".
//     Handed an empty diff it returns NO verdict (verdict: null plus a
//     note). A file too large to scan fully is cut at MAX_ADDED_LINES_PER_FILE
//     and reported as such (`partial`, `truncatedFiles`, a `file-truncated`
//     finding) — and a partial review is never "Ready".
//
// Input shapes (plain objects, produced by the Bitbucket fetch layer in M1):
//   diff = {
//     files: [
//       {
//         path: 'src/auth.js',            // path inside the repository
//         linesAdded: 120,               // added lines in this file
//         linesRemoved: 30,              // removed lines in this file
//         addedLines: [                  // added lines, with new-file numbers
//           { line: 12, content: 'const x = 1;' }
//         ]
//       }
//     ]
//   }
//   prMeta = {
//     branch: 'feature/PROJ-123-add-login', // source branch name
//     title: 'PROJ-123: Add login',         // PR title
//     description: 'Closes PROJ-123.'        // PR description
//   }
//   linkedIssues = [
//     // Issue keys extracted from prMeta (see extractLinkedIssues). The
//     // status is ALWAYS 'unknown': a Forge Bitbucket app cannot read Jira
//     // issue data (workspace scopes cannot be used with site scopes —
//     // platform limitation, ticket ECO-223), so no status is ever claimed.
//     { key: 'PROJ-123', status: 'unknown', source: 'branch' }
//   ]
//
// Output shape:
//   {
//     verdict: 'Ready' | 'Needs work' | 'Blocked' | null, // null = no verdict
//     riskScore: 0..100 | null,                           // null = no verdict
//     findings: [
//       { severity: 'critical'|'high'|'medium'|'low',
//         rule: 'large-diff',           // stable rule id, for tests and UI
//         file: 'src/auth.js',          // evidence: file path
//         line: 1,                      // evidence: line number (>= 1)
//         message: '...' }              // human-readable, no secrets inside
//     ],
//     summary: { filesChanged, linesAdded, linesRemoved, largestFiles },
//     partial: false | true,            // true: some file(s) were only partly scanned
//     truncatedFiles: [                 // one entry per truncated file, else []
//       { path, scannedLines, totalLines, firstUnscannedLine }
//     ],
//     note: '...'                      // only present when verdict is null
//   }

// ---------------------------------------------------------------------------
// Scoring. Weights are deliberately simple and documented here so a reviewer
// can sanity-check them at a glance. The score is informational: the verdict
// is decided by the worst severity present, with two safety nets (a very high
// score from many medium findings, or a review that could not scan
// everything, still forces "Needs work").
// ---------------------------------------------------------------------------
export const SEVERITY_WEIGHTS = {
  critical: 40,
  high: 20,
  medium: 8,
  low: 3,
};

// A diff is "large" above this many changed lines (added + removed), and
// "very large" above the higher threshold. Both numbers are judgement calls
// for a small team: 400 lines is already hard to review carefully in one
// sitting, and 1000 lines is almost never reviewed line by line.
export const LARGE_DIFF_LINES = 400;
export const VERY_LARGE_DIFF_LINES = 1000;

// A lockfile diff bigger than this is worth a closer look on its own: a
// routine dependency bump is small, a 500-line lockfile change usually means
// a major version jump or a vendored dependency.
export const LARGE_LOCKFILE_LINES = 500;

// Guard rail: at most this many added lines per file are inspected for
// secret-like strings. A file with more is cut at this line and reported as
// partially scanned (`partial: true`, a `file-truncated` finding), and the
// verdict can never be "Ready" — the unscanned lines are unknown, not clean.
// The number sits above VERY_LARGE_DIFF_LINES on purpose: a file this size
// already makes the diff "very large", so the cut bounds the work and says
// what was not read; it never turns a clean review into a failing one.
export const MAX_ADDED_LINES_PER_FILE = 2000;

// Severity order, used to sort findings worst-first.
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 };

// ---------------------------------------------------------------------------
// File classification helpers.
// A "test file" is any file whose path or name marks it as a test. The list
// is intentionally broad (JS/TS, Python, Go, Java, Ruby) because a Bitbucket
// repo can hold any of them, and a missed test file would cause a false
// "missing tests" finding.
// ---------------------------------------------------------------------------
const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__', 'spec', 'e2e']);
const TEST_FILE_PATTERNS = [
  /\.test\.[a-z]+$/i, // foo.test.js, foo.test.ts
  /\.spec\.[a-z]+$/i, // foo.spec.js
  /^test_[^/]+\.py$/i, // test_foo.py (also matches test_foo.py at any depth
  // because the path is checked segment by segment below)
  /_test\.go$/i, // foo_test.go
  /_test\.[a-z]+$/i, // foo_test.rb, foo_test.py
];

// Camel-case test class names: FooTest.java, FooTest.kt, FooTests.swift,
// FooTest.cs, FooTest.php, FooSpec.scala. The marker is matched on the
// original case on purpose — it must be the capitalised word "Test",
// "Tests", "Spec" or "Specs", so an ordinary name such as "Contest.java"
// (lowercase "test" inside a word) is not a test file. The group holds the
// extension, which is checked against CODE_EXTENSIONS so a doc named
// "Test.md" is not treated as a test file either.
const TEST_CLASS_PATTERN = /(?:Test|Tests|Spec|Specs)(\.[A-Za-z0-9]+)$/;

const CODE_EXTENSIONS = [
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.py', '.go', '.java', '.rb', '.php', '.cs',
  '.rs', '.kt', '.swift', '.scala', '.c', '.cpp', '.h', '.hpp',
];

// A file counts as a "source file" when it is code (by extension) and is not
// itself a test file. Config, docs and assets are not source files: changing
// a README should not trigger "missing tests".
export function isTestFile(path) {
  const lower = path.toLowerCase();
  // Directory names are matched segment by segment, not as a '/test/'
  // substring: a repo-relative path such as 'test/helpers.js' has no leading
  // slash, and the same holds for 'tests/', 'spec/', 'e2e/'. Only directory
  // segments count, so a file named 'test' is not a test file by itself.
  const directories = lower.split('/').slice(0, -1);
  if (directories.some((segment) => TEST_DIR_NAMES.has(segment))) return true;
  // File-name patterns are checked against the last path segment only, so a
  // folder literally named "test_foo.py" cannot cause a false positive.
  const fileName = path.split('/').pop();
  if (TEST_FILE_PATTERNS.some((pattern) => pattern.test(fileName))) return true;
  const testClass = fileName.match(TEST_CLASS_PATTERN);
  return Boolean(testClass) && CODE_EXTENSIONS.includes(testClass[1].toLowerCase());
}

export function isSourceFile(path) {
  if (isTestFile(path)) return false;
  const lower = path.toLowerCase();
  return CODE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

// ---------------------------------------------------------------------------
// Risky-file patterns (heuristic (c)).
// Each entry is a named pattern with the severity to report when a changed
// file matches it. Matching is by path only — content is not inspected here.
// ---------------------------------------------------------------------------
const RISKY_FILE_RULES = [
  {
    rule: 'sensitive-filename',
    severity: 'high',
    // .env files, or any file whose name mentions secrets / credentials /
    // passwords, are the classic way a real secret gets committed by
    // accident. The file may be harmless (a template), so this is "high"
    // rather than "critical" — the secret-content check below is the one
    // that can go critical.
    pattern: /(^|\/)\.env(\.|$)|secret|credential|password/i,
    message: 'Filename suggests sensitive configuration — verify no real secret is committed in this file.',
  },
  {
    rule: 'auth-config',
    severity: 'medium',
    // Auth / OAuth / JWT *configuration* files: a wrong change here can
    // lock users out or weaken authentication for the whole app. The
    // pattern requires a config-ish word (config, settings, setup, ...)
    // after auth/oauth/jwt: a plain source file named auth.js is a normal
    // module, not a configuration file, and must NOT match.
    pattern: /(^|\/)(auth|oauth|jwt)[-_.]?(config|settings|setup|options|credentials|keys)[^/]*\.(js|ts|json|ya?ml|toml)$/i,
    message: 'Authentication configuration changed — double-check the auth flow still works as intended.',
  },
  {
    rule: 'db-migration',
    severity: 'medium',
    // Database migrations run once, in production, and are painful to roll
    // back. Any migration in a PR deserves a second pair of eyes.
    pattern: /migrations?\//i,
    message: 'Database migration changed — confirm it is reversible (or has a tested rollback) before merging.',
  },
  {
    rule: 'lockfile-changed',
    severity: 'low',
    // Lockfiles change on every dependency bump. Worth noting, not alarming
    // — unless the diff is huge (see LARGE_LOCKFILE_LINES), in which case
    // the severity is raised to medium by checkRiskyFiles below.
    pattern: /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Gemfile\.lock|composer\.lock)$/i,
    message: 'Dependency lockfile changed — confirm the dependency changes are intentional.',
  },
];

// ---------------------------------------------------------------------------
// Secret-like content patterns (heuristic (d)).
// Each entry names a pattern, the severity to report, and the message to
// show. The message NEVER includes the matched text: findings are shown in
// the PR panel and in Rovo answers, and echoing a secret there would spread
// it further.
//
// `valueGroup` is the capture group that holds the candidate secret VALUE
// (0 = the whole match). `valueFiltered` marks the rules whose value is
// checked against the placeholder list (isLikelyPlaceholder). The structural
// patterns — AWS key, private key, GitHub and Slack tokens — are never
// filtered: a value with the exact shape of a live credential is reported
// whatever words surround it, except for AWS's own documentation key (see
// isSuppressedSecretMatch).
// ---------------------------------------------------------------------------
const SECRET_PATTERNS = [
  {
    rule: 'possible-aws-key',
    severity: 'critical',
    // AWS access key IDs always start with AKIA and are 20 chars long.
    // This is a structural match, so it is reported as critical. The one
    // famous exception is AWS's own documentation example
    // (AKIAIOSFODNN7EXAMPLE) — skipped by exact value in
    // isSuppressedSecretMatch, never by the word "EXAMPLE" on the line.
    pattern: /AKIA[0-9A-Z]{16}/,
    valueGroup: 0,
    message: 'Possible AWS access key ID in an added line — rotate it if it is real, then remove it from the history.',
  },
  {
    rule: 'possible-private-key',
    severity: 'critical',
    // PEM-style private-key armor: PKCS#8 ("PRIVATE KEY"), encrypted PKCS#8
    // ("ENCRYPTED PRIVATE KEY", what `openssl genpkey -aes256` writes),
    // PKCS#1/DSA/EC ("RSA PRIVATE KEY"), OpenSSH, SSH2 and PGP
    // ("PGP PRIVATE KEY BLOCK"). The key type is matched as a run of
    // uppercase words rather than an alternation, because PGP's real marker
    // ends in " BLOCK" and a "PGP " alternative can never match it. Public
    // keys, certificates, PGP messages and PGP signatures carry no
    // "PRIVATE KEY" and are not reported.
    pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/,
    valueGroup: 0,
    message: 'Private key material in an added line — never commit private keys; rotate the key if it was ever real.',
  },
  {
    rule: 'possible-github-token',
    severity: 'critical',
    // GitHub personal access tokens (classic format) start with ghp_.
    pattern: /ghp_[A-Za-z0-9]{20,}/,
    valueGroup: 0,
    message: 'Possible GitHub personal access token in an added line — revoke it if it is real.',
  },
  {
    rule: 'possible-slack-token',
    severity: 'critical',
    pattern: /xox[baprs]-[A-Za-z0-9-]{10,}/,
    valueGroup: 0,
    message: 'Possible Slack token in an added line — revoke it if it is real.',
  },
  {
    rule: 'possible-secret-assignment',
    severity: 'high',
    // A named secret assigned a quoted value of 8+ characters, e.g.
    // password = "hunter2-hunter2". The value itself (capture group 2) is
    // what the placeholder check looks at — never the rest of the line.
    pattern: /(api[_-]?key|apikey|secret|password|passwd|pwd|token|client_secret)\s*[:=]\s*['"]([^'"]{8,})['"]/i,
    valueGroup: 2,
    valueFiltered: true,
    message: 'A secret-like value is assigned in an added line — move it to a secret store instead of the source.',
  },
  {
    rule: 'possible-bearer-token',
    severity: 'high',
    pattern: /Bearer\s+([A-Za-z0-9\-_.]{20,})/,
    valueGroup: 1,
    valueFiltered: true,
    message: 'Possible bearer token in an added line — check whether a live credential was pasted here.',
  },
  {
    rule: 'possible-secret-assignment-unquoted',
    severity: 'medium',
    // Same idea without quotes, needing a longer value to be worth flagging.
    // This is deliberately "medium": unquoted assignments are often
    // environment references (e.g. token = $TOKEN) or placeholders — both
    // are recognised on the VALUE by isLikelyPlaceholder.
    pattern: /(api[_-]?key|secret|token)\s*[:=]\s*([^\s'"]{16,})/i,
    valueGroup: 2,
    valueFiltered: true,
    message: 'Possible secret assigned without quotes — confirm this is not a live credential.',
  },
].map((secret) => ({
  ...secret,
  // checkSecretPatterns walks every match on a line with matchAll, which
  // needs the global flag. The pattern itself stays stateless (no `g`), so
  // .test() on it keeps behaving the same.
  patternGlobal: new RegExp(secret.pattern.source, `${secret.pattern.flags}g`),
}));

// AWS's own documentation access key id (the famous "EXAMPLE" key). Only
// this exact value is skipped by the AWS rule.
const AWS_DOC_EXAMPLE_KEY = 'AKIAIOSFODNN7EXAMPLE';

// ---------------------------------------------------------------------------
// Placeholder detection — runs on the candidate secret VALUE, never on the
// whole line.
//
// An earlier version lower-cased the WHOLE LINE and looked for markers as
// plain substrings. That skipped real secrets whenever an unrelated word
// happened to contain one ("latest" and "contest" contain "test", any
// HTML/JSX tag or `a < b` contains "<", and a trailing "// TODO" comment hid
// every assignment on that line), and it was a free evasion: appending
// "test" or "<" to a line switched the secret check off.
//
// A value is a placeholder, an example or a reference when:
//   - it is empty (nothing to report);
//   - it is masked ("***", "xxxxxxxx", "xxxx-xxxx-xxxx");
//   - it is a bracketed placeholder ("<token>", "<your-key-here>",
//     "{{ vault.secret }}", "{token}", "[token]");
//   - it is an environment / template reference ($TOKEN, ${TOKEN},
//     process.env.X, os.environ[...], getenv(...));
//   - or one of its tokens IS a placeholder word. Tokens are the maximal
//     runs of letters and digits, so only a whole token counts: the
//     "example" in "example-password-123" is a placeholder word, the "test"
//     inside "latest" or "contest" is not.
// ---------------------------------------------------------------------------
const PLACEHOLDER_TOKENS = new Set([
  'example', 'placeholder', 'changeme', 'your', 'test', 'dummy', 'fake', 'todo',
]);
// Masked values (checked against the lower-cased value).
const MASKED_VALUE_PATTERN = /^(?:\*{3,}|[x\W_]*x{3,}[x\W_]*)$/;
// Bracketed placeholders (checked against the lower-cased value).
const BRACKETED_PLACEHOLDER_PATTERN = /<[^<>]*>|\{\{[^{}]*\}\}|\{[a-z_][a-z0-9_]*\}|\[[a-z_][a-z0-9_]*\]/;
// Environment / template references — the safe way to name a secret in
// source. This is the same expression the unquoted rule has always used,
// now applied to the value of every filtered rule.
const ENV_REFERENCE_PATTERN = /(process\.env|os\.environ|getenv\s*\(|\$[A-Z_{]|env\[)/;

// Is this VALUE a placeholder / example / reference rather than a live
// secret? Exported so the rule can be unit-tested on its own.
export function isLikelyPlaceholder(value) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  if (text.length === 0) return true;
  const lower = text.toLowerCase();
  if (MASKED_VALUE_PATTERN.test(lower)) return true;
  if (BRACKETED_PLACEHOLDER_PATTERN.test(lower)) return true;
  if (ENV_REFERENCE_PATTERN.test(text)) return true;
  const tokens = lower.split(/[^a-z0-9]+/);
  return tokens.some((token) => PLACEHOLDER_TOKENS.has(token));
}

// Should this one match of a secret pattern be skipped? The decision is made
// on the matched value only. The structural rules are skipped for exactly
// one value: AWS's documentation key. The filtered rules are skipped when
// the value is a placeholder / example / reference.
function isSuppressedSecretMatch(secret, match) {
  const value = match[secret.valueGroup] || '';
  if (secret.rule === 'possible-aws-key' && value === AWS_DOC_EXAMPLE_KEY) return true;
  if (secret.valueFiltered && isLikelyPlaceholder(value)) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Diff summary (also used by the get-pr-diff-summary action).
// Pure computation over the diff object: no I/O, no guessing.
// ---------------------------------------------------------------------------
export function summarizeDiff(diff) {
  const files = (diff && Array.isArray(diff.files)) ? diff.files : [];
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const file of files) {
    linesAdded += file.linesAdded || 0;
    linesRemoved += file.linesRemoved || 0;
  }
  // Largest files first, top 3 — the panel shows these as "where the bulk
  // of this PR lives".
  const largestFiles = files
    .map((file) => ({
      path: file.path,
      linesAdded: file.linesAdded || 0,
      linesRemoved: file.linesRemoved || 0,
      linesChanged: (file.linesAdded || 0) + (file.linesRemoved || 0),
    }))
    .sort((a, b) => b.linesChanged - a.linesChanged)
    .slice(0, 3);
  return {
    filesChanged: files.length,
    linesAdded,
    linesRemoved,
    largestFiles,
  };
}

// ---------------------------------------------------------------------------
// Individual checks. Each returns an array of findings (possibly empty).
// They are exported so unit tests can exercise one heuristic at a time.
// ---------------------------------------------------------------------------

// (a) Diff size. Evidence is the largest changed file, line 1 — the file
// itself is real, and the message carries the totals.
export function checkDiffSize(summary) {
  const total = summary.linesAdded + summary.linesRemoved;
  if (total <= LARGE_DIFF_LINES || summary.largestFiles.length === 0) return [];
  const largest = summary.largestFiles[0];
  if (total > VERY_LARGE_DIFF_LINES) {
    return [{
      severity: 'high',
      rule: 'very-large-diff',
      file: largest.path,
      line: 1,
      message: `Very large diff: ${total} lines changed across ${summary.filesChanged} files — split this PR so reviewers can actually read it.`,
    }];
  }
  return [{
    severity: 'medium',
    rule: 'large-diff',
    file: largest.path,
    line: 1,
    message: `Large diff: ${total} lines changed across ${summary.filesChanged} files — consider splitting it, or call out the risky parts for reviewers.`,
  }];
}

// (b) Missing tests. One finding per PR (not per file): the point is the
// PR as a whole has no test coverage, and one finding says that clearly.
// Evidence is the first changed source file, line 1.
export function checkMissingTests(files) {
  const sourceFiles = files.filter((file) => isSourceFile(file.path));
  if (sourceFiles.length === 0) return [];
  const hasTestChange = files.some((file) => isTestFile(file.path));
  if (hasTestChange) return [];
  return [{
    severity: 'high',
    rule: 'missing-tests',
    file: sourceFiles[0].path,
    line: 1,
    message: `${sourceFiles.length} source file(s) changed but no test file changed in this PR — add tests, or explain why none are needed.`,
  }];
}

// (c) Risky files. One finding per matching file, attached to that file.
export function checkRiskyFiles(files) {
  const findings = [];
  for (const file of files) {
    const changed = (file.linesAdded || 0) + (file.linesRemoved || 0);
    for (const risky of RISKY_FILE_RULES) {
      if (!risky.pattern.test(file.path)) continue;
      let severity = risky.severity;
      let message = risky.message;
      // A huge lockfile diff is a bigger deal than a routine bump.
      if (risky.rule === 'lockfile-changed' && changed > LARGE_LOCKFILE_LINES) {
        severity = 'medium';
        message = `Large lockfile change (${changed} lines) — confirm the dependency changes are intentional and check for major version jumps.`;
      }
      findings.push({
        severity,
        rule: risky.rule,
        file: file.path,
        line: 1,
        message,
      });
    }
  }
  return findings;
}

// (d) Secret-like strings in added lines. One finding per (line, pattern)
// match, attached to the exact file and line. The matched value is never
// copied into the message, and whether a match counts is decided on the
// matched VALUE alone (isSuppressedSecretMatch) — never on the other words
// of the line.
export function checkSecretPatterns(files) {
  const findings = [];
  for (const file of files) {
    const addedLines = Array.isArray(file.addedLines) ? file.addedLines : [];
    for (const added of addedLines) {
      const content = String((added && added.content) || '');
      for (const secret of SECRET_PATTERNS) {
        // Every match on the line is examined: a line such as
        // `password = "example"; api_key = "…"` holds both a placeholder
        // and a real value, and the first must not hide the second. The
        // finding is raised once per (line, pattern).
        let flagged = false;
        for (const match of content.matchAll(secret.patternGlobal)) {
          if (isSuppressedSecretMatch(secret, match)) continue;
          flagged = true;
          break;
        }
        if (!flagged) continue;
        findings.push({
          severity: secret.severity,
          rule: secret.rule,
          file: file.path,
          line: added.line,
          message: secret.message,
        });
      }
    }
  }
  return findings;
}

// (e) Linked-issue guard. Runs only when the PR actually changes files:
// with no files there is nothing to attach the finding to, and an empty PR
// gets no review at all (see runReview). Evidence is the first changed
// file, line 1; the issue key is named in the message, which is the
// reference to the work item.
//
// What this guard can and cannot do (Forge platform limitation, ECO-223):
// a Forge Bitbucket app cannot read Jira at all, so the only issue keys we
// ever know are the ones extracted from the PR's own metadata (branch,
// title, description — see extractLinkedIssues). A PR with no key at all
// is "high": there is no traceable work item. A PR with a key gets a
// single "low" finding saying the status is unverified — the key is real
// evidence, but the status must be checked by a human. The engine NEVER
// claims an issue is "To Do", "Done", or anything else.
export function checkLinkedIssues(files, linkedIssues) {
  if (files.length === 0) return [];
  const issues = Array.isArray(linkedIssues) ? linkedIssues : [];
  const firstFile = files[0].path;
  if (issues.length === 0) {
    return [{
      severity: 'high',
      rule: 'no-linked-issue',
      file: firstFile,
      line: 1,
      message: 'No Jira issue key appears in the branch name, PR title, or PR description — link the issue this work belongs to, so reviewers can check it against the requirement.',
    }];
  }
  const keys = issues.map((issue) => issue.key).filter(Boolean).join(', ');
  return [{
    severity: 'low',
    rule: 'linked-issue-status-unverified',
    file: firstFile,
    line: 1,
    message: `Linked Jira issue key(s) found: ${keys}. The issue status cannot be verified — a Forge Bitbucket app cannot read Jira — so confirm the status yourself before merging.`,
  }];
}

// ---------------------------------------------------------------------------
// Guard rail: per-file truncation (used by runReview).
// ---------------------------------------------------------------------------
// Returns the files as the secret check may scan them — each with at most
// `maxLines` added lines — plus one record per file that was cut, so the
// review can say exactly what it did not read. Pure: the input is not
// mutated, and only addedLines is cut (every other check works on paths and
// counts, which are not affected).
export function limitDiffFiles(files, maxLines = MAX_ADDED_LINES_PER_FILE) {
  const scannable = [];
  const truncatedFiles = [];
  for (const file of files) {
    const addedLines = (file && Array.isArray(file.addedLines)) ? file.addedLines : [];
    if (addedLines.length <= maxLines) {
      scannable.push(file);
      continue;
    }
    scannable.push({ ...file, addedLines: addedLines.slice(0, maxLines) });
    // Evidence for the finding: the first line that was NOT checked.
    const next = addedLines[maxLines];
    const firstUnscannedLine = (next && Number.isInteger(next.line) && next.line >= 1)
      ? next.line
      : maxLines + 1;
    truncatedFiles.push({
      path: file.path,
      scannedLines: maxLines,
      totalLines: addedLines.length,
      firstUnscannedLine,
    });
  }
  return { files: scannable, truncatedFiles };
}

// The finding raised for a truncated file. Medium, not higher: a file this
// size already triggers the "very large diff" finding, and the point of this
// one is to say precisely which lines nobody looked at.
function truncationFinding(truncated) {
  const unscanned = truncated.totalLines - truncated.scannedLines;
  return {
    severity: 'medium',
    rule: 'file-truncated',
    file: truncated.path,
    line: truncated.firstUnscannedLine,
    message: `Only the first ${truncated.scannedLines} of ${truncated.totalLines} added lines were checked for secret-like strings — the remaining ${unscanned} line(s), from line ${truncated.firstUnscannedLine} on, are unscanned. Check them by hand.`,
  };
}

// ---------------------------------------------------------------------------
// Jira issue key extraction (used by the linked-issue guard and by the
// get-linked-jira-issues action).
// ---------------------------------------------------------------------------

// A Jira issue key is a project key (2-10 uppercase letters/digits,
// starting with a letter) + '-' + a number, e.g. PROJ-123, ABC-9. The
// pattern is matched case-insensitively and the result is upper-cased,
// because branch names are often lowercase (feature/proj-123-login).
// Known non-issue lookalikes are excluded by their project-key prefix:
// "UTF-8" is an encoding, "SHA-256" a digest, "CVE-2021" (of
// CVE-2021-44228) and "RFC-2119" security and standards identifiers. The
// list is kept deliberately short: every prefix in it can also hide a real
// project key, so only identifiers that show up in ordinary PR text go in.
const ISSUE_KEY_PATTERN = /\b[A-Z][A-Z0-9]{1,9}-\d+\b/gi;
const NOT_ISSUE_KEY_PREFIXES = new Set(['UTF', 'SHA', 'CVE', 'RFC']);

export function extractIssueKeys(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const found = [];
  for (const match of text.matchAll(ISSUE_KEY_PATTERN)) {
    const key = match[0].toUpperCase();
    // The prefix is everything before the last '-' ("CVE-2021-44228" is
    // matched as "CVE-2021", so its prefix is still "CVE").
    const prefix = key.slice(0, key.lastIndexOf('-'));
    if (NOT_ISSUE_KEY_PREFIXES.has(prefix)) continue;
    if (!found.includes(key)) found.push(key);
  }
  return found;
}

// Extract issue keys from the PR's own metadata, in the order the sources
// are listed (branch first — it is the most conventional place for a key).
// Returns [{ key, status: 'unknown', source }] — status is always
// 'unknown', never guessed (see checkLinkedIssues).
export function extractLinkedIssues(prMeta) {
  const meta = (prMeta && typeof prMeta === 'object') ? prMeta : {};
  const sources = [
    ['branch', meta.branch],
    ['title', meta.title],
    ['description', meta.description],
  ];
  const issues = [];
  const seen = new Set();
  for (const [source, text] of sources) {
    for (const key of extractIssueKeys(text)) {
      if (seen.has(key)) continue;
      seen.add(key);
      issues.push({ key, status: 'unknown', source });
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Scoring + verdict.
// ---------------------------------------------------------------------------
export function scoreFindings(findings) {
  let score = 0;
  for (const finding of findings) {
    score += SEVERITY_WEIGHTS[finding.severity] || 0;
  }
  return Math.min(100, score);
}

// `options.partial` (optional) says the review could not scan everything.
// Such a review is never "Ready": the unscanned part is unknown, not clean,
// so a human has to look at it.
export function decideVerdict(findings, riskScore, options = {}) {
  const severities = new Set(findings.map((finding) => finding.severity));
  if (severities.has('critical')) return 'Blocked';
  if (severities.has('high')) return 'Needs work';
  if (options.partial === true) return 'Needs work';
  // Safety net: many medium findings add up to a PR that still needs a
  // human to look at it, even without a single high-severity item.
  if (riskScore >= 70) return 'Needs work';
  return 'Ready';
}

// Findings are presented worst-first, then by file, then by line, so the
// most important thing is always at the top of the panel.
function sortFindings(findings) {
  return [...findings].sort((a, b) => {
    const bySeverity = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (bySeverity !== 0) return bySeverity;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });
}

// Collapses findings that are identical in everything a reader sees
// (severity, rule, file, line, message). Today's rules never produce such
// twins; this keeps that true for future rules and for a diff that lists
// the same path twice. Order is preserved, so the first (worst-placed) one
// wins. Exported so the dedupe can be unit-tested on its own.
export function dedupeFindings(findings) {
  const seen = new Set();
  const unique = [];
  for (const finding of findings) {
    const key = JSON.stringify([
      finding.severity, finding.rule, finding.file, finding.line, finding.message,
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(finding);
  }
  return unique;
}

// ---------------------------------------------------------------------------
// Main entry point: run the whole review over a diff + linked issues.
// ---------------------------------------------------------------------------
export function runReview(diff, linkedIssues) {
  const files = (diff && Array.isArray(diff.files)) ? diff.files : [];
  const summary = summarizeDiff(diff);

  // Guard rail: an empty diff gets NO verdict. There is nothing to review,
  // and "Ready" would be a verdict made out of absent data — and a "Ready"
  // comment for it would also have blocked every later re-review.
  if (files.length === 0) {
    return {
      verdict: null,
      riskScore: null,
      findings: [],
      summary,
      partial: false,
      truncatedFiles: [],
      note: 'No verdict: this pull request changes no files, so there was nothing to review.',
    };
  }

  const { files: scannableFiles, truncatedFiles } = limitDiffFiles(files);
  const findings = dedupeFindings(sortFindings([
    ...checkDiffSize(summary),
    ...checkMissingTests(files),
    ...checkRiskyFiles(files),
    ...checkSecretPatterns(scannableFiles),
    ...checkLinkedIssues(files, linkedIssues),
    ...truncatedFiles.map(truncationFinding),
  ]));
  const riskScore = scoreFindings(findings);
  const partial = truncatedFiles.length > 0;
  return {
    verdict: decideVerdict(findings, riskScore, { partial }),
    riskScore,
    findings,
    summary,
    partial,
    truncatedFiles,
  };
}

// ---------------------------------------------------------------------------
// Honest entry point for the Forge handlers (resolver + actions).
// The handlers only have real data once M1 wires them to the Bitbucket API.
// Until then they must NOT pretend: if no diff was supplied, the result
// says so in a `note` field and returns empty findings with no verdict,
// instead of inventing a review. When a payload *does* carry
// { diff, linkedIssues } or { diff, prMeta } (used by tests and, later, by
// the fetch layer), the engine runs for real — issue keys come from prMeta
// (branch / title / description) when linkedIssues were not supplied
// directly.
// ---------------------------------------------------------------------------
export function reviewFromPayload(payload) {
  const input = (payload && typeof payload === 'object') ? payload : {};
  if (!input.diff || !Array.isArray(input.diff.files)) {
    return {
      verdict: null,
      riskScore: null,
      findings: [],
      summary: { filesChanged: 0, linesAdded: 0, linesRemoved: 0, largestFiles: [] },
      partial: false,
      truncatedFiles: [],
      note: 'TODO (M1): no PR data supplied — wire the Bitbucket fetch (.asUser()) and pass { diff, prMeta } or { diff, linkedIssues } to run the engine.',
    };
  }
  const linkedIssues = Array.isArray(input.linkedIssues)
    ? input.linkedIssues
    : extractLinkedIssues(input.prMeta);
  return runReview(input.diff, linkedIssues);
}

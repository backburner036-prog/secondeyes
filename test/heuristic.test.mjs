// SecondEyes — unit tests for the heuristic engine (src/heuristic.js).
// Runs with the Node built-in test runner, no extra framework:
//   npm test        (node --test test/)
//   node --test test/heuristic.test.mjs
//
// Conventions: every test builds its own tiny diff object (plain JS), so
// no test depends on another. Secret-like values used here are fake by
// construction (AKIAIOSFODNN7EXAMPLE is AWS's own documentation example;
// the rest are random strings that match a pattern shape, not real keys).
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  runReview,
  reviewFromPayload,
  summarizeDiff,
  checkDiffSize,
  checkMissingTests,
  checkRiskyFiles,
  checkSecretPatterns,
  checkLinkedIssues,
  extractIssueKeys,
  extractLinkedIssues,
  scoreFindings,
  decideVerdict,
  isTestFile,
  isSourceFile,
  LARGE_DIFF_LINES,
  VERY_LARGE_DIFF_LINES,
} from '../src/heuristic.js';

// Small helpers to build diffs without repeating the shape everywhere.
function file(path, linesAdded, linesRemoved = 0, addedLines = []) {
  return { path, linesAdded, linesRemoved, addedLines };
}

function line(no, content) {
  return { line: no, content };
}

// Every finding must carry evidence (a file and a line >= 1). This helper
// is used by the end-to-end tests so a future rule cannot silently break
// that invariant.
function assertAllFindingsHaveEvidence(findings) {
  assert.ok(findings.length > 0, 'expected at least one finding to check');
  for (const finding of findings) {
    assert.ok(typeof finding.file === 'string' && finding.file.length > 0,
      `finding ${finding.rule} has no file`);
    assert.ok(Number.isInteger(finding.line) && finding.line >= 1,
      `finding ${finding.rule} has no valid line`);
    assert.ok(['critical', 'high', 'medium', 'low'].includes(finding.severity),
      `finding ${finding.rule} has unknown severity ${finding.severity}`);
  }
}

describe('summarizeDiff', () => {
  it('totals lines and picks the largest files first', () => {
    const summary = summarizeDiff({
      files: [
        file('a.js', 10, 5),
        file('b.js', 300, 100),
        file('c.js', 50, 0),
        file('d.js', 5, 5),
      ],
    });
    assert.equal(summary.filesChanged, 4);
    assert.equal(summary.linesAdded, 365);
    assert.equal(summary.linesRemoved, 110);
    assert.deepEqual(
      summary.largestFiles.map((f) => f.path),
      ['b.js', 'c.js', 'a.js'],
    );
    assert.equal(summary.largestFiles[0].linesChanged, 400);
  });

  it('handles an empty diff', () => {
    assert.deepEqual(summarizeDiff({ files: [] }), {
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
      largestFiles: [],
    });
    assert.deepEqual(summarizeDiff({}), {
      filesChanged: 0,
      linesAdded: 0,
      linesRemoved: 0,
      largestFiles: [],
    });
  });
});

describe('file classification', () => {
  it('recognises test files across languages and layouts', () => {
    assert.equal(isTestFile('src/foo.test.js'), true);
    assert.equal(isTestFile('src/foo.spec.ts'), true);
    assert.equal(isTestFile('tests/test_auth.py'), true);
    assert.equal(isTestFile('test_foo.py'), true);
    assert.equal(isTestFile('pkg/foo_test.go'), true);
    assert.equal(isTestFile('src/__tests__/foo.js'), true);
    assert.equal(isTestFile('src/FooTest.java'), true);
    assert.equal(isTestFile('src/auth.js'), false);
    assert.equal(isTestFile('README.md'), false);
  });

  it('treats code files as source files and docs/config as not', () => {
    assert.equal(isSourceFile('src/auth.js'), true);
    assert.equal(isSourceFile('lib/main.py'), true);
    assert.equal(isSourceFile('src/auth.test.js'), false);
    assert.equal(isSourceFile('README.md'), false);
    assert.equal(isSourceFile('config.yaml'), false);
  });

  it('recognises a top-level test directory in repo-relative paths', () => {
    assert.equal(isTestFile('test/helpers.js'), true);
    assert.equal(isSourceFile('test/helpers.js'), false);
    assert.equal(isTestFile('tests/helpers.js'), true);
    assert.equal(isTestFile('test/unit/helpers.js'), true);
    assert.equal(isTestFile('spec/helpers.js'), true);
    assert.equal(isTestFile('e2e/login.js'), true);
  });

  it('does not treat a name that merely contains "test" as a test directory', () => {
    assert.equal(isTestFile('src/contest/helpers.js'), false);
    assert.equal(isTestFile('src/latest/helpers.js'), false);
    assert.equal(isTestFile('test.js'), false);
    assert.equal(isSourceFile('src/contest/helpers.js'), true);
  });

  it('recognises camel-case test class names in other languages', () => {
    assert.equal(isTestFile('src/FooTest.kt'), true);
    assert.equal(isTestFile('app/FooTests.swift'), true);
    assert.equal(isTestFile('src/FooTest.cs'), true);
    assert.equal(isTestFile('src/FooTest.php'), true);
    assert.equal(isTestFile('src/FooSpec.scala'), true);
    assert.equal(isTestFile('src/FooTest.java'), true);
    assert.equal(isSourceFile('src/FooTest.kt'), false);
    assert.equal(isSourceFile('src/FooSpec.scala'), false);
  });

  it('does not treat a lowercase "test" inside an ordinary word as a test class', () => {
    // The marker must be the capitalised camel-case word ("Test", "Tests",
    // "Spec", "Specs"); "Contest.java" ends in a lowercase "test".
    assert.equal(isTestFile('src/Contest.java'), false);
    assert.equal(isSourceFile('src/Contest.java'), true);
    assert.equal(isTestFile('src/Contest.kt'), false);
    assert.equal(isTestFile('src/latest.php'), false);
    // ... and the suffix only counts on a code file, not on a doc.
    assert.equal(isTestFile('docs/Test.md'), false);
  });
});

describe('checkDiffSize (a)', () => {
  it('stays quiet for a small diff', () => {
    const summary = summarizeDiff({ files: [file('a.js', 100, 0)] });
    assert.deepEqual(checkDiffSize(summary), []);
  });

  it('warns (medium) above 400 lines', () => {
    const summary = summarizeDiff({ files: [file('a.js', LARGE_DIFF_LINES + 50, 0)] });
    const findings = checkDiffSize(summary);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'medium');
    assert.equal(findings[0].rule, 'large-diff');
    assert.equal(findings[0].file, 'a.js');
    assert.ok(findings[0].message.includes('450'));
  });

  it('escalates (high) above 1000 lines', () => {
    const summary = summarizeDiff({ files: [file('a.js', VERY_LARGE_DIFF_LINES + 200, 0)] });
    const findings = checkDiffSize(summary);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'very-large-diff');
  });

  it('says nothing for an empty diff', () => {
    assert.deepEqual(checkDiffSize(summarizeDiff({ files: [] })), []);
  });
});

describe('checkMissingTests (b)', () => {
  it('flags source changes with no test changes', () => {
    const findings = checkMissingTests([file('src/auth.js', 50)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'missing-tests');
  });

  it('stays quiet when a test file changed too', () => {
    const findings = checkMissingTests([
      file('src/auth.js', 50),
      file('src/auth.test.js', 20),
    ]);
    assert.deepEqual(findings, []);
  });

  it('stays quiet when the test change is under a top-level test directory', () => {
    const findings = checkMissingTests([
      file('src/auth.js', 50),
      file('test/helpers.js', 20),
    ]);
    assert.deepEqual(findings, []);
  });

  it('counts a test class in another language as a test change', () => {
    // These names used to be classified as source files, so a PR that did
    // ship tests was still flagged with the false "missing tests" finding.
    for (const testPath of [
      'src/FooTest.kt', 'app/FooTests.swift', 'src/FooTest.cs',
      'src/FooTest.php', 'src/FooSpec.scala',
    ]) {
      assert.deepEqual(
        checkMissingTests([file('src/auth.js', 50), file(testPath, 20)]),
        [],
        `${testPath} must count as a test file`,
      );
    }
  });

  it('still flags a PR whose only test-like name is Contest.java', () => {
    const findings = checkMissingTests([file('src/Contest.java', 50)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, 'missing-tests');
    assert.equal(findings[0].file, 'src/Contest.java');
  });

  it('stays quiet when only docs changed', () => {
    assert.deepEqual(checkMissingTests([file('README.md', 30)]), []);
  });
});

describe('checkRiskyFiles (c)', () => {
  it('flags .env and secret-named files as high', () => {
    const findings = checkRiskyFiles([file('.env.production', 3)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'sensitive-filename');
    assert.equal(findings[0].file, '.env.production');
    assert.equal(findings[0].line, 1);
  });

  it('flags migrations as medium', () => {
    const findings = checkRiskyFiles([file('db/migrations/001_add_users.sql', 40)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'medium');
    assert.equal(findings[0].rule, 'db-migration');
  });

  it('flags auth config as medium', () => {
    const findings = checkRiskyFiles([file('src/auth.config.js', 10)]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'medium');
    assert.equal(findings[0].rule, 'auth-config');
  });

  it('does NOT flag a plain auth module (auth.js is not a config file)', () => {
    assert.deepEqual(checkRiskyFiles([file('src/auth.js', 40)]), []);
    assert.deepEqual(checkRiskyFiles([file('src/auth.test.js', 25)]), []);
  });

  it('flags a small lockfile change as low, a huge one as medium', () => {
    const small = checkRiskyFiles([file('package-lock.json', 40)]);
    assert.equal(small.length, 1);
    assert.equal(small[0].severity, 'low');
    const huge = checkRiskyFiles([file('package-lock.json', 600)]);
    assert.equal(huge.length, 1);
    assert.equal(huge[0].severity, 'medium');
  });

  it('says nothing about an ordinary source file', () => {
    assert.deepEqual(checkRiskyFiles([file('src/utils.js', 20)]), []);
  });
});

describe('checkSecretPatterns (d)', () => {
  it('flags an AWS access key as critical, with the exact line', () => {
    const findings = checkSecretPatterns([
      file('src/config.js', 2, 0, [
        line(5, 'const key = "AKIAZZZZZZZZZZZZZZZZ";'),
      ]),
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'critical');
    assert.equal(findings[0].rule, 'possible-aws-key');
    assert.equal(findings[0].file, 'src/config.js');
    assert.equal(findings[0].line, 5);
    // The finding must never echo the secret itself.
    assert.ok(!findings[0].message.includes('AKIAZZZZZZZZZZZZZZZZ'));
  });

  it('ignores the AWS documentation example key', () => {
    const findings = checkSecretPatterns([
      file('docs/example.md', 1, 0, [
        line(2, 'Example: AKIAIOSFODNN7EXAMPLE'),
      ]),
    ]);
    assert.deepEqual(findings, []);
  });

  it('flags a private key block as critical', () => {
    const findings = checkSecretPatterns([
      file('keys/id_rsa', 1, 0, [line(1, '-----BEGIN RSA PRIVATE KEY-----')]),
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'critical');
    assert.equal(findings[0].rule, 'possible-private-key');
  });

  it('flags every real private-key marker, including encrypted and PGP blocks', () => {
    // The armor lines below are the ones `openssl`, `ssh-keygen` and
    // `gpg --export-secret-keys` actually write; no key material follows.
    const findings = checkSecretPatterns([
      file('keys/id_pkcs8.pem', 4, 0, [
        line(1, '-----BEGIN PRIVATE KEY-----'),
        line(2, '-----BEGIN ENCRYPTED PRIVATE KEY-----'),
        line(3, '-----BEGIN SSH2 ENCRYPTED PRIVATE KEY-----'),
        line(4, '-----BEGIN PGP PRIVATE KEY BLOCK-----'),
      ]),
    ]);
    assert.deepEqual(findings.map((finding) => [finding.line, finding.rule, finding.severity]), [
      [1, 'possible-private-key', 'critical'],
      [2, 'possible-private-key', 'critical'],
      [3, 'possible-private-key', 'critical'],
      [4, 'possible-private-key', 'critical'],
    ]);
  });

  it('does not flag public keys, certificates, PGP messages or PGP signatures', () => {
    const findings = checkSecretPatterns([
      file('docs/keys.md', 5, 0, [
        line(1, '-----BEGIN PUBLIC KEY-----'),
        line(2, '-----BEGIN CERTIFICATE-----'),
        line(3, '-----BEGIN SSH2 PUBLIC KEY-----'),
        line(4, '-----BEGIN PGP MESSAGE-----'),
        line(5, '-----BEGIN PGP SIGNATURE-----'),
      ]),
    ]);
    assert.deepEqual(findings, []);
  });

  it('flags GitHub and Slack tokens as critical', () => {
    const findings = checkSecretPatterns([
      file('src/ci.js', 2, 0, [
        line(3, 'const gh = "ghp_abcdefghij0123456789";'),
        line(9, 'const slack = "xoxb-1234567890-abcdefghij";'),
      ]),
    ]);
    assert.equal(findings.length, 2);
    assert.deepEqual(
      findings.map((f) => f.rule).sort(),
      ['possible-github-token', 'possible-slack-token'],
    );
  });

  it('flags a quoted password assignment as high', () => {
    const findings = checkSecretPatterns([
      file('src/login.js', 1, 0, [line(7, '  password = "hunter2-hunter2"')]),
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'possible-secret-assignment');
  });

  it('ignores placeholder values such as "example" and "changeme"', () => {
    const findings = checkSecretPatterns([
      file('src/login.js', 2, 0, [
        line(7, '  password = "example-password-123"'),
        line(8, '  api_key = "changeme-please-12345"'),
      ]),
    ]);
    assert.deepEqual(findings, []);
  });

  it('flags a bearer token as high', () => {
    const findings = checkSecretPatterns([
      file('src/api.js', 1, 0, [
        line(4, '  Authorization: Bearer abcdefghij0123456789XYZ'),
      ]),
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'possible-bearer-token');
  });

  it('says nothing about ordinary code lines', () => {
    const findings = checkSecretPatterns([
      file('src/app.js', 3, 0, [
        line(1, 'const greeting = "hello world";'),
        line(2, 'const token = process.env.API_TOKEN;'),
        line(3, '// TODO: rotate the key next sprint'),
      ]),
    ]);
    assert.deepEqual(findings, []);
  });
});

describe('checkLinkedIssues (e)', () => {
  const files = [file('src/auth.js', 20)];

  it('flags a PR with no linked issue as high', () => {
    const findings = checkLinkedIssues(files, []);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'high');
    assert.equal(findings[0].rule, 'no-linked-issue');
    assert.equal(findings[0].file, 'src/auth.js');
  });

  it('reports a linked key as low with unverified status — never claims To Do / Done', () => {
    const findings = checkLinkedIssues(files, [
      { key: 'PROJ-1', status: 'unknown', source: 'branch' },
    ]);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].severity, 'low');
    assert.equal(findings[0].rule, 'linked-issue-status-unverified');
    assert.ok(findings[0].message.includes('PROJ-1'));
    assert.ok(findings[0].message.includes('cannot be verified'));
  });

  it('names every key in one finding when several issues are linked', () => {
    const findings = checkLinkedIssues(files, [
      { key: 'PROJ-1', status: 'unknown', source: 'branch' },
      { key: 'ABC-9', status: 'unknown', source: 'title' },
    ]);
    assert.equal(findings.length, 1);
    assert.ok(findings[0].message.includes('PROJ-1'));
    assert.ok(findings[0].message.includes('ABC-9'));
  });

  it('says nothing when there are no files to review', () => {
    assert.deepEqual(checkLinkedIssues([], []), []);
  });
});

describe('extractIssueKeys / extractLinkedIssues', () => {
  it('extracts keys from branch, title, and description, deduped', () => {
    assert.deepEqual(
      extractLinkedIssues({
        branch: 'feature/PROJ-123-add-login',
        title: 'PROJ-123: Add login (see ABC-9)',
        description: 'Closes PROJ-123. Related to ABC-9.',
      }),
      [
        { key: 'PROJ-123', status: 'unknown', source: 'branch' },
        { key: 'ABC-9', status: 'unknown', source: 'title' },
      ],
    );
  });

  it('upper-cases lowercase keys from branch names', () => {
    assert.deepEqual(extractIssueKeys('feature/proj-45-fix'), ['PROJ-45']);
  });

  it('returns an empty list when no key is present', () => {
    assert.deepEqual(extractIssueKeys('fix typo in readme'), []);
    assert.deepEqual(extractLinkedIssues({}), []);
    assert.deepEqual(extractLinkedIssues(null), []);
  });

  it('does not mistake UTF-8 for an issue key', () => {
    assert.deepEqual(extractIssueKeys('switch encoding to UTF-8'), []);
  });

  it('does not mistake hash, CVE, and RFC identifiers for issue keys', () => {
    assert.deepEqual(extractIssueKeys('hash with SHA-256 instead of SHA-1'), []);
    assert.deepEqual(extractIssueKeys('patches CVE-2021-44228'), []);
    assert.deepEqual(extractIssueKeys('follows RFC-2119 wording'), []);
  });

  it('still extracts a real issue key from text full of lookalikes', () => {
    assert.deepEqual(
      extractIssueKeys('ABC-123: harden digests (SHA-256, CVE-2021-44228, RFC-2119)'),
      ['ABC-123'],
    );
  });

  it('accepts the prMeta shape used by the handlers', () => {
    const result = reviewFromPayload({
      diff: { files: [file('src/auth.js', 10)] },
      prMeta: {
        branch: 'feature/PROJ-1-login',
        title: 'Add login',
        description: '',
      },
    });
    // missing-tests (high) + status-unverified (low); no no-linked-issue.
    assert.equal(result.verdict, 'Needs work');
    assert.ok(result.findings.some((f) => f.rule === 'missing-tests'));
    assert.ok(result.findings.some((f) => f.rule === 'linked-issue-status-unverified'));
    assert.ok(!result.findings.some((f) => f.rule === 'no-linked-issue'));
  });
});

describe('scoreFindings + decideVerdict', () => {
  it('weights severities and caps the score at 100', () => {
    assert.equal(scoreFindings([{ severity: 'critical' }]), 40);
    assert.equal(scoreFindings([{ severity: 'high' }]), 20);
    assert.equal(scoreFindings([{ severity: 'medium' }]), 8);
    assert.equal(scoreFindings([{ severity: 'low' }]), 3);
    assert.equal(
      scoreFindings([
        { severity: 'critical' }, { severity: 'critical' }, { severity: 'critical' },
      ]),
      100, // 120 capped at 100
    );
  });

  it('maps worst severity to verdict, with the high-score safety net', () => {
    assert.equal(decideVerdict([{ severity: 'critical' }], 40), 'Blocked');
    assert.equal(decideVerdict([{ severity: 'high' }], 20), 'Needs work');
    assert.equal(decideVerdict([{ severity: 'medium' }], 8), 'Ready');
    assert.equal(decideVerdict([], 0), 'Ready');
    // Nine mediums (72 points) with no high: still needs a human look.
    const manyMediums = Array.from({ length: 9 }, () => ({ severity: 'medium' }));
    assert.equal(decideVerdict(manyMediums, 72), 'Needs work');
  });
});

describe('runReview end to end', () => {
  it('a small PR with tests and a linked issue is Ready — with a low note that the issue status is unverified', () => {
    const result = runReview(
      {
        files: [
          file('src/auth.js', 40, 5, [line(10, 'export function login() {')]),
          file('src/auth.test.js', 25),
        ],
      },
      [{ key: 'PROJ-7', status: 'unknown', source: 'branch' }],
    );
    assert.equal(result.verdict, 'Ready');
    // One low finding: the key is there, but its status cannot be verified.
    assert.equal(result.riskScore, 3);
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].rule, 'linked-issue-status-unverified');
    assert.equal(result.summary.filesChanged, 2);
  });

  it('a PR with a secret is Blocked and the secret never leaks into output', () => {
    const secret = 'AKIAZZZZZZZZZZZZZZZZ';
    const result = runReview(
      {
        files: [
          file('src/config.js', 10, 0, [
            line(3, `const key = "${secret}";`),
          ]),
        ],
      },
      [{ key: 'PROJ-9', summary: 'Config', status: 'Done' }],
    );
    assert.equal(result.verdict, 'Blocked');
    assert.ok(result.riskScore >= 40);
    assert.ok(result.findings.some((f) => f.rule === 'possible-aws-key'));
    assert.ok(!JSON.stringify(result).includes(secret),
      'review output must not contain the secret value');
    assertAllFindingsHaveEvidence(result.findings);
  });

  it('a committed PGP or encrypted private key blocks the PR instead of passing as Ready', () => {
    // Tests and a linked issue are present, so before the pattern fix the
    // only finding was the low "status unverified" note and the verdict was
    // "Ready" — for a PR that commits a private key.
    const result = runReview(
      {
        files: [
          file('src/sign.js', 4, 0, [line(1, 'export function sign() {}')]),
          file('src/sign.test.js', 20),
          file('keys/private.asc', 1, 0, [line(1, '-----BEGIN PGP PRIVATE KEY BLOCK-----')]),
        ],
      },
      [{ key: 'PROJ-4', status: 'unknown', source: 'branch' }],
    );
    assert.equal(result.verdict, 'Blocked');
    const finding = result.findings.find((item) => item.rule === 'possible-private-key');
    assert.ok(finding, 'the PGP private key must be reported');
    assert.equal(finding.severity, 'critical');
    assert.equal(finding.file, 'keys/private.asc');
    assert.equal(finding.line, 1);
    assertAllFindingsHaveEvidence(result.findings);
  });

  it('a large PR with no tests and no linked issue is Needs work, worst first', () => {
    const result = runReview(
      {
        files: [
          file('src/big.js', 500, 100),
          file('src/other.js', 50, 0),
        ],
      },
      [],
    );
    assert.equal(result.verdict, 'Needs work');
    // high findings (missing tests, no linked issue) come before medium (large diff)
    assert.equal(result.findings[0].severity, 'high');
    assert.ok(result.findings.some((f) => f.rule === 'large-diff'));
    assert.ok(result.findings.some((f) => f.rule === 'missing-tests'));
    assert.ok(result.findings.some((f) => f.rule === 'no-linked-issue'));
    assertAllFindingsHaveEvidence(result.findings);
  });

  it('an empty PR returns an empty, honest result — NO verdict, never "Ready"', () => {
    const result = runReview({ files: [] }, []);
    assert.equal(result.verdict, null);
    assert.equal(result.riskScore, null);
    assert.deepEqual(result.findings, []);
    assert.equal(result.partial, false);
    assert.deepEqual(result.truncatedFiles, []);
    assert.ok(result.note);
  });
});

describe('reviewFromPayload (handler honesty)', () => {
  it('returns an empty result with a note when no PR data was supplied', () => {
    const result = reviewFromPayload({});
    assert.equal(result.verdict, null);
    assert.equal(result.riskScore, null);
    assert.deepEqual(result.findings, []);
    assert.ok(result.note.includes('TODO (M1)'));
  });

  it('runs the engine for real when a payload carries diff + issues', () => {
    const result = reviewFromPayload({
      diff: { files: [file('src/auth.js', 10)] },
      linkedIssues: [{ key: 'PROJ-1', status: 'unknown', source: 'branch' }],
    });
    // Two findings: source changed with no test (high), and the linked
    // issue key's status is unverified (low).
    assert.equal(result.verdict, 'Needs work');
    assert.equal(result.findings.length, 2);
    assert.ok(result.findings.some((f) => f.rule === 'missing-tests'));
    assert.ok(result.findings.some((f) => f.rule === 'linked-issue-status-unverified'));
  });
});

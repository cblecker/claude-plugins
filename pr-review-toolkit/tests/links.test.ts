import { expect, test } from 'claude-code/testing'
import { blobUrl, commitUrl, prUrl, threadUrl } from '../hooks/lib/links'

const SHA = 'a'.repeat(40)
const pr = { owner: 'o', repo: 'r.js', number: 7, headSha: SHA }

test('links are built from validated coordinates only', () => {
  const cases: [string, string | undefined, string | undefined][] = [
    ['pr', prUrl(pr), 'https://github.com/o/r.js/pull/7'],
    ['pr: bad owner', prUrl({ ...pr, owner: 'o/x' }), undefined],
    ['pr: no number', prUrl({ ...pr, number: 0 }), undefined],
    ['blob', blobUrl(pr, 'src/a.go', 12), `https://github.com/o/r.js/blob/${SHA}/src/a.go?plain=1#L12`],
    ['blob: encoded segments', blobUrl(pr, 'docs/a b#1.md'), `https://github.com/o/r.js/blob/${SHA}/docs/a%20b%231.md?plain=1`],
    ['blob: PR-wide', blobUrl(pr, 'PR'), undefined],
    ['blob: dot-dot', blobUrl(pr, 'a/../b.go', 1), undefined],
    ['blob: unencodable path', blobUrl(pr, 'a\uD800.go', 1), undefined],
    ['blob: too long', blobUrl(pr, 'a/'.repeat(1100) + 'b.go', 1), undefined],
    ['blob: short head', blobUrl({ ...pr, headSha: 'abc1234' }, 'a.go', 1), undefined],
    ['thread', threadUrl(pr, 4792723879), 'https://github.com/o/r.js/pull/7#discussion_r4792723879'],
    ['thread: no id', threadUrl(pr, undefined), undefined],
    ['thread: fractional id', threadUrl(pr, 1.5), undefined],
    ['commit', commitUrl(pr, 'abc1234'), 'https://github.com/o/r.js/commit/abc1234'],
    ['commit: not hex', commitUrl(pr, 'the parser fix'), undefined],
    ['commit: too short', commitUrl(pr, 'abc12'), undefined],
  ]
  for (const [name, got, want] of cases) expect([name, got]).toEqual([name, want])
})

import { expect, test } from 'claude-code/testing'
import { applyChecks, checkCandidate, quoteCheck, runChecks } from '../hooks/lib/checks'
import type { Io } from '../hooks/lib/io'
import { candidate, finding, HEAD, MB, runOf } from './fixtures'

const FILE = ['package x', '', 'func parse(s string) []string {', '\ttoks := split(s)', '\treturn toks[:len(toks)-1]', '}', '', 'func other() {}'].join('\n')

test('a quote at its line, or covering it, is ok', () => {
  expect(quoteCheck(FILE, 5, 'return toks[:len(toks)-1]')).toEqual({ quote: 'ok', line: 5 })
  expect(quoteCheck(FILE, 5, '  toks := split(s)\n  return toks[:len(toks)-1]  ')).toEqual({ quote: 'ok', line: 5 })
  // A quote of part of a long line still counts.
  expect(quoteCheck(FILE, 3, 'func parse(s string)')).toEqual({ quote: 'ok', line: 3 })
})

test('blank lines inside a quote match whether or not the file has them', () => {
  const quote = 'func parse(s string) []string {\n\n\ttoks := split(s)'
  const spaced = ['package x', '', 'func parse(s string) []string {', '', '\ttoks := split(s)', '}'].join('\n')
  expect(quoteCheck(spaced, 5, quote)).toEqual({ quote: 'ok', line: 5 })
  expect(quoteCheck(spaced, 5, 'func parse(s string) []string {\n\ttoks := split(s)')).toEqual({ quote: 'ok', line: 5 })
  expect(quoteCheck(FILE, 4, quote)).toEqual({ quote: 'ok', line: 4 })
  // The given line is the blank one inside the quoted span.
  expect(quoteCheck(spaced, 4, quote)).toEqual({ quote: 'ok', line: 4 })
  // More blank lines across the span than the window, given its last line, unique or not.
  const wide = ['func f() {', '', '', '', '', '', '', '\treturn g()', '}'].join('\n')
  expect(quoteCheck(wide, 8, 'func f() {\n\treturn g()')).toEqual({ quote: 'ok', line: 8 })
  expect(quoteCheck(wide + '\n' + wide, 8, 'func f() {\n\treturn g()')).toEqual({ quote: 'ok', line: 8 })
})

test('a line past any file ends the scan', () => {
  expect(quoteCheck(FILE, 1e20, 'return toks[:len(toks)-1]')).toEqual({ quote: 'moved', line: 5 })
})

test('a quote a few lines away, or once anywhere in the file, corrects the line', () => {
  expect(quoteCheck(FILE, 8, 'return toks[:len(toks)-1]')).toEqual({ quote: 'moved', line: 5 })
  expect(quoteCheck(FILE, 2, 'return toks[:len(toks)-1]', 1)).toEqual({ quote: 'moved', line: 5 })
})

test('a quote that is not in the file, or not once outside the window, is missing; no file is unread', () => {
  expect(quoteCheck(FILE, 5, 'return toks')).toEqual({ quote: 'ok', line: 5 })
  expect(quoteCheck(FILE, 5, 'return nil, err')).toEqual({ quote: 'missing', line: 5 })
  expect(quoteCheck(FILE + '\n' + FILE, 30, 'func other() {}', 1)).toEqual({ quote: 'missing', line: 30 })
  expect(quoteCheck(null, 5, 'return toks')).toEqual({ quote: 'unread', line: 5 })
})

test('the diff check tags a line outside the hunks; PR-wide findings are not checked', () => {
  const c = candidate('c1', 'code-reviewer', finding('t', 'important', 'a.go', 8, { quote: 'return toks[:len(toks)-1]' }))
  expect(checkCandidate(c, FILE, [[4, 6]])).toEqual({ check: { quote: 'moved', movedFrom: 8, inDiff: true }, line: 5 })
  expect(checkCandidate(c, FILE, [[7, 9]]).check.inDiff).toBe(false)
  expect(checkCandidate(c, FILE, null).check.inDiff).toBe(null)
  const wide = candidate('c2', 'code-reviewer', finding('t', 'important', 'PR', 1, { line: undefined, quote: undefined }))
  expect(checkCandidate(wide, null, null)).toEqual({ check: { quote: 'ok', inDiff: null } })
})

test('runChecks reads each path once at the head and its hunks over the pinned range', async () => {
  const seen: string[][] = []
  const io: Io = {
    run: async (argv) => {
      seen.push(argv)
      if ((argv[1] === 'show' && argv[2] === `${HEAD}:a.go`) || argv[2] === `${HEAD}:-config.yml`) return { exitCode: 0, stdout: FILE, stderr: '' }
      if (argv[1] === 'show' && argv[2] === `${HEAD}:gone.go`) return { exitCode: 128, stdout: '', stderr: "fatal: path 'gone.go' does not exist in 'aaaa'" }
      if (argv[1] === 'show') return { exitCode: 128, stdout: '', stderr: 'fatal: unable to read tree' }
      return { exitCode: 0, stdout: 'diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -3,2 +3,3 @@\n x\n+y\n x\n', stderr: '' }
    },
    mcp: async () => ({}),
    complete: async () => ({ isAnswered: false, text: '' }),
  }
  const cs = [
    candidate('c1', 'code-reviewer', finding('one', 'important', 'a.go', 5, { quote: 'return toks[:len(toks)-1]' })),
    candidate('c2', 'pr-test-analyzer', finding('two', 'important', 'a.go', 3, { quote: 'func parse(s string)' })),
    candidate('c3', 'code-reviewer', finding('three', 'important', 'gone.go', 1, { quote: 'whatever it said' })),
    candidate('c4', 'code-reviewer', finding('four', 'important', 'broken.go', 2, { quote: 'whatever it said' })),
    candidate('c5', 'code-reviewer', finding('five', 'important', '-config.yml', 3, { quote: 'func parse(s string)' })),
  ]
  const out = await runChecks(io, runOf(), cs)
  expect(out.c1).toEqual({ check: { quote: 'ok', inDiff: true }, line: 5 })
  expect(out.c2).toEqual({ check: { quote: 'ok', inDiff: true }, line: 3 })
  // A path the head does not have is not in the code; a read that fails otherwise is unread.
  expect(out.c3).toEqual({ check: { quote: 'missing', inDiff: null }, line: 1 })
  expect(out.c4).toEqual({ check: { quote: 'unread', inDiff: false }, line: 2 })
  // A root-level name starting with a dash is read like any other: it sits inside `<sha>:<path>`.
  expect(out.c5?.check.quote).toBe('ok')
  expect(seen.filter((a) => a[1] === 'show').map((a) => a[2])).toEqual([`${HEAD}:a.go`, `${HEAD}:gone.go`, `${HEAD}:broken.go`, `${HEAD}:-config.yml`])
  expect(seen.find((a) => a.includes('diff'))).toContain(`${MB}..${HEAD}`)
})

test("applyChecks writes results onto the run's candidates and leaves duplicates to grouping", () => {
  const run = runOf({
    candidates: {
      c1: candidate('c1', 'code-reviewer', finding('one', 'important', 'a.go', 8)),
      c2: candidate('c2', 'code-reviewer', finding('dup more severe', 'critical', 'a.go', 5)),
      c3: candidate('c3', 'pr-test-analyzer', finding('other lens', 'important', 'a.go', 5)),
    },
  })
  const out = applyChecks(run, {
    c1: { check: { quote: 'moved', movedFrom: 8, inDiff: true }, line: 5 },
    c2: { check: { quote: 'ok', inDiff: true }, line: 5 },
    c3: { check: { quote: 'ok', inDiff: true }, line: 5 },
    gone: { check: { quote: 'ok', inDiff: true }, line: 1 },
  })
  expect(Object.keys(out.candidates)).toEqual(['c1', 'c2', 'c3'])
  expect(out.candidates.c1).toMatchObject({ line: 5, check: { quote: 'moved', movedFrom: 8, inDiff: true } })
  expect(out.candidates.c2!.check).toEqual({ quote: 'ok', inDiff: true })
})

import { expect, test } from 'claude-code/testing'
import {
  dismissedUnchanged,
  MEMORY_CLAIM_MAX,
  MEMORY_MAX_FINDINGS,
  MEMORY_TITLE_MAX,
  memoryKey,
  quotePrefix,
  readMemory,
  rememberRun,
  staleKeys,
} from '../hooks/lib/memory'
import { buildBoard } from '../hooks/lib/board'
import type { PriorFinding, RunState } from '../hooks/lib/types'
import { candidate, finding, runOf } from './fixtures'

const prior = (over: Partial<PriorFinding> = {}): PriorFinding => ({
  id: 'm1',
  path: 'a.go',
  line: 3,
  quotePrefix: 'code for one',
  title: 'one',
  claim: 'c',
  severity: 'important',
  disposition: 'dismissed',
  headSha: 'c'.repeat(40),
  ...over,
})

const boardRun = (over: Partial<RunState> = {}): RunState => {
  const run = runOf({
    stage: 'board',
    candidates: {
      c1: { ...candidate('c1', 'code-reviewer', finding('one')), check: { quote: 'ok', inDiff: true } },
      c2: { ...candidate('c2', 'code-reviewer', finding('two', 'critical', 'b.go', 9)), check: { quote: 'ok', inDiff: true } },
    },
    groups: [
      {
        id: 'F1',
        members: ['c1'],
        challenge: 'done',
        priorId: 'm1',
        refutation: { verdict: 'survived', reasoning: 'r', severity: 'important', introducedByPr: 'yes' },
      },
      {
        id: 'F2',
        members: ['c2'],
        challenge: 'done',
        refutation: {
          verdict: 'refuted',
          reasoning: 'r',
          severity: 'critical',
          introducedByPr: 'yes',
          counterQuote: { path: 'b.go', line: 1, quote: 'guard(x)' },
          counterCheck: 'ok',
        },
      },
    ],
    ...over,
  })
  return { ...run, board: buildBoard(run, []) }
}

test('one key per PR, and a stored value read defensively', () => {
  expect(memoryKey({ owner: 'O', repo: 'R', number: 7 })).toBe('pr:o/r#7')
  expect(readMemory({ v: 1, touchedAt: 5, actedHead: 'h', findings: [prior(), { id: 'bad' }] })).toEqual({
    v: 1,
    touchedAt: 5,
    actedHead: 'h',
    findings: [prior()],
  })
  for (const bad of [null, 'x', { v: 2, findings: [] }, { v: 1 }]) expect(readMemory(bad)).toBe(null)
  // A severity or disposition that is not a string is dropped, even one that stringifies to a valid name.
  expect(readMemory({ v: 1, findings: [prior({ severity: ['important'] as never }), prior({ disposition: ['dismissed'] as never })] })!.findings).toEqual([])
  expect(quotePrefix('  if x {\n\treturn  \n')).toBe('if x { return')
})

test('a dismissal stands while the finding quotes the same code', () => {
  const run = boardRun({ prior: [prior()] })
  expect(dismissedUnchanged(run, run.groups[0]!)).toBe(true)
  const changed = boardRun({ prior: [prior({ quotePrefix: 'other code' })] })
  expect(dismissedUnchanged(changed, changed.groups[0]!)).toBe(false)
  const posted = boardRun({ prior: [prior({ disposition: 'posted' })] })
  expect(dismissedUnchanged(posted, posted.groups[0]!)).toBe(false)
})

test('the run is remembered: a matched finding updates its entry, a new one is added, what the person did is kept', () => {
  const run = boardRun({ prior: [prior({ disposition: 'parked' })], posted: ['F1'] })
  const mem = rememberRun({ v: 1, touchedAt: 1, findings: [prior({ disposition: 'parked' }), prior({ id: 'm2', title: 'unseen' })] }, run, 50)
  expect(mem.touchedAt).toBe(50)
  expect(mem.actedHead).toBe(run.pr.headSha)
  expect(mem.findings.map((f) => [f.id, f.title, f.disposition, f.verdict])).toEqual([
    ['m1', 'one', 'posted', 'survived'],
    ['m2', 'unseen', 'dismissed', undefined],
    ['m3', 'two', 'refuted', 'refuted'],
  ])
  expect(mem.findings[0]).toMatchObject({ path: 'a.go', line: 3, quotePrefix: 'code for one', headSha: run.pr.headSha, runId: 'r1', groupId: 'F1' })
})

test("a finding's title and claim are stored capped", () => {
  const run = boardRun()
  const long = { ...run, groups: run.groups.map((g) => ({ ...g, title: 't'.repeat(5000), claim: 'c'.repeat(50000) })) }
  const [f] = rememberRun(null, long, 1).findings
  expect([f!.title.length, f!.claim.length]).toEqual([MEMORY_TITLE_MAX, MEMORY_CLAIM_MAX])
})

test('a later write of the same run updates the entries it wrote, never adds them again', () => {
  const first = rememberRun(null, boardRun(), 1)
  const again = rememberRun(first, boardRun({ dismissed: ['F2'] }), 2)
  expect(again.findings.map((f) => [f.id, f.title, f.disposition])).toEqual([
    ['m1', 'one', 'parked'],
    ['m2', 'two', 'dismissed'],
  ])
})

test('a finding dismissed before stays dismissed while this run only parks it; no action keeps the old baseline', () => {
  const run = boardRun({ prior: [prior()] })
  const mem = rememberRun({ v: 1, touchedAt: 1, actedHead: 'old', findings: [prior()] }, run, 2)
  expect(mem.findings[0]!.disposition).toBe('dismissed')
  expect(mem.actedHead).toBe('old')
  expect(rememberRun(null, boardRun({ dismissed: ['F2'] }), 3).actedHead).toBe(runOf().pr.headSha)
  // Restored by the person, or quoting other code now: parked.
  const restored = boardRun({ prior: [prior()], placed: { F1: 'discussionOnly' } })
  expect(rememberRun({ v: 1, touchedAt: 1, findings: [prior()] }, restored, 2).findings[0]!.disposition).toBe('parked')
  const requoted = rememberRun({ v: 1, touchedAt: 1, findings: [prior({ quotePrefix: 'other code' })] }, run, 2)
  expect(requoted.findings[0]!.disposition).toBe('parked')
})

test('memory keeps the newest findings, parked ones dropped first', () => {
  const many = Array.from({ length: MEMORY_MAX_FINDINGS + 1 }, (_, i) => prior({ id: `m${i + 1}`, disposition: i === 5 ? 'parked' : 'dismissed' }))
  const mem = rememberRun({ v: 1, touchedAt: 1, findings: many }, boardRun({ groups: [] }), 2)
  expect(mem.findings.length).toBe(MEMORY_MAX_FINDINGS)
  expect(mem.findings.some((f) => f.id === 'm6')).toBe(false)
})

test('stale and unreadable PR memories are evicted; other keys are left alone', () => {
  const day = 24 * 3600 * 1000
  expect(
    staleKeys(
      [
        { key: 'pr:o/r#1', value: { v: 1, touchedAt: 0, findings: [] } },
        { key: 'pr:o/r#2', value: { v: 1, touchedAt: 80 * day, findings: [] } },
        { key: 'pr:o/r#3', value: 'junk' },
        { key: 'style', value: {} },
      ],
      100 * day,
    ),
  ).toEqual(['pr:o/r#1', 'pr:o/r#3'])
})

import { expect, test } from 'claude-code/testing'
import { ACCEPTED, applyFindings, applyRefutations, applyVerdicts, NOT_COLLECTING, UNKNOWN_AGENT } from '../hooks/lib/deposit'
import { MAX_FINDINGS, validateRefutations } from '../hooks/lib/validate'
import type { RunState } from '../hooks/lib/types'
import { candidate, finding, runOf, slot } from './fixtures'

const run = runOf({ slots: { 'lens:code-reviewer': slot(), verifier: slot({ role: 'verifier', lens: undefined, agentId: 'ag2' }) } })
const good = finding('Parser drops the last token', 'critical')

test('an accepted deposit mints candidate ids, keeps two positives, and closes the slot', () => {
  const out = applyFindings(run, 'ag1', {
    findings: [good, finding('Error is swallowed', 'important', 'PR', 0, { line: undefined, quote: undefined })],
    positiveObservations: ['a', 'b', 'c'],
  })
  expect(out.answer).toBe(ACCEPTED)
  expect(out.added).toEqual(['c1', 'c2'])
  expect(out.run!.candidates.c1).toEqual({ ...good, id: 'c1', lens: 'code-reviewer' })
  expect(out.run!.candidates.c2).toMatchObject({ path: 'PR', lens: 'code-reviewer' })
  expect('line' in out.run!.candidates.c2!).toBe(false)
  expect(out.run!.nextCandidate).toBe(3)
  expect(out.run!.positives).toEqual({ 'code-reviewer': ['a', 'b'] })
  expect(out.run!.slots['lens:code-reviewer']!.deposited).toBe(true)
  // Accepted is final.
  expect(applyFindings(out.run, 'ag1', { findings: [] }).answer).toMatch(/^rejected: your report was already accepted/)
})

test('the pre-3.0 location shape is read as path and line; unknown fields are dropped', () => {
  const { location: _l, ...rest } = { ...good, location: undefined }
  const out = applyFindings(run, 'ag1', { findings: [{ ...rest, path: undefined, line: undefined, location: { path: 'a.go', line: 3 }, confidence: 90 }] })
  expect(out.run!.candidates.c1).toEqual({ ...good, id: 'c1', lens: 'code-reviewer' })
})

test('a rejected deposit names what to fix and can be sent again', () => {
  const bad = applyFindings(run, 'ag1', {
    findings: [
      { ...good, failureScenario: '' },
      { ...good, quote: ' } ' },
      { ...good, path: 'PR' },
      { ...good, severity: 'blocker', line: 0 },
    ],
  })
  expect(bad.run).toBe(run)
  expect(bad.answer).toContain('findings[0].failureScenario is required')
  expect(bad.answer).toContain('findings[1].quote is required with a line: copy the exact code line(s) at a.go:3')
  expect(bad.answer).toContain('findings[2]: a PR-wide finding (path "PR") has no line')
  expect(bad.answer).toContain('findings[3].severity must be critical|important|suggestion')
  expect(bad.answer).toContain('findings[3].line must be a positive integer')
  expect(bad.answer).toMatch(/Fix exactly these and call again\.$/)
  expect(applyFindings(run, 'ag1', { findings: 'none' }).answer).toMatch(/findings must be an array/)
  expect(applyFindings(run, 'ag1', { findings: Array.from({ length: MAX_FINDINGS + 1 }, () => good) }).answer).toMatch(/at most 40 findings/)
  expect(applyFindings(run, 'ag1', { findings: [good] }).answer).toBe(ACCEPTED)
})

test('a path is taken relative to the checkout root; one outside it is refused', () => {
  const out = applyFindings(run, 'ag1', { findings: ['/w/a.go', './a.go'].map((path) => ({ ...good, path })) })
  expect(Object.values(out.run!.candidates).map((c) => c.path)).toEqual(['a.go', 'a.go'])
  const bad = applyFindings(run, 'ag1', { findings: ['/other/a.go', '~/a.go', 'src/../../a.go'].map((path) => ({ ...good, path })) })
  for (const n of [0, 1, 2]) expect(bad.answer).toContain(`findings[${n}].path must be relative to the checkout root (/w), e.g. src/a.go`)
  const cq = (path: string) => validateRefutations({ verdicts: [verdict('F1', { counterQuote: { path, line: 2, quote: 'guard(x)' } })] }, ['F1'], '/w')
  expect(cq('/w/./b.go')).toMatchObject({ entries: [{ counterQuote: { path: 'b.go' } }] })
  expect(cq('/etc/passwd')).toEqual({ errors: ['verdicts[0].counterQuote.path must be relative to the checkout root (/w), e.g. src/a.go'] })
})

test('deposits are bound to the slot of the agent that makes them', () => {
  expect(applyFindings(run, 'stranger', { findings: [] })).toEqual({ answer: UNKNOWN_AGENT, run, added: [] })
  expect(applyFindings(run, undefined, { findings: [] }).answer).toBe(UNKNOWN_AGENT)
  expect(applyFindings(null, 'ag1', { findings: [] }).answer).toBe(UNKNOWN_AGENT)
  // The verifier cannot deposit findings, nor a lens verdicts.
  expect(applyFindings(run, 'ag2', { findings: [] }).answer).toMatch(/^rejected: this tool is not for this agent/)
  expect(applyVerdicts(run, 'ag1', { items: [] }).answer).toMatch(/^rejected: this tool is not for this agent/)
})

test('a run past finding, or a slot that ended, takes no deposit', () => {
  for (const stage of ['grouping', 'board', 'failed'] as const) expect(applyFindings({ ...run, stage }, 'ag1', { findings: [] }).answer).toBe(NOT_COLLECTING)
  const lost = runOf({ slots: { 'lens:code-reviewer': slot({ status: 'lost' }) } })
  expect(applyFindings(lost, 'ag1', { findings: [] }).answer).toBe(NOT_COLLECTING)
})

test("the verifier's verdicts are validated and stored", () => {
  const ok = applyVerdicts(run, 'ag2', { items: [{ ask: 'a', status: 'addressed', evidence: 'e' }] })
  expect(ok.answer).toBe(ACCEPTED)
  expect(ok.run!.verdicts).toEqual([{ ask: 'a', status: 'addressed', evidence: 'e' }])
  expect(ok.run!.slots.verifier!.deposited).toBe(true)
  expect(applyVerdicts(run, 'ag2', { items: [{ ask: 'a', status: 'done', evidence: 'e' }] }).answer).toMatch(
    /status must be addressed\|partial\|not_addressed\|unverifiable/,
  )
  expect(applyVerdicts(run, 'ag2', {}).answer).toMatch(/items must be an array/)
  // A blank or non-string field is missing.
  const blank = applyVerdicts(run, 'ag2', { items: [{ ask: '  ', status: 'addressed', evidence: 7 }] }).answer
  expect(blank).toMatch(/items\[0\]\.ask is required/)
  expect(blank).toMatch(/items\[0\]\.evidence is required/)
})

test('verdicts are stored normalized, each on a known thread at most once', () => {
  const followUp = { threads: [{ id: 'T1' }] } as unknown as RunState['followUp']
  const fu = { ...run, followUp }
  const ok = applyVerdicts(fu, 'ag2', {
    items: [
      { threadId: ' T1 ', ask: ' a ', status: 'partial', evidence: 'e ', fixedIn: ' abc123 ', extra: 1 },
      { ask: 'summary ask', status: 'addressed', evidence: 'e', fixedIn: 42 },
    ],
  })
  expect(ok.answer).toBe(ACCEPTED)
  expect(ok.run!.verdicts).toEqual([
    { threadId: 'T1', ask: 'a', status: 'partial', evidence: 'e', fixedIn: 'abc123' },
    { ask: 'summary ask', status: 'addressed', evidence: 'e' },
  ])
  const item = { ask: 'a', status: 'addressed', evidence: 'e' }
  expect(applyVerdicts(fu, 'ag2', { items: [{ ...item, threadId: 'T9' }] }).answer).toMatch(/items\[0\]\.threadId must be one of/)
  expect(
    applyVerdicts(fu, 'ag2', {
      items: [
        { ...item, threadId: 'T1' },
        { ...item, threadId: 'T1' },
      ],
    }).answer,
  ).toMatch(/items\[1\]: thread T1 has more than one verdict/)
})

// ---- refutations ----

const verdict = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  verdict: 'survived',
  reasoning: 'checked the callers',
  severity: 'important',
  introducedByPr: 'yes',
  ...over,
})

test("a refuter's deposit covers every finding it was given, once, each complete", () => {
  expect(
    validateRefutations({ verdicts: [verdict('F1'), verdict('F2', { verdict: 'narrowed', tightenedClaim: 'only on empty input' })] }, ['F1', 'F2']),
  ).toEqual({
    entries: [
      { id: 'F1', verdict: 'survived', reasoning: 'checked the callers', severity: 'important', introducedByPr: 'yes' },
      { id: 'F2', verdict: 'narrowed', reasoning: 'checked the callers', severity: 'important', introducedByPr: 'yes', tightenedClaim: 'only on empty input' },
    ],
  })
  const bad = validateRefutations(
    { verdicts: [verdict('F1', { counterQuote: { path: 'a.go', line: 0, quote: 'x' } }), verdict('F9'), verdict('F1', { verdict: 'narrowed' })] },
    ['F1', 'F2'],
  )
  expect(bad).toEqual({
    errors: [
      'verdicts[0].counterQuote needs path, line and the exact quoted code (at least 6 characters)',
      'verdicts[1].id must be one of F1, F2',
      'verdicts[2].tightenedClaim is required for narrowed',
    ],
  })
  expect(validateRefutations({ verdicts: [verdict('F1')] }, ['F1', 'F2'])).toEqual({ errors: ['missing verdicts for: F2'] })
  // A refutation without a counter-quote is taken; code records it as contested.
  expect(validateRefutations({ verdicts: [verdict('F1', { verdict: 'refuted' })] }, ['F1'])).toMatchObject({ entries: [{ id: 'F1', verdict: 'refuted' }] })
  expect(validateRefutations({}, ['F1'])).toEqual({ errors: ['verdicts must be an array, one entry per finding'] })
  expect(validateRefutations({ verdicts: [verdict('F1', { severity: 'blocker', introducedByPr: 'maybe', reasoning: '' })] }, ['F1'])).toEqual({
    errors: [
      'verdicts[0].reasoning is required',
      'verdicts[0].severity must be critical|important|suggestion',
      'verdicts[0].introducedByPr must be yes|no|unclear',
    ],
  })
})

test('a refutation stands on a counter-quote found in the code; otherwise it is contested', () => {
  const run = runOf({
    stage: 'challenging',
    slots: { 'refuter:1': slot({ role: 'refuter', lens: undefined, groupIds: ['F1', 'F2'], agentId: 'rf1' }) },
    candidates: { c1: candidate('c1', 'code-reviewer', finding('one')), c2: candidate('c2', 'code-reviewer', finding('two', 'important', 'b.go')) },
    groups: [
      { id: 'F1', members: ['c1'], challenge: 'running' },
      { id: 'F2', members: ['c2'], challenge: 'running' },
    ],
  })
  const cq = { path: 'a.go', line: 9, quote: 'if s == "" { return nil }' }
  const out = applyRefutations(
    run,
    'rf1',
    [
      { id: 'F1', verdict: 'refuted', reasoning: 'guarded', severity: 'important', introducedByPr: 'yes', counterQuote: cq },
      { id: 'F2', verdict: 'refuted', reasoning: 'guarded', severity: 'important', introducedByPr: 'yes', counterQuote: { ...cq, path: 'b.go' } },
    ],
    { F1: { quote: 'moved', line: 7 }, F2: { quote: 'missing', line: 9 } },
  )
  expect(out.answer).toBe(ACCEPTED)
  expect(out.run!.groups.map((g) => [g.id, g.refutation!.verdict, g.refutation!.counterCheck, g.challenge])).toEqual([
    ['F1', 'refuted', 'moved', 'running'],
    ['F2', 'contested', 'missing', 'running'],
  ])
  // A moved counter-quote carries the line it was found at.
  expect(out.run!.groups[0]!.refutation!.counterQuote!.line).toBe(7)
  expect(out.run!.slots['refuter:1']!.deposited).toBe(true)
  // A finder cannot send refutations.
  expect(applyRefutations({ ...run, slots: { ...run.slots, lens: slot({ agentId: 'ag1' }) } }, 'ag1', [], {}).answer).toMatch(
    /^rejected: this tool is not for this agent/,
  )
})

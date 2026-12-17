import { expect, test } from 'claude-code/testing'
import { INTERRUPTED } from '../hooks/lib/cleanup'
import { latestName, readPointer, readSaved, RECORD_MAX, recordFile, restoreRun, RESUMED_STOPPED, sessionPointerName, totals } from '../hooks/lib/record'
import { runOf, slot } from './fixtures'

test('a stage change writes one file named by run, order and stage; no change writes none', () => {
  const finding = runOf({
    startedAt: 1000,
    slots: { a: slot({ usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, usd: 0.5 }, startedAt: 1000, endedAt: 4000, status: 'done' }) },
  })
  expect(recordFile(finding, finding, 5000)).toBe(null)
  expect(recordFile(finding, null, 5000)).toBe(null)
  const file = recordFile({ ...finding, stage: 'selecting' }, finding, 5000)!
  expect(file.name).toBe('review-r1-02-finding.json')
  const body = JSON.parse(file.text)
  expect(body).toMatchObject({ v: 3, runId: 'r1', stage: 'finding', at: 5000, handle: 'o/r#1', totals: { agents: 1, tokens: 125, usd: 0.5, elapsedMs: 4000 } })
  expect(body.agents).toEqual([
    {
      key: 'a',
      role: 'finder',
      lens: 'code-reviewer',
      status: 'done',
      deposited: false,
      agentId: 'ag1',
      startedAt: 1000,
      endedAt: 4000,
      durationMs: 3000,
      usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 0, usd: 0.5 },
    },
  ])
  expect(body.run.runId).toBe('r1')
  // Another run's first stage is a change too.
  expect(recordFile(runOf({ runId: 'r0' }), finding, 5000)!.name).toBe('review-r1-02-finding.json')
  expect(recordFile(finding, { ...finding, stage: 'failed', error: 'boom' }, 5000)!.name).toBe('review-r1-10-failed.json')
})

test('a record too large for one write keeps its summary', () => {
  const huge = runOf({ stage: 'board', warnings: ['x'.repeat(RECORD_MAX)] })
  const body = JSON.parse(recordFile(runOf(), huge, 1)!.text)
  expect(body.truncated).toBe(true)
  expect(body.run).toBeUndefined()
  expect(body.totals).toEqual(totals(huge, 1))
})

// ---- resume ----

const at = { checkoutExists: true, head: 'a'.repeat(40) }

test('a pointer and a saved run are read defensively', () => {
  expect(readPointer({ v: 3, runId: 'rabc', recordDir: '/data' })).toEqual({ v: 3, runId: 'rabc', recordDir: '/data' })
  for (const bad of [null, { v: 2, runId: 'rabc', recordDir: '/d' }, { v: 3, runId: '../x', recordDir: '/d' }, { v: 3, runId: 'rabc', recordDir: '' }])
    expect(readPointer(bad)).toBe(null)
  expect(readSaved(JSON.stringify(runOf()), 'r1')!.runId).toBe('r1')
  expect(readSaved(JSON.stringify(runOf()), 'r2')).toBe(null)
  expect(readSaved('{', 'r1')).toBe(null)
  expect(latestName('r1')).toBe('review-r1-run.json')
  expect(sessionPointerName('s/1..x')).toBe('resume-s1x.json')
})

test('agents that were running are lost; each stage settles with what landed', () => {
  const finding = runOf({ slots: { a: slot({ deposited: true, status: 'done' }), b: slot({ agentId: 'ag2' }) } })
  const out = restoreRun(finding, at)
  expect(out.run.slots.b).toMatchObject({ status: 'lost', reason: 'the session ended' })
  expect(out.run.stage).toBe('grouping')
  expect(out.regroup).toBe(true)
  expect(restoreRun(runOf({ slots: { b: slot() } }), at).run).toMatchObject({ stage: 'failed', error: RESUMED_STOPPED })
  expect(restoreRun(runOf({ stage: 'selecting' }), at).run.stage).toBe('failed')
  expect(restoreRun(runOf({ stage: 'grouping' }), at).regroup).toBe(true)
  expect(restoreRun(runOf({ stage: 'posting' }), at).run).toMatchObject({ stage: 'done', error: INTERRUPTED })
  expect(restoreRun(runOf({ stage: 'drafting', drafts: [{ id: 'F1', kind: 'body', body: 'x' }] }), at).run).toMatchObject({ stage: 'board', drafts: [] })
  const plan = { headSha: 'h', mergeBase: 'm', replies: [], lineComments: [], body: 'b', bodyCovers: ['F1'], moved: [], alreadyPosted: [] }
  expect(restoreRun(runOf({ stage: 'drafting', plan }), at).run.stage).toBe('preview')
  expect(restoreRun(runOf({ stage: 'board' }), at).run).toMatchObject({ stage: 'board' })
})

test('a checkout that is gone or has moved makes the restored board read-only', () => {
  expect(restoreRun(runOf({ stage: 'board' }), { checkoutExists: false, head: null }).run.readOnly).toBe(
    'The checkout this review ran in is gone, so the board is read-only.',
  )
  const plan = { headSha: 'h', mergeBase: 'm', replies: [], lineComments: [], body: 'b', bodyCovers: ['F1'], moved: [], alreadyPosted: [] }
  const moved = restoreRun(runOf({ stage: 'preview', plan }), { checkoutExists: true, head: 'f'.repeat(40) }).run
  expect(moved).toMatchObject({ stage: 'board', readOnly: 'The checkout has moved since this review, so the board is read-only.' })
  expect('plan' in moved).toBe(false)
  // A read-only flag saved from before is dropped once the checkout matches again.
  expect(restoreRun(runOf({ stage: 'board', readOnly: 'old' }), at).run.readOnly).toBeUndefined()
  // Read-only, a run still finding cannot group.
  expect(restoreRun(runOf({ slots: { a: slot({ deposited: true, status: 'done' }) } }), { checkoutExists: false, head: null }).run.stage).toBe('failed')
})

test('a challenge in flight on the restored board settles, keeping the verdict it had', () => {
  const groups = [
    {
      id: 'F1',
      members: [],
      challenge: 'running' as const,
      refutation: { verdict: 'survived' as const, reasoning: 'r', severity: 'important' as const, introducedByPr: 'yes' as const },
    },
    { id: 'F2', members: [], challenge: 'queued' as const },
  ]
  const out = restoreRun(runOf({ stage: 'board', groups, slots: { 'refuter:1': slot({ role: 'refuter', groupIds: ['F1', 'F2'] }) } }), at).run
  expect(out.groups.map((g) => [g.id, g.challenge])).toEqual([
    ['F1', 'done'],
    ['F2', 'failed'],
  ])
})

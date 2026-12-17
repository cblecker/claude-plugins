import { expect, test } from 'claude-code/testing'
import {
  advance,
  agentEnded,
  begin,
  challenge,
  grouped,
  prepared,
  refuterSlots,
  selected,
  skipChallenges,
  spawnName,
  spawned,
  tick,
} from '../hooks/lib/machine'
import type { Limits } from '../hooks/lib/machine'
import { DEFAULT_OPTIONS, limitsFor } from '../hooks/lib/engine'
import { applyFindings, applyRefutations, NOT_READY } from '../hooks/lib/deposit'
import { fallbackSelection } from '../hooks/lib/select'
import type { Group, RunState } from '../hooks/lib/types'
import { candidate, finding, runOf, slot } from './fixtures'

const L = (over: Partial<Limits> = {}): Limits => ({ ...limitsFor(DEFAULT_OPTIONS, 20, 1000), capacity: 3, ...over })
const ok = { quote: 'ok' as const, inDiff: true }

// ---- start ----

test('begin starts a run being prepared, unless one is being made or posted', () => {
  const out = begin(null, 'r1', 5)
  expect(out.run).toMatchObject({ runId: 'r1', stage: 'preparing', startedAt: 5 })
  expect(out.effects).toEqual([{ kind: 'prepare' }])
  const busy = runOf({ stage: 'finding' })
  expect(begin(busy, 'r2', 5)).toEqual({
    run: busy,
    effects: [],
    refused: 'A review run is already in progress for o/r#1; cancel it in the review pane first.',
  })
  // A replaced board run's challenges still running are stopped.
  const replaced = begin(runOf({ stage: 'board', slots: { 'refuter:1': slot({ role: 'refuter', agentId: 'ref1' }) } }), 'r2', 5)
  expect(replaced.run!.runId).toBe('r2')
  expect(replaced.effects).toEqual([{ kind: 'stop', agentId: 'ref1' }, { kind: 'prepare' }])
})

test('prepare answers onto its own run only: an error fails it, a run moves on to selection', () => {
  const cur = begin(null, 'r1', 5).run
  expect(prepared(cur, 'r1', { error: 'no PR' }).run).toMatchObject({ stage: 'failed', error: 'no PR' })
  const out = prepared(cur, 'r1', { run: runOf({ runId: 'other', stage: 'selecting' }) })
  expect(out.run).toMatchObject({ runId: 'r1', stage: 'selecting', startedAt: 5 })
  expect(out.effects).toEqual([{ kind: 'select' }])
  expect(prepared(cur, 'r9', { error: 'x' }).run).toBe(cur)
  expect(prepared({ ...cur!, stage: 'failed' }, 'r1', { error: 'x' }).run!.error).toBeUndefined()
})

test('selection makes a finder slot per lens, the verifier on a follow-up, and starts up to capacity', () => {
  const sel = { ...fallbackSelection(), source: 'all-lenses-fallback' as const }
  const followUp = { reviewedCommit: '', reviewedAt: '', reviewState: '', threads: [], reviewSummaries: [], delta: { available: false } }
  const out = selected(runOf({ stage: 'selecting', followUp }), 'r1', sel, L())
  expect(Object.keys(out.run!.slots).length).toBe(9)
  expect(out.run!.slots.verifier).toMatchObject({ role: 'verifier', status: 'queued' })
  expect(out.effects).toEqual([
    { kind: 'spawn', slot: 'lens:code-reviewer' },
    { kind: 'spawn', slot: 'lens:silent-failure-hunter' },
    { kind: 'spawn', slot: 'lens:pr-test-analyzer' },
  ])
  expect(Object.values(out.run!.slots).filter((s) => s.status === 'starting').length).toBe(3)
  expect(out.run!.stage).toBe('finding')
  expect(out.run!.lensSource).toBe('all-lenses-fallback')
})

// ---- agents ----

const finding2 = runOf({
  slots: { 'lens:a': slot({ lens: 'a', status: 'starting', agentId: undefined }), 'lens:b': slot({ lens: 'b', status: 'queued', agentId: undefined }) },
})

test('a spawn that answers runs the slot under its id with a deadline; a refusal fails it', () => {
  const out = spawned(finding2, 'r1', 'lens:a', { agentId: 'ag1' }, L({ capacity: 1 }))
  expect(out.run!.slots['lens:a']).toMatchObject({ status: 'running', agentId: 'ag1', startedAt: 1000, deadlineAt: 1000 + L().deadlineMs })
  // At capacity, lens:b waits.
  expect(out.effects).toEqual([])
  expect(spawned(finding2, 'r1', 'lens:a', { deny: 'policy' }, L()).run!.slots['lens:a']).toMatchObject({ status: 'failed', reason: 'not started: policy' })
})

test('a spawn the concurrency limit refused is queued again, until maxAttempts', () => {
  const out = spawned(finding2, 'r1', 'lens:a', { threw: '20 spawns are running at once' }, L())
  expect(out.run!.slots['lens:a']).toMatchObject({ status: 'queued', attempts: 1 })
  // It retries at the next turn end or tick, not now.
  expect(out.effects).toEqual([])
  const last = { ...finding2, slots: { ...finding2.slots, 'lens:a': { ...finding2.slots['lens:a']!, attempts: 4 } } }
  expect(spawned(last, 'r1', 'lens:a', { threw: '20 spawns are running at once' }, L()).run!.slots['lens:a']).toMatchObject({ status: 'failed', attempts: 5 })
  // Any other throw fails the slot at once.
  expect(spawned(finding2, 'r1', 'lens:a', { threw: 'unknown agent type' }, L()).run!.slots['lens:a']).toMatchObject({
    status: 'failed',
    reason: 'not started: unknown agent type',
  })
})

test('an agent nobody wants any more is stopped: a cancelled run, another run', () => {
  const cancelled = { ...finding2, stage: 'failed' as const }
  expect(spawned(cancelled, 'r1', 'lens:a', { agentId: 'ag9' }, L())).toEqual({ run: cancelled, effects: [{ kind: 'stop', agentId: 'ag9' }] })
  expect(spawned(finding2, 'r2', 'lens:a', { agentId: 'ag9' }, L()).effects).toEqual([{ kind: 'stop', agentId: 'ag9' }])
})

const twoRunning = (over: Partial<RunState> = {}) =>
  runOf({
    slots: {
      'lens:a': slot({ lens: 'a', agentId: 'ag1' }),
      'lens:b': slot({ lens: 'b', agentId: 'ag2' }),
      'lens:c': slot({ lens: 'c', status: 'queued', agentId: undefined }),
    },
    ...over,
  })

test('an ended agent settles its slot: done with its deposit, failed without; a queued slot takes its place', () => {
  const deposited = applyFindings(twoRunning({ lenses: [] }), 'ag1', { findings: [finding('t')] }).run!
  const out = agentEnded(deposited, 'ag1', { usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, usd: 0.01 } }, L({ capacity: 2 }))
  expect(out.run!.slots['lens:a']).toMatchObject({ status: 'done', endedAt: 1000, usage: { usd: 0.01 } })
  expect(out.effects).toEqual([{ kind: 'spawn', slot: 'lens:c' }])
  const failed = agentEnded(twoRunning(), 'ag2', { failed: 'ended with error' }, L()).run!
  expect(failed.slots['lens:b']).toMatchObject({ status: 'failed', reason: 'ended with error' })
  expect(agentEnded(twoRunning(), 'stranger', {}, L()).run).toEqual(twoRunning())
})

test('when every finder has settled the run groups; when none deposited it fails and says why', () => {
  const run = applyFindings(runOf({ slots: { 'lens:a': slot({ lens: 'a', agentId: 'ag1' }), 'lens:b': slot({ lens: 'b', agentId: 'ag2' }) } }), 'ag1', {
    findings: [],
  }).run!
  const one = agentEnded(run, 'ag1', {}, L()).run!
  expect(one.stage).toBe('finding')
  const both = agentEnded(one, 'ag2', {}, L())
  expect(both.run!.stage).toBe('grouping')
  expect(both.effects).toEqual([{ kind: 'group' }])
  const none = runOf({ slots: { 'lens:a': slot({ lens: 'a', agentId: 'ag1' }) } })
  expect(agentEnded(none, 'ag1', { failed: 'ended with error' }, L()).run).toMatchObject({
    stage: 'failed',
    error: 'No review lens completed (ended with error). Check the finder model option, then run /review-pr again.',
  })
})

test("an agent that ended before its id was written is settled by the tick from the session's list", () => {
  const run = twoRunning()
  // Its turn.complete came first and found no slot.
  expect(agentEnded(run, 'ag-early', {}, L()).run).toBe(run)
  const live = { byId: { ag1: 'completed', ag2: 'running' }, byName: {} }
  const out = tick(run, live, L())
  expect(out.run!.slots['lens:a']).toMatchObject({ status: 'failed', reason: 'ended without a report' })
  const gone = tick(run, { byId: { ag2: 'running' }, byName: {} }, L({ now: 90000 })).run!
  expect(gone.slots['lens:a']).toMatchObject({ status: 'lost', reason: 'its agent is gone' })
  // An agent spawned moments ago may not be listed yet.
  expect(tick(run, { byId: { ag2: 'running' }, byName: {} }, L({ now: 30000 })).run!.slots['lens:a']!.status).toBe('running')
})

test("the tick stops an agent past its deadline, and adopts a starting slot's agent by spawn name", () => {
  const late = runOf({
    slots: {
      'lens:a': slot({ lens: 'a', agentId: 'ag1', deadlineAt: 500 }),
      'lens:b': slot({ lens: 'b', status: 'starting', agentId: undefined, startedAt: 0 }),
    },
  })
  const name = spawnName('r1', 'lens:b')
  expect(name).toBe('prt-r1-lens-b')
  const out = tick(late, { byId: { ag1: 'running', ag7: 'running' }, byName: { [name]: 'ag7' } }, L({ now: 200000 }))
  expect(out.run!.slots['lens:a']).toMatchObject({ status: 'failed', reason: 'timed out after 15 minutes' })
  expect(out.run!.slots['lens:b']).toMatchObject({ status: 'running', agentId: 'ag7' })
  expect(out.effects).toContainEqual({ kind: 'stop', agentId: 'ag1' })
  // The spawn's own answer arriving after the adoption changes nothing.
  expect(spawned(out.run, 'r1', 'lens:b', { agentId: 'ag7' }, L({ now: 200000 }))).toEqual({ run: out.run, effects: [] })
  // With no agent of that name, a stuck slot is queued again, and starts again room allowing.
  const requeued = tick(late, { byId: { ag1: 'running' }, byName: {} }, L({ now: 200000, capacity: 1 }))
  expect(requeued.run!.slots['lens:b']).toMatchObject({ status: 'starting', startedAt: 200000 })
  expect(requeued.effects).toContainEqual({ kind: 'spawn', slot: 'lens:b' })
  expect(tick(late, { byId: { ag1: 'running' }, byName: {} }, L({ now: 200000, capacity: 0 })).run!.slots['lens:b']!.status).toBe('queued')
})

test('a deposit from an agent whose spawn is still being recorded is told to call again', () => {
  const starting = runOf({ slots: { 'lens:a': slot({ lens: 'a', status: 'starting', agentId: undefined }) } })
  expect(applyFindings(starting, 'ag1', { findings: [] }).answer).toBe(NOT_READY)
})

// ---- challenges ----

const groupedRun = () =>
  runOf({
    stage: 'grouping',
    candidates: {
      c1: { ...candidate('c1', 'code-reviewer', finding('crit', 'critical', 'a.go', 3)), check: ok },
      c2: { ...candidate('c2', 'code-reviewer', finding('imp', 'important', 'a.go', 9)), check: ok },
      c3: { ...candidate('c3', 'code-reviewer', finding('sug', 'suggestion', 'b.go', 1)), check: ok },
      c4: { ...candidate('c4', 'code-reviewer', finding('lost', 'critical', 'c.go', 1)), check: { quote: 'missing' as const, inDiff: null } },
      c5: { ...candidate('c5', 'code-reviewer', finding('covered', 'important', 'd.go', 1)), check: ok },
      c6: { ...candidate('c6', 'code-reviewer', finding('imp2', 'important', 'e.go', 2)), check: ok },
    },
    threads: [{ id: 'T1', path: 'd.go', author: 'x', body: 'y', replies: [] }],
  })
const G = (id: string, m: string, over: Partial<Group> = {}): Group => ({ id, members: [m], challenge: 'none', ...over })
const groups = [
  G('F1', 'c1'),
  G('F2', 'c2'),
  G('F3', 'c4'),
  G('F4', 'c5', { overlap: { status: 'already_covered', threadId: 'T1' } }),
  G('F5', 'c6'),
  G('F6', 'c3'),
]

test('grouping queues refuters for critical and important groups, critical first, under the cap', () => {
  const out = grouped(groupedRun(), 'r1', { groups, positives: ['p'] }, L({ refuteCap: 2, groupsPerRefuter: 4 }))
  const run = out.run!
  expect(run.stage).toBe('challenging')
  expect(run.groups.filter((g) => g.challenge === 'queued').map((g) => g.id)).toEqual(['F1', 'F2'])
  // Unanchored, covered and suggestions are never challenged; F5 is past the cap.
  expect(run.slots['refuter:1']).toMatchObject({ role: 'refuter', groupIds: ['F1', 'F2'], status: 'starting' })
  expect(out.effects).toEqual([{ kind: 'spawn', slot: 'refuter:1' }])
  expect(run.keptPositives).toEqual(['p'])
})

test('a failed grouping keeps its reason, and a later grouping that succeeds clears it', () => {
  const failed = grouped(groupedRun(), 'r1', { groups, positives: [], failed: 'unparseable reply' }, L({ refuteCap: 0 })).run!
  expect(failed).toMatchObject({ groupingFailed: true, groupingError: 'unparseable reply' })
  const regrouped = grouped({ ...groupedRun(), groupingError: 'unparseable reply' }, 'r1', { groups, positives: [] }, L({ refuteCap: 0 })).run!
  expect(regrouped.groupingFailed).toBe(false)
  expect(regrouped).not.toHaveProperty('groupingError')
})

test('refuters take one file cluster each, at most groupsPerRefuter groups', () => {
  const run = groupedRun()
  const slots = refuterSlots(run, [G('F1', 'c1'), G('F2', 'c2'), G('F5', 'c6')], L({ groupsPerRefuter: 1 }))
  expect(Object.values(slots).map((s) => s.groupIds)).toEqual([['F1'], ['F2'], ['F5']])
  const packed = refuterSlots(run, [G('F1', 'c1'), G('F2', 'c2'), G('F5', 'c6')], L({ groupsPerRefuter: 2 }))
  expect(Object.values(packed).map((s) => s.groupIds)).toEqual([['F1', 'F2'], ['F5']])
})

test('nothing to challenge, or challenges off, routes the board at once', () => {
  const none = grouped(groupedRun(), 'r1', { groups: [G('F6', 'c3')], positives: [] }, L())
  expect(none.run!.stage).toBe('board')
  expect(none.run!.board!.discussionOnly.map((i) => i.id)).toEqual(['F6'])
  expect(none.effects).toEqual([{ kind: 'openPane' }])
  const off = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 0 }))
  expect(off.run!.stage).toBe('board')
  // Not challenged: a critical stays recommended with a flag, an important goes to Other.
  expect(off.run!.board!.recommendedToPost.map((i) => [i.id, i.flags])).toEqual([['F1', ['not challenged']]])
})

test('verdicts land, the refuter ends, and the board is routed by the rubric', () => {
  const challenging = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 2 })).run!
  const running = spawned(challenging, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  expect(running.groups.filter((g) => g.challenge === 'running').map((g) => g.id)).toEqual(['F1', 'F2'])
  const deposited = applyRefutations(
    running,
    'rf1',
    [
      { id: 'F1', verdict: 'survived', reasoning: 'reachable', severity: 'critical', introducedByPr: 'yes' },
      {
        id: 'F2',
        verdict: 'refuted',
        reasoning: 'guarded',
        severity: 'important',
        introducedByPr: 'yes',
        counterQuote: { path: 'a.go', line: 8, quote: 'if x == nil { return }' },
      },
    ],
    { F2: { quote: 'missing', line: 8 } },
  ).run!
  expect(deposited.groups.find((g) => g.id === 'F2')!.refutation!.verdict).toBe('contested')
  const out = agentEnded(deposited, 'rf1', {}, L())
  expect(out.run!.stage).toBe('board')
  expect(out.run!.board!.recommendedToPost.map((i) => i.id)).toEqual(['F1'])
  expect(out.run!.board!.discussionOnly.find((i) => i.id === 'F2')!.flags).toEqual(["unconfirmed: the refuter's counter-quote was not found in the code"])
  expect(out.run!.selected).toEqual(['F1'])
})

test('a refuter that ends without a deposit fails its groups, which route unconfirmed', () => {
  const challenging = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 1 })).run!
  const running = spawned(challenging, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  const out = agentEnded(running, 'rf1', { failed: 'ended with error' }, L()).run!
  expect(out.groups.find((g) => g.id === 'F1')!.challenge).toBe('failed')
  expect(out.board!.recommendedToPost[0]).toMatchObject({ id: 'F1', verdict: 'failed', flags: ['unconfirmed: the challenge did not complete'] })
})

test('skip challenges stops the running refuters and routes with what landed', () => {
  const challenging = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 2 })).run!
  const running = spawned(challenging, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  const out = skipChallenges(running, L())
  expect(out.effects).toEqual([{ kind: 'stop', agentId: 'rf1' }, { kind: 'openPane' }])
  expect(out.run!.stage).toBe('board')
  expect(out.run!.skipChallenges).toBe(true)
  expect(out.run!.board!.recommendedToPost[0]).toMatchObject({ id: 'F1', verdict: 'not-challenged' })
  expect(skipChallenges(runOf({ stage: 'board' }), L()).effects).toEqual([])
})

test('Challenge on a board item spawns a refuter for it and re-routes the item when it lands', () => {
  const board = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 0 })).run!
  const out = challenge(board, 'F5', L())
  expect(out.effects).toEqual([{ kind: 'spawn', slot: 'refuter:1' }])
  expect(out.run!.groups.find((g) => g.id === 'F5')!.challenge).toBe('queued')
  // A second press while it runs does nothing.
  expect(challenge(out.run, 'F5', L()).effects).toEqual([])
  const running = spawned(out.run, 'r1', 'refuter:1', { agentId: 'rf9' }, L()).run!
  const landed = applyRefutations(running, 'rf9', [{ id: 'F5', verdict: 'survived', reasoning: 'real', severity: 'important', introducedByPr: 'yes' }], {}).run!
  const done = agentEnded(landed, 'rf9', {}, L()).run!
  expect(done.stage).toBe('board')
  expect(done.board!.recommendedToPost.map((i) => i.id)).toEqual(['F1', 'F5'])
  expect(done.groups.find((g) => g.id === 'F5')!.challenge).toBe('done')
})

test('advance leaves a run alone that is not waiting on agents', () => {
  const r = runOf({ stage: 'preview' })
  expect(advance(r, L())).toEqual({ run: r, effects: [] })
})

test("a refutation whose counter-quote only repeats the finding's own quote is contested", () => {
  const challenging = grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 1 })).run!
  const running = spawned(challenging, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  const out = applyRefutations(
    running,
    'rf1',
    [
      {
        id: 'F1',
        verdict: 'refuted',
        reasoning: 'see',
        severity: 'critical',
        introducedByPr: 'yes',
        counterQuote: { path: 'a.go', line: 3, quote: 'code for crit' },
      },
    ],
    { F1: { quote: 'ok', line: 3 } },
  ).run!
  expect(out.groups.find((g) => g.id === 'F1')!.refutation).toMatchObject({ verdict: 'contested', counterCheck: 'missing' })
})

const onBoard = () => grouped(groupedRun(), 'r1', { groups, positives: [] }, L({ refuteCap: 0 })).run!
const survivedF5 = [{ id: 'F5', verdict: 'survived' as const, reasoning: 'real', severity: 'important' as const, introducedByPr: 'yes' as const }]

test('a re-challenge that fails keeps the verdict the group had', () => {
  let run = challenge(onBoard(), 'F5', L()).run!
  run = spawned(run, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  run = applyRefutations(run, 'rf1', survivedF5, {}).run!
  run = agentEnded(run, 'rf1', {}, L()).run!
  expect(run.board!.recommendedToPost.map((i) => i.id)).toEqual(['F1', 'F5'])
  // Challenged again; the new refuter fails.
  run = challenge(run, 'F5', L()).run!
  run = spawned(run, 'r1', 'refuter:2', { agentId: 'rf2' }, L()).run!
  run = agentEnded(run, 'rf2', { failed: 'ended with error' }, L()).run!
  const g = run.groups.find((x) => x.id === 'F5')!
  expect(g.challenge).toBe('done')
  expect(g.refutation!.verdict).toBe('survived')
  expect(run.board!.recommendedToPost.find((i) => i.id === 'F5')!.verdict).toBe('survived')
})

test('a re-route leaves an item the person placed where they put it, and one that leaves Recommended leaves the selection', () => {
  let run: RunState = { ...onBoard(), placed: { F5: 'discussionOnly' } }
  run = challenge(run, 'F5', L()).run!
  run = spawned(run, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  run = applyRefutations(run, 'rf1', survivedF5, {}).run!
  run = agentEnded(run, 'rf1', {}, L()).run!
  expect(run.board!.discussionOnly.find((i) => i.id === 'F5')!.verdict).toBe('survived')
  // F1, recommended and selected, is refuted on a second look and leaves the selection.
  let r2 = challenge(onBoard(), 'F1', L()).run!
  r2 = spawned(r2, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  r2 = applyRefutations(
    r2,
    'rf1',
    [
      {
        id: 'F1',
        verdict: 'refuted',
        reasoning: 'guarded',
        severity: 'critical',
        introducedByPr: 'yes',
        counterQuote: { path: 'a.go', line: 1, quote: 'if guard() { return }' },
      },
    ],
    { F1: { quote: 'ok', line: 1 } },
  ).run!
  r2 = agentEnded(r2, 'rf1', {}, L()).run!
  expect(r2.board!.discussionOnly.find((i) => i.id === 'F1')!.verdict).toBe('refuted')
  expect(r2.selected).toEqual([])
})

test('an on-demand challenge still lands while the person drafts', () => {
  let run = challenge(onBoard(), 'F5', L()).run!
  run = spawned(run, 'r1', 'refuter:1', { agentId: 'rf1' }, L()).run!
  run = { ...run, stage: 'drafting' }
  const out = applyRefutations(run, 'rf1', survivedF5, {})
  expect(out.answer).toMatch(/^accepted/)
  const done = agentEnded(out.run, 'rf1', {}, L()).run!
  expect(done.stage).toBe('drafting')
  expect(done.board!.recommendedToPost.map((i) => i.id)).toEqual(['F1', 'F5'])
  // While drafting, the selection is the drafts' and stays.
  expect(done.selected).toEqual(run.selected)
})

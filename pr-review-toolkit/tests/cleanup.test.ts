import { expect, mock, test } from 'claude-code/testing'
import { cancellable, cancelRun, CANCELLED, inFlightError, INTERRUPTED, POSTING_REFUSAL, recoverPosting } from '../hooks/lib/cleanup'
import type { RunState, Stage } from '../hooks/lib/types'
import { PANE, world } from './world'
import { runOf } from './fixtures'

const run = (over: Partial<RunState> = {}): RunState => runOf(over)
const STAGES: Stage[] = ['preparing', 'selecting', 'finding', 'grouping', 'challenging', 'board', 'drafting', 'preview', 'posting', 'done', 'failed']
const WORKING: Stage[] = ['preparing', 'selecting', 'finding', 'grouping', 'challenging']

// ---- cancel ----

test('cancel fails the run as Cancelled at every working stage, on the board, drafting and previewing', () => {
  for (const stage of [...WORKING, 'board', 'drafting', 'preview'] as Stage[]) {
    const out = cancelRun(run({ stage, selected: ['F1'], event: 'COMMENT' }))
    expect(out).toEqual({ run: { ...run({ stage, selected: ['F1'], event: 'COMMENT' }), stage: 'failed', error: CANCELLED } })
  }
})

test('cancel is refused while posting: the run is returned as it was, with the toast text', () => {
  const posting = run({ stage: 'posting' })
  const out = cancelRun(posting)
  expect(out.run).toBe(posting)
  expect(out.refused).toBe(POSTING_REFUSAL)
})

test('cancel does nothing to a finished run, a failed one, or no run', () => {
  for (const stage of ['done', 'failed'] as const) {
    const finished = run({ stage })
    expect(cancelRun(finished).run).toBe(finished)
  }
  expect(cancelRun(null)).toEqual({ run: null })
})

test('the cancel control is offered while the review is made, on the board, drafting and previewing only', () => {
  expect(STAGES.filter((stage) => cancellable(run({ stage })))).toEqual([...WORKING, 'board', 'drafting', 'preview'])
  expect(cancellable(null)).toBe(false)
})

test('a run being made or posted is in flight; any other is not', () => {
  for (const stage of WORKING) expect(inFlightError(run({ stage }))).toMatch(/already in progress for o\/r#1/)
  expect(inFlightError(run({ stage: 'posting' }))).toMatch(/is being posted/)
  for (const stage of ['board', 'drafting', 'preview', 'done', 'failed'] as const) expect(inFlightError(run({ stage }))).toBe(null)
  expect(inFlightError(null)).toBe(null)
})

// ---- a reload mid-post ----

test('a run found posting after a reload ends as done with a warning, never a postable preview', () => {
  const posting = run({ stage: 'posting', posted: ['F1'], selected: ['F2'] })
  const out = recoverPosting(posting)
  expect(out).toEqual({ ...posting, stage: 'done', error: INTERRUPTED })
  for (const stage of STAGES.filter((s) => s !== 'posting')) {
    const other = run({ stage })
    expect(recoverPosting(other)).toBe(other)
  }
  expect(recoverPosting(null)).toBe(null)
})

// ---- the hooks ----

const END = { sessionId: 's1', resume: { id: 's1' } }
const START = { cwd: '/w', surface: 'terminal' as const, isInteractive: true }

const REVIEW = { command: 'review-pr', args: '', origin: { kind: 'composer' as const }, presentation: { isFullscreen: false, columns: 120 } }

test("session.end stops the run's agents, resets the run and passes the end on; with no run it is a plain pass-through", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on)
  expect(await $.session.end({ reason: 'clear', ...END })).toEqual({ sessionId: 's1' })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Running 8 lenses…/ })).toBeDefined()
  // No model answers the selector, so every lens runs, eight at once.
  expect(w.spawns.length).toBe(8)
  expect(await $.session.end({ reason: 'clear', ...END })).toEqual({ sessionId: 's1' })
  await clock.settle()
  expect(w.stopped.sort()).toEqual(w.spawns.map((s) => s.agentId).sort())
  expect(await ui.find({ type: 'Text', text: /No review in progress/ })).toBeDefined()
  await ui.unmount()
})

test('cancel while the review is being made fails the run and stops its agents; a late deposit is turned away', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  // A reload (session.start again) leaves the run running.
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Running 8 lenses…/ })).toBeDefined()
  await ui.press({ key: 'cancel' })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: '⚠ Review cancelled.' })).toBeDefined()
  expect(w.stopped.length).toBe(8)
  const late = await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: w.spawns[0]!.agentId, findings: [] } as Parameters<
    typeof $.tool.call
  >[0])
  expect(late.result).toMatch(/^rejected: this review run is no longer collecting results/)
  await ui.unmount()
})

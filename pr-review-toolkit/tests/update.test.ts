import { expect, test } from 'claude-code/testing'
import { updateAnswer, updateReview } from '../hooks/lib/update'
import { setBodyNote } from '../hooks/lib/pane'
import { planPosting } from '../hooks/lib/posting'
import type { Board, RunState, Stage } from '../hooks/lib/types'
import { runOf } from './fixtures'

// F1 and F2 recommended, F3 in Other findings, F5 in Not posting; P1 a follow-up item.
const item = (id: string) => ({ id, title: id, severity: 'important', claim: id })
const board = (own = false) =>
  ({
    recommendedToPost: [item('F1'), item('F2')],
    discussionOnly: [item('F3')],
    alreadyCovered: [],
    discarded: [item('F5')],
    positiveObservations: [],
    followUp: { items: [{ id: 'P1', ask: 'x', status: 'partial', evidence: 'e' }] },
    reviewMeta: { reviewerIsAuthor: own, warnings: [] },
  }) as unknown as Board
const onBoard = (over: Partial<RunState> = {}): RunState => runOf({ stage: 'board', board: board(), selected: ['F1', 'F2'], ...over })
const onPreview = (over: Partial<RunState> = {}): RunState => {
  const run = onBoard({ stage: 'preview', event: 'COMMENT', drafts: [{ id: 'F1', kind: 'body', body: 'x' }], ...over })
  return { ...run, plan: planPosting(run, run.drafts, {}) }
}
const places = (run: RunState | null) => ({
  recommended: run!.board!.recommendedToPost.map((i) => i.id),
  other: run!.board!.discussionOnly.map((i) => i.id),
  not: run!.board!.discarded.map((i) => i.id),
})

test("items move and are selected by the buttons' rules; an id already as asked stays", () => {
  const out = updateReview(onBoard(), { restore: ['F5'], promote: ['F5', 'F3'], demote: ['F2'], dismiss: ['F1'], select: ['F3', 'P1'] })
  expect(places(out.run)).toEqual({ recommended: ['F3', 'F5'], other: ['F2'], not: ['F1'] })
  expect(out.run!.selected).toEqual(['F5', 'F3', 'P1'])
  expect(out.run!.dismissed).toEqual(['F1'])
  // Promoting selected F3, so selecting it must not toggle it off.
  expect(out.refused).toEqual(['select F3: it is already selected'])
  expect(updateReview(onBoard(), { deselect: ['F1'] }).run!.selected).toEqual(['F2'])
})

test('a refused change says why, and the others still apply', () => {
  const run = onBoard({ posted: ['F2'] })
  const out = updateReview(run, {
    promote: ['F5', 'F1', 'P1'],
    restore: ['F1'],
    dismiss: ['F2', 'F9'],
    select: ['F3'],
    demote: 'F1',
    event: 'MERGE',
    body: '/hold',
  })
  expect(out.refused).toEqual([
    'restore F1: it is in Recommended',
    'promote F5: it is in Not posting; restore it first',
    'promote F1: it is in Recommended',
    'promote P1: a follow-up item can only be selected or deselected',
    'demote: must be an array of ids',
    'dismiss F2: it has been posted',
    'dismiss F9: there is no such item on the board',
    'select F3: only Recommended findings and follow-up items can be selected; promote it first',
    'event: must be one of COMMENT, REQUEST_CHANGES, APPROVE',
  ])
  expect(out.changed).toEqual(['body: set'])
  expect(out.run).toEqual({ ...run, bodyNote: '/hold', fromChat: { body: true } })
  expect(updateAnswer(out)).toMatch(/^Changed:\n- body: set\nRefused:\n- restore F1/)
})

test("the event and body carry chat's mark; so does clearing the body, until the pane saves it", () => {
  const set = updateReview(onBoard(), { event: 'APPROVE', body: ' /hold\r\nuntil Monday \n' }).run!
  expect(set).toMatchObject({ event: 'APPROVE', bodyNote: '/hold\nuntil Monday', fromChat: { event: true, body: true } })
  const cleared = updateReview(set, { body: '' }).run!
  expect(cleared.bodyNote).toBeUndefined()
  expect(cleared.fromChat).toEqual({ event: true, body: true })
  expect(setBodyNote(cleared, '', 'pane')!.fromChat).toEqual({ event: true })
})

test('while drafting and in the preview only the event and body change', () => {
  for (const run of [onBoard({ stage: 'drafting', event: 'COMMENT' }), onPreview()]) {
    const out = updateReview(run, { dismiss: ['F1'], select: ['P1'], startDraft: true, event: 'REQUEST_CHANGES', body: 'b' })
    expect(out.changed).toEqual(['event: REQUEST_CHANGES', 'body: set'])
    expect(out.refused).toHaveLength(3)
    expect(out.run!.stage).toBe(run.stage)
  }
  expect(updateReview(onPreview(), { dismiss: ['F1'] }).refused[0]).toContain('Edit in the pane goes back to the board and drops the drafts')
})

test('nothing changes with no run, or in a stage that is closed', () => {
  expect(updateReview(null, { body: 'b' }).refused).toEqual(['No review is in progress; /review-pr starts one.'])
  for (const stage of ['finding', 'posting', 'done', 'failed'] as Stage[]) {
    const run = onBoard({ stage })
    const out = updateReview(run, { dismiss: ['F1'], event: 'APPROVE', body: 'b', startDraft: true })
    expect(out.run).toBe(run)
    expect(out.refused).toHaveLength(1)
  }
})

test('a read-only run moves items but takes no event, body or drafts', () => {
  const out = updateReview(onBoard({ readOnly: 'The checkout has moved.' }), { dismiss: ['F1'], event: 'APPROVE', body: 'b', startDraft: true })
  expect(out.changed).toEqual(['dismiss F1: dismissed to Not posting'])
  expect(out.refused).toEqual(['event: The checkout has moved.', 'body: The checkout has moved.', 'startDraft: The checkout has moved.'])
})

test('your own PR takes only Comment', () => {
  const out = updateReview(onBoard({ board: board(true) }), { event: 'APPROVE' })
  expect(out.refused).toEqual(['event: GitHub takes only COMMENT on your own PR'])
  expect(out.run!.event).toBe(null)
})

test('startDraft drafts the selection, or previews an approval or body text alone', () => {
  const drafting = updateReview(onBoard(), { deselect: ['F2'], event: 'APPROVE', startDraft: true })
  expect(drafting).toMatchObject({ drafting: true, run: { stage: 'drafting', selected: ['F1'], event: 'APPROVE' } })
  const none = onBoard({ selected: [] })
  expect(updateReview(none, { body: '/hold', startDraft: true })).toMatchObject({
    drafting: false,
    run: { stage: 'preview', event: 'COMMENT', plan: { body: '/hold' } },
  })
  expect(updateReview(none, { event: 'APPROVE', startDraft: true }).run).toMatchObject({ stage: 'preview', event: 'APPROVE', plan: { body: '' } })
  const empty = updateReview(none, { event: 'REQUEST_CHANGES', startDraft: true })
  expect(empty.run!.stage).toBe('board')
  expect(empty.refused).toEqual(['startDraft: nothing is selected, and there is no approval or review body text to preview'])
})

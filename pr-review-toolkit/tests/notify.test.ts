import { expect, test } from 'claude-code/testing'
import { runNotice, sessionName } from '../hooks/lib/notify'
import { buildBoard } from '../hooks/lib/board'
import { CANCELLED, INTERRUPTED } from '../hooks/lib/cleanup'
import type { BoardItem, RunState } from '../hooks/lib/types'
import { runOf } from './fixtures'

const item = (id: string, severity: BoardItem['severity']): BoardItem => ({ id, title: id, severity })
const board = { ...buildBoard(runOf(), []), recommendedToPost: [item('F1', 'critical'), item('F2', 'important')], discussionOnly: [item('F3', 'suggestion')] }
const at = (stage: RunState['stage'], over: Partial<RunState> = {}): RunState => runOf({ stage, ...over })

test('runNotice: the board ready, a failure, and the end of posting notify; nothing else does', () => {
  const cases: [string, RunState | null, RunState, string | null][] = [
    ['board ready', at('challenging'), at('board', { board }), 'Review ready: 2 recommended (1 critical), 1 other'],
    ['failed', at('finding'), at('failed', { error: 'No review lens completed.' }), 'Review failed: No review lens completed.'],
    ['cancelled', at('finding'), at('failed', { error: CANCELLED }), null],
    ['posted', at('posting'), at('done'), 'Review posted'],
    ['posting failed', at('posting'), at('preview', { error: 'Posting failed: 500' }), 'Posting failed: 500'],
    ['an error on several lines', at('posting'), at('preview', { error: 'Posting failed:\r\n\n   500  \n' }), 'Posting failed: 500'],
    ['an error with a long run of spaces', at('posting'), at('preview', { error: `a${' '.repeat(100000)}b` }), `a${' '.repeat(298)}…`],
    ['posting interrupted', at('posting'), at('done', { error: INTERRUPTED }), INTERRUPTED],
    ['a challenge on the board', at('board', { board }), at('board', { board, groups: [] }), null],
    ['drafting', at('board', { board }), at('drafting', { board }), null],
    ['a resume', null, at('board', { board }), null],
    ['another run', at('challenging', { runId: 'r0' }), at('board', { board }), null],
  ]
  for (const [name, before, after, text] of cases) {
    const notice = runNotice(before, after)
    expect({ name, text: notice?.text ?? null }).toEqual({ name, text })
    if (notice) expect(notice).toMatchObject({ title: 'o/r#1', key: 'review-r1' })
  }
})

test('runNotice: a failure before the PR is known is headed PR review', () => {
  const unresolved = { ...runOf().pr, number: 0 }
  expect(runNotice(at('preparing', { pr: unresolved }), at('failed', { pr: unresolved, error: 'not a PR checkout' }))?.title).toBe('PR review')
})

test('sessionName: named once, as the PR resolves', () => {
  expect(sessionName(at('preparing'), at('selecting'))).toBe('Review o/r#1')
  expect(sessionName(at('selecting'), at('finding'))).toBeNull()
  expect(sessionName(at('preparing'), at('failed', { error: 'x' }))).toBeNull()
  expect(sessionName(null, at('selecting'))).toBeNull()
})

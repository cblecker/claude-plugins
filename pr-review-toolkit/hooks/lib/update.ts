import type { BoardSection, ReviewEvent, RunState } from './types'
import { isOnBoard, isWorking } from './types'
import { findItem } from './board'
import { BODY_MAX } from './posting'
import {
  demoteItem,
  dismissItem,
  eventAllowed,
  noteText,
  previewWithoutDrafts,
  promoteItem,
  restoreItem,
  selectable,
  setBodyNote,
  startDrafting,
  toggleSelect,
} from './pane'

// update_review: the review changed from chat, by the rules of the pane's own controls.
// Pure. Each change applies on its own, and the answer names what changed and what was
// refused, and why.

export type ReviewUpdate = {
  restore?: string[]
  promote?: string[]
  demote?: string[]
  dismiss?: string[]
  select?: string[]
  deselect?: string[]
  event?: ReviewEvent
  body?: string
  startDraft?: boolean
}
// drafting: the run now collects drafts, so the answer carries the draft request.
export type Updated = { run: RunState | null; changed: string[]; refused: string[]; drafting: boolean }

type Apply = (run: RunState, id: string) => RunState | null
// A control, the sections the pane draws it in, and whether it is drawn on a posted item.
type Move = { key: 'restore' | 'promote' | 'demote' | 'dismiss'; from: BoardSection[]; onPosted: boolean; apply: Apply; done: string }
// Restore runs first, so one call can restore a finding and promote it.
const MOVES: Move[] = [
  { key: 'restore', from: ['alreadyCovered', 'discarded'], onPosted: true, apply: restoreItem, done: 'restored to Other findings' },
  { key: 'promote', from: ['discussionOnly'], onPosted: true, apply: promoteItem, done: 'promoted to Recommended and selected' },
  { key: 'demote', from: ['recommendedToPost'], onPosted: false, apply: demoteItem, done: 'demoted to Other findings' },
  { key: 'dismiss', from: ['recommendedToPost', 'discussionOnly'], onPosted: false, apply: dismissItem, done: 'dismissed to Not posting' },
]
const SECTION_WORDS: Record<BoardSection, string> = {
  recommendedToPost: 'Recommended',
  discussionOnly: 'Other findings',
  alreadyCovered: 'Not posting',
  discarded: 'Not posting',
}
const EVENTS: readonly string[] = ['COMMENT', 'REQUEST_CHANGES', 'APPROVE']

// Why nothing of the review can change now, or null.
function closed(run: RunState | null): string | null {
  if (!run) return 'No review is in progress; /review-pr starts one.'
  if (isWorking(run)) return 'The review is still being made; it can be changed once its board is ready.'
  if (run.stage === 'posting') return 'The review is being posted.'
  if (run.stage === 'done') return 'This review has been posted.'
  return isOnBoard(run) && run.board ? null : 'This review failed or was cancelled; /review-pr starts a new one.'
}

const itemsClosed = (run: RunState): string | null =>
  run.stage === 'drafting'
    ? 'comments are being drafted; Back to board in the pane drops them'
    : run.stage === 'preview'
      ? 'the preview is open; Edit in the pane goes back to the board and drops the drafts'
      : null

export function updateReview(given: RunState | null, input: Record<string, unknown>): Updated {
  const out: Updated = { run: given, changed: [], refused: [], drafting: false }
  const shut = closed(given)
  if (shut || !given) {
    out.refused.push(shut ?? '')
    return out
  }
  let run = given
  const refuse = (what: string, why: string) => {
    out.refused.push(`${what}: ${why}`)
  }
  const take = (next: RunState | null, what: string, done: string) => {
    if (!next || next === run) {
      refuse(what, 'it does not apply now')
      return
    }
    run = next
    out.changed.push(`${what}: ${done}`)
  }
  // The ids a field names, each once; none when the field is absent, malformed, or the
  // stage takes no item changes.
  const ids = (key: string): string[] => {
    const value = input[key]
    if (value === undefined) return []
    if (!Array.isArray(value) || value.some((id) => typeof id !== 'string')) {
      refuse(key, 'must be an array of ids')
      return []
    }
    const why = value.length ? itemsClosed(run) : null
    if (why) {
      refuse(`${key} ${value.map(shortId).join(', ')}`, why)
      return []
    }
    return [...new Set(value as string[])]
  }

  for (const { key, from, onPosted, apply, done } of MOVES) {
    for (const id of ids(key)) {
      const what = `${key} ${shortId(id)}`
      const section = findItem(run.board!, id)?.section
      if (isFollowUp(run, id)) refuse(what, 'a follow-up item can only be selected or deselected')
      else if (!section) refuse(what, 'there is no such item on the board')
      else if (!onPosted && run.posted.includes(id)) refuse(what, 'it has been posted')
      else if (!from.includes(section))
        refuse(what, `it is in ${SECTION_WORDS[section]}${key === 'promote' && section !== 'recommendedToPost' ? '; restore it first' : ''}`)
      else take(apply(run, id), what, done)
    }
  }

  // toggleSelect flips, so an id already as asked is left alone.
  for (const key of ['select', 'deselect'] as const) {
    for (const id of ids(key)) {
      const what = `${key} ${shortId(id)}`
      if (!isFollowUp(run, id) && !findItem(run.board!, id)) refuse(what, 'there is no such item on the board')
      else if (run.posted.includes(id)) refuse(what, 'it has been posted')
      else if (run.selected.includes(id) === (key === 'select')) refuse(what, `it is already ${key}ed`)
      else if (!selectable(run, id)) refuse(what, 'only Recommended findings and follow-up items can be selected; promote it first')
      else take(toggleSelect(run, id), what, 'done')
    }
  }

  if (input.event !== undefined) {
    const event = input.event as ReviewEvent
    if (!EVENTS.includes(event)) refuse('event', `must be one of ${EVENTS.join(', ')}`)
    else if (run.readOnly) refuse('event', run.readOnly)
    else if (!eventAllowed(run, event)) refuse('event', 'GitHub takes only COMMENT on your own PR')
    else if (run.event === event) refuse('event', `it is already ${event}`)
    else take({ ...run, event, fromChat: { ...run.fromChat, event: true } }, 'event', event)
  }

  if (input.body !== undefined) {
    if (typeof input.body !== 'string') refuse('body', 'must be text')
    else if (run.readOnly) refuse('body', run.readOnly)
    else if (input.body.length > BODY_MAX) refuse('body', `GitHub takes at most ${BODY_MAX} characters`)
    else if (noteText(input.body) === (run.bodyNote ?? '')) refuse('body', run.bodyNote ? 'it already says that' : 'it is already empty')
    else take(setBodyNote(run, input.body, 'chat'), 'body', noteText(input.body) ? 'set' : 'cleared')
  }

  if (input.startDraft === true) {
    const why = itemsClosed(run) ?? run.readOnly
    const drafting = startDrafting(run)
    const preview = previewWithoutDrafts(run)
    if (why) refuse('startDraft', why)
    else if (drafting) {
      take(drafting, 'startDraft', `collecting drafts for ${drafting.selected.join(', ')}`)
      out.drafting = true
    } else if (preview !== run) take(preview, 'startDraft', 'nothing is selected, so the preview is open with no comments')
    else refuse('startDraft', 'nothing is selected, and there is no approval or review body text to preview')
  }

  out.run = run
  return out
}

const shortId = (id: unknown): string => String(id).slice(0, 20)
const isFollowUp = (run: RunState, id: string): boolean => !!run.board?.followUp?.items.some((i) => i.id === id)

// The tool's answer.
export function updateAnswer(out: Updated): string {
  const list = (title: string, lines: string[]): string[] => (lines.length ? [title, ...lines.map((l) => `- ${l}`)] : [])
  const lines = [...list('Changed:', out.changed), ...list('Refused:', out.refused)]
  if (!lines.length) return 'Nothing was asked for, so nothing changed.'
  return [...lines, ...(out.changed.length ? ['Nothing posts until the user presses Post this review in the pane.'] : [])].join('\n')
}

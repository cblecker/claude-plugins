import type { RunState } from './types'
import { isWorking } from './types'

// How a review run ends before it finishes: the pane's cancel, a session that ends
// (/clear, /resume, exit), and a reload that finds a run mid-post. Pure: every change
// takes the run as it is at the write and returns it unchanged when it does not apply.

export const CANCELLED = 'Cancelled'
export const POSTING_REFUSAL = 'Posting is in progress; wait for it to finish.'
export const INTERRUPTED = 'Posting was interrupted; check the PR.'

// A run's id: what detached work and deposits check before they write.
export const newRunId = (): string => 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)

// A run still being made or being posted: it must not be replaced.
export function inFlightError(run: RunState | null): string | null {
  if (run?.stage === 'posting') return `The review of ${run.handle} is being posted; wait for posting to finish.`
  return isWorking(run) ? `A review run is already in progress for ${run!.handle}; cancel it in the review pane first.` : null
}

// The pane's cancel. Open while the run is being made, on the board, drafting or
// previewing; refused while posting, since a post cannot be taken back.
export type Cancel = { run: RunState | null; refused?: string }
export function cancelRun(run: RunState | null): Cancel {
  if (!run) return { run }
  if (run.stage === 'posting') return { run, refused: POSTING_REFUSAL }
  if (!cancellable(run)) return { run }
  return { run: { ...run, stage: 'failed', error: CANCELLED } }
}

// Whether the pane offers cancel: the stages a run can still be abandoned in.
export const cancellable = (run: RunState | null): boolean =>
  !!run && (isWorking(run) || run.stage === 'board' || run.stage === 'drafting' || run.stage === 'preview')

// A reload (session.start) loses the module variables a post ran in, so a run found
// posting has no live post. Its outcomes are unknown and no ids were recorded, so it
// ends as done with a warning, never back at a preview that posts the same review again.
export function recoverPosting(run: RunState | null): RunState | null {
  if (!run || run.stage !== 'posting') return run
  return { ...run, stage: 'done', error: INTERRUPTED }
}

import type { RunState } from './types'
import { isWorking } from './types'
import { CANCELLED } from './cleanup'
import { oneLine } from './text'

// What the person hears about a run without watching it: a native notification when a
// review they started in the background ends (its board is ready, or it failed) and when
// posting ends, and the session's name once the PR is known.

export type RunNotice = { title: string; text: string; key: string }

// A write that moves one run to another stage; a resume (no `before`) or a new run is none.
const stageChange = (before: RunState | null, after: RunState | null): before is RunState =>
  !!before && !!after && before.runId === after.runId && before.stage !== after.stage
const title = (run: RunState): string => (run.pr.number ? run.handle : 'PR review')

// The notice a write of the run raises, or null. The person's own Cancel raises none.
export function runNotice(before: RunState | null, after: RunState | null): RunNotice | null {
  if (!stageChange(before, after) || !after) return null
  const base = { title: title(after), key: `review-${after.runId}` }
  const made = isWorking(before)
  if (made && after.stage === 'board' && after.board) {
    const b = after.board
    const critical = b.recommendedToPost.filter((i) => i.severity === 'critical').length
    return {
      ...base,
      text: `Review ready: ${b.recommendedToPost.length} recommended${critical ? ` (${critical} critical)` : ''}, ${b.discussionOnly.length} other`,
    }
  }
  if (made && after.stage === 'failed' && after.error !== CANCELLED) return { ...base, text: `Review failed: ${oneLine(after.error ?? 'unknown error', 300)}` }
  if (before.stage === 'posting' && after.stage !== 'posting') return { ...base, text: after.error ? oneLine(after.error, 300) : 'Review posted' }
  return null
}

// The session's name, on the write that takes a run out of `preparing` with its PR
// resolved; null on any other, so a run names it once.
export function sessionName(before: RunState | null, after: RunState | null): string | null {
  if (!stageChange(before, after) || !after || before.stage !== 'preparing' || after.stage === 'failed' || !after.pr.number) return null
  return oneLine(`Review ${after.handle}`, 120)
}

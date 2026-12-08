import type { RunState } from './types'
import { isWorking } from './types'
import { CANCELLED } from './cleanup'
import { clean } from './text'

// What the person hears about a run without watching it: a native notification when a
// review they started in the background ends (its board is ready, or it failed) and when
// posting ends, and the session's name once the PR is known.

export type RunNotice = { title: string; text: string; key: string }

// One line of untrusted text (a PR title, an error quoting GitHub), its control
// characters gone: a terminal sends a notification's text as given.
const one = (text: string, max = 300): string => {
  const flat = clean(text).replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}
const handle = (run: RunState): string => (run.pr.number ? `${run.pr.owner}/${run.pr.repo}#${run.pr.number}` : 'PR review')

// The notice a write of the run raises, or null. Only a change within one run counts: a
// resume (no `before`) or a new run raises none. The person's own Cancel raises none.
export function runNotice(before: RunState | null, after: RunState | null): RunNotice | null {
  if (!before || !after || before.runId !== after.runId || before.stage === after.stage) return null
  const base = { title: handle(after), key: `review-${after.runId}` }
  if (isWorking(before) && after.stage === 'board' && after.board) {
    const b = after.board
    const critical = b.recommendedToPost.filter((i) => i.severity === 'critical').length
    return { ...base, text: `Review ready: ${b.recommendedToPost.length} recommended${critical ? ` (${critical} critical)` : ''}, ${b.discussionOnly.length} other` }
  }
  if (isWorking(before) && after.stage === 'failed' && after.error !== CANCELLED) return { ...base, text: `Review failed: ${one(after.error ?? 'unknown error')}` }
  if (before.stage === 'posting' && after.stage !== 'posting') return { ...base, text: after.error ? one(after.error) : 'Review posted' }
  return null
}

// The session's name for a run whose PR is resolved: the first write that leaves
// `preparing` for a later stage. Null for any other write, so a run renames once.
export function sessionName(before: RunState | null, after: RunState | null): string | null {
  if (!before || !after || before.runId !== after.runId || before.stage !== 'preparing' || after.stage === 'preparing' || after.stage === 'failed' || !after.pr.number) return null
  return one(`Review ${handle(after)}`)
}

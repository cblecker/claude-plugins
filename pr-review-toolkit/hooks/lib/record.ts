import type { ResumePointer, RunState, Slot } from './types'
import { isOnBoard, settleChallenges } from './types'
import { INTERRUPTED } from './cleanup'

// The run record: what one review did, written as JSON files in the plugin data folder
// (kept across plugin updates), one file per stage the run reached. Files are flat and
// named by run, so nothing needs a folder made: `review-<runId>-<n>-<stage>.json`.
// `$.fs.write` caps a write at 4 MiB, so an oversized file keeps its summary only.

export const RECORD_MAX = 4 * 1024 * 1024 - 1024
export const recordPrefix = (runId: string): string => `review-${runId}-`

const STAGE_ORDER = ['preparing', 'selecting', 'finding', 'grouping', 'challenging', 'board', 'drafting', 'preview', 'posting', 'done', 'failed']

// One agent as the record keeps it.
const agentOf = (key: string, s: Slot) => ({
  key,
  role: s.role,
  ...(s.lens ? { lens: s.lens } : {}),
  ...(s.groupIds ? { groups: s.groupIds } : {}),
  status: s.status,
  deposited: s.deposited,
  agentId: s.agentId,
  startedAt: s.startedAt,
  endedAt: s.endedAt,
  durationMs: s.startedAt && s.endedAt ? s.endedAt - s.startedAt : undefined,
  reason: s.reason,
  usage: s.usage,
})

// The totals the pane's footer and the record share: agents, tokens, cost, time.
export function totals(run: RunState, now: number) {
  const slots = Object.values(run.slots)
  const usd = slots.reduce((n, s) => n + (s.usage?.usd ?? 0), 0)
  // A running agent counts by its live token reading until its usage is known.
  const tokens = slots.reduce((n, s) => n + (s.usage ? s.usage.input + s.usage.output + s.usage.cacheRead + s.usage.cacheWrite : (s.tokens ?? 0)), 0)
  return {
    agents: slots.filter((s) => s.agentId).length,
    tokens,
    usd: Math.round(usd * 10000) / 10000,
    elapsedMs: run.startedAt ? Math.max(0, now - run.startedAt) : 0,
  }
}

// The file a stage change writes, or null when the stage did not change. The first stage
// file of a run carries its inputs; each later one the run as it stood, with its agents
// and totals.
export function recordFile(prev: RunState | null, next: RunState | null, now: number): { name: string; text: string } | null {
  if (!next || (prev && prev.runId === next.runId && prev.stage === next.stage)) return null
  const n = STAGE_ORDER.indexOf(next.stage)
  const body = {
    v: 3,
    runId: next.runId,
    stage: next.stage,
    at: now,
    handle: next.handle,
    headSha: next.pr.headSha,
    mergeBase: next.mergeBase,
    ...(next.error ? { error: next.error } : {}),
    totals: totals(next, now),
    agents: Object.entries(next.slots).map(([k, s]) => agentOf(k, s)),
    run: next,
  }
  let text = JSON.stringify(body)
  if (text.length > RECORD_MAX) text = JSON.stringify({ ...body, run: undefined, truncated: true })
  return { name: `${recordPrefix(next.runId)}${String(n).padStart(2, '0')}-${next.stage}.json`, text }
}

// ---- resume ----

// The run's latest state, rewritten on every change: what --resume rebuilds the run from.
export const latestName = (runId: string): string => `${recordPrefix(runId)}run.json`
export function latestFile(run: RunState): { name: string; text: string } | null {
  const text = JSON.stringify(run)
  return text.length > RECORD_MAX ? null : { name: latestName(run.runId), text }
}
// The session-keyed pointer, for a resume whose kept value did not come back.
export const sessionPointerName = (sessionId: string): string => `resume-${sessionId.replace(/[^A-Za-z0-9_-]/g, '')}.json`

// A pointer read defensively: the transcript is a file anyone can edit.
export function readPointer(value: unknown): ResumePointer | null {
  const v = value as Partial<ResumePointer> | null
  return v && v.v === 3 && typeof v.runId === 'string' && /^r[0-9a-z]+$/.test(v.runId) && typeof v.recordDir === 'string' && v.recordDir
    ? { v: 3, runId: v.runId, recordDir: v.recordDir }
    : null
}

// A saved run read defensively, or null.
export function readSaved(text: string, runId: string): RunState | null {
  try {
    const run = JSON.parse(text) as RunState
    return run && run.v === 3 && run.runId === runId && run.slots && run.candidates && Array.isArray(run.groups) ? run : null
  } catch {
    return null
  }
}

export const RESUMED_STOPPED = 'The review was interrupted when the session ended; run /review-pr again.'

// The run as --resume brings it back: agents that were running are lost (they did not
// survive the session), and the stage settles with what had landed. A run being prepared
// or selected starts over; one still finding groups what it has, or fails with nothing;
// grouping runs again; challenges settle; a draft request is gone (back to the board, or
// the preview it was rewording); a post in flight ends as interrupted. A checkout that is
// gone or at another head makes the board read-only.
export type Restored = { run: RunState; regroup: boolean }
export function restoreRun(saved: RunState, ctx: { checkoutExists: boolean; head: string | null }): Restored {
  const slots = Object.fromEntries(
    Object.entries(saved.slots).map(([k, s]) => [
      k,
      s.status === 'running' || s.status === 'starting' || s.status === 'queued' ? { ...s, status: 'lost' as const, reason: 'the session ended' } : s,
    ]),
  )
  // On the board, a challenge that was in flight settles: its refuter is gone, and the
  // item keeps the verdict it had.
  const groups = isOnBoard(saved) ? settleChallenges(saved.groups) : saved.groups
  const { readOnly: _stale, ...base } = saved
  let run: RunState = { ...base, slots, groups }
  let regroup = false
  const readOnly = !ctx.checkoutExists
    ? 'The checkout this review ran in is gone, so the board is read-only.'
    : ctx.head !== saved.pr.headSha
      ? 'The checkout has moved since this review, so the board is read-only.'
      : undefined
  switch (saved.stage) {
    case 'preparing':
    case 'selecting':
      run = { ...run, stage: 'failed', error: RESUMED_STOPPED }
      break
    case 'finding':
      if (Object.values(slots).some((s) => s.role === 'finder' && s.deposited) && !readOnly) {
        run = { ...run, stage: 'grouping' }
        regroup = true
      } else run = { ...run, stage: 'failed', error: RESUMED_STOPPED }
      break
    case 'grouping':
      if (readOnly) run = { ...run, stage: 'failed', error: RESUMED_STOPPED }
      else regroup = true
      break
    case 'drafting':
      run = { ...run, stage: run.plan ? 'preview' : 'board', drafts: run.plan ? run.drafts : [] }
      break
    case 'posting':
      run = { ...run, stage: 'done', error: INTERRUPTED }
      break
    default:
      break
  }
  if (readOnly) {
    run = { ...run, readOnly }
    if (run.stage === 'preview') {
      const { plan: _plan, ...rest } = run
      run = { ...rest, stage: 'board' }
    }
  }
  return { run, regroup }
}

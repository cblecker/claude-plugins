import type { Candidate, Group, RunState, Slot, Usage } from './types'
import { isWorking } from './types'
import { buildBoard, DISMISSED, findItem, leadOf, replaceItem, routeGroup } from './board'
import { applyChecks } from './checks'
import type { CheckResults } from './checks'
import { dismissedUnchanged } from './memory'
import { RANK } from './rubric'
import type { Selection } from './select'
import type { Grouped } from './synthesis'
import { inFlightError } from './cleanup'

// The review as a state machine: pure reducers over the run, each returning the next run
// and the effects the engine (register.ts) carries out after the write. Every reducer
// takes the run as it is at the write and leaves it unchanged when its event does not
// apply (another run, a stage that moved on), so a late answer from detached work, or a
// second event for one agent, changes nothing.

export type Effect =
  | { kind: 'prepare'; full?: boolean } | { kind: 'select' } | { kind: 'group' }
  | { kind: 'spawn'; slot: string } | { kind: 'check'; ids: string[] }
  | { kind: 'stop'; agentId: string } | { kind: 'openPane' }
export type Step = { run: RunState | null; effects: Effect[]; refused?: string }

// The engine's bounds, read at each event: how many of the run's agents may run at once,
// how long one may run, and how much the refuters take on.
export type Limits = { now: number; capacity: number; deadlineMs: number; refuteCap: number; groupsPerRefuter: number; maxAttempts: number }
export const DEFAULT_LIMITS: Omit<Limits, 'now'> = { capacity: 8, deadlineMs: 15 * 60000, refuteCap: 12, groupsPerRefuter: 4, maxAttempts: 5 }

const same = (run: RunState | null, runId: string): run is RunState => !!run && run.runId === runId
// The stages in which the board exists and an on-demand challenge can run.
const ON_BOARD = ['board', 'drafting', 'preview']
const alive = (run: RunState): boolean => isWorking(run) || ON_BOARD.includes(run.stage)
const keep = (run: RunState | null): Step => ({ run, effects: [] })
const settled = (s: Slot): boolean => s.status === 'done' || s.status === 'failed' || s.status === 'lost'
const active = (s: Slot): boolean => s.status === 'starting' || s.status === 'running'

// The spawn name of a slot: the run and the slot, so a reload can find the agent of a slot
// whose id never got written.
export const spawnName = (runId: string, key: string): string => `prt-${runId}-${key.replace(/[^A-Za-z0-9_-]/g, '-')}`
// The spawn's description carries the name too: the list gives a description back as it
// was given, a name not always.
export const spawnDescription = (runId: string, key: string, what: string): string => `PR review: ${what} [${spawnName(runId, key)}]`

// ---- start ----

// A run being prepared: what the pane shows until prepare answers.
export function preparingRun(runId: string, now: number): RunState {
  return {
    v: 3, runId, handle: 'this checkout', stage: 'preparing', warnings: [], startedAt: now,
    pr: { owner: '', repo: '', number: 0, title: '', body: '', author: '', state: '', baseRef: '', headSha: '' },
    checkoutPath: '', mergeBase: '', baseAheadCount: 0, reviewerLogin: '',
    diff: { nameStatus: '', numstat: '', shortstat: '' },
    summary: { scale: '', notableAreas: [], shapeUnavailable: true }, scope: { mode: 'full' },
    lenses: [], lensSource: 'selector', threads: [], threadCollectionFailed: false, reviews: [], reviewsCollectionFailed: false,
    followUp: null, prior: [], slots: {}, candidates: {}, nextCandidate: 1, positives: {}, verdicts: null, groups: [], dismissed: [],
    selected: [], drafts: [], event: null, posted: [],
  }
}

// /review-pr: a new run, unless one is being made or posted. `full`: "Review everything",
// a full review even where a follow-up would review only what changed.
export function begin(cur: RunState | null, runId: string, now: number, full = false): Step {
  const busy = inFlightError(cur)
  if (busy) return { run: cur, effects: [], refused: busy }
  return { run: { ...preparingRun(runId, now), ...(full ? { fullReview: true as const } : {}) }, effects: [...stopAll(cur), { kind: 'prepare', ...(full ? { full } : {}) }] }
}

// Prepare answered: the run, or why there is none.
export function prepared(cur: RunState | null, runId: string, out: { run: RunState } | { error: string }): Step {
  if (!same(cur, runId) || cur.stage !== 'preparing') return keep(cur)
  if ('error' in out) return keep({ ...cur, stage: 'failed', error: out.error })
  return { run: { ...out.run, runId, startedAt: cur.startedAt, stage: 'selecting' }, effects: [{ kind: 'select' }] }
}

// The lenses chosen: one finder slot each, and the verifier on a follow-up.
export function selected(cur: RunState | null, runId: string, selection: Selection & { source: RunState['lensSource']; reason?: string }, limits: Limits): Step {
  if (!same(cur, runId) || cur.stage !== 'selecting') return keep(cur)
  const slots: Record<string, Slot> = {}
  // A follow-up with nothing changed since the last review has nothing for the lenses.
  const nothingChanged = cur.scope.mode === 'delta' && cur.scope.files.length === 0
  if (!nothingChanged) for (const l of selection.lenses) slots[`lens:${l.name}`] = { role: 'finder', lens: l.name, status: 'queued', deposited: false }
  if (cur.followUp) slots.verifier = { role: 'verifier', status: 'queued', deposited: false }
  const run: RunState = {
    ...cur, stage: 'finding', slots, lensSource: selection.source,
    lenses: selection.lenses.map((l) => ({ name: l.name, effort: l.effort, rationale: l.rationale })),
    summary: { ...cur.summary, notableAreas: selection.shape?.notableAreas ?? [] },
  }
  // With no agent to wait for (nothing changed since the last review), the run moves on.
  return advance(run, limits)
}

// ---- agents ----

// Queued slots start, up to the capacity left: each is reserved ('starting') here and
// spawned by the engine.
export function pump(run: RunState, limits: Limits, effects: Effect[] = []): Step {
  if (!alive(run)) return { run, effects }
  let room = limits.capacity - Object.values(run.slots).filter(active).length
  if (room <= 0) return { run, effects }
  const slots = { ...run.slots }
  const out = [...effects]
  for (const [key, s] of Object.entries(slots)) {
    if (room <= 0) break
    if (s.status !== 'queued') continue
    slots[key] = { ...s, status: 'starting', startedAt: limits.now }
    out.push({ kind: 'spawn', slot: key })
    room--
  }
  // Nothing started: the run stays the same object, so the write changes nothing.
  return out.length === effects.length ? { run, effects } : { run: { ...run, slots }, effects: out }
}

export type SpawnOutcome = { agentId: string } | { deny: string } | { threw: string }
// How the engine words a spawn refused for the concurrency limit: the one throw worth a retry.
export const AT_LIMIT = /running at once/i

// A spawn answered: the slot runs under its agent id; a refusal fails it; a throw (the
// concurrency limit) queues it again, until it has been refused maxAttempts times.
export function spawned(cur: RunState | null, runId: string, key: string, out: SpawnOutcome, limits: Limits): Step {
  const wanted = same(cur, runId) && alive(cur) ? cur.slots[key] : undefined
  // The tick adopted this agent already (a slow spawn answer): nothing changes.
  if (wanted?.status === 'running' && 'agentId' in out && wanted.agentId === out.agentId) return keep(cur)
  // An agent nobody wants any more (a cancelled run, a slot that moved on) is stopped.
  if (!cur || !wanted || wanted.status !== 'starting') return 'agentId' in out ? { run: cur, effects: [{ kind: 'stop', agentId: out.agentId }] } : keep(cur)
  const s = wanted
  let slot: Slot
  if ('agentId' in out) slot = { ...s, status: 'running', agentId: out.agentId, startedAt: limits.now, deadlineAt: limits.now + limits.deadlineMs }
  else if ('deny' in out) slot = { ...s, status: 'failed', reason: `not started: ${out.deny}`, endedAt: limits.now }
  else if (!AT_LIMIT.test(out.threw)) slot = { ...s, status: 'failed', reason: `not started: ${out.threw}`, endedAt: limits.now }
  else {
    const attempts = (s.attempts ?? 0) + 1
    slot = attempts >= limits.maxAttempts ? { ...s, status: 'failed', attempts, reason: `not started: ${out.threw}`, endedAt: limits.now } : { ...s, status: 'queued', attempts }
  }
  const run = markRunning({ ...cur, slots: { ...cur.slots, [key]: slot } }, key)
  // A spawn refused at the limit retries at the next turn end or tick, not here.
  return slot.status === 'queued' ? keep(run) : advance(run, limits)
}

export type Ended = { failed?: string; usage?: Usage }

// An agent's run ended (its turn.complete): its slot is done when its deposit landed,
// failed otherwise. An agent the run does not know changes nothing.
export function agentEnded(cur: RunState | null, agentId: string, ended: Ended, limits: Limits): Step {
  const hit = cur ? Object.entries(cur.slots).find(([, s]) => s.agentId === agentId) : undefined
  if (!cur || !hit) return keep(cur)
  const [key, s] = hit
  const usage = ended.usage ?? s.usage
  if (settled(s)) return keep(usage === s.usage ? cur : { ...cur, slots: { ...cur.slots, [key]: { ...s, usage } } })
  const slot: Slot = s.deposited
    ? { ...s, status: 'done', endedAt: limits.now, ...(usage ? { usage } : {}) }
    : { ...s, status: 'failed', endedAt: limits.now, reason: ended.failed ?? 'ended without a report', ...(usage ? { usage } : {}) }
  return advance({ ...cur, slots: { ...cur.slots, [key]: slot } }, limits)
}

// What the engine reads of the session's agents at a tick: each agent by id with its
// status, and the ids by spawn name. Null when the list could not be read.
export type LiveAgents = { byId: Record<string, string>; byName: Record<string, string>; tokens?: Record<string, number> } | null
const ENDED = ['completed', 'failed', 'killed']
const START_GRACE_MS = 2 * 60000
// How long a just-spawned agent may be missing from the list before it counts as gone.
const LIST_GRACE_MS = 60000

// The tick: a slot past its deadline is stopped and fails; a running slot whose agent has
// ended or gone (a missed turn.complete) settles; a slot stuck starting (a reload lost its
// spawn) adopts its agent by name, or is queued again. Then the run moves on.
export function tick(cur: RunState | null, live: LiveAgents, limits: Limits): Step {
  if (!cur || !alive(cur)) return keep(cur)
  let run = cur
  const effects: Effect[] = []
  for (const [key, s] of Object.entries(cur.slots)) {
    let slot = s
    if (s.status === 'running' && s.deadlineAt !== undefined && limits.now > s.deadlineAt) {
      slot = { ...s, status: 'failed', endedAt: limits.now, reason: `timed out after ${Math.round(limits.deadlineMs / 60000)} minutes` }
      if (s.agentId) effects.push({ kind: 'stop', agentId: s.agentId })
    } else if (s.status === 'running' && live && s.agentId) {
      const status = live.byId[s.agentId]
      const tokens = live.tokens?.[s.agentId]
      const gone = status === undefined && (s.deposited || limits.now - (s.startedAt ?? 0) > LIST_GRACE_MS)
      if (gone || (status !== undefined && ENDED.includes(status))) {
        slot = s.deposited ? { ...s, status: 'done', endedAt: limits.now } : { ...s, status: status === undefined ? 'lost' : 'failed', endedAt: limits.now, reason: status === undefined ? 'its agent is gone' : 'ended without a report' }
      } else if (tokens !== undefined && tokens !== s.tokens) slot = { ...s, tokens }
    } else if (s.status === 'starting' && live && limits.now - (s.startedAt ?? 0) > START_GRACE_MS) {
      const id = live.byName[spawnName(cur.runId, key)]
      slot = id ? { ...s, status: 'running', agentId: id, deadlineAt: (s.startedAt ?? limits.now) + limits.deadlineMs } : { ...s, status: 'queued' }
    }
    if (slot !== s) run = { ...run, slots: { ...run.slots, [key]: slot } }
  }
  return advance(run, limits, effects)
}

// ---- stages ----

// The run moves on when the agents of its stage have settled: finding → grouping,
// challenging → the board; on the board, an on-demand challenge re-routes its item.
export function advance(run: RunState, limits: Limits, effects: Effect[] = []): Step {
  const slots = Object.values(run.slots)
  if (run.stage === 'finding') {
    const work = slots.filter((s) => s.role === 'finder' || s.role === 'verifier')
    if (!work.every(settled)) return pump(run, limits, effects)
    if (slots.some((s) => s.role === 'finder') && !slots.some((s) => s.role === 'finder' && s.deposited)) {
      const why = [...new Set(slots.filter((s) => s.role === 'finder').map((s) => s.reason).filter(Boolean))].slice(0, 2).join('; ')
      return { run: { ...run, stage: 'failed', error: `No review lens completed${why ? ` (${why})` : ''}. Check the finder model option, then run /review-pr again.` }, effects }
    }
    return { run: { ...run, stage: 'grouping' }, effects: [...effects, { kind: 'group' }] }
  }
  if (run.stage === 'challenging') {
    if (!slots.filter((s) => s.role === 'refuter').every(settled)) return pump(run, limits, effects)
    return routeRun(run, effects)
  }
  if (ON_BOARD.includes(run.stage) && run.board) {
    // A finished on-demand challenge moves its item where the rubric puts it now, unless
    // the person placed it; on the board, an item that leaves Recommended leaves the
    // selection (while drafting the selection is the drafts' and stays).
    let board = run.board
    let selected = run.selected
    let moved = false
    const groups = run.groups.map((g) => {
      if (g.challenge !== 'running' && g.challenge !== 'queued') return g
      const slot = newestRefuter(slots, g.id)
      if (!slot || !settled(slot)) return g
      // A re-challenge that failed keeps the verdict the group had.
      moved = true
      const done: Group = { ...g, challenge: slot.deposited || g.refutation ? 'done' : 'failed' }
      const routed = routeGroup(run, done, { dismissedUnchanged: (x) => dismissedUnchanged(run, x) })
      if (routed && findItem(board, g.id)) {
        const section = run.dismissed.includes(g.id) ? 'discarded' : run.placed?.[g.id] ?? routed.section
        board = replaceItem(board, run.dismissed.includes(g.id) ? { ...routed.item, routingNote: DISMISSED } : routed.item, section)
        if (run.stage === 'board' && section !== 'recommendedToPost') selected = selected.filter((id) => id !== g.id)
      }
      return done
    })
    return pump(moved ? { ...run, groups, board, selected } : run, limits, effects)
  }
  return pump(run, limits, effects)
}

// Check results land on the run's candidates.
export function checked(cur: RunState | null, runId: string, results: CheckResults): Step {
  if (!same(cur, runId)) return keep(cur)
  return keep(applyChecks(cur, results))
}

// The candidates the refuters take on, critical first, at most refuteCap: critical and
// important groups that no thread already covers, whose quote was found, and that no
// standing dismissal suppresses.
export function challengeable(run: RunState, group: Group): boolean {
  const lead = leadOf(group, run.candidates)
  if (!lead || lead.check?.quote === 'missing' || group.overlap?.status === 'already_covered') return false
  if (dismissedUnchanged(run, group)) return false
  return groupRank(run, group) < RANK.suggestion
}

// A group's severity rank, from the members whose quote was found (as the board reads it).
function groupRank(run: RunState, g: Group): number {
  const members = g.members.map((m) => run.candidates[m]).filter((c): c is Candidate => !!c)
  const anchored = members.filter((c) => c.check?.quote !== 'missing')
  return Math.min(...(anchored.length ? anchored : members).map((c) => RANK[c.severity]))
}

// Refuter slots for the given groups: one per file cluster, at most groupsPerRefuter
// groups each, so a refuter reads its files once.
export function refuterSlots(run: RunState, groups: Group[], limits: Limits, from = 1): Record<string, Slot> {
  const byPath = new Map<string, Group[]>()
  for (const g of groups) {
    const path = leadOf(g, run.candidates)?.path ?? 'PR'
    byPath.set(path, [...(byPath.get(path) ?? []), g])
  }
  const slots: Record<string, Slot> = {}
  let n = from
  let open: string[] = []
  const flush = () => { if (open.length) slots[`refuter:${n++}`] = { role: 'refuter', groupIds: open, status: 'queued', deposited: false }; open = [] }
  for (const gs of byPath.values()) {
    for (const g of gs) {
      if (open.length >= limits.groupsPerRefuter) flush()
      open.push(g.id)
    }
    // A cluster that fills a refuter on its own starts the next one fresh.
    if (open.length >= limits.groupsPerRefuter) flush()
  }
  flush()
  return slots
}

// The grouping answered: the groups are the run's, and the refuters are queued for the
// groups worth challenging; with none (or challenges skipped), the board is routed now.
export function grouped(cur: RunState | null, runId: string, out: Grouped, limits: Limits): Step {
  if (!same(cur, runId) || cur.stage !== 'grouping') return keep(cur)
  const { groupingError: _stale, ...rest } = cur
  const run: RunState = { ...rest, groups: out.groups, keptPositives: out.positives, groupingFailed: !!out.failed, ...(out.failed ? { groupingError: out.failed } : {}) }
  if (run.skipChallenges || limits.refuteCap <= 0) return routeRun(run)
  const picked = run.groups.filter((g) => challengeable(run, g))
    .sort((a, b) => groupRank(run, a) - groupRank(run, b) || Number(a.id.slice(1)) - Number(b.id.slice(1)))
    .slice(0, limits.refuteCap)
  if (!picked.length) return routeRun(run)
  const ids = new Set(picked.map((g) => g.id))
  const groups = run.groups.map((g) => (ids.has(g.id) ? { ...g, challenge: 'queued' as const } : g))
  const slots = { ...run.slots, ...refuterSlots(run, picked, limits) }
  return pump({ ...run, groups, slots, stage: 'challenging' }, limits)
}

// "Skip challenges": the refuters still running are stopped, and the board is routed with
// what has landed.
export function skipChallenges(cur: RunState | null, limits: Limits): Step {
  if (!cur || cur.stage !== 'challenging') return keep(cur)
  const effects: Effect[] = []
  const slots = { ...cur.slots }
  for (const [key, s] of Object.entries(slots)) {
    if (s.role !== 'refuter' || settled(s)) continue
    if (s.agentId) effects.push({ kind: 'stop', agentId: s.agentId })
    slots[key] = { ...s, status: 'failed', endedAt: limits.now, reason: 'skipped' }
  }
  const groups = cur.groups.map((g) => (g.challenge === 'queued' || g.challenge === 'running') && !g.refutation ? { ...g, challenge: 'none' as const } : g)
  return routeRun({ ...cur, slots, groups, skipChallenges: true }, effects)
}

// The newest refuter of a group: an earlier one (skipped, failed) may hold it too.
export function newestRefuter(slots: readonly Slot[], groupId: string): Slot | undefined {
  return [...slots].reverse().find((s) => s.role === 'refuter' && s.groupIds?.includes(groupId))
}

// Why a group's challenge failed: its newest refuter's end, the last report the deposit
// tool rejected, and what the agent last wrote. Read when asked, so a final text that
// lands after the slot settled still shows. Undefined unless the newest refuter ended
// without a report on a group whose challenge failed, or on a re-challenge (`again`) of a
// group that keeps its earlier verdict.
export type ChallengeFailure = { again: boolean; reason: string } & Pick<Slot, 'lastRejection' | 'finalText'>
export function challengeFailure(run: RunState, group: Group | undefined): ChallengeFailure | undefined {
  if (!group || (group.challenge !== 'failed' && !group.refutation)) return undefined
  const slot = newestRefuter(Object.values(run.slots), group.id)
  if (!slot || slot.deposited || (slot.status !== 'failed' && slot.status !== 'lost')) return undefined
  return { again: !!group.refutation, reason: slot.reason ?? 'ended without a report', lastRejection: slot.lastRejection, finalText: slot.finalText }
}

// "Challenge" on a board item: one refuter for that group, now.
// The verdict the group had stays until a new one is accepted.
export function challenge(cur: RunState | null, groupId: string, limits: Limits): Step {
  if (!cur || cur.stage !== 'board' || cur.readOnly) return keep(cur)
  const g = cur.groups.find((x) => x.id === groupId)
  if (!g || g.challenge === 'queued' || g.challenge === 'running') return keep(cur)
  const n = Object.keys(cur.slots).filter((k) => k.startsWith('refuter:')).length + 1
  const slots = { ...cur.slots, [`refuter:${n}`]: { role: 'refuter' as const, groupIds: [groupId], status: 'queued' as const, deposited: false } }
  const groups = cur.groups.map((x) => (x.id === groupId ? { ...x, challenge: 'queued' as const } : x))
  return pump({ ...cur, slots, groups }, limits)
}

// The board: every group routed by the rubric; the recommendations start selected.
export function routeRun(run: RunState, effects: Effect[] = []): Step {
  const groups = run.groups.map((g) => (g.challenge === 'queued' || g.challenge === 'running') ? { ...g, challenge: g.refutation ? 'done' as const : 'failed' as const } : g)
  const routed = { ...run, groups }
  const board = buildBoard(routed, run.keptPositives ?? [], { dismissedUnchanged: (g) => dismissedUnchanged(routed, g) })
  return { run: { ...routed, board, stage: 'board', selected: board.recommendedToPost.map((i) => i.id) }, effects: [...effects, { kind: 'openPane' }] }
}

// Groups the engine hands a refuter, from its slot.
export const slotGroups = (run: RunState, slot: Slot): Group[] => run.groups.filter((g) => slot.groupIds?.includes(g.id))

// A refuter slot's groups are running once its agent started.
export function markRunning(run: RunState, key: string): RunState {
  const slot = run.slots[key]
  if (!slot || slot.role !== 'refuter' || slot.status !== 'running') return run
  return { ...run, groups: run.groups.map((g) => (slot.groupIds?.includes(g.id) && g.challenge === 'queued' ? { ...g, challenge: 'running' as const } : g)) }
}

// Cancel: the run fails as cancelled (cleanup.ts) and every agent it started is stopped.
export function stopAll(run: RunState | null): Effect[] {
  if (!run) return []
  return Object.values(run.slots).filter((s) => active(s) && s.agentId).map((s) => ({ kind: 'stop' as const, agentId: s.agentId! }))
}

// The candidates still without a check (grouping waits for them).
export const unchecked = (run: RunState): Candidate[] => Object.values(run.candidates).filter((c) => !c.check)

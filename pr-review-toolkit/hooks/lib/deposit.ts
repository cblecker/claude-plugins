import type { Candidate, QuoteCheck, Refutation, RunState, Slot } from './types'
import { validateFindings, validateVerdicts } from './validate'
import type { RefutationEntry } from './validate'
import type { CounterCheck } from './checks'
import { cutAt } from './text'

const lines = (q: string): string => q.split('\n').map((l) => l.trim()).filter(Boolean).join('\n')
// A counter-quote that is the finding's own quoted code, or part of it, shows nothing.
function repeatsFinding(run: RunState, members: string[], cq: { path: string; quote: string }): boolean {
  const q = lines(cq.quote)
  return members.some((m) => { const c = run.candidates[m]; return !!c?.quote && c.path === cq.path && lines(c.quote).includes(q) })
}

// Deposits: what an agent of the run reports through its deposit tool, matched to its
// slot by the agent id the tool call carries. Pure: each answers the text the agent reads
// and the run to store; a rejection returns the run it was given. A rejected deposit can
// be fixed and sent again; an accepted one is final.

const STOP = 'Do not resubmit.'
export const NOT_COLLECTING = `rejected: this review run is no longer collecting results. ${STOP}`
export const UNKNOWN_AGENT = `rejected: this agent is not part of the current review run. ${STOP}`
export const ACCEPTED = 'accepted. Your report is complete: end your turn now, with no further tool calls.'

// The slot an agent fills, by its id.
export function slotOf(run: RunState | null, agentId: string | undefined): [string, Slot] | null {
  if (!run || !agentId) return null
  const hit = Object.entries(run.slots).find(([, s]) => s.agentId === agentId)
  return hit ?? null
}

type Out = { answer: string; run: RunState | null; added: string[] }

// The answer to a deposit that fails validation: the errors to fix, at most ten.
export const fixThese = (errors: string[]): string => `rejected: ${errors.slice(0, 10).join('; ')}. Fix exactly these and call again.`

// What a refuter left behind besides its deposit, kept to say why its challenge failed
// (machine.ts challengeFailure): its last report that failed validation, and its final
// text. Kept only for a refuter that has not deposited.
const REJECTION_MAX = 300
export const FINAL_TEXT_MAX = 500
const cut = (text: string, max: number): string => (text.length > max ? cutAt(text, max) + '…' : text)
function undeposited(run: RunState | null, agentId: string | undefined): [string, Slot] | null {
  const hit = slotOf(run, agentId)
  return hit && hit[1].role === 'refuter' && !hit[1].deposited ? hit : null
}
export const keepsFinalText = (run: RunState | null, agentId: string): boolean => !!undeposited(run, agentId)
export function rejectRefutation(run: RunState | null, agentId: string | undefined, errors: string[]): { answer: string; run: RunState | null } {
  const answer = fixThese(errors)
  const hit = undeposited(run, agentId)
  if (!run || !hit) return { answer, run }
  return { answer, run: { ...run, slots: { ...run.slots, [hit[0]]: { ...hit[1], lastRejection: cut(answer.slice('rejected: '.length), REJECTION_MAX) } } } }
}
export function noteFinalText(run: RunState | null, agentId: string, text: string): RunState | null {
  const hit = undeposited(run, agentId)
  const said = text.trim()
  if (!run || !hit || !said) return run
  return { ...run, slots: { ...run.slots, [hit[0]]: { ...hit[1], finalText: cut(said, FINAL_TEXT_MAX) } } }
}

// An agent the run does not know yet may be one whose spawn has not been recorded: while
// a slot is still starting, it is told to call again rather than to stop.
export const NOT_READY = 'rejected: the review is still registering this agent. Call the tool again with the same input.'
export function unknownAgent(run: RunState | null): string {
  return run && Object.values(run.slots).some((s) => s.status === 'starting') ? NOT_READY : UNKNOWN_AGENT
}

// Why the slot cannot take a deposit of `role` now, or null when it can.
function refusal(run: RunState, slot: Slot, role: Slot['role'], stage: RunState['stage']): string | null {
  if (slot.role !== role) return `rejected: this tool is not for this agent. ${STOP}`
  if (slot.deposited) return `rejected: your report was already accepted. ${STOP}`
  if (run.stage !== stage || (slot.status !== 'running' && slot.status !== 'starting')) return NOT_COLLECTING
  return null
}

const withSlot = (run: RunState, key: string, slot: Slot): RunState => ({ ...run, slots: { ...run.slots, [key]: { ...slot, deposited: true } } })

// A lens's findings: each becomes a candidate with its own id (c<n>) at once, so the pane
// can show it; up to two positive observations are kept by lens. `added` names the new
// candidates, for the code checks.
export function applyFindings(run: RunState | null, agentId: string | undefined, input: unknown): Out {
  const hit = slotOf(run, agentId)
  if (!run || !hit) return { answer: unknownAgent(run), run, added: [] }
  const [key, slot] = hit
  const refused = refusal(run, slot, 'finder', 'finding')
  if (refused) return { answer: refused, run, added: [] }
  const v = validateFindings(input)
  if ('errors' in v) return { answer: fixThese(v.errors), run, added: [] }
  const lens = slot.lens ?? 'unknown'
  const candidates = { ...run.candidates }
  const added: string[] = []
  let next = run.nextCandidate
  for (const f of v.deposit.findings) {
    const c: Candidate = { ...f, id: `c${next++}`, lens }
    candidates[c.id] = c
    added.push(c.id)
  }
  return {
    answer: ACCEPTED,
    run: { ...withSlot(run, key, slot), candidates, nextCandidate: next, positives: { ...run.positives, [lens]: v.deposit.positiveObservations } },
    added,
  }
}

// The follow-up verifier's verdicts on the reviewer's earlier asks.
export function applyVerdicts(run: RunState | null, agentId: string | undefined, input: unknown): Out {
  const hit = slotOf(run, agentId)
  if (!run || !hit) return { answer: unknownAgent(run), run, added: [] }
  const [key, slot] = hit
  const refused = refusal(run, slot, 'verifier', 'finding')
  if (refused) return { answer: refused, run, added: [] }
  const v = validateVerdicts(input, run.followUp?.threads.map((t) => t.id) ?? [])
  if ('errors' in v) return { answer: fixThese(v.errors), run, added: [] }
  return { answer: ACCEPTED, run: { ...withSlot(run, key, slot), verdicts: v.verdicts }, added: [] }
}

// A refuter's verdicts, with each counter-quote's check (`counterChecks`, by group id, run
// by the engine against the head before this update). A refutation whose counter-quote
// was not found is contested: a refuter's word alone never routes a finding down.
export function applyRefutations(run: RunState | null, agentId: string | undefined, entries: RefutationEntry[], counterChecks: Record<string, CounterCheck>): Out {
  const hit = slotOf(run, agentId)
  if (!run || !hit) return { answer: unknownAgent(run), run, added: [] }
  const [key, slot] = hit
  // On-demand challenges land on the board, and while drafting or previewing.
  const stage = run.stage === 'challenging' ? 'challenging' : ['board', 'drafting', 'preview'].includes(run.stage) ? run.stage : 'challenging'
  const refused = refusal(run, slot, 'refuter', stage)
  if (refused) return { answer: refused, run, added: [] }
  const byId = new Map(entries.map((e) => [e.id, e]))
  const groups = run.groups.map((g) => {
    const e = byId.get(g.id)
    if (!e || !slot.groupIds?.includes(g.id)) return g
    // A counter-quote that only repeats the finding's own quoted code grounds nothing.
    const check = e.counterQuote && !repeatsFinding(run, g.members, e.counterQuote) ? counterChecks[g.id] : undefined
    const counterCheck: QuoteCheck | undefined = e.counterQuote ? check?.quote ?? (check ? 'unread' : 'missing') : undefined
    const grounded = counterCheck === 'ok' || counterCheck === 'moved'
    const counterQuote = e.counterQuote && counterCheck === 'moved' && check ? { ...e.counterQuote, line: check.line } : e.counterQuote
    const refutation: Refutation = {
      verdict: e.verdict === 'refuted' && !grounded ? 'contested' : e.verdict, reasoning: e.reasoning, severity: e.severity, introducedByPr: e.introducedByPr,
      ...(counterQuote ? { counterQuote, counterCheck } : {}), ...(e.tightenedClaim ? { tightenedClaim: e.tightenedClaim } : {}),
    }
    // The challenge settles when the refuter's run ends (machine.ts), not here.
    return { ...g, refutation }
  })
  return { answer: ACCEPTED, run: { ...withSlot(run, key, slot), groups }, added: [] }
}

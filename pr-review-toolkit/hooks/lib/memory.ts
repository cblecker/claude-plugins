import type { Group, PriorFinding, PrMeta, RunState } from './types'
import { findItem, leadOf } from './board'
import { cutAt } from './text'

// Per-PR memory: what earlier runs on a PR found and what the person did with each
// finding, kept in the plugin's store under one key per PR. The store is one JSON file
// shared by every session and capped at 4 MiB in all, so each PR's entry is compact and a
// PR untouched for MEMORY_MAX_AGE_DAYS is evicted.

export type PrMemory = {
  v: 1
  touchedAt: number
  // The head of the last run in which the person acted (posted or dismissed): the
  // delta-first baseline when GitHub has none.
  actedHead?: string
  findings: PriorFinding[]
}

export const MEMORY_MAX_FINDINGS = 200
export const MEMORY_MAX_AGE_DAYS = 90
// A finding's text as stored, so the store stays compact whatever an agent reported.
export const MEMORY_TITLE_MAX = 200
export const MEMORY_CLAIM_MAX = 1000
const DAY = 24 * 3600 * 1000

export const memoryKey = (pr: Pick<PrMeta, 'owner' | 'repo' | 'number'>): string => `pr:${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase()

// The code at a finding's location, compared by its quote's first characters.
export const QUOTE_PREFIX = 80
export const quotePrefix = (quote: string | undefined): string | undefined =>
  quote
    ? quote
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .join(' ')
        .slice(0, QUOTE_PREFIX)
    : undefined

const DISPOSITIONS: readonly string[] = ['posted', 'dismissed', 'parked', 'refuted']
const SEVERITIES: readonly string[] = ['critical', 'important', 'suggestion']

// A stored value read defensively: the store is a file anyone can edit, and an older
// version may have written it. Anything unusable reads as no memory.
export function readMemory(value: unknown): PrMemory | null {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  if (v.v !== 1 || !Array.isArray(v.findings)) return null
  const findings = v.findings.filter((f): f is PriorFinding => {
    const x = f as Record<string, unknown>
    return (
      !!x &&
      typeof x.id === 'string' &&
      typeof x.path === 'string' &&
      typeof x.title === 'string' &&
      typeof x.claim === 'string' &&
      typeof x.severity === 'string' &&
      SEVERITIES.includes(x.severity) &&
      typeof x.disposition === 'string' &&
      DISPOSITIONS.includes(x.disposition) &&
      typeof x.headSha === 'string'
    )
  })
  return {
    v: 1,
    touchedAt: typeof v.touchedAt === 'number' ? v.touchedAt : 0,
    ...(typeof v.actedHead === 'string' ? { actedHead: v.actedHead } : {}),
    findings,
  }
}

export function priorOf(run: Pick<RunState, 'prior'>, group: Group): PriorFinding | undefined {
  return group.priorId ? run.prior.find((p) => p.id === group.priorId) : undefined
}

// A dismissal stands while the code there is unchanged: the group's lead quotes the same
// code the dismissed finding quoted. A finding without a quote never matches.
export function dismissedUnchanged(run: Pick<RunState, 'prior' | 'candidates'>, group: Group): boolean {
  const prior = priorOf(run, group)
  if (!prior || prior.disposition !== 'dismissed' || !prior.quotePrefix) return false
  const lead = leadOf(group, run.candidates)
  return !!lead && quotePrefix(lead.quote) === prior.quotePrefix
}

// What the person did with one board item in this run.
function dispositionOf(run: RunState, id: string): PriorFinding['disposition'] {
  if (run.posted.includes(id)) return 'posted'
  if (run.dismissed.includes(id)) return 'dismissed'
  const at = run.board ? findItem(run.board, id) : null
  const item = at ? run.board![at.section][at.index] : undefined
  return item?.verdict === 'refuted' ? 'refuted' : 'parked'
}

// The memory after this run: each board item updates the earlier finding the grouping
// matched it to, or is added. Earlier findings this run did not see stay. The newest
// MEMORY_MAX_FINDINGS are kept, parked ones dropped first.
export function rememberRun(mem: PrMemory | null, run: RunState, now: number): PrMemory {
  const findings = [...(mem?.findings ?? [])]
  let next = findings.reduce((n, f) => Math.max(n, Number(f.id.slice(1)) || 0), 0) + 1
  let acted = false
  for (const g of run.groups) {
    const lead = leadOf(g, run.candidates)
    if (!lead || !run.board || !findItem(run.board, g.id)) continue
    const disposition = dispositionOf(run, g.id)
    if (disposition === 'posted' || disposition === 'dismissed') acted = true
    const entry: PriorFinding = {
      id: '',
      path: lead.path,
      ...(lead.line !== undefined ? { line: lead.line } : {}),
      ...(quotePrefix(lead.quote) ? { quotePrefix: quotePrefix(lead.quote) } : {}),
      title: cutAt(g.title || lead.title, MEMORY_TITLE_MAX),
      claim: cutAt(g.claim || lead.claim, MEMORY_CLAIM_MAX),
      severity: lead.severity,
      ...(g.refutation ? { verdict: g.refutation.verdict } : {}),
      disposition,
      headSha: run.pr.headSha,
      runId: run.runId,
      groupId: g.id,
    }
    // This run's own entry first (it wrote one when the board was reached), else the
    // earlier finding the grouping matched.
    let at = findings.findIndex((f) => f.runId === run.runId && f.groupId === g.id)
    if (at < 0 && g.priorId) at = findings.findIndex((f) => f.id === g.priorId)
    if (at >= 0) {
      // A finding posted or dismissed before stays so unless this run acted on it again; a
      // dismissal also lapses once the person restores the finding or its quote changes.
      const old = findings[at]!
      const keepOld =
        disposition === 'parked' &&
        (old.disposition === 'posted' || (old.disposition === 'dismissed' && !run.placed?.[g.id] && old.quotePrefix === entry.quotePrefix))
      findings[at] = { ...entry, id: old.id, ...(keepOld ? { disposition: old.disposition } : {}) }
    } else findings.push({ ...entry, id: `m${next++}` })
  }
  let kept = findings
  if (kept.length > MEMORY_MAX_FINDINGS) {
    const over = kept.length - MEMORY_MAX_FINDINGS
    const parked = kept
      .filter((f) => f.disposition === 'parked')
      .slice(0, over)
      .map((f) => f.id)
    kept = kept.filter((f) => !parked.includes(f.id)).slice(-MEMORY_MAX_FINDINGS)
  }
  const actedHead = acted ? run.pr.headSha : mem?.actedHead
  return { v: 1, touchedAt: now, ...(actedHead ? { actedHead } : {}), findings: kept }
}

// The PR keys to evict: memories untouched for MEMORY_MAX_AGE_DAYS, and unreadable ones.
export function staleKeys(entries: { key: string; value: unknown }[], now: number): string[] {
  return entries
    .filter((e) => e.key.startsWith('pr:'))
    .filter((e) => {
      const m = readMemory(e.value)
      return !m || now - m.touchedAt > MEMORY_MAX_AGE_DAYS * DAY
    })
    .map((e) => e.key)
}

import type { BoardSection, ItemVerdict, Refutation, Severity } from './types'

// The routing rubric: where a finding goes on the board, from its severity and what
// challenging it established, in code. The governing rule: a refuter's word alone never
// routes a finding down. Every demotion rests on a fact the code checked (a counter-quote
// found in the file, the diff's hunks); an ungrounded judgement becomes a flag on the item.

export const RANK: Record<Severity, number> = { critical: 0, important: 1, suggestion: 2 }

export type RouteInput = {
  // The finder's severity (the group's most severe member).
  severity: Severity
  verdict: ItemVerdict
  refutation?: Refutation
  // An existing thread already says this.
  covered: boolean
  // Memory: the person dismissed this finding before, and the code there is unchanged.
  dismissedUnchanged: boolean
  // The diff check: the line is outside the PR diff's hunks (null: no line, or unknown).
  outsideDiff: boolean | null
  // A full review in follow-up mode, of code unchanged since the person's last review.
  unchangedSinceReview: boolean
  reviewedCommit?: string
}
export type Route = { section: BoardSection; severity: Severity; flags: string[]; note?: string }

// A counter-quote the quote check found in the file: the one fact a refuter can ground a
// lower rating or a refutation on.
export const groundedCounter = (r: Refutation | undefined): boolean => !!r?.counterQuote && (r.counterCheck === 'ok' || r.counterCheck === 'moved')

// The severity the item shows: the refuter may raise it freely, and lower it only with a
// grounded counter-quote. A lower rating is always a flag, whether or not it counted.
function severityOf(input: RouteInput, flags: string[]): Severity {
  const r = input.refutation
  if (!r || r.severity === input.severity) return input.severity
  if (RANK[r.severity] < RANK[input.severity]) return r.severity
  if (groundedCounter(r)) {
    flags.push(`refuter lowered this from ${input.severity} to ${r.severity}`)
    return r.severity
  }
  flags.push(`refuter would rate this ${r.severity === 'suggestion' ? 'a suggestion' : r.severity}`)
  return input.severity
}

const UNCONFIRMED: Partial<Record<ItemVerdict, string>> = {
  contested: "unconfirmed: the refuter's counter-quote was not found in the code",
  unverifiable: 'unconfirmed: the refuter could not verify it',
  failed: 'unconfirmed: the challenge did not complete',
  'not-challenged': 'not challenged',
}

export function route(input: RouteInput): Route {
  const flags: string[] = []
  if (input.covered) return { section: 'alreadyCovered', severity: input.severity, flags, note: 'An existing thread already raises this.' }
  if (input.dismissedUnchanged) return { section: 'discarded', severity: input.severity, flags, note: 'Previously dismissed; the code there is unchanged.' }
  const severity = severityOf(input, flags)
  // A grounded lower rating changes the severity shown, never the handling of a finding
  // its finder called critical.
  const handling = input.severity === 'critical' ? 'critical' : severity
  const r = input.refutation
  // The refuter says the PR did not introduce or expose it: pre-existing when the diff
  // check agrees, a flag when it does not.
  let preExisting = false
  if (r?.introducedByPr === 'no' && handling !== 'critical') {
    if (input.outsideDiff === true) preExisting = true
    else flags.push('refuter says this predates the PR')
  }
  let base = baseRoute(input.verdict, handling, flags)
  if (preExisting && base.section === 'recommendedToPost') base = { section: 'discussionOnly', note: "Pre-existing: outside the PR's changes." }
  else if (preExisting) flags.push('pre-existing')
  if (input.unchangedSinceReview && handling !== 'critical' && base.section === 'recommendedToPost') {
    base = { section: 'discussionOnly', note: `Code unchanged since your review${input.reviewedCommit ? ' at ' + input.reviewedCommit.slice(0, 7) : ''}.` }
  }
  return { section: base.section, severity, flags, ...(base.note ? { note: base.note } : {}) }
}

// The rubric's table: verdict × severity.
function baseRoute(verdict: ItemVerdict, severity: Severity, flags: string[]): { section: BoardSection; note?: string } {
  if (verdict === 'unanchored') return { section: 'discussionOnly', note: 'The quoted code was not found at that location, so it was not challenged.' }
  if (severity === 'suggestion') {
    if (verdict === 'refuted') return { section: 'discarded', note: "Refuted: the refuter's counter-quote is in the code." }
    return { section: 'discussionOnly' }
  }
  switch (verdict) {
    case 'survived':
    case 'narrowed':
      return { section: 'recommendedToPost' }
    case 'refuted':
      if (severity === 'critical') {
        flags.push('refuted, with a counter-quote found in the code')
        return { section: 'discussionOnly', note: "Refuted: check the refuter's counter-quote." }
      }
      return { section: 'discarded', note: "Refuted: the refuter's counter-quote is in the code." }
    default: {
      const flag = UNCONFIRMED[verdict]
      if (severity === 'critical') {
        if (flag) flags.push(flag)
        return { section: 'recommendedToPost' }
      }
      if (flag && verdict !== 'not-challenged') flags.push(flag)
      return { section: 'discussionOnly', note: verdict === 'not-challenged' ? 'Not challenged.' : 'Unconfirmed: the challenge did not settle it.' }
    }
  }
}

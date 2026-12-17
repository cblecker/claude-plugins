import type { Finding, Severity, Verdict, VerdictStatus } from './types'

// Deposit validation: what an agent sent, checked in code, normalized to the stored shape,
// or the errors that name what to fix. Unknown fields are dropped.

const SEVERITIES: readonly string[] = ['critical', 'important', 'suggestion']
const STATUSES = ['addressed', 'partial', 'not_addressed', 'unverifiable']
export const MAX_FINDINGS = 40
export const MAX_POSITIVES = 2
// A quote must hold real code to be checked against the file: a brace or a blank line
// matches anywhere.
const MIN_QUOTE = 6

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')

// A file path as the checks and GitHub take it: relative to the checkout root (`root`,
// the agents' working directory). A leading root and `./` are dropped; null when what is
// left is absolute, under `~`, or climbs out with `..`.
const pathRule = (root: string): string => `must be relative to the checkout root${root ? ` (${root})` : ''}, e.g. src/a.go`
function checkoutRelative(path: string, root: string): string | null {
  let p = path
  const r = root.replace(/\/+$/, '')
  if (r && p.startsWith(r + '/')) p = p.slice(r.length + 1)
  while (p.startsWith('./')) p = p.slice(2)
  return p && !/^[/~]/.test(p) && !p.split('/').includes('..') ? p : null
}

// One finding, or the errors in it. A lens used to the pre-3.0 shape may send
// `location: { path, line }`; it is read as path and line.
function finding(raw: unknown, i: number, errors: string[], root: string): Finding | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push(`findings[${i}] must be an object`)
    return null
  }
  const f = raw as Record<string, unknown>
  const loc = f.location && typeof f.location === 'object' ? (f.location as Record<string, unknown>) : {}
  const given = str(f.path) || str(loc.path)
  const path = given === 'PR' ? given : given ? (checkoutRelative(given, root) ?? '') : ''
  const line = f.line ?? loc.line
  const at = `findings[${i}]`
  const before = errors.length
  if (!given) errors.push(`${at}.path is required (a file path, or "PR" for a PR-wide finding)`)
  else if (!path) errors.push(`${at}.path ${pathRule(root)}`)
  for (const k of ['title', 'claim', 'failureScenario', 'wrongIf']) if (!str(f[k])) errors.push(`${at}.${k} is required`)
  if (!SEVERITIES.includes(str(f.severity))) errors.push(`${at}.severity must be critical|important|suggestion`)
  if (line !== undefined && line !== null) {
    if (path === 'PR') errors.push(`${at}: a PR-wide finding (path "PR") has no line`)
    else if (!Number.isInteger(line) || (line as number) < 1) errors.push(`${at}.line must be a positive integer`)
    else if (str(f.quote).replace(/\s/g, '').length < MIN_QUOTE)
      errors.push(`${at}.quote is required with a line: copy the exact code line(s) at ${path}:${line} that show the problem`)
  }
  if (errors.length > before) return null
  const out: Finding = {
    path,
    severity: str(f.severity) as Severity,
    title: str(f.title),
    claim: str(f.claim),
    failureScenario: str(f.failureScenario),
    wrongIf: str(f.wrongIf),
  }
  if (path !== 'PR' && Number.isInteger(line)) {
    out.line = line as number
    out.quote = String(f.quote)
  }
  if (str(f.suggestedFix)) out.suggestedFix = str(f.suggestedFix)
  return out
}

export type FindingsDeposit = { findings: Finding[]; positiveObservations: string[] }

// A lens deposit: its findings and up to two positive observations (more are cut, an
// absent list is empty).
export function validateFindings(input: unknown, root = ''): { errors: string[] } | { deposit: FindingsDeposit } {
  const errors: string[] = []
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (!Array.isArray(i.findings)) return { errors: ['findings must be an array (empty when there are none)'] }
  if (i.findings.length > MAX_FINDINGS) return { errors: [`at most ${MAX_FINDINGS} findings: keep the most important`] }
  const findings = i.findings.map((f, n) => finding(f, n, errors, root))
  const positives = Array.isArray(i.positiveObservations) ? i.positiveObservations.map(str).filter(Boolean).slice(0, MAX_POSITIVES) : []
  return errors.length ? { errors } : { deposit: { findings: findings as Finding[], positiveObservations: positives } }
}

// The follow-up verifier's deposit: one verdict per ask, each on one of the follow-up's
// threads (`threadIds`), at most once, or on a review-summary ask (no threadId). A verdict
// on an unknown thread would match no thread item and be lost. A fixedIn that is not a
// string is dropped.
export function validateVerdicts(input: unknown, threadIds: readonly string[]): { errors: string[] } | { verdicts: Verdict[] } {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (!Array.isArray(i.items)) return { errors: ['items must be an array'] }
  const errors: string[] = []
  const verdicts: Verdict[] = []
  const seen = new Set<string>()
  i.items.forEach((raw, n) => {
    const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const at = `items[${n}]`
    const before = errors.length
    for (const k of ['ask', 'status', 'evidence']) if (!str(v[k])) errors.push(`${at}.${k} is required`)
    if (str(v.status) && !STATUSES.includes(str(v.status))) errors.push(`${at}.status must be addressed|partial|not_addressed|unverifiable`)
    const threadId = str(v.threadId)
    if (threadId && !threadIds.includes(threadId)) errors.push(`${at}.threadId must be one of the follow-up's thread ids, or omitted for a review-summary ask`)
    else if (threadId && seen.has(threadId)) errors.push(`${at}: thread ${threadId} has more than one verdict`)
    if (errors.length > before) return
    if (threadId) seen.add(threadId)
    const out: Verdict = { ask: str(v.ask), status: str(v.status) as VerdictStatus, evidence: str(v.evidence) }
    if (threadId) out.threadId = threadId
    if (str(v.fixedIn)) out.fixedIn = str(v.fixedIn)
    verdicts.push(out)
  })
  return errors.length ? { errors } : { verdicts }
}

const VERDICTS: readonly string[] = ['refuted', 'narrowed', 'survived', 'unverifiable']
const INTRODUCED: readonly string[] = ['yes', 'no', 'unclear']

export type RefutationEntry = {
  id: string
  verdict: 'refuted' | 'narrowed' | 'survived' | 'unverifiable'
  reasoning: string
  severity: Severity
  introducedByPr: 'yes' | 'no' | 'unclear'
  counterQuote?: { path: string; line: number; quote: string }
  tightenedClaim?: string
}

// A refuter's deposit: one verdict per finding it was given (`ids`), each complete. A
// narrowing needs its tightened claim. A refutation without a counter-quote is taken (a
// disproof by absence has no line to quote) and code records it as contested; a
// counter-quote sent with another verdict is kept (it can ground a lower severity).
export function validateRefutations(input: unknown, ids: readonly string[], root = ''): { errors: string[] } | { entries: RefutationEntry[] } {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  if (!Array.isArray(i.verdicts)) return { errors: ['verdicts must be an array, one entry per finding'] }
  const errors: string[] = []
  const entries: RefutationEntry[] = []
  const seen = new Set<string>()
  i.verdicts.forEach((raw, n) => {
    const v = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
    const at = `verdicts[${n}]`
    const id = str(v.id)
    const before = errors.length
    if (!ids.includes(id)) errors.push(`${at}.id must be one of ${ids.join(', ')}`)
    else if (seen.has(id)) errors.push(`${at}: ${id} has more than one verdict`)
    if (!VERDICTS.includes(str(v.verdict))) errors.push(`${at}.verdict must be refuted|narrowed|survived|unverifiable`)
    if (!str(v.reasoning)) errors.push(`${at}.reasoning is required`)
    if (!SEVERITIES.includes(str(v.severity))) errors.push(`${at}.severity must be critical|important|suggestion`)
    if (!INTRODUCED.includes(str(v.introducedByPr))) errors.push(`${at}.introducedByPr must be yes|no|unclear`)
    const cq = v.counterQuote && typeof v.counterQuote === 'object' ? (v.counterQuote as Record<string, unknown>) : null
    const cqPath = cq && str(cq.path) ? checkoutRelative(str(cq.path), root) : null
    const cqOk = !!cq && !!cqPath && Number.isInteger(cq.line) && (cq.line as number) >= 1 && str(cq.quote).replace(/\s/g, '').length >= MIN_QUOTE
    if (cq && str(cq.path) && !cqPath) errors.push(`${at}.counterQuote.path ${pathRule(root)}`)
    else if (cq && !cqOk) errors.push(`${at}.counterQuote needs path, line and the exact quoted code (at least ${MIN_QUOTE} characters)`)
    if (str(v.verdict) === 'narrowed' && !str(v.tightenedClaim)) errors.push(`${at}.tightenedClaim is required for narrowed`)
    if (errors.length > before) return
    seen.add(id)
    const e: RefutationEntry = {
      id,
      verdict: str(v.verdict) as RefutationEntry['verdict'],
      reasoning: str(v.reasoning),
      severity: str(v.severity) as Severity,
      introducedByPr: str(v.introducedByPr) as RefutationEntry['introducedByPr'],
    }
    if (cqOk) e.counterQuote = { path: cqPath!, line: cq!.line as number, quote: String(cq!.quote) }
    if (str(v.tightenedClaim)) e.tightenedClaim = str(v.tightenedClaim)
    entries.push(e)
  })
  const missing = ids.filter((id) => !seen.has(id) && !errors.some((e) => e.includes(id)))
  if (!errors.length && missing.length) errors.push(`missing verdicts for: ${missing.join(', ')}`)
  return errors.length ? { errors } : { entries }
}

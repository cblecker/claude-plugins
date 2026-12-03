import type { Io } from './io'
import type { Candidate, CandidateCheck, QuoteCheck, RunState, Severity } from './types'
import { SHA_RE } from './followup'
import { inDiff, pathHunks } from './posting'
import type { Hunks } from './posting'

// The code checks on deposited findings, zero tokens: does the quoted code exist at (or
// near) the line the lens gave, and is that line inside the PR diff. Pure but for the
// injected Io, which reads files at the reviewed head (`git show`, since the checkout
// can be dirty) and the PR diff's hunks.

export const QUOTE_WINDOW = 5

// The quote's lines, trimmed, blanks dropped: what must appear in the file, in order.
const quoteLines = (quote: string): string[] => quote.split('\n').map((l) => l.trim()).filter(Boolean)

// Whether the quote's lines appear at file lines start.. (0-based), each line holding its
// quote line (a quote may cut a long line short).
function matchesAt(file: string[], start: number, q: string[]): boolean {
  if (start < 0 || start + q.length > file.length) return false
  return q.every((ql, j) => file[start + j]!.includes(ql))
}

// Where the quote stands in the file, and the line the finding should carry. The quote
// covers the given line: ok, as given. It starts within QUOTE_WINDOW lines of it, or
// appears exactly once in the file: moved, to its first line. Otherwise missing. A file
// that could not be read (null) is unread, the line kept.
export function quoteCheck(fileText: FileRead, line: number, quote: string, window = QUOTE_WINDOW): { quote: QuoteCheck; line: number } {
  if (fileText === null) return { quote: 'unread', line }
  if (fileText === NO_FILE) return { quote: 'missing', line }
  const q = quoteLines(quote)
  if (!q.length) return { quote: 'missing', line }
  const file = fileText.split('\n')
  const at = line - 1
  // Covers the line: a start from at-(n-1) to at.
  for (let s = at - q.length + 1; s <= at; s++) if (matchesAt(file, s, q)) return { quote: 'ok', line }
  let best: number | null = null
  for (let d = 1; d <= window && best === null; d++) {
    for (const s of [at - d - q.length + 1, at + d]) if (best === null && matchesAt(file, s, q)) best = s
  }
  if (best === null) {
    const all: number[] = []
    for (let s = 0; s + q.length <= file.length && all.length < 2; s++) if (matchesAt(file, s, q)) all.push(s)
    if (all.length === 1) best = all[0]!
  }
  return best === null ? { quote: 'missing', line } : { quote: 'moved', line: best + 1 }
}

// A candidate's check, from its file at head and its path's hunks (null: unknown).
export function checkCandidate(c: Candidate, fileText: FileRead, hunks: Hunks | null): { check: CandidateCheck; line?: number } {
  if (c.path === 'PR' || c.line === undefined || c.quote === undefined) return { check: { quote: 'ok', inDiff: null } }
  const q = quoteCheck(fileText, c.line, c.quote)
  const check: CandidateCheck = { quote: q.quote, inDiff: hunks === null || q.quote === 'missing' ? null : inDiff(hunks, q.line) }
  if (q.quote === 'moved') check.movedFrom = c.line
  return { check, line: q.line }
}

export type CheckResults = Record<string, { check: CandidateCheck; line?: number }>

// What `git show <head>:<path>` says of a path that is not in the head's tree.
const ABSENT = /does not exist in|exists on disk, but not in|^fatal: path '.*' does not exist/m
export const NO_FILE = Symbol('no such file at head')
export type FileRead = string | null | typeof NO_FILE

// A file's text at the head; NO_FILE when the head has no such path (a made-up path is not
// in the code); null when git cannot read it otherwise. The head and path go to git as one
// `<sha>:<path>` argument, so no pathspec magic applies.
async function fileAtHead(io: Io, run: Pick<RunState, 'pr' | 'checkoutPath'>, path: string): Promise<FileRead> {
  if (!SHA_RE.test(run.pr.headSha) || path.startsWith('-') || path.includes('\0')) return NO_FILE
  try {
    const r = await io.run(['git', 'show', `${run.pr.headSha}:${path}`], { cwd: run.checkoutPath, timeoutMs: 60000 })
    if (r.exitCode === 0) return r.truncated ? null : String(r.stdout)
    return ABSENT.test(String(r.stderr)) ? NO_FILE : null
  } catch {
    return null
  }
}

// Checks the named candidates: one file read and one hunk read per distinct path, run
// together. Never rejects; a read that fails leaves its candidates unread or unknown.
export async function runChecks(io: Io, run: Pick<RunState, 'pr' | 'checkoutPath' | 'mergeBase'>, candidates: Candidate[]): Promise<CheckResults> {
  const paths = [...new Set(candidates.filter((c) => c.path !== 'PR' && c.line !== undefined).map((c) => c.path))]
  const files = new Map<string, FileRead>()
  const hunks = new Map<string, Hunks | null>()
  await Promise.all(paths.map(async (p) => {
    const [f, h] = await Promise.all([fileAtHead(io, run, p), pathHunks(io, run, p)])
    files.set(p, f)
    hunks.set(p, h)
  }))
  const out: CheckResults = Object.create(null)
  for (const c of candidates) out[c.id] = checkCandidate(c, files.get(c.path) ?? null, hunks.get(c.path) ?? null)
  return out
}

const RANK: Record<Severity, number> = { critical: 0, important: 1, suggestion: 2 }

// The run with check results written onto its candidates (a moved quote corrects the
// line), and exact duplicates merged: two candidates of one lens at one path and
// corrected line keep the more severe (the earlier on a tie). Only candidates the run
// still holds are touched, so results for another run change nothing.
export function applyChecks(run: RunState, results: CheckResults): RunState {
  const candidates = { ...run.candidates }
  for (const [id, r] of Object.entries(results)) {
    const c = candidates[id]
    if (!c) continue
    candidates[id] = { ...c, check: r.check, ...(r.line !== undefined ? { line: r.line } : {}) }
  }
  const seen = new Map<string, string>()
  for (const c of Object.values(candidates).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)))) {
    if (!c.check || c.line === undefined || c.check.quote === 'missing') continue
    const key = JSON.stringify([c.lens, c.path, c.line])
    const kept = seen.get(key)
    if (!kept) { seen.set(key, c.id); continue }
    const k = candidates[kept]!
    if (RANK[c.severity] < RANK[k.severity]) { delete candidates[kept]; seen.set(key, c.id) } else delete candidates[c.id]
  }
  return { ...run, candidates }
}

// A candidate the refuter cannot be pointed at: its quote is not in the file.
export const unanchored = (c: Candidate): boolean => c.check?.quote === 'missing'

// The quote check on each refuter's counter-quote, by finding id: the one fact a
// refutation or a lower rating can rest on. One file read per distinct path.
export type CounterCheck = { quote: QuoteCheck; line: number }
export async function counterChecks(io: Io, run: Pick<RunState, 'pr' | 'checkoutPath'>, entries: { id: string; counterQuote?: { path: string; line: number; quote: string } }[]): Promise<Record<string, CounterCheck>> {
  const withQuote = entries.filter((e) => e.counterQuote)
  const files = new Map<string, FileRead>()
  await Promise.all([...new Set(withQuote.map((e) => e.counterQuote!.path))].map(async (p) => { files.set(p, await fileAtHead(io, run, p)) }))
  const out: Record<string, CounterCheck> = Object.create(null)
  for (const e of withQuote) out[e.id] = quoteCheck(files.get(e.counterQuote!.path) ?? null, e.counterQuote!.line, e.counterQuote!.quote)
  return out
}

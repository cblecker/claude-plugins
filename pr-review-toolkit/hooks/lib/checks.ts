import type { Io } from './io'
import type { Candidate, CandidateCheck, QuoteCheck, RunState } from './types'
import { SHA_RE } from './followup'
import { inDiff, pathHunks } from './posting'
import type { Hunks } from './posting'

// The code checks on deposited findings, zero tokens: does the quoted code exist at (or
// near) the line the lens gave, and is that line inside the PR diff. Pure but for the
// injected Io, which reads files at the reviewed head (`git show`, since the checkout
// can be dirty) and the PR diff's hunks.

export const QUOTE_WINDOW = 5

// The quote's lines, trimmed, blanks dropped: what must appear in the file, in order.
const quoteLines = (quote: string): string[] =>
  quote
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)

// Where the quote's lines, starting at file line start (0-based), end: each line holding
// its quote line (a quote may cut a long line short), blank file lines between them
// skipped. -1 when they do not appear there.
function matchesAt(file: string[], start: number, q: string[]): number {
  if (start < 0 || start >= file.length || !file[start]!.includes(q[0]!)) return -1
  let i = start + 1
  for (let j = 1; j < q.length; i++) {
    if (i >= file.length) return -1
    if (file[i]!.includes(q[j]!)) j++
    else if (file[i]!.trim() !== '') return -1
  }
  return i - 1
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
  // Covers the line: a start at or before it and an end at or after it. A covering span
  // holds only quote lines and blanks, so the start is within q.length non-blank lines back.
  for (let s = Math.min(at, file.length - 1), seen = 0; s >= 0; s--) {
    if (file[s]!.trim() !== '' && ++seen > q.length) break
    if (matchesAt(file, s, q) >= at) return { quote: 'ok', line }
  }
  let best: number | null = null
  for (let d = 1; d <= window && best === null; d++) {
    for (const s of [at - d - q.length + 1, at + d]) if (best === null && matchesAt(file, s, q) !== -1) best = s
  }
  if (best === null) {
    const all: number[] = []
    for (let s = 0; s + q.length <= file.length && all.length < 2; s++) if (matchesAt(file, s, q) !== -1) all.push(s)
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
  if (!SHA_RE.test(run.pr.headSha) || path.includes('\0')) return NO_FILE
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
  await Promise.all(
    paths.map(async (p) => {
      const [f, h] = await Promise.all([fileAtHead(io, run, p), pathHunks(io, run, p)])
      files.set(p, f)
      hunks.set(p, h)
    }),
  )
  const out: CheckResults = Object.create(null)
  for (const c of candidates) out[c.id] = checkCandidate(c, files.get(c.path) ?? null, hunks.get(c.path) ?? null)
  return out
}

// The run with check results written onto its candidates (a moved quote corrects the
// line). Duplicates are left to synthesis, which does all grouping. Only candidates the
// run still holds are touched, so results for another run change nothing.
export function applyChecks(run: RunState, results: CheckResults): RunState {
  const candidates = { ...run.candidates }
  for (const [id, r] of Object.entries(results)) {
    const c = candidates[id]
    if (!c) continue
    candidates[id] = { ...c, check: r.check, ...(r.line !== undefined ? { line: r.line } : {}) }
  }
  return { ...run, candidates }
}

// A candidate the refuter cannot be pointed at: its quote is not in the file.
export const unanchored = (c: Candidate): boolean => c.check?.quote === 'missing'

// The quote check on each refuter's counter-quote, by finding id: the one fact a
// refutation or a lower rating can rest on. One file read per distinct path.
export type CounterCheck = { quote: QuoteCheck; line: number }
export async function counterChecks(
  io: Io,
  run: Pick<RunState, 'pr' | 'checkoutPath'>,
  entries: { id: string; counterQuote?: { path: string; line: number; quote: string } }[],
): Promise<Record<string, CounterCheck>> {
  const withQuote = entries.filter((e) => e.counterQuote)
  const files = new Map<string, FileRead>()
  await Promise.all(
    [...new Set(withQuote.map((e) => e.counterQuote!.path))].map(async (p) => {
      files.set(p, await fileAtHead(io, run, p))
    }),
  )
  const out: Record<string, CounterCheck> = Object.create(null)
  for (const e of withQuote) out[e.id] = quoteCheck(files.get(e.counterQuote!.path) ?? null, e.counterQuote!.line, e.counterQuote!.quote)
  return out
}

import type {
  Board,
  BoardItem,
  BoardSection,
  Candidate,
  ChangeSummary,
  Delta,
  FollowUpBoard,
  FollowUpContext,
  FollowUpItem,
  Group,
  ItemVerdict,
  LensSelection,
  Location,
  ReviewOverlap,
  RunState,
  Thread,
  Verdict,
} from './types'
import { RANK, route } from './rubric'
import { reviewsWarning, threadsWarning } from './warnings'

// The review board, as pure functions over the run: each group becomes one item, built
// from its members and its refutation, and the rubric (rubric.ts) places it.

export const BOARD_SECTIONS: readonly BoardSection[] = ['recommendedToPost', 'discussionOnly', 'alreadyCovered', 'discarded']

// Board order within a section: severity, then board id.
export function compareItems(a: { severity: string; id: string }, b: { severity: string; id: string }): number {
  return (RANK[a.severity as keyof typeof RANK] ?? 3) - (RANK[b.severity as keyof typeof RANK] ?? 3) || Number(a.id.slice(1)) - Number(b.id.slice(1))
}

function uniq(values: (string | undefined | null)[] | undefined): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  ;(values || []).forEach((value) => {
    if (!value || seen.has(value)) return
    seen.add(value)
    out.push(value)
  })
  return out
}

// Resolution state is tri-state: true, false, or undefined when the GitHub
// read tools did not expose it. Coercing unknown to false would hide the
// uncertainty from the posting preview.
export function knownResolved(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

// Thread identity comes only from the collected record for the thread id the grouping
// named, so commentId, isResolved, and the descriptors always describe one real thread.
function reviewOverlap(group: Group, threads: Thread[]): (ReviewOverlap & { threadId: string }) | undefined {
  const o = group.overlap
  const thread = o ? threads.find((t) => t.id === o.threadId) : undefined
  if (!o || !thread) return undefined
  return {
    status: o.status,
    threadId: thread.id,
    commentId: thread.commentId || undefined,
    isResolved: knownResolved(thread.isResolved),
    threadAuthor: thread.author || undefined,
    threadPath: thread.path || undefined,
    threadLine: thread.line != null ? thread.line : thread.originalLine,
    ...(o.rationale ? { rationale: o.rationale } : {}),
  }
}

// The member that leads a group: the most severe whose quote was found, else the most
// severe; first sight breaks ties.
export function leadOf(group: Group, candidates: Record<string, Candidate>): Candidate | undefined {
  const members = group.members.map((m) => candidates[m]).filter((c): c is Candidate => !!c)
  const order = (c: Candidate) => (c.check?.quote === 'missing' ? 10 : 0) + RANK[c.severity]
  return members.sort((a, b) => order(a) - order(b) || Number(a.id.slice(1)) - Number(b.id.slice(1)))[0]
}

// The group's challenge outcome, as the rubric reads it.
// A refutation counts first: an unanchored item can still be challenged on demand.
export function itemVerdict(group: Group, lead: Candidate): ItemVerdict {
  if (group.refutation) return group.refutation.verdict
  if (lead.check?.quote === 'missing') return 'unanchored'
  if (group.challenge === 'failed') return 'failed'
  return 'not-challenged'
}

// Whether a finding's location changed since the reviewer's last review, from
// the follow-up delta: its line falls in a changed hunk, or, without a line,
// its file changed. Undefined when the delta is unknown or the finding is
// PR-wide, so routing never demotes on a guess. Computed after grouping, so
// merged findings need no combining rule.
function changedSinceReview(location: Location | undefined, delta: Delta | null): boolean | undefined {
  if (!delta || !delta.available || !location || !location.path || location.path === 'PR') return undefined
  const file = (delta.files || []).find((entry) => entry && entry.path === location.path)
  if (!file) return false
  const line = location.line
  if (line == null || !Array.isArray(file.hunks) || file.hunks.length === 0) return true
  return file.hunks.some((hunk) => Array.isArray(hunk) && line >= hunk[0] && line <= hunk[1])
}

function followUpItemForThread(followUp: FollowUpBoard | null, threadId: string | undefined): FollowUpItem | null {
  if (!followUp || !threadId) return null
  return followUp.items.find((item) => item && item.threadId === threadId) || null
}

export type BoardContext = {
  // Memory: groups whose earlier dismissal still stands (the code there is unchanged).
  dismissedUnchanged?: (group: Group) => boolean
  // The run's follow-up board, whose items an overlap with your own thread points to.
  followUp?: FollowUpBoard | null
}

// One group's board item and the section the rubric gives it. The lead member's fields
// are the item's; a merged group's title and claim are the grouping's; distinct fixes
// from every member are kept.
export function routeGroup(run: RunState, group: Group, context: BoardContext = {}): { item: BoardItem; section: BoardSection } | null {
  const lead = leadOf(group, run.candidates)
  if (!lead) return null
  const members = group.members.map((m) => run.candidates[m]).filter((c): c is Candidate => !!c)
  // A member whose quote was not found does not set the group's severity when another's was.
  const anchored = members.filter((c) => c.check?.quote !== 'missing')
  const severity = (anchored.length ? anchored : members).reduce((s, c) => (RANK[c.severity] < RANK[s] ? c.severity : s), lead.severity)
  const verdict = itemVerdict(group, lead)
  const location: Location = lead.line !== undefined ? { path: lead.path, line: lead.line } : { path: lead.path }
  const fullFollowUp = run.scope.mode === 'full' && !!run.followUp
  const states = fullFollowUp
    ? members.map((c) => changedSinceReview({ path: c.path, ...(c.line !== undefined ? { line: c.line } : {}) }, followUpDeltaOf(run.followUp)))
    : []
  const changed = !fullFollowUp ? undefined : states.includes(true) ? true : states.length && states.every((x) => x === false) ? false : undefined
  const overlap = reviewOverlap(group, run.threads)
  const outsideDiff = lead.check?.inDiff === false ? true : lead.check?.inDiff === true ? false : null
  const r = route({
    severity,
    verdict,
    refutation: group.refutation,
    covered: overlap?.status === 'already_covered',
    dismissedUnchanged: context.dismissedUnchanged?.(group) ?? false,
    outsideDiff,
    unchangedSinceReview: changed === false,
    reviewedCommit: run.followUp?.reviewedCommit,
  })
  const fixes = uniq(members.map((c) => c.suggestedFix))
  const item: BoardItem = {
    id: group.id,
    lens: uniq([lead.lens, ...members.map((c) => c.lens)]).join(', '),
    title: group.title || lead.title,
    severity: r.severity,
    location,
    claim: group.claim || lead.claim,
    failureScenario: lead.failureScenario,
    wrongIf: lead.wrongIf,
    members: group.members,
    verdict,
  }
  if (lead.quote) item.quote = lead.quote
  if (fixes.length) item.suggestedFix = fixes.join('\n\n')
  if (group.refutation) item.refutation = group.refutation
  if (r.flags.length) item.flags = r.flags
  if (r.note && r.section !== 'recommendedToPost') item.routingNote = r.note
  if (changed !== undefined) item.changedSinceLastReview = changed
  if (outsideDiff) item.outsideDiff = true
  if (overlap) {
    const { threadId, ...rest } = overlap
    item.existingReviewOverlap = rest
    // A finding that overlaps one of the reviewer's own threads follows up on it.
    const p = followUpItemForThread(context.followUp ?? null, threadId)
    if (p) item.followUpItemId = p.id
  }
  return { item, section: r.section }
}

// Degradation warnings are finished sentences, so the board prints each one whenever its
// cause holds.
function reviewWarnings(run: RunState, failedReviewers: string[], reviewerIsAuthor: boolean, followUp: FollowUpBoard | null): string[] {
  const warnings: string[] = []
  if (run.lensSource === 'all-lenses-fallback') warnings.push('The lens selector returned invalid output, so every lens ran.')
  if (failedReviewers.length)
    warnings.push(
      failedReviewers.join(', ') + ' did not complete, so the board is missing that coverage and the review is narrower than the reviewer list suggests.',
    )
  if (run.threadCollectionFailed && !run.threads.length) warnings.push(threadsWarning(0, run.threadsError))
  if (run.groupingFailed)
    warnings.push(
      `The grouping step did not complete${run.groupingError ? ` (${run.groupingError.replace(/\s+/g, ' ').trim().slice(0, 120)})` : ''}, so duplicate findings are listed separately, overlap with existing threads was not checked, and earlier dismissals were not applied.`,
    )
  if (run.reviewsCollectionFailed && !run.reviews.length) warnings.push(reviewsWarning(0, run.reviewsError))
  if (run.memoryFailed) warnings.push('Earlier runs on this PR could not be read, so earlier dismissals were not applied.')
  if (reviewerIsAuthor) warnings.push('You opened this PR, so your own threads and comments are author notes and follow-up mode is off.')
  if (followUp && followUp.verifierFailed)
    warnings.push('The follow-up verifier did not complete, so every thread is unverifiable and review-summary asks were not checked.')
  else if (followUp && followUp.reviewedCommit && !followUp.deltaAvailable)
    warnings.push(
      'What changed since your review could not be determined (usually because the branch was rewritten), so follow-up verdicts rest on the current code only.',
    )
  return warnings
}

// The board for a run whose groups have settled: every group routed by the rubric, then
// the person's earlier dismissals in this run applied.
export function buildBoard(run: RunState, positives: string[], context: BoardContext = {}): Board {
  const verifierFailed = Object.values(run.slots).some((s) => s.role === 'verifier' && !s.deposited)
  const followUp = run.followUp ? followUpBoard(run.followUp, run.verdicts, verifierFailed) : null
  const sections: Record<BoardSection, BoardItem[]> = { recommendedToPost: [], discussionOnly: [], alreadyCovered: [], discarded: [] }
  for (const group of run.groups) {
    const routed = routeGroup(run, group, { ...context, followUp })
    if (!routed) continue
    if (run.dismissed.includes(group.id)) sections.discarded.push({ ...routed.item, routingNote: DISMISSED })
    else sections[routed.section].push(routed.item)
  }
  for (const s of BOARD_SECTIONS) sections[s].sort(compareItems)
  const failedReviewers = Object.values(run.slots)
    .filter((s) => s.role === 'finder' && !s.deposited)
    .map((s) => s.lens ?? 'a lens')
  const login = run.reviewerLogin || ''
  const reviewerIsAuthor = login !== '' && login.toLowerCase() === String(run.pr.author || '').toLowerCase()
  const lensSelection: LensSelection = {
    source: run.lensSource,
    rationales: Object.fromEntries(run.lenses.filter((l) => l.rationale).map((l) => [l.name, l.rationale])),
  }
  return {
    ...sections,
    positiveObservations: positives,
    summary: run.summary as ChangeSummary,
    followUp,
    reviewMeta: {
      warnings: uniq([...run.warnings, ...reviewWarnings(run, failedReviewers, reviewerIsAuthor, followUp)]),
      reviewerIsAuthor,
      selectedReviewers: run.lenses.map((l) => l.name),
      lensEffort: Object.fromEntries(run.lenses.map((l) => [l.name, l.effort])),
      failedReviewers,
      lensSelection,
      threadCollectionFailed: run.threadCollectionFailed,
      reviewsCollectionFailed: run.reviewsCollectionFailed,
      groupingFailed: !!run.groupingFailed,
      ...(run.groupingError ? { groupingError: run.groupingError } : {}),
    },
  }
}

// The follow-up items, one per earlier ask, without the delta (the run carries
// it). Thread items
// follow the reviewer's threads in order, so their P ids are stable whatever
// the verifier returned, and thread identity and state come from the
// collector record; only the verdict comes from the verifier. Summary asks
// follow, as the verifier returned them. No verdicts at all means the
// verifier failed.
export function followUpItems(followUp: { verifierFailed?: boolean }, threads: Thread[], verdicts: Verdict[] | null): FollowUpItem[] {
  const verifierFailed = !!followUp.verifierFailed || !Array.isArray(verdicts)
  const byThread = new Map<string, Verdict>()
  const summaryItems: Verdict[] = []
  if (Array.isArray(verdicts)) {
    verdicts.forEach((item) => {
      if (!item) return
      if (item.threadId) byThread.set(item.threadId, item)
      else summaryItems.push(item)
    })
  }
  const verdictFields = (item: Verdict | undefined, sourceText: string): Verdict => ({
    ask:
      item && item.ask
        ? item.ask
        : String(sourceText || '')
            .split('\n')[0]!
            .slice(0, 160),
    status: item && item.status ? item.status : 'unverifiable',
    evidence:
      item && item.evidence ? item.evidence : verifierFailed ? 'The follow-up verifier did not complete.' : 'The verifier returned no verdict for this thread.',
    fixedIn: item && item.fixedIn ? item.fixedIn : undefined,
  })
  const threadItems: Omit<FollowUpItem, 'id'>[] = threads.map((thread) =>
    Object.assign(
      {
        threadId: thread.id,
        commentId: thread.commentId || undefined,
        path: thread.path,
        line: thread.line != null ? thread.line : thread.originalLine,
        isResolved: knownResolved(thread.isResolved),
        isOutdated: knownResolved(thread.isOutdated),
      },
      verdictFields(byThread.get(thread.id), thread.body),
    ),
  )
  return threadItems.concat(summaryItems.map((item) => verdictFields(item, ''))).map((item, index) => Object.assign({ id: 'P' + (index + 1) }, item))
}

// Only a delta that could actually be computed: there must be a reviewed
// commit to diff from, and a missing file list would read as "nothing changed".
export function followUpDeltaOf(followUp: FollowUpContext | null): Delta | null {
  return followUp && followUp.reviewedCommit && followUp.delta && followUp.delta.available === true && Array.isArray(followUp.delta.files)
    ? followUp.delta
    : null
}

// The board's follow-up section for a run in follow-up mode.
export function followUpBoard(followUp: FollowUpContext, verdicts: Verdict[] | null, verifierFailed: boolean): FollowUpBoard {
  const delta = followUpDeltaOf(followUp)
  const failed = verifierFailed || !Array.isArray(verdicts)
  return {
    reviewedCommit: followUp.reviewedCommit,
    reviewedAt: followUp.reviewedAt,
    reviewState: followUp.reviewState,
    threadCount: followUp.threads.length,
    deltaAvailable: Boolean(delta),
    commitsSince: delta ? delta.commitsSince : undefined,
    verifierFailed: failed,
    items: followUpItems({ verifierFailed: failed }, followUp.threads, verdicts),
  }
}

// Board edits from the pane. Each returns a new board (the given one when nothing
// moves); ids never change.
export function findItem(b: Board, id: string): { section: BoardSection; index: number } | null {
  for (const s of BOARD_SECTIONS) {
    const i = b[s].findIndex((x) => x.id === id)
    if (i >= 0) return { section: s, index: i }
  }
  return null
}

export const DISMISSED = 'Dismissed by you.'

const copySections = (b: Board): Board => ({
  ...b,
  recommendedToPost: [...b.recommendedToPost],
  discussionOnly: [...b.discussionOnly],
  alreadyCovered: [...b.alreadyCovered],
  discarded: [...b.discarded],
})

function move(b: Board, id: string, to: BoardSection, note?: string): Board {
  const at = findItem(b, id)
  if (!at || at.section === to) return b
  const next = copySections(b)
  const [item] = next[at.section].splice(at.index, 1)
  if (!item) return b
  // A routing note explains why a finding is not recommended, so none goes into Recommended.
  const { routingNote: _note, ...rest } = item
  next[to].push(to === 'recommendedToPost' ? rest : note ? { ...rest, routingNote: note } : item)
  next[to].sort(compareItems)
  return next
}

export const promote = (b: Board, id: string): Board => move(b, id, 'recommendedToPost')
export const demote = (b: Board, id: string): Board => move(b, id, 'discussionOnly', 'Moved here by you.')
export const dismiss = (b: Board, id: string): Board => move(b, id, 'discarded', DISMISSED)
// A Not posting item comes back to Other findings, whatever put it there.
export const restore = (b: Board, id: string): Board => move(b, id, 'discussionOnly', 'Restored by you.')

// One item re-routed by the rubric (after an on-demand challenge): it goes where the
// rubric puts it now, its new verdict and flags with it.
export function replaceItem(b: Board, item: BoardItem, section: BoardSection): Board {
  const at = findItem(b, item.id)
  const next = copySections(b)
  if (at) next[at.section].splice(at.index, 1)
  next[section].push(item)
  next[section].sort(compareItems)
  return next
}

// "Too picky": every recommended finding that is not critical and not changed
// since the reviewer's last review moves to Other findings.
export function tooPicky(b: Board): Board {
  return b.recommendedToPost
    .filter((i) => i.severity !== 'critical' && i.changedSinceLastReview !== true)
    .reduce((acc, i) => move(acc, i.id, 'discussionOnly', 'Demoted at your request.'), b)
}

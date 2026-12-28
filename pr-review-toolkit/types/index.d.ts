export type Severity = 'critical' | 'important' | 'suggestion'
export type Location = { path: string; line?: number }
// A lens finding as deposited. `path: 'PR'` with no line is PR-wide; a finding with a line
// quotes the code there. No confidence: the refuter and the rubric decide where it goes.
export type Finding = {
  path: string
  line?: number
  quote?: string
  severity: Severity
  title: string
  claim: string
  failureScenario: string
  wrongIf: string
  suggestedFix?: string
}
// The code checks on a candidate's quote: found at its line, found nearby or once in the
// file (the line corrected, `movedFrom` the line the lens gave), not found, or the file
// could not be read. inDiff: whether its line is inside the PR diff's hunks; null for a
// PR-wide finding or when the diff could not be read.
export type QuoteCheck = 'ok' | 'moved' | 'missing' | 'unread'
export type CandidateCheck = { quote: QuoteCheck; movedFrom?: number; inDiff: boolean | null }
// A deposited finding with its id (c<n>, from first sight) and the lens that found it.
export type Candidate = Finding & { id: string; lens: string; check?: CandidateCheck }
export type Reply = { author: string; body: string }
export type Thread = {
  id: string
  commentId?: number
  path: string
  line?: number
  originalLine?: number
  author: string
  body: string
  isResolved?: boolean
  isOutdated?: boolean
  replies: Reply[]
}
export type ReviewState = 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING'
export type Review = { author: string; state: ReviewState; commitId?: string; submittedAt?: string; body: string }
export type Delta = { available: boolean; commitsSince?: number; files?: { path: string; hunks: [number, number][] }[] }
export type ReviewSummary = { state: string; submittedAt: string; body: string }
export type FollowUpContext = {
  reviewedCommit: string
  reviewedAt: string
  reviewState: string
  threads: Thread[]
  reviewSummaries: ReviewSummary[]
  delta: Delta
}
export type VerdictStatus = 'addressed' | 'partial' | 'not_addressed' | 'unverifiable'
// The follow-up verifier's verdict on one earlier ask.
export type Verdict = { threadId?: string; ask: string; status: VerdictStatus; evidence: string; fixedIn?: string }
export type FollowUpItem = Verdict & { id: string; commentId?: number; path?: string; line?: number; isResolved?: boolean; isOutdated?: boolean }

// One agent the run spawned (or will): a lens, the follow-up verifier, or a refuter of
// some groups. Reserved before its spawn, given its agentId after; `deposited` once its
// deposit was accepted. A slot that ends without one is missing coverage.
export type SlotRole = 'finder' | 'verifier' | 'refuter'
export type SlotStatus = 'queued' | 'starting' | 'running' | 'done' | 'failed' | 'lost'
export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; usd?: number; model?: string }
export type Slot = {
  role: SlotRole
  lens?: string
  groupIds?: string[]
  status: SlotStatus
  deposited: boolean
  agentId?: string
  startedAt?: number
  deadlineAt?: number
  endedAt?: number
  reason?: string
  usage?: Usage
  // Spawns refused for the concurrency limit so far (the slot is queued again), and the
  // tokens the agent had used at the last tick (the pane's live count).
  attempts?: number
  tokens?: number
  // Why a slot that ends without a deposit failed, beyond `reason`: the deposit tool's
  // last rejection and the agent's final text.
  lastRejection?: string
  finalText?: string
}

// A refuter's answer on one group. `contested` is code's, not the refuter's: a `refuted`
// whose counter-quote the quote check could not find.
export type RefuteVerdict = 'refuted' | 'narrowed' | 'survived' | 'unverifiable'
export type CounterQuote = { path: string; line: number; quote: string }
export type Refutation = {
  verdict: RefuteVerdict | 'contested'
  reasoning: string
  severity: Severity
  introducedByPr: 'yes' | 'no' | 'unclear'
  counterQuote?: CounterQuote
  counterCheck?: QuoteCheck
  tightenedClaim?: string
}
export type ChallengeState = 'none' | 'queued' | 'running' | 'done' | 'failed'
// The grouping step's overlap with an existing thread, by the thread's id.
export type GroupOverlap = { status: 'overlaps' | 'already_covered'; threadId: string; rationale?: string }
// One concern: candidates that raise it (members), its board id (F<n>), and what the
// grouping, memory and the refuter said of it.
export type Group = {
  id: string
  members: string[]
  title?: string
  claim?: string
  overlap?: GroupOverlap
  priorId?: string
  challenge: ChallengeState
  refutation?: Refutation
}

export type Draft = { id: string; kind: 'line' | 'reply' | 'body'; path?: string; line?: number; commentId?: number; body: string; alsoCovers?: string[] }
export type ReviewEvent = 'COMMENT' | 'REQUEST_CHANGES' | 'APPROVE'
// The posting plan, fixed when drafts are accepted: the preview shows it and posting sends
// exactly it. Each entry posts for `covers` (its draft's id, then the draft's alsoCovers).
// A reply's thread fields come from the board item it targets; isResolved absent = unknown.
export type PlannedReply = { id: string; covers: string[]; commentId: number; body: string; threadPath?: string; threadLine?: number; isResolved?: boolean }
// subject 'file': posted on the file, not the line (its line is outside the PR diff of a
// file the PR changes); the body names the line. A file comment with no line is a resolved
// thread's reply posted as a new comment, its body linking the thread.
export type PlannedLineComment = { id: string; covers: string[]; path: string; line?: number; body: string; subject?: 'file' }
// A line draft not posted on its line: its line is outside the PR diff, or the diff could
// not be read, so the anchor is unknown. to 'file': it posts as a file comment; otherwise
// in the review body.
export type MovedDraft = { id: string; path: string; line: number; reason: 'outside-diff' | 'diff-unavailable'; to?: 'file' }
// headSha/mergeBase: the range the anchors were checked against. body: the review body as it
// posts (body drafts and line drafts moved to it, in draft order); bodyCovers: the ids it posts for.
// alreadyPosted: ids whose drafts were left out because they had posted already.
// newThreads: reply drafts whose thread is resolved, posted as a new comment linking it.
export type PostingPlan = {
  headSha: string
  mergeBase: string
  replies: PlannedReply[]
  lineComments: PlannedLineComment[]
  body: string
  bodyCovers: string[]
  moved: MovedDraft[]
  alreadyPosted: string[]
  newThreads?: { id: string; commentId: number }[]
  // The run's bodyNote this plan was built with: the first text of `body`, covering no id.
  bodyNote?: string
}
// Where a run stands. The first five are the working stages: the review is still being made.
export type Stage = 'preparing' | 'selecting' | 'finding' | 'grouping' | 'challenging' | 'board' | 'drafting' | 'preview' | 'posting' | 'done' | 'failed'
// The PR's shape: counts from git, notable areas from the lens selector.
export type ChangeSummary = {
  scale: string
  changedFileCount?: number
  additions?: number
  deletions?: number
  notableAreas: string[]
  shapeUnavailable: boolean
}
// An existing review thread a board item matches. The thread's identity comes from the
// collected thread record, never from the model: commentId is the reply target.
export type ReviewOverlap = {
  status: 'overlaps' | 'already_covered'
  commentId?: number
  isResolved?: boolean
  threadAuthor?: string
  threadPath?: string
  threadLine?: number
  rationale?: string
}
// What the rubric made of a board item's challenge.
export type ItemVerdict = RefuteVerdict | 'contested' | 'failed' | 'not-challenged' | 'unanchored'
// A board item: one group, built from its members and its refutation. `flags` are the
// item's caveats (unconfirmed, the refuter's own severity, pre-existing), shown on it.
export type BoardItem = {
  id: string
  lens?: string
  title: string
  severity: Severity
  location?: Location
  quote?: string
  claim?: string
  failureScenario?: string
  wrongIf?: string
  suggestedFix?: string
  members?: string[]
  verdict?: ItemVerdict
  refutation?: Refutation
  flags?: string[]
  existingReviewOverlap?: ReviewOverlap
  followUpItemId?: string
  routingNote?: string
  changedSinceLastReview?: boolean
  outsideDiff?: boolean
}
// recommendedToPost: Recommended; discussionOnly: Other findings; alreadyCovered and
// discarded: Not posting, each with its reason.
export type BoardSection = 'recommendedToPost' | 'discussionOnly' | 'alreadyCovered' | 'discarded'
// The follow-up section: the reviewer's last review, what changed since, and a verdict
// on each earlier ask (P ids).
export type FollowUpBoard = {
  reviewedCommit: string
  reviewedAt: string
  reviewState: string
  threadCount: number
  deltaAvailable: boolean
  commitsSince?: number
  verifierFailed: boolean
  items: FollowUpItem[]
}
export type LensSelection = { source: 'selector' | 'all-lenses-fallback'; rationales: Record<string, string> }
// warnings are finished sentences, each printed whenever present; the flags stay for
// the choices that branch on them.
export type ReviewMeta = {
  warnings: string[]
  reviewerIsAuthor: boolean
  selectedReviewers: string[]
  lensEffort: Record<string, string>
  failedReviewers: string[]
  lensSelection: LensSelection
  threadCollectionFailed: boolean
  reviewsCollectionFailed: boolean
  groupingFailed: boolean
  groupingError?: string
}
export type Board = {
  recommendedToPost: BoardItem[]
  discussionOnly: BoardItem[]
  alreadyCovered: BoardItem[]
  discarded: BoardItem[]
  positiveObservations: string[]
  summary: ChangeSummary
  followUp: FollowUpBoard | null
  reviewMeta: ReviewMeta
}
// baseRepo is the base repository's `owner/repo` as GitHub names it (`base.repo.full_name`),
// absent when the response does not say; prepare checks it against origin.
export type PrMeta = {
  owner: string
  repo: string
  number: number
  title: string
  body: string
  author: string
  state: string
  baseRef: string
  headSha: string
  mergeableState?: string
  baseRepo?: string
}
// What the finders review: the whole PR, or on a follow-up only the files whose content
// changed since `from` (the commit the reviewer last reviewed, from GitHub or from memory).
export type Scope = { mode: 'full' } | { mode: 'delta'; from: string; source: 'github' | 'memory'; files: string[]; totalFiles: number }
// A finding remembered from an earlier run on this PR, as the grouping step sees it.
export type PriorFinding = {
  id: string
  path: string
  line?: number
  quotePrefix?: string
  title: string
  claim: string
  severity: Severity
  verdict?: string
  disposition: 'posted' | 'dismissed' | 'parked' | 'refuted'
  headSha: string
  // The run and board id that last wrote it, so later writes of that run update it.
  runId?: string
  groupId?: string
}
// The PR's head moved past the reviewed commit, to `sha`. Not rewritten: the reviewed commit
// is still in the branch, and `changed` names the PR's files that differ since it. `unread`:
// why git could not tell.
export type HeadMoved = { sha: string; rewritten: true } | { sha: string; rewritten: false; changed: string[] } | { sha: string; unread: string }
export type RunState = {
  v: 3
  runId: string
  handle: string
  stage: Stage
  error?: string
  warnings: string[]
  startedAt: number
  pr: PrMeta
  checkoutPath: string
  mergeBase: string
  baseAheadCount: number
  reviewerLogin: string
  diff: { nameStatus: string; numstat: string; shortstat: string }
  summary: ChangeSummary
  scope: Scope
  lenses: { name: string; effort: string; rationale: string }[]
  lensSource: 'selector' | 'all-lenses-fallback'
  threads: Thread[]
  threadCollectionFailed: boolean
  reviews: Review[]
  reviewsCollectionFailed: boolean
  // Why a failed collection failed.
  threadsError?: string
  reviewsError?: string
  followUp: FollowUpContext | null
  // Earlier findings on this PR (per-PR memory), read at prepare; memoryFailed when the
  // store could not be read.
  prior: PriorFinding[]
  memoryFailed?: boolean
  slots: Record<string, Slot>
  candidates: Record<string, Candidate>
  nextCandidate: number
  positives: Record<string, string[]>
  verdicts: Verdict[] | null
  // The grouping's decisions, and the positive observations it kept for the board;
  // groupingError says why a failed grouping failed.
  groups: Group[]
  groupingFailed?: boolean
  groupingError?: string
  keptPositives?: string[]
  skipChallenges?: boolean
  // Board ids the person dismissed (Not posting, restorable), and the sections the person
  // moved items to: a re-route after an on-demand challenge leaves those where they are.
  dismissed: string[]
  placed?: Record<string, BoardSection>
  // Board and follow-up items the person opened: their details show.
  toggled?: string[]
  board?: Board
  selected: string[]
  drafts: Draft[]
  firstDrafts?: Draft[]
  event: ReviewEvent | null
  posted: string[]
  // The Reword instructions given since drafting started, in order: kept with style examples.
  rewords?: string[]
  // plan: what posts, fixed with the drafts. error in 'preview' or 'done': the last post's failure.
  plan?: PostingPlan
  // Reply drafts on a resolved thread the person chose to post on that thread, not as a new comment.
  replyOnThread?: string[]
  // Review body text of the person's own, about no item: it opens the review body.
  bodyNote?: string
  headMoved?: HeadMoved
  // The moved head the person chose to post past, on the reviewed commit.
  postPast?: string
  // What chat set (update_review) and the person has not confirmed in the pane.
  fromChat?: { event?: true; body?: true }
  // Where this run's record is written (the plugin data folder); absent when it is not.
  recordDir?: string
  // Set on a run restored by --resume whose checkout is gone or has moved: the board is
  // shown, but nothing can be drafted, challenged or posted from it.
  readOnly?: string
  // "Review everything": prepared as a full review whatever a follow-up would do.
  fullReview?: true
  // While preparing: the GitHub MCP server is not connected or signed in yet, and the run
  // waits for it.
  waitingForGithub?: true
  // The GitHub MCP server found while preparing, as tool names spell it: every GitHub call
  // of the run goes to it.
  githubServer?: string
}
// The resume pointer kept with the conversation: which run, and where its record is.
export type ResumePointer = { v: 3; runId: string; recordDir: string }

declare module 'claude-code' {
  interface PluginState {
    'pr-review-toolkit': { run: RunState | null; resume: ResumePointer | null }
  }
}

import type { GithubTool, Io, McpResult } from './io'
import type { Draft, HeadMoved, PlannedReply, PostingPlan, ReviewEvent, RunState } from './types'
import { parseDeltaHunks, SHA_RE } from './followup'
import { currentHead, movedTo } from './head'
import { replyTarget, selectedItem } from './drafting'
import { errorMessage } from './text'
import { threadUrl } from './links'

// Posting: the plan fixed when drafts are accepted (anchors checked against the PR
// diff, out-of-diff line drafts posted on their file or in the review body), what blocks posting, and
// the GitHub writes that post exactly that plan. Pure but for the injected Io.

export type Hunks = [number, number][]
// Per path, the head-side hunks of the PR diff; null when they could not be read.
export type HunksByPath = Record<string, Hunks | null>
// finished: nothing more should be posted for this plan, because everything posted or
// because the last write's outcome is unknown (it may have posted, so it is not resent).
// headMoved: what stopped the post, when that was a moved head.
export type PostResult = { posted: string[]; error?: string; log: string[]; finished: boolean; headMoved?: HeadMoved }

const GIT_TIMEOUT_MS = 120000
export const MOVED_HEAD = 'The PR head moved, so nothing was posted.'

export function inDiff(hunks: Hunks, line: number): boolean {
  return hunks.some(([a, b]) => line >= a && line <= b)
}

// One path's head-side hunks between the merge base and the reviewed head. Context is
// pinned to git's defaults (three lines, no merging of nearby hunks), whatever the
// user's diff.context or diff.interHunkContext say: GitHub's PR diff shows those lines,
// so a comment on a context line stays inline. Null when the anchors are unknown: a range
// that is not two SHAs, git failing or not running, or output the host cut short.
export async function pathHunks(io: Io, run: Pick<RunState, 'mergeBase' | 'pr' | 'checkoutPath'>, path: string): Promise<Hunks | null> {
  if (!SHA_RE.test(run.mergeBase) || !SHA_RE.test(run.pr.headSha)) return null
  try {
    const r = await io.run(
      [
        'git',
        '-c',
        'core.quotePath=false',
        '--literal-pathspecs',
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '-U3',
        '--inter-hunk-context=0',
        `${run.mergeBase}..${run.pr.headSha}`,
        '--',
        path,
      ],
      { cwd: run.checkoutPath, timeoutMs: GIT_TIMEOUT_MS },
    )
    if (r.exitCode !== 0 || r.truncated) return null
    // A file the diff does not touch has no hunks: every line is outside it.
    return parseDeltaHunks(String(r.stdout)).find((f) => f.path === path)?.hunks ?? []
  } catch {
    return null
  }
}

// The hunks of every path a line draft names, and of the path a reply on a resolved
// thread would post a new comment on, one diff per path, run together.
async function draftHunks(io: Io, run: RunState, drafts: Draft[]): Promise<HunksByPath> {
  const linePaths = drafts.filter((d) => d.kind === 'line' && d.path).map((d) => d.path!)
  const threadPaths = drafts.flatMap((d) => {
    if (d.kind !== 'reply' || d.commentId === undefined) return []
    const covers = [d.id, ...(d.alsoCovers ?? [])]
    const t = replyThread(run, covers, d.commentId)
    const path = headAnchor(run, covers)?.path ?? t.threadPath
    return t.isResolved === true && path ? [path] : []
  })
  const paths = [...new Set([...linePaths, ...threadPaths])]
  // Paths are model text: a null-prototype map cannot be confused by `__proto__`.
  const out: HunksByPath = Object.create(null)
  await Promise.all(
    paths.map(async (path) => {
      out[path] = await pathHunks(io, run, path)
    }),
  )
  return out
}

// A Markdown code span around text that may itself hold backticks.
function codeSpan(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))
  const fence = '`'.repeat(longest + 1)
  return longest ? `${fence} ${text} ${fence}` : fence + text + fence
}

// The thread a reply lands on, from the covered board item it targets (the board took
// those fields from the collected thread record).
function replyThread(run: RunState, covers: string[], commentId: number): Pick<PlannedReply, 'threadPath' | 'threadLine' | 'isResolved'> {
  const out: Pick<PlannedReply, 'threadPath' | 'threadLine' | 'isResolved'> = {}
  for (const id of covers) {
    const item = selectedItem(run, id)
    if (!item || replyTarget(item) !== commentId) continue
    const t =
      'ask' in item
        ? { path: item.path, line: item.line, isResolved: item.isResolved }
        : { path: item.existingReviewOverlap?.threadPath, line: item.existingReviewOverlap?.threadLine, isResolved: item.existingReviewOverlap?.isResolved }
    if (t.path) out.threadPath = t.path
    if (t.line !== undefined) out.threadLine = t.line
    if (t.isResolved !== undefined) out.isResolved = t.isResolved
    break
  }
  return out
}

// The line of the reviewed head that the first covered finding with one names. A
// thread's own line is never used as an anchor: the read tool does not say which side
// of the diff it is on, so it may be a line of the base.
function headAnchor(run: RunState, covers: string[]): { path: string; line: number } | undefined {
  for (const id of covers) {
    const item = selectedItem(run, id)
    const at = item && !('ask' in item) ? item.location : undefined
    if (at?.path && at.line) return { path: at.path, line: at.line }
  }
  return undefined
}

// The posting plan for validated drafts: replies; line comments whose line is in the PR
// diff; file comments for line drafts outside the diff of a file the PR changes (GitHub
// takes a line comment only on a diff line); and the review body, holding body drafts and
// every line draft on a file the diff does not touch or whose diff could not be read (a
// path missing from hunksByPath counts as unread), in draft order. Drafts for items
// already posted are left out, so a reword after a partial post never sends them again.
// A reply whose thread is resolved posts as a new comment linking the thread, unless its
// id is in run.replyOnThread: on the covered finding's line, placed as a line draft is;
// with no such line, as a file comment on the file, or in the review body. run.bodyNote
// opens the review body.
export function planPosting(run: RunState, drafts: Draft[], hunksByPath: HunksByPath): PostingPlan {
  const posted = new Set(run.posted)
  const plan: PostingPlan = { ...emptyPlan(run), newThreads: [], ...(run.bodyNote ? { bodyNote: run.bodyNote } : {}) }
  const body: string[] = run.bodyNote ? [run.bodyNote] : []
  const onThread = new Set(run.replyOnThread)
  const hunksOf = (path: string) => (Object.hasOwn(hunksByPath, path) ? hunksByPath[path] : null)
  // A line comment on its line when the line is in the diff; else a file comment, or in
  // the review body when the PR does not change the file or its diff could not be read.
  const anchor = (id: string, covers: string[], path: string, line: number, text: string) => {
    const hunks = hunksOf(path)
    if (Array.isArray(hunks) && inDiff(hunks, line)) {
      plan.lineComments.push({ id, covers, path, line, body: text })
      return
    }
    const located = `${codeSpan(`${path}:${line}`)}: ${text.trim()}`
    if (hunks?.length) {
      plan.lineComments.push({ id, covers, path, line, body: located, subject: 'file' })
      plan.moved.push({ id, path, line, reason: 'outside-diff', to: 'file' })
      return
    }
    plan.moved.push({ id, path, line, reason: Array.isArray(hunks) ? 'outside-diff' : 'diff-unavailable' })
    body.push(located)
    plan.bodyCovers.push(...covers)
  }
  for (const d of drafts) {
    const covers = [d.id, ...(d.alsoCovers ?? [])]
    if (covers.some((id) => posted.has(id))) {
      plan.alreadyPosted.push(...covers)
      continue
    }
    if (d.kind === 'reply' && d.commentId !== undefined) {
      const thread = replyThread(run, covers, d.commentId)
      if (thread.isResolved !== true || onThread.has(d.id)) {
        plan.replies.push({ id: d.id, covers, commentId: d.commentId, body: d.body, ...thread })
        continue
      }
      // A reply in a resolved thread stays collapsed, so it posts as a new comment linking it.
      plan.newThreads!.push({ id: d.id, commentId: d.commentId })
      const url = threadUrl(run.pr, d.commentId)
      const text = `${url ? `Following up on [a resolved thread](${url})` : 'Following up on a resolved thread'}:\n\n${d.body.trim()}`
      const at = headAnchor(run, covers)
      if (at) anchor(d.id, covers, at.path, at.line, text)
      else if (thread.threadPath && hunksOf(thread.threadPath)?.length)
        plan.lineComments.push({ id: d.id, covers, path: thread.threadPath, body: text, subject: 'file' })
      else {
        body.push(text)
        plan.bodyCovers.push(...covers)
      }
      continue
    }
    if (d.kind === 'line' && d.path && d.line) {
      anchor(d.id, covers, d.path, d.line, d.body)
      continue
    }
    body.push(d.body.trim())
    plan.bodyCovers.push(...covers)
  }
  plan.body = body.join('\n\n')
  return plan
}

// The plan for drafts set_drafts is about to accept: the PR diff's hunks for each line
// path, then planPosting. Never rejects; an unreadable diff moves its drafts to the body.
export async function buildPlan(io: Io, run: RunState, drafts: Draft[]): Promise<PostingPlan> {
  return planPosting(run, drafts, await draftHunks(io, run, drafts))
}

// The plan that posts nothing, pinned to the run's range.
export function emptyPlan(run: RunState): PostingPlan {
  return { headSha: run.pr.headSha, mergeBase: run.mergeBase, replies: [], lineComments: [], body: '', bodyCovers: [], moved: [], alreadyPosted: [] }
}

export const hasReviewContent = (plan: PostingPlan): boolean => plan.lineComments.length > 0 || plan.body.trim() !== ''
export const reviewCovers = (plan: PostingPlan): string[] => [...plan.lineComments.flatMap((c) => c.covers), ...plan.bodyCovers]

// The review event that posting submits, for the preview's tally too: the chosen event
// when the plan has line comments or review-body text (one is required then); with
// neither, only an approval is submitted, since a Comment or Request changes review
// needs text, so replies alone submit no review ("No review event").
export function submittedEvent(run: RunState): ReviewEvent | null {
  if (!run.plan) return null
  if (hasReviewContent(run.plan)) return run.event
  return run.event === 'APPROVE' ? 'APPROVE' : null
}

// GitHub's limit on a review body, in characters.
export const BODY_MAX = 65536

// What stops this plan from posting, whatever the stage.
function planBlockers(run: RunState): string[] {
  const plan = run.plan
  if (!plan) return ['No drafts are ready to post; draft the selected items first.']
  if (plan.headSha !== run.pr.headSha || plan.mergeBase !== run.mergeBase) return ['The drafts were checked against another head or range; draft them again.']
  if (plan.bodyNote !== run.bodyNote) return ['The review body changed since this preview was built; go back to the board and preview it again.']
  if (plan.body.length > BODY_MAX) return [`The review body is ${plan.body.length} characters and GitHub takes at most ${BODY_MAX}; shorten it.`]
  const isPosted = (covers: string[]): boolean => covers.some((id) => run.posted.includes(id))
  const entries = [...plan.replies.map((r) => r.covers), ...plan.lineComments.map((c) => c.covers), ...(plan.bodyCovers.length ? [plan.bodyCovers] : [])]
  // A body note, or an approval without review text, carries no ids: when the replies
  // posted but it did not, it is still to post (a review that went through, or may have,
  // ends the run as 'done').
  const reviewLeft = !!plan.bodyNote || (!hasReviewContent(plan) && submittedEvent(run) === 'APPROVE')
  if (entries.length && entries.every(isPosted) && !reviewLeft) return ['Everything in this preview has been posted.']
  if (hasReviewContent(plan)) {
    if (!run.event) return ['Choose a review event: line comments and review-body text post as a review.']
    const done = reviewCovers(plan).filter((id) => run.posted.includes(id))
    if (done.length) return [`The review covers items already posted: ${done.join(', ')}; draft again.`]
    return []
  }
  const replies = plan.replies.filter((r) => !isPosted(r.covers))
  return replies.length || submittedEvent(run) ? [] : ['Nothing to post: approve without comments, or select items and draft them.']
}

// Why this review cannot post on the commit it reviewed now that the PR's head has moved,
// or null when it can. GitHub places a pending review's comments on the head's lines,
// whatever commit the review names, so their files must be as they were reviewed.
export function postPastBlocker(run: RunState): string | null {
  const moved = run.headMoved
  if (!moved) return null
  if ('unread' in moved) return `The new commits could not be read (${moved.unread}).`
  if (moved.rewritten) return 'The reviewed commit is no longer in the branch. Check out the new head and run /review-pr again.'
  const files = [...new Set(run.plan?.lineComments.map((c) => c.path))].filter((path) => moved.changed.includes(path))
  return files.length
    ? `The new commits changed ${files.join(', ')}, so comments there would land on the wrong lines. Ask Claude to draft them as review-body comments, or check out the new head and run /review-pr again.`
    : null
}

// Why the post button is off (empty when posting may start). Posting starts only from
// the preview.
export function postingBlockers(run: RunState | null): string[] {
  if (!run) return ['No review is open.']
  if (run.stage === 'posting') return ['The review is being posted.']
  if (run.stage === 'done') return ['Posting finished; see the result above.']
  if (run.stage !== 'preview') return ['Posting starts from the preview.']
  if (run.readOnly) return [run.readOnly]
  if (run.headMoved && (run.postPast !== run.headMoved.sha || postPastBlocker(run)))
    return ['The PR head moved since this review; see the warning in the preview.']
  return planBlockers(run)
}

// What the pane showed when the user pressed post: the plan and the event its tally named.
export type ShownPreview = { plan: PostingPlan; event: ReviewEvent | null }

// The post button's state update: claim the run for posting once (a second press finds
// it posting), clearing the last post's error. The approval is for the preview the user
// saw, so the run must still hold that plan and submit that event, compared by value. A
// blocked run is returned as it was.
export function startPosting(run: RunState | null, shown: ShownPreview): { run: RunState | null; blockers: string[] } {
  const blockers = postingBlockers(run)
  if (blockers.length || !run) return { run, blockers }
  if (JSON.stringify(run.plan) !== JSON.stringify(shown.plan) || submittedEvent(run) !== shown.event) {
    return { run, blockers: ['The preview changed; check it and post again.'] }
  }
  const { error: _lastError, ...rest } = run
  return { run: { ...rest, stage: 'posting' }, blockers }
}

// After postReview, on the run startPosting claimed (`claimed`). Another run (another
// launch nonce or task, PR or head) is returned unchanged. On the same run, what posted
// is always recorded, whatever its stage or plan now (a plan replaced or dropped while
// posting must not lose it, or a later post would send it again): never duplicated, and
// it leaves the selection, so a reword after a partial post drafts only what is still to
// post (a merged draft can never tie a posted id to an unposted one and be dropped with
// it). A run still posting goes to 'done' when finished, else back to the preview with
// the error.
export function finishPosting(run: RunState | null, claimed: RunState, out: PostResult): RunState | null {
  if (!run || run.runId !== claimed.runId) return run
  if (run.handle !== claimed.handle || run.pr.headSha !== claimed.pr.headSha) return run
  const posted = [...run.posted, ...out.posted.filter((id, i) => !run.posted.includes(id) && out.posted.indexOf(id) === i)]
  const selected = run.selected.filter((id) => !out.posted.includes(id))
  if (run.stage !== 'posting') return { ...run, posted, selected }
  const { error: _lastError, ...rest } = run
  return {
    ...rest,
    posted,
    selected,
    stage: out.finished ? 'done' : 'preview',
    ...(out.error ? { error: out.error } : {}),
    ...(out.headMoved ? { headMoved: out.headMoved } : {}),
  }
}

// A 4xx refusal in an error text: GitHub validated the request and turned it down. URLs
// are dropped first, so a PR number or repository name in the request URL cannot match.
const REFUSAL_RE = /\b(?:422|404|403)\b|validation failed|unprocessable|not found|forbidden/i
export function isRefusal(text: string): boolean {
  return REFUSAL_RE.test(text.replace(/https?:\/\/\S+/gi, ''))
}

// One GitHub write: ok; refused (nothing happened); or uncertain (it may have happened).
// GitHub's MCP server reports HTTP timeouts, connection resets and 5xx answers, some
// given after GitHub acted, as isError results like any refusal, so an isError counts
// as refused only when its text shows a 4xx refusal; any other, and a call that threw,
// is uncertain.
type Write = { ok: true } | { ok: false; refused: boolean; why: string }
async function write(io: Io, tool: GithubTool, args: Record<string, unknown>): Promise<Write> {
  let r: McpResult
  try {
    r = await io.mcp(tool, args)
  } catch (e) {
    return { ok: false, refused: false, why: errorMessage(e) }
  }
  if (!r?.isError) return { ok: true }
  const why = r.content?.find((c) => typeof c?.text === 'string')?.text || `${tool} failed`
  return { ok: false, refused: isRefusal(why), why }
}

const ids = (covers: string[]): string => covers.join(', ')
// The thread a reply goes to, as the preview and the posting log name it.
export const replyThreadText = (r: PlannedReply): string =>
  r.threadPath ? `the thread on ${r.threadPath}${r.threadLine ? `:${r.threadLine}` : ''}` : `comment ${r.commentId}`

// Post run.plan exactly: re-read the PR and stop if its head is neither the reviewed commit
// nor the one the person chose to post past; post the replies,
// then the review (a pending review, its line comments, then submit with the event and
// body; or, with no line comments, one create with the event). Ids already in run.posted
// are skipped. A failed reply stops before any review exists; a failed line comment or
// submit deletes the pending review. A failed create deletes nothing: GitHub refuses a
// second pending review, and the one it refused over may be the user's own. A write that
// may have happened (see write) counts as posted, so it is never sent twice. `posted`
// names the ids this call posted (each entry's id and alsoCovers); the error names what
// posted. Never throws.
export async function postReview(io: Io, run: RunState): Promise<PostResult> {
  const log: string[] = []
  const posted: string[] = []
  const repliesPosted: PlannedReply[] = []
  const blocked = planBlockers(run)
  if (blocked.length || !run.plan) return { posted, error: blocked[0] ?? 'Nothing to post.', log, finished: false }
  const plan = run.plan
  const where = { owner: run.pr.owner, repo: run.pr.repo, pullNumber: run.pr.number }
  const head = run.pr.headSha

  const sofar = (): string =>
    repliesPosted.length
      ? `Posted before the stop: the ${repliesPosted.length === 1 ? 'reply' : 'replies'} for ${repliesPosted.map((r) => ids(r.covers)).join('; ')}.`
      : 'Nothing was posted.'
  const stop = (error: string, finished = false): PostResult => {
    log.push(error)
    return { posted, error, log, finished }
  }

  let current: string
  try {
    current = await currentHead(io, run)
  } catch (e) {
    return stop(`Could not re-read ${run.handle} before posting: ${errorMessage(e)}. Nothing was posted.`)
  }
  if (current !== head && current !== run.postPast) return { ...stop(MOVED_HEAD), headMoved: await movedTo(io, run, current) }
  log.push(
    current === head
      ? `${run.handle} is still at ${head.slice(0, 7)}.`
      : `${run.handle} is at ${current.slice(0, 7)}; posting on the reviewed commit ${head.slice(0, 7)}, as chosen.`,
  )

  for (const reply of plan.replies) {
    if (reply.covers.some((id) => run.posted.includes(id))) {
      log.push(`Skipped the reply for ${ids(reply.covers)}: already posted.`)
      continue
    }
    const w = await write(io, 'add_reply_to_pull_request_comment', { ...where, commentId: reply.commentId, body: reply.body })
    if (w.ok) {
      posted.push(...reply.covers)
      repliesPosted.push(reply)
      log.push(`Replied on ${replyThreadText(reply)} for ${ids(reply.covers)}.`)
      continue
    }
    if (!w.refused) {
      // It may have posted: it counts as posted, so it is never sent twice.
      const before = sofar()
      posted.push(...reply.covers)
      return stop(
        `Posting stopped: GitHub did not confirm the reply for ${ids(reply.covers)} on ${replyThreadText(reply)} (${w.why}). It may have posted; check that thread. It will not be sent again. ${before} No review was submitted.`,
      )
    }
    return stop(`Posting stopped: the reply for ${ids(reply.covers)} on ${replyThreadText(reply)} failed: ${w.why}. ${sofar()} No review was submitted.`)
  }

  const event = submittedEvent(run)
  const covers = reviewCovers(plan)
  const body = plan.body.trim()

  // Deletes the pending review this call created; says how that went.
  const abandon = async (): Promise<{ deleted: boolean; note: string }> => {
    const d = await write(io, 'pull_request_review_write', { method: 'delete_pending', ...where })
    if (d.ok) {
      log.push('Deleted the pending review.')
      return { deleted: true, note: 'The pending review was deleted.' }
    }
    log.push(`Could not delete the pending review: ${d.why}.`)
    return { deleted: false, note: `The pending review could not be deleted (${d.why}); delete it on GitHub.` }
  }

  if (plan.lineComments.length) {
    const created = await write(io, 'pull_request_review_write', { method: 'create', ...where, commitID: head })
    if (!created.ok) {
      return stop(
        `Posting stopped: creating the pending review failed: ${created.why}. ${sofar()} No review was submitted; if GitHub shows a pending review of yours on this PR, submit or delete it there before posting again.`,
      )
    }
    log.push(`Started a pending review on ${head.slice(0, 7)}.`)
    for (const c of plan.lineComments) {
      const onFile = c.subject === 'file'
      const kind = onFile ? 'file comment' : 'line comment'
      const at = c.line ? `${c.path}:${c.line}` : c.path
      const anchor = onFile ? { subjectType: 'FILE' } : { line: c.line, side: 'RIGHT', subjectType: 'LINE' }
      const added = await write(io, 'add_comment_to_pending_review', { ...where, path: c.path, ...anchor, body: c.body })
      if (!added.ok) {
        // A line comment only stages: whatever happened, deleting the pending review takes it back.
        const { note } = await abandon()
        // A GraphQL out-of-diff error names no status code, so the hint goes with either.
        const what = added.refused
          ? `GitHub refused the ${kind} for ${c.id} on ${at}: ${added.why}.`
          : `GitHub did not confirm the ${kind} for ${c.id} on ${at} (${added.why}).`
        const hint = onFile
          ? `If that file is not part of the PR on GitHub (a renamed file can make it look like it is here), ask Claude to draft ${c.id} as a review-body comment.`
          : `If that line is not part of the PR diff on GitHub (a renamed file can make it look like it is here), ask Claude to draft ${c.id} as a review-body comment.`
        return stop(`Posting stopped: ${what} ${hint} ${note} ${sofar()} No review was submitted.`)
      }
      log.push(`Added the ${kind} for ${ids(c.covers)} on ${at}.`)
    }
    const submitted = await write(io, 'pull_request_review_write', { method: 'submit_pending', ...where, event, ...(body ? { body } : {}) })
    if (!submitted.ok) {
      // A pending review still there to delete was not submitted. One that cannot be
      // deleted may be gone because the submit went through (even a refusal can follow
      // a submit that landed), so the review then counts as possibly submitted.
      const { deleted, note } = await abandon()
      if (!deleted) {
        posted.push(...covers)
        return stop(
          `Posting stopped: submitting the review failed (${submitted.why}) and the pending review could not be deleted, so the review may have been submitted; check the PR. It will not be sent again. ${sofar()}`,
          true,
        )
      }
      return stop(`Posting stopped: submitting the review failed: ${submitted.why}. ${note} ${sofar()} No review was submitted.`)
    }
  } else if (event) {
    const created = await write(io, 'pull_request_review_write', { method: 'create', ...where, event, ...(body ? { body } : {}), commitID: head })
    if (!created.ok) {
      if (!created.refused) {
        posted.push(...covers)
        return stop(
          `Posting stopped: GitHub did not confirm the review submission (${created.why}), so the review may have been submitted; check the PR. It will not be sent again. ${sofar()}`,
          true,
        )
      }
      return stop(`Posting stopped: GitHub refused the review: ${created.why}. ${sofar()} No review was submitted.`)
    }
  } else {
    log.push('No review submitted: replies only.')
    return { posted, log, finished: true }
  }
  posted.push(...covers)
  const parts = [
    plan.lineComments.length ? `${plan.lineComments.length} line comment${plan.lineComments.length === 1 ? '' : 's'}` : '',
    body ? 'a review body' : '',
  ].filter(Boolean)
  log.push(`Submitted the review (${event})${parts.length ? ' with ' + parts.join(' and ') : ''}.`)
  return { posted, log, finished: true }
}

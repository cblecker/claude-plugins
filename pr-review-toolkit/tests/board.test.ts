import { expect, test } from 'claude-code/testing'
import { buildBoard, demote, dismiss, findItem, followUpBoard, followUpItems, promote, replaceItem, restore, routeGroup, tooPicky } from '../hooks/lib/board'
import { route } from '../hooks/lib/rubric'
import type { RouteInput } from '../hooks/lib/rubric'
import type { Board, BoardSection, Group, ItemVerdict, Refutation, RunState, Severity } from '../hooks/lib/types'
import { candidate, finding, runOf } from './fixtures'

const ids = (b: Board, s: BoardSection) => b[s].map((i) => i.id)

// ---- the rubric ----

const input = (severity: Severity, verdict: ItemVerdict, over: Partial<RouteInput> = {}): RouteInput => ({
  severity,
  verdict,
  covered: false,
  dismissedUnchanged: false,
  outsideDiff: false,
  unchangedSinceReview: false,
  ...over,
})
const refutation = (verdict: Refutation['verdict'], over: Partial<Refutation> = {}): Refutation => ({
  verdict,
  reasoning: 'checked',
  severity: 'important',
  introducedByPr: 'yes',
  ...over,
})
const R = 'recommendedToPost',
  O = 'discussionOnly',
  N = 'discarded'

test('the rubric table: verdict by severity', () => {
  const table: [ItemVerdict, BoardSection, BoardSection, BoardSection][] = [
    ['survived', R, R, O],
    ['narrowed', R, R, O],
    ['contested', R, O, O],
    ['unverifiable', R, O, O],
    ['failed', R, O, O],
    ['refuted', O, N, N],
    ['not-challenged', R, O, O],
    ['unanchored', O, O, O],
  ]
  for (const [verdict, ...sections] of table) {
    const got = (['critical', 'important', 'suggestion'] as const).map(
      (s) => route(input(s, verdict, { refutation: refutation(verdict === 'refuted' ? 'refuted' : 'survived', { severity: s }) })).section,
    )
    expect([verdict, ...got]).toEqual([verdict, ...sections])
  }
})

test('an unconfirmed critical stays recommended with a flag; an unconfirmed important is flagged in Other', () => {
  expect(route(input('critical', 'contested')).flags).toEqual(["unconfirmed: the refuter's counter-quote was not found in the code"])
  expect(route(input('critical', 'failed')).flags).toEqual(['unconfirmed: the challenge did not complete'])
  expect(route(input('important', 'unverifiable'))).toMatchObject({ section: O, flags: ['unconfirmed: the refuter could not verify it'] })
  expect(route(input('important', 'not-challenged'))).toEqual({ section: O, severity: 'important', flags: [], note: 'Not challenged.' })
  expect(route(input('critical', 'refuted')).flags).toEqual(['refuted, with a counter-quote found in the code'])
})

test('a refuter raises severity freely, lowers it only with a grounded counter-quote, and a lower rating is always a flag', () => {
  expect(route(input('important', 'survived', { refutation: refutation('survived', { severity: 'critical' }) }))).toMatchObject({
    severity: 'critical',
    section: R,
  })
  expect(route(input('important', 'survived', { refutation: refutation('survived', { severity: 'suggestion' }) }))).toMatchObject({
    severity: 'important',
    section: R,
    flags: ['refuter would rate this a suggestion'],
  })
  const grounded = refutation('narrowed', { severity: 'suggestion', counterQuote: { path: 'a.go', line: 2, quote: 'guard()' }, counterCheck: 'ok' })
  expect(route(input('important', 'narrowed', { refutation: grounded }))).toMatchObject({
    severity: 'suggestion',
    section: O,
    flags: ['refuter lowered this from important to suggestion'],
  })
  const ungrounded = { ...grounded, counterCheck: 'missing' as const }
  expect(route(input('important', 'narrowed', { refutation: ungrounded }))).toMatchObject({
    severity: 'important',
    section: R,
    flags: ['refuter would rate this a suggestion'],
  })
})

test('overrides: covered, then dismissed and unchanged, then pre-existing, then unchanged since your review', () => {
  expect(route(input('critical', 'survived', { covered: true, dismissedUnchanged: true }))).toMatchObject({ section: 'alreadyCovered' })
  expect(route(input('critical', 'survived', { dismissedUnchanged: true }))).toMatchObject({
    section: N,
    note: 'Previously dismissed; the code there is unchanged.',
  })
  const old = refutation('survived', { introducedByPr: 'no' })
  expect(route(input('important', 'survived', { refutation: old, outsideDiff: true }))).toMatchObject({
    section: O,
    note: "Pre-existing: outside the PR's changes.",
  })
  // Without the diff check's agreement it is only a flag; a critical is never pre-existed away.
  expect(route(input('important', 'survived', { refutation: old, outsideDiff: false }))).toMatchObject({
    section: R,
    flags: ['refuter says this predates the PR'],
  })
  expect(route(input('critical', 'survived', { refutation: { ...old, severity: 'critical' }, outsideDiff: true })).section).toBe(R)
  expect(route(input('important', 'survived', { unchangedSinceReview: true, reviewedCommit: 'abcdef1234' }))).toMatchObject({
    section: O,
    note: 'Code unchanged since your review at abcdef1.',
  })
  expect(route(input('critical', 'survived', { unchangedSinceReview: true })).section).toBe(R)
})

// ---- groups to items ----

const run = (over: Partial<RunState> = {}) =>
  runOf({
    stage: 'board',
    candidates: {
      c1: { ...candidate('c1', 'code-reviewer', finding('lead', 'important', 'a.go', 3, { suggestedFix: 'fix one' })), check: { quote: 'ok', inDiff: true } },
      c2: {
        ...candidate('c2', 'silent-failure-hunter', finding('other', 'critical', 'a.go', 9, { suggestedFix: 'fix two' })),
        check: { quote: 'missing', inDiff: null },
      },
      c3: { ...candidate('c3', 'code-reviewer', finding('outside', 'important', 'b.go', 40)), check: { quote: 'ok', inDiff: false } },
    },
    threads: [{ id: 'T1', commentId: 11, path: 'a.go', line: 3, author: 'bot', body: 'nit', isResolved: false, replies: [] }],
    ...over,
  })
const group = (id: string, members: string[], over: Partial<Group> = {}): Group => ({ id, members, challenge: 'none', ...over })

test('a group leads with its most severe anchored member, takes its severity from anchored members, and keeps every distinct fix', () => {
  const r = run()
  // c2 is critical but its quote was not found: it neither leads nor lifts the group.
  const out = routeGroup(r, group('F1', ['c1', 'c2'], { title: 'Merged', claim: 'M', refutation: refutation('survived') }))!
  expect(out.item).toMatchObject({
    id: 'F1',
    lens: 'code-reviewer, silent-failure-hunter',
    title: 'Merged',
    claim: 'M',
    severity: 'important',
    location: { path: 'a.go', line: 3 },
    quote: 'code for lead',
    suggestedFix: 'fix one\n\nfix two',
    verdict: 'survived',
    members: ['c1', 'c2'],
  })
  expect(out.section).toBe(R)
})

test("an overlap carries the collected thread, never the model's; already covered goes to Not posting", () => {
  const out = routeGroup(
    run(),
    group('F1', ['c1'], { overlap: { status: 'already_covered', threadId: 'T1', rationale: 'same' }, refutation: refutation('survived') }),
  )!
  expect(out.section).toBe('alreadyCovered')
  expect(out.item.existingReviewOverlap).toEqual({
    status: 'already_covered',
    commentId: 11,
    isResolved: false,
    threadAuthor: 'bot',
    threadPath: 'a.go',
    threadLine: 3,
    rationale: 'same',
  })
  // On one of your own threads, the item points to that thread's follow-up item.
  const followUp = followUpBoard(
    {
      reviewedCommit: 'abc1234',
      threads: [
        { id: 'T0', path: 'z.go', author: 'me', body: 'b', replies: [] },
        { id: 'T1', path: 'a.go', author: 'me', body: 'b', replies: [] },
      ],
      reviewSummaries: [],
    } as any,
    [],
    false,
  )
  const mine = routeGroup(run(), group('F1', ['c1'], { overlap: { status: 'overlaps', threadId: 'T1', rationale: 'same' } }), { followUp })!
  expect(mine.item.followUpItemId).toBe('P2')
})

test('an unanchored lead routes to Other; an outside-diff line is tagged', () => {
  expect(routeGroup(run(), group('F1', ['c2']))!).toMatchObject({ section: O, item: { verdict: 'unanchored' } })
  expect(routeGroup(run(), group('F1', ['c3'], { refutation: refutation('survived') }))!.item.outsideDiff).toBe(true)
})

test("buildBoard routes every group, applies this run's dismissals, and names lenses with no deposit", () => {
  const r = run({
    groups: [group('F1', ['c1'], { refutation: refutation('survived') }), group('F2', ['c2']), group('F3', ['c3'], { refutation: refutation('survived') })],
    dismissed: ['F3'],
    slots: {
      a: { role: 'finder', lens: 'code-reviewer', status: 'done', deposited: true },
      b: { role: 'finder', lens: 'pr-test-analyzer', status: 'failed', deposited: false },
    },
  })
  const b = buildBoard(r, ['nice'], { dismissedUnchanged: (g) => g.id === 'F9' })
  expect(ids(b, R)).toEqual(['F1'])
  expect(ids(b, O)).toEqual(['F2'])
  expect(ids(b, N)).toEqual(['F3'])
  expect(b.discarded[0]!.routingNote).toBe('Dismissed by you.')
  expect(b.reviewMeta.failedReviewers).toEqual(['pr-test-analyzer'])
  expect(b.reviewMeta.warnings).toContain(
    'pr-test-analyzer did not complete, so the board is missing that coverage and the review is narrower than the reviewer list suggests.',
  )
  expect(b.positiveObservations).toEqual(['nice'])
  expect(buildBoard({ ...r, groupingFailed: true }, []).reviewMeta.warnings.some((w) => w.startsWith('The grouping step did not complete, so'))).toBe(true)
  const failed = buildBoard({ ...r, groupingFailed: true, groupingError: 'unparseable reply' }, []).reviewMeta
  expect(failed.groupingError).toBe('unparseable reply')
  expect(failed.warnings.some((w) => w.startsWith('The grouping step did not complete (unparseable reply), so'))).toBe(true)
})

// ---- board edits ----

test('promote, demote, dismiss and restore move one item and never mutate the given board', () => {
  const b = buildBoard(run({ groups: [group('F1', ['c1'], { refutation: refutation('survived') }), group('F2', ['c2'])] }), [])
  expect(findItem(b, 'F2')).toEqual({ section: O, index: 0 })
  expect(promote(b, 'F1')).toBe(b)
  const p = promote(b, 'F2')
  expect(ids(p, R)).toEqual(['F2', 'F1'])
  expect(ids(b, R)).toEqual(['F1'])
  const d = dismiss(b, 'F1')
  expect(d.discarded[0]).toMatchObject({ id: 'F1', routingNote: 'Dismissed by you.' })
  const back = restore(d, 'F1')
  expect(back.discussionOnly.find((i) => i.id === 'F1')!.routingNote).toBe('Restored by you.')
  expect(demote(b, 'F1').discussionOnly.find((i) => i.id === 'F1')!.routingNote).toBe('Moved here by you.')
  expect('routingNote' in promote(demote(b, 'F1'), 'F1').recommendedToPost[0]!).toBe(false)
})

test('replaceItem re-routes one item, wherever it was', () => {
  const b = buildBoard(run({ groups: [group('F1', ['c1'], { refutation: refutation('survived') })] }), [])
  const moved = replaceItem(b, { ...b.recommendedToPost[0]!, verdict: 'refuted' }, N)
  expect(ids(moved, R)).toEqual([])
  expect(moved.discarded[0]!.verdict).toBe('refuted')
})

test('too picky demotes every non-critical recommendation not changed since your review, with a note', () => {
  const b = buildBoard(
    run({
      groups: [
        group('F1', ['c1'], { refutation: refutation('survived') }),
        group('F2', ['c2'], { refutation: refutation('survived', { severity: 'critical' }) }),
      ],
    }),
    [],
  )
  const t = tooPicky(b)
  expect(ids(t, R)).toEqual(['F2'])
  expect(t.discussionOnly.find((i) => i.id === 'F1')!.routingNote).toBe('Demoted at your request.')
})

// ---- follow-up ----

const mine = [
  {
    id: 'T1',
    commentId: 7,
    path: 'a.go',
    originalLine: 4,
    author: 'me',
    body: 'Please rename this.\nMore text',
    isResolved: true,
    isOutdated: true,
    replies: [],
  },
  { id: 'T2', path: 'b.go', line: 9, author: 'me', body: 'b2', replies: [] },
]

test('follow-up items: thread order from the collector, verdicts by thread id, summary asks after, P ids once', () => {
  const items = followUpItems({ verifierFailed: false }, mine, [
    { ask: 'Add a test', status: 'not_addressed', evidence: 'none yet' },
    { threadId: 'T2', ask: 'fix b', status: 'partial', evidence: 'half', fixedIn: 'abc1234' },
    { threadId: 'T9', ask: 'stray', status: 'addressed', evidence: 'x' },
  ])
  expect(items).toEqual([
    {
      id: 'P1',
      threadId: 'T1',
      commentId: 7,
      path: 'a.go',
      line: 4,
      isResolved: true,
      isOutdated: true,
      ask: 'Please rename this.',
      status: 'unverifiable',
      evidence: 'The verifier returned no verdict for this thread.',
    },
    { id: 'P2', threadId: 'T2', path: 'b.go', line: 9, ask: 'fix b', status: 'partial', evidence: 'half', fixedIn: 'abc1234' },
    { id: 'P3', ask: 'Add a test', status: 'not_addressed', evidence: 'none yet' },
  ])
  expect(items[1]!.isResolved).toBeUndefined()
})

test('follow-up items when the verifier failed: every thread unverifiable, no summary asks', () => {
  const items = followUpItems({ verifierFailed: true }, mine, null)
  expect(items.map((i) => [i.id, i.status, i.evidence])).toEqual([
    ['P1', 'unverifiable', 'The follow-up verifier did not complete.'],
    ['P2', 'unverifiable', 'The follow-up verifier did not complete.'],
  ])
  expect(items[0]!.ask).toBe('Please rename this.')
  expect(followUpItems({ verifierFailed: false }, [], null)).toEqual([])
})

test('a long thread body gives a one-line ask of at most 160 chars', () => {
  const [item] = followUpItems({ verifierFailed: false }, [{ id: 'T', path: 'a', author: 'me', body: 'x'.repeat(300), replies: [] }], [])
  expect(item!.ask).toBe('x'.repeat(160))
})

test('followUpBoard: the delta counts only when available with a file list', () => {
  const base: any = { reviewedCommit: 'abc1234', reviewedAt: '2026-01-01T00:00:00Z', reviewState: 'COMMENTED', threads: mine, reviewSummaries: [] }
  const ok = followUpBoard({ ...base, delta: { available: true, commitsSince: 3, files: [] } }, [], false)
  expect({ ...ok, items: ok.items.length }).toEqual({
    reviewedCommit: 'abc1234',
    reviewedAt: '2026-01-01T00:00:00Z',
    reviewState: 'COMMENTED',
    threadCount: 2,
    deltaAvailable: true,
    commitsSince: 3,
    verifierFailed: false,
    items: 2,
  })
  expect(followUpBoard({ ...base, delta: { available: true, commitsSince: 3 } }, [], false).deltaAvailable).toBe(false)
  expect(followUpBoard({ ...base, delta: { available: false } }, [], false).commitsSince).toBeUndefined()
  expect(followUpBoard({ ...base, reviewedCommit: '', delta: { available: true, files: [] } }, [], false).deltaAvailable).toBe(false)
  expect(followUpBoard({ ...base, delta: { available: false } }, null, true).verifierFailed).toBe(true)
})

test('a grounded lower rating shows on a critical but never removes its critical handling', () => {
  const grounded = { counterQuote: { path: 'a.go', line: 2, quote: 'guard(x)' }, counterCheck: 'ok' as const }
  const refuted = route(input('critical', 'refuted', { refutation: refutation('refuted', { severity: 'important', ...grounded }) }))
  expect(refuted).toMatchObject({ section: O, severity: 'important' })
  expect(refuted.flags).toEqual(['refuter lowered this from critical to important', 'refuted, with a counter-quote found in the code'])
  const survived = route(input('critical', 'survived', { refutation: refutation('survived', { severity: 'suggestion', ...grounded }) }))
  expect(survived).toMatchObject({ section: R, severity: 'suggestion', flags: ['refuter lowered this from critical to suggestion'] })
})

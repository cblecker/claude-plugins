import { expect, test } from 'claude-code/testing'
import { groupCandidates, groupingPrompt, numberGroups, orderedCandidates, threadText, validateGrouping } from '../hooks/lib/synthesis'
import { GROUPING_SCHEMA } from '../hooks/lib/schemas'
import type { CompleteRequest, CompleteResult, Io } from '../hooks/lib/io'
import { candidate, finding, runOf } from './fixtures'

const run = runOf({
  lenses: [
    { name: 'code-reviewer', effort: 'high', rationale: '' },
    { name: 'silent-failure-hunter', effort: 'high', rationale: '' },
  ],
  candidates: {
    c1: candidate('c1', 'code-reviewer', finding('sug', 'suggestion')),
    c2: candidate('c2', 'code-reviewer', finding('imp', 'important')),
    c3: candidate('c3', 'silent-failure-hunter', finding('crit', 'critical', 'b.go', 9)),
  },
  positives: { 'code-reviewer': ['clear names'], 'silent-failure-hunter': ['good errors', 'tidy'] },
  threads: [{ id: 'T1', commentId: 11, path: 'a.go', line: 3, author: 'bot', body: 'nit', replies: [] }],
  prior: [{ id: 'm1', path: 'b.go', line: 9, title: 'crit', claim: 'old claim', severity: 'critical', disposition: 'dismissed', headSha: 'c'.repeat(40) }],
})
const json = (prompt: string) => JSON.parse(prompt.split('\n\n')[2]!)

function ioWith(complete: (req: CompleteRequest) => Promise<CompleteResult>): Io & { calls: CompleteRequest[] } {
  const calls: CompleteRequest[] = []
  return {
    calls,
    run: async () => {
      throw new Error('run is not part of grouping')
    },
    mcp: async () => {
      throw new Error('mcp is not part of grouping')
    },
    complete: async (req) => {
      calls.push(req)
      return complete(req)
    },
  }
}
const answers = (...texts: string[]) => {
  let n = 0
  return async (): Promise<CompleteResult> => ({ isAnswered: true, text: texts[Math.min(n++, texts.length - 1)]! })
}

// ---- the input ----

test('candidates go in by id in board order, with threads, earlier findings and positives', () => {
  expect(orderedCandidates(run).map((c) => c.id)).toEqual(['c3', 'c2', 'c1'])
  const j = json(groupingPrompt(run))
  expect(j.candidates).toEqual([
    { id: 'c3', lens: 'silent-failure-hunter', path: 'b.go', line: 9, title: 'crit', claim: 'claim crit' },
    { id: 'c2', lens: 'code-reviewer', path: 'a.go', line: 3, title: 'imp', claim: 'claim imp' },
    { id: 'c1', lens: 'code-reviewer', path: 'a.go', line: 3, title: 'sug', claim: 'claim sug' },
  ])
  expect(j.earlierFindings).toEqual([{ id: 'm1', path: 'b.go', line: 9, title: 'crit', claim: 'old claim' }])
  expect(j.positiveObservations).toEqual([
    { i: 0, text: 'clear names' },
    { i: 1, text: 'good errors' },
    { i: 2, text: 'tidy' },
  ])
  // Quotes and failure scenarios are not grouping input.
  expect(groupingPrompt(run)).not.toContain('code for')
})

test("threads: other authors' text is trimmed to the gist and their replies to the last three; your own go whole", () => {
  const long = 'x'.repeat(1200)
  const replies = [1, 2, 3, 4, 5].map((n) => ({
    author: 'r' + n,
    body: n === 5 ? '<details><summary>Gist</summary>' + 'y'.repeat(500) + '</details>' : 'reply ' + n,
  }))
  const threads = [
    { id: 'T1', commentId: 1, path: 'a.go', originalLine: 3, author: 'bot', body: '<!-- hidden -->' + long, isResolved: false, replies },
    { id: 'T2', path: 'b.go', line: 4, author: 'me', body: long, replies },
  ]
  const [other, own] = json(groupingPrompt({ ...run, threads })).threads
  expect(other).toMatchObject({ id: 'T1', path: 'a.go', line: 3, author: 'bot', isResolved: false, replyCount: 5 })
  expect(other.body).toBe('x'.repeat(1000) + ' [comment truncated: 200 more chars]')
  expect(other.replies.map((r: any) => r.author)).toEqual(['r3', 'r4', 'r5'])
  expect(other.replies[2].body).toBe('Gist')
  expect(own.body).toBe(long)
  expect(own.replies).toEqual(replies)
  expect('replyCount' in own).toBe(false)
  expect('commentId' in other).toBe(false)
})

test('threadText keeps a <details> summary, collapses nested blocks, strips comments, caps', () => {
  expect(threadText('Lead\n<details><summary><b>Why</b></summary>\n<details><summary>inner</summary>deep</details>\nbody</details>\nTail', 1000)).toBe(
    'Lead\n\nWhy\n\nTail',
  )
  expect(threadText('a <!-- x --> b', 1000)).toBe('a  b')
  expect(threadText('Array<T> and <details> unclosed', 1000)).toBe('Array<T> and <details> unclosed')
  expect(threadText('abcdef', 3)).toBe('abc [comment truncated: 3 more chars]')
  expect(threadText(undefined as any, 10)).toBe('')
})

// ---- validation ----

const IDS = ['c3', 'c2', 'c1']
test('every candidate in exactly one group, and only known ids', () => {
  expect(validateGrouping({ groups: [{ members: ['c3'] }, { members: ['c2', 'c1'] }] }, IDS, [], [], 0)).toEqual({
    groups: [{ members: ['c3'] }, { members: ['c2', 'c1'] }],
    keepPositives: [],
  })
  expect(validateGrouping({ groups: [{ members: ['c3'] }] }, IDS, [], [], 0)).toBe('candidates in no group: c2, c1')
  expect(validateGrouping({ groups: [{ members: ['c3', 'c2', 'c1'] }, { members: ['c1'] }] }, IDS, [], [], 0)).toBe('a candidate in more than one group')
  expect(validateGrouping({ groups: [{ members: ['c9'] }] }, IDS, [], [], 0)).toBe('unknown candidate id c9')
  for (const j of [null, 42, 'groups', [], {}, { groups: 'x' }, { groups: [null] }, { groups: [{ id: 'c1' }] }])
    expect(typeof validateGrouping(j, IDS, [], [], 0)).toBe('string')
})

test('an unknown thread or earlier finding is dropped, merged text kept only for several members', () => {
  const out = validateGrouping(
    {
      groups: [
        { members: ['c3'], overlap: { status: 'overlaps', threadId: 'T9' }, priorId: 'm9', title: 'lone title' },
        { members: ['c2', 'c1'], overlap: { status: 'already_covered', threadId: 'T1', rationale: 'same' }, priorId: 'm1', title: 'Merged', claim: 'M' },
      ],
      keepPositives: [2, 2, 7],
    },
    IDS,
    ['T1'],
    ['m1'],
    3,
  )
  expect(out).toEqual({
    groups: [
      { members: ['c3'] },
      { members: ['c2', 'c1'], overlap: { status: 'already_covered', threadId: 'T1', rationale: 'same' }, priorId: 'm1', title: 'Merged', claim: 'M' },
    ],
    keepPositives: [2],
  })
})

test('groups are numbered F1.. by their most severe member, then first sight', () => {
  const out = numberGroups([{ members: ['c1'] }, { members: ['c2', 'c1'] }, { members: ['c3'] }], run.candidates)
  expect(out.map((g) => [g.id, g.members, g.challenge])).toEqual([
    ['F1', ['c3'], 'none'],
    ['F2', ['c2', 'c1'], 'none'],
    ['F3', ['c1'], 'none'],
  ])
})

// ---- the model call ----

test('no candidates: no model call; positives are kept, each once', async () => {
  const io = ioWith(answers('{}'))
  const out = await groupCandidates(io, { ...run, candidates: {}, positives: { 'code-reviewer': ['p', 'p'] } }, 'm1')
  expect(io.calls.length).toBe(0)
  expect(out).toEqual({ groups: [], positives: ['p'] })
})

test('a valid answer groups the candidates, with the schema, the bounds and the given model', async () => {
  const io = ioWith(
    answers(
      '{"groups":[{"members":["c3"],"priorId":"m1"},{"members":["c2","c1"],"title":"Merged","claim":"M","overlap":{"status":"overlaps","threadId":"T1"}}],"keepPositives":[1]}',
    ),
  )
  const out = await groupCandidates(io, run, 'm1')
  expect(io.calls[0]).toMatchObject({ model: 'm1', maxTokens: 32000, effort: 'medium', timeoutMs: 300000, schema: GROUPING_SCHEMA })
  expect(out.failed).toBeUndefined()
  expect(out.positives).toEqual(['good errors'])
  expect(out.groups).toEqual([
    { id: 'F1', members: ['c3'], priorId: 'm1', challenge: 'none' },
    { id: 'F2', members: ['c2', 'c1'], title: 'Merged', claim: 'M', overlap: { status: 'overlaps', threadId: 'T1' }, challenge: 'none' },
  ])
})

test('two failed answers list every candidate as its own group and say why', async () => {
  const io = ioWith(answers('{"groups":[{"members":["c3"]}]}', 'prose'))
  const out = await groupCandidates(io, run, 'm1')
  expect(io.calls.length).toBe(2)
  expect(out.failed).toBe('unparseable reply')
  expect(out.groups.map((g) => [g.id, g.members])).toEqual([
    ['F1', ['c3']],
    ['F2', ['c2']],
    ['F3', ['c1']],
  ])
  expect(out.positives).toEqual(['clear names', 'good errors', 'tidy'])
})

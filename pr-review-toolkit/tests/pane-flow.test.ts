import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { CONNECTOR, HEAD, PANE, world, WRITES } from './world'

// One review through the real hooks and the plugin's own state, the engine answered
// beneath the plugin (tests/world.ts): /review-pr prepares and selects in code, the lens
// is spawned, deposits and ends, the findings are grouped and challenged, and the board,
// the drafts and the post follow. The pane is mounted throughout.

const START = { cwd: '/w', surface: 'terminal' as const, isInteractive: true }
const REVIEW = { command: 'review-pr' } as Parameters<Engine['command']['run']>[0]
const LINK = 'https://evil.example/x'

// The model: a selection that picks code-reviewer, a grouping that keeps every candidate
// apart and the first positive.
const model = (prompt: string): string | null => {
  if (prompt.includes('## Available lenses'))
    return '{"lenses":[{"name":"code-reviewer","rationale":"always"}],"shape":{"fileCount":2,"additions":5,"deletions":1,"notableAreas":["a.go"]}}'
  if (prompt.startsWith('Group candidate findings')) return '{"groups":[{"members":["c1"]},{"members":["c2"]}],"keepPositives":[0]}'
  return null
}
const turnEnd = (agentId: string, reason: 'answer' | 'error' = 'answer') => ({
  answer: '',
  durationMs: 5,
  isAborted: false,
  turnId: 't-' + agentId,
  agentId,
  reason,
})

test('a review goes from /review-pr to posted through the pane, with its own agents', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model })
  await $.session.start(START)
  // One type per lens, the verifier and the refuter, each from its persona file.
  expect(w.types).toContain('lens-code-reviewer')
  expect(w.types).toContain('refuter')
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const shows = async (text: string | RegExp) => (await ui.find({ type: 'Text', text })) !== undefined

  // /review-pr answers at once; no model turn, and the pane opens without the keys.
  const started = await $.command.run(REVIEW)
  expect(started.text).toMatch(/^Reviewing the PR this checkout is at\./)
  expect(started.context?.[0]).toMatch(/mcp__pr-review-toolkit__get_finding/)
  await clock.settle()
  expect(w.opened[0]).toEqual({ id: 'pr-review', title: 'PR review' })
  expect(w.renamed).toEqual(['Review o/r#1'])

  // Prepared and selected in code: one lens, spawned with its prompt and a findable name.
  expect(w.spawns.map((s) => s.subagentType)).toEqual(['pr-review-toolkit:lens-code-reviewer'])
  expect(w.spawns[0]!.name).toMatch(/^prt-r[0-9a-z]+-lens-code-reviewer$/)
  expect(w.spawns[0]!.prompt).toContain('## The change')
  expect(w.spawns[0]!.prompt).not.toContain('REVIEW.md')
  expect(w.spawns[0]!.cwd).toBe('/w')
  expect(await shows(/^Running 1 lens… 0 of 1$/)).toBe(true)
  const lens = w.agent('lens-code-reviewer')
  // Its row opens its transcript.
  await ui.press({ key: `view-${lens}` })
  expect(w.viewed).toEqual([lens])

  // The lens deposits; its candidates are checked against the head.
  const deposit = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_findings',
    agentId: lens,
    findings: [
      {
        path: 'a.go',
        line: 4,
        quote: 'return split(s)[:1]',
        severity: 'critical',
        title: 'Parser drops tokens',
        claim: `Only the first token is kept, see [the docs](${LINK})`,
        failureScenario: 'parse("a b") returns ["a"]',
        wrongIf: 'callers only ever pass one token',
      },
      {
        path: 'b.go',
        line: 4,
        quote: '_ = os.ReadFile(p)',
        severity: 'important',
        title: 'Error is swallowed',
        claim: 'The read error is dropped',
        failureScenario: 'a missing file loads as empty',
        wrongIf: 'an empty config is valid',
      },
    ],
    positiveObservations: ['Clear names'],
  } as Parameters<typeof $.tool.call>[0])
  expect(deposit.result).toMatch(/^accepted/)
  expect(deposit.isEnd).toBe(true)
  // Its report never reaches the conversation.
  expect(
    await $.agent.report({
      agentId: lens,
      subagentType: 'pr-review-toolkit:lens-code-reviewer',
      provider: { plugin: 'pr-review-toolkit', tier: 'user' },
      status: 'completed',
      text: 'done',
    } as Parameters<typeof $.agent.report>[0]),
  ).toMatchObject({ consumed: expect.any(String) })

  // The lens ends: grouping, then a refuter for the two challengeable groups.
  w.ended[lens] = 'completed'
  await $.turn.complete(turnEnd(lens))
  await clock.settle()
  expect(w.spawns.map((s) => s.subagentType)).toEqual(['pr-review-toolkit:lens-code-reviewer', 'pr-review-toolkit:refuter'])
  // With the model options empty, each utility call runs on its class.
  expect(w.models).toEqual(['haiku', 'sonnet'])
  const refuter = w.agent('refuter-1')
  expect(w.spawns[1]!.prompt).toContain('"id":"F1"')
  expect(w.spawns[1]!.prompt).not.toContain('Clear names')
  expect(await shows(/^Challenging the findings… 0 of 2$/)).toBe(true)

  // F1 survives; F2 is refuted with a counter-quote that is in the code.
  const verdicts = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_refutation',
    agentId: refuter,
    verdicts: [
      { id: 'F1', verdict: 'survived', reasoning: 'parse is called with whole lines', severity: 'critical', introducedByPr: 'yes' },
      {
        id: 'F2',
        verdict: 'refuted',
        reasoning: 'load is only called after an existence check',
        severity: 'suggestion',
        introducedByPr: 'yes',
        counterQuote: { path: 'b.go', line: 3, quote: 'func load() {' },
      },
    ],
  } as Parameters<typeof $.tool.call>[0])
  expect(verdicts.result).toMatch(/^accepted/)
  w.ended[refuter] = 'completed'
  await $.turn.complete(turnEnd(refuter))
  await clock.settle()

  // The board: F1 recommended and selected, F2 not posting with its reason.
  expect(await shows(/^Recommended to post \(1\) /)).toBe(true)
  expect(w.notified).toEqual([{ title: 'o/r#1', text: 'Review ready: 1 recommended (1 critical), 0 other' }])
  expect((await ui.find({ key: 'sel-F1' }))?.props.label).toBe('[x]')
  expect(await shows("Refuted: the refuter's counter-quote is in the code.")).toBe(true)
  expect(await ui.find({ key: 'restore-F2' })).toBeDefined()
  expect(await shows('• Clear names')).toBe(true)
  // A link in an opened finding's details is not opened.
  await ui.press({ key: 'more-F1' })
  await ui.press({ key: 'details-F1', link: { href: LINK } })
  expect(w.toasts.at(-1)).toBe(`PR review: links in review text are not opened from the pane (${LINK})`)
  // The main model reads one finding in full.
  const read = await $.tool.call({ tool: 'mcp__pr-review-toolkit__get_finding', id: 'F1' } as Parameters<typeof $.tool.call>[0])
  expect(String(read.result)).toContain('"verdict":"survived"')

  // Draft, drafts, preview, post.
  await ui.press({ key: 'draft' })
  expect(w.prompts.at(-1)).toMatch(/^Draft review comments for the items selected in the review pane, following the drafting rules below/)
  expect(w.prompts.at(-1)).toContain('<drafting-rules>\nDRAFTING RULES\n</drafting-rules>')
  const drafts = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__set_drafts',
    drafts: [{ id: 'F1', kind: 'line', path: 'a.go', line: 4, body: 'This keeps only the first token.' }],
  } as Parameters<typeof $.tool.call>[0])
  expect(drafts.result).toMatch(/^accepted/)
  await ui.press({ key: 'post' })
  expect(w.writes.map((x) => x.key)).toEqual(WRITES)
  expect(w.writes[1]!.args).toMatchObject({ path: 'a.go', line: 4, body: 'This keeps only the first token.' })
  expect(await shows('Posted to o/r#1.')).toBe(true)
  expect(w.notified.at(-1)).toEqual({ title: 'o/r#1', text: 'Review posted' })
  await ui.unmount()
})

test('a review started before the GitHub server is up waits for it', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model, github: { listsUntilUp: 2 } })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  expect((await ui.find({ type: 'Progress' }))?.props.label).toBe('Waiting for the GitHub MCP server…')
  await clock.advance(1000)
  expect(w.spawns.length).toBe(0)
  await clock.advance(1000)
  await clock.settle()
  expect(w.spawns.length).toBe(1)
  await ui.unmount()
})

test('a review that finds no GitHub server in time says why; Try again starts a new one', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const github = { listsUntilUp: 999 }
  const w = world(on, { model, github })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  await clock.advance(60000)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /The GitHub MCP server is not available: no connected MCP server has the GitHub tools/ })).toBeDefined()
  github.listsUntilUp = 0
  await clock.advance(1000)
  await ui.press({ key: 'try-again' })
  await clock.settle()
  expect(w.spawns.length).toBe(1)
  await ui.unmount()
})

test('a lens that ends without a report is missing coverage, named on the board', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, {
    model: (p) =>
      p.includes('## Available lenses')
        ? '{"lenses":[{"name":"code-reviewer","rationale":"r"},{"name":"pr-test-analyzer","rationale":"t"}],"shape":{"fileCount":1,"additions":1,"deletions":0,"notableAreas":[]}}'
        : null,
  })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const cr = w.agent('lens-code-reviewer')
  const ta = w.agent('lens-pr-test-analyzer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: cr, findings: [] } as Parameters<typeof $.tool.call>[0])
  await $.turn.complete(turnEnd(cr))
  await $.turn.complete(turnEnd(ta, 'error'))
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^⚠ pr-test-analyzer did not complete/ })).toBeDefined()
  await ui.unmount()
})

test("a model class the engine refuses runs on the session's model, named on the board", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, {
    model: (p, m) => {
      if (m === 'haiku') throw new Error('model haiku is not available')
      return model(p)
    },
  })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const cr = w.agent('lens-code-reviewer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: cr, findings: [] } as Parameters<typeof $.tool.call>[0])
  await $.turn.complete(turnEnd(cr))
  await clock.settle()
  expect(w.models).toEqual(['haiku', 'claude-test'])
  expect(
    await ui.find({ type: 'Text', text: /^⚠ Lens selection could not use the haiku model, so it ran on the session's model \(claude-test\)\.$/ }),
  ).toBeDefined()
  await ui.unmount()
})

test('/review-pr while a review is being made says so and starts nothing', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model })
  await $.session.start(START)
  await $.command.run(REVIEW)
  await clock.settle()
  const again = await $.command.run(REVIEW)
  expect(again.text).toBe('A review run is already in progress for o/r#1; cancel it in the review pane first.')
  expect(w.spawns.length).toBe(1)
})

const oneLens = (p: string) =>
  p.includes('## Available lenses')
    ? '{"lenses":[{"name":"code-reviewer","rationale":"r"}],"shape":{"fileCount":1,"additions":1,"deletions":0,"notableAreas":[]}}'
    : null

test('an agent that ends with no turn.complete is settled by the tick, and the run moves on', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model: oneLens })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const lens = w.agent('lens-code-reviewer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: lens, findings: [] } as Parameters<typeof $.tool.call>[0])
  // The agent ends, but its turn.complete never arrives: the next tick reads the list.
  w.ended[lens] = 'completed'
  expect(await ui.find({ type: 'Text', text: /^Running 1 lens… 0 of 1$/ })).toBeDefined()
  await clock.advance(30000)
  expect(await ui.find({ type: 'Text', text: /^Nothing is recommended\./ })).toBeDefined()
  await ui.unmount()
})

// A lens finds two things in a.go and b.go; the grouping keeps them apart.
async function toChallenging($: Engine, on: On) {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const lens = w.agent('lens-code-reviewer')
  await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_findings',
    agentId: lens,
    findings: [
      {
        path: 'a.go',
        line: 4,
        quote: 'return split(s)[:1]',
        severity: 'critical',
        title: 'Parser drops tokens',
        claim: 'Only the first token is kept',
        failureScenario: 'parse("a b") returns ["a"]',
        wrongIf: 'one token only',
      },
      {
        path: 'b.go',
        line: 4,
        quote: '_ = os.ReadFile(p)',
        severity: 'important',
        title: 'Error is swallowed',
        claim: 'The read error is dropped',
        failureScenario: 'a missing file loads as empty',
        wrongIf: 'empty is valid',
      },
    ],
  } as Parameters<typeof $.tool.call>[0])
  w.ended[lens] = 'completed'
  await $.turn.complete(turnEnd(lens))
  await clock.settle()
  return { clock, w, ui }
}

test('a failed challenge says why: the reason, the rejected report and the last words', async ($, on) => {
  const { clock, w, ui } = await toChallenging($, on)
  const refuter = w.agent('refuter-1')
  const rejected = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_refutation',
    agentId: refuter,
    verdicts: [{ id: 'F1', verdict: 'survived' }],
  } as Parameters<typeof $.tool.call>[0])
  expect(rejected.result).toMatch(/^rejected: /)
  expect(rejected.isEnd).toBeUndefined()
  await $.agent.report({
    agentId: refuter,
    subagentType: 'pr-review-toolkit:refuter',
    provider: { plugin: 'pr-review-toolkit', tier: 'user' },
    status: 'failed',
    text: 'I could not read b.go',
  } as Parameters<typeof $.agent.report>[0])
  w.ended[refuter] = 'failed'
  await $.turn.complete(turnEnd(refuter, 'error'))
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: 'challenge failed: ended with error' })).toBeDefined()
  await ui.press({ key: 'more-F1' })
  const body = String((await ui.find({ key: 'details-F1' }))?.props.text)
  expect(body).toContain('**Challenge failed:** ended with error')
  expect(body).toContain('**Its last report was rejected:** verdicts[0].reasoning is required')
  expect(body).toContain('**Its last words:** I could not read b.go')
  const read = await $.tool.call({ tool: 'mcp__pr-review-toolkit__get_finding', id: 'F1' } as Parameters<typeof $.tool.call>[0])
  expect(String(read.result)).toContain('"challengeFailure":{"again":false,"reason":"ended with error"')
  await ui.unmount()
})

test('skip challenges stops the refuter and routes the board unchallenged', async ($, on) => {
  const { clock, w, ui } = await toChallenging($, on)
  const refuter = w.agent('refuter-1')
  await ui.press({ key: 'skip-challenges' })
  await clock.settle()
  expect(w.stopped).toEqual([refuter])
  // Not challenged: the critical stays recommended with a flag; the important waits in Other.
  expect(await ui.find({ type: 'Text', text: /^Recommended to post \(1\) / })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: '⚠ not challenged' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Error is swallowed' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: 'Not challenged.' })).toBeDefined()
  // A late deposit from the stopped refuter changes nothing.
  const late = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_refutation',
    agentId: refuter,
    verdicts: [
      { id: 'F1', verdict: 'survived', reasoning: 'r', severity: 'critical', introducedByPr: 'yes' },
      { id: 'F2', verdict: 'survived', reasoning: 'r', severity: 'important', introducedByPr: 'yes' },
    ],
  } as Parameters<typeof $.tool.call>[0])
  expect(late.result).toMatch(/^rejected: /)
  await ui.unmount()
})

test('Challenge on a board item runs a refuter for it and moves the item by its verdict', async ($, on) => {
  const { clock, w, ui } = await toChallenging($, on)
  await ui.press({ key: 'skip-challenges' })
  await clock.settle()
  // The challenge control is on the opened finding.
  await ui.press({ key: 'more-F2' })
  await ui.press({ key: 'challenge-F2' })
  await clock.settle()
  expect(w.spawns.length).toBe(3)
  expect(await ui.find({ type: 'Text', text: 'being challenged…' })).toBeDefined()
  const refuter = w.agent('refuter-2')
  expect(w.spawns.at(-1)!.prompt).toContain('"id":"F2"')
  expect(w.spawns.at(-1)!.prompt).not.toContain('"id":"F1"')
  const out = await $.tool.call({
    tool: 'mcp__pr-review-toolkit__submit_refutation',
    agentId: refuter,
    verdicts: [{ id: 'F2', verdict: 'survived', reasoning: 'nothing checks the error', severity: 'important', introducedByPr: 'yes' }],
  } as Parameters<typeof $.tool.call>[0])
  expect(out.result).toMatch(/^accepted/)
  w.ended[refuter] = 'completed'
  await $.turn.complete(turnEnd(refuter))
  await clock.settle()
  // F2 survived, so it is recommended now; the selection is the person's, so it is not added.
  expect(await ui.find({ type: 'Text', text: /^Recommended to post \(2\) / })).toBeDefined()
  expect((await ui.find({ key: 'sel-F2' }))?.props.label).toBe('[ ]')
  expect((await ui.find({ key: 'challenge-F2' }))?.props.label).toBe('challenge again')
  await ui.unmount()
})

test('a dismissed finding stays dismissed on the next run; a follow-up with nothing changed runs no lens', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  mock.store(on)
  // The grouping matches a candidate to the earlier finding when the prompt carries one.
  const w = world(on, {
    model: (p) => {
      if (p.includes('## Available lenses'))
        return '{"lenses":[{"name":"code-reviewer","rationale":"r"}],"shape":{"fileCount":1,"additions":1,"deletions":0,"notableAreas":[]}}'
      if (p.startsWith('Group candidate findings'))
        return p.includes('"earlierFindings":[{')
          ? '{"groups":[{"members":["c1"],"priorId":"m1"}],"keepPositives":[]}'
          : '{"groups":[{"members":["c1"]}],"keepPositives":[]}'
      return null
    },
  })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  const swallowed = {
    path: 'b.go',
    line: 4,
    quote: '_ = os.ReadFile(p)',
    severity: 'important',
    title: 'Error is swallowed',
    claim: 'The read error is dropped',
    failureScenario: 'a missing file loads as empty',
    wrongIf: 'empty is valid',
  }
  const review = async () => {
    const lens = w.agent('lens-code-reviewer')
    await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: lens, findings: [swallowed] } as Parameters<typeof $.tool.call>[0])
    w.ended[lens] = 'completed'
    await $.turn.complete(turnEnd(lens))
    await clock.settle()
    const refuter = w.agent('refuter-1')
    await $.tool.call({
      tool: 'mcp__pr-review-toolkit__submit_refutation',
      agentId: refuter,
      verdicts: [{ id: 'F1', verdict: 'survived', reasoning: 'r', severity: 'important', introducedByPr: 'yes' }],
    } as Parameters<typeof $.tool.call>[0])
    w.ended[refuter] = 'completed'
    await $.turn.complete(turnEnd(refuter))
    await clock.settle()
  }
  await $.command.run(REVIEW)
  await clock.settle()
  await review()
  expect(await ui.find({ type: 'Text', text: /^Recommended to post \(1\) / })).toBeDefined()
  await ui.press({ key: 'more-F1' })
  await ui.press({ key: 'dismiss-F1' })
  await clock.settle()

  // The next /review-pr is a follow-up of the head the person acted on: nothing changed, no lens.
  const spawned = w.spawns.length
  await $.command.run(REVIEW)
  await clock.settle()
  expect(w.spawns.length).toBe(spawned)
  expect(await ui.find({ type: 'Text', text: 'Reviewed 0 of 2 changed files, since' })).toBeDefined()
  expect(await ui.find({ type: 'Link', text: 'aaaaaaa' })).toBeDefined()

  // Review everything: a full run; the same finding is matched to the dismissed one and stays out.
  await ui.press({ key: 'review-everything' })
  await clock.settle()
  await review()
  expect(await ui.find({ type: 'Text', text: 'Previously dismissed; the code there is unchanged.' })).toBeDefined()
  expect(await ui.find({ key: 'restore-F1' })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Recommended to post \(0\) / })).toBeDefined()
  await ui.unmount()
})

test("the board survives the session ending and coming back (--resume), and a moved checkout's is read-only", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model: oneLens })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const lens = w.agent('lens-code-reviewer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: lens, findings: [] } as Parameters<typeof $.tool.call>[0])
  w.ended[lens] = 'completed'
  await $.turn.complete(turnEnd(lens))
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Nothing is recommended\./ })).toBeDefined()
  // The pointer is in the data folder under the session id, and the run's latest state beside it.
  const pointer = JSON.parse(w.files['/data/resume-s1.json']!)
  expect(w.files[`/data/review-${pointer.runId}-run.json`]).toBeDefined()

  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /No review in progress/ })).toBeDefined()
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Nothing is recommended\./ })).toBeDefined()
  expect(await ui.find({ key: 'cancel' })).toBeDefined()

  // The same saved run, at another head: read-only.
  const saved = JSON.parse(w.files[`/data/review-${pointer.runId}-run.json`]!)
  w.files[`/data/review-${pointer.runId}-run.json`] = JSON.stringify({ ...saved, pr: { ...saved.pr, headSha: 'f'.repeat(40) } })
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: '⚠ The checkout has moved since this review, so the board is read-only.' })).toBeDefined()
  expect(await ui.find({ key: 'cancel' })).toBeUndefined()
  await ui.unmount()
})

test('reply-on-thread toggles pressed back to back both stick', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model: oneLens })
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const lens = w.agent('lens-code-reviewer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: lens, findings: [] } as Parameters<typeof $.tool.call>[0])
  w.ended[lens] = 'completed'
  await $.turn.complete(turnEnd(lens))
  await clock.settle()
  // The saved run, turned into a preview of two replies on resolved threads, each posting
  // as a new comment; then resumed.
  const pointer = JSON.parse(w.files['/data/resume-s1.json']!)
  const file = `/data/review-${pointer.runId}-run.json`
  const saved = JSON.parse(w.files[file]!)
  const overlap = (commentId: number) => ({ status: 'overlaps', commentId, isResolved: true, threadPath: 'a.go', threadLine: 2 })
  const finding = (id: string, commentId: number) => ({ id, title: id, severity: 'suggestion', claim: id, existingReviewOverlap: overlap(commentId) })
  const drafts = [
    { id: 'F1', kind: 'reply', commentId: 7, body: 'one' },
    { id: 'F2', kind: 'reply', commentId: 9, body: 'two' },
  ]
  w.files[file] = JSON.stringify({
    ...saved,
    stage: 'preview',
    event: 'COMMENT',
    selected: ['F1', 'F2'],
    drafts,
    board: { ...saved.board, recommendedToPost: [finding('F1', 7), finding('F2', 9)] },
    plan: {
      headSha: saved.pr.headSha,
      mergeBase: saved.mergeBase,
      replies: [],
      body: '',
      bodyCovers: [],
      moved: [],
      alreadyPosted: [],
      lineComments: drafts.map((d) => ({ id: d.id, covers: [d.id], path: 'a.go', body: d.body, subject: 'file' })),
      newThreads: [
        { id: 'F1', commentId: 7 },
        { id: 'F2', commentId: 9 },
      ],
    },
  })
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ key: 'onthread-F1' })).toBeDefined()
  await Promise.all([ui.press({ key: 'onthread-F1' }), ui.press({ key: 'onthread-F2' })])
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Thread replies \(2\)/ })).toBeDefined()
  expect((await ui.find({ key: 'onthread-F1' }))?.props.label).toBe('post as a new comment instead')
  expect((await ui.find({ key: 'onthread-F2' }))?.props.label).toBe('post as a new comment instead')
  await ui.unmount()
})

// A run on the board, its pointers written; the session then ends as a resume does.
async function toBoardAndEnd($: Engine, on: On, hold: (w: ReturnType<typeof world>) => void = () => {}, opts: Parameters<typeof world>[1] = {}) {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model: oneLens, ...opts })
  hold(w)
  await $.session.start(START)
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await $.command.run(REVIEW)
  await clock.settle()
  const lens = w.agent('lens-code-reviewer')
  await $.tool.call({ tool: 'mcp__pr-review-toolkit__submit_findings', agentId: lens, findings: [] } as Parameters<typeof $.tool.call>[0])
  w.ended[lens] = 'completed'
  await $.turn.complete(turnEnd(lens))
  await clock.settle()
  await $.session.end({ reason: 'resume', sessionId: 's1', resume: { id: 's1' } })
  await clock.settle()
  return { clock, w, ui }
}

test('a post whose state cannot be saved, with a resume pointer left, sends nothing', async ($, on) => {
  // The data folder turns read-only once the preview is up: the posting state and the
  // session-keyed pointer can be neither written nor removed.
  const readOnly = { current: false }
  const { clock, w, ui } = await toBoardAndEnd($, on, () => {}, { readOnly })
  const pointer = JSON.parse(w.files['/data/resume-s1.json']!)
  const file = `/data/review-${pointer.runId}-run.json`
  const saved = JSON.parse(w.files[file]!)
  const item = { id: 'F1', title: 'F1', severity: 'important', claim: 'c', location: { path: 'a.go', line: 4 } }
  w.files[file] = JSON.stringify({
    ...saved,
    stage: 'preview',
    event: 'COMMENT',
    selected: ['F1'],
    drafts: [{ id: 'F1', kind: 'line', path: 'a.go', line: 4, body: 'one' }],
    board: { ...saved.board, recommendedToPost: [item] },
    plan: {
      headSha: saved.pr.headSha,
      mergeBase: saved.mergeBase,
      replies: [],
      body: '',
      bodyCovers: [],
      moved: [],
      alreadyPosted: [],
      lineComments: [{ id: 'F1', covers: ['F1'], path: 'a.go', line: 4, body: 'one' }],
    },
  })
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ key: 'post' })).toBeDefined()
  readOnly.current = true
  await ui.press({ key: 'post' })
  await clock.settle()
  expect(w.writes).toEqual([])
  expect(w.toasts.at(-1)).toMatch(/^Nothing was posted: the review could not be saved/)
  expect(await ui.find({ key: 'post' })).toBeDefined()
  await ui.unmount()
})

// The saved run turned into a preview of one line comment, then resumed.
async function toPreview($: Engine, on: On, over: Record<string, unknown> = {}, opts: Parameters<typeof world>[1] = {}) {
  const s = await toBoardAndEnd($, on, () => {}, opts)
  const pointer = JSON.parse(s.w.files['/data/resume-s1.json']!)
  const file = `/data/review-${pointer.runId}-run.json`
  const saved = JSON.parse(s.w.files[file]!)
  s.w.files[file] = JSON.stringify({
    ...saved,
    stage: 'preview',
    event: 'COMMENT',
    selected: ['F1'],
    drafts: [{ id: 'F1', kind: 'line', path: 'a.go', line: 4, body: 'one' }],
    board: { ...saved.board, recommendedToPost: [{ id: 'F1', title: 'F1', severity: 'important', claim: 'c', location: { path: 'a.go', line: 4 } }] },
    plan: {
      headSha: saved.pr.headSha,
      mergeBase: saved.mergeBase,
      replies: [],
      body: '',
      bodyCovers: [],
      moved: [],
      alreadyPosted: [],
      lineComments: [{ id: 'F1', covers: ['F1'], path: 'a.go', line: 4, body: 'one' }],
    },
    ...over,
  })
  await $.session.start(START)
  await s.clock.settle()
  return s
}
const update = async ($: Engine, input: Record<string, unknown>) =>
  String((await $.tool.call({ tool: 'mcp__pr-review-toolkit__update_review', ...input } as unknown as Parameters<typeof $.tool.call>[0])).result)

test('chat sets the review body in the preview, and Post sends it', async ($, on) => {
  const { w, ui } = await toPreview($, on)
  expect(await update($, { body: '/hold', agentId: 'ag9' })).toBe('rejected: only the main conversation can change the review.')
  expect(await ui.find({ type: 'Text', text: 'Body text set from chat' })).toBeUndefined()
  expect(await update($, { body: '/hold' })).toMatch(/^Changed:\n- body: set\nNothing posts until/)
  expect(await ui.find({ type: 'Text', text: 'Body text set from chat' })).toBeDefined()
  expect(w.writes).toEqual([])
  await ui.press({ key: 'post' })
  expect(w.writes.at(-1)).toMatchObject({ key: 'pull_request_review_write:submit_pending', args: { event: 'COMMENT', body: '/hold' } })
  await ui.unmount()
})

test('a review passes over a server whose token expired, and posts over the one it chose, after a resume too', async ($, on) => {
  const { w, ui } = await toPreview($, on, {}, { github: { listsUntilUp: 0, connector: true, expired: true } })
  await ui.press({ key: 'post' })
  expect(w.writes.map((x) => x.key)).toEqual(WRITES)
  expect(w.writes.every((x) => x.server === CONNECTOR)).toBe(true)
  await ui.unmount()
})

test('the head moves after the preview opened: Post stops, and posts on the reviewed commit once that is chosen', async ($, on) => {
  const head = { current: HEAD }
  const { clock, w, ui } = await toPreview($, on, {}, { head })
  head.current = 'c'.repeat(40)
  await ui.press({ key: 'post' })
  await clock.settle()
  expect(w.writes).toEqual([])
  expect(await ui.find({ key: 'post' })).toBeUndefined()
  await ui.press({ key: `post-past-${head.current}` })
  await ui.press({ key: 'post' })
  await clock.settle()
  expect(w.writes.map((x) => x.key)).toEqual(WRITES)
  expect(w.writes[0]!.args.commitID).toBe(HEAD)
  await ui.unmount()
})

test('a head that moved while the session was away is noticed as the board comes back', async ($, on) => {
  const head = { current: HEAD, unfetchable: true }
  const { clock, ui } = await toBoardAndEnd($, on, () => {}, { head })
  head.current = 'c'.repeat(40)
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /The PR head moved to ccccccc .*could not be read/ })).toBeDefined()
  // A fetch that failed can be tried again in place.
  head.unfetchable = false
  await ui.press({ key: 'check-head' })
  expect(await ui.find({ type: 'Text', text: /The PR head moved to ccccccc .*You can still draft/ })).toBeDefined()
  await ui.unmount()
})

test("the repository's REVIEW.md reaches code-reviewer only", async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { reviewMd: 'Flag every new global.' })
  await $.session.start(START)
  await $.command.run(REVIEW)
  await clock.settle()
  expect(w.spawns.length).toBeGreaterThan(1)
  expect(w.spawns.filter((s) => s.prompt.includes('Flag every new global.')).map((s) => s.subagentType)).toEqual(['pr-review-toolkit:lens-code-reviewer'])
})

test('the body input saves and clears the review body', async ($, on) => {
  const { ui } = await toPreview($, on)
  await ui.input({ key: 'review-body', text: ' /hold\nuntil Monday ' })
  expect(await ui.find({ type: 'Text', text: '/hold\nuntil Monday' })).toBeDefined()
  await ui.input({ key: 'review-body', text: '' })
  expect(await ui.find({ type: 'Text', text: 'None.' })).toBeDefined()
  await ui.unmount()
})

test('body text whose plan is still being rebuilt when Post is pressed is not kept, and says so', async ($, on) => {
  let release = () => {}
  const held = new Promise<void>((resolve) => {
    release = resolve
  })
  const holdDiff: { current?: Promise<unknown> } = {}
  const { w, ui, clock } = await toPreview($, on, {}, { holdDiff })
  holdDiff.current = held
  const typed = ui.input({ key: 'review-body', text: '/hold' })
  await clock.settle()
  await ui.press({ key: 'post' })
  release()
  await typed
  await clock.settle()
  expect(w.toasts.at(-1)).toMatch(/^PR review: the review body was not changed/)
  expect(w.writes.at(-1)!.args.body).toBeUndefined()
  await ui.unmount()
})

test('body text set while a reword is out is in the preview that comes back', async ($, on) => {
  const { ui } = await toPreview($, on)
  await ui.input({ key: 'reword', text: 'shorter' })
  expect(await update($, { body: '/hold' })).toContain('- body: set')
  await ui.press({ key: 'preview' })
  expect(await ui.find({ type: 'Text', text: 'Your text:' })).toBeDefined()
  expect(await ui.find({ key: 'post' })).toBeDefined()
  await ui.unmount()
})

test('a reword interrupted by the session ending resumes with the body text set meanwhile', async ($, on) => {
  const { ui } = await toPreview($, on, { stage: 'drafting', bodyNote: '/hold' })
  expect(await ui.find({ type: 'Text', text: 'Your text:' })).toBeDefined()
  expect(await ui.find({ key: 'post' })).toBeDefined()
  await ui.unmount()
})

test('chat starts drafting: the answer is the draft request, and no turn is submitted', async ($, on) => {
  const { w, ui } = await toPreview($, on, { stage: 'board', plan: undefined, drafts: [] })
  const answer = await update($, { startDraft: true })
  expect(answer).toContain('- startDraft: collecting drafts for F1')
  expect(answer).toContain('<drafting-rules>\nDRAFTING RULES\n</drafting-rules>')
  expect(w.prompts).toEqual([])
  expect(await ui.find({ type: 'Text', text: /^Claude is drafting/ })).toBeDefined()
  await ui.unmount()
})

test('resume uses the kept pointer when it comes back, and says so', async ($, on) => {
  const { clock, w, ui } = await toBoardAndEnd($, on)
  delete w.files['/data/resume-s1.json']
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Nothing is recommended\./ })).toBeDefined()
  expect(JSON.parse(w.files['/data/resume-last.json']!)).toMatchObject({ source: 'kept', session: 's1' })
  await ui.unmount()
})

test('resume falls back to the session-keyed pointer when the kept one never landed', async ($, on) => {
  on('state.set', { plugin: 'pr-review-toolkit', key: 'resume' }, async () => ({ deny: 'not kept' }))
  const { clock, w, ui } = await toBoardAndEnd($, on)
  await $.session.start(START)
  await clock.settle()
  expect(await ui.find({ type: 'Text', text: /^Nothing is recommended\./ })).toBeDefined()
  expect(JSON.parse(w.files['/data/resume-last.json']!)).toMatchObject({ source: 'session', session: 's1' })
  await ui.unmount()
})

test('/clear drops the session-keyed pointer, so nothing comes back after it', async ($, on) => {
  const clock = mock.clock(on, { now: Date.UTC(2026, 11, 2) })
  const w = world(on, { model: oneLens })
  await $.session.start(START)
  await $.command.run(REVIEW)
  await clock.settle()
  expect(w.files['/data/resume-s1.json']).toBeDefined()
  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  await clock.settle()
  expect(w.files['/data/resume-s1.json']).toBeUndefined()
})

test("the internal tools and agent types are hidden from the main conversation only; the advisor from the review's agents", async ($, on) => {
  on('tool.offer', async () => ({ isOffered: true }))
  on('agent.offer', async () => ({ isOffered: true }))
  const provider = { plugin: 'pr-review-toolkit', tier: 'user' as const }
  const offer = (tool: string, over: Record<string, string> = {}) =>
    $.tool.offer({ tool, provider, for: 'list', ...over } as Parameters<Engine['tool']['offer']>[0])
  expect((await offer('mcp__pr-review-toolkit__git')).isOffered).toBe(false)
  expect((await offer('mcp__pr-review-toolkit__submit_findings')).isOffered).toBe(false)
  expect((await offer('mcp__pr-review-toolkit__git', { agentId: 'ag1', subagentType: 'pr-review-toolkit:lens-code-reviewer' })).isOffered).toBe(true)
  expect((await offer('Read')).isOffered).toBe(true)
  expect((await offer('mcp__pr-review-toolkit__get_finding')).isOffered).toBe(true)
  expect((await offer('mcp__pr-review-toolkit__update_review')).isOffered).toBe(true)
  expect((await offer('mcp__pr-review-toolkit__update_review', { agentId: 'ag1' })).isOffered).toBe(false)
  expect((await offer('advisor', { agentId: 'ag1', subagentType: 'pr-review-toolkit:refuter' })).isOffered).toBe(false)
  expect((await offer('advisor')).isOffered).toBe(true)
  const agent = (name: string) => $.agent.offer({ agent: name, description: 'd', source: 'plugin', provider } as Parameters<Engine['agent']['offer']>[0])
  expect((await agent('pr-review-toolkit:lens-code-reviewer')).isOffered).toBe(false)
  expect((await agent('Explore')).isOffered).toBe(true)
})

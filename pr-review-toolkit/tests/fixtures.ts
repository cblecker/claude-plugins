import type { Candidate, Finding, RunState, Slot } from '../hooks/lib/types'

// Shared fixtures: a run of o/r#1 at HEAD over MB, and findings in the 3.0 shape.
export const HEAD = 'a'.repeat(40)
export const MB = 'b'.repeat(40)

export function runOf(over: Partial<RunState> = {}): RunState {
  return {
    v: 3,
    runId: 'r1',
    handle: 'o/r#1',
    stage: 'finding',
    warnings: [],
    startedAt: 0,
    pr: {
      owner: 'o',
      repo: 'r',
      number: 1,
      title: 'Fix the parser',
      body: '',
      author: 'author',
      state: 'open',
      baseRef: 'main',
      headSha: HEAD,
      mergeableState: 'clean',
      baseRepo: 'o/r',
    },
    checkoutPath: '/w',
    mergeBase: MB,
    baseAheadCount: 0,
    reviewerLogin: 'me',
    diff: { nameStatus: '', numstat: '', shortstat: '' },
    summary: { scale: 'small', changedFileCount: 2, additions: 10, deletions: 3, notableAreas: ['parser'], shapeUnavailable: false },
    scope: { mode: 'full' },
    lenses: [
      { name: 'code-reviewer', effort: 'high', rationale: '' },
      { name: 'pr-test-analyzer', effort: 'high', rationale: 'tests' },
    ],
    lensSource: 'selector',
    threads: [],
    threadCollectionFailed: false,
    reviews: [],
    reviewsCollectionFailed: false,
    followUp: null,
    prior: [],
    slots: {},
    candidates: {},
    nextCandidate: 1,
    positives: {},
    verdicts: null,
    groups: [],
    dismissed: [],
    selected: [],
    drafts: [],
    event: null,
    posted: [],
    ...over,
  }
}

export const finding = (title: string, severity: Finding['severity'] = 'important', path = 'a.go', line = 3, over: Partial<Finding> = {}): Finding => ({
  path,
  line,
  quote: `code for ${title}`,
  severity,
  title,
  claim: `claim ${title}`,
  failureScenario: `when ${title} happens`,
  wrongIf: `unless ${title} is handled`,
  ...over,
})

export const candidate = (id: string, lens: string, f: Finding): Candidate => ({ ...f, id, lens })

export const slot = (over: Partial<Slot> = {}): Slot => ({
  role: 'finder',
  lens: 'code-reviewer',
  status: 'running',
  deposited: false,
  agentId: 'ag1',
  ...over,
})

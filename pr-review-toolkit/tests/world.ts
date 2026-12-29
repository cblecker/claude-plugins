import type { AgentStatus, On, PaneOpenArgs } from 'claude-code'
import { GITHUB_PLUGIN } from '../hooks/lib/github'
import { GITHUB_TOOLS } from '../hooks/lib/io'

// The engine beneath the plugin for the pane's mounted tests: a checkout of o/r#1 at
// HEAD (git answered by argv prefix), its GitHub side with no threads or reviews and
// accepting every review write (answered by tool and method), a model that never
// answers (every lens runs; synthesis lists findings unmerged), and recorders for what
// the plugin opens, writes, asks Claude, logs and toasts.

export const HEAD = 'a'.repeat(40)
export const MB = 'b'.repeat(40)
export const A_GO = ['package a', '', 'func parse(s string) []string {', '\treturn split(s)[:1]', '}'].join('\n')
export const B_GO = ['package b', '', 'func load() {', '\t_ = os.ReadFile(p)', '}'].join('\n')

export const PANE = {
  plugin: 'pr-review-toolkit',
  component: 'Pane',
  requestId: 'pr-review',
  viewport: { columns: 120, rows: 40 },
  props: { title: 'PR review', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

const proc = (stdout: string, exitCode = 0) => ({ exitCode, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false })
const GIT: Record<string, ReturnType<typeof proc>> = {
  'rev-parse HEAD': proc(HEAD + '\n'),
  'rev-parse --show-toplevel': proc('/w\n'),
  'rev-parse --abbrev-ref HEAD': proc('feat/x\n'),
  'remote get-url origin': proc('git@github.com:o/r.git\n'),
  'config --get-regexp': proc('', 1),
  'status --porcelain': proc(''),
  'fetch origin refs/heads/main': proc(''),
  // The PR's head moved: the reviewed commit is still in the branch.
  'fetch --no-write-fetch-head origin refs/pull/1/head': proc(''),
  'merge-base --is-ancestor': proc(''),
  [`show ${MB}:REVIEW.md`]: proc('', 128),
  [`merge-base FETCH_HEAD ${HEAD}`]: proc(MB + '\n'),
  [`rev-list --count ${HEAD}..FETCH_HEAD`]: proc('0\n'),
  '-c core.quotePath=false diff --name-status': proc('M\ta.go\nM\tb.go\n'),
  '-c core.quotePath=false diff --numstat': proc('3\t1\ta.go\n2\t0\tb.go\n'),
  'diff --shortstat': proc(' 2 files changed, 5 insertions(+), 1 deletion(-)\n'),
  // The posting plan's anchor check: a.go's change covers lines 1-4.
  '-c core.quotePath=false --literal-pathspecs diff': proc('diff --git a/a.go b/a.go\n--- a/a.go\n+++ b/a.go\n@@ -1,2 +1,4 @@\n x\n+y\n+z\n x\n'),
  // Delta-first: the baseline commit is there, and nothing changed since it.
  'cat-file -e': proc(''),
  '-c core.quotePath=false --literal-pathspecs diff --name-only': proc(''),
  // The files at the head, for the quote checks.
  [`show ${HEAD}:a.go`]: proc(A_GO),
  [`show ${HEAD}:b.go`]: proc(B_GO),
}
const GIT_KEYS = Object.keys(GIT).sort((a, b) => b.length - a.length)

// A second server with the GitHub tools, as tool names spell it.
export const CONNECTOR = 'claude_ai_My_GitHub'
export const WRITES = ['pull_request_review_write:create', 'add_comment_to_pending_review', 'pull_request_review_write:submit_pending']
const GITHUB: Record<string, unknown> = {
  get_me: { login: 'me', profile_url: 'https://github.com/me' },
  list_pull_requests: [{ number: 1, head: { sha: HEAD } }],
  'pull_request_read:get': {
    number: 1,
    title: 'Fix the parser',
    body: '',
    state: 'open',
    mergeable_state: 'clean',
    user: { login: 'author' },
    head: { ref: 'feat/x', sha: HEAD },
    base: { ref: 'main', repo: { full_name: 'o/r' } },
  },
  'pull_request_read:get_review_comments': { review_threads: [], pageInfo: { hasNextPage: false } },
  'pull_request_read:get_reviews': [],
  ...Object.fromEntries(WRITES.map((key) => [key, { ok: true }])),
}

export type Spawn = { agentId: string; subagentType: string; name: string; prompt: string; cwd?: string }
export type World = {
  opened: PaneOpenArgs[]
  writes: { key: string; server: string; args: Record<string, unknown> }[]
  prompts: string[]
  logged: string[]
  toasts: string[]
  // Native notifications raised, and the names the session was given.
  notified: { title?: string; text: string }[]
  renamed: string[]
  // The model each model call asked for, in order.
  models: string[]
  // The review's agents: what was spawned, which ended (by id, the list's status), what
  // was stopped, and the types registered.
  spawns: Spawn[]
  ended: Record<string, string>
  stopped: string[]
  types: string[]
  viewed: (string | undefined)[]
  // What the plugin wrote with $.fs.write, by path.
  files: Record<string, string>
  // The agent of a lens or a refuter slot, by its spawn name's tail (`lens-code-reviewer`, `refuter-1`).
  agent: (tail: string) => string
}

// `placed: false` answers every pane open as a narrow terminal does: open, not drawn.
// `hold`: a promise every review write waits for before it is answered (a post that is
// still in flight until the test lets it go); `holdModel`: the same for every model call
// made while its `current` is set (a synthesis that is still being built); `calls` counts
// the model calls made. `model` answers a call by its prompt and model; a throw is the engine
// refusing to send it. `readOnly.current` refuses every write and removal in the data folder.
// `holdDiff`: the same as `holdModel` for the plan's anchor diffs.
// `github`: the plugin's MCP server is missing from that many tool lists; the claude.ai
// connector from all, unless `connector` has it up; `expired` refuses the plugin's calls.
// `head`: the PR's head commit on GitHub, HEAD when absent; `unfetchable` fails its fetch.
// `reviewMd`: the REVIEW.md at the merge base.
export function world(
  on: On,
  opts: {
    placed?: boolean
    hold?: Promise<unknown>
    holdModel?: { current?: Promise<unknown>; calls?: number }
    model?: (prompt: string, model: string) => string | null
    readOnly?: { current: boolean }
    holdDiff?: { current?: Promise<unknown> }
    github?: { listsUntilUp: number; connector?: true; expired?: true }
    head?: { current: string; unfetchable?: boolean }
    reviewMd?: string
  } = {},
): World {
  const w: World = {
    opened: [],
    writes: [],
    prompts: [],
    logged: [],
    toasts: [],
    notified: [],
    renamed: [],
    models: [],
    spawns: [],
    ended: {},
    stopped: [],
    types: [],
    viewed: [],
    files: {},
    agent: (tail) => {
      const s = w.spawns.filter((x) => x.name.endsWith('-' + tail)).at(-1)
      if (!s) throw new Error('no agent ' + tail)
      return s.agentId
    },
  }
  on('process.run', async (_$, e) => {
    const line = e.argv.slice(1).join(' ')
    const key = GIT_KEYS.find((k) => line === k || line.startsWith(k + ' '))
    if (!key) throw new Error('unexpected git ' + line)
    if (key.endsWith('--literal-pathspecs diff')) await opts.holdDiff?.current
    if (key.startsWith('fetch --no-write') && opts.head?.unfetchable) return { value: proc('', 128) }
    if (key.endsWith(':REVIEW.md') && opts.reviewMd !== undefined) return { value: proc(opts.reviewMd) }
    return { value: GIT[key]! }
  })
  on('mcp.call', async (_$, e) => {
    if (opts.github?.expired && e.server === GITHUB_PLUGIN) return { value: { content: [{ type: 'text' as const, text: 'Bad credentials' }], isError: true } }
    const key = typeof e.args.method === 'string' ? `${e.tool}:${e.args.method}` : e.tool
    if (!(key in GITHUB)) throw new Error('unexpected tool ' + key)
    if (WRITES.includes(key)) {
      w.writes.push({ key, server: e.server, args: e.args })
      await opts.hold
    }
    const answer = key === 'pull_request_read:get' && opts.head ? { ...(GITHUB[key] as object), head: { ref: 'feat/x', sha: opts.head.current } } : GITHUB[key]
    return { value: { content: [{ type: 'text' as const, text: JSON.stringify(answer) }], isError: false } }
  })
  on('tool.list', async () => {
    const servers = opts.github?.connector ? [CONNECTOR] : []
    if (!opts.github || opts.github.listsUntilUp-- <= 0) servers.push(GITHUB_PLUGIN)
    return { value: servers.flatMap((server) => GITHUB_TOOLS.map((tool) => ({ name: `mcp__${server}__${tool}`, description: '', mcp: true }))) }
  })
  const usage = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }
  on('model.complete', async (_$, e) => {
    if (opts.holdModel) opts.holdModel.calls = (opts.holdModel.calls ?? 0) + 1
    await opts.holdModel?.current
    w.models.push(e.model)
    const text = opts.model?.(e.prompt, e.model) ?? null
    return { value: text === null ? { isAnswered: false as const, reason: 'empty-reply' as const, usage } : { isAnswered: true as const, text, usage } }
  })
  on('session.model', async () => ({ value: 'claude-test' }))
  on('ui.view', async (_$, e) => {
    w.viewed.push(e.agentId)
    return { value: {} }
  })
  // The engine beneath the review's agents: types register, spawns start, the list says
  // which have ended, TaskStop is recorded.
  on('agent.register', async (_$, e) => {
    w.types.push(e.name)
    return { value: { agent: 'pr-review-toolkit:' + e.name } }
  })
  on('agent.limits', async () => ({ value: { concurrent: 20, depth: 3, isBackgroundEnabled: true } }))
  on('agent.spawn', async (_$, e) => {
    const agentId = 'ag' + (w.spawns.length + 1)
    // Beneath the plugins, a spawn arrives as the Agent tool's input.
    const raw = e as unknown as { subagent_type?: string; subagentType?: string }
    w.spawns.push({ agentId, subagentType: String(raw.subagent_type ?? raw.subagentType), name: String(e.name ?? ''), prompt: e.prompt, cwd: e.cwd })
    return { model: 'claude-test', agentId }
  })
  on('agent.list', async () => ({
    value: w.spawns.map((s) => ({
      id: s.agentId,
      name: s.name,
      type: s.subagentType,
      status: (w.ended[s.agentId] ?? 'running') as AgentStatus,
      description: '',
      kind: 'local_agent' as const,
      taskStatus: 'running' as const,
      label: '',
      startTime: 0,
      cwd: '/w',
      tokenCount: 0,
      tokenSamples: [],
      hasRow: false,
      usage: [{ ...usage, input_tokens: 100, output_tokens: 10, model: 'claude-test' }],
      cost: { usd: 0.01 },
    })),
  }))
  on('tool.call', { tool: 'TaskStop' }, async (_$, e) => {
    const id = String((e as { task_id?: unknown }).task_id)
    w.stopped.push(id)
    w.ended[id] = 'killed'
    return { result: { message: 'stopped' } }
  })
  // Files: what the plugin wrote (the data folder) reads back; anything else is a persona or the rules.
  const refused = (path: unknown) => {
    if (opts.readOnly?.current && String(path).startsWith('/data/')) throw new Error('EROFS: ' + String(path))
  }
  on('fs.write', async (_$, e) => {
    refused(e.path)
    w.files[String(e.path)] = String(e.text)
    return { value: undefined }
  })
  on('fs.read', async (_$, e) => {
    const p = String(e.path)
    if (p in w.files) return { value: w.files[p]! }
    if (p.startsWith('/data/')) throw new Error('ENOENT: ' + p)
    return { value: p.endsWith('drafting.md') ? 'DRAFTING RULES' : 'PERSONA ' + p.split('/').pop() }
  })
  on('fs.exists', async (_$, e) => ({ value: String(e.path) === '/w' || String(e.path) in w.files }))
  on('fs.remove', async (_$, e) => {
    refused(e.path)
    delete w.files[String(e.path)]
    return { value: undefined }
  })
  on('process.hookEnv', async () => ({ value: { CLAUDE_PLUGIN_DATA: '/data', CLAUDE_CODE_SESSION_ID: 's1' } }))
  on('tool.register', async (_$, e) => ({ value: { tool: 'mcp__pr-review-toolkit__' + e.name } }))
  on('command.register', async (_$, e) => ({ value: { command: e.name } }))
  // What the engine does beneath the plugin as a session ends or (re)starts.
  on('session.end', async (_$, e) => ({ sessionId: e.sessionId }))
  on('session.start', async (_$, e) => ({ cwd: e.cwd }))
  on('turn.complete', async (_$, e) => ({ text: e.answer }))
  on('ui.open', async (_$, e) => {
    w.opened.push(e)
    return {
      value:
        opts.placed === false
          ? { isPlaced: false as const, reason: 'the terminal is 100 columns wide; an unasked pane needs 144' }
          : { isPlaced: true as const },
    }
  })
  on('prompt.submit', async (_$, e) => {
    w.prompts.push(e.text)
    return { text: e.text }
  })
  on('ui.log', async (_$, e) => {
    if (e.to !== 'debug') w.logged.push(e.text)
    return { value: undefined }
  })
  on('ui.toast', async (_$, e) => {
    w.toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.notify', async (_$, e) => {
    w.notified.push({ title: e.title, text: e.text })
    return { value: { isSent: true as const, channel: 'terminal_bell' } }
  })
  on('session.redact', async (_$, e) => ({ value: e.text }))
  on('command.run', { command: 'rename' }, async (_$, e) => {
    w.renamed.push(e.args)
    return { text: '' }
  })
  return w
}

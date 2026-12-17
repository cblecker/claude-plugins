import type { Usage } from './types'
import type { LiveAgents, Limits } from './machine'
import { MAX_ATTEMPTS } from './machine'

// What the engine in register.ts reads from the platform, as pure functions: the plugin
// options, the run's bounds, and the session's agents.

export type Options = {
  finderModel: string
  refuterModel: string
  utilityModel: string
  finderMaxTurns: number
  refuterMaxTurns: number
  slotDeadlineMinutes: number
  refuteCap: number
  groupsPerRefuter: number
  inlinePatchChars: number
  deltaFirst: boolean
  memory: boolean
}
export const DEFAULT_OPTIONS: Options = {
  finderModel: '',
  refuterModel: '',
  utilityModel: '',
  finderMaxTurns: 60,
  refuterMaxTurns: 40,
  slotDeadlineMinutes: 15,
  refuteCap: 12,
  groupsPerRefuter: 4,
  inlinePatchChars: 60000,
  deltaFirst: true,
  memory: true,
}

// The model class each role runs on when its option is empty. Each environment maps the
// aliases to its own models (on a gateway, ANTHROPIC_DEFAULT_*_MODEL), so no role depends on
// the session's model.
export const MODEL_CLASS = { finder: 'opus', refuter: 'opus', selection: 'haiku', grouping: 'sonnet' } as const

const num = (v: unknown, d: number, min: number): number => (typeof v === 'number' && Number.isFinite(v) && v >= min ? Math.floor(v) : d)

// The options as the plugin uses them: each field of the right type and range, else its
// default.
export function readOptions(raw: Readonly<Record<string, unknown>> | undefined): Options {
  const o = raw ?? {}
  const s = (k: keyof Options): string => (typeof o[k] === 'string' ? (o[k] as string).trim() : (DEFAULT_OPTIONS[k] as string))
  const b = (k: keyof Options): boolean => (typeof o[k] === 'boolean' ? (o[k] as boolean) : (DEFAULT_OPTIONS[k] as boolean))
  return {
    finderModel: s('finderModel'),
    refuterModel: s('refuterModel'),
    utilityModel: s('utilityModel'),
    finderMaxTurns: num(o.finderMaxTurns, DEFAULT_OPTIONS.finderMaxTurns, 1),
    refuterMaxTurns: num(o.refuterMaxTurns, DEFAULT_OPTIONS.refuterMaxTurns, 1),
    slotDeadlineMinutes: num(o.slotDeadlineMinutes, DEFAULT_OPTIONS.slotDeadlineMinutes, 1),
    refuteCap: num(o.refuteCap, DEFAULT_OPTIONS.refuteCap, 0),
    groupsPerRefuter: num(o.groupsPerRefuter, DEFAULT_OPTIONS.groupsPerRefuter, 1),
    inlinePatchChars: num(o.inlinePatchChars, DEFAULT_OPTIONS.inlinePatchChars, 0),
    deltaFirst: b('deltaFirst'),
    memory: b('memory'),
  }
}

// How many of the run's agents may run at once: the session's bound, kept under the
// engine's own share so the person's agents still have room.
export const MAX_PARALLEL = 8
export function limitsFor(options: Options, concurrent: number, now: number): Limits {
  return {
    now,
    capacity: Math.max(1, Math.min(MAX_PARALLEL, concurrent - 2)),
    deadlineMs: options.slotDeadlineMinutes * 60000,
    refuteCap: options.refuteCap,
    groupsPerRefuter: options.groupsPerRefuter,
    maxAttempts: MAX_ATTEMPTS,
  }
}

type AgentRow = {
  id: string
  status: string
  name?: string
  description?: string
  tokenCount?: number
  usage?: readonly { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; model?: string }[]
  cost?: { usd: number }
  model?: string
}

// The session's agents as the tick reads them: status by id, id by spawn name.
export function liveAgents(rows: readonly AgentRow[]): LiveAgents {
  const byId: Record<string, string> = Object.create(null)
  const byName: Record<string, string> = Object.create(null)
  const tokens: Record<string, number> = Object.create(null)
  for (const r of rows) {
    byId[r.id] = r.status
    if (typeof r.tokenCount === 'number') tokens[r.id] = r.tokenCount
    if (r.name) byName[r.name] = r.id
    // A spawn's description ends with its name in brackets (machine.ts spawnDescription).
    const tag = /\[(prt-[^\]]+)\]$/.exec(r.description ?? '')
    if (tag) byName[tag[1]!] = r.id
  }
  return { byId, byName, tokens }
}

// One agent's tokens and cost so far, summed over the models that answered it, and the
// model that did most of its work (a side call can run on a smaller one).
export function usageOf(row: AgentRow | undefined): Usage | undefined {
  if (!row || !row.usage?.length) return row?.cost ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: row.cost.usd } : undefined
  const u: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const x of row.usage) {
    u.input += x.input_tokens ?? 0
    u.output += x.output_tokens ?? 0
    u.cacheRead += x.cache_read_input_tokens ?? 0
    u.cacheWrite += x.cache_creation_input_tokens ?? 0
  }
  if (row.cost) u.usd = row.cost.usd
  const model = row.usage.reduce((a, b) => ((b.output_tokens ?? 0) > (a.output_tokens ?? 0) ? b : a)).model ?? row.model
  if (model) u.model = model
  return u
}

export type Effort = 'low' | 'medium' | 'high'
// One review lens: when the selector should run it, its effort, and whether it reads the
// project's CLAUDE.md (only code-reviewer checks project guidelines). Its persona is
// lenses/<name>.md, read at runtime from the plugin root; lenses/UPSTREAM.json records
// where each persona came from.
export type RosterLens = { name: string; runsWhen: string; effort: Effort; readsClaudeMd?: true }
export const ROSTER: readonly RosterLens[] = [
  { name: 'code-reviewer', runsWhen: 'Always — general code correctness, maintainability, and guideline adherence.', effort: 'medium', readsClaudeMd: true },
  { name: 'silent-failure-hunter', runsWhen: 'Changes touch error handling, try/catch, retries, or fallback logic.', effort: 'medium' },
  { name: 'pr-test-analyzer', runsWhen: 'Functional code changed that should have corresponding tests.', effort: 'medium' },
  { name: 'comment-analyzer', runsWhen: 'Changes touch docs files, or add or modify comments or docstrings.', effort: 'medium' },
  { name: 'type-design-analyzer', runsWhen: 'Changes introduce or modify type definitions in typed languages.', effort: 'medium' },
  {
    name: 'security-reviewer',
    runsWhen: 'Changes touch auth, crypto, tokens, credentials, input handling at trust boundaries, or other security-sensitive code.',
    effort: 'medium',
  },
  { name: 'api-compat-reviewer', runsWhen: 'Changes touch public APIs, exports, schemas, or client-facing interfaces.', effort: 'medium' },
  { name: 'concurrency-reviewer', runsWhen: 'Changes touch mutexes, locks, channels, goroutines, async, or parallel code.', effort: 'medium' },
]
export const LENS_NAMES = ROSTER.map((l) => l.name)
export function lensEffort(name: string): Effort {
  return ROSTER.find((l) => l.name === name)?.effort ?? 'medium'
}
// The persona file of a lens, relative to the plugin root.
export const lensFile = (name: string): string => `/lenses/${name}.md`

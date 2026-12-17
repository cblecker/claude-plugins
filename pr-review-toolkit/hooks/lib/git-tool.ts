import type { Io } from './io'

// The read-only git tool the review agents call (`mcp__pr-review-toolkit__git`). It
// takes git's arguments as a list and runs them with no shell, so there is no quoting,
// expansion or redirection to judge: what is left is which subcommands and options git
// may run. The PR under review is untrusted text that may steer the agent, so this is a
// whitelist, and a refusal names what is allowed.

// rev-list and merge-base only in their counting and ancestry forms: anything else
// lists every commit, which the agents never need.
const SUBCOMMANDS: Record<string, string | null> = {
  diff: null,
  show: null,
  log: null,
  blame: null,
  'rev-list': '--count',
  'merge-base': '--is-ancestor',
}

// Long options that write a file, read one from outside the checkout, run another
// program or open a viewer. Git accepts unambiguous abbreviations, so a prefix of
// one (`--cont` for `--contents`) is refused too, and so is anything that extends it.
const REFUSED_LONG = [
  '--output',
  '--no-index',
  '--contents',
  '--orderfile',
  '--ignore-revs-file',
  '--show-signature',
  '--help',
  '--ext-diff',
  '--textconv',
  '--exec',
]

// Words that name something outside the checkout: an absolute or `~` path, the same
// behind `--opt=` or a bundled `-xX` short option, or any `..` path segment (revision
// ranges like `a..b` stay allowed).
const OUTSIDE = [/^[/~]/, /=[/~]/, /^-[A-Za-z0-9]*[/~]/, /(^|\/)\.\.(\/|$)|\.\.\//]
// biome-ignore lint/suspicious/noControlCharactersInRegex: matches control characters to refuse them
const CONTROL = /[\x00-\x1f\x7f]/

function refusedArg(arg: string, sub: string): boolean {
  if (CONTROL.test(arg)) return true
  if (OUTSIDE.some((re) => re.test(arg))) return true
  if (arg.includes('%G')) return true // %G? and friends run gpg over the commit's signature
  if (arg.startsWith('--')) {
    const name = arg.split('=')[0]!
    if (name === '--text') return false // a prefix of --textconv, and harmless itself
    return REFUSED_LONG.some((full) => name.startsWith(full) || (name.length >= 3 && full.startsWith(name)))
  }
  if (arg === '-h' || /^-[^-]*O/.test(arg)) return true // usage viewer; -O<orderfile>, also bundled (-pO...)
  return sub === 'blame' && /^-[^-]*S/.test(arg) // -S <revs-file>, also bundled (-wSl): a file's lines echo in the errors
}

export const GIT_USAGE =
  'args is git\'s argument list without "git", starting with the subcommand: diff, show, log or blame with read-only options; rev-list only with --count; merge-base only with --is-ancestor. Paths are relative to the checkout and taken literally, with no globs.'

// Why these arguments are refused, or null when the git tool may run them.
export function gitArgsError(args: unknown): string | null {
  if (!Array.isArray(args) || args.length === 0 || args.some((a) => typeof a !== 'string')) return `rejected: ${GIT_USAGE}`
  const [sub, ...rest] = args as string[]
  if (!Object.hasOwn(SUBCOMMANDS, sub!)) return `rejected: git ${sub} is not available. ${GIT_USAGE}`
  const required = SUBCOMMANDS[sub!]
  if (required && !rest.includes(required)) return `rejected: git ${sub} runs only with ${required}. ${GIT_USAGE}`
  const bad = rest.find((arg) => refusedArg(arg, sub!))
  return bad === undefined
    ? null
    : `rejected: "${bad.slice(0, 80)}" is not allowed here (it writes a file, reads outside the checkout, or runs another program). ${GIT_USAGE}`
}

export const GIT_OUTPUT_MAX = 60000

// Runs a git tool call in the checkout and answers the text the agent reads: git's
// output, cut at GIT_OUTPUT_MAX characters with a marker saying so, or why it failed.
export async function runGitTool(io: Io, cwd: string, args: unknown): Promise<string> {
  const refused = gitArgsError(args)
  if (refused) return refused
  const [sub, ...rest] = args as string[]
  // External diff drivers and text conversion run programs a repository's config names.
  const safety = sub === 'diff' || sub === 'show' || sub === 'log' ? ['--no-ext-diff', '--no-textconv'] : sub === 'blame' ? ['--no-textconv'] : []
  // Paths are taken as written: a filename that looks like pathspec magic names itself.
  const r = await io.run(['git', '-c', 'core.quotePath=false', '--literal-pathspecs', sub!, ...safety, ...rest], { cwd, timeoutMs: 60000 })
  if (r.exitCode !== 0 && !(sub === 'merge-base' && r.exitCode === 1))
    return `git ${sub} failed (exit ${r.exitCode}): ${String(r.stderr).trim().slice(0, 2000)}`
  const out = sub === 'merge-base' ? (r.exitCode === 0 ? 'yes: it is an ancestor' : 'no: it is not an ancestor') : String(r.stdout)
  if (out.length <= GIT_OUTPUT_MAX && !r.truncated) return out || '(no output)'
  return out.slice(0, GIT_OUTPUT_MAX) + `\n[output cut at ${GIT_OUTPUT_MAX} characters; narrow the range or the paths]`
}

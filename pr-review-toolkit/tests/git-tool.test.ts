import { expect, test } from 'claude-code/testing'
import { gitArgsError, GIT_OUTPUT_MAX, runGitTool } from '../hooks/lib/git-tool'
import type { Io } from '../hooks/lib/io'

const ok = (...args: string[]) => gitArgsError(args) === null

test('allows read-only subcommands with the usual revision, format and path syntax', () => {
  expect(ok('diff', '--name-status', 'a..b')).toBe(true)
  expect(ok('diff', '--src-prefix=a/', '--dst-prefix=b/', 'a', 'b', '--', 'docs/a file (draft).md')).toBe(true)
  expect(ok('log', '--oneline', 'HEAD~3..HEAD^', '--', 'pr-review-toolkit/')).toBe(true)
  expect(ok('log', '--format=%h %s', '--grep=a; b', '-n', '5', '-S', 'foo')).toBe(true)
  expect(ok('show', 'bacd8ec:README.md')).toBe(true)
  expect(ok('blame', '-w', '-L', '1,9', 'HEAD', '--', 'f.ts')).toBe(true)
  expect(ok('diff', '--text', 'a', 'b')).toBe(true)
  expect(ok('rev-list', '--count', 'a..b')).toBe(true)
  expect(ok('merge-base', '--is-ancestor', 'a', 'b')).toBe(true)
  expect(ok('log', 'main..feat/x', '--', 'src/a..b.go')).toBe(true)
})

test('refuses other subcommands, and rev-list and merge-base outside their one form', () => {
  for (const args of [
    ['push', 'origin'],
    ['commit', '-m', 'x'],
    ['status'],
    ['-C', 'x', 'log'],
    ['-c', 'alias.x=!sh', 'x'],
    ['rev-list', 'a..b'],
    ['merge-base', 'a', 'b'],
  ]) {
    expect(gitArgsError(args)).toMatch(/^rejected: /)
  }
  for (const bad of [undefined, 'log', [], [1], ['log', 2]]) expect(gitArgsError(bad)).toMatch(/^rejected: args is/)
})

test('refuses options that write a file, read outside the checkout, or run another program', () => {
  const refused = [
    ['diff', '--output=README.md'],
    ['diff', '--outpu=x'],
    ['diff', '--output-indicator-new=+'],
    ['diff', '--no-index', '/dev/null', '/etc/hosts'],
    ['diff', '/etc/hosts'],
    ['diff', '~/.aws/credentials'],
    ['diff', '../../etc/hosts'],
    ['diff', 'a/../../b'],
    ['diff', '..'],
    ['diff', '-S../x'],
    ['blame', '--contents=/etc/hosts', 'f'],
    ['blame', '--cont=README.md', 'f'],
    ['blame', '-S', 'revs', 'f'],
    ['blame', '-wSl', 'f'],
    ['blame', '--ignore-revs-file=x', 'f'],
    ['diff', '-O/etc/hosts'],
    ['diff', '-pOorder.txt'],
    ['diff', '--orderfile=o'],
    ['log', '--show-sig'],
    ['log', '--format=%G? %h'],
    ['log', '--help'],
    ['log', '-h'],
    ['log', '--format=/etc/hosts'],
    ['diff', '--ext-diff'],
    ['diff', '--textconv'],
    ['log', 'x\nrm'],
  ]
  for (const args of refused) expect([args, gitArgsError(args)]).toEqual([args, expect.stringMatching(/^rejected: /)])
})

const io = (stdout: string, exitCode = 0, seen: string[][] = []): Io => ({
  run: async (argv) => {
    seen.push(argv)
    return { exitCode, stdout, stderr: 'boom', truncated: false }
  },
  mcp: async () => ({}),
  complete: async () => ({ isAnswered: false, text: '' }),
})

test('runs git in the checkout with external programs and pathspec magic off, and caps the output', async () => {
  const seen: string[][] = []
  expect(await runGitTool(io('diff text', 0, seen), '/w', ['diff', 'a', 'b', '--', ':(literal)foo.ts'])).toBe('diff text')
  expect(seen[0]).toEqual([
    'git',
    '-c',
    'core.quotePath=false',
    '--literal-pathspecs',
    'diff',
    '--no-ext-diff',
    '--no-textconv',
    'a',
    'b',
    '--',
    ':(literal)foo.ts',
  ])
  expect(await runGitTool(io('', 0, seen), '/w', ['blame', 'f'])).toBe('(no output)')
  expect(seen[1]).toEqual(['git', '-c', 'core.quotePath=false', '--literal-pathspecs', 'blame', '--no-textconv', 'f'])
  const long = await runGitTool(io('x'.repeat(GIT_OUTPUT_MAX + 5)), '/w', ['log'])
  expect(long.endsWith(`[output cut at ${GIT_OUTPUT_MAX} characters; narrow the range or the paths]`)).toBe(true)
})

test('answers a refusal, a failure, and the ancestry check in words', async () => {
  expect(await runGitTool(io(''), '/w', ['push'])).toMatch(/^rejected: git push is not available/)
  expect(await runGitTool(io('', 128), '/w', ['show', 'nope'])).toBe('git show failed (exit 128): boom')
  expect(await runGitTool(io('', 0), '/w', ['merge-base', '--is-ancestor', 'a', 'b'])).toBe('yes: it is an ancestor')
  expect(await runGitTool(io('', 1), '/w', ['merge-base', '--is-ancestor', 'a', 'b'])).toBe('no: it is not an ancestor')
})

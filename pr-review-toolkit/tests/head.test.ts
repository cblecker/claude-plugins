import { expect, test } from 'claude-code/testing'
import { noteHead, readHead } from '../hooks/lib/head'
import type { Io } from '../hooks/lib/io'
import { HEAD, runOf } from './fixtures'

const NEW = 'c'.repeat(40)
const run = runOf({ stage: 'board', diff: { nameStatus: 'M\ta.go\nM\tb.go\n', numstat: '', shortstat: '' } })

// The PR's head as GitHub answers it (an Error is a failed read), git exiting 1 on the subcommand `fails`.
function stub(head: string | Error, fails?: string) {
  const git: string[] = []
  const io: Io = {
    run: async (argv) => {
      git.push(argv.slice(1).join(' '))
      return { exitCode: fails && argv.includes(fails) ? 1 : 0, stdout: argv.includes('--name-only') ? 'b.go\0other.go\0' : '', stderr: '' }
    },
    mcp: async () => {
      if (head instanceof Error) throw head
      return { content: [{ type: 'text', text: JSON.stringify({ head: { sha: head } }) }] }
    },
    complete: async () => {
      throw new Error('unexpected model call')
    },
  }
  return { io, git }
}

test('readHead: the head is where it was, moved on with the PR files that changed, or was rewritten', async () => {
  const same = stub(HEAD)
  expect(await readHead(same.io, run)).toBe(null)
  expect(same.git).toEqual([])
  const moved = stub(NEW)
  expect(await readHead(moved.io, run)).toEqual({ sha: NEW, rewritten: false, changed: ['b.go'] })
  expect(moved.git.slice(0, 2)).toEqual(['fetch --no-write-fetch-head origin refs/pull/1/head', `merge-base --is-ancestor ${HEAD} ${NEW}`])
  expect(await readHead(stub(NEW, '--is-ancestor').io, run)).toEqual({ sha: NEW, rewritten: true })
  // A git failure is not a rewritten branch.
  for (const fails of ['fetch', '--name-only'])
    expect(await readHead(stub(NEW, fails).io, run)).toEqual({ sha: NEW, unread: expect.stringContaining('failed') })
  const option = stub('--upload-pack=x')
  expect(await readHead(option.io, run)).toEqual({ sha: '--upload-pack=x', unread: expect.any(String) })
  expect(option.git).toEqual([])
  await expect(readHead(stub(new Error('server gone')).io, run)).rejects.toThrow('server gone')
})

test('noteHead: a move is kept on its own run only, and a head that is back clears it', () => {
  const moved = { sha: NEW, rewritten: false as const, changed: [] }
  const noted = noteHead(run, run.runId, moved)!
  expect(noted.headMoved).toEqual(moved)
  expect(noteHead(noted, run.runId, { ...moved })).toBe(noted)
  expect(noteHead(run, 'r2', moved)).toBe(run)
  expect(noteHead(run, run.runId, null)).toBe(run)
  expect(noteHead({ ...noted, postPast: NEW }, run.runId, null)).toEqual(run)
})

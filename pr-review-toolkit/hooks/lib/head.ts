import type { Io } from './io'
import type { HeadMoved, RunState } from './types'
import { deltaFiles, prPaths, SHA_RE } from './followup'
import { git } from './git'
import { mcpJson } from './github'

// The PR's head after the review started: whether it moved, and whether the review can
// still post on the commit it reviewed.

// The PR's head commit on GitHub now. Throws when it cannot be read.
export async function currentHead(io: Io, run: Pick<RunState, 'pr'>): Promise<string> {
  const pr = await mcpJson(io, 'pull_request_read', { method: 'get', owner: run.pr.owner, repo: run.pr.repo, pullNumber: run.pr.number })
  const sha = pr?.head?.sha
  if (typeof sha !== 'string' || !sha) throw new Error('the PR has no head commit')
  return sha
}

// How the branch got from the reviewed commit to `sha`: with commits on top, and the PR's
// files they changed; or rewritten, which also stands for anything git could not tell.
export async function movedTo(io: Io, run: RunState, sha: string): Promise<HeadMoved> {
  const reviewed = run.pr.headSha
  if (!SHA_RE.test(sha) || !SHA_RE.test(reviewed)) return { sha, rewritten: true }
  try {
    // FETCH_HEAD is left alone: pinRange reads it.
    await git(io, ['fetch', '--no-write-fetch-head', 'origin', `refs/pull/${run.pr.number}/head`], run.checkoutPath)
    await git(io, ['merge-base', '--is-ancestor', reviewed, sha], run.checkoutPath)
  } catch {
    return { sha, rewritten: true }
  }
  const changed = await deltaFiles(io, run.checkoutPath, reviewed, sha, prPaths(run.diff.nameStatus))
  return changed ? { sha, rewritten: false, changed } : { sha, rewritten: true }
}

// Where the PR's head moved to since the review, or null when it has not.
export async function readHead(io: Io, run: RunState): Promise<HeadMoved | null> {
  const sha = await currentHead(io, run)
  return sha === run.pr.headSha ? null : movedTo(io, run, sha)
}

// What readHead found, on the run it was read for. A head that is back where it was clears
// the move, and the choice to post past it.
export function noteHead(run: RunState | null, runId: string, moved: HeadMoved | null): RunState | null {
  if (!run || run.runId !== runId || JSON.stringify(run.headMoved ?? null) === JSON.stringify(moved)) return run
  if (moved) return { ...run, headMoved: moved }
  const { headMoved: _moved, postPast: _past, ...rest } = run
  return rest
}

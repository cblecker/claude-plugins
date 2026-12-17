import type { PrMeta } from './types'
import { SHA_RE } from './followup'

// GitHub links the pane draws, built only from the PR's own validated coordinates: each
// returns undefined when an input is not the shape GitHub gives, so the text stays plain.
// Review text is never turned into a link here.

type PrCoords = Pick<PrMeta, 'owner' | 'repo' | 'number'>
const NAME = /^[A-Za-z0-9._-]+$/
const FULL_SHA = /^[0-9a-f]{40}$/
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0

const repoUrl = (pr: PrCoords): string | undefined => (NAME.test(pr.owner) && NAME.test(pr.repo) ? `https://github.com/${pr.owner}/${pr.repo}` : undefined)

export function prUrl(pr: PrCoords): string | undefined {
  const repo = repoUrl(pr)
  return repo && isCount(pr.number) ? `${repo}/pull/${pr.number}` : undefined
}

// A link longer than this is not drawn as one (the host's limit).
const HREF_MAX = 2048

// A file at the reviewed head, at its line. `?plain=1` shows the source, so the line
// anchor works in files GitHub renders (Markdown). The path is an agent's, so one that
// cannot be encoded, or is too long, gets no link.
export function blobUrl(pr: PrCoords & Pick<PrMeta, 'headSha'>, path: string, line?: number): string | undefined {
  const repo = repoUrl(pr)
  const segments = path.split('/')
  if (!repo || !FULL_SHA.test(pr.headSha) || path === 'PR' || segments.some((s) => s === '' || s === '.' || s === '..')) return undefined
  let encoded: string
  try {
    encoded = segments.map(encodeURIComponent).join('/')
  } catch {
    return undefined
  }
  const url = `${repo}/blob/${pr.headSha}/${encoded}?plain=1${isCount(line) ? `#L${line}` : ''}`
  return url.length <= HREF_MAX ? url : undefined
}

export function threadUrl(pr: PrCoords, commentId: number | undefined): string | undefined {
  const url = prUrl(pr)
  return url && isCount(commentId) ? `${url}#discussion_r${commentId}` : undefined
}

export function commitUrl(pr: PrCoords, sha: string | undefined): string | undefined {
  const repo = repoUrl(pr)
  return repo && sha && SHA_RE.test(sha) ? `${repo}/commit/${sha}` : undefined
}

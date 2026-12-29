// `truncated` is set when the host cut stdout (`$.process.run` keeps 4 MiB per stream): output that
// must be complete (a diff read as a file list) is unusable then.
export type ProcResult = { exitCode: number; stdout: string; stderr: string; truncated?: boolean }
export type McpResult = { isError?: boolean; content?: { type: string; text?: string }[] }
export type CompleteRequest = {
  model: string
  system: string
  prompt: string
  maxTokens: number
  effort?: string
  timeoutMs: number
  schema?: Record<string, unknown>
}
// reason: why there is no answer (`api-error` with its status, `empty-reply`, `aborted`).
export type CompleteResult = {
  isAnswered: boolean
  text: string
  reason?: string
  status?: number | null
  isSchemaApplied?: boolean
  usage?: { input: number; output: number }
}
// Every GitHub MCP tool a review calls; the GitHub server is the one that has them all.
export const GITHUB_TOOLS = [
  'get_me',
  'list_pull_requests',
  'pull_request_read',
  'pull_request_review_write',
  'add_comment_to_pending_review',
  'add_reply_to_pull_request_comment',
] as const
export type GithubTool = (typeof GITHUB_TOOLS)[number]
export type Io = {
  run(argv: string[], opts?: { cwd?: string; timeoutMs?: number }): Promise<ProcResult>
  mcp(tool: GithubTool, args: Record<string, unknown>): Promise<McpResult>
  complete(req: CompleteRequest): Promise<CompleteResult>
}

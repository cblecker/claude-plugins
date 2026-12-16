# Detect the PR

Run `git remote get-url origin` and extract owner/repo (strip protocol prefix,
`.git` suffix, and hosting domain). If `git remote get-url upstream 2>/dev/null`
succeeds, this is a fork workflow: extract the upstream owner/repo too. The PR
is in the upstream repository in a fork workflow, otherwise in origin's.

**A PR number or URL in the arguments** is the PR; a URL names its own
owner/repo. If it cannot be read or is not open, say so and stop.

Without one, use the first of these that finds an open PR:

1. **The branch name.** Run `git branch --show-current`, then
   `list_pull_requests` with `state: "open"` and `head: "<owner>:<branch>"`,
   where `<owner>` is origin's owner (the fork's, in a fork workflow).
2. **A branch named `worktree-pr-<N>`**, as `claude --worktree <pr-url>` makes:
   PR `<N>`.
3. **The current commit.** Match `git rev-parse HEAD` against the output of
   `git ls-remote origin 'refs/pull/*/head'` (`upstream` in a fork workflow). If
   several open PRs match, ask which.

However the PR was found, read it with `pull_request_read` (`get`) to confirm it
is open. If `HEAD` does not contain its head commit, say so and ask before going
on.

If none is found, display: "Error: No open PR found for branch `<branch>`. Push
and open a PR first, pass a PR number or URL, or use `--interactive` to paste
feedback manually."

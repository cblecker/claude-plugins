# GitHub Plugin

GitHub MCP server with a curated tool selection for pull requests, issues,
Actions, notifications, read-only repository access, and code security.

## Components

### MCP Server

HTTP-based MCP server connected to `api.githubcopilot.com`. Tools are deferred
and loaded on demand via tool search, keeping them out of the context window
until needed.

Two headers in `.mcp.json` select the tools:

- `X-MCP-Toolsets` enables whole toolsets, including tools added to them
  upstream. This covers user and team context, Actions (including triggering
  workflows), issues, gists, code security, and GitHub support docs.
- `X-MCP-Tools` enables individual tools from areas where the full toolset is
  too broad: pull requests (no merging), repositories (read-only), and
  notifications. New upstream tools in these areas require an explicit opt-in.

To enable another tool, add its exact name to `X-MCP-Tools`; an unknown name
causes the server to reject the connection. An unknown toolset is ignored
without an error. See the
[available toolsets and tools](https://github.com/github/github-mcp-server#available-toolsets).

## Configuration

This plugin requires the `GITHUB_PERSONAL_ACCESS_TOKEN` environment variable to
be set with a valid GitHub Personal Access Token.

## Documentation

For more information about the GitHub MCP server, visit:
<https://github.com/github/github-mcp-server>

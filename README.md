# Claude Code Plugins

Personal collection of Claude Code plugins by Christoph Blecker.

This repository serves as a custom plugin marketplace for
[Claude Code](https://claude.com/claude-code), providing enhanced capabilities
through plugins that extend Claude's functionality with custom workflows, MCP
servers, and automation.

## Installation

Add this marketplace to your Claude Code installation:

```bash
claude plugin marketplace add cblecker/claude-plugins
```

## Available Plugins

| Plugin                                   | Description                                                                                                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [git](./git)                             | Dynamic git instructions via SessionStart hook with mainline detection, conventional commits, fork handling, and safety guardrails                                                      |
| [github](./github)                       | GitHub MCP server with selected toolsets enabled, tools loaded on demand                                                                                                                |
| [pr-review-toolkit](./pr-review-toolkit) | PR review as a Claude Code mod: lens agents, findings challenged by refuters, a review board, drafting, exact preview, and posting, plus PR workflow skills; needs Claude Code 2.1.348+ |
| [rh-dataverse](./rh-dataverse)           | Red Hat Dataverse MCP server                                                                                                                                                            |
| [rh-gworkspace](./rh-gworkspace)         | Red Hat Google Workspace MCP server, with a hook that asks before sending mail, deleting or sharing                                                                                     |
| [plan-review](./plan-review)             | Pre-flight review of plan files before context clear                                                                                                                                    |
| [golang](./golang)                       | gopls MCP and LSP servers, plus automatic gofmt formatting of edited Go files                                                                                                           |
| [slack](./slack)                         | Slack message formatting for text pasted into the Slack composer                                                                                                                        |

## License

This repository is licensed under the Apache License 2.0. See
[LICENSE](./LICENSE) for details.

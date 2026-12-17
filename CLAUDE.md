# CLAUDE.md

Personal Claude Code plugin marketplace

## Architecture

```text
.
├── .claude-plugin/
│   └── marketplace.json      # Marketplace manifest (lists all plugins)
├── git/                       # Custom plugin: git workflows & safety
├── github/                    # MCP wrapper: GitHub tools, PR triage skill
├── golang/                    # Custom plugin: gopls MCP/LSP, gofmt hook
├── plan-review/               # Custom plugin: plan-file pre-flight review
├── pr-review-toolkit/         # Custom plugin: PR review mod, address-pr-feedback skill
├── rh-dataverse/              # MCP wrapper: Red Hat Dataverse, Rover people skill
├── rh-gworkspace/             # MCP wrapper: Red Hat Google Workspace, write guard hook
├── slack/                     # Custom plugin: Slack message formatting
└── CLAUDE.md
```

Each plugin directory contains `.claude-plugin/plugin.json` and its own
components (skills, hooks, agents, MCP configs). Plugins are at the repository
root in a flat structure.

## Commands

| Command                                                                                   | Purpose                                               |
| ----------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `claude plugin validate .`                                                                | Validate marketplace                                  |
| `claude plugin validate ./<plugin-name>`                                                  | Validate specific plugin                              |
| `claude plugin test ./<plugin-name>`                                                      | Run a plugin's tests (plugins with a hooks module)    |
| `npx markdownlint-cli2 --config ${CLAUDE_PROJECT_DIR}/.markdownlint-cli2.jsonc "**/*.md"` | Lint markdown files                                   |
| `npx prettier@3.10.2 --write "**/*.md"`                                                   | Wrap markdown prose at 80 columns (CI runs `--check`) |
| `uvx skillsaw --strict`                                                                   | Lint plugin                                           |
| `npx @biomejs/biome@2.6.11 check --write .`                                               | Format and lint TypeScript (CI runs `biome ci`)       |
| `npx -p typescript@7.0.2 tsc -p pr-review-toolkit`                                        | Typecheck pr-review-toolkit (local only, see README)  |

## Adding a Plugin

1. Create plugin directory at repository root using `/plugin-dev:create-plugin`
2. Add entry to `.claude-plugin/marketplace.json`:

   ```json
   {"name": "plugin-name", "source": "./plugin-name", "strict": true}
   ```

3. Update `README.md` Available Plugins table
4. Validate: `claude plugin validate .` and
   `claude plugin validate ./<plugin-name>`

## Conventions

- Use kebab-case for all names
- Use `${CLAUDE_PLUGIN_ROOT}` for portable paths in hooks/MCP configs
- When editing plugin files (other than README.md or CLAUDE.md), bump the
  version in that plugin's `.claude-plugin/plugin.json` following semver:
  - **patch**: bug fixes, typo corrections, minor wording changes
  - **minor**: new skills, commands, hooks, agents, or backward-compatible
    behavior changes
  - **major**: breaking changes (renamed/removed skills, changed hook behavior,
    restructured plugin)
- Only bump once per PR branch. Before bumping, check
  `git diff main -- <plugin>/.claude-plugin/plugin.json` to see if the version
  was already bumped. Skip if it was, unless the accumulated changes now warrant
  a higher semver level (e.g., patch already bumped but a new skill was added —
  upgrade to minor)
- Use plugin-dev skills: `/plugin-dev:create-plugin`,
  `/plugin-dev:skill-reviewer`, `/plugin-dev:plugin-validator`
- `.skillsaw.yaml` pins `version` to the skillsaw release the lint workflows
  run. Rules newer than that version are silently skipped, so when Dependabot
  bumps the `stbenjam/skillsaw` actions, bump `version` to match and re-run
  `uvx skillsaw --strict`. Deliberate `` !`command` `` preflight lines in skills
  must be added verbatim to the `security-dynamic-context` allowlist
- CodeRabbit auto-review is disabled (`reviews.auto_review.enabled: false` in
  `.coderabbit.yaml`). Reviews are rate-limited, so request one manually with an
  `@coderabbitai review` comment only when the branch is ready — not after every
  push
- When addressing automated review feedback on a PR (Copilot, CodeRabbit): wait
  until every reviewer has finished reviewing the current head, then push fixes
  for all findings as a single commit — one push per review round, not one per
  reviewer

## Documentation

- [Create plugins](https://code.claude.com/docs/en/plugins)
- [Plugin marketplaces](https://code.claude.com/docs/en/plugin-marketplaces)

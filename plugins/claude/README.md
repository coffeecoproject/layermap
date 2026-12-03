# LayerMap

A layered map of your codebase for coding agents. LayerMap answers, in one tool call, questions an
agent otherwise works out with many searches: what calls a function and what changing it affects
(callers traced up to 8 levels to HTTP routes, handlers, jobs and commands), what it calls, and what
a repository contains. It covers TypeScript, JavaScript, Go, Python, Java and Swift, and resolves calls with
each language's own compiler.

## Use it

Start a session in a Git repository and ask as usual, for example:

- "What would changing this function affect? Trace its callers to the entry points."
- "Where is this function used across the codebase?"
- "Give me a map of how this repository is organized."

## What it runs, fetches and sends

- It runs the LayerMap MCP server on your machine, from the `layermap` package installed in
  LayerMap's cache that every agent on the machine runs. Java analysis uses your local JDK 21 or later, and Swift
  analysis your Swift 6.1 or later toolchain.
- npm installs the `layermap` package and its dependencies from the npm registry into that cache.
  While a session runs, the plugin asks npm once an hour for the latest version, installs it, and
  switches the machine to it once it has started; each session moves to it between tool calls.
- LayerMap itself makes no other network requests. Maps stay in your user cache, never in the
  repository. Your agent sends tool results to its model, as it does with any file it reads.
- A session-start hook adds one sentence telling the agent when the map helps.
- The plugin puts a `layermap` command on the PATH of Claude's shell commands, the version the
  server runs, for programs run there, such as `layermap check --json` to choose tests. The hooks
  run that version too, and do nothing until it is installed.
- When Claude is about to finish after editing code in a repository it has not checked since, a stop hook asks it
  once to run `project_check_changes` for each such repository and check what the changes affect. Edits made by shell
  commands count too, for the code files a command names: a hook notes which of them it changed. It only asks git whether
  those changes are still there and never runs tests or edits anything. Set `LAYERMAP_STOP_CHECK=0` to turn it off.

## Permissions

The four tools only read the project and its map. Claude Code asks before each one's first use in a
project. Answer "Yes, and don't ask again", or run `npx layermap allow claude` once to allow them
everywhere (`npx layermap remove claude` takes it back).

## Requirements and support

Node.js 22.22 or later, macOS or Linux, and a Git repository. Windows is experimental and not yet
tried on a real machine: test it on your own projects first. The links:

- [Documentation](https://github.com/coffeecoproject/layermap#readme)
- [Issues](https://github.com/coffeecoproject/layermap/issues)
- [Privacy](https://github.com/coffeecoproject/layermap/blob/main/PRIVACY.md)
- [Security](https://github.com/coffeecoproject/layermap/blob/main/SECURITY.md)

License: Apache-2.0.

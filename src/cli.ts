import { realpath } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { mapCallLog } from "./agent/call-log";
import { claudeHook } from "./agent/claude-hooks";
import { removeCommand, setupCommand } from "./agent/command";
import {
  cacheDirectory,
  packageVersion,
  projectDirectory,
  pruneCache,
  resolveAnalyzers,
  sourceDigest,
} from "./agent/environment";
import { serveMcp } from "./agent/mcp";
import { allowAgent, removeAgent, SETUP_AGENTS, type SetupAgent, setupAgent } from "./agent/setup";
import { describeMapError, parseMapToolCall, runMapTool } from "./agent/tools";
import { ProjectEvidenceError } from "./core";
import { LayerMap } from "./layermap";
import { MAP_TOOL_NAMES } from "./tools";

const USAGE = `LayerMap — a layered map of a codebase for coding agents.

Usage:
  layermap setup ${SETUP_AGENTS.join("|")} [--scope user|local] [--no-instructions] [--dry-run]
  layermap allow claude [--scope user|project|local] [--dry-run]
                                          let the plugin's read-only tools run without a prompt
  layermap remove ${SETUP_AGENTS.join("|")} [--scope user|project|local] [--dry-run]
  layermap setup command [--dry-run]      put a layermap command in ~/.local/bin, for shells with no
                                          plugin's on their PATH (Codex's commands, a terminal): it
                                          runs the version the plugins run
  layermap remove command [--dry-run]
  layermap mcp [--project DIR]            serve the map tools over MCP (stdio)
  layermap hook claude                    run the Claude Code plugin's hook for the event on stdin
  layermap index [--project DIR]          build or update the map now
  layermap explore [PATH] [--name NAME] [--line N] [--direction INCOMING|OUTGOING|BOTH]
                   [--depth N] [--tests] [--unresolved] [--offset N]
  layermap search QUERY [--path DIR] [--mode ANY|ALL|LITERAL] [--max N] [--offset N]
  layermap refs PATH NAME [--line N] [--within DIR] [--max N] [--cursor C]
  layermap check [--base REF] [--json] [TEST...]
                                          what the uncommitted changes (or those since REF) affect,
                                          and what of them the test files given do not run; --json
                                          prints the related tests by rank and what the map cannot
                                          follow, for a program choosing which tests to run
  layermap imports [--json]               every import of the project as it is now, test files
                                          apart: the file and line importing, the file imported,
                                          and the imports with no file of the project, with why

The project is the Git work tree around the current directory unless --project names one; the MCP
server also maps any other repository a tool call's path names.
Maps are kept in ${cacheDirectory()}.`;

const log = (line: string) => process.stderr.write(`${line}\n`);

// Test files named from the current directory, by path from the root of the repository checked,
// which Git names by its real path.
async function checkedTests(project: string, tests: readonly string[]): Promise<string[]> {
  const here = await realpath(process.cwd());
  return tests.map((test) => {
    const relative = path.relative(project, path.resolve(here, test));
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      throw new Error(`${test} is not in ${project}.`);
    return relative.split(path.sep).join("/");
  });
}
const usage = (code: number) => {
  (code ? process.stderr : process.stdout).write(`${USAGE}\n`);
  return code;
};

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      base: { type: "string" },
      scope: { type: "string", default: "user" },
      "dry-run": { type: "boolean", default: false },
      "no-instructions": { type: "boolean", default: false },
      name: { type: "string" },
      line: { type: "string" },
      direction: { type: "string" },
      depth: { type: "string" },
      tests: { type: "boolean", default: false },
      unresolved: { type: "boolean", default: false },
      offset: { type: "string" },
      path: { type: "string" },
      within: { type: "string" },
      mode: { type: "string" },
      max: { type: "string" },
      cursor: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      version: { type: "boolean", short: "v", default: false },
    },
  });
  const [command, ...rest] = positionals;
  const version = await packageVersion();
  if (values.version) {
    process.stdout.write(`${version}\n`);
    return 0;
  }
  if (values.help || !command) return usage(command ? 0 : 1);
  if (command === "hook") {
    if (rest[0] !== "claude" || rest.length !== 1) return usage(1);
    await claudeHook();
    return 0;
  }
  if (values.json && command !== "check" && command !== "imports") return usage(1);
  const { directory: project, git } = await projectDirectory(values.project ?? process.cwd());
  const cache = cacheDirectory();
  const open = async (directory: string) => {
    const map = await LayerMap.open({
      project: directory,
      cacheDirectory: cache,
      analyzers: await resolveAnalyzers(cache, log),
      codeDigest: await sourceDigest(),
    });
    await pruneCache(cache, map.project).catch((error: unknown) =>
      log(`LayerMap could not tidy its cache: ${String(error)}`),
    );
    return map;
  };

  if (command === "setup" || command === "allow" || command === "remove") {
    const agent = rest[0];
    if (agent === "command" && command !== "allow")
      return (await (command === "setup" ? setupCommand : removeCommand)({
        dryRun: values["dry-run"],
        log,
      }))
        ? 0
        : 1;
    if (!SETUP_AGENTS.includes(agent as SetupAgent)) return usage(1);
    if (!["user", "project", "local"].includes(values.scope)) return usage(1);
    const done = await { setup: setupAgent, allow: allowAgent, remove: removeAgent }[command]({
      agent: agent as SetupAgent,
      scope: values.scope as "user" | "project" | "local",
      project,
      version,
      dryRun: values["dry-run"],
      instructions: !values["no-instructions"],
      log,
    });
    return done ? 0 : 1;
  }
  if (command === "mcp") {
    await serveMcp({
      version,
      start: { directory: project, git },
      open,
      log,
      record: mapCallLog(cache),
    });
    return 0;
  }

  const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));
  if (!git) throw new ProjectEvidenceError("LAYERMAP_NOT_A_GIT_REPOSITORY", false);
  const map = await open(project);
  const signal = new AbortController().signal;
  try {
    if (command === "index") {
      const started = performance.now();
      const mapVersion = await map.refresh(signal);
      log(
        `Mapped ${project} (${mapVersion.slice(0, 12)}) in ${Math.round(performance.now() - started)} ms.`,
      );
      return 0;
    }
    if (command === "check" && values.json) {
      const tests = rest.length ? await checkedTests(project, rest) : undefined;
      const { data } = await map.checkChanges(
        { base: values.base, ...(tests ? { tests } : {}), format: "json" },
        signal,
      );
      process.stdout.write(
        `${JSON.stringify({ layermap: { version, ...map.format }, ...data })}\n`,
      );
      return 0;
    }
    if (command === "imports") {
      const imports = await map.imports(signal);
      process.stdout.write(
        values.json
          ? `${JSON.stringify({ layermap: { version, ...map.format }, ...imports })}\n`
          : [
              `IMPORTS (${imports.imports.length})`,
              ...imports.imports.map((item) => `${item.from}:${item.line} → ${item.to}`),
              `UNRESOLVED IMPORTS (${imports.unresolved.length})`,
              ...imports.unresolved.map(
                (item) => `${item.from}:${item.line} ${item.specifier} ${item.reason}`,
              ),
              "",
            ].join("\n"),
      );
      return 0;
    }
    const call: Record<string, [string, Record<string, unknown>]> = {
      explore: [
        MAP_TOOL_NAMES.explore,
        {
          path: rest[0] ?? ".",
          name: values.name,
          line: number(values.line),
          direction: values.direction?.toUpperCase(),
          depth: number(values.depth),
          includeTests: values.tests,
          includeUnresolved: values.unresolved,
          offset: number(values.offset),
        },
      ],
      search: [
        MAP_TOOL_NAMES.search,
        {
          query: rest.join(" "),
          path: values.path,
          matchMode: values.mode?.toUpperCase(),
          maxResults: number(values.max),
          offset: number(values.offset),
        },
      ],
      check: [
        MAP_TOOL_NAMES.check,
        {
          base: values.base,
          tests: command === "check" && rest.length ? await checkedTests(project, rest) : undefined,
        },
      ],
      refs: [
        MAP_TOOL_NAMES.references,
        {
          path: rest[0],
          name: rest[1],
          line: number(values.line),
          within: values.within,
          maxResults: number(values.max),
          cursor: values.cursor,
        },
      ],
    };
    const selected = call[command];
    if (!selected) return usage(1);
    const [tool, args] = selected;
    const defined = (value: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(value)
          .filter(([, field]) => field !== undefined)
          .map(([key, field]) => [
            key,
            field && typeof field === "object" && !Array.isArray(field)
              ? defined(field as Record<string, unknown>)
              : field,
          ]),
      );
    const parsed = parseMapToolCall(tool, defined(args));
    const result = "text" in parsed ? parsed : await runMapTool(map, parsed, signal);
    (result.isError ? process.stderr : process.stdout).write(`${result.text}\n`);
    return result.isError ? 1 : 0;
  } finally {
    await map.close();
  }
}

process.exitCode = await main(process.argv.slice(2)).catch((error: unknown) => {
  log(
    `layermap: ${describeMapError(error) ?? (error instanceof Error ? error.message : String(error))}`,
  );
  return 1;
});

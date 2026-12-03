// Swift packages: the targets a Package.swift declares, read from the compiler's parse of it
// (the manifest is a Swift program that is never run here), and the target each source file is
// compiled in.

export type SwiftTargetKind = "REGULAR" | "EXECUTABLE" | "TEST" | "MACRO" | "PLUGIN";

export type SwiftTarget = Readonly<{
  name: string;
  /** The module the target compiles to: its name with other characters than A-Z, 0-9 and _ as _. */
  module: string;
  kind: SwiftTargetKind;
  /** The target's directory as the manifest gives it, relative to the package. */
  path?: string;
  sources?: readonly string[];
  exclude: readonly string[];
  /** The targets of the same package it depends on, by name. */
  dependencies: readonly string[];
}>;

const TARGET_KINDS: Readonly<Record<string, SwiftTargetKind>> = {
  target: "REGULAR",
  executableTarget: "EXECUTABLE",
  testTarget: "TEST",
  macro: "MACRO",
  plugin: "PLUGIN",
};

/** The module name SwiftPM gives a target. */
export const swiftModuleName = (name: string) => {
  const module = name.replace(/[^A-Za-z0-9_]/gu, "_");
  return /^[0-9]/u.test(module) ? `_${module}` : module;
};

type Node = { _kind?: unknown; [key: string]: unknown };
const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const children = (node: Node): unknown[] => Object.values(node);

type Arguments = ReadonlyMap<string, Node>;

function argumentsOf(call: Node): Arguments {
  const list = isNode(call.args) && Array.isArray(call.args.args) ? call.args.args : [];
  const found = new Map<string, Node>();
  for (const argument of list)
    if (isNode(argument) && typeof argument.label === "string" && isNode(argument.expr))
      found.set(argument.label, argument.expr);
  return found;
}

/**
 * The targets a manifest declares, from `swift-frontend -dump-parse -dump-ast-format json`:
 * .target, .executableTarget, .testTarget, .macro and .plugin calls, wherever the manifest makes
 * them, with names, paths and dependencies spelled as strings or as string constants it declares
 * at the top level. Undefined when it declares none that way.
 */
export function swiftManifestTargets(dump: unknown): SwiftTarget[] | undefined {
  if (!isNode(dump)) return undefined;
  const constants = new Map<string, string>();
  const text = (value: Node | undefined): string | undefined => {
    if (!value) return undefined;
    if (value._kind === "string_literal_expr" && typeof value.value === "string")
      return value.value;
    if (value._kind === "unresolved_decl_ref_expr" && typeof value.name === "string")
      return constants.get(value.name);
    if (value._kind === "paren_expr" && isNode(value.sub_expr)) return text(value.sub_expr);
    return undefined;
  };
  const texts = (value: Node | undefined): string[] | undefined =>
    value?._kind === "array_expr" && Array.isArray(value.elements)
      ? value.elements.flatMap((element) => {
          const found = isNode(element) ? text(element) : undefined;
          return found === undefined ? [] : [found];
        })
      : undefined;
  // let core = "Core" at the top level.
  const constant = (binding: Node) => {
    for (const entry of Array.isArray(binding.pattern_entries) ? binding.pattern_entries : []) {
      if (!isNode(entry) || !isNode(entry.pattern) || !isNode(entry.original_init)) continue;
      const declared = entry.pattern.name;
      const name =
        isNode(declared) && isNode(declared.base_name) ? declared.base_name.name : undefined;
      const value = text(entry.original_init);
      if (typeof name === "string" && value !== undefined) constants.set(name, value);
    }
  };
  const dependency = (element: Node): string | undefined => {
    if (element._kind === "string_literal_expr") return text(element);
    if (element._kind !== "call_expr" || !isNode(element.fn)) return undefined;
    const kind = element.fn.name;
    // .target(name:) and .byName(name:) name targets of this package; .product names another's.
    return kind === "target" || kind === "byName"
      ? text(argumentsOf(element).get("name"))
      : undefined;
  };
  const targets: SwiftTarget[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isNode(value)) return;
    if (value._kind === "pattern_binding_decl") constant(value);
    const kind =
      value._kind === "call_expr" &&
      isNode(value.fn) &&
      value.fn._kind === "unresolved_member_expr" &&
      typeof value.fn.name === "string"
        ? TARGET_KINDS[value.fn.name]
        : undefined;
    const args = kind ? argumentsOf(value) : undefined;
    const name = text(args?.get("name"));
    if (kind && args && name !== undefined) {
      const path = text(args.get("path"));
      const sources = texts(args.get("sources"));
      const dependencies = args.get("dependencies");
      targets.push({
        name,
        module: swiftModuleName(name),
        kind,
        ...(path !== undefined ? { path } : {}),
        ...(sources ? { sources } : {}),
        exclude: texts(args.get("exclude")) ?? [],
        dependencies:
          dependencies?._kind === "array_expr" && Array.isArray(dependencies.elements)
            ? dependencies.elements.flatMap((element) => {
                const found = isNode(element) ? dependency(element) : undefined;
                return found === undefined ? [] : [found];
              })
            : [],
      });
      // A target's own arguments declare no targets; its dependencies name them.
      return;
    }
    for (const child of children(value)) visit(child);
  };
  visit(dump.items);
  return targets.length ? targets : undefined;
}

// The directories SwiftPM looks in for a target that gives no path, in its order.
const DEFAULT_ROOTS: Readonly<Record<SwiftTargetKind, readonly string[]>> = {
  REGULAR: ["Sources", "Source", "src", "srcs"],
  EXECUTABLE: ["Sources", "Source", "src", "srcs"],
  MACRO: ["Sources", "Source", "src", "srcs"],
  TEST: ["Tests", "Sources", "Source", "src", "srcs"],
  PLUGIN: ["Plugins"],
};

const join = (...parts: string[]) =>
  parts
    .filter((part) => part !== "" && part !== ".")
    .join("/")
    .replace(/\/+/gu, "/")
    .replace(/\/$/u, "");
const within = (path: string, directory: string) =>
  directory === "" || path === directory || path.startsWith(`${directory}/`);

/**
 * The targets of a package without a manifest SwiftPM's reading of which is known: each
 * directory under Sources/ (or Tests/, Plugins/) holding Swift files is a target of that name.
 */
export function swiftConventionTargets(paths: readonly string[], root: string): SwiftTarget[] {
  const found = new Map<string, SwiftTarget>();
  for (const path of paths) {
    const relative = root ? path.slice(root.length + 1) : path;
    const [top, name, ...rest] = relative.split("/");
    if (!name || !rest.length) continue;
    const kind =
      top === "Tests" ? "TEST" : top === "Plugins" ? "PLUGIN" : top === "Sources" ? "REGULAR" : "";
    if (!kind || found.has(`${top}/${name}`)) continue;
    found.set(`${top}/${name}`, {
      name,
      module: swiftModuleName(name),
      kind,
      path: `${top}/${name}`,
      exclude: [],
      dependencies: [],
    });
  }
  return [...found.values()];
}

export type SwiftMembership = Readonly<{
  /** Each target's files, in the order given, for the targets that have any. */
  files: ReadonlyMap<SwiftTarget, readonly string[]>;
  /** Files the manifest excludes from their target. */
  excluded: readonly string[];
  /** Files in no target. */
  outside: readonly string[];
}>;

/**
 * The target each of a package's Swift files is compiled in. `root` is the package's directory
 * ("" at the repository root) and paths are the repository's.
 */
export function swiftTargetMembership(
  targets: readonly SwiftTarget[],
  paths: readonly string[],
  root: string,
): SwiftMembership {
  const directories = targets.map((target) => {
    if (target.path !== undefined) return { target, directory: join(root, target.path) };
    const candidates = DEFAULT_ROOTS[target.kind].map((top) => join(root, top, target.name));
    const directory =
      candidates.find((candidate) => paths.some((path) => within(path, candidate))) ??
      candidates[0] ??
      join(root, target.name);
    return { target, directory };
  });
  // The innermost target directory holding a file compiles it.
  directories.sort((left, right) => right.directory.length - left.directory.length);
  const files = new Map<SwiftTarget, string[]>();
  const excluded: string[] = [];
  const outside: string[] = [];
  for (const path of paths) {
    const owner = directories.find(({ directory }) => within(path, directory));
    if (!owner) {
      outside.push(path);
      continue;
    }
    const { target, directory } = owner;
    const listed =
      !target.sources || target.sources.some((source) => within(path, join(directory, source)));
    if (!listed || target.exclude.some((item) => within(path, join(directory, item)))) {
      excluded.push(path);
      continue;
    }
    const into = files.get(target);
    if (into) into.push(path);
    else files.set(target, [path]);
  }
  return { files, excluded, outside };
}

/**
 * Targets ordered so that each comes after the targets it depends on, by the manifest or by
 * importing their modules; a cycle is broken where it closes.
 */
export function swiftBuildOrder<T extends { module: string }>(
  targets: readonly T[],
  dependsOn: (target: T) => readonly string[],
): T[] {
  const byModule = new Map(targets.map((target) => [target.module, target]));
  const ordered: T[] = [];
  const state = new Map<T, "VISITING" | "DONE">();
  const visit = (target: T) => {
    if (state.has(target)) return;
    state.set(target, "VISITING");
    for (const module of dependsOn(target)) {
      const dependency = byModule.get(module);
      if (dependency && dependency !== target) visit(dependency);
    }
    state.set(target, "DONE");
    ordered.push(target);
  };
  for (const target of targets) visit(target);
  return ordered;
}

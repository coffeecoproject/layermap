import { posix } from "node:path";
import { swiftModuleName, within } from "./project-map-swift-package";

// Xcode projects: the targets a project.pbxproj declares, the Swift files each compiles (its
// synchronized folders, with their exceptions, and the files its Sources phase lists), the module
// it compiles them to, the platform it builds for and the conditions its #if directives test, as
// Xcode reads them from the configuration it runs and tests in: Debug, where the target has one.
// Settings an .xcconfig file gives are not read.

/** A project file: Xcode's project.pbxproj, beside the .xcodeproj's other contents. */
export const XCODE_PROJECT = /(?:^|\/)[^/]+\.xcodeproj\/project\.pbxproj$/u;

/** The SDKs Xcode targets are compiled with: a platform's simulator in place of its devices. */
export const XCODE_SDKS = [
  "macosx",
  "iphonesimulator",
  "appletvsimulator",
  "watchsimulator",
  "xrsimulator",
] as const;
export type XcodeSdk = (typeof XCODE_SDKS)[number];

// Each platform an SDKROOT or SUPPORTED_PLATFORMS names, and the SDK it is compiled with.
const SDK_OF: Readonly<Record<string, XcodeSdk>> = {
  macosx: "macosx",
  iphoneos: "iphonesimulator",
  iphonesimulator: "iphonesimulator",
  appletvos: "appletvsimulator",
  appletvsimulator: "appletvsimulator",
  watchos: "watchsimulator",
  watchsimulator: "watchsimulator",
  xros: "xrsimulator",
  xrsimulator: "xrsimulator",
};

// Each SDK's operating system in a target triple, and the setting that names its oldest version.
const OS_OF: Readonly<Record<XcodeSdk, { os: string; deployment: string; simulator: boolean }>> = {
  macosx: { os: "macosx", deployment: "MACOSX_DEPLOYMENT_TARGET", simulator: false },
  iphonesimulator: { os: "ios", deployment: "IPHONEOS_DEPLOYMENT_TARGET", simulator: true },
  appletvsimulator: { os: "tvos", deployment: "TVOS_DEPLOYMENT_TARGET", simulator: true },
  watchsimulator: { os: "watchos", deployment: "WATCHOS_DEPLOYMENT_TARGET", simulator: true },
  xrsimulator: { os: "xros", deployment: "XROS_DEPLOYMENT_TARGET", simulator: true },
};

export type XcodeTarget = Readonly<{
  name: string;
  /** The module it compiles to: PRODUCT_MODULE_NAME, or its product's name as an identifier. */
  module: string;
  test: boolean;
  /** The SDK it compiles with; undefined for a platform without one here (DriverKit). */
  sdk?: XcodeSdk;
  /**
   * The oldest OS version it runs on, for each platform whose deployment target setting it has:
   * its own, and those of targets on other platforms that import its module.
   */
  deployments: Readonly<Partial<Record<XcodeSdk, string>>>;
  /** The conditions its #if directives find set: SWIFT_ACTIVE_COMPILATION_CONDITIONS. */
  conditions: readonly string[];
  /** Its Swift files, as repository paths, sorted. */
  files: readonly string[];
}>;

type Plist = string | Plist[] | { [key: string]: Plist };
type Dictionary = { [key: string]: Plist };

const isDictionary = (value: Plist | undefined): value is Dictionary =>
  typeof value === "object" && !Array.isArray(value);
const list = (value: Plist | undefined): Plist[] => (Array.isArray(value) ? value : []);
const string = (value: Plist | undefined): string | undefined =>
  typeof value === "string" ? value : undefined;

const DELIMITERS = new Set(["{", "}", "(", ")", "=", ";", ","]);
const ESCAPES: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  r: "\r",
  '"': '"',
  "\\": "\\",
};

/** A project.pbxproj (an old-style property list), or undefined where it is not one. */
export function parseXcodeProject(text: string): Dictionary | undefined {
  let at = 0;
  const skip = () => {
    while (at < text.length) {
      const c = text[at] as string;
      if (c === " " || c === "\t" || c === "\n" || c === "\r") at++;
      else if (text.startsWith("//", at)) {
        const end = text.indexOf("\n", at);
        at = end < 0 ? text.length : end + 1;
      } else if (text.startsWith("/*", at)) {
        const end = text.indexOf("*/", at + 2);
        if (end < 0) throw new SyntaxError("comment");
        at = end + 2;
      } else return;
    }
  };
  const expect = (c: string) => {
    skip();
    if (text[at] !== c) throw new SyntaxError(c);
    at++;
  };
  const scalar = (): string => {
    skip();
    if (text[at] === '"') {
      let value = "";
      for (at++; at < text.length && text[at] !== '"'; at++) {
        if (text[at] !== "\\") {
          value += text[at];
          continue;
        }
        const next = text[++at] ?? "";
        if (next === "U" && /^[0-9a-fA-F]{4}$/u.test(text.slice(at + 1, at + 5))) {
          value += String.fromCharCode(Number.parseInt(text.slice(at + 1, at + 5), 16));
          at += 4;
        } else value += ESCAPES[next] ?? next;
      }
      if (text[at] !== '"') throw new SyntaxError("string");
      at++;
      return value;
    }
    const start = at;
    while (
      at < text.length &&
      !/[\s"]/u.test(text[at] as string) &&
      !DELIMITERS.has(text[at] as string)
    )
      at++;
    if (at === start) throw new SyntaxError("value");
    return text.slice(start, at);
  };
  const value = (): Plist => {
    skip();
    if (text[at] === "{") {
      at++;
      const dictionary: Dictionary = Object.create(null);
      for (skip(); text[at] !== "}"; skip()) {
        const key = scalar();
        expect("=");
        dictionary[key] = value();
        expect(";");
      }
      at++;
      return dictionary;
    }
    if (text[at] === "(") {
      at++;
      const items: Plist[] = [];
      for (skip(); text[at] !== ")"; skip()) {
        items.push(value());
        skip();
        if (text[at] === ",") at++;
        else if (text[at] !== ")") throw new SyntaxError(",");
      }
      at++;
      return items;
    }
    return scalar();
  };
  try {
    const root = value();
    skip();
    return at === text.length && isDictionary(root) ? root : undefined;
  } catch {
    return undefined;
  }
}

// A path relative to the repository's root, or undefined where it leaves the repository.
const repositoryPath = (...parts: string[]) => {
  const joined = posix.normalize(posix.join(...parts.filter(Boolean), "."));
  if (joined === "." || joined === "./") return "";
  if (joined === ".." || joined.startsWith("../") || joined.startsWith("/")) return undefined;
  return joined.replace(/\/$/u, "");
};

export type XcodeProject = Readonly<{
  targets: readonly XcodeTarget[];
  /** Swift files in the project's synchronized folders that no target compiles. */
  excluded: readonly string[];
}>;

/**
 * The targets an Xcode project declares, with the Swift files among `paths` each compiles.
 * `project` is the project.pbxproj's repository path. Undefined where the file is not a project.
 */
export function xcodeProject(
  text: string,
  project: string,
  paths: readonly string[],
): XcodeProject | undefined {
  const root = parseXcodeProject(text);
  const objects = root?.objects;
  if (!root || !isDictionary(objects)) return undefined;
  const object = (id: Plist | undefined) => {
    const found = typeof id === "string" ? objects[id] : undefined;
    return isDictionary(found) ? found : undefined;
  };
  const projectObject = object(root.rootObject);
  if (!projectObject) return undefined;
  const bundle = posix.dirname(project);
  const projectName = posix.basename(bundle, ".xcodeproj");
  const projectDirectory = repositoryPath(
    posix.dirname(bundle),
    string(projectObject.projectDirPath) ?? "",
  );

  // Where each file and group is: under its group, the project or nowhere in the repository.
  const parents = new Map<string, string>();
  for (const [id, value] of Object.entries(objects))
    if (isDictionary(value))
      for (const child of list(value.children))
        if (typeof child === "string") parents.set(child, id);
  const located = new Map<string, string | undefined>();
  const locate = (id: string, depth = 0): string | undefined => {
    if (located.has(id)) return located.get(id);
    const element = object(id);
    let found: string | undefined;
    if (element && depth < 64 && projectDirectory !== undefined) {
      const path = string(element.path) ?? "";
      const tree = string(element.sourceTree) ?? "<group>";
      const parent = parents.get(id);
      if (tree === "SOURCE_ROOT") found = repositoryPath(projectDirectory, path);
      else if (tree === "<group>") {
        const base = parent === undefined ? projectDirectory : locate(parent, depth + 1);
        found = base === undefined ? undefined : repositoryPath(base, path);
      }
    }
    located.set(id, found);
    return found;
  };

  // The configuration a target is run and tested in, as Xcode's schemes do: Debug, or where it
  // has none the one it builds by default; and the project's of the same name.
  const configuration = (listId: Plist | undefined, name?: string) => {
    const configurations = list(object(listId)?.buildConfigurations).flatMap((id) => {
      const found = object(id);
      return found ? [found] : [];
    });
    const named = (wanted: string | undefined) =>
      configurations.find((found) => string(found.name) === wanted);
    if (name !== undefined) return named(name) ?? configurations[0];
    return (
      named("Debug") ?? named(string(object(listId)?.defaultConfigurationName)) ?? configurations[0]
    );
  };
  const settingsOf = (found: Dictionary | undefined): Dictionary => {
    const settings = found?.buildSettings;
    return isDictionary(settings) ? settings : Object.create(null);
  };

  type Read = { id: string; target: Dictionary; settings: (key: string) => string | undefined };
  const reads: Read[] = [];
  for (const id of list(projectObject.targets)) {
    const target = object(id);
    if (typeof id !== "string" || !target || target.isa !== "PBXNativeTarget") continue;
    const own = configuration(target.buildConfigurationList);
    const ownSettings = settingsOf(own);
    const projectSettings = settingsOf(
      configuration(projectObject.buildConfigurationList, string(own?.name)),
    );
    const name = string(target.name) ?? "";
    const raw = (settings: Dictionary, key: string) => {
      const value = settings[key];
      return Array.isArray(value)
        ? value.filter((item) => typeof item === "string").join(" ")
        : string(value);
    };
    // A setting as the target resolves it: $(inherited) is the project's, and $(NAME) another.
    const settings = (key: string, depth = 0): string | undefined => {
      const inherited = raw(projectSettings, key)?.replace(/\$[({]inherited[)}]/gu, "");
      const value = raw(ownSettings, key)?.replace(/\$[({]inherited[)}]/gu, inherited ?? "");
      const found = value ?? inherited;
      if (found === undefined || depth > 8) return found?.trim();
      return found
        .replace(/\$[({]([A-Za-z0-9_]+)(?::([A-Za-z0-9_]+))?[)}]/gu, (_, variable, modifier) => {
          const resolved =
            variable === "TARGET_NAME"
              ? name
              : variable === "PROJECT_NAME"
                ? projectName
                : (settings(variable, depth + 1) ?? "");
          return modifier === "c99extidentifier" ? swiftModuleName(resolved) : resolved;
        })
        .trim();
    };
    reads.push({ id, target, settings });
  }

  // Each target's synchronized folders, and the exceptions to them that name it.
  const synchronized = new Map<string, string[]>();
  for (const { id, target } of reads)
    synchronized.set(
      id,
      list(target.fileSystemSynchronizedGroups).filter(
        (group): group is string => typeof group === "string",
      ),
    );
  const exceptions = (group: string, target: string) =>
    list(object(group)?.exceptions).flatMap((id) => {
      const exception = object(id);
      return exception?.isa === "PBXFileSystemSynchronizedBuildFileExceptionSet" &&
        exception.target === target
        ? list(exception.membershipExceptions).flatMap((entry) => string(entry) ?? [])
        : [];
    });
  const groups = Object.entries(objects).flatMap(([id, value]) =>
    isDictionary(value) && value.isa === "PBXFileSystemSynchronizedRootGroup" ? [id] : [],
  );
  const filesOf = (id: string, target: Dictionary): string[] => {
    const files = new Set<string>();
    const own = new Set(synchronized.get(id));
    for (const group of groups) {
      const directory = locate(group);
      if (directory === undefined) continue;
      const listed = exceptions(group, id).map((entry) => repositoryPath(directory, entry));
      const excepted = (path: string) =>
        listed.some((entry) => entry !== undefined && within(path, entry));
      // A folder of the target compiles its files but the exceptions; another, only those.
      for (const path of paths)
        if (within(path, directory) && (own.has(group) ? !excepted(path) : excepted(path)))
          files.add(path);
    }
    const known = new Set(paths);
    for (const phase of list(target.buildPhases)) {
      const found = object(phase);
      if (found?.isa !== "PBXSourcesBuildPhase") continue;
      for (const buildFile of list(found.files)) {
        const reference = object(buildFile)?.fileRef;
        const path = typeof reference === "string" ? locate(reference) : undefined;
        if (path !== undefined && known.has(path)) files.add(path);
      }
    }
    return [...files].sort();
  };

  const sdkOf = (value: string | undefined): XcodeSdk | "auto" | undefined => {
    if (!value) return undefined;
    const name = posix
      .basename(value)
      .toLowerCase()
      .replace(/\.sdk$/u, "")
      .replace(/[\d.]+$/u, "");
    return name === "auto" ? "auto" : SDK_OF[name];
  };
  const testsOf = new Map<string, string>();
  const attributes = isDictionary(projectObject.attributes)
    ? projectObject.attributes.TargetAttributes
    : undefined;
  if (isDictionary(attributes))
    for (const [id, value] of Object.entries(attributes)) {
      const tested = isDictionary(value) ? string(value.TestTargetID) : undefined;
      if (tested) testsOf.set(id, tested);
    }
  // A target's platform: its SDKROOT's; for "auto", the app it tests or the first it supports.
  const platformOf = (read: Read, depth = 0): XcodeSdk | undefined => {
    const value = read.settings("SDKROOT");
    const root = sdkOf(value);
    if (root !== "auto" && root !== undefined) return root;
    // A platform without an SDK here (DriverKit).
    if (value && root === undefined) return undefined;
    const tested = reads.find(({ id }) => id === testsOf.get(read.id));
    if (tested && depth < 4) {
      const platform = platformOf(tested, depth + 1);
      if (platform) return platform;
    }
    for (const platform of (read.settings("SUPPORTED_PLATFORMS") ?? "").split(/\s+/u)) {
      const sdk = SDK_OF[platform.toLowerCase()];
      if (sdk) return sdk;
    }
    // Without an SDKROOT, Xcode builds for macOS.
    return "macosx";
  };

  const targets = reads.map((read): XcodeTarget => {
    const name = string(read.target.name) ?? "";
    const productType = string(read.target.productType) ?? "";
    const sdk = platformOf(read);
    const deployments: Partial<Record<XcodeSdk, string>> = {};
    for (const each of XCODE_SDKS) {
      const version = read.settings(OS_OF[each].deployment);
      if (version && /^\d+(?:\.\d+)*$/u.test(version)) deployments[each] = version;
    }
    const conditions = (read.settings("SWIFT_ACTIVE_COMPILATION_CONDITIONS") ?? "")
      .split(/\s+/u)
      .filter((condition) => /^[A-Za-z_][A-Za-z0-9_]*$/u.test(condition));
    return {
      name,
      module: swiftModuleName(
        read.settings("PRODUCT_MODULE_NAME") || read.settings("PRODUCT_NAME") || name,
      ),
      test: /\.(?:unit-test|ui-testing)$/u.test(productType),
      ...(sdk ? { sdk } : {}),
      deployments,
      conditions: [...new Set(conditions)],
      files: filesOf(read.id, read.target),
    };
  });
  const compiled = new Set(targets.flatMap((target) => target.files));
  const folders = groups.flatMap((group) => locate(group) ?? []);
  return {
    targets,
    excluded: paths.filter(
      (path) => !compiled.has(path) && folders.some((folder) => within(path, folder)),
    ),
  };
}

/**
 * The target each file is mapped in, of those that compile it: the first, in the project's order,
 * that is not a test target where one is not.
 */
export function xcodeOwners(targets: readonly XcodeTarget[]): Map<string, XcodeTarget> {
  const owners = new Map<string, XcodeTarget>();
  for (const tests of [false, true])
    for (const target of targets)
      if (target.test === tests)
        for (const file of target.files) if (!owners.has(file)) owners.set(file, target);
  return owners;
}

/**
 * An SDK a toolchain compiles with: where it is and, when its settings state it, the OS version it
 * builds for by default.
 */
export type SwiftSdk = Readonly<{ path: string; version?: string }>;

/**
 * The target triple and SDK a target is compiled with: for its platform's SDK, or another's that
 * a target importing its module is compiled with, as Xcode builds a target for the platform of
 * each target depending on it. Its architecture is the host's (a simulator's), its OS version its
 * deployment target for that platform or the SDK's default. Undefined where this machine has no
 * such SDK, or neither names an OS version.
 */
export function xcodeCompilation(
  target: XcodeTarget,
  hostTriple: string,
  sdks: Readonly<Partial<Record<string, SwiftSdk>>> | undefined,
  sdk: XcodeSdk | undefined = target.sdk,
): { triple: string; sdkPath: string } | undefined {
  const found = sdk ? sdks?.[sdk] : undefined;
  if (!sdk || !found) return undefined;
  const { os, simulator } = OS_OF[sdk];
  const arch = hostTriple.split("-", 1)[0];
  const version = target.deployments[sdk] ?? found.version;
  if (version === undefined) return undefined;
  return {
    triple: `${arch}-apple-${os}${version}${simulator ? "-simulator" : ""}`,
    sdkPath: found.path,
  };
}

import type { MapFacts } from "./project-map-facts";
import {
  docComment,
  inheritanceClause,
  nameAfterKeyword,
  type SwiftSpan,
  skipTrivia,
  tokenEnd,
  wordAt,
} from "./project-map-swift-source";

// Map facts from the Swift compiler's AST (swift-frontend -dump-ast -dump-ast-format json): the
// declarations of a package's files, and what each executes and refers to as the type checker
// resolved it, by the USRs it gives declarations and references. Where it gave up on an
// expression, as it does on any that uses a type of a module that is not loaded, a member named
// on a receiver whose type the code declares is linked by that declaration (SYNTAX_DECLARED).
// Offsets are UTF-8 bytes.

export type SwiftAstNode = {
  _kind: string;
  /** Where it is: in the file, or in a macro's expansion (buffer_id), which the file does not hold. */
  range?: { start: number; end: number; buffer_id?: string };
  implicit?: boolean;
  usr?: string;
  [key: string]: unknown;
};

export type SwiftExtractFile = Readonly<{ path: string; module: string; text: Buffer }>;

export type SwiftExtractInput = Readonly<{
  files: readonly SwiftExtractFile[];
  /** A file's AST in the module it is mapped in, or undefined where the compiler gave none. */
  ast(path: string): SwiftAstNode | undefined;
  /**
   * A file's ASTs in the other modules that compile it (an Xcode project's targets may share a
   * file), whose declarations there are its declarations' too.
   */
  aliases(path: string): SwiftAstNode[];
  /** The package's or project's modules, each with the file an import of it points to. */
  modules: ReadonlyMap<string, string>;
  /**
   * Modules compiled to a name of their own (an Xcode project's targets of one module name, which
   * Xcode builds apart), each with the name code imports it by.
   */
  renamed: ReadonlyMap<string, string>;
  /**
   * The modules each module's code imports that were not loaded for its platform (stand-ins
   * without declarations).
   */
  unloaded: ReadonlyMap<string, ReadonlySet<string>>;
  /** Files the package's manifest excludes from their target. */
  excluded: readonly string[];
  typeErrors: number;
}>;

type ObjectFact = MapFacts["objects"][number];
type RelationFact = MapFacts["relations"][number];
type Kind = ObjectFact["kind"];
type Basis = RelationFact["basis"];
type Reason = NonNullable<RelationFact["reason"]>;

const isNode = (value: unknown): value is SwiftAstNode =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  typeof (value as { _kind?: unknown })._kind === "string";
const node = (value: unknown): SwiftAstNode | undefined => (isNode(value) ? value : undefined);
// Code a macro expanded to: @Test's and @Observable's declarations, positioned in the expansion.
const expanded = (value: SwiftAstNode) => value.range?.buffer_id !== undefined;
// A node of a file, as each read of the file's AST finds it.
const unresolvedKey = (path: string, value: SwiftAstNode) =>
  `${path}\u0000${value._kind}\u0000${value.range?.start}\u0000${value.range?.end}`;
const nodes = (value: unknown): SwiftAstNode[] =>
  Array.isArray(value) ? value.filter(isNode) : [];
const text = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;
const declRef = (value: SwiftAstNode | undefined) => {
  const decl = value?.decl;
  return typeof decl === "object" && decl !== null
    ? (decl as { decl_usr?: unknown; base_name?: unknown; type_usr?: unknown })
    : undefined;
};
const declName = (value: SwiftAstNode): string | undefined => {
  const name = value.name;
  if (typeof name !== "object" || name === null) return undefined;
  const base = (name as { base_name?: { name?: unknown; special?: unknown } }).base_name;
  return text(base?.name) ?? text(base?.special);
};

const TYPE_KINDS: Readonly<Record<string, { kind: Kind; keywords: readonly string[] }>> = {
  class_decl: { kind: "CLASS", keywords: ["class", "actor"] },
  struct_decl: { kind: "CLASS", keywords: ["struct"] },
  enum_decl: { kind: "ENUM", keywords: ["enum"] },
  protocol: { kind: "INTERFACE", keywords: ["protocol"] },
};
// A mangled function type, as an expression's type: escaping (c), non-escaping (XE), a block
// (XB), a C function pointer (XC) or a thin function (Xf).
const FUNCTION_TYPE = /(?:c|X[BCEf])D$/u;
// Expressions that pass their operand's value on unchanged, for finding what a callee or a
// written target is.
const WRAPPERS = new Set([
  "paren_expr",
  "load_expr",
  "force_value_expr",
  "bind_optional_expr",
  "optional_evaluation_expr",
  "inject_into_optional",
  "function_conversion_expr",
  "covariant_function_conversion_expr",
  "covariant_return_conversion_expr",
  "derived_to_base_expr",
  "erasure_expr",
  "try_expr",
  "force_try_expr",
  "optional_try_expr",
  "await_expr",
  "unsafe_expr",
  "dot_self_expr",
  "identity_expr",
]);
// Keys of a node that hold no code of the file to walk: resolved references, types, generic
// signatures, macro expansions (whose ranges are in buffers of their own), and parts a declaration
// handles itself.
const SKIP = new Set([
  "decl",
  "substitutions",
  "conformance",
  "conformances",
  "generic_signature",
  "requirement_signature",
  "inherits",
  "attrs",
  "captures",
  "implicit_self_decl",
  "rewritten",
  "expansion",
  "macro_expansion",
  "opaque_value",
  "original_init",
  "accessors",
  "members",
  "params",
  "name",
  "function_ref",
  "throws",
  "semantic_expr",
]);
const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const MODIFIER_LIMIT = 64;
type Member = {
  id: number;
  usr?: string;
  name: string;
  kind: Kind;
  /** The type whose member it is: its USR. */
  owner?: string;
  /** A function's parameters, as a call names them. */
  parameters?: readonly Parameter[];
  /** A function's result type, a property's type (mangled). */
  result?: string;
  value?: string;
  isStatic: boolean;
  stored: boolean;
  override: boolean;
  /** A member a protocol extension declares, as a default implementation. */
  defaulted: boolean;
  path: string;
  nameStart: number;
};

type TypeInfo = {
  usr: string;
  /** The object members belong to; for a type of another module, its extensions' first. */
  id?: number;
  kind: Kind;
  name: string;
  members: Map<string, number[]>;
  /** Supertypes the compiler resolved: superclass, then protocols. */
  superclass?: string;
  protocols: Set<string>;
  external: boolean;
};

type Extension = {
  file: SwiftExtractFile;
  node: SwiftAstNode;
  /** The extended type, once every file's types are known. */
  extended?: TypeInfo;
  span: SwiftSpan;
  name?: SwiftSpan;
  members: number[];
  container?: number;
};

type Scope = {
  functions: Map<string, number>;
  prefixes: Map<string, string>;
};

/** A name the compiler left unresolved that the map could not link: where it is, and in what. */
type UnlinkedName = Readonly<{
  path: string;
  module: string;
  name: string;
  start: number;
  end: number;
}>;

const mangledType = (value: string): { usr: string; meta: boolean }[] => {
  let rest = value.startsWith("$s") ? value.slice(2) : value;
  if (rest.endsWith("D")) rest = rest.slice(0, -1);
  let meta = false;
  if (rest.endsWith("m")) {
    meta = true;
    rest = rest.slice(0, -1);
  }
  while (rest.endsWith("Sg")) rest = rest.slice(0, -2);
  if (rest.endsWith("_p")) rest = rest.slice(0, -2);
  const candidates: { usr: string; meta: boolean }[] = [{ usr: `s:${rest}`, meta }];
  // A generic type's arguments follow it: Box<Int> is 1M3BoxVySiG.
  for (let index = rest.length - 1; index > 0; index--)
    if ("CVOP".includes(rest[index - 1] ?? "") && rest[index] === "y")
      candidates.push({ usr: `s:${rest.slice(0, index)}`, meta });
  return candidates;
};

// The module a USR's declaration is in: s:<length><name>..., or the standard library's.
const moduleOf = (usr: string): string | undefined => {
  if (!usr.startsWith("s:")) return usr.startsWith("c:") ? "C" : undefined;
  const digits = /^s:(\d+)/u.exec(usr);
  if (!digits?.[1]) return "Swift";
  const length = Number(digits[1]);
  return usr.slice(2 + digits[1].length, 2 + digits[1].length + length);
};

/**
 * A member's USR without the USR of the type it belongs to and an extension's marker, which is
 * the same for a member and the protocol requirement or superclass member it implements.
 */
const memberKey = (usr: string, owner: string): string | undefined => {
  if (!usr.startsWith(owner)) return undefined;
  let rest = usr.slice(owner.length);
  // A protocol's extension (AAE) or another module's (3AppE).
  const substitution = /^A[A-Z]?E/u.exec(rest);
  if (substitution) rest = rest.slice(substitution[0].length);
  else {
    const module = /^(\d+)/u.exec(rest);
    if (module?.[1]) {
      const after = module[1].length + Number(module[1]);
      if (rest[after] === "E" && /^\d+[A-Za-z_]/u.test(rest)) rest = rest.slice(after + 1);
    }
  }
  return rest;
};

/** A parameter as a call binds an argument to it: its label ("_" for none) and what it allows. */
type Parameter = Readonly<{
  label: string;
  defaulted: boolean;
  variadic: boolean;
  closure: boolean;
}>;
/** An argument as a call writes it: its label ("_" for none), and whether it is a closure. */
type Argument = Readonly<{ label: string; closure: boolean }>;

// A parameter's type, when it is a function or an optional one.
const CLOSURE_PARAMETER = /(?:c|X[BCEf])(?:Sg)?D$/u;

// Whether a call's arguments can bind to a function's parameters, in order: a parameter with a
// default may be left out, a variadic one takes the unlabeled arguments after its first, and an
// unlabeled closure (a trailing one) binds to a closure parameter, or to any without a default.
const binds = (parameters: readonly Parameter[], args: readonly Argument[]) => {
  let at = 0;
  for (const parameter of parameters) {
    const argument = args[at];
    const fits =
      argument !== undefined &&
      (argument.label === parameter.label ||
        (argument.label === "_" &&
          argument.closure &&
          (parameter.closure || !parameter.defaulted)));
    if (fits) {
      at++;
      if (parameter.variadic) while (args[at]?.label === "_" && !args[at]?.closure) at++;
    } else if (!parameter.defaulted && !parameter.variadic) return false;
  }
  return at === args.length;
};

class SwiftExtraction {
  readonly facts: MapFacts;
  readonly byUsr = new Map<string, number>();
  /** Each declaration's object, by the file and offset its node starts at. */
  private readonly positions = new Map<string, number>();
  readonly types = new Map<string, TypeInfo>();
  readonly typesByName = new Map<string, string[]>();
  readonly functionsByName = new Map<string, number[]>();
  readonly members = new Map<number, Member>();
  readonly implicitInits = new Map<string, number>();
  readonly extensions: Extension[] = [];
  /** Declared types, by object, and where to read their inheritance clauses. */
  readonly typesById = new Map<number, TypeInfo>();
  readonly declaredTypes = new Map<
    TypeInfo,
    { file: SwiftExtractFile; node: SwiftAstNode; name: SwiftSpan | undefined }
  >();
  readonly fileObjects = new Map<string, number>();
  readonly modules: ReadonlySet<string>;
  /** Files importing a module that was not loaded: unresolved names there may come from it. */
  readonly importsUnloaded = new Set<string>();
  /**
   * Names the compiler left unresolved, by where each is: the declarations the map links one to by
   * its syntax, and those it could not link, which may name any declaration of that name. The
   * relations are made of them, and a reference search reads them.
   */
  readonly pinned = new Map<string, readonly number[]>();
  readonly unpinned = new Map<string, UnlinkedName>();

  constructor(readonly input: SwiftExtractInput) {
    this.facts = {
      files: [],
      objects: [],
      relations: [],
      notes: [],
      typeErrors: input.typeErrors,
    };
    this.modules = new Set([...input.files.map((file) => file.module), ...input.modules.keys()]);
  }

  /** The modules a module's code imports that were not loaded. */
  unloadedIn(module: string): ReadonlySet<string> {
    return this.input.unloaded.get(module) ?? NONE;
  }

  /** A declaration as another module that compiles its file knows it: as the one mapped. */
  alias(usr: string, mapped: string) {
    const id = this.byUsr.get(mapped);
    if (id !== undefined && !this.byUsr.has(usr)) this.byUsr.set(usr, id);
    const info = this.types.get(mapped);
    if (info && !this.types.has(usr)) this.types.set(usr, info);
    const init = this.implicitInits.get(mapped);
    if (init !== undefined && !this.implicitInits.has(usr)) this.implicitInits.set(usr, init);
  }

  placed(path: string, value: SwiftAstNode, id: number) {
    if (value.range) this.positions.set(`${path}:${value.range.start}`, id);
  }

  // The object made of a declaration: overloads whose types the compiler cannot find have one USR,
  // never one position.
  placedAt(path: string, value: SwiftAstNode): number | undefined {
    return value.range ? this.positions.get(`${path}:${value.range.start}`) : undefined;
  }

  add(fact: Omit<ObjectFact, "id">): number {
    const id = this.facts.objects.length + 1;
    this.facts.objects.push({ id, ...fact });
    return id;
  }

  object(id: number): ObjectFact {
    const found = this.facts.objects[id - 1];
    if (!found) throw new Error("PROJECT_MAP_PROTOCOL_INVALID");
    return found;
  }

  relation(fact: RelationFact) {
    if (fact.start > fact.end) return;
    this.facts.relations.push(fact);
  }

  note(object: number, file: SwiftExtractFile, span: SwiftSpan | undefined) {
    if (span && span.end > span.start)
      this.facts.notes.push({
        object,
        kind: "SOURCE_DOCUMENTATION",
        path: file.path,
        start: span.start,
        end: span.end,
      });
  }

  type(usr: string | undefined): TypeInfo | undefined {
    return usr === undefined ? undefined : this.types.get(usr);
  }

  /** The project type a mangled type names, and whether it names the type itself (a metatype). */
  typeOfMangled(value: unknown): { info: TypeInfo; meta: boolean } | undefined {
    if (typeof value !== "string" || !value) return undefined;
    for (const candidate of mangledType(value)) {
      const info = this.types.get(candidate.usr);
      if (info) return { info, meta: candidate.meta };
    }
    return undefined;
  }

  /**
   * Where a declaration that names a module outside the project is, for code of `from`: the
   * toolchain's or not loaded.
   */
  reasonFor(usr: string, from: string): Reason {
    const module = moduleOf(usr);
    if (module && this.modules.has(module)) return "SOURCE_DECLARATION_UNMAPPED";
    if (module && this.unloadedIn(from).has(module)) return "DECLARATION_NOT_AVAILABLE";
    return "COMPILER_LIBRARY";
  }

  unresolvedReason(path: string): Reason {
    return this.importsUnloaded.has(path) ? "DECLARATION_NOT_AVAILABLE" : "SYMBOL_NOT_RESOLVED";
  }

  /**
   * What the map made of a name the compiler left unresolved at a node of a file: the declarations
   * it links it to, or none, where it may name any declaration of that name (`open`), as a member
   * named on a receiver of unknown type may. A name on a receiver whose type has no member of it
   * names none of the project's.
   */
  settle(file: SwiftExtractFile, value: SwiftAstNode, ids: readonly number[], open: boolean) {
    const range = value.range;
    if (!range || value.implicit || expanded(value) || range.end >= file.text.length) return;
    const key = unresolvedKey(file.path, value);
    if (ids.length) {
      this.pinned.set(key, ids);
      return;
    }
    // A member's name may come with its labels: appendLiteral(_:).
    const name = (text(value.field) ?? text(value.name) ?? wordAt(file.text, range.end))?.split(
      "(",
      1,
    )[0];
    if (!open || !name) return;
    this.unpinned.set(key, {
      path: file.path,
      module: file.module,
      name,
      start: range.end,
      end: Math.min(tokenEnd(file.text, range.end), file.text.length),
    });
  }

  addMember(owner: TypeInfo, id: number) {
    const member = this.members.get(id);
    if (!member) return;
    member.owner ??= owner.usr;
    const list = owner.members.get(member.name);
    if (list) list.push(id);
    else owner.members.set(member.name, [id]);
  }

  /** Members of a type named `name`: its own and its extensions', then its supertypes'. */
  lookup(usr: string, name: string, args?: readonly Argument[]): number[] {
    const seen = new Set<string>();
    const queue = [usr];
    while (queue.length) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      const info = this.types.get(current);
      if (!info) continue;
      const found = info.members.get(name);
      if (found?.length) {
        if (found.length === 1 || !args) return found;
        return this.binding(found, args);
      }
      if (info.superclass) queue.push(info.superclass);
      queue.push(...info.protocols);
    }
    return [];
  }

  // Of functions of a name, those a call's arguments bind to: all of them when none does.
  binding(functions: readonly number[], args: readonly Argument[]): number[] {
    const matching = functions.filter((id) => {
      const parameters = this.members.get(id)?.parameters;
      return parameters !== undefined && binds(parameters, args);
    });
    return matching.length ? matching : [...functions];
  }

  typesNamed(name: string): TypeInfo[] {
    return (this.typesByName.get(name) ?? []).flatMap((usr) => this.types.get(usr) ?? []);
  }
}

// Pass 1: the declarations of each file.
class Declarer {
  constructor(
    private readonly x: SwiftExtraction,
    private readonly file: SwiftExtractFile,
  ) {}

  private get text() {
    return this.file.text;
  }

  private end(value: number) {
    return Math.min(tokenEnd(this.text, value), this.text.length);
  }

  // A declaration's range with its attributes and modifiers, which the compiler leaves out.
  span(value: SwiftAstNode, from?: SwiftAstNode): SwiftSpan | undefined {
    const range = (from ?? value).range;
    if (!range || range.start > this.text.length || range.end < range.start) return undefined;
    let start = range.start;
    for (const attribute of nodes(value.attrs))
      if (
        !attribute.implicit &&
        !expanded(attribute) &&
        attribute.range &&
        attribute.range.start < start
      )
        start = attribute.range.start;
    // An attribute's range starts at its name: the @ before it belongs to the declaration.
    if (start > 0 && this.text[start - 1] === 0x40) start--;
    return { start, end: this.end(range.end) };
  }

  // The offset of the keyword a declaration is introduced by, after its modifiers.
  keyword(value: SwiftAstNode, keywords: readonly string[]): number | undefined {
    let at = value.range?.start;
    if (at === undefined) return undefined;
    for (let count = 0; count < MODIFIER_LIMIT && at < this.text.length; count++) {
      at = skipTrivia(this.text, at);
      const word = wordAt(this.text, at);
      if (word !== undefined && keywords.includes(word)) return at;
      const next = tokenEnd(this.text, at);
      if (next <= at) return undefined;
      at = next;
    }
    return undefined;
  }

  private exported(value: SwiftAstNode) {
    return value.access === "public" || value.access === "open";
  }

  private member(
    id: number,
    value: SwiftAstNode,
    kind: Kind,
    name: string,
    nameStart: number,
    extra: Partial<Member> = {},
  ): Member {
    const params = node(value.params);
    const parameters = params
      ? nodes(params.params).map((parameter) => ({
          label: text(parameter.apiName) ?? "_",
          defaulted: text(parameter.default_arg) !== undefined,
          variadic: parameter.variadic === true,
          closure: CLOSURE_PARAMETER.test(text(parameter.interface_type) ?? ""),
        }))
      : undefined;
    const member: Member = {
      id,
      ...(value.usr ? { usr: value.usr } : {}),
      name,
      kind,
      ...(parameters ? { parameters } : {}),
      ...(text(value.result) ? { result: text(value.result) } : {}),
      ...(text(value.interface_type) ? { value: text(value.interface_type) } : {}),
      isStatic: value.static === true,
      stored: value.readImpl === "stored",
      override: nodes(value.attrs).some((attribute) => attribute._kind === "override_attr"),
      defaulted: false,
      path: this.file.path,
      nameStart,
      ...extra,
    };
    this.x.members.set(id, member);
    if (value.usr) this.x.byUsr.set(value.usr, id);
    this.x.placed(this.file.path, value, id);
    return member;
  }

  /** The declarations in a list of a file's items or a type's members, under `parent`. */
  declarations(
    list: readonly SwiftAstNode[],
    parent: number,
    owner: TypeInfo | undefined,
    within: { script: boolean; member: boolean; members?: number[] },
  ) {
    // The bindings that declare variables: a variable is declared by the one whose range holds
    // its name. Top-level code holds a script's.
    const bindings: { binding: SwiftAstNode; script: boolean }[] = [];
    for (const item of list) {
      if (expanded(item)) continue;
      if (item._kind === "pattern_binding_decl") bindings.push({ binding: item, script: false });
      if (item._kind === "top_level_code_decl")
        for (const element of nodes(node(item.body)?.elements))
          if (element._kind === "pattern_binding_decl")
            bindings.push({ binding: element, script: true });
    }
    const variables = list.filter(
      (item) => item._kind === "var_decl" && !item.implicit && !expanded(item),
    );
    const added = (id: number | undefined) => {
      if (id !== undefined) within.members?.push(id);
    };
    for (const item of list) {
      if (expanded(item)) continue;
      if (item.implicit) {
        if (item._kind === "constructor_decl" && item.usr && owner?.id !== undefined)
          this.x.implicitInits.set(item.usr, owner.id);
        continue;
      }
      switch (item._kind) {
        case "class_decl":
        case "struct_decl":
        case "enum_decl":
        case "protocol":
          added(this.type(item, parent));
          break;
        case "extension_decl":
          this.extension(item);
          break;
        case "func_decl":
          added(this.function(item, parent, owner, within.member));
          break;
        case "constructor_decl":
        case "destructor_decl":
        case "subscript_decl":
          added(this.special(item, parent, owner));
          break;
        case "var_decl": {
          const start = item.range?.start ?? -1;
          const holder = bindings.find(
            ({ binding }) =>
              binding.range !== undefined &&
              binding.range.start <= start &&
              start <= binding.range.end,
          );
          const siblings = holder
            ? variables.filter((variable) => {
                const at = variable.range?.start ?? -1;
                return (
                  holder.binding.range !== undefined &&
                  holder.binding.range.start <= at &&
                  at <= holder.binding.range.end
                );
              })
            : [item];
          added(
            this.variable(item, holder, siblings, parent, owner, {
              member: within.member,
              script: within.script || !!holder?.script,
            }),
          );
          break;
        }
        case "enum_element_decl":
          added(this.element(item, parent, owner));
          break;
        case "typealias":
        case "associated_type_decl":
          added(this.alias(item, parent, owner));
          break;
      }
    }
  }

  type(value: SwiftAstNode, parent: number): number | undefined {
    const shape = TYPE_KINDS[value._kind];
    const span = this.span(value);
    if (!shape || !span || !value.usr) return undefined;
    const keyword = this.keyword(value, shape.keywords);
    const name = keyword === undefined ? undefined : nameAfterKeyword(this.text, keyword);
    const written = name ? this.text.toString("utf8", name.start, name.end) : declName(value);
    const id = this.x.add({
      kind: shape.kind,
      name: declName(value) ?? written ?? "<type>",
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: name ? name.start : -1,
      parent,
      exported: this.exported(value),
    });
    this.x.byUsr.set(value.usr, id);
    const info: TypeInfo = {
      usr: value.usr,
      id,
      kind: shape.kind,
      name: this.x.object(id).name,
      members: new Map(),
      protocols: new Set(),
      external: false,
    };
    this.x.types.set(value.usr, info);
    const named = this.x.typesByName.get(info.name);
    if (named) named.push(value.usr);
    else this.x.typesByName.set(info.name, [value.usr]);
    this.x.typesById.set(id, info);
    this.x.declaredTypes.set(info, { file: this.file, node: value, name });
    this.x.note(id, this.file, docComment(this.text, span.start));
    this.declarations(nodes(value.members), id, info, { script: false, member: true });
    return id;
  }

  extension(value: SwiftAstNode) {
    const span = this.span(value);
    if (!span) return;
    const keyword = this.keyword(value, ["extension"]);
    let name = keyword === undefined ? undefined : nameAfterKeyword(this.text, keyword);
    // A qualified name: extension Outer.Inner.
    while (name && this.text[name.end] === 0x2e) {
      const next = nameAfterKeyword(this.text, name.end);
      if (!next) break;
      name = { start: name.start, end: next.end };
    }
    const entry: Extension = {
      file: this.file,
      node: value,
      span,
      ...(name ? { name } : {}),
      members: [],
    };
    this.x.extensions.push(entry);
    const file = this.x.fileObjects.get(this.file.path) as number;
    // Members are placed under the extended type once every file's types are known.
    this.declarations(nodes(value.members), file, undefined, {
      script: false,
      member: true,
      members: entry.members,
    });
  }

  function(
    value: SwiftAstNode,
    parent: number,
    owner: TypeInfo | undefined,
    method: boolean,
  ): number | undefined {
    const span = this.span(value);
    const name = declName(value);
    if (!span || name === undefined) return undefined;
    const keyword = this.keyword(value, ["func"]);
    const written = keyword === undefined ? undefined : nameAfterKeyword(this.text, keyword);
    const id = this.x.add({
      kind: method ? "METHOD" : "FUNCTION",
      name,
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: written ? written.start : -1,
      parent,
      exported: this.exported(value),
      ...(node(value.body) ? { execution: "FUNCTION" as const } : {}),
    });
    this.member(id, value, method ? "METHOD" : "FUNCTION", name, written?.start ?? -1);
    if (owner) this.x.addMember(owner, id);
    else if (!method) {
      const named = this.x.functionsByName.get(name);
      if (named) named.push(id);
      else this.x.functionsByName.set(name, [id]);
    }
    this.x.note(id, this.file, docComment(this.text, span.start));
    return id;
  }

  special(value: SwiftAstNode, parent: number, owner: TypeInfo | undefined): number | undefined {
    const span = this.span(value);
    const keywordText =
      value._kind === "constructor_decl"
        ? "init"
        : value._kind === "destructor_decl"
          ? "deinit"
          : "subscript";
    if (!span) return undefined;
    const keyword = this.keyword(value, [keywordText]);
    const accessorBodies = nodes(value.accessors).some(
      (accessor) => !accessor.implicit && !expanded(accessor) && node(accessor.body)?.range,
    );
    const execution =
      value._kind === "constructor_decl"
        ? node(value.body)
          ? ("CONSTRUCTOR" as const)
          : undefined
        : value._kind === "destructor_decl" || accessorBodies
          ? ("FUNCTION" as const)
          : undefined;
    const id = this.x.add({
      kind: "METHOD",
      name: keywordText,
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: keyword ?? -1,
      parent,
      exported: this.exported(value),
      ...(execution ? { execution } : {}),
    });
    this.member(id, value, "METHOD", keywordText, keyword ?? -1);
    if (owner) this.x.addMember(owner, id);
    this.x.note(id, this.file, docComment(this.text, span.start));
    return id;
  }

  variable(
    value: SwiftAstNode,
    holder: { binding: SwiftAstNode; script: boolean } | undefined,
    siblings: readonly SwiftAstNode[],
    parent: number,
    owner: TypeInfo | undefined,
    within: { member: boolean; script: boolean },
  ): number | undefined {
    const name = declName(value);
    const at = value.range?.start;
    if (name === undefined || at === undefined || at >= this.text.length) return undefined;
    const index = siblings.indexOf(value);
    const binding = holder?.binding;
    let span: SwiftSpan | undefined;
    if (!binding) span = { start: at, end: this.end(at) };
    else if (siblings.length <= 1) span = this.span(value, binding);
    else {
      // let a = 1, b = 2: each variable from its name to the next one's.
      const whole = this.span(value, binding);
      const next = siblings[index + 1]?.range?.start;
      if (whole)
        span = {
          start: index === 0 ? whole.start : at,
          end: next !== undefined ? Math.max(at + 1, next - 1) : whole.end,
        };
    }
    if (!span) return undefined;
    const explicit = nodes(value.accessors).some(
      (accessor) => !accessor.implicit && !expanded(accessor) && node(accessor.body)?.range,
    );
    const entry = binding ? entryOf(binding, name) : undefined;
    const initial = entry ? initializer(entry) : undefined;
    // A script's top-level values are set as its code runs; a closure's body runs when called.
    const execution = explicit
      ? ("FUNCTION" as const)
      : !initial
        ? undefined
        : unwrap(initial)?._kind === "closure_expr"
          ? ("CLOSURE" as const)
          : within.script
            ? undefined
            : ("INITIALIZER" as const);
    const kind = within.member;
    const nameStart = this.text[at] === 0x60 ? at + 1 : at;
    const id = this.x.add({
      kind: kind ? "PROPERTY" : "VARIABLE",
      name,
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: nameStart < span.end && nameStart >= span.start ? nameStart : -1,
      parent,
      exported: this.exported(value),
      ...(execution ? { execution } : {}),
    });
    this.member(id, value, kind ? "PROPERTY" : "VARIABLE", name, nameStart);
    for (const accessor of nodes(value.accessors))
      if (accessor.usr) this.x.byUsr.set(accessor.usr, id);
    if (owner) this.x.addMember(owner, id);
    this.x.note(id, this.file, docComment(this.text, span.start));
    return id;
  }

  element(value: SwiftAstNode, parent: number, owner: TypeInfo | undefined) {
    const name = declName(value);
    const range = value.range;
    if (name === undefined || !range) return undefined;
    const id = this.x.add({
      kind: "PROPERTY",
      name,
      path: this.file.path,
      start: range.start,
      end: this.end(range.end),
      nameStart: range.start,
      parent,
      exported: this.exported(value),
    });
    this.member(id, value, "PROPERTY", name, range.start, { isStatic: true });
    if (owner) this.x.addMember(owner, id);
    this.x.note(id, this.file, docComment(this.text, range.start));
    return id;
  }

  alias(value: SwiftAstNode, parent: number, owner: TypeInfo | undefined) {
    const span = this.span(value);
    const name = declName(value);
    if (!span || name === undefined) return undefined;
    const keyword = this.keyword(value, ["typealias", "associatedtype"]);
    const written = keyword === undefined ? undefined : nameAfterKeyword(this.text, keyword);
    const id = this.x.add({
      kind: "TYPE",
      name,
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: written ? written.start : -1,
      parent,
      exported: this.exported(value),
    });
    this.member(id, value, "TYPE", name, written?.start ?? -1, { isStatic: true });
    if (owner) this.x.addMember(owner, id);
    this.x.note(id, this.file, docComment(this.text, span.start));
    return id;
  }
}

const entryOf = (binding: SwiftAstNode, name: string): SwiftAstNode | undefined =>
  nodes(binding.pattern_entries).find((entry) => patternName(node(entry.pattern)) === name);

function patternName(pattern: SwiftAstNode | undefined): string | undefined {
  if (!pattern) return undefined;
  if (pattern._kind === "pattern_named") return declName(pattern);
  return patternName(node(pattern.sub_pattern));
}

const initializer = (entry: SwiftAstNode) =>
  node(entry.processed_init) ?? node(entry.original_init);

function unwrap(value: SwiftAstNode | undefined): SwiftAstNode | undefined {
  let current = value;
  while (current && WRAPPERS.has(current._kind)) current = node(current.sub_expr);
  return current;
}

/**
 * Places extension members under the type they extend (or a container for a type of another
 * module), and links types to their supertypes and members to what they implement or override.
 */
function relateDeclarations(x: SwiftExtraction) {
  for (const extension of x.extensions) {
    let info = x.typeOfMangled(extension.node.extended_type)?.info;
    if (!info || info.external) {
      // A type of another module: its extensions in a file are containers of their own, and it
      // is known by its USR, or its name where the compiler resolved none.
      const written = extension.name
        ? extension.file.text.toString("utf8", extension.name.start, extension.name.end)
        : "<extension>";
      const mangled = text(extension.node.extended_type);
      const key = (mangled && mangledType(mangled)[0]?.usr) || `extension:${written}`;
      info ??= x.types.get(key);
      if (!info) {
        info = {
          usr: key,
          kind: "CLASS",
          name: written,
          members: new Map(),
          protocols: new Set(),
          external: true,
        };
        x.types.set(key, info);
      }
      const container = x.add({
        kind: "CLASS",
        name: written,
        path: extension.file.path,
        start: extension.span.start,
        end: extension.span.end,
        nameStart: extension.name ? extension.name.start : -1,
        parent: x.fileObjects.get(extension.file.path) as number,
        exported: false,
      });
      info.id ??= container;
      extension.container = container;
    }
    extension.extended = info;
    const parent = extension.container ?? (info.id as number);
    const protocol = info.kind === "INTERFACE" && !info.external;
    for (const id of extension.members) {
      x.object(id).parent = parent;
      const member = x.members.get(id);
      if (member) {
        if (protocol) member.defaulted = true;
        if (x.object(id).kind === "FUNCTION") x.object(id).kind = "METHOD";
        member.kind = x.object(id).kind;
      }
      x.addMember(info, id);
    }
  }
  for (const info of x.declaredTypes.keys()) inheritance(x, info);
  for (const extension of x.extensions) extensionInheritance(x, extension);
  overrides(x);
}

function inheritanceRelations(
  x: SwiftExtraction,
  file: SwiftExtractFile,
  from: number,
  fromKind: Kind,
  name: SwiftSpan | undefined,
  resolved: readonly string[],
  /** A class whose superclass is not a type of the package: an unresolved first entry names it. */
  subclass: boolean,
): string[] {
  const linked: string[] = [];
  if (!name) return linked;
  const clause = inheritanceClause(file.text, name.end);
  clause.forEach((entry, index) => {
    const byName = x.typesNamed(entry.name).filter((info) => !info.external);
    const confirmed = byName.find((info) => resolved.includes(info.usr));
    const target = confirmed ?? (byName.length === 1 ? byName[0] : undefined);
    const base = {
      from,
      path: file.path,
      start: entry.start,
      end: entry.end,
      target: entry.name,
    };
    if (target?.id !== undefined) {
      const kind =
        target.kind === "INTERFACE" && fromKind !== "INTERFACE" ? "IMPLEMENTS" : "EXTENDS";
      x.relation({
        ...base,
        kind,
        to: target.id,
        basis: confirmed ? "TYPE_RESOLVED" : "SYNTAX_DECLARED",
      });
      linked.push(target.usr);
      return;
    }
    const first = index === 0 && subclass;
    x.relation({
      ...base,
      kind: first || fromKind === "INTERFACE" ? "EXTENDS" : "IMPLEMENTS",
      basis: "UNRESOLVED",
      reason: x.importsUnloaded.has(file.path) ? "DECLARATION_NOT_AVAILABLE" : "COMPILER_LIBRARY",
    });
  });
  return linked;
}

// The supertypes the compiler resolved for a type or extension.
function resolvedSupertypes(value: SwiftAstNode, x: SwiftExtraction) {
  const inherits = node(value.inherits);
  const superclass = x.typeOfMangled(inherits?.superclass_type)?.info.usr;
  const protocols = nodes(inherits?.conformances)
    .filter((conformance) => conformance._kind === "normal_conformance")
    .flatMap((conformance) => text(conformance.protocol) ?? []);
  // A protocol's: the protocols its Self conforms to.
  for (const requirement of nodes(node(value.requirement_signature)?.requirements))
    if (requirement.kind === "conforms_to" && requirement.first_type === "$sxD")
      protocols.push(...(text(requirement.protocol) ?? []));
  return { superclass, protocols };
}

function inheritance(x: SwiftExtraction, info: TypeInfo) {
  const source = x.declaredTypes.get(info);
  if (!source || info.id === undefined) return;
  const { superclass, protocols } = resolvedSupertypes(source.node, x);
  const linked = inheritanceRelations(
    x,
    source.file,
    info.id,
    info.kind,
    source.name,
    [...(superclass ? [superclass] : []), ...protocols],
    source.node._kind === "class_decl" && superclass === undefined,
  );
  for (const usr of [...(superclass ? [superclass] : []), ...protocols, ...linked]) {
    const target = x.types.get(usr);
    if (!target || target.usr === info.usr) continue;
    if (target.kind === "INTERFACE") info.protocols.add(usr);
    else if (info.kind !== "INTERFACE") info.superclass ??= usr;
  }
}

function extensionInheritance(x: SwiftExtraction, extension: Extension) {
  const info = extension.extended;
  const from = extension.container ?? info?.id;
  if (from === undefined) return;
  const { protocols } = resolvedSupertypes(extension.node, x);
  const linked = inheritanceRelations(
    x,
    extension.file,
    from,
    info && !info.external ? info.kind : "CLASS",
    extension.name,
    protocols,
    false,
  );
  if (info && !info.external)
    for (const usr of [...protocols, ...linked])
      if (x.types.get(usr)?.kind === "INTERFACE" && usr !== info.usr) info.protocols.add(usr);
}

// Members that implement a protocol requirement or override a superclass member, and protocol
// extensions' default implementations of requirements.
function overrides(x: SwiftExtraction) {
  const done = new Set<string>();
  const link = (member: number, base: number, basis: Basis) => {
    const key = `${member}:${base}`;
    if (member === base || done.has(key)) return;
    done.add(key);
    const info = x.members.get(member);
    const object = x.object(member);
    const start = info && info.nameStart >= 0 ? info.nameStart : object.start;
    x.relation({
      kind: "OVERRIDES",
      from: member,
      to: base,
      path: object.path,
      start,
      end: info && info.nameStart >= 0 ? start + Buffer.byteLength(object.name) : object.end,
      target: x.object(base).name,
      basis,
    });
  };
  const keyOf = (id: number) => {
    const member = x.members.get(id);
    return member?.usr && member.owner ? memberKey(member.usr, member.owner) : undefined;
  };
  const own = (info: TypeInfo) => [...info.members.values()].flat();
  // The type's members, then its superclasses', nearest first.
  const chain = (info: TypeInfo): TypeInfo[] => {
    const found: TypeInfo[] = [];
    const seen = new Set<string>();
    for (let current: TypeInfo | undefined = info; current && !seen.has(current.usr); ) {
      seen.add(current.usr);
      found.push(current);
      current = x.type(current.superclass);
    }
    return found;
  };
  const protocolsOf = (info: TypeInfo): TypeInfo[] => {
    const found = new Map<string, TypeInfo>();
    const queue = chain(info).flatMap((type) => [...type.protocols]);
    while (queue.length) {
      const usr = queue.shift() as string;
      const protocol = x.type(usr);
      if (!protocol || found.has(usr)) continue;
      found.set(usr, protocol);
      queue.push(...protocol.protocols);
    }
    return [...found.values()];
  };
  const implementation = (types: readonly TypeInfo[], requirement: number) => {
    const key = keyOf(requirement);
    const wanted = x.members.get(requirement);
    for (const type of types) {
      const candidates = own(type).filter((id) => id !== requirement);
      const exact = key ? candidates.find((id) => keyOf(id) === key) : undefined;
      if (exact !== undefined) return { id: exact, basis: "TYPE_RESOLVED" as const };
      const named = candidates.filter((id) => {
        const member = x.members.get(id);
        return member?.name === wanted?.name && member?.kind === wanted?.kind;
      });
      if (named.length === 1) return { id: named[0] as number, basis: "SYNTAX_DECLARED" as const };
    }
    return undefined;
  };
  for (const info of x.types.values()) {
    if (info.external || info.id === undefined) continue;
    if (info.kind === "INTERFACE") {
      // Default implementations in its extensions.
      const requirements = [info, ...protocolsOf(info)].flatMap((protocol) =>
        own(protocol).filter((id) => !x.members.get(id)?.defaulted),
      );
      for (const id of own(info).filter((member) => x.members.get(member)?.defaulted)) {
        const key = keyOf(id);
        const matched = requirements.find((requirement) => keyOf(requirement) === key);
        if (matched !== undefined) link(id, matched, "TYPE_RESOLVED");
      }
      continue;
    }
    const [self, ...supers] = chain(info);
    if (!self) continue;
    for (const id of own(self)) {
      const member = x.members.get(id);
      if (!member || member.kind === "TYPE" || member.name === "init") continue;
      const found = implementation(supers, id);
      if (found && (found.basis === "TYPE_RESOLVED" || member.override))
        link(id, found.id, found.basis);
    }
    for (const protocol of protocolsOf(info))
      for (const requirement of own(protocol)) {
        if (x.members.get(requirement)?.defaulted) continue;
        const found = implementation([self, ...supers], requirement);
        if (found) link(found.id, requirement, found.basis);
      }
  }
}

const joinPath = (prefix: string, path: string) => {
  const joined = [prefix, path].filter(Boolean).join("/").replace(/\/+/gu, "/").replace(/\/$/u, "");
  return joined.startsWith("/") ? joined : `/${joined}`;
};

// Pass 2: what each declaration executes and refers to.
class Relater {
  private readonly executing: number[];
  private readonly declared: number[];
  private readonly owners: (TypeInfo | undefined)[] = [undefined];
  private readonly scopes: Scope[] = [{ functions: new Map(), prefixes: new Map() }];
  private readonly ranges: { start: number; end: number }[] = [];
  /** The route each handler (a closure, or a function named by use:) is registered under. */
  private readonly handlers = new Map<SwiftAstNode, string>();
  private readonly routes: string[] = [];
  private readonly reads = new Set<string>();
  private readonly fileObject: number;

  constructor(
    private readonly x: SwiftExtraction,
    private readonly file: SwiftExtractFile,
  ) {
    this.fileObject = x.fileObjects.get(file.path) as number;
    this.executing = [this.fileObject];
    this.declared = [this.fileObject];
  }

  private get text() {
    return this.file.text;
  }

  private top(stack: number[]) {
    return stack[stack.length - 1] as number;
  }

  private span(value: SwiftAstNode | undefined): SwiftSpan | undefined {
    const range = value?.range ?? this.ranges[this.ranges.length - 1];
    if (!range || range.end < range.start || range.end >= this.text.length + 1) return undefined;
    return { start: range.start, end: Math.min(tokenEnd(this.text, range.end), this.text.length) };
  }

  private label(value: SwiftAstNode | undefined): string {
    const span = this.span(value);
    const raw = span ? this.text.toString("utf8", span.start, span.end) : "<expression>";
    const label = raw.replace(/\s+/gu, " ");
    return label.length > 120 ? `${label.slice(0, 119)}…` : label;
  }

  private relation(
    fact: Omit<RelationFact, "path" | "start" | "end" | "from"> & { from?: number },
    at: SwiftAstNode | undefined,
  ) {
    const span = this.span(at);
    if (!span) return;
    this.x.relation({
      from: fact.from ?? this.top(this.executing),
      ...fact,
      path: this.file.path,
      start: span.start,
      end: span.end,
    } as RelationFact);
  }

  private push(executing: number, declared: number) {
    this.executing.push(executing);
    this.declared.push(declared);
  }

  private pop() {
    this.executing.pop();
    this.declared.pop();
  }

  private scope<T>(body: () => T, prefixes?: Map<string, string>): T {
    this.scopes.push({ functions: new Map(), prefixes: prefixes ?? new Map() });
    try {
      return body();
    } finally {
      this.scopes.pop();
    }
  }

  private declaration(value: SwiftAstNode): number | undefined {
    return this.x.placedAt(this.file.path, value);
  }

  private settle(value: SwiftAstNode, ids: readonly number[], open: boolean) {
    this.x.settle(this.file, value, ids, open);
  }

  private local(name: string): number | undefined {
    for (let index = this.scopes.length - 1; index >= 0; index--) {
      const found = this.scopes[index]?.functions.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  private prefix(name: string): string | undefined {
    for (let index = this.scopes.length - 1; index >= 0; index--) {
      const found = this.scopes[index]?.prefixes.get(name);
      if (found !== undefined) return found;
    }
    return undefined;
  }

  items(list: readonly SwiftAstNode[]) {
    this.declarations(list);
    for (const item of list) {
      if (item._kind === "import_decl") this.imports(item);
      else if (item._kind === "top_level_code_decl") {
        // A script's variables are the file's items, their bindings in its top-level code.
        const body = node(item.body);
        if (body)
          this.scope(() => {
            for (const element of nodes(body.elements))
              if (element._kind === "pattern_binding_decl") this.binding(element, list);
              else this.walk(element);
          });
      }
    }
  }

  // Bodies of declarations in a list of items or members.
  private declarations(list: readonly SwiftAstNode[]) {
    for (const item of list) {
      if (item.implicit || expanded(item)) continue;
      switch (item._kind) {
        case "class_decl":
        case "struct_decl":
        case "enum_decl":
        case "protocol": {
          this.owners.push(this.x.type(item.usr));
          this.declarations(nodes(item.members));
          this.owners.pop();
          break;
        }
        case "extension_decl": {
          const extended = this.x.typeOfMangled(item.extended_type)?.info;
          this.owners.push(extended);
          this.declarations(nodes(item.members));
          this.owners.pop();
          break;
        }
        case "func_decl":
        case "constructor_decl":
        case "destructor_decl":
          this.function(item, this.declaration(item));
          break;
        case "subscript_decl":
        case "var_decl":
          this.accessors(item);
          break;
        case "pattern_binding_decl":
          this.binding(item, list);
          break;
      }
    }
  }

  private function(value: SwiftAstNode, id: number | undefined) {
    if (id === undefined) return;
    this.push(id, id);
    this.scope(() => {
      for (const parameter of nodes(node(value.params)?.params)) {
        const fallback = node(parameter.default_value) ?? node(parameter.expression);
        if (fallback) this.walk(fallback);
      }
      const body = node(value.body);
      if (body) this.walk(body);
    });
    this.pop();
  }

  private accessors(value: SwiftAstNode) {
    const id = this.declaration(value);
    if (id === undefined) return;
    for (const accessor of nodes(value.accessors)) {
      if (accessor.implicit || expanded(accessor)) continue;
      const body = node(accessor.body);
      if (!body?.range) continue;
      this.push(id, id);
      this.scope(() => this.walk(body));
      this.pop();
    }
  }

  // A binding's values: a variable's own (its initializer, or the closure it holds), or for a
  // local one, the enclosing code's, except a closure it names.
  private binding(value: SwiftAstNode, siblings: readonly SwiftAstNode[] | undefined) {
    for (const entry of nodes(value.pattern_entries)) {
      const init = initializer(entry);
      if (!init) continue;
      const name = patternName(node(entry.pattern));
      const variable =
        name === undefined
          ? undefined
          : siblings?.find(
              (sibling) =>
                sibling._kind === "var_decl" &&
                !expanded(sibling) &&
                declName(sibling) === name &&
                value.range !== undefined &&
                sibling.range !== undefined &&
                value.range.start <= sibling.range.start &&
                sibling.range.start <= value.range.end,
            );
      const id = variable ? this.declaration(variable) : undefined;
      const value_ = unwrap(init);
      if (id !== undefined) {
        const execution = this.x.object(id).execution;
        if (execution === "CLOSURE" && value_?._kind === "closure_expr") {
          this.closureBody(value_, id);
          continue;
        }
        if (execution) this.push(id, id);
        else this.declared.push(id);
        this.walk(init);
        if (execution) this.pop();
        else this.declared.pop();
        continue;
      }
      // A local: a closure it holds is called by its name; a router it holds may add a prefix.
      if (name !== undefined && value_?._kind === "closure_expr" && value.range) {
        const span = this.span(value);
        if (span) {
          const carrier = this.x.add({
            kind: "VARIABLE",
            name,
            path: this.file.path,
            start: span.start,
            end: span.end,
            nameStart: -1,
            parent: this.top(this.declared),
            exported: false,
            execution: "CLOSURE",
          });
          this.scopes[this.scopes.length - 1]?.functions.set(name, carrier);
          this.closureBody(value_, carrier);
          continue;
        }
      }
      if (name !== undefined) {
        const prefix = this.groupedPrefix(value_);
        if (prefix !== undefined) this.scopes[this.scopes.length - 1]?.prefixes.set(name, prefix);
      }
      this.walk(init);
    }
  }

  walk(value: SwiftAstNode) {
    if (expanded(value)) return;
    if (value.range) this.ranges.push(value.range);
    try {
      switch (value._kind) {
        case "call_expr":
          this.call(value);
          return;
        case "closure_expr":
          this.closure(value);
          return;
        case "declref_expr":
        case "member_ref_expr":
          this.use(value);
          return;
        case "unresolved_dot_expr":
          this.unresolvedUse(value);
          return;
        case "unresolved_decl_ref_expr":
        case "overloaded_decl_ref_expr":
          this.unresolvedName(value);
          return;
        // .member on a contextual type the compiler did not work out.
        case "unresolved_member_expr":
          this.settle(value, [], true);
          return;
        case "assign_expr":
          this.assign(value);
          return;
        case "inout_expr": {
          const target = node(value.sub_expr);
          if (target) {
            this.write(target);
            this.walkTargetParts(target);
          }
          return;
        }
        case "binary_expr":
        case "prefix_unary_expr":
        case "postfix_unary_expr":
          this.operator(value);
          return;
        case "brace_stmt":
          this.scope(() => this.block(value));
          return;
        case "pattern_binding_decl":
          this.binding(value, undefined);
          return;
        case "func_decl": {
          // A function the compiler makes of a defer block: its body runs as this code.
          if (value.implicit) {
            const body = node(value.body);
            if (body) this.walk(body);
            return;
          }
          const id = this.localFunction(value);
          this.function(value, id);
          return;
        }
        case "class_decl":
        case "struct_decl":
        case "enum_decl":
        case "extension_decl":
        case "protocol":
          return;
        case "macro_expansion_expr":
        case "macro_expansion_decl": {
          const args = node(value.args);
          if (args) this.children(args);
          return;
        }
        default:
          this.children(value);
      }
    } finally {
      if (value.range) this.ranges.pop();
    }
  }

  private children(value: SwiftAstNode) {
    const hasProcessed = node(value.processed_init) !== undefined;
    for (const [key, child] of Object.entries(value)) {
      if (SKIP.has(key) && !(key === "original_init" && !hasProcessed)) continue;
      if (Array.isArray(child)) {
        for (const item of child) if (isNode(item)) this.walk(item);
      } else if (isNode(child)) this.walk(child);
    }
  }

  // A block's local functions are known before its statements run, which may call them first.
  private block(value: SwiftAstNode) {
    for (const element of nodes(value.elements))
      if (element._kind === "func_decl") this.localFunction(element);
    for (const element of nodes(value.elements)) this.walk(element);
  }

  private localFunction(value: SwiftAstNode): number | undefined {
    const name = declName(value);
    if (name === undefined) return undefined;
    // A block's local functions are made before its statements are walked.
    const known = this.declaration(value);
    if (known !== undefined) return known;
    const scope = this.scopes[this.scopes.length - 1];
    const declarer = new Declarer(this.x, this.file);
    const span = declarer.span(value);
    if (!span) return undefined;
    const keyword = declarer.keyword(value, ["func"]);
    const written = keyword === undefined ? undefined : nameAfterKeyword(this.text, keyword);
    const id = this.x.add({
      kind: "FUNCTION",
      name,
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: written ? written.start : -1,
      parent: this.top(this.declared),
      exported: false,
      ...(node(value.body) ? { execution: "FUNCTION" as const } : {}),
    });
    scope?.functions.set(name, id);
    this.x.placed(this.file.path, value, id);
    return id;
  }

  private closure(value: SwiftAstNode): number | undefined {
    const span = this.span(value);
    if (!span || !value.range) {
      this.children(value);
      return undefined;
    }
    const id = this.x.add({
      kind: "FUNCTION",
      name: "<closure>",
      path: this.file.path,
      start: span.start,
      end: span.end,
      nameStart: -1,
      parent: this.top(this.declared),
      exported: false,
      execution: "CLOSURE",
    });
    this.closureBody(value, id);
    return id;
  }

  private closureBody(value: SwiftAstNode, id: number) {
    const route = this.handlers.get(value);
    if (route) this.routes.push(route);
    this.push(id, id);
    const prefixes = new Map<string, string>();
    const group = this.groups.get(value);
    if (group) {
      const parameter = nodes(node(value.params)?.params)[0];
      const name = parameter ? declName(parameter) : undefined;
      if (name) prefixes.set(name, group);
    }
    this.scope(() => {
      const body = node(value.body);
      if (body) this.walk(body);
    }, prefixes);
    this.pop();
    if (route) this.routes.pop();
  }

  /** Closures passed to group("prefix") { routes in … }, with the prefix they add. */
  private readonly groups = new Map<SwiftAstNode, string>();

  private route(): string | undefined {
    return this.routes[this.routes.length - 1];
  }

  // The project declarations a declaration reference names, as the compiler resolved it.
  private resolved(value: SwiftAstNode): {
    to?: number;
    basis: Basis;
    reason?: Reason;
  } {
    const decl = declRef(value);
    const usr = text(decl?.decl_usr) ?? "";
    if (!usr) {
      const name = text(decl?.base_name);
      // Locals have no USR. Of them only functions are declarations: a parameter or variable of
      // the same name is not one, and only a reference of a function's type can be.
      const local =
        name === undefined || !FUNCTION_TYPE.test(text(decl?.type_usr) ?? "")
          ? undefined
          : this.local(name);
      return local !== undefined
        ? { to: local, basis: "SYNTAX_DECLARED" }
        : { basis: "UNRESOLVED", reason: "SYMBOL_NOT_RESOLVED" };
    }
    const id = this.x.byUsr.get(usr) ?? this.x.implicitInits.get(usr);
    if (id !== undefined) return { to: id, basis: "TYPE_RESOLVED" };
    return { basis: "UNRESOLVED", reason: this.x.reasonFor(usr, this.file.module) };
  }

  // The project type an expression's value has, as the code declares it.
  private typeOf(
    value: SwiftAstNode | undefined,
    depth = 0,
  ): { info: TypeInfo; meta: boolean } | undefined {
    const current = unwrap(value);
    if (!current || depth > 16) return undefined;
    switch (current._kind) {
      case "declref_expr":
      case "member_ref_expr": {
        const decl = declRef(current);
        const usr = text(decl?.decl_usr);
        const id = usr ? this.x.byUsr.get(usr) : undefined;
        const member = id === undefined ? undefined : this.x.members.get(id);
        return (
          (member?.value ? this.x.typeOfMangled(member.value) : undefined) ??
          this.x.typeOfMangled(decl?.type_usr) ??
          this.x.typeOfMangled(current.type)
        );
      }
      case "type_expr": {
        const found = this.x.typeOfMangled(current.type);
        return found ? { info: found.info, meta: true } : this.named(current);
      }
      case "unresolved_decl_ref_expr":
      case "error_expr":
        return this.named(current);
      case "unresolved_dot_expr": {
        const base = this.typeOf(node(current.base), depth + 1);
        const field = text(current.field);
        if (!base || field === undefined) return undefined;
        const nested = this.x.typesNamed(field).find((info) => info.usr.startsWith(base.info.usr));
        if (nested && base.meta) return { info: nested, meta: true };
        const [only, ...others] = this.x.lookup(base.info.usr, field);
        const member = only === undefined || others.length ? undefined : this.x.members.get(only);
        return member?.value && member.kind !== "METHOD"
          ? this.x.typeOfMangled(member.value)
          : undefined;
      }
      case "call_expr": {
        const fn = unwrap(node(current.fn));
        if (!fn) return undefined;
        const targets = this.calleeTargets(fn, current);
        const [only, ...others] = targets.ids;
        if (only !== undefined && !others.length) {
          const member = this.x.members.get(only);
          const owner = member?.name === "init" ? this.x.type(member.owner) : undefined;
          if (owner) return { info: owner, meta: false };
          const type = this.x.typesById.get(only);
          if (type) return { info: type, meta: false };
          return member?.result ? this.x.typeOfMangled(member.result) : undefined;
        }
        const named = this.typeOf(fn, depth + 1);
        return named?.meta ? { info: named.info, meta: false } : this.x.typeOfMangled(current.type);
      }
      default:
        return this.x.typeOfMangled(current.type);
    }
  }

  // A project type named where the compiler resolved no declaration.
  private named(value: SwiftAstNode): { info: TypeInfo; meta: boolean } | undefined {
    const name =
      text(value.name) ?? (value.range ? wordAt(this.text, value.range.start) : undefined);
    if (name === undefined) return undefined;
    // Self in a type's code is that type.
    if (name === "Self") {
      const owner = this.owners[this.owners.length - 1];
      return owner ? { info: owner, meta: true } : undefined;
    }
    const types = this.x.typesNamed(name).filter((info) => !info.external);
    return types.length === 1 ? { info: types[0] as TypeInfo, meta: true } : undefined;
  }

  private argumentsOf(call: SwiftAstNode): Argument[] {
    const labels = text(node(call.args)?.labels)
      ?.split(":")
      .slice(0, -1)
      .map((label) => label || "_");
    return nodes(node(call.args)?.args).map((argument, index) => ({
      label: labels?.[index] ?? text(argument.label) ?? "_",
      closure: unwrap(node(argument.expr))?._kind === "closure_expr",
    }));
  }

  // What a callee calls: the project declarations, how they were found, and the receivers it
  // evaluates.
  private calleeTargets(
    fn: SwiftAstNode,
    call: SwiftAstNode,
  ): {
    ids: number[];
    basis: Basis;
    reason?: Reason;
    receivers: SwiftAstNode[];
    closure?: SwiftAstNode;
  } {
    const args = this.argumentsOf(call);
    const resolved = (reference: SwiftAstNode | undefined, receivers: SwiftAstNode[]) => {
      if (!reference) return { ids: [], basis: "UNRESOLVED" as const, receivers };
      const found = this.resolved(reference);
      return found.to !== undefined
        ? { ids: [found.to], basis: found.basis, receivers }
        : {
            ids: [],
            basis: "UNRESOLVED" as const,
            ...(found.reason ? { reason: found.reason } : {}),
            receivers,
          };
    };
    switch (fn._kind) {
      case "dot_syntax_call_expr": {
        const receiver = node(nodes(node(fn.args)?.args)[0]?.expr);
        return resolved(unwrap(node(fn.fn)), receiver ? [receiver] : []);
      }
      case "constructor_ref_call_expr":
        return resolved(unwrap(node(fn.fn)), []);
      case "declref_expr":
      case "other_constructor_ref_expr":
        return resolved(fn, []);
      case "member_ref_expr": {
        const base = node(fn.base);
        return resolved(fn, base ? [base] : []);
      }
      case "closure_expr":
        return { ids: [], basis: "SYNTAX_DECLARED", receivers: [], closure: fn };
      case "unresolved_dot_expr": {
        const base = node(fn.base);
        const field = text(fn.field);
        const type = this.typeOf(base);
        const ids = type && field !== undefined ? this.x.lookup(type.info.usr, field, args) : [];
        this.settle(fn, ids, !type);
        return ids.length
          ? { ids, basis: "SYNTAX_DECLARED", receivers: base ? [base] : [] }
          : {
              ids: [],
              basis: "UNRESOLVED",
              reason: this.x.unresolvedReason(this.file.path),
              receivers: base ? [base] : [],
            };
      }
      case "unresolved_decl_ref_expr":
      case "overloaded_decl_ref_expr":
      case "error_expr":
      case "type_expr": {
        const name =
          text(fn.name) ?? (fn.range ? wordAt(this.text, fn.range.start) : undefined) ?? "";
        const ids = this.byName(name, args);
        if (fn._kind === "unresolved_decl_ref_expr" || fn._kind === "overloaded_decl_ref_expr")
          this.settle(fn, ids, true);
        return ids.length
          ? { ids, basis: "SYNTAX_DECLARED", receivers: [] }
          : {
              ids: [],
              basis: "UNRESOLVED",
              reason: this.x.unresolvedReason(this.file.path),
              receivers: [],
            };
      }
      default:
        return {
          ids: [],
          basis: "UNRESOLVED",
          reason: this.x.unresolvedReason(this.file.path),
          receivers: [fn],
        };
    }
  }

  // A name the compiler left unresolved: a local function, a member of the enclosing type (an
  // implicit self), a function of the package, or a type it constructs.
  private byName(name: string, args?: readonly Argument[]): number[] {
    if (!name) return [];
    const local = this.local(name);
    if (local !== undefined) return [local];
    const owner = this.owners[this.owners.length - 1];
    if (owner) {
      const members = this.x.lookup(owner.usr, name, args);
      if (members.length) return members;
    }
    const functions = this.x.functionsByName.get(name) ?? [];
    if (functions.length) return args ? this.x.binding(functions, args) : functions;
    const types = this.x.typesNamed(name).filter((info) => !info.external);
    if (types.length === 1) {
      const type = types[0] as TypeInfo;
      const inits = this.x
        .lookup(type.usr, "init", args)
        .filter((id) => this.x.members.get(id)?.owner === type.usr);
      if (inits.length) return inits;
      return type.id === undefined ? [] : [type.id];
    }
    return [];
  }

  private call(value: SwiftAstNode) {
    const fn = unwrap(node(value.fn));
    // A method called on an implicit self is its name alone: the member access is implicit, the
    // name is not.
    const named = fn?._kind === "dot_syntax_call_expr" ? unwrap(node(fn.fn)) : fn;
    // Calls the compiler makes up: string interpolation's, a wrapped property's. (Where it could
    // not resolve a callee, its stand-in is implicit too.)
    if (value.implicit || !fn || !named || (named.implicit && named._kind !== "error_expr")) {
      this.children(value);
      return;
    }
    const registration = this.registration(value, fn);
    const group = this.group(value, fn);
    const callee = this.calleeTargets(fn, value);
    const route = this.route();
    const fact = {
      kind: "CALLS" as const,
      target: this.label(node(value.fn)),
      ...(route ? { argument: route } : {}),
    };
    if (callee.closure) {
      const id = this.closure(callee.closure);
      if (id !== undefined)
        this.relation({ ...fact, to: id, target: "<closure>", basis: "SYNTAX_DECLARED" }, value);
    } else if (callee.ids.length)
      for (const to of callee.ids) this.relation({ ...fact, to, basis: callee.basis }, value);
    else
      this.relation(
        { ...fact, basis: "UNRESOLVED", reason: callee.reason ?? "SYMBOL_NOT_RESOLVED" },
        value,
      );
    for (const receiver of callee.receivers) this.walk(receiver);
    // The arguments: handlers registered under a route carry it.
    for (const argument of nodes(node(value.args)?.args)) {
      const expression = node(argument.expr);
      if (!expression) continue;
      const handler = unwrap(expression);
      if (registration && handler && registration.handlers.includes(argument))
        this.handlers.set(handler, registration.label);
      if (group && handler?._kind === "closure_expr" && group.closure === argument)
        this.groups.set(handler, group.prefix);
      this.walk(expression);
    }
  }

  // The method a call names on its receiver, and the receiver.
  private member(fn: SwiftAstNode): { name: string; receiver?: SwiftAstNode } | undefined {
    if (fn._kind === "unresolved_dot_expr") {
      const name = text(fn.field);
      const receiver = node(fn.base);
      return name === undefined ? undefined : { name, ...(receiver ? { receiver } : {}) };
    }
    if (fn._kind === "dot_syntax_call_expr") {
      const name = text(declRef(unwrap(node(fn.fn)))?.base_name);
      const receiver = node(nodes(node(fn.args)?.args)[0]?.expr);
      return name === undefined ? undefined : { name, ...(receiver ? { receiver } : {}) };
    }
    return undefined;
  }

  // The path prefix a router expression has: a local holding one, or a grouped() call on one.
  private routerPrefix(value: SwiftAstNode | undefined, depth = 0): string {
    const current = unwrap(value);
    if (!current || depth > 8) return "";
    if (current._kind === "declref_expr") {
      const name = text(declRef(current)?.base_name);
      return (name !== undefined ? this.prefix(name) : undefined) ?? "";
    }
    return this.groupedPrefix(current, depth) ?? "";
  }

  private strings(call: SwiftAstNode, skip = 0): { parts: string[]; rest: SwiftAstNode[] } {
    const parts: string[] = [];
    const rest: SwiftAstNode[] = [];
    nodes(node(call.args)?.args).forEach((argument, index) => {
      const expression = unwrap(node(argument.expr));
      if (index >= skip && !argument.label && expression?._kind === "string_literal_expr") {
        const value = text(expression.value);
        if (value !== undefined) parts.push(value);
      } else rest.push(argument);
    });
    return { parts, rest };
  }

  // routes.grouped("api", "users"): the prefix the routes it makes have.
  private groupedPrefix(value: SwiftAstNode | undefined, depth = 0): string | undefined {
    const current = unwrap(value);
    if (current?._kind !== "call_expr") return undefined;
    const fn = unwrap(node(current.fn));
    const member = fn ? this.member(fn) : undefined;
    if (member?.name !== "grouped") return undefined;
    const { parts } = this.strings(current);
    if (!parts.length) return undefined;
    return joinPath(this.routerPrefix(member.receiver, depth + 1), parts.join("/"));
  }

  // routes.group("todos") { todos in … }: the prefix the closure's router has.
  private group(
    call: SwiftAstNode,
    fn: SwiftAstNode,
  ): { prefix: string; closure: SwiftAstNode } | undefined {
    const member = this.member(fn);
    if (member?.name !== "group") return undefined;
    const { parts, rest } = this.strings(call);
    const closure = rest.find((argument) => unwrap(node(argument.expr))?._kind === "closure_expr");
    if (!parts.length || !closure) return undefined;
    return {
      prefix: joinPath(this.routerPrefix(member.receiver), parts.join("/")),
      closure,
    };
  }

  // app.get("users", ":id", use: show) or routes.post("todos") { req in … }: a handler
  // registered for an HTTP method and a path.
  private registration(
    call: SwiftAstNode,
    fn: SwiftAstNode,
  ): { label: string; handlers: SwiftAstNode[] } | undefined {
    const member = this.member(fn);
    if (!member) return undefined;
    let method = member.name.toUpperCase();
    let skip = 0;
    if (member.name === "on") {
      const first = unwrap(node(nodes(node(call.args)?.args)[0]?.expr));
      const named = text(first?.name) ?? text(first?.field) ?? text(first?.value);
      if (!named) return undefined;
      method = named.toUpperCase();
      skip = 1;
    }
    if (!HTTP_METHODS.has(method)) return undefined;
    const { parts, rest } = this.strings(call, skip);
    const handlers = rest.filter((argument, index) => {
      if (member.name === "on" && index === 0) return false;
      const expression = unwrap(node(argument.expr));
      return argument.label === "use" || expression?._kind === "closure_expr";
    });
    if (!handlers.length) return undefined;
    const path = joinPath(this.routerPrefix(member.receiver), parts.join("/"));
    const label = `${method} ${path}`;
    return label.length <= 256 ? { label, handlers } : undefined;
  }

  // A reference outside a callee: a function used as a value, a global or static value read,
  // or a computed property, whose getter runs.
  private use(value: SwiftAstNode) {
    const base = node(value.base);
    if (base) this.walk(base);
    if (value.implicit) return;
    const found = this.resolved(value);
    if (found.to === undefined) return;
    this.useOf(found.to, found.basis, value);
  }

  // A member named on a receiver in code the compiler gave up on: the receiver's type, as the code
  // declares it, has it. On a receiver of unknown type, it may be any member of its name.
  private unresolvedUse(value: SwiftAstNode) {
    const base = node(value.base);
    if (base) this.walk(base);
    const field = text(value.field);
    if (field === undefined) return;
    const type = this.typeOf(base);
    const [only, ...others] = type ? this.x.lookup(type.info.usr, field) : [];
    const unique = only !== undefined && !others.length;
    this.settle(value, unique ? [only] : [], !type || others.length > 0);
    if (unique) this.useOf(only, "SYNTAX_DECLARED", value);
  }

  // A name alone the compiler left unresolved, used as a value: what it names as a callee would.
  private unresolvedName(value: SwiftAstNode) {
    const name = (
      text(value.name) ?? (value.range ? wordAt(this.text, value.range.start) : undefined)
    )?.split("(", 1)[0];
    const [only, ...others] = name ? this.byName(name) : [];
    const unique = only !== undefined && !others.length;
    this.settle(value, unique ? [only] : [], true);
    if (unique && !value.implicit) this.useOf(only, "SYNTAX_DECLARED", value);
  }

  private useOf(to: number, basis: Basis, value: SwiftAstNode) {
    const object = this.x.object(to);
    const member = this.x.members.get(to);
    const handler = this.handlers.get(value);
    const target = this.label(value);
    if (object.kind === "PROPERTY" && object.execution === "FUNCTION") {
      this.relation({ kind: "CALLS", to, target, basis }, value);
      return;
    }
    const callable =
      object.kind === "FUNCTION" ||
      object.kind === "METHOD" ||
      (object.kind === "VARIABLE" && object.execution === "CLOSURE");
    const state = object.kind === "VARIABLE" || (object.kind === "PROPERTY" && member?.isStatic);
    if (!callable && !state) return;
    const from = this.top(this.declared);
    if (!callable) {
      const key = `${from}\u0000${to}`;
      if (this.reads.has(key)) return;
      this.reads.add(key);
    }
    this.relation(
      { kind: "REFERENCES", from, to, target, basis, ...(handler ? { argument: handler } : {}) },
      value,
    );
  }

  private operator(value: SwiftAstNode) {
    const fn = unwrap(node(value.fn));
    const reference = fn?._kind === "dot_syntax_call_expr" ? unwrap(node(fn.fn)) : fn;
    if (reference) {
      const found = this.resolved(reference);
      if (found.to !== undefined)
        this.relation(
          { kind: "CALLS", to: found.to, target: this.label(reference), basis: found.basis },
          value,
        );
    }
    const args = node(value.args);
    if (args) this.children(args);
  }

  private assign(value: SwiftAstNode) {
    const target = node(value.dest);
    if (target) {
      this.write(target);
      this.walkTargetParts(target);
    }
    const source = node(value.src);
    if (source) this.walk(source);
  }

  // A write to state the project declares: a property or a global variable.
  private write(target: SwiftAstNode) {
    let base = unwrap(target);
    while (base?._kind === "subscript_expr") base = unwrap(node(base.base));
    if (!base) return;
    if (base._kind === "tuple_expr") {
      for (const element of nodes(base.elements)) this.write(element);
      return;
    }
    const fact = { kind: "WRITES" as const, target: this.label(base) };
    if (base._kind === "member_ref_expr" || base._kind === "declref_expr") {
      const found = this.resolved(base);
      if (found.to === undefined) return;
      const kind = this.x.object(found.to).kind;
      if (kind === "PROPERTY" || kind === "VARIABLE")
        this.relation({ ...fact, to: found.to, basis: found.basis }, target);
      return;
    }
    if (base._kind === "unresolved_dot_expr") {
      const field = text(base.field);
      const type = this.typeOf(node(base.base));
      const [only, ...others] =
        type && field !== undefined ? this.x.lookup(type.info.usr, field) : [];
      const property =
        only !== undefined && !others.length && this.x.object(only).kind === "PROPERTY";
      this.settle(base, property ? [only] : [], !type || others.length > 0);
      if (property) this.relation({ ...fact, to: only, basis: "SYNTAX_DECLARED" }, target);
      else
        this.relation(
          { ...fact, basis: "UNRESOLVED", reason: this.x.unresolvedReason(this.file.path) },
          target,
        );
    }
  }

  // What a written target evaluates: the receiver of a.b, a subscript's base and index.
  private walkTargetParts(target: SwiftAstNode) {
    const current = unwrap(target);
    if (!current) return;
    switch (current._kind) {
      case "member_ref_expr":
      case "unresolved_dot_expr": {
        const base = node(current.base);
        if (base) this.walk(base);
        return;
      }
      case "subscript_expr": {
        const base = node(current.base);
        if (base) this.walkTargetParts(base);
        const args = node(current.args);
        if (args) this.children(args);
        return;
      }
      case "tuple_expr":
        for (const element of nodes(current.elements)) this.walkTargetParts(element);
        return;
    }
  }

  private imports(value: SwiftAstNode) {
    const path = Array.isArray(value.module_path)
      ? value.module_path.filter((part): part is string => typeof part === "string")
      : [];
    const module = path[0];
    if (!module) return;
    const representative = this.x.input.modules.get(module);
    const to = representative === undefined ? undefined : this.x.fileObjects.get(representative);
    const start = this.startWithAttributes(value);
    const span = this.span(value);
    if (!span) return;
    const fact = {
      kind: "IMPORTS" as const,
      from: this.fileObject,
      path: this.file.path,
      start,
      end: span.end,
      target: [this.x.input.renamed.get(module) ?? module, ...path.slice(1)].join("."),
    };
    if (to !== undefined && module !== this.file.module)
      this.x.relation({ ...fact, to, basis: "TYPE_RESOLVED" });
    else if (to === undefined)
      this.x.relation({
        ...fact,
        basis: "UNRESOLVED",
        reason: this.x.unloadedIn(this.file.module).has(module)
          ? "DECLARATION_NOT_AVAILABLE"
          : "COMPILER_LIBRARY",
      });
  }

  private startWithAttributes(value: SwiftAstNode) {
    let start = value.range?.start ?? 0;
    for (const attribute of nodes(value.attrs))
      if (attribute.range && !expanded(attribute) && attribute.range.start < start)
        start = attribute.range.start;
    return start > 0 && this.text[start - 1] === 0x40 ? start - 1 : start;
  }
}

const NONE: ReadonlySet<string> = new Set();

/**
 * The USRs of the declarations in a file's AST, by where each is (one the compiler synthesized,
 * by the declaration it is in) and what it declares, in their order: what one compilation of a
 * file and another have in common, though the module and the platform conditions differ.
 */
function declaredUsrs(ast: SwiftAstNode | undefined): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const visit = (value: unknown, scope: string) => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, scope);
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const current = value as SwiftAstNode;
    let inner = scope;
    if (isNode(current) && current.usr && !expanded(current)) {
      const what = `${current._kind}:${JSON.stringify(current.name ?? null)}`;
      inner = current.range
        ? `${current.range.start}:${current.range.end}:${what}`
        : `${scope}/${what}`;
      const into = found.get(inner);
      if (into) into.push(current.usr);
      else found.set(inner, [current.usr]);
    }
    for (const child of Object.values(current)) visit(child, inner);
  };
  visit(ast, "");
  return found;
}

/** Map facts for a package's Swift files from their ASTs. */
export function extractSwift(input: SwiftExtractInput): MapFacts {
  return extract(input).facts;
}

function extract(input: SwiftExtractInput): SwiftExtraction {
  const x = new SwiftExtraction(input);
  const parsed: SwiftExtractFile[] = [];
  const excluded = new Set(input.excluded);
  for (const file of input.files) {
    if (excluded.has(file.path)) {
      x.facts.files.push({ path: file.path, excluded: "BUILD_CONSTRAINT_EXCLUDED" });
      continue;
    }
    const ast = input.ast(file.path);
    if (!ast) {
      x.facts.files.push({ path: file.path });
      continue;
    }
    const id = x.add({
      kind: "FILE",
      name: file.path,
      path: file.path,
      start: 0,
      end: file.text.length,
      nameStart: -1,
      exported: false,
      execution: "MODULE",
    });
    x.fileObjects.set(file.path, id);
    x.facts.files.push({ path: file.path, object: id });
    const items = nodes(ast.items);
    if (
      items.some(
        (item) =>
          item._kind === "import_decl" &&
          Array.isArray(item.module_path) &&
          x.unloadedIn(file.module).has(String(item.module_path[0])),
      )
    )
      x.importsUnloaded.add(file.path);
    new Declarer(x, file).declarations(items, id, undefined, { script: false, member: false });
    parsed.push(file);
  }
  // A file other modules compile too declares in each: code of those modules refers to its
  // declarations by their USRs there.
  for (const file of parsed) {
    const others = input.aliases(file.path);
    if (!others.length) continue;
    const mapped = declaredUsrs(input.ast(file.path));
    for (const other of others)
      for (const [key, usrs] of declaredUsrs(other)) {
        const own = mapped.get(key) ?? [];
        for (const [index, usr] of usrs.entries()) {
          const as = own[index];
          if (as !== undefined) x.alias(usr, as);
        }
      }
  }
  relateDeclarations(x);
  for (const file of parsed) {
    const ast = input.ast(file.path);
    if (ast) new Relater(x, file).items(nodes(ast.items));
  }
  return x;
}

export type SwiftReferenceFacts = {
  pages: ({
    references: { path: string; start: number; end: number; kind: ReferenceKind }[];
  } | null)[];
};
type ReferenceKind =
  | "DECLARATION"
  | "CALL"
  | "WRITE"
  | "READ"
  | "IMPORT_EXPORT"
  | "REFERENCE"
  | "UNRESOLVED";
type ReferenceRole = "CALLEE" | "WRITTEN" | "VALUE";
// Keys of a node that hold no code of the file to search for references.
const REFERENCE_SKIP = new Set([
  "decl",
  "substitutions",
  "conformance",
  "conformances",
  "generic_signature",
  "requirement_signature",
  "inherits",
  "captures",
  "implicit_self_decl",
  "rewritten",
  "expansion",
  "macro_expansion",
  "opaque_value",
  "semantic_expr",
  "function_ref",
]);

/**
 * The places that refer to each declaration named at a file and offset (its name's start): its
 * declaration, the calls, reads and writes of it, and for a type, the uses of its name as a value
 * and the calls of its initializers, as the compiler resolved them, or where it gave up on the
 * code, as the map links the names there. A name there the map cannot link to one declaration
 * (a member on a receiver of unknown type) is listed as UNRESOLVED for each declaration of that
 * name the code may mean.
 */
export function findSwiftReferences(
  input: SwiftExtractInput,
  targets: readonly Readonly<{ path: string; offset: number }>[],
): SwiftReferenceFacts {
  const x = extract(input);
  const usrsOf = new Map<number, Set<string>>();
  const add = (id: number, usr: string) => {
    const known = usrsOf.get(id);
    if (known) known.add(usr);
    else usrsOf.set(id, new Set([usr]));
  };
  for (const [usr, id] of x.byUsr) add(id, usr);
  for (const [usr, owner] of x.implicitInits) add(owner, usr);
  type Page = NonNullable<SwiftReferenceFacts["pages"][number]>;
  // The pages wanting each USR, each declaration, and the types whose names they want.
  const wanted = new Map<string, Page[]>();
  const wantedIds = new Map<number, Page[]>();
  const wantedTypes = new Map<string, Page[]>();
  const want = <K>(into: Map<K, Page[]>, key: K, page: Page) => {
    const pages = into.get(key);
    if (pages) pages.push(page);
    else into.set(key, [page]);
  };
  const named: { page: Page; object: ObjectFact }[] = [];
  const pages = targets.map((target) => {
    const object = x.facts.objects.find(
      (candidate) => candidate.path === target.path && candidate.nameStart === target.offset,
    );
    if (!object || object.kind === "FILE") return null;
    const page: Page = { references: [] };
    page.references.push({
      path: object.path,
      start: object.nameStart,
      end: object.nameStart + Buffer.byteLength(object.name),
      kind: "DECLARATION",
    });
    want(wantedIds, object.id, page);
    for (const usr of usrsOf.get(object.id) ?? []) want(wanted, usr, page);
    const type = x.typesById.get(object.id);
    if (type) {
      want(wantedTypes, type.usr, page);
      for (const init of type.members.get("init") ?? []) {
        want(wantedIds, init, page);
        for (const usr of usrsOf.get(init) ?? []) want(wanted, usr, page);
      }
    }
    named.push({ page, object });
    return page;
  });
  if (!named.length) return { pages };
  const kindOf = (id: number | undefined, role: ReferenceRole): ReferenceKind => {
    if (role === "CALLEE") return "CALL";
    if (role === "WRITTEN") return "WRITE";
    const kind = id === undefined ? undefined : x.object(id).kind;
    return kind === "PROPERTY" || kind === "VARIABLE" ? "READ" : "REFERENCE";
  };
  for (const file of input.files) {
    const ast = input.ast(file.path);
    if (!ast) continue;
    const found = (value: SwiftAstNode, into: Page[] | undefined, kind: ReferenceKind) => {
      const range = value.range;
      if (!into || !range || range.end >= file.text.length) return;
      // The name is the reference's last token: a in a, b in x.b.
      const end = Math.min(tokenEnd(file.text, range.end), file.text.length);
      for (const page of into)
        page.references.push({ path: file.path, start: range.end, end, kind });
    };
    const visit = (value: SwiftAstNode, role: ReferenceRole) => {
      const decl = declRef(value);
      const usr = text(decl?.decl_usr);
      if (usr && !value.implicit && wanted.has(usr))
        found(value, wanted.get(usr), kindOf(x.byUsr.get(usr), role));
      // A name the compiler left unresolved, as the map linked it.
      if (!usr && !value.implicit)
        for (const id of x.pinned.get(unresolvedKey(file.path, value)) ?? [])
          found(value, wantedIds.get(id), kindOf(id, role));
      // Declarations the compiler made up (a memberwise initializer) are not in the source.
      if ((value.implicit && value._kind.endsWith("_decl")) || expanded(value)) return;
      if (value._kind === "type_expr" && !value.implicit && wantedTypes.size) {
        const type = x.typeOfMangled(value.type);
        if (type)
          found(value, wantedTypes.get(type.info.usr), role === "CALLEE" ? "CALL" : "REFERENCE");
      }
      switch (value._kind) {
        case "call_expr":
        case "dot_syntax_call_expr":
        case "constructor_ref_call_expr": {
          const fn = node(value.fn);
          if (fn) visit(fn, value._kind === "call_expr" || role === "CALLEE" ? "CALLEE" : "VALUE");
          // Box(…): the type a constructor call names is what it calls.
          children(value, "fn", value._kind === "constructor_ref_call_expr" ? role : "VALUE");
          return;
        }
        case "assign_expr": {
          const dest = node(value.dest);
          if (dest) visit(dest, "WRITTEN");
          const source = node(value.src);
          if (source) visit(source, "VALUE");
          return;
        }
        case "inout_expr": {
          const target = node(value.sub_expr);
          if (target) visit(target, "WRITTEN");
          return;
        }
        case "member_ref_expr":
        case "subscript_expr":
        case "unresolved_dot_expr": {
          // The receiver of a written member is read, not written.
          const base = node(value.base);
          if (base) visit(base, "VALUE");
          children(value, "base");
          return;
        }
      }
      if (WRAPPERS.has(value._kind)) {
        const inner = node(value.sub_expr);
        if (inner) visit(inner, role);
        children(value, "sub_expr");
        return;
      }
      // An argument list passes on what its call makes of it.
      children(
        value,
        undefined,
        value._kind === "argument_list" || value._kind === "argument" ? role : "VALUE",
      );
    };
    const children = (value: SwiftAstNode, handled?: string, role: ReferenceRole = "VALUE") => {
      const processed = node(value.processed_init) !== undefined;
      for (const [key, child] of Object.entries(value)) {
        if (key === handled || REFERENCE_SKIP.has(key)) continue;
        if (key === "original_init" && processed) continue;
        if (Array.isArray(child)) {
          for (const item of child) if (isNode(item)) visit(item, role);
        } else if (isNode(child)) visit(child, role);
      }
    };
    visit(ast, "VALUE");
  }
  // Names the map could not link: each may mean a declaration of its name that the code there
  // sees, of its own module or a public one of another.
  const unlinked = new Map<string, UnlinkedName[]>();
  for (const site of x.unpinned.values()) {
    const sites = unlinked.get(site.name);
    if (sites) sites.push(site);
    else unlinked.set(site.name, [site]);
  }
  const modules = new Map(input.files.map((file) => [file.path, file.module]));
  for (const { page, object } of named)
    for (const site of unlinked.get(object.name) ?? [])
      if (object.exported || site.module === modules.get(object.path))
        page.references.push({
          path: site.path,
          start: site.start,
          end: site.end,
          kind: "UNRESOLVED",
        });
  return { pages };
}

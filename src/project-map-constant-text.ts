import {
  isAsExpression,
  isAwaitExpression,
  isBinaryExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isParenthesizedExpression,
  isSatisfiesExpression,
  isStringLiteral,
  isTemplateExpression,
  isVariableDeclaration,
  type Node,
  NodeFlags,
  SyntaxKind,
} from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/async";
import { mapSymbolTarget } from "./project-map-resolution";
import { constDeclaration } from "./project-map-routes";

// Text code builds from constants rather than spells out: a route registered as
// app.get(`${root}/items`, list), or SQL run as db.query(`${ROW_SQL} where id = $1`) with ROW_SQL
// imported from another module. Its text is worked out from the const declarations the names refer
// to, in this file or, through the compiler, in another.

export const mapUnwrapValue = (node: Node): Node =>
  isParenthesizedExpression(node) ||
  isAsExpression(node) ||
  isSatisfiesExpression(node) ||
  isAwaitExpression(node)
    ? mapUnwrapValue(node.expression)
    : node;
export const mapStringLiteral = (node: Node) =>
  isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node) ? node.text : undefined;

/**
 * Folds string expressions (literals, templates, + and the constants they name) into text no
 * longer than `max`. Where `nested` is given, a part of a constant the map cannot work out stands
 * as it wherever the constant is used; otherwise a constant is worked out whole or not at all.
 */
export class MapConstantText {
  private readonly symbols = new Map<number, Promise<string | undefined>>();
  // Constants being worked out: one met again while its value is worked out refers to itself,
  // through imports, and has none.
  private readonly folding = new Set<number>();
  constructor(
    private readonly project: Project | undefined,
    private readonly max: number,
    private readonly nested?: string,
  ) {}

  /**
   * The text of an expression, with `unknown` for each part of a template or a + it joins that is
   * not worked out; undefined where it is not worked out at all.
   */
  async fold(
    node: Node,
    unknown: string | undefined = this.nested,
    depth = 0,
  ): Promise<string | undefined> {
    if (depth > 8) return undefined;
    node = mapUnwrapValue(node);
    const text = mapStringLiteral(node);
    if (text !== undefined) return text.length <= this.max ? text : undefined;
    const part = async (child: Node) => (await this.fold(child, this.nested, depth + 1)) ?? unknown;
    let joined: string | undefined;
    if (isTemplateExpression(node)) {
      joined = node.head.text;
      for (const span of node.templateSpans) {
        const value = await part(span.expression);
        if (value === undefined) return undefined;
        joined += value + span.literal.text;
      }
    } else if (isBinaryExpression(node) && node.operatorToken.kind === SyntaxKind.PlusToken) {
      const left = await part(node.left);
      const right = left === undefined ? undefined : await part(node.right);
      if (left === undefined || right === undefined) return undefined;
      joined = left + right;
    } else if (isIdentifier(node)) return this.constant(node, depth);
    return joined !== undefined && joined.length <= this.max ? joined : undefined;
  }

  // The value of the const declaration a name refers to: one in scope in its file, else the one
  // the compiler resolves it to, through imports.
  private async constant(
    name: Node & { text: string },
    depth: number,
  ): Promise<string | undefined> {
    const local = constDeclaration(name);
    if (local) return this.fold(local, this.nested, depth + 1);
    if (!this.project) return undefined;
    const named = await this.project.checker.getSymbolAtLocation(name);
    if (!named) return undefined;
    const symbol = await mapSymbolTarget(this.project, named);
    const id = symbol.id;
    if (this.folding.has(id)) return undefined;
    const known = this.symbols.get(id);
    if (known) return known;
    const handle = symbol.declarations.length === 1 ? symbol.declarations[0] : undefined;
    const project = this.project;
    const value = (async () => {
      this.folding.add(id);
      try {
        const declaration = handle && (await handle.resolve(project));
        if (
          !declaration ||
          !isVariableDeclaration(declaration) ||
          !declaration.initializer ||
          !(declaration.parent.flags & NodeFlags.Const)
        )
          return undefined;
        // The value kept is the constant's own, whatever depth it is first met at: the depth
        // bounds an expression's nesting, and folding marks the constants met through imports.
        return await this.fold(declaration.initializer, this.nested, 0);
      } finally {
        this.folding.delete(id);
      }
    })();
    this.symbols.set(id, value);
    return value;
  }
}

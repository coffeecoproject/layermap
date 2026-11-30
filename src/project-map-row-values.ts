import {
  isArrayLiteralExpression,
  isBinaryExpression,
  isCallExpression,
  isCaseClause,
  isIdentifier,
  isNonNullExpression,
  isPropertyAccessExpression,
  isSwitchStatement,
  type Node,
  type SourceFile,
  SyntaxKind,
} from "typescript/unstable/ast";
import {
  type Project,
  type StringLiteralType,
  type Type,
  TypeFlags,
  type Symbol as TypeSymbol,
} from "typescript/unstable/async";
import { mapStringLiteral, mapUnwrapValue } from "./project-map-constant-text";
import { constDeclaration } from "./project-map-routes";
import { MAP_VALUE_LENGTH, MAP_VALUES } from "./project-map-types";

// Values of a column the code holds: a property of the rows a query gives, as the type the code
// declares for them says (db.query<Row>(sql)), and the code comparing such a property with
// strings. The property is known by its declaration, and by the name its type has where that is
// a union of strings (OrderStatus), which holds it where the code copies it into other objects.
// Nothing else ties a property to a column: one of the same name, or allowing the same strings,
// may hold another's.

/**
 * The strings a type lets a value be: its string literals, none for null and undefined; undefined
 * where it may be another value, or more strings than the map keeps.
 */
export async function mapStringLiterals(type: Type | undefined): Promise<string[] | undefined> {
  if (!type) return undefined;
  if (type.flags & TypeFlags.StringLiteral) {
    const { value } = type as StringLiteralType;
    return value.length <= MAP_VALUE_LENGTH ? [value] : undefined;
  }
  if (type.flags & (TypeFlags.Null | TypeFlags.Undefined)) return [];
  if (!type.isUnionType()) return undefined;
  const found = new Set<string>();
  for (const part of await type.getTypes()) {
    const values = await mapStringLiterals(part);
    if (!values) return undefined;
    for (const value of values) found.add(value);
  }
  // In an order of their own: a union's is the compiler's.
  return found.size <= MAP_VALUES ? [...found].sort() : undefined;
}

/** Strings a site compares a property with, and the keys the property is known by. */
export type MapComparison = Readonly<{ text: string; values: string[]; keys: string[] }>;

const STRINGS = TypeFlags.String | TypeFlags.StringLiteral | TypeFlags.TemplateLiteral;
const EQUALITY = new Set([
  SyntaxKind.EqualsEqualsEqualsToken,
  SyntaxKind.ExclamationEqualsEqualsToken,
  SyntaxKind.EqualsEqualsToken,
  SyntaxKind.ExclamationEqualsToken,
]);
const unwrap = (node: Node): Node => {
  const value = mapUnwrapValue(node);
  return isNonNullExpression(value) ? unwrap(value.expression) : value;
};
const handleKey = (handle: { path: string; index: number }) => `${handle.path}#${handle.index}`;

// The strings an array spells out, written in place or as a const of the file.
function spelledArray(node: Node): string[] | undefined {
  let value = unwrap(node);
  if (isIdentifier(value)) {
    const initializer = constDeclaration(value);
    if (!initializer) return undefined;
    value = unwrap(initializer);
  }
  if (!isArrayLiteralExpression(value)) return undefined;
  const values: string[] = [];
  for (const element of value.elements) {
    const text = mapStringLiteral(unwrap(element));
    if (text === undefined) return undefined;
    values.push(text);
  }
  return values;
}

export class MapRowValues {
  // By the type's id: the key of the union of strings it is named as, or none.
  private readonly aliases = new Map<number, Promise<string | undefined>>();
  constructor(private readonly project: Project | undefined) {}

  /**
   * The keys each property is known by, as the comparisons and the rows name them; none for one
   * whose type allows no string, where `strings` is asked.
   */
  async keys(
    symbols: readonly (TypeSymbol | undefined)[],
    strings = false,
  ): Promise<(string[] | undefined)[]> {
    const project = this.project;
    const known = symbols.filter((symbol): symbol is TypeSymbol => symbol !== undefined);
    if (!project || !known.length) return symbols.map(() => undefined);
    const types = await project.checker.getTypeOfSymbol(known);
    const byId = new Map<number, string[] | undefined>();
    for (const [index, symbol] of known.entries()) {
      const type = types[index];
      if (strings && !(await this.allowsStrings(type))) {
        byId.set(symbol.id, undefined);
        continue;
      }
      const alias = type && (await this.alias(type));
      const keys = [...symbol.declarations.map(handleKey), ...(alias ? [alias] : [])];
      byId.set(symbol.id, keys.length ? keys : undefined);
    }
    return symbols.map((symbol) => (symbol ? byId.get(symbol.id) : undefined));
  }

  private async allowsStrings(type: Type | undefined): Promise<boolean> {
    if (!type) return false;
    if (type.flags & STRINGS) return true;
    if (!type.isUnionType()) return false;
    for (const part of await type.getTypes()) if (await this.allowsStrings(part)) return true;
    return false;
  }

  // The name of a union of strings a type is, as the key of its declaration.
  private alias(type: Type): Promise<string | undefined> {
    const known = this.aliases.get(type.id);
    if (known) return known;
    const found = (async () => {
      if (!type.isUnionType() || !(await mapStringLiterals(type))?.length) return undefined;
      const symbol = await type.getAliasSymbol();
      const declaration = symbol?.declarations[0];
      return declaration && `type ${handleKey(declaration)}`;
    })();
    this.aliases.set(type.id, found);
    return found;
  }

  /**
   * A file's comparisons of a property with strings: === and !== (== and !=) with a string,
   * switch with string cases, and includes on an array of strings.
   */
  async comparisons(file: SourceFile): Promise<ReadonlyMap<Node, MapComparison>> {
    const project = this.project;
    if (!project) return new Map();
    const found: { site: Node; property: Node & { name: Node }; values: string[] }[] = [];
    const property = (node: Node | undefined) => {
      const value = node && unwrap(node);
      return value && isPropertyAccessExpression(value) ? value : undefined;
    };
    const visit = (node: Node) => {
      if (isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)) {
        for (const [left, right] of [
          [node.left, node.right],
          [node.right, node.left],
        ] as const) {
          const compared = property(left);
          const value = mapStringLiteral(unwrap(right));
          if (compared && value !== undefined) {
            found.push({ site: node, property: compared, values: [value] });
            break;
          }
        }
      } else if (isSwitchStatement(node)) {
        const compared = property(node.expression);
        const values = node.caseBlock.clauses.flatMap((clause) => {
          const value = isCaseClause(clause)
            ? mapStringLiteral(unwrap(clause.expression))
            : undefined;
          return value === undefined ? [] : [value];
        });
        if (compared && values.length) found.push({ site: node, property: compared, values });
      } else if (
        isCallExpression(node) &&
        isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === "includes" &&
        node.arguments.length === 1
      ) {
        const compared = property(node.arguments[0]);
        const values = compared && spelledArray(node.expression.expression);
        if (compared && values?.length) found.push({ site: node, property: compared, values });
      }
      node.forEachChild((child) => {
        visit(child);
      });
    };
    visit(file);
    if (!found.length) return new Map();
    const symbols = await project.checker.getSymbolAtLocation(
      found.map(({ property }) => property.name),
    );
    const keys = await this.keys(symbols);
    const comparisons = new Map<Node, MapComparison>();
    for (const [index, { site, property, values }] of found.entries()) {
      const known = keys[index];
      if (!known) continue;
      const kept = [...new Set(values)].filter((value) => value.length <= MAP_VALUE_LENGTH);
      if (!kept.length) continue;
      comparisons.set(site, {
        text: file.text.slice(property.pos, property.end).trim().slice(0, 256),
        values: kept.slice(0, MAP_VALUES),
        keys: known,
      });
    }
    return comparisons;
  }
}

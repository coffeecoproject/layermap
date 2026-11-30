import {
  type CallExpression,
  isArrayLiteralExpression,
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isSpreadElement,
  isTaggedTemplateExpression,
  isTemplateExpression,
  type Node,
  type SourceFile,
  type TaggedTemplateExpression,
} from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/async";
import { MapConstantText, mapUnwrapValue } from "./project-map-constant-text";
import { MapRowValues, mapStringLiterals } from "./project-map-row-values";
import { MAP_SQL_UNKNOWN } from "./project-map-types";

// The SQL a file's code runs: the text given to a driver's query method (pg's query, a database's
// prepare or execute, knex's raw, postgres.js's unsafe), or written in an sql`` template, as code
// computes it from constants. What reads and writes it does is for the analysis to work out.

const RUNS = new Set(["query", "prepare", "execute", "raw", "unsafe"]);
// The longest SQL text kept for one call.
const MAX = 64 * 1024;
// Text a statement begins with, past comments: its verb, or a part not worked out that some of its
// clauses follow (`${ROW_SQL} where id = $1`).
const STATEMENT =
  /^\s*(?:(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)\s*)*(?:select|insert|update|delete|with|merge|values|table|lock|call)\b/iu;
const CLAUSE = /\b(?:from|into|set|where|join|returning)\b/iu;
// Text that may write a parameter into a column.
const WRITES = /\b(?:insert|update|merge)\b/iu;

/**
 * The SQL a site runs, and for each of its parameters in turn ($1 first) the strings its type lets
 * it be, where that is a union of string literals: null for one that may be another value, and
 * none past a spread, whose parameters' places are not known. `row`: the properties allowing
 * strings of the type a call declares for the rows it gets (query<Row>), with the keys
 * MapRowValues knows them by.
 */
export type MapSqlSite = Readonly<{
  text: string;
  parameters?: (string[] | null)[];
  row?: { name: string; keys: string[] }[];
}>;

const sqlTag = (node: TaggedTemplateExpression) => {
  const tag = mapUnwrapValue(node.tag);
  return isIdentifier(tag)
    ? tag.text === "sql"
    : isPropertyAccessExpression(tag) && tag.name.text === "sql";
};

/** Whether text is SQL a call runs, rather than some other string a method named so is sent. */
const statement = (text: string) =>
  STATEMENT.test(text) ||
  (text.trimStart().startsWith(MAP_SQL_UNKNOWN) &&
    CLAUSE.test(text.replaceAll(MAP_SQL_UNKNOWN, " ")));

export class MapSqlSites {
  private readonly text: MapConstantText;
  private readonly rows: MapRowValues;
  constructor(private readonly project: Project | undefined) {
    this.text = new MapConstantText(project, MAX, MAP_SQL_UNKNOWN);
    this.rows = new MapRowValues(project);
  }

  /** The calls and sql`` templates of a file that run SQL, with its text and its parameters. */
  async file(file: SourceFile): Promise<ReadonlyMap<Node, MapSqlSite>> {
    const found: { site: Node; value: Node }[] = [];
    const visit = (node: Node) => {
      if (isCallExpression(node) && isPropertyAccessExpression(node.expression)) {
        const first = node.arguments[0];
        if (first && RUNS.has(node.expression.name.text)) found.push({ site: node, value: first });
      } else if (isTaggedTemplateExpression(node) && sqlTag(node)) {
        found.push({ site: node, value: node });
        // A template inside one is part of its text, not SQL of its own.
        return;
      }
      node.forEachChild((child) => {
        visit(child);
      });
    };
    visit(file);
    const sites = new Map<Node, MapSqlSite>();
    const given = new Map<Node, readonly Node[]>();
    for (const { site, value } of found) {
      const text = isTaggedTemplateExpression(value)
        ? await this.tagged(value)
        : await this.text.fold(value);
      if (text === undefined || !statement(text)) continue;
      const row = isCallExpression(site) ? await this.row(site) : undefined;
      sites.set(site, { text, ...(row?.length ? { row } : {}) });
      if (WRITES.test(text)) given.set(site, this.given(site));
    }
    return this.typed(sites, given);
  }

  // The properties allowing strings of the type a call declares for its rows, with their keys.
  private async row(call: CallExpression) {
    const declared = call.typeArguments?.[0];
    if (!this.project || !declared) return undefined;
    const type = await this.project.checker.getTypeFromTypeNode(declared);
    if (!type) return undefined;
    const properties = await this.project.checker.getPropertiesOfType(type);
    const keys = await this.rows.keys(properties, true);
    return properties.flatMap((property, index) => {
      const known = keys[index];
      return known ? [{ name: property.name, keys: known }] : [];
    });
  }

  // The values a site gives its parameters, in turn: the items of a call's array up to a spread,
  // or what an sql`` template sends.
  private given(site: Node): readonly Node[] {
    if (isTaggedTemplateExpression(site)) {
      const template = site.template;
      if (!isTemplateExpression(template)) return [];
      return template.templateSpans
        .map((span) => span.expression)
        .filter((expression) => {
          const value = mapUnwrapValue(expression);
          return !(isTaggedTemplateExpression(value) && sqlTag(value)) && !isCallExpression(value);
        });
    }
    const values = isCallExpression(site) ? site.arguments[1] : undefined;
    const array = values && mapUnwrapValue(values);
    if (!array || !isArrayLiteralExpression(array)) return [];
    const items: Node[] = [];
    for (const item of array.elements) {
      if (isSpreadElement(item)) break;
      items.push(item);
    }
    return items;
  }

  // The sites with the strings the compiler's types let each parameter given be.
  private async typed(
    sites: Map<Node, MapSqlSite>,
    given: ReadonlyMap<Node, readonly Node[]>,
  ): Promise<ReadonlyMap<Node, MapSqlSite>> {
    const nodes = [...given.values()].flat();
    if (!this.project || !nodes.length) return sites;
    const types = await this.project.checker.getTypeAtLocation(nodes);
    const values = await Promise.all(types.map(mapStringLiterals));
    let at = 0;
    for (const [site, items] of given) {
      const parameters = items.map(() => values[at++] ?? null);
      const found = sites.get(site);
      if (found && parameters.some((item) => item !== null))
        sites.set(site, { ...found, parameters });
    }
    return sites;
  }

  // An sql`` template's text: what it is given is sent as a parameter, but for an sql`` template,
  // which is part of the text, and a call, which may make an identifier or a fragment.
  private async tagged(node: TaggedTemplateExpression): Promise<string | undefined> {
    const template = node.template;
    if (isNoSubstitutionTemplateLiteral(template)) return template.text;
    if (!isTemplateExpression(template)) return undefined;
    let text = template.head.text;
    let parameter = 0;
    for (const span of template.templateSpans) {
      const value = mapUnwrapValue(span.expression);
      text +=
        isTaggedTemplateExpression(value) && sqlTag(value)
          ? ((await this.tagged(value)) ?? MAP_SQL_UNKNOWN)
          : isCallExpression(value)
            ? MAP_SQL_UNKNOWN
            : `$${++parameter}`;
      text += span.literal.text;
    }
    return text.length <= MAX ? text : undefined;
  }
}

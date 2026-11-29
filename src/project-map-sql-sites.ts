import {
  isCallExpression,
  isIdentifier,
  isNoSubstitutionTemplateLiteral,
  isPropertyAccessExpression,
  isTaggedTemplateExpression,
  isTemplateExpression,
  type Node,
  type SourceFile,
  type TaggedTemplateExpression,
} from "typescript/unstable/ast";
import type { Project } from "typescript/unstable/async";
import { MapConstantText, mapUnwrapValue } from "./project-map-constant-text";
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
  constructor(project: Project | undefined) {
    this.text = new MapConstantText(project, MAX, MAP_SQL_UNKNOWN);
  }

  /** The calls and sql`` templates of a file that run SQL, with its text. */
  async file(file: SourceFile): Promise<ReadonlyMap<Node, string>> {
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
    const sites = new Map<Node, string>();
    for (const { site, value } of found) {
      const text = isTaggedTemplateExpression(value)
        ? await this.tagged(value)
        : await this.text.fold(value);
      if (text !== undefined && statement(text)) sites.set(site, text);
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

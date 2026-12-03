// Reading Swift source text where the compiler's AST dump leaves a position out: the dump gives a
// node's range as the starts of its first and last tokens, and no position for a declaration's
// name. Offsets are UTF-8 bytes, as the compiler counts them.

const NEWLINE = 0x0a;
const isSpace = (c: number | undefined) =>
  c === 0x20 || c === 0x09 || c === NEWLINE || c === 0x0d || c === 0x0b || c === 0x0c;
const isDigit = (c: number | undefined) => c !== undefined && c >= 0x30 && c <= 0x39;
const isIdentifierStart = (c: number | undefined) =>
  c !== undefined &&
  ((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c >= 0x80);
const isIdentifierPart = (c: number | undefined) => isIdentifierStart(c) || isDigit(c);
const OPERATOR = new Set([..."/=-+!*%<>&|^~?."].map((c) => c.charCodeAt(0)));
const isOperator = (c: number | undefined) => c !== undefined && OPERATOR.has(c);

const QUOTE = 0x22;
const HASH = 0x23;
const BACKSLASH = 0x5c;
const BACKTICK = 0x60;

// The end of the comment starting at `at` (a line comment or a nested block comment), or `at`
// where none starts.
function commentEnd(text: Buffer, at: number): number {
  if (text[at] !== 0x2f) return at;
  if (text[at + 1] === 0x2f) {
    const end = text.indexOf(NEWLINE, at);
    return end < 0 ? text.length : end;
  }
  if (text[at + 1] !== 0x2a) return at;
  let depth = 0;
  for (let index = at; index < text.length - 1; index++) {
    if (text[index] === 0x2f && text[index + 1] === 0x2a) {
      depth++;
      index++;
    } else if (text[index] === 0x2a && text[index + 1] === 0x2f) {
      depth--;
      index++;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

/** The first offset from `at` that is not whitespace or a comment. */
export function skipTrivia(text: Buffer, at: number): number {
  let index = at;
  for (;;) {
    while (index < text.length && isSpace(text[index])) index++;
    const end = commentEnd(text, index);
    if (end === index) return index;
    index = end;
  }
}

// The end of a string literal starting at `at` (its opening hashes or quote): single-line,
// multi-line and raw strings, with interpolations that may hold strings of their own.
function stringEnd(text: Buffer, at: number): number {
  let index = at;
  let hashes = 0;
  while (text[index] === HASH) {
    hashes++;
    index++;
  }
  if (text[index] !== QUOTE) return at + 1;
  const multiline = text[index + 1] === QUOTE && text[index + 2] === QUOTE;
  index += multiline ? 3 : 1;
  const closes = (position: number) => {
    if (multiline) {
      if (text[position] !== QUOTE || text[position + 1] !== QUOTE || text[position + 2] !== QUOTE)
        return 0;
      position += 3;
    } else {
      if (text[position] !== QUOTE) return 0;
      position += 1;
    }
    for (let count = 0; count < hashes; count++) if (text[position + count] !== HASH) return 0;
    return position + hashes;
  };
  while (index < text.length) {
    const closed = closes(index);
    if (closed) return closed;
    if (text[index] === NEWLINE && !multiline) return index;
    if (text[index] === BACKSLASH) {
      let after = index + 1;
      let count = 0;
      while (count < hashes && text[after] === HASH) {
        count++;
        after++;
      }
      if (count === hashes) {
        if (text[after] === 0x28) {
          index = groupEnd(text, after);
          continue;
        }
        index = after + 1;
        continue;
      }
    }
    index++;
  }
  return text.length;
}

// The end of a bracketed group starting at `at` ((, [ or {), skipping strings and comments.
function groupEnd(text: Buffer, at: number): number {
  let depth = 0;
  let index = at;
  while (index < text.length) {
    const c = text[index];
    if (c === QUOTE || (c === HASH && (text[index + 1] === QUOTE || text[index + 1] === HASH))) {
      index = stringEnd(text, index);
      continue;
    }
    const comment = commentEnd(text, index);
    if (comment !== index) {
      index = comment;
      continue;
    }
    if (c === 0x28 || c === 0x5b || c === 0x7b) depth++;
    else if (c === 0x29 || c === 0x5d || c === 0x7d) {
      depth--;
      if (depth === 0) return index + 1;
    }
    index++;
  }
  return text.length;
}

function identifierEnd(text: Buffer, at: number): number {
  let index = at;
  while (index < text.length && isIdentifierPart(text[index])) index++;
  return index;
}

/** The end of the token starting at `at`: where the dump's range ends, its last token's end. */
export function tokenEnd(text: Buffer, at: number): number {
  const c = text[at];
  if (c === undefined) return text.length;
  if (c === QUOTE) return stringEnd(text, at);
  if (c === HASH) {
    let index = at;
    while (text[index] === HASH) index++;
    if (text[index] === QUOTE) return stringEnd(text, at);
    // #selector, #if, #expect: a pound keyword or macro name.
    return isIdentifierStart(text[at + 1]) ? identifierEnd(text, at + 1) : at + 1;
  }
  if (c === BACKTICK) {
    const close = text.indexOf(BACKTICK, at + 1);
    return close < 0 ? at + 1 : close + 1;
  }
  if (c === 0x24) return identifierEnd(text, at + 1);
  if (isIdentifierStart(c)) return identifierEnd(text, at);
  if (isDigit(c)) {
    let index = at;
    while (
      index < text.length &&
      (isIdentifierPart(text[index]) || (text[index] === 0x2e && isDigit(text[index + 1])))
    )
      index++;
    return index;
  }
  if (isOperator(c)) {
    // A dot before a name is member access; a run of dots and operator characters is one operator.
    if (c === 0x2e && !isOperator(text[at + 1])) return at + 1;
    let index = at;
    while (index < text.length && isOperator(text[index])) index++;
    return index;
  }
  return at + 1;
}

export type SwiftSpan = Readonly<{ start: number; end: number }>;

/**
 * The name a declaration gives after its keyword at `at` (func, class, struct, enum, protocol,
 * actor, typealias, associatedtype, case, macro): an identifier, a backquoted identifier without
 * its quotes, or an operator.
 */
export function nameAfterKeyword(text: Buffer, at: number): SwiftSpan | undefined {
  const start = skipTrivia(text, tokenEnd(text, at));
  const c = text[start];
  if (c === BACKTICK) {
    const close = text.indexOf(BACKTICK, start + 1);
    return close > start + 1 ? { start: start + 1, end: close } : undefined;
  }
  if (isIdentifierStart(c)) return { start, end: identifierEnd(text, start) };
  if (isOperator(c)) {
    let end = start;
    while (end < text.length && isOperator(text[end])) end++;
    return { start, end };
  }
  return undefined;
}

/** The identifier or keyword spelled at `at`, if one starts there. */
export function wordAt(text: Buffer, at: number): string | undefined {
  if (text[at] === BACKTICK) {
    const close = text.indexOf(BACKTICK, at + 1);
    return close > at + 1 ? text.toString("utf8", at + 1, close) : undefined;
  }
  if (!isIdentifierStart(text[at]) && text[at] !== 0x24) return undefined;
  const end = text[at] === 0x24 ? identifierEnd(text, at + 1) : identifierEnd(text, at);
  return text.toString("utf8", at, end);
}

/**
 * The documentation comment right above a declaration starting at `at`: a run of /// lines or a
 * documentation block comment, with nothing but whitespace between it and the declaration.
 */
export function docComment(text: Buffer, at: number): SwiftSpan | undefined {
  const lineStart = (index: number) => text.lastIndexOf(NEWLINE, index - 1) + 1;
  let index = at;
  while (index > 0 && (text[index - 1] === 0x20 || text[index - 1] === 0x09)) index--;
  if (index > 0 && text[index - 1] !== NEWLINE) return undefined;
  // Lines above: the declaration's own line starts at `index`.
  let start = -1;
  let end = -1;
  let line = index;
  while (line > 0) {
    const previous = lineStart(line - 1);
    const content = text.toString("utf8", previous, line - 1);
    const trimmed = content.trim();
    if (trimmed.startsWith("///")) {
      start = previous + content.indexOf("///");
      if (end < 0) end = line - 1;
      line = previous;
      continue;
    }
    if (start < 0 && trimmed.endsWith("*/")) {
      const close = previous + content.lastIndexOf("*/") + 2;
      const open = text.lastIndexOf("/**", close - 2);
      if (open < 0) return undefined;
      const before = text.toString("utf8", lineStart(open), open);
      return before.trim() ? undefined : { start: open, end: close };
    }
    break;
  }
  return start < 0 ? undefined : { start, end };
}

export type SwiftInheritance = Readonly<{ name: string; start: number; end: number }>;

/**
 * The entries of the inheritance clause after a type's name ending at `at` (class A<T>: B, P
 * where …): each entry's type name without generic arguments or attributes, as the last
 * component of a qualified name, and its span.
 */
export function inheritanceClause(text: Buffer, at: number): SwiftInheritance[] {
  let index = skipTrivia(text, at);
  if (text[index] === 0x3c) {
    // Generic parameters: <T: P, U>.
    let depth = 0;
    for (; index < text.length; index++) {
      if (text[index] === 0x3c) depth++;
      else if (text[index] === 0x3e && --depth === 0) break;
    }
    index = skipTrivia(text, index + 1);
  }
  if (text[index] !== 0x3a) return [];
  const entries: SwiftInheritance[] = [];
  let entryStart = skipTrivia(text, index + 1);
  let depth = 0;
  const close = (end: number) => {
    let last = end;
    while (last > entryStart && isSpace(text[last - 1])) last--;
    const raw = text.toString("utf8", entryStart, last);
    const name = raw
      .replace(/^(?:@\w+(?:\([^)]*\))?\s*|~|any\s+|some\s+)+/u, "")
      .replace(/<[\s\S]*$/u, "")
      .split(".")
      .pop()
      ?.trim();
    if (name && /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name))
      entries.push({ name, start: entryStart, end: last });
  };
  for (index = entryStart; index < text.length; index++) {
    const comment = commentEnd(text, index);
    if (comment !== index) {
      index = comment - 1;
      continue;
    }
    const c = text[index];
    if (c === 0x3c || c === 0x28 || c === 0x5b) depth++;
    else if (c === 0x3e || c === 0x29 || c === 0x5d) depth--;
    else if (depth === 0 && c === 0x2c) {
      close(index);
      entryStart = skipTrivia(text, index + 1);
      index = entryStart - 1;
    } else if (
      depth === 0 &&
      (c === 0x7b ||
        (wordAt(text, index) === "where" && !isIdentifierPart(text[index - 1] ?? 0x20)))
    ) {
      close(index);
      return entries;
    }
  }
  return entries;
}

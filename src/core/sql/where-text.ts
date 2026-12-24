// A WHERE condition as people type it above a table (V18.1), turned into the SQL the server
// takes: `where deletedAt = 0;` with a stray keyword, names in the wrong case, values without
// quotes. Only what the server would refuse, or read as something nobody means, is changed;
// a text with a query of its own inside is left to its author.

import type { DriverId } from '../../shared/connection';
import { unquoteIdentifier } from './identifiers';
import { isTrivia, syntaxOf, textOf, tokenize } from './tokenizer';

export interface WhereNames {
  /** The table's columns; with none known only the wrapping is cleaned. */
  readonly columns: readonly string[];
  readonly quote: (name: string) => string;
  /** A typed value as a literal; `column` is the one it is compared with, when it is known. */
  readonly literal: (text: string, column: string | undefined) => string;
}

/** Words that build a condition; a column called so is meant only where a name must stand. */
const STRUCTURE = new Set(
  (
    'ALL AND ANY AS BETWEEN CASE COLLATE DISTINCT DIV ELSE END ESCAPE EXISTS FALSE FROM GLOB ILIKE ' +
    'IN INTERVAL IS ISNULL LIKE MATCH MOD NOT NOTNULL NULL OR REGEXP RLIKE SIMILAR SOME THEN TO ' +
    'TRUE WHEN XOR'
  ).split(' '),
);

/** Words with a value of their own, so they are not a text somebody forgot to quote. */
const VALUES = new Set(
  (
    'ARRAY BINARY CAST CTID CURRENT_CATALOG CURRENT_DATE CURRENT_ROLE CURRENT_SCHEMA CURRENT_TIME ' +
    'CURRENT_TIMESTAMP CURRENT_USER DATE DEFAULT LEVEL LOCALTIME LOCALTIMESTAMP OID ROW ROWID ' +
    'ROWNUM SESSION_USER SYSDATE SYSTEM_USER SYSTIMESTAMP TABLEOID TIME TIMESTAMP TOKEN UID ' +
    'UNKNOWN USER UTC_DATE UTC_TIME UTC_TIMESTAMP XMAX XMIN _ROWID_'
  ).split(' '),
);

/** Operators written as words that a value follows. */
const MATCHERS = new Set(['LIKE', 'ILIKE', 'RLIKE', 'REGEXP', 'GLOB']);

/** `2026-12-01`, with a time or without: bare, the server reads it as 2026 minus 12 minus 1. */
const BARE_DATE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?(?![\w.:-])/u;

/** The condition without a leading `WHERE` or `AND` and without `;` at its end. */
function unwrap(text: string, driver: DriverId): string {
  const tokens = tokenize(text, syntaxOf(driver)).filter((token) => !isTrivia(token));
  let from = 0;
  let to = text.length;
  for (let last = tokens.at(-1); last !== undefined; last = tokens.at(-1)) {
    if (textOf(text, last) !== ';') {
      break;
    }
    to = last.start;
    tokens.pop();
  }
  for (const word of ['WHERE', 'AND']) {
    const [first] = tokens;
    if (first?.kind === 'word' && textOf(text, first).toUpperCase() === word) {
      from = first.end;
      tokens.shift();
    }
  }
  return text.slice(from, to).trim();
}

/** What the user typed as a condition the server understands; empty when there is none. */
export function tidyWhere(text: string, driver: DriverId, names: WhereNames): string {
  const where = unwrap(text, driver);
  const syntax = syntaxOf(driver);
  if (names.columns.length === 0 || syntax.cypher === true || syntax.logql === true) {
    return where;
  }
  const tokens = tokenize(where, syntax).filter((token) => !isTrivia(token));
  const at = (index: number): string => {
    const token = tokens[index];
    return token === undefined ? '' : textOf(where, token);
  };
  /** The word in capitals; empty for anything that is not a word. */
  const word = (index: number): string =>
    tokens[index]?.kind === 'word' ? at(index).toUpperCase() : '';
  if (tokens.some((_, index) => word(index) === 'SELECT')) {
    return where;
  }
  const exact = new Set(names.columns);
  const loose = new Map<string, string | undefined>();
  for (const name of names.columns) {
    const key = name.toLowerCase();
    // Two columns that differ only in case: neither is meant by a third spelling.
    loose.set(key, loose.has(key) ? undefined : name);
  }
  const columnOf = (name: string): string | undefined =>
    exact.has(name) ? name : loose.get(name.toLowerCase());

  /** Where the parenthesis at hand was opened: `IN (` holds values. */
  const lists: boolean[] = [];
  let between = false;
  let column: string | undefined;
  let result = '';
  let copied = 0;
  const replace = (start: number, end: number, by: string): void => {
    result += where.slice(copied, start) + by;
    copied = end;
  };
  const touches = (index: number): boolean => tokens[index]?.start === tokens[index - 1]?.end;

  /** True when what stands at `index` is compared with something: a value belongs there. */
  const isValuePlace = (index: number, pendingBetween: boolean): boolean => {
    const before = at(index - 1);
    if (before === '=' || before === '<') {
      return true;
    }
    if (before === '>') {
      // `->` and `->>` reach into JSON; what follows is a key.
      return !['-', '>'].includes(touches(index - 1) ? at(index - 2) : '');
    }
    if (MATCHERS.has(word(index - 1)) || word(index - 1) === 'BETWEEN') {
      return true;
    }
    if (word(index - 1) === 'AND') {
      return pendingBetween;
    }
    return lists.at(-1) === true && (before === '(' || before === ',');
  };

  for (const [index, token] of tokens.entries()) {
    if (token.start < copied) {
      continue;
    }
    const text = at(index);
    const upper = word(index);
    const before = at(index - 1);
    const after = at(index + 1);
    const isValue = isValuePlace(index, between);
    if (word(index - 1) === 'AND') {
      between = false;
    }
    if (text === '(') {
      lists.push(word(index - 1) === 'IN');
      continue;
    }
    if (text === ')') {
      lists.pop();
      continue;
    }
    if (
      text === '=' &&
      before === '=' &&
      touches(index) &&
      !'<>!='.includes(at(index - 2) || ' ')
    ) {
      // `==` is how programmers write `=`; most servers do not.
      replace(token.start, token.end, '');
      continue;
    }
    if (upper === 'BETWEEN') {
      between = true;
      continue;
    }
    if (text === '`' && !syntax.backtickIdentifiers) {
      // Backticks name a column in any database here: the hints write odd names so.
      const close = tokens.findIndex(
        (other, later) => later > index && textOf(where, other) === '`',
      );
      const name = close === -1 ? undefined : where.slice(token.end, tokens[close]?.start);
      if (name !== undefined && exact.has(name)) {
        replace(token.start, tokens[close]?.end ?? token.end, names.quote(name));
        column = name;
      }
      continue;
    }
    if (token.kind === 'quoted-identifier') {
      const name = unquoteIdentifier(text);
      if (exact.has(name) || before === '.' || after === '.' || token.unterminated === true) {
        column = isValue ? column : name;
      } else if (isValue && text.startsWith('"')) {
        // `status = "new"`: a value in the quotes of another language.
        replace(token.start, token.end, names.literal(name, column));
      } else {
        const meant = loose.get(name.toLowerCase());
        if (meant !== undefined) {
          replace(token.start, token.end, names.quote(meant));
          column = meant;
        }
      }
      continue;
    }
    if (token.kind === 'number' && isValue) {
      const date = BARE_DATE.exec(where.slice(token.start))?.[0];
      if (date !== undefined) {
        replace(token.start, token.start + date.length, names.literal(date, column));
      }
      continue;
    }
    if (token.kind !== 'word' || after === '(' || after === '.') {
      continue;
    }
    if (STRUCTURE.has(upper)) {
      const opens = index === 0 || before === '(' || ['AND', 'OR', 'NOT'].includes(word(index - 1));
      const compared =
        ['=', '<', '>', '!'].includes(after) ||
        ['IS', 'IN', 'LIKE', 'ILIKE', 'BETWEEN'].includes(word(index + 1));
      if (!opens || !compared || upper === 'NOT' || !exact.has(text)) {
        continue;
      }
    }
    const previous = tokens[index - 1];
    const follows = tokens[index + 1];
    const meant = columnOf(text);
    if (meant !== undefined) {
      const isType =
        // `date '2026-01-01'`, `x::text`, `CAST(x AS text)`, `INTERVAL '1' day`, `year FROM x`.
        follows?.kind === 'string' ||
        before === ':' ||
        previous?.kind === 'number' ||
        previous?.kind === 'string' ||
        ['AS', 'COLLATE', 'INTERVAL'].includes(word(index - 1)) ||
        word(index + 1) === 'FROM';
      if (!isType) {
        replace(token.start, token.end, names.quote(meant));
        column = isValue ? column : meant;
      }
      continue;
    }
    if (isValue && !VALUES.has(upper) && follows?.kind !== 'string' && before !== '.') {
      // No such column: the word is a text whose quotes were left out.
      replace(token.start, token.end, names.literal(text, column));
    }
  }
  return result + where.slice(copied);
}

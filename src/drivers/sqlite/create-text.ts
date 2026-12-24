// What only the CREATE text of a SQLite table or index says (V17.4): the collation of a
// column, whether a foreign key waits for the end of the transaction, the condition of a
// partial index. The pragmas leave them out, and a rebuild that did not know them would
// lose them.

import { unquote } from '../../core/sql/completion-context';
import { isTrivia, syntaxOf, textOf, tokenize, type Token } from '../../core/sql/tokenizer';
import { quoteTable } from './quote';

// `[name]` quotes an identifier in SQLite too; the scanner of the dialect leaves it out.
export const SQLITE_TEXT_SYNTAX = { ...syntaxOf('sqlite'), bracketIdentifiers: true };

/** The words an item of the column list starts with when it is not a column. */
const TABLE_CONSTRAINTS = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);

export interface CreateFacts {
  /** Collations by lower-cased column name, as written. */
  readonly collations: ReadonlyMap<string, string>;
  /** One per foreign key, in the order they are written: true for INITIALLY DEFERRED. */
  readonly deferredKeys: readonly boolean[];
}

export function readCreateText(sql: string): CreateFacts {
  const tokens = tokenize(sql, SQLITE_TEXT_SYNTAX).filter((token) => !isTrivia(token));
  const word = (token: Token | undefined): string =>
    token?.kind === 'word' ? textOf(sql, token).toUpperCase() : '';
  const collations = new Map<string, string>();
  const deferredKeys: boolean[] = [];
  let depth = 0;
  let column: string | undefined;
  let itemStarts = false;
  for (const [at, token] of tokens.entries()) {
    const char = token.kind === 'punctuation' ? textOf(sql, token) : '';
    if (char === '(' || char === ')') {
      depth += char === '(' ? 1 : -1;
      if (depth === 0) {
        break;
      }
      itemStarts = char === '(' && depth === 1;
      continue;
    }
    if (depth !== 1) {
      continue;
    }
    if (char === ',') {
      itemStarts = true;
      continue;
    }
    if (itemStarts) {
      itemStarts = false;
      column = TABLE_CONSTRAINTS.has(word(token))
        ? undefined
        : unquote(textOf(sql, token)).toLowerCase();
      continue;
    }
    const next = tokens[at + 1];
    if (word(token) === 'COLLATE' && column !== undefined && next !== undefined) {
      collations.set(column, unquote(textOf(sql, next)));
    } else if (word(token) === 'REFERENCES') {
      deferredKeys.push(false);
    } else if (
      word(token) === 'INITIALLY' &&
      word(next) === 'DEFERRED' &&
      word(tokens[at - 1]) === 'DEFERRABLE' &&
      word(tokens[at - 2]) !== 'NOT' &&
      deferredKeys.length > 0
    ) {
      deferredKeys[deferredKeys.length - 1] = true;
    }
  }
  return { collations, deferredKeys };
}

/** The condition of a partial index, from its CREATE text: what follows WHERE after the columns. */
export function indexCondition(sql: string): string | undefined {
  let depth = 0;
  let listed = false;
  for (const token of tokenize(sql, SQLITE_TEXT_SYNTAX)) {
    const text = textOf(sql, token);
    if (token.kind === 'punctuation') {
      depth += text === '(' ? 1 : text === ')' ? -1 : 0;
      listed ||= text === ')' && depth === 0;
    } else if (listed && token.kind === 'word' && text.toUpperCase() === 'WHERE') {
      const condition = sql
        .slice(token.end)
        .replace(/[\s;]+$/u, '')
        .trimStart();
      return condition === '' ? undefined : condition;
    }
  }
  return undefined;
}

const LITERAL =
  /^(?:[+-]?\s*(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[+-]?\s*0x[\da-f]+|x?'(?:[^']|'')*'|"(?:[^"]|"")*"|[a-z_]\w*)$/iu;

/**
 * A default the way CREATE TABLE takes it: an expression needs parentheses, and the
 * catalog reports it without them (`datetime('now')`).
 */
export function sqliteDefault(expression: string): string {
  const text = expression.trim();
  return LITERAL.test(text) || wrapsWhole(text) ? text : `(${text})`;
}

/** True when the first parenthesis closes at the very end: `(a)` yes, `(a) AND (b)` no. */
export function wrapsWhole(text: string): boolean {
  if (!text.startsWith('(')) {
    return false;
  }
  const tokens = tokenize(text, SQLITE_TEXT_SYNTAX).filter((token) => !isTrivia(token));
  let depth = 0;
  for (const token of tokens) {
    const char = token.kind === 'punctuation' ? textOf(text, token) : '';
    depth += char === '(' ? 1 : char === ')' ? -1 : 0;
    if (depth === 0) {
      return token.end === text.length;
    }
  }
  return false;
}

/**
 * Carries the counter of AUTOINCREMENT over to the copy of a rebuild. The copy counts
 * from its highest row, so the numbers of deleted rows would be given out again. Runs
 * before the old table goes, which takes its counter along.
 */
export function carrySequence(from: string, to: string, database?: string): string[] {
  const text = (name: string): string => `'${name.replaceAll("'", "''")}'`;
  // Every attached file counts in a table of its own.
  const counters = quoteTable({
    ...(database === undefined ? {} : { database }),
    name: 'sqlite_sequence',
  });
  return [
    `DELETE FROM ${counters} WHERE name = ${text(to)}`,
    `INSERT INTO ${counters} (name, seq) SELECT ${text(to)}, seq FROM ${counters} WHERE name = ${text(from)}`,
  ];
}

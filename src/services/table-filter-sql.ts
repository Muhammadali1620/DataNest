// Turns a table filter and a sort into SQL text. Column names are quoted by the
// dialect and values become dialect literals, so user text never lands in a
// statement unescaped. The one exception is the hand-written WHERE: it is the
// user's own SQL on the user's own connection, so it is checked only for being a
// single expression (no `;`) and tidied (`where-text.ts`: the case of names, forgotten
// quotes), nothing more.

import { DbError } from '../core/errors';
import { syntaxOf, tokenize } from '../core/sql/tokenizer';
import { tidyWhere } from '../core/sql/where-text';
import type { Dialect } from '../drivers/driver';
import type { DriverId } from '../shared/connection';
import {
  type FilterCondition,
  type FilterOperator,
  isEmptyFilter,
  needsValue,
  type TableFilter,
} from '../shared/table-filter';
import { msg } from '../core/user-message';

const COMPARISONS: Partial<Record<FilterOperator, string>> = {
  eq: '=',
  ne: '<>',
  lt: '<',
  le: '<=',
  gt: '>',
  ge: '>=',
};

/** Escapes LIKE wildcards in user text, using `!` (the dialects' ESCAPE character). */
export function escapeLike(text: string): string {
  return text.replace(/[!%_]/g, (char) => `!${char}`);
}

/** Column types by name: for values written by type, and for the names in a typed WHERE. */
export type ColumnTypes = ReadonlyMap<string, string>;

/** A typed value as the dialect compares it with this column. */
function literalFor(
  dialect: Dialect,
  value: string,
  column: string | undefined,
  types: ColumnTypes | undefined,
): string {
  return dialect.comparisonLiteral === undefined
    ? dialect.literal(value)
    : dialect.comparisonLiteral(value, column === undefined ? undefined : types?.get(column));
}

function conditionSql(
  dialect: Dialect,
  condition: FilterCondition,
  types: ColumnTypes | undefined,
): string {
  const column = dialect.quoteIdentifier(condition.column);
  const value = condition.value ?? '';
  const operator = condition.operator;
  if (!needsValue(operator)) {
    return `${column} ${operator === 'isNull' ? 'IS NULL' : 'IS NOT NULL'}`;
  }
  const comparison = COMPARISONS[operator];
  if (comparison !== undefined) {
    return `${column} ${comparison} ${literalFor(dialect, value, condition.column, types)}`;
  }
  const escaped = escapeLike(value);
  const pattern =
    operator === 'startsWith'
      ? `${escaped}%`
      : operator === 'endsWith'
        ? `%${escaped}`
        : `%${escaped}%`;
  const like = dialect.likeText(column, dialect.literal(pattern));
  return operator === 'notContains' ? `NOT (${like})` : like;
}

/** Throws a DbError for a hand-written WHERE that is not one plain expression. */
function checkWhere(where: string, driver: DriverId): void {
  const tokens = tokenize(where, syntaxOf(driver));
  for (const token of tokens) {
    if (token.unterminated === true) {
      throw new DbError('syntax', msg('The WHERE text has an unclosed quote or comment.'));
    }
    if (token.kind === 'punctuation' && where.slice(token.start, token.end) === ';') {
      throw new DbError('syntax', msg('The WHERE text must be a single condition, without ";".'));
    }
  }
}

/**
 * The condition text after `WHERE`, or undefined when the filter is empty. The
 * hand-written part sits on its own lines inside parentheses, so a `--` comment in
 * it cannot swallow the closing one.
 */
export function buildWhere(
  dialect: Dialect,
  driver: DriverId,
  filter: TableFilter | undefined,
  types?: ColumnTypes,
): string | undefined {
  if (filter === undefined || isEmptyFilter(filter)) {
    return undefined;
  }
  // OR starts a new group; inside a group the conditions are ANDed, as SQL reads them.
  const groups: string[][] = [];
  filter.conditions.forEach((condition, index) => {
    const sql = conditionSql(dialect, condition, types);
    const last = groups.at(-1);
    if (last === undefined || (index > 0 && condition.join === 'or')) {
      groups.push([sql]);
    } else {
      last.push(sql);
    }
  });
  const alternatives =
    groups.length > 1
      ? [
          `(${groups.map((group) => (group.length > 1 ? `(${group.join(' AND ')})` : group[0])).join(' OR ')})`,
        ]
      : (groups[0] ?? []);
  const where = tidyWhere(filter.where ?? '', driver, {
    columns: [...(types?.keys() ?? [])],
    quote: (name) => dialect.quoteIdentifier(name),
    literal: (value, column) => literalFor(dialect, value, column, types),
  });
  if (where !== '') {
    checkWhere(where, driver);
    // CQL has no parentheses around conditions: the text goes in as it is, and the line break
    // after it keeps a `--` comment of its own from reaching what follows.
    alternatives.push(driver === 'cassandra' ? `${where}\n` : `(\n${where}\n)`);
  }
  // A typed WHERE may come out empty (`;`, or the word itself while it is being typed).
  return alternatives.length === 0 ? undefined : alternatives.join(' AND ');
}

export interface TableSort {
  readonly column: string;
  readonly direction: 'asc' | 'desc';
}

export function buildOrderBy(dialect: Dialect, sort: TableSort | undefined): string | undefined {
  return sort === undefined
    ? undefined
    : `${dialect.quoteIdentifier(sort.column)} ${sort.direction === 'asc' ? 'ASC' : 'DESC'}`;
}

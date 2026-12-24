// Replacing a view, routine or trigger in SQL Server, inside one transaction: DDL is
// transactional here, so a failure leaves the old object as it was. The object is altered,
// not dropped: a drop takes along every permission granted on it and the triggers of a view.

import { DbError } from '../../core/errors';
import type { ObjectRef } from '../../core/model/objects';
import { unquoteIdentifier } from '../../core/sql/identifiers';
import { isTrivia, syntaxOf, textOf, tokenize, type Token } from '../../core/sql/tokenizer';
import type { ReplacePlan } from '../driver';
import { quoteIdentifier, quoteTable } from './quote';
import { msg } from '../../core/user-message';

const KIND_WORDS: Readonly<Record<string, ObjectRef['kind']>> = {
  VIEW: 'view',
  FUNCTION: 'function',
  PROCEDURE: 'procedure',
  PROC: 'procedure',
  TRIGGER: 'trigger',
};

/** `CREATE [OR ALTER] VIEW [schema.]name` or `ALTER …`, as the text writes it. */
interface Head {
  readonly verb: 'create' | 'create-or-alter' | 'alter';
  readonly kind: ObjectRef['kind'];
  /** Offset just past the word CREATE or ALTER. */
  readonly verbEnd: number;
  /** Offset of the name, its schema included. */
  readonly nameStart: number;
  readonly schema?: string;
  readonly name: string;
  /** The code after the name. */
  readonly rest: readonly Token[];
}

function isName(token: Token | undefined): token is Token {
  return token?.kind === 'word' || token?.kind === 'quoted-identifier';
}

function headOf(sql: string): Head | undefined {
  const tokens = tokenize(sql, syntaxOf('mssql')).filter((token) => !isTrivia(token));
  const word = (index: number): string => {
    const token = tokens[index];
    return token?.kind === 'word' ? textOf(sql, token).toUpperCase() : '';
  };
  const first = tokens[0];
  if (first === undefined || (word(0) !== 'CREATE' && word(0) !== 'ALTER')) {
    return undefined;
  }
  const orAlter = word(0) === 'CREATE' && word(1) === 'OR' && word(2) === 'ALTER';
  let at = orAlter ? 3 : 1;
  const kind = KIND_WORDS[word(at)];
  at += 1;
  const start = tokens[at];
  if (kind === undefined || !isName(start)) {
    return undefined;
  }
  let name = start;
  let schema: string | undefined;
  const dot = tokens[at + 1];
  const second = tokens[at + 2];
  if (dot !== undefined && textOf(sql, dot) === '.' && isName(second)) {
    schema = unquoteIdentifier(textOf(sql, start));
    name = second;
    at += 2;
  }
  return {
    verb: word(0) === 'ALTER' ? 'alter' : orAlter ? 'create-or-alter' : 'create',
    kind,
    verbEnd: first.end,
    nameStart: start.start,
    ...(schema === undefined ? {} : { schema }),
    name: unquoteIdentifier(textOf(sql, name)),
    rest: tokens.slice(at + 1),
  };
}

/** Names compare without case, as they do under the usual collations. */
function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * What a function returns: a value, a query, or a table it fills. SQL Server refuses to
 * alter one kind into another.
 */
function functionShape(sql: string, head: Head): 'scalar' | 'inline' | 'table' {
  const words = head.rest.map((token) => textOf(sql, token).toUpperCase());
  let depth = 0;
  for (const [index, word] of words.entries()) {
    depth += word === '(' ? 1 : word === ')' ? -1 : 0;
    if (depth === 0 && word === 'RETURNS') {
      if (words[index + 1] === 'TABLE') {
        return 'inline';
      }
      // `RETURNS @rows TABLE (…)`: the name of the variable is a sign and a word.
      return words[index + 1] === '@' && words[index + 3] === 'TABLE' ? 'table' : 'scalar';
    }
  }
  return 'scalar';
}

/**
 * The statement with `CREATE` made `CREATE OR ALTER`, or undefined when altering would not
 * do what the text says: it creates something under another name, or a function of another
 * kind. A trigger is always made anew: it holds no permissions, and may move to another
 * table, which altering refuses.
 */
function altered(object: ObjectRef, sql: string, original: readonly string[]): string | undefined {
  const head = headOf(sql);
  if (head?.kind !== object.kind) {
    return undefined;
  }
  if (head.verb !== 'create') {
    return sql;
  }
  if (
    object.kind === 'trigger' ||
    !sameName(head.name, object.name) ||
    (head.schema !== undefined &&
      object.schema !== undefined &&
      !sameName(head.schema, object.schema))
  ) {
    return undefined;
  }
  if (object.kind === 'function') {
    const before = original[0] === undefined ? undefined : headOf(original[0]);
    if (
      before !== undefined &&
      functionShape(original[0] ?? '', before) !== functionShape(sql, head)
    ) {
      return undefined;
    }
  }
  // A bare name means the schema of whoever runs the text, not the one the object is in.
  const schema =
    head.schema === undefined && object.schema !== undefined
      ? `${quoteIdentifier(object.schema)}.`
      : '';
  return `${sql.slice(0, head.verbEnd)} OR ALTER${sql.slice(head.verbEnd, head.nameStart)}${schema}${sql.slice(head.nameStart)}`;
}

export function mssqlReplaceObject(
  object: ObjectRef,
  statements: readonly string[],
  original: readonly string[] = [],
): ReplacePlan {
  switch (object.kind) {
    case 'view':
    case 'function':
    case 'procedure':
    case 'trigger':
      break;
    case 'table':
    case 'sequence':
    case 'event':
      throw new DbError('unsupported', msg('A {0} is not edited as a definition', object.kind));
  }
  const changed = statements.map((sql) => altered(object, sql, original));
  // The text may hold other statements beside the one that makes the object.
  const alters = changed.some((sql) => sql !== undefined);
  const drop = `DROP ${object.kind.toUpperCase()} IF EXISTS ${quoteTable(object)}`;
  return {
    check: [],
    statements: [
      'BEGIN TRANSACTION',
      ...(alters ? statements.map((sql, index) => changed[index] ?? sql) : [drop, ...statements]),
      'COMMIT TRANSACTION',
    ],
    recovery: ['IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION'],
  };
}

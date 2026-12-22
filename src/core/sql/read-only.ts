// Telling statements that only read from those that may change the database, for
// production connections (confirm every change) and read-only ones (refuse it). It
// reads tokens, so words inside strings and comments never count. Anything it does
// not know is a change: asking once too often is cheap, letting a write through on
// production is not. A function with side effects inside a SELECT cannot be seen
// here; on read-only connections the server itself refuses those (V4.6).

import { isTrivia, syntaxOf, textOf, tokenize, type SqlSyntax } from './tokenizer';

interface Word {
  readonly text: string;
  readonly depth: number;
  /** An opening parenthesis follows, as after the name of a function. */
  called: boolean;
}

interface Scan {
  readonly words: readonly Word[];
  /** Punctuation outside parentheses, e.g. `=` in `PRAGMA x = 1`. */
  readonly topPunctuation: readonly string[];
  readonly hasParentheses: boolean;
}

function scan(sql: string, syntax: SqlSyntax): Scan {
  const words: Word[] = [];
  const topPunctuation: string[] = [];
  let depth = 0;
  let hasParentheses = false;
  let previous: Word | undefined;
  for (const token of tokenize(sql, syntax)) {
    if (isTrivia(token)) {
      continue;
    }
    const text = textOf(sql, token);
    if (text === '(' && previous !== undefined) {
      previous.called = true;
    }
    previous = undefined;
    if (token.kind === 'punctuation') {
      if (text === '(') {
        depth += 1;
        hasParentheses = true;
      } else if (text === ')') {
        depth = Math.max(0, depth - 1);
      } else if (depth === 0) {
        topPunctuation.push(text);
      }
    } else if (token.kind === 'word') {
      previous = { text: text.toUpperCase(), depth, called: false };
      words.push(previous);
    }
  }
  return { words, topPunctuation, hasParentheses };
}

/** Verbs that start the statement proper after WITH or EXPLAIN. */
const MAIN_VERBS = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'REPLACE',
  'VALUES',
  'TABLE',
  'CREATE',
  'COPY',
]);

/** Verbs that write wherever they appear, e.g. in a data-modifying CTE of PostgreSQL. */
const WRITE_VERBS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'REPLACE']);

/**
 * True for a verb that writes here. REPLACE() and INSERT() are also functions of text, and
 * SQL Server names a way to join MERGE JOIN.
 */
function writes(words: readonly Word[], index: number): boolean {
  const word = words[index];
  if (word === undefined || !WRITE_VERBS.has(word.text)) {
    return false;
  }
  if (word.called && (word.text === 'REPLACE' || word.text === 'INSERT')) {
    return false;
  }
  return !(word.text === 'MERGE' && words[index + 1]?.text === 'JOIN');
}

function writesAnywhere(words: readonly Word[]): boolean {
  return words.some((_, index) => writes(words, index));
}

/**
 * Words that start a changing statement in T-SQL, where the next statement needs no `;`
 * before it: `SELECT 1 DROP TABLE t` is two of them. All are reserved, so none can be the
 * name of a column.
 */
const TSQL_CHANGES = new Set([
  'ALTER',
  'BACKUP',
  'CHECKPOINT',
  'CREATE',
  'DBCC',
  'DENY',
  'DROP',
  'EXEC',
  'EXECUTE',
  'GRANT',
  'KILL',
  'RECONFIGURE',
  'RESTORE',
  'REVERT',
  'REVOKE',
  'SETUSER',
  'SHUTDOWN',
  'TRIGGER',
  'TRUNCATE',
  'UPDATETEXT',
  'WRITETEXT',
]);

/** Flux functions and packages that write points or alter a bucket. */
const FLUX_WRITES = new Set(['TO', 'WRITE', 'DELETE', 'POST']);

/** Session settings that would lift the read-only guard or reach past the session. */
const GUARDED_SETTINGS = new Set([
  'GLOBAL',
  'PERSIST',
  'PERSIST_ONLY',
  'TRANSACTION',
  'CHARACTERISTICS',
  'DEFAULT_TRANSACTION_READ_ONLY',
  'TRANSACTION_READ_ONLY',
  'TX_READ_ONLY',
  'SESSION_REPLICATION_ROLE',
  'QUERY_ONLY',
]);

/** SQLite pragmas that take an argument and still only read. */
const READ_PRAGMAS = new Set([
  'TABLE_INFO',
  'TABLE_XINFO',
  'TABLE_LIST',
  'INDEX_LIST',
  'INDEX_INFO',
  'INDEX_XINFO',
  'FOREIGN_KEY_LIST',
  'FOREIGN_KEY_CHECK',
  'INTEGRITY_CHECK',
  'QUICK_CHECK',
]);

/** SQLite pragmas without an argument that still do something. */
const ACTING_PRAGMAS = new Set([
  'OPTIMIZE',
  'SHRINK_MEMORY',
  'WAL_CHECKPOINT',
  'INCREMENTAL_VACUUM',
]);

/** A SELECT that writes a table or a file, or locks rows for a later write. */
function selectReads(words: readonly Word[], from: number): boolean {
  const own = words.slice(from);
  for (const [index, word] of own.entries()) {
    if (writes(own, index)) {
      return false;
    }
    if (word.text === 'INTO' && word.depth === (own[0]?.depth ?? 0)) {
      return false;
    }
    const next = own[index + 1]?.text;
    if (
      word.text === 'FOR' &&
      (next === 'UPDATE' || next === 'SHARE' || next === 'NO' || next === 'KEY')
    ) {
      return false;
    }
    if (word.text === 'LOCK' && next === 'IN') {
      return false;
    }
  }
  return true;
}

function mainVerbIndex(words: readonly Word[]): number {
  return words.findIndex(
    (word, index) => index > 0 && word.depth === 0 && MAIN_VERBS.has(word.text),
  );
}

/** What follows BEGIN when T-SQL starts a transaction rather than a block. */
const TSQL_TRANSACTION = new Set(['TRAN', 'TRANSACTION', 'DISTRIBUTED']);

/** Cypher words that write or administer wherever they appear in a statement. */
const CYPHER_WRITE_WORDS = new Set([
  'CREATE',
  'MERGE',
  'DELETE',
  'DETACH',
  'SET',
  'REMOVE',
  'DROP',
  'FOREACH',
  'LOAD',
  'ALTER',
  'GRANT',
  'DENY',
  'REVOKE',
  'RENAME',
  'START',
  'STOP',
  'TERMINATE',
  'DEALLOCATE',
  'REALLOCATE',
  'ENABLE',
  'INSERT',
  'DRYRUN',
]);

/** Procedures known to only read; any other CALL may write, and is treated so. */
const CYPHER_READ_PROCEDURES = [
  'DB.LABELS',
  'DB.RELATIONSHIPTYPES',
  'DB.PROPERTYKEYS',
  'DB.SCHEMA.',
  'DB.INDEXES',
  'DB.CONSTRAINTS',
  'DB.PING',
  'DB.INFO',
  'DB.STATS.RETRIEVE',
  'DBMS.COMPONENTS',
  'DBMS.PROCEDURES',
  'DBMS.FUNCTIONS',
  'DBMS.LISTCONFIG',
  'DBMS.SHOWCURRENTUSER',
  'DBMS.QUERYJMX',
];

/** Cypher: a statement reads unless a writing word or a procedure we do not know shows up. */
function cypherReads(words: readonly Word[]): boolean {
  const first = words[0]?.text ?? '';
  if (first === 'SHOW' || first === 'EXPLAIN') {
    return true;
  }
  for (const [index, word] of words.entries()) {
    if (CYPHER_WRITE_WORDS.has(word.text)) {
      return false;
    }
    if (word.text === 'CALL') {
      const next = words[index + 1];
      // `CALL { … }` runs a subquery: what is inside is scanned like the rest.
      if (next?.depth !== word.depth) {
        continue;
      }
      const name = words
        .slice(index + 1, index + 4)
        .map((part) => part.text)
        .join('.');
      if (!CYPHER_READ_PROCEDURES.some((known) => name === known || name.startsWith(known))) {
        return false;
      }
    }
  }
  return true;
}

/** True when running the statement can only read; false when it may change anything. */
export function isReadOnlyStatement(sql: string, syntax: SqlSyntax = syntaxOf()): boolean {
  if (syntax.logql) {
    // Loki's query API has no way to write: a stream selector, a pipeline and an aggregation read.
    return true;
  }
  const { words, topPunctuation, hasParentheses } = scan(sql, syntax);
  const first = words[0];
  if (first === undefined) {
    // Only comments or blanks: nothing runs.
    return true;
  }
  if (syntax.cypher) {
    // A table opened from the tree is a SELECT the session turns into Cypher.
    return first.text === 'SELECT' ? selectReads(words, 0) : cypherReads(words);
  }
  if (
    syntax.batchSeparator &&
    (writesAnywhere(words) || words.some((word) => TSQL_CHANGES.has(word.text)))
  ) {
    return false;
  }
  switch (first.text) {
    case 'SELECT':
      return selectReads(words, 0);
    case 'FROM':
    case 'IMPORT':
      // Flux (InfluxDB, V13.20) starts with from() or an import. It writes only through
      // to() (and the packages that wrap it), so any such word makes it a change.
      return !words.some((word) => FLUX_WRITES.has(word.text));
    // CONSISTENCY and LIST are cqlsh commands of Cassandra: the level of the next statements,
    // and the lists of roles.
    case 'VALUES':
    case 'TABLE':
    case 'SHOW':
    case 'DESCRIBE':
    case 'DESC':
    case 'USE':
    case 'CONSISTENCY':
    case 'LIST':
    case 'PRINT':
    case 'EXISTS':
      return true;
    case 'BEGIN':
      // A CQL batch holds INSERT, UPDATE and DELETE statements: it is a change, not a transaction.
      if (['BATCH', 'UNLOGGED', 'COUNTER'].includes(words[1]?.text ?? '')) {
        return false;
      }
      // In T-SQL a bare BEGIN opens a block of statements, which may write anything;
      // only BEGIN TRAN starts a transaction.
      // In PL/SQL it opens an anonymous block, which may do anything too.
      return (
        (!syntax.batchSeparator && !syntax.slashTerminator) ||
        (syntax.batchSeparator && TSQL_TRANSACTION.has(words[1]?.text ?? ''))
      );
    case 'SAVE':
      return words[1]?.text === 'TRAN' || words[1]?.text === 'TRANSACTION';
    case 'COMMIT':
    case 'END':
    case 'ROLLBACK':
    case 'SAVEPOINT':
    case 'RELEASE':
      return true;
    case 'START':
      // START TRANSACTION READ WRITE asks for the very thing read-only forbids.
      return !words.some((word) => word.text === 'WRITE');
    case 'WITH': {
      if (writesAnywhere(words)) {
        return false;
      }
      const verb = mainVerbIndex(words);
      const main = words[verb]?.text;
      return (
        (main === 'SELECT' || main === 'VALUES' || main === 'TABLE') && selectReads(words, verb)
      );
    }
    case 'EXPLAIN': {
      const verb = words.findIndex((word, index) => index > 0 && MAIN_VERBS.has(word.text));
      const analyzed = words
        .slice(1, verb === -1 ? words.length : verb)
        .some((word) => word.text === 'ANALYZE' || word.text === 'ANALYSE');
      // Without ANALYZE only the plan is made; with it the statement really runs.
      return (
        !analyzed ||
        (verb !== -1 &&
          !writesAnywhere(words.slice(verb)) &&
          !words.slice(verb).some((word) => word.text === 'CREATE'))
      );
    }
    case 'SET':
      return !words.some((word) => GUARDED_SETTINGS.has(word.text));
    case 'PRAGMA': {
      // `schema.pragma`: the name is the last word outside the argument.
      const pragma = words.filter((word) => word.depth === 0).at(-1)?.text ?? '';
      if (topPunctuation.includes('=')) {
        return false;
      }
      if (hasParentheses) {
        return READ_PRAGMAS.has(pragma);
      }
      return !ACTING_PRAGMAS.has(pragma);
    }
    default:
      return false;
  }
}

/** The statements of a run that may change something, in order. */
export function changingStatements<T extends { readonly text: string }>(
  statements: readonly T[],
  syntax: SqlSyntax = syntaxOf(),
): T[] {
  return statements.filter((statement) => !isReadOnlyStatement(statement.text, syntax));
}

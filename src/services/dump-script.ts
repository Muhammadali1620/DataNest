// Pieces of a dump script (V5.2) that need no server: how one statement is written,
// in which order views can be created, how rows become INSERT statements.

import { unquoteIdentifier } from '../core/sql/identifiers';
import { splitStatements } from '../core/sql/split';
import { isTrivia, scriptTerminator, syntaxOf, textOf, tokenize } from '../core/sql/tokenizer';
import type { DriverId } from '../shared/connection';

/** Used around MySQL bodies, as in an object's definition document (D41). */
export const BODY_DELIMITER = '//';

/**
 * One statement as script text. A MySQL routine or trigger has semicolons in its
 * body, so it is wrapped in DELIMITER lines, as the mysql client expects; in SQL
 * Server every statement is followed by GO.
 */
export function scriptStatement(sql: string, driver: DriverId): string {
  const text = sql.trim();
  const terminator = scriptTerminator(syntaxOf(driver));
  if (terminator !== undefined) {
    // Each statement on its own, ended the way sqlcmd (GO) and SQL*Plus (`/`) expect:
    // a T-SQL routine must start a batch, PL/SQL must end with its own semicolon.
    return `${text}\n${terminator}\n`;
  }
  if (driver === 'mysql' && splitStatements(text, driver).length > 1) {
    return `DELIMITER ${BODY_DELIMITER}\n${text}${BODY_DELIMITER}\nDELIMITER ;\n`;
  }
  return `${text};\n`;
}

/**
 * A generated INSERT as script text: ended by `;`, except in Oracle, where several
 * rows go in as a PL/SQL block, which SQL*Plus runs at the `/` after it.
 */
export function insertStatement(sql: string, driver: DriverId): string {
  return driver === 'oracle' ? scriptStatement(sql, driver) : `${sql.trim()};\n`;
}

/** A line of comment text; line breaks in names cannot end the comment early. */
export function commentLine(text: string): string {
  return `-- ${text.replace(/[\r\n]+/gu, ' ')}\n`;
}

/**
 * Names the SQL mentions, unquoted: words and quoted identifiers. Strings and
 * comments are skipped, so a view whose text merely says "orders" in a string does
 * not count as using a view named orders.
 */
export function mentionedNames(sql: string, driver: DriverId | undefined): Set<string> {
  const names = new Set<string>();
  for (const token of tokenize(sql, syntaxOf(driver))) {
    if (token.kind === 'word') {
      names.add(textOf(sql, token).toLowerCase());
    } else if (token.kind === 'quoted-identifier') {
      names.add(unquoteIdentifier(textOf(sql, token)).toLowerCase());
    }
  }
  return names;
}

/** Names the SQL calls, unquoted: the ones an opening parenthesis follows. */
export function calledNames(sql: string, driver: DriverId | undefined): Set<string> {
  const names = new Set<string>();
  const tokens = tokenize(sql, syntaxOf(driver)).filter((token) => !isTrivia(token));
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (next === undefined || textOf(sql, next) !== '(') {
      return;
    }
    if (token.kind === 'word') {
      names.add(textOf(sql, token).toLowerCase());
    } else if (token.kind === 'quoted-identifier') {
      names.add(unquoteIdentifier(textOf(sql, token)).toLowerCase());
    }
  });
  return names;
}

/** A view or a routine of a dump, with the statements that create it. */
export interface DumpPiece {
  readonly kind: 'view' | 'routine';
  readonly name: string;
  readonly statements: readonly string[];
}

export interface PieceOrder<T> {
  /** Routines that go before the tables. */
  readonly early: T[];
  /** Views and the other routines, once the tables are there. */
  readonly late: T[];
}

/**
 * Where each view and routine goes, so that what it needs is there already. Before the
 * tables go the routines their definitions call (a default, a check, a computed column) and
 * the ones that name no table or view; the rest follows the tables, each after what it
 * names. A body the server does not check when it creates the routine (a PostgreSQL string)
 * names nothing here.
 */
export function orderPieces<T extends DumpPiece>(
  pieces: readonly T[],
  tables: readonly { readonly name: string; readonly statements: readonly string[] }[],
  driver: DriverId,
): PieceOrder<T> {
  const byName = new Map<string, T[]>();
  for (const piece of pieces) {
    const key = piece.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), piece]);
  }
  const tableNames = new Set(tables.map((table) => table.name.toLowerCase()));
  const sqlOf = (statements: readonly string[]): string => statements.join(';\n');
  // Oracle calls a function without arguments by its bare name.
  const called = (sql: string): Set<string> =>
    driver === 'oracle' ? mentionedNames(sql, driver) : calledNames(sql, driver);
  const needs = new Map<T, T[]>();
  const usesTable = new Set<T>();
  for (const piece of pieces) {
    const sql = sqlOf(piece.statements);
    const mentioned = mentionedNames(sql, driver);
    const calls = called(sql);
    mentioned.delete(piece.name.toLowerCase());
    needs.set(
      piece,
      [...mentioned].flatMap((name) =>
        (byName.get(name) ?? []).filter((other) => other.kind === 'view' || calls.has(name)),
      ),
    );
    if ([...mentioned].some((name) => tableNames.has(name))) {
      usesTable.add(piece);
    }
  }

  const reached = (from: readonly T[]): Set<T> => {
    const seen = new Set<T>();
    const queue = [...from];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      if (!seen.has(next)) {
        seen.add(next);
        queue.push(...(needs.get(next) ?? []));
      }
    }
    return seen;
  };
  const calledByTables = new Set(tables.flatMap((table) => [...called(sqlOf(table.statements))]));
  const wanted = reached(
    pieces.filter(
      (piece) => piece.kind === 'routine' && calledByTables.has(piece.name.toLowerCase()),
    ),
  );
  const early = new Set(
    pieces.filter(
      (piece) =>
        piece.kind === 'routine' &&
        (wanted.has(piece) ||
          [...reached([piece])].every(
            (other) => other.kind === 'routine' && !usesTable.has(other),
          )),
    ),
  );

  const placed = new Set<T>();
  const visiting = new Set<T>();
  const order = (group: readonly T[]): T[] => {
    const members = new Set(group);
    const ordered: T[] = [];
    const place = (piece: T): void => {
      if (placed.has(piece) || visiting.has(piece) || !members.has(piece)) {
        return;
      }
      visiting.add(piece);
      for (const needed of needs.get(piece) ?? []) {
        place(needed);
      }
      visiting.delete(piece);
      placed.add(piece);
      ordered.push(piece);
    };
    group.forEach(place);
    return ordered;
  };
  return {
    early: order(pieces.filter((piece) => early.has(piece))),
    late: order(pieces.filter((piece) => !early.has(piece))),
  };
}

/** Views in an order they can be created in: each after the views it mentions. */
export function orderViews<T extends { readonly name: string; readonly sql: string }>(
  views: readonly T[],
  driver: DriverId,
): T[] {
  const pieces = views.map((view) => ({
    kind: 'view' as const,
    name: view.name,
    statements: [view.sql],
    view,
  }));
  return orderPieces(pieces, [], driver).late.map((piece) => piece.view);
}

/** At most this many rows go into one INSERT… */
export const INSERT_ROWS = 100;
/** …and at most about this many characters, so a server's packet limit is never near. */
export const INSERT_CHARS = 256 * 1024;

/** Collects `(…)` row lists and hands them out as INSERT-sized groups. */
export class RowBatcher {
  private rows: string[] = [];
  private chars = 0;

  /** Adds a row; returns a full group when this row completed one. */
  add(tuple: string): string[] | undefined {
    this.rows.push(tuple);
    this.chars += tuple.length;
    return this.rows.length >= INSERT_ROWS || this.chars >= INSERT_CHARS ? this.take() : undefined;
  }

  /** Whatever is left, possibly nothing. */
  take(): string[] {
    const rows = this.rows;
    this.rows = [];
    this.chars = 0;
    return rows;
  }
}

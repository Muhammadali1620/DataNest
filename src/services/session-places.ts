// Where a session has been taken since it was opened (`USE other`, `SET search_path`,
// temporary tables). The same SELECT names other tables after such a statement, so work
// that runs a statement again must know whether the session still stands where it stood.

import { isTrivia, syntaxOf, textOf, tokenize } from '../core/sql/tokenizer';
import type { DriverId } from '../shared/connection';

/** Statements that change what a name means for the rest of the session. */
const MOVES = new Set(['USE', 'SET', 'RESET', 'DISCARD', 'ATTACH', 'DETACH', 'EXEC', 'EXECUTE']);
/** Statements whose own SET is not the statement SET. */
const CHANGES = new Set(['UPDATE', 'MERGE', 'INSERT']);
/** What makes or takes away a table, temporary ones included. */
const MAKES = new Set(['CREATE', 'DROP', 'INTO']);
const TEMPORARY = new Set(['TEMP', 'TEMPORARY']);

/** True when names may mean other tables after the statement than before it. */
export function movesSession(sql: string, driver?: DriverId): boolean {
  const words: string[] = [];
  let hash = false;
  for (const token of tokenize(sql, syntaxOf(driver))) {
    if (isTrivia(token)) {
      continue;
    }
    const text = textOf(sql, token).toUpperCase();
    if (token.kind === 'word') {
      words.push(text);
    } else if (driver === 'mssql' && text.startsWith('#')) {
      // `#t` is a temporary table of SQL Server.
      hash = true;
    }
  }
  const [first, second] = words;
  if (first === undefined) {
    return false;
  }
  if ((hash || words.some((word) => TEMPORARY.has(word))) && words.some((w) => MAKES.has(w))) {
    return true;
  }
  if ((first === 'ALTER' && second === 'SESSION') || words.includes('SET_CONFIG')) {
    return true;
  }
  if (driver !== 'mssql') {
    return MOVES.has(first);
  }
  // A T-SQL batch holds statements one after another, with no `;` between them.
  const changes = words.some((word) => CHANGES.has(word));
  return words.some((word) => MOVES.has(word) && !(word === 'SET' && changes && first !== 'SET'));
}

/** Numbers the places sessions have been in: 0 is where a session opens. */
export class SessionPlaces {
  private readonly places = new WeakMap<object, number>();
  private next = 1;

  of(session: object): number {
    return this.places.get(session) ?? 0;
  }

  /** Called with every statement of the session, failed ones too: half of one may have run. */
  note(session: object, sql: string, driver?: DriverId): void {
    if (movesSession(sql, driver)) {
      this.places.set(session, this.next);
      this.next += 1;
    }
  }
}

// When the SQL line above a result asks for hints (V19.1): while a name or a keyword is being
// typed and right after a dot, as the editor does. What fits is decided by the host.

/** A word that does not begin with a digit, or a name whose quote is still open. */
const WORD = /(?:^|[^\p{L}\p{N}_$])(?:[\p{L}_$][\p{L}\p{N}_$]*|["`[][^"`\]]*)$/u;

/** True when what was just typed before the caret may be the start of a name. */
export function asksForHints(sql: string, caret: number): boolean {
  // Enough for any name; the line may hold a long statement.
  const before = sql.slice(Math.max(0, caret - 300), caret);
  return before.endsWith('.') || WORD.test(before);
}

/**
 * What is typed of the word the hints were given for, or undefined when the text before that
 * word is no longer the same.
 */
export function typedSince(
  askedFor: string,
  hints: { readonly from: number },
  sql: string,
  caret: number,
): string | undefined {
  if (caret < hints.from || !sql.startsWith(askedFor.slice(0, hints.from))) {
    return undefined;
  }
  const typed = sql.slice(hints.from, caret);
  return /^[\p{L}\p{N}_$]*$/u.test(typed) ? typed : undefined;
}

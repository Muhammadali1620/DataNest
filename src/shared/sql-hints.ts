// Which hints fit what is typed in the SQL line of a result (V19.1). Shared by the host, which
// picks them, and the page, which narrows the list at once while the host looks again.

/** The most hints one answer carries; typing one more letter brings the rest closer. */
export const MAX_SQL_HINTS = 100;

/** The longest text hints are given for; a dump pasted into the line is not read on every key. */
export const MAX_HINT_SQL_CHARS = 200_000;

/** How well a label fits, lower is better; undefined when it does not. */
function fit(label: string, typed: string): number | undefined {
  const name = label.toLowerCase();
  if (name.startsWith(typed)) {
    return name === typed ? 0 : 1;
  }
  const at = name.indexOf(typed);
  if (at > 0) {
    // `id` finds `customer_id` before `width`.
    return /[^\p{L}\p{N}]/u.test(name.charAt(at - 1)) ? 2 : 3;
  }
  // `crat` finds `created_at`, as in the editor; the first letter must be right.
  if (typed.length < 2 || !name.startsWith(typed.charAt(0))) {
    return undefined;
  }
  let from = 0;
  for (const letter of typed) {
    const found = name.indexOf(letter, from);
    if (found === -1) {
      return undefined;
    }
    from = found + 1;
  }
  return 4;
}

/** The items that fit what is typed in any case, best first; equal ones keep their order. */
export function fittingHints<T extends { readonly label: string }>(
  items: readonly T[],
  typed: string,
): T[] {
  const wanted = typed.toLowerCase();
  if (wanted === '') {
    return [...items];
  }
  return items
    .flatMap((item) => {
      const rank = fit(item.label, wanted);
      return rank === undefined ? [] : [{ item, rank }];
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

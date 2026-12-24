// Hints for the WHERE field (V18.1): what may stand where the caret is — a column, an
// operator, a value seen in that column, or AND and OR. Pure, so every rule is a unit test.
// The host fixes case and quotes (`where-text.ts`), so what is inserted stays readable.

export interface HintColumn {
  readonly name: string;
  readonly dataType?: string | undefined;
}

export type HintKind = 'column' | 'operator' | 'value' | 'keyword' | 'function';

export interface Hint {
  readonly kind: HintKind;
  readonly label: string;
  /** What is typed for the user; the caret goes where `caret` says, or to the end. */
  readonly insert: string;
  /** Characters from the end of `insert` the caret steps back, e.g. into `IN ()`. */
  readonly back?: number;
  /** A word beside the label: a column's type. */
  readonly detail?: string;
}

export interface Hints {
  /** What the chosen hint replaces. */
  readonly from: number;
  readonly to: number;
  readonly items: readonly Hint[];
  /** True when Enter takes the first item without being pointed at: a word is being typed. */
  readonly eager: boolean;
}

export const MAX_HINTS = 50;

const OPERATORS: readonly Hint[] = [
  { kind: 'operator', label: '=', insert: '= ' },
  { kind: 'operator', label: '!=', insert: '!= ' },
  { kind: 'operator', label: '>', insert: '> ' },
  { kind: 'operator', label: '<', insert: '< ' },
  { kind: 'operator', label: '>=', insert: '>= ' },
  { kind: 'operator', label: '<=', insert: '<= ' },
  { kind: 'operator', label: "LIKE '%…%'", insert: "LIKE '%%'", back: 2 },
  { kind: 'operator', label: "NOT LIKE '%…%'", insert: "NOT LIKE '%%'", back: 2 },
  { kind: 'operator', label: 'IN (…)', insert: 'IN ()', back: 1 },
  { kind: 'operator', label: 'NOT IN (…)', insert: 'NOT IN ()', back: 1 },
  { kind: 'operator', label: 'BETWEEN … AND …', insert: 'BETWEEN  AND ', back: 5 },
  { kind: 'operator', label: 'IS NULL', insert: 'IS NULL ' },
  { kind: 'operator', label: 'IS NOT NULL', insert: 'IS NOT NULL ' },
];

/** After `x NOT`: the operators that can be turned around. */
const NEGATED: readonly Hint[] = OPERATORS.filter((hint) =>
  /^(?:LIKE|IN|BETWEEN)/u.test(hint.label),
);

/** After `x IS`. */
const NULLS: readonly Hint[] = [
  { kind: 'keyword', label: 'NULL', insert: 'NULL ' },
  { kind: 'keyword', label: 'NOT NULL', insert: 'NOT NULL ' },
];

const JOINS: readonly Hint[] = [
  { kind: 'keyword', label: 'AND', insert: 'AND ' },
  { kind: 'keyword', label: 'OR', insert: 'OR ' },
];

const STARTERS: readonly Hint[] = [
  { kind: 'keyword', label: 'NOT', insert: 'NOT ' },
  { kind: 'function', label: 'LOWER(…)', insert: 'LOWER()', back: 1 },
  { kind: 'function', label: 'UPPER(…)', insert: 'UPPER()', back: 1 },
  { kind: 'function', label: 'COALESCE(…)', insert: 'COALESCE()', back: 1 },
];

interface Piece {
  readonly kind: 'word' | 'name' | 'text' | 'number' | 'sign';
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** A quote that is still open at the caret. */
  readonly open?: true;
}

const PIECE =
  /(?<word>[\p{L}_][\p{L}\p{N}_$]*)|(?<name>`[^`]*`?|"[^"]*"?)|(?<text>'(?:[^']|'')*'?)|(?<number>\d+(?:\.\d+)?)|(?<sign><>|[<>!=]=|[^\s])/gu;

function piecesOf(text: string): Piece[] {
  return [...text.matchAll(PIECE)].map((match) => {
    const [whole] = match;
    const kind = (['word', 'name', 'text', 'number', 'sign'] as const).find(
      (candidate) => match.groups?.[candidate] !== undefined,
    );
    const quote = whole[0] ?? '';
    const quotes = whole.split(quote).length - 1;
    const open = (kind === 'name' || kind === 'text') && quotes % 2 === 1;
    return {
      kind: kind ?? 'sign',
      text: whole,
      start: match.index,
      end: match.index + whole.length,
      ...(open ? { open: true as const } : {}),
    };
  });
}

/** A column as it is typed: odd names in backticks, which the host reads in any database. */
export function columnText(name: string): string {
  return /^[\p{L}_][\p{L}\p{N}_]*$/u.test(name) || name.includes('`') ? name : `\`${name}\``;
}

const NUMBER_TYPE = /int|num|dec|float|double|real|serial|money|bit|bool/iu;

/** A value as it is typed after an operator: a number bare, any other text in quotes. */
export function valueText(value: string, dataType: string | undefined): string {
  return NUMBER_TYPE.test(dataType ?? '') && /^(?:-?\d+(?:\.\d+)?|true|false)$/iu.test(value)
    ? value
    : `'${value.replaceAll("'", "''")}'`;
}

const upper = (piece: Piece | undefined): string =>
  piece?.kind === 'word' ? piece.text.toUpperCase() : '';

/** Matches of what is typed: those starting with it first, then those holding it. */
function matching(items: readonly Hint[], typed: string): Hint[] {
  const wanted = typed.toLowerCase();
  if (wanted === '') {
    return items.slice(0, MAX_HINTS);
  }
  const starts = items.filter((item) => item.label.toLowerCase().startsWith(wanted));
  const holds = items.filter((item) => item.label.toLowerCase().indexOf(wanted) > 0);
  return [...starts, ...holds].slice(0, MAX_HINTS);
}

/**
 * The hints for the text up to the caret. `valuesOf` gives the values seen in a column's
 * loaded rows.
 */
export function hintsAt(
  text: string,
  caret: number,
  columns: readonly HintColumn[],
  valuesOf: (column: string) => readonly string[],
): Hints {
  const pieces = piecesOf(text.slice(0, caret));
  const last = pieces.at(-1);
  // A piece the caret touches is being typed; the ones before it say what may come.
  const typing =
    last?.end === caret &&
    last.kind !== 'sign' &&
    (last.open === true || last.kind === 'word' || last.kind === 'number')
      ? last
      : undefined;
  const before = typing === undefined ? pieces : pieces.slice(0, -1);
  const from = typing?.start ?? caret;
  const none: Hints = { from, to: caret, items: [], eager: false };

  const columnOf = (piece: Piece | undefined): HintColumn | undefined => {
    if (piece?.kind !== 'word' && piece?.kind !== 'name') {
      return undefined;
    }
    const name = piece.kind === 'name' ? piece.text.slice(1, -1) : piece.text;
    return (
      columns.find((column) => column.name === name) ??
      columns.find((column) => column.name.toLowerCase() === name.toLowerCase())
    );
  };
  /** The column of the comparison at hand: the last one named. */
  const compared = before.map(columnOf).findLast((column) => column !== undefined);
  const place = placeAfter(before, columnOf);

  const typed = typing?.text ?? '';
  const columnHints = columns.map((column): Hint => ({
    kind: 'column',
    label: column.name,
    insert: `${columnText(column.name)} `,
    ...(column.dataType === undefined ? {} : { detail: column.dataType }),
  }));

  if (typing?.kind === 'text' || (typing?.kind === 'number' && place === 'value')) {
    if (compared === undefined || place !== 'value') {
      return none;
    }
    const start = typing.kind === 'text' ? typed.slice(1).replaceAll("''", "'") : typed;
    if (start.startsWith('%')) {
      return none;
    }
    const items = matching(valueHints(compared, valuesOf), start).filter(
      (item) => item.insert.trimEnd() !== typed,
    );
    // Never eager: `1` typed to the end must not turn into the `10` of the list.
    return { from, to: caret, items, eager: false };
  }
  if (typing?.kind === 'number') {
    return none;
  }
  if (typing?.kind === 'name') {
    const items = matching(columnHints, typed.slice(1));
    return { from, to: caret, items, eager: items.length > 0 };
  }

  const byPlace: Readonly<Record<Exclude<Place, 'value'>, readonly Hint[]>> = {
    column: [...columnHints, ...STARTERS],
    operator: OPERATORS,
    negated: NEGATED,
    null: NULLS,
    join: JOINS,
  };
  const items =
    place === 'value'
      ? [
          ...(compared === undefined ? [] : valueHints(compared, valuesOf)),
          { kind: 'keyword' as const, label: 'NULL', insert: 'NULL ' },
          ...columnHints,
        ]
      : byPlace[place];
  const found = matching(items, typed);
  const done = items.some((item) => item.label.toLowerCase() === typed.toLowerCase());
  return {
    from,
    to: caret,
    items: done && found.length === 1 ? [] : found,
    eager: typed !== '' && !done && found.length > 0 && place !== 'value',
  };
}

function valueHints(column: HintColumn, valuesOf: (column: string) => readonly string[]): Hint[] {
  return valuesOf(column.name).map((value) => ({
    kind: 'value',
    label: value,
    insert: `${valueText(value, column.dataType)} `,
  }));
}

type Place = 'column' | 'operator' | 'negated' | 'null' | 'value' | 'join';

/** What the pieces already typed leave to be typed next. */
function placeAfter(
  pieces: readonly Piece[],
  columnOf: (piece: Piece | undefined) => HintColumn | undefined,
): Place {
  const last = pieces.at(-1);
  const previous = pieces.at(-2);
  if (last === undefined) {
    return 'column';
  }
  if (last.kind === 'sign') {
    if (['=', '<', '>', '<=', '>=', '==', '!=', '<>'].includes(last.text)) {
      return 'value';
    }
    if (last.text === '(') {
      return upper(previous) === 'IN' ? 'value' : 'column';
    }
    if (last.text === ',') {
      return isInList(pieces) ? 'value' : 'column';
    }
    return last.text === ')' ? (isAfterCall(pieces) ? 'operator' : 'join') : 'column';
  }
  const word = upper(last);
  if (word === 'AND') {
    return isBetweenOpen(pieces) ? 'value' : 'column';
  }
  if (word === 'OR' || word === 'WHERE') {
    return 'column';
  }
  if (word === 'NOT') {
    return upper(previous) === 'IS'
      ? 'null'
      : columnOf(previous) === undefined
        ? 'column'
        : 'negated';
  }
  if (word === 'IS') {
    return 'null';
  }
  if (['LIKE', 'ILIKE', 'BETWEEN', 'IN'].includes(word)) {
    return 'value';
  }
  // The right side of a comparison is a value even when it is a column.
  const isRight =
    previous !== undefined &&
    ((previous.kind === 'sign' && /[=<>]$/u.test(previous.text)) ||
      ['LIKE', 'ILIKE', 'BETWEEN'].includes(upper(previous)) ||
      (upper(previous) === 'AND' && isBetweenOpen(pieces.slice(0, -1))));
  return columnOf(last) !== undefined && !isRight ? 'operator' : 'join';
}

/** True inside `IN (…`: the last open parenthesis follows IN. */
function isInList(pieces: readonly Piece[]): boolean {
  let depth = 0;
  for (let index = pieces.length - 1; index >= 0; index--) {
    const text = pieces[index]?.text;
    if (text === ')') {
      depth += 1;
    } else if (text === '(') {
      if (depth === 0) {
        return upper(pieces[index - 1]) === 'IN';
      }
      depth -= 1;
    }
  }
  return false;
}

/** True right after `LOWER(name)`: a call stands for a column, so an operator follows. */
function isAfterCall(pieces: readonly Piece[]): boolean {
  let depth = 0;
  for (let index = pieces.length - 1; index >= 0; index--) {
    const text = pieces[index]?.text;
    if (text === ')') {
      depth += 1;
    } else if (text === '(') {
      depth -= 1;
      if (depth === 0) {
        const name = upper(pieces[index - 1]);
        return name !== '' && !['IN', 'AND', 'OR', 'NOT', 'WHERE'].includes(name);
      }
    }
  }
  return false;
}

/** True when the last AND belongs to a BETWEEN before it. */
function isBetweenOpen(pieces: readonly Piece[]): boolean {
  const words = pieces.map(upper);
  const and = words.lastIndexOf('AND');
  const between = words.lastIndexOf('BETWEEN', and);
  return and > 0 && between !== -1 && !words.slice(between, and).includes('AND');
}

/** The text with a hint put in, and where the caret goes. */
export function applyHint(text: string, hints: Hints, hint: Hint): { text: string; caret: number } {
  const rest = text.slice(hints.to);
  // One space is enough when the text goes on with one.
  const insert = rest.startsWith(' ') ? hint.insert.trimEnd() : hint.insert;
  const next = `${text.slice(0, hints.from)}${insert}${rest}`;
  return { text: next, caret: hints.from + insert.length - (hint.back ?? 0) };
}

/** An example made of the table's own columns, for the empty field. */
export function exampleWhere(columns: readonly HintColumn[]): string {
  const number = columns.find((column) => /int|num|dec|serial/iu.test(column.dataType ?? ''));
  const words = columns.find((column) => /char|text|string|clob/iu.test(column.dataType ?? ''));
  const parts = [
    ...(number === undefined ? [] : [`${columnText(number.name)} > 10`]),
    ...(words === undefined ? [] : [`${columnText(words.name)} LIKE '%abc%'`]),
  ];
  return parts.length === 0 ? "price > 10 AND status = 'new'" : parts.join(' AND ');
}

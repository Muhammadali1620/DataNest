// Names of a whole statement typed in any case (V19.1): `select * from Packs where deletedat = 0`
// becomes what the server takes. PostgreSQL reads a bare name in lower case and Oracle in upper
// case, so a table or column that has capitals is found only in quotes. Only a name the server
// would refuse is changed, and only when exactly one table or column can be meant.

import type { DriverId } from '../../shared/connection';
import { placedMentions, type TableMention, unquote } from './completion-context';
import { type DerivedTable, derivedTables } from './derived-tables';
import { splitStatements } from './split';
import { isTrivia, syntaxOf, textOf, tokenize, type Token } from './tokenizer';

/** How a server reads a name without quotes; `any` finds it whatever its case. */
type Reading = 'lower' | 'upper' | 'exact' | 'any';

/** Absent: names are found in any case there, or the language is not SQL. */
const READINGS: Partial<Record<DriverId, { readonly table: Reading; readonly column: Reading }>> = {
  postgres: { table: 'lower', column: 'lower' },
  cassandra: { table: 'lower', column: 'lower' },
  oracle: { table: 'upper', column: 'upper' },
  clickhouse: { table: 'exact', column: 'exact' },
  influxdb: { table: 'exact', column: 'exact' },
  // Tables are files: on Linux their case matters, that of columns never does.
  mysql: { table: 'exact', column: 'any' },
};

/** Statements whose names are worth reading; definitions name things that do not exist yet. */
const LEADS = new Set(['SELECT', 'WITH', 'INSERT', 'UPDATE', 'DELETE', 'EXPLAIN']);

/** Words of the language: never a column here, and what follows one is no alias. */
const RESERVED = new Set(
  (
    'ALL ALLOW ANALYZE AND ANTI ANY ARRAY AS ASC ASOF BETWEEN BOTH BY CASE CAST COLLATE CONFLICT ' +
    'CONSTRAINT CROSS CURRENT DEFAULT DELETE DESC DISTINCT DIV DO DUPLICATE ELSE END ESCAPE EXCEPT ' +
    'EXISTS EXPLAIN FALSE FETCH FILTER FILTERING FINAL FIRST FOLLOWING FOR FORMAT FROM FULL GLOB ' +
    'GLOBAL GROUP GROUPING HAVING IF IGNORE ILIKE IN INNER INSERT INTERSECT INTERVAL INTO IS ISNULL ' +
    'JOIN KEY LAST LATERAL LEADING LEFT LIKE LIMIT LOCKED MATCH MATERIALIZED MINUS MOD NATURAL NEXT ' +
    'NOT NOTHING NOTNULL NOWAIT NULL NULLS OF OFFSET ON ONLY OR ORDER OUTER OVER PARTITION PERCENT ' +
    'PRECEDING PREWHERE RANGE RECURSIVE REGEXP REPLACE RETURNING RIGHT RLIKE ROW ROWS SAMPLE SELECT ' +
    'SEMI SET SETS SETTINGS SHARE SIMILAR SKIP SOME TABLE THEN TIES TO TRAILING TRUE UNBOUNDED UNION ' +
    'UNIQUE UPDATE USING VALUES WHEN WHERE WINDOW WITH WITHIN XOR'
  ).split(' '),
);

/** Names every server answers itself, whatever the columns of the table are. */
const BUILT_IN = new Set(
  (
    'CMAX CMIN CTID CURRENT_CATALOG CURRENT_DATE CURRENT_ROLE CURRENT_SCHEMA CURRENT_TIME ' +
    'CURRENT_TIMESTAMP CURRENT_USER LEVEL LOCALTIME LOCALTIMESTAMP OID ROWID ROWNUM SESSION_USER ' +
    'SYSDATE SYSTEM_USER SYSTIMESTAMP TABLEOID UID USER UTC_DATE UTC_TIME UTC_TIMESTAMP XMAX XMIN'
  ).split(' '),
);

/** What the server has under a mention: the table's real name and its columns. */
export interface KnownTable {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface NameLookup {
  /** The table meant by a mention, or undefined when the server has none, or several. */
  readonly table: (mention: TableMention) => Promise<KnownTable | undefined>;
  readonly quote: (name: string) => string;
}

/** True when a word would have to stand in quotes to be read as the name it is. */
export function needsQuotes(name: string, driver: DriverId | undefined): boolean {
  if (!/^[a-z_][\w]*$/iu.test(name)) {
    return true;
  }
  const upper = name.toUpperCase();
  const reading = driver === undefined ? undefined : READINGS[driver]?.column;
  return (
    RESERVED.has(upper) ||
    BUILT_IN.has(upper) ||
    (reading !== undefined && readAs(name, reading) !== name)
  );
}

function readAs(name: string, reading: Reading): string {
  return reading === 'lower' ? name.toLowerCase() : reading === 'upper' ? name.toUpperCase() : name;
}

/** The one entry that `name` can mean when the server finds none by it; undefined leaves it alone. */
function meant(name: string, names: ReadonlySet<string>): string | undefined {
  if (names.has(name)) {
    return undefined;
  }
  const lower = name.toLowerCase();
  const loose = [...names].filter((other) => other.toLowerCase() === lower);
  return loose.length === 1 ? loose[0] : undefined;
}

/** Whether a dialect has names to put right at all, so nothing is asked of the server in vain. */
export function hasStrictNames(driver: DriverId): boolean {
  return READINGS[driver] !== undefined;
}

/** The text with the names of its tables and columns as the server spells them. */
export async function tidyNames(
  sql: string,
  driver: DriverId,
  lookup: NameLookup,
): Promise<string> {
  if (!hasStrictNames(driver)) {
    return sql;
  }
  let result = '';
  let copied = 0;
  for (const { start, end } of splitStatements(sql, driver)) {
    result += sql.slice(copied, start) + (await tidyOne(sql.slice(start, end), driver, lookup));
    copied = end;
  }
  return result + sql.slice(copied);
}

interface Edit {
  readonly token: Token;
  readonly name: string;
}

async function tidyOne(sql: string, driver: DriverId, lookup: NameLookup): Promise<string> {
  const reading = READINGS[driver];
  const tokens = tokenize(sql, syntaxOf(driver)).filter((token) => !isTrivia(token));
  const lead = tokens.find((token) => textOf(sql, token) !== '(');
  if (
    reading === undefined ||
    lead?.kind !== 'word' ||
    !LEADS.has(textOf(sql, lead).toUpperCase())
  ) {
    return sql;
  }
  const derived = derivedTables(sql, tokens);
  const own = new Set(derived.map((table) => table.name.toLowerCase()));
  const tables = await Promise.all(
    placedMentions(sql, tokens).map(async (placed) => {
      const { mention } = placed;
      const isOwn = mention.schema === undefined && own.has(mention.name.toLowerCase());
      return { ...placed, isOwn, known: isOwn ? undefined : await lookup.table(mention) };
    }),
  );
  const edits = new StatementNames(sql, tokens, reading, tables, derived).edits();
  let result = '';
  let copied = 0;
  for (const { token, name } of edits.sort((a, b) => a.token.start - b.token.start)) {
    result += sql.slice(copied, token.start) + lookup.quote(name);
    copied = token.end;
  }
  return result + sql.slice(copied);
}

interface FoundTable {
  readonly mention: TableMention;
  readonly name: Token;
  readonly from: number;
  readonly to: number;
  /** A CTE or a subquery of the statement itself. */
  readonly isOwn: boolean;
  readonly known: KnownTable | undefined;
}

/** The names of one statement: which of them the server would not find as they are written. */
class StatementNames {
  constructor(
    private readonly sql: string,
    private readonly tokens: readonly Token[],
    private readonly reading: { readonly table: Reading; readonly column: Reading },
    private readonly tables: readonly FoundTable[],
    private readonly derived: readonly DerivedTable[],
  ) {}

  edits(): Edit[] {
    const edits: Edit[] = [];
    const add = (token: Token, name: string | undefined): void => {
      if (name !== undefined) {
        edits.push({ token, name });
      }
    };
    for (const table of this.tables) {
      add(table.name, this.tableName(table.name, table));
    }
    // A column of a table nobody knows may be spelled as it is; then no bare name is touched.
    const isComplete = this.tables.every((table) => table.isOwn || hasColumns(table));
    const all = new Set(this.tables.flatMap((table) => table.known?.columns ?? []));
    const defined = this.definedNames();
    const inMention = new Set(
      this.tables.flatMap(({ from, to }) =>
        Array.from({ length: to - from }, (_, step) => from + step),
      ),
    );
    for (const [index, token] of this.tokens.entries()) {
      if (inMention.has(index) || !this.isName(index)) {
        continue;
      }
      if (this.at(index + 1) === '.') {
        // `packs.id`: a table named by itself, not by an alias.
        const table = this.at(index - 1) === '.' ? undefined : this.tableOf(token);
        if (table !== undefined && table.mention.alias === undefined) {
          add(token, this.tableName(token, table));
        }
        continue;
      }
      if (this.reading.column === 'any' || this.at(index + 1) === '(') {
        continue;
      }
      if (this.at(index - 1) === '.') {
        const qualifier = this.tokens[index - 2];
        const table = qualifier === undefined ? undefined : this.tableOf(qualifier);
        add(token, meant(this.read(token, this.reading.column), new Set(table?.known?.columns)));
        continue;
      }
      if (
        isComplete &&
        !defined.has(unquote(this.at(index)).toLowerCase()) &&
        this.isReference(index)
      ) {
        add(token, meant(this.read(token, this.reading.column), all));
      }
    }
    return edits;
  }

  private at(index: number): string {
    const token = this.tokens[index];
    return token === undefined ? '' : textOf(this.sql, token);
  }

  /** The word in capitals; empty for anything that is not a word. */
  private word(index: number): string {
    return this.tokens[index]?.kind === 'word' ? this.at(index).toUpperCase() : '';
  }

  private isName(index: number): boolean {
    const token = this.tokens[index];
    return (
      token?.kind === 'word' || (token?.kind === 'quoted-identifier' && token.unterminated !== true)
    );
  }

  /** The name as the server reads it: a quoted one is taken to the letter. */
  private read(token: Token, reading: Reading): string {
    const text = textOf(this.sql, token);
    return token.kind === 'quoted-identifier' ? unquote(text) : readAs(text, reading);
  }

  /** How a token that names `table` must be written; undefined when it is fine as it is. */
  private tableName(token: Token, table: FoundTable): string | undefined {
    const real = table.known?.name;
    return real === undefined || real === this.read(token, this.reading.table) ? undefined : real;
  }

  /** The table a qualifier stands for: by its alias, else by its own name; never a guess of two. */
  private tableOf(token: Token): FoundTable | undefined {
    const name = unquote(textOf(this.sql, token)).toLowerCase();
    const found = this.tables.filter(
      ({ mention }) => (mention.alias ?? mention.name).toLowerCase() === name,
    );
    return found.length === 1 ? found[0] : undefined;
  }

  /** Names the statement gives itself: aliases, CTEs with their columns, `x` of `x -> x + 1`. */
  private definedNames(): Set<string> {
    const names = [
      ...this.tables.map(({ mention }) => mention.alias ?? mention.name),
      ...this.derived.flatMap((table) => [table.name, ...table.columns]),
    ];
    for (const [index] of this.tokens.entries()) {
      const isLambda = this.at(index + 1) === '-' && this.at(index + 2) === '>';
      if (this.isName(index) && (isLambda || this.isAlias(index))) {
        names.push(unquote(this.at(index)));
      }
    }
    return new Set(names.map((name) => name.toLowerCase()));
  }

  /** `expr AS name`, or a name right after another operand: `count(*) total`. */
  private isAlias(index: number): boolean {
    const previous = this.tokens[index - 1];
    if (previous === undefined || RESERVED.has(this.word(index))) {
      return false;
    }
    if (previous.kind === 'punctuation') {
      return this.at(index - 1) === ')';
    }
    return this.word(index - 1) === 'AS' || !RESERVED.has(this.word(index - 1));
  }

  /** True where a bare name can only be a column: no keyword, type, variable or argument name. */
  private isReference(index: number): boolean {
    const word = this.word(index);
    const before = this.at(index - 1);
    return !(
      RESERVED.has(word) ||
      BUILT_IN.has(word) ||
      // `date '2026-01-01'` is a type and its value.
      this.tokens[index + 1]?.kind === 'string' ||
      // `x::text`, `:name`, `@name`, `${name}`, `{name:Type}`.
      [':', '@', '$', '{', '%', '#'].includes(before) ||
      (before === '(' && this.at(index - 2) === '%') ||
      ['COLLATE', 'INTERVAL', 'OVER', 'WINDOW', 'FORMAT', 'SETTINGS'].includes(
        this.word(index - 1),
      ) ||
      // `EXTRACT(year FROM created)`.
      (before === '(' && this.word(index - 2) === 'EXTRACT') ||
      // `make_interval(days => 1)`.
      (this.at(index + 1) === '=' && this.at(index + 2) === '>')
    );
  }
}

function hasColumns(table: FoundTable): boolean {
  return (table.known?.columns.length ?? 0) > 0;
}

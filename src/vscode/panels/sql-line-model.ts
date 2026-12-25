// The SQL line above a result (V19.1): the same suggestions as in a SQL file, and names in any
// case. Free of `vscode`, so the choices are unit tests; the panel only passes messages.

import { errorMessage } from '../../core/errors';
import type { Logger } from '../../core/logging/logger';
import { findByName } from '../../core/model/editability';
import type { TableMention } from '../../core/sql/completion-context';
import { completionContextAt } from '../../core/sql/completion-context';
import { hasStrictNames, type KnownTable, needsQuotes, tidyNames } from '../../core/sql/name-case';
import { statementAt } from '../../core/sql/split';
import { syntaxOf, tokenize } from '../../core/sql/tokenizer';
import type { Driver, MetadataReader } from '../../drivers/driver';
import { ConnectionManager, type SessionTarget } from '../../services/connection-manager';
import type { ConnectionStore } from '../../services/connection-store';
import type { MetadataCache } from '../../services/metadata-cache';
import { tableRefOf } from '../../services/result-editability';
import type { SqlHint, SqlHints } from '../../shared/protocols/result-grid';
import { fittingHints, MAX_SQL_HINTS } from '../../shared/sql-hints';
import {
  type CompletionEntry,
  completionEntries,
  type EntryKind,
} from '../editor/completion-items';

export interface SqlLineDeps {
  readonly manager: ConnectionManager;
  readonly store: ConnectionStore;
  readonly cache: MetadataCache;
  readonly logger: Logger;
  /** The setting of the suggestions in SQL files; asked every time. */
  readonly enabled: () => boolean;
}

/** Where the text of the line runs. */
export interface SqlLinePlace {
  readonly documentUri: string;
  readonly target: SessionTarget;
  /** The owner of the session that read the result on screen. */
  readonly owner?: string | undefined;
}

/** Kinds that name an object, so they may need quotes. */
const NAMES: ReadonlySet<EntryKind> = new Set(['table', 'view', 'column', 'alias', 'cte']);

/** `${1:name}`, `${1|a,b|}`, `$1` and `$0` of an editor snippet. */
const TAB_STOP = /\$\{(\d+)(?::([^}]*)|\|([^,|]*)[^}]*)?\}|\$(\d+)/gu;

/** A snippet as plain text, with its first tab stop to select: a text box has no others. */
export function plainSnippet(body: string): { text: string; select?: [number, number] } {
  let text = '';
  let copied = 0;
  let first: { stop: number; range: [number, number] } | undefined;
  for (const match of body.matchAll(TAB_STOP)) {
    text += body.slice(copied, match.index);
    copied = match.index + match[0].length;
    const stop = Number(match[1] ?? match[4]);
    const value = match[2] ?? match[3] ?? '';
    const order = stop === 0 ? Number.POSITIVE_INFINITY : stop;
    if (first === undefined || order < first.stop) {
      first = { stop: order, range: [text.length, text.length + value.length] };
    }
    text += value;
  }
  text += body.slice(copied);
  return { text, ...(first === undefined ? {} : { select: first.range }) };
}

export class SqlLine {
  private readonly deps: SqlLineDeps;
  private readonly logger: Logger;

  constructor(deps: SqlLineDeps) {
    this.deps = deps;
    this.logger = deps.logger.child('sql-line');
  }

  /** What a SQL file would suggest at `offset`, narrowed to what is typed. */
  async hints(place: SqlLinePlace, sql: string, offset: number): Promise<SqlHints> {
    const none: SqlHints = { from: offset, to: offset, items: [] };
    const driverId = this.deps.store.get(place.target.connectionId)?.driver;
    if (driverId === undefined || !this.deps.enabled()) {
      return none;
    }
    const context = completionContextAt(sql, offset, driverId);
    if (context.inText) {
      return none;
    }
    // Inside `"packs"` the whole name is replaced, quotes included.
    const quoted = tokenize(sql, syntaxOf(driverId)).find(
      (token) => token.kind === 'quoted-identifier' && token.start < offset && token.end >= offset,
    );
    if (quoted !== undefined && quoted.unterminated !== true && quoted.end === offset) {
      return none;
    }
    const typed = quoted === undefined ? context.prefix : sql.slice(quoted.start + 1, offset);
    const metadata = await this.metadata(place);
    const entries = await completionEntries({
      sql,
      offset,
      driver: driverId,
      ...(metadata === undefined ? {} : { metadata }),
      scope: place.target.database === undefined ? {} : { database: place.target.database },
      onError: (message) => {
        this.logger.debug(`No suggestions from the server: ${message}`);
      },
    });
    const driver = await this.driver(place.target);
    const sorted = entries
      .filter((entry) => quoted === undefined || NAMES.has(entry.kind))
      .sort((a, b) => (a.sortText < b.sortText ? -1 : a.sortText > b.sortText ? 1 : 0));
    const fitting = fittingHints(sorted, typed);
    const spell = (entry: CompletionEntry): string => {
      const name = entry.label;
      const inQuotes = driver?.dialect.quoteIdentifier(name) ?? name;
      if (quoted !== undefined) {
        return inQuotes;
      }
      // A name the statement gives itself is read as it is written there, capitals and all.
      const isOwn =
        entry.kind === 'alias' ||
        entry.kind === 'cte' ||
        (entry.kind === 'column' && entry.detail === undefined);
      return (isOwn ? sql.includes(inQuotes) : needsQuotes(name, driverId)) ? inQuotes : name;
    };
    return {
      from: quoted?.start ?? context.start,
      to: quoted === undefined || quoted.unterminated === true ? offset : quoted.end,
      items: fitting.slice(0, MAX_SQL_HINTS).map((entry) => toHint(entry, spell)),
    };
  }

  /** The text with table and column names as the server spells them; as it was when in doubt. */
  async tidy(place: SqlLinePlace, sql: string): Promise<string> {
    const driverId = this.deps.store.get(place.target.connectionId)?.driver;
    if (driverId === undefined || !hasStrictNames(driverId) || statementAt(sql, 0) === undefined) {
      return sql;
    }
    const driver = await this.driver(place.target);
    const metadata = await this.metadata(place);
    if (driver === undefined || metadata === undefined) {
      return sql;
    }
    try {
      return await tidyNames(sql, driverId, {
        table: async (mention) => await this.tableOf(place, driver, metadata, mention),
        quote: (name) => driver.dialect.quoteIdentifier(name),
      });
    } catch (error) {
      // The server gets the text as it was typed and answers for itself.
      this.logger.debug(`Could not look the names up: ${errorMessage(error)}`);
      return sql;
    }
  }

  private async tableOf(
    { target }: SqlLinePlace,
    driver: Driver,
    metadata: MetadataReader,
    mention: TableMention,
  ): Promise<KnownTable | undefined> {
    const { schemas } = driver.capabilities;
    const parts = [mention.database, mention.schema, mention.name].filter(
      (part) => part !== undefined,
    );
    const ref = tableRefOf(parts, schemas);
    if (ref === undefined) {
      return undefined;
    }
    // USE and the search path decide what a bare name means.
    const scope = {
      ...(target.database === undefined ? {} : { database: target.database }),
      ...(await metadata.currentScope?.(ref)),
      ...(ref.database === undefined ? {} : { database: ref.database }),
      ...(ref.schema === undefined ? {} : { schema: ref.schema }),
    };
    const info = findByName(await metadata.listTables(scope), ref.name);
    if (info === undefined) {
      return undefined;
    }
    const columns = await metadata.listColumns({ ...scope, name: info.name });
    return { name: info.name, columns: columns.map((column) => column.name) };
  }

  private async driver(target: SessionTarget): Promise<Driver | undefined> {
    try {
      return await this.deps.manager.driverOf(target.connectionId);
    } catch (error) {
      this.logger.debug(`No driver for the SQL line: ${errorMessage(error)}`);
      return undefined;
    }
  }

  /**
   * The structure as the session the text will run on sees it. Typing must never close a
   * session that stands elsewhere, perhaps with a transaction open: then there is none.
   */
  private async metadata(place: SqlLinePlace): Promise<MetadataReader | undefined> {
    const { manager, cache } = this.deps;
    const { target } = place;
    const editor = ConnectionManager.editorOwner(place.documentUri);
    const owner = [editor, place.owner].find(
      (candidate) => candidate !== undefined && manager.holds(candidate, target),
    );
    if (owner === undefined && manager.sessionOf(editor) !== undefined) {
      return undefined;
    }
    try {
      const session = await manager.acquire(owner ?? editor, target);
      return cache.wrap(target.connectionId, session.metadata);
    } catch (error) {
      this.logger.debug(`No session for the SQL line: ${errorMessage(error)}`);
      return undefined;
    }
  }
}

function toHint(entry: CompletionEntry, spell: (entry: CompletionEntry) => string): SqlHint {
  const { text, select } =
    entry.snippet === true && entry.insertText !== undefined
      ? plainSnippet(entry.insertText)
      : {
          text: NAMES.has(entry.kind) ? spell(entry) : (entry.insertText ?? entry.label),
          select: undefined,
        };
  return {
    kind: entry.kind,
    label: entry.label,
    insert: text,
    ...(select === undefined ? {} : { selectFrom: select[0], selectTo: select[1] }),
    ...(entry.description === undefined ? {} : { description: entry.description }),
    ...(entry.detail === undefined ? {} : { detail: entry.detail }),
  };
}

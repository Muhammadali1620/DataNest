// A SQLite database in memory behind the metadata reader, for unit tests of the SQL the
// SQLite driver writes: the engine itself says whether a plan does what it promises.

import { DatabaseSync } from 'node:sqlite';
import { SqliteMetadata } from '../../src/drivers/sqlite/metadata';
import { toCellValue } from '../../src/drivers/sqlite/values';

export interface MemorySqlite {
  readonly db: DatabaseSync;
  readonly metadata: SqliteMetadata;
}

export function memorySqlite(setup: string): MemorySqlite {
  const db = new DatabaseSync(':memory:');
  db.exec(setup);
  const metadata = new SqliteMetadata({
    queryRows: (sql, params) => {
      const statement = db.prepare(sql);
      // As the worker reads: arrays keep columns of one name apart.
      statement.setReturnArrays(true);
      const rows = statement.all(...params) as unknown as unknown[][];
      return Promise.resolve(rows.map((row) => row.map((value) => toCellValue(value))));
    },
  });
  return { db, metadata };
}

/** The first column of a query's rows. */
export function column(db: DatabaseSync, sql: string): unknown[] {
  return db
    .prepare(sql)
    .all()
    .map((row) => Object.values(row)[0]);
}

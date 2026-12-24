import { describe, expect, it } from 'vitest';
import { designFromStructure } from '../../../../src/services/table-structure';
import { memorySqlite } from '../../../helpers/sqlite-memory';

describe('SqliteMetadata.listIndexes', () => {
  it('says which rows a partial index covers', async () => {
    const { metadata } = memorySqlite(
      `CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT UNIQUE, deleted INTEGER);
       CREATE UNIQUE INDEX ux_live ON users (email, deleted) WHERE deleted = 0;
       CREATE INDEX ix_all ON users (deleted)`,
    );
    expect(await metadata.listIndexes({ name: 'users' })).toEqual([
      { name: 'ix_all', columns: ['deleted'], unique: false, primary: false },
      { name: 'sqlite_autoindex_users_1', columns: ['email'], unique: true, primary: false },
      {
        name: 'ux_live',
        columns: ['email', 'deleted'],
        unique: true,
        primary: false,
        where: 'deleted = 0',
      },
    ]);
  });

  it('makes the designer leave such an index as it is written', async () => {
    const sql = 'CREATE UNIQUE INDEX ux_live ON users (email) WHERE deleted = 0';
    const { metadata } = memorySqlite(
      `CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, deleted INTEGER); ${sql}`,
    );
    const loaded = designFromStructure(
      { name: 'users' },
      await metadata.describeTable({ name: 'users' }),
    );
    expect(loaded.design.indexes).toEqual([]);
    expect(loaded.background.fixedIndexes).toEqual([
      expect.objectContaining({ name: 'ux_live', columns: ['email'] }),
    ]);
    expect(loaded.background.rebuildSql).toEqual([sql]);
  });
});

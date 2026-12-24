import { beforeEach, describe, expect, it } from 'vitest';
import { DbError } from '../../../src/core/errors';
import { ConnectionManager } from '../../../src/services/connection-manager';
import { ConnectionStore } from '../../../src/services/connection-store';
import { MetadataCache } from '../../../src/services/metadata-cache';
import { ResultStore } from '../../../src/services/result-store';
import { TableViewer, tableDocumentUri } from '../../../src/services/table-view';
import type { ConnectionConfig } from '../../../src/shared/connection';
import { FakeDriverProvider } from '../../helpers/fake-driver';
import { FakeMemento, FakeSecretStorage, RecordingLogger } from '../../helpers/fakes';

describe('tableDocumentUri', () => {
  it('is stable for the same table', () => {
    const target = { connectionId: 'c1', database: 'app' };
    expect(tableDocumentUri(target, { name: 'orders' })).toBe(
      tableDocumentUri(target, { name: 'orders' }),
    );
  });

  it('tells tables, schemas, databases and connections apart', () => {
    const uris = new Set([
      tableDocumentUri({ connectionId: 'c1' }, { name: 'orders' }),
      tableDocumentUri({ connectionId: 'c2' }, { name: 'orders' }),
      tableDocumentUri({ connectionId: 'c1' }, { name: 'customers' }),
      tableDocumentUri({ connectionId: 'c1', database: 'app' }, { name: 'orders' }),
      tableDocumentUri({ connectionId: 'c1' }, { schema: 'public', name: 'orders' }),
    ]);
    expect(uris.size).toBe(5);
  });

  it('escapes names so a slash cannot forge another table', () => {
    const sneaky = tableDocumentUri({ connectionId: 'c1' }, { name: 'a/b' });
    const plain = tableDocumentUri({ connectionId: 'c1' }, { schema: 'a', name: 'b' });
    expect(sneaky).not.toBe(plain);
  });
});

describe('TableViewer', () => {
  let store: ConnectionStore;
  let drivers: FakeDriverProvider;
  let manager: ConnectionManager;
  let results: ResultStore;
  let viewer: TableViewer;
  let pageSize: number;
  let connection: ConnectionConfig;

  beforeEach(async () => {
    const logger = new RecordingLogger();
    store = new ConnectionStore({
      state: new FakeMemento(),
      secrets: new FakeSecretStorage(),
      logger,
    });
    drivers = new FakeDriverProvider();
    manager = new ConnectionManager({ store, drivers, logger });
    results = new ResultStore();
    pageSize = 100;
    viewer = new TableViewer({
      manager,
      results,
      cache: new MetadataCache({ logger }),
      limits: { pageSize: () => pageSize },
      logger,
    });
    connection = await store.add({ name: 'Local', driver: 'mysql', host: 'h' });
  });

  function target(database?: string) {
    return database === undefined
      ? { connectionId: connection.id }
      : { connectionId: connection.id, database };
  }

  it('reads the first page and counts the table', async () => {
    const driver = drivers.driver('mysql');
    driver.sessionRows = [[1], [2]];
    const summary = await viewer.open({ target: target(), table: { name: 'orders' } });
    expect(summary.page).toEqual({ offset: 0, pageSize: 100, totalRows: 1 });
    expect(driver.lastSession?.executed[0]).toBe('SELECT * FROM "orders" LIMIT 100 OFFSET 0');
    expect(driver.lastSession?.executed[1]).toBe('ESTIMATE orders');
    expect(driver.lastSession?.executed[2]).toBe('SELECT COUNT(*) FROM "orders"');
  });

  it('marks the page editable when the table has a key', async () => {
    const driver = drivers.driver('postgres');
    driver.sessionMetadata.tables = [{ name: 'orders', kind: 'table' }];
    driver.sessionMetadata.columns = [
      { name: 'one', dataType: 'int', nullable: false, primaryKey: true },
    ];
    const pg = await store.add({ name: 'Pg', driver: 'postgres', host: 'h' });
    const summary = await viewer.open({
      target: { connectionId: pg.id },
      table: { name: 'orders' },
    });
    expect(summary.edit).toMatchObject({ editable: true, table: { name: 'orders' } });
  });

  it('marks the page of a view read-only', async () => {
    const driver = drivers.driver('postgres');
    driver.sessionMetadata.tables = [{ name: 'orders', kind: 'view' }];
    const pg = await store.add({ name: 'Pg', driver: 'postgres', host: 'h' });
    const summary = await viewer.open({
      target: { connectionId: pg.id },
      table: { name: 'orders' },
    });
    expect(summary.edit).toEqual({ editable: false, reason: 'view' });
  });

  it('quotes the table through the dialect, never by hand', async () => {
    const driver = drivers.driver('mysql');
    await viewer.open({ target: target(), table: { name: 'a"weird' } });
    // The fake dialect quotes with double quotes; the point is that it is asked.
    expect(driver.lastSession?.executed[0]).toContain('"a"weird"');
  });

  it('asks for another page at the right offset', async () => {
    const driver = drivers.driver('mysql');
    pageSize = 50;
    await viewer.open({ target: target(), table: { name: 'orders' }, offset: 150 });
    expect(driver.lastSession?.executed[0]).toBe('SELECT * FROM "orders" LIMIT 50 OFFSET 150');
  });

  it('does not count again when the total is already known', async () => {
    const driver = drivers.driver('mysql');
    await viewer.open({
      target: target(),
      table: { name: 'orders' },
      offset: 100,
      totalRows: 4242,
    });
    expect(driver.lastSession?.executed).toHaveLength(1);
    expect(results.forDocument(tableDocumentUri(target(), { name: 'orders' }))[0]?.page).toEqual({
      offset: 100,
      pageSize: 100,
      totalRows: 4242,
    });
  });

  it('stores the page under the table document, not an editor', async () => {
    const summary = await viewer.open({ target: target('app'), table: { name: 'orders' } });
    expect(summary.documentUri).toBe(tableDocumentUri(target('app'), { name: 'orders' }));
    expect(summary.documentUri.startsWith('datanest-table:')).toBe(true);
  });

  it('opens the session against the database the table lives in', async () => {
    await viewer.open({ target: target('shop'), table: { name: 'orders' } });
    expect(drivers.driver('mysql').opened[0]?.database).toBe('shop');
  });

  it('keeps the page even when counting fails', async () => {
    const driver = drivers.driver('mysql');
    // The count runs after the page, so failing only the second statement leaves
    // the rows intact and the total unknown.
    driver.failExecuteWhen = (sql) => sql.startsWith('SELECT COUNT');
    const summary = await viewer.open({ target: target(), table: { name: 'orders' } });
    expect(summary.error).toBeUndefined();
    expect(summary.rowCount).toBeGreaterThan(0);
    expect(summary.page).toEqual({ offset: 0, pageSize: 100 });
  });

  it('stores a failure as a result instead of throwing', async () => {
    drivers.driver('mysql').executeError = new DbError('not-found', 'no such table');
    const summary = await viewer.open({ target: target(), table: { name: 'gone' } });
    expect(summary.error).toMatchObject({ code: 'not-found', message: 'no such table' });
    expect(summary.page).toEqual({ offset: 0, pageSize: 100 });
  });

  it('reports a connection that cannot be opened', async () => {
    drivers.driver('mysql').openError = new DbError('auth-failed', 'Access denied');
    const summary = await viewer.open({ target: target(), table: { name: 'orders' } });
    expect(summary.error?.code).toBe('auth-failed');
  });

  it('treats a nonsense page size as at least one row', async () => {
    pageSize = 0;
    await viewer.open({ target: target(), table: { name: 'orders' } });
    expect(drivers.driver('mysql').lastSession?.executed[0]).toContain('LIMIT 1 ');
  });

  it('treats a negative offset as the first page', async () => {
    const summary = await viewer.open({
      target: target(),
      table: { name: 'orders' },
      offset: -10,
    });
    expect(summary.page?.offset).toBe(0);
  });

  it('reuses one session per table view', async () => {
    await viewer.open({ target: target(), table: { name: 'orders' } });
    await viewer.open({ target: target(), table: { name: 'orders' }, offset: 100 });
    expect(drivers.driver('mysql').sessions).toHaveLength(1);
  });

  describe('one tab per view', () => {
    const table = { name: 'orders' };
    const tabs = (): string[] =>
      results.forDocument(tableDocumentUri(target(), table)).map((item) => item.id);

    it('replaces the page on a filter, a sort and a page change', async () => {
      const first = await viewer.open({ target: target(), table });
      await viewer.reload(first.id, {
        filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
      });
      await viewer.reload(results.forDocument(tableDocumentUri(target(), table))[0]?.id ?? '', {
        sort: { column: 'a', direction: 'desc' },
      });
      await viewer.reload(tabs()[0] ?? '', { offset: 100 });
      await viewer.reload(tabs()[0] ?? '', { pageSize: 50 });
      await viewer.reload(tabs()[0] ?? '', { exactCount: true });
      expect(tabs()).toHaveLength(1);
      expect(tabs()[0]).not.toBe(first.id);
      expect(results.get(first.id)).toBeUndefined();
    });

    it('lets the page follow its tab to the new result', async () => {
      const first = await viewer.open({ target: target(), table });
      await viewer.reload(first.id, { offset: 100 });
      expect(results.successorOf(first.id)).toBe(tabs()[0]);
    });

    it('replaces an error result too, and is replaced by one', async () => {
      drivers.driver('mysql').failExecuteWhen = () => true;
      const failed = await viewer.open({ target: target(), table });
      expect(failed.error).toBeDefined();
      drivers.driver('mysql').failExecuteWhen = () => false;
      // A session keeps the failure it was opened with, so the next page gets a fresh one.
      await manager.release(TableViewer.owner(tableDocumentUri(target(), table)));
      await viewer.open({ target: target(), table });
      expect(tabs()).toHaveLength(1);
      expect(results.get(tabs()[0] ?? '')?.error).toBeUndefined();
    });

    it('keeps other tables apart', async () => {
      await viewer.open({ target: target(), table });
      await viewer.open({ target: target(), table: { name: 'customers' } });
      await viewer.open({ target: target(), table });
      expect(results.forDocument(tableDocumentUri(target(), { name: 'customers' }))).toHaveLength(
        1,
      );
      expect(tabs()).toHaveLength(1);
    });

    it('keeps a page with unsaved edits and adds the new one beside it', async () => {
      const first = await viewer.open({ target: target(), table });
      results.addRow(first.id);
      const next = await viewer.reload(first.id, { offset: 100 });
      expect(next).toEqual({ applied: true });
      expect(results.get(first.id)).toBeDefined();
      expect(tabs()).toHaveLength(2);
    });
  });

  describe('filtering and sorting', () => {
    const table = { name: 'orders' };

    function executed(): string[] {
      return drivers.driver('mysql').lastSession?.executed ?? [];
    }

    it('reads and counts only the matching rows', async () => {
      const summary = await viewer.open({
        target: target(),
        table,
        filter: { conditions: [{ column: 'status', operator: 'isNull' }], where: 'total > 5' },
      });
      expect(executed()[0]).toBe(
        'SELECT * FROM "orders" WHERE "status" IS NULL AND (\ntotal > 5\n) LIMIT 100 OFFSET 0',
      );
      expect(executed()[1]).toBe(
        'SELECT COUNT(*) FROM "orders" WHERE "status" IS NULL AND (\ntotal > 5\n)',
      );
      expect(summary.filter?.where).toBe('total > 5');
    });

    it('orders by a quoted column before paging, and tells the grid which column', async () => {
      drivers.driver('mysql').sessionColumns = [{ name: 'id' }, { name: 'total' }];
      const summary = await viewer.open({
        target: target(),
        table,
        sort: { column: 'total', direction: 'desc' },
      });
      expect(executed()[0]).toBe('SELECT * FROM "orders" ORDER BY "total" DESC LIMIT 100 OFFSET 0');
      expect(summary.sort).toEqual({ column: 1, direction: 'desc' });
    });

    it('puts WHERE before ORDER BY', async () => {
      await viewer.open({
        target: target(),
        table,
        filter: { conditions: [{ column: 'a', operator: 'notNull' }] },
        sort: { column: 'a', direction: 'asc' },
      });
      expect(executed()[0]).toContain('WHERE "a" IS NOT NULL ORDER BY "a" ASC LIMIT');
    });

    it('ignores an empty filter', async () => {
      const summary = await viewer.open({
        target: target(),
        table,
        filter: { conditions: [], where: '  ' },
      });
      expect(executed()[0]).toBe('SELECT * FROM "orders" LIMIT 100 OFFSET 0');
      expect(summary.filter).toBeUndefined();
    });

    it('shows an unusable WHERE as an error that keeps the filter', async () => {
      const summary = await viewer.open({
        target: target(),
        table,
        filter: { conditions: [], where: '1=1; DROP TABLE orders' },
      });
      expect(summary.error?.message).toContain(';');
      expect(summary.filter?.where).toBe('1=1; DROP TABLE orders');
      expect(summary.page).toEqual({ offset: 0, pageSize: 100 });
      // Nothing reached the server.
      expect(executed().some((sql) => sql.includes('DROP'))).toBe(false);
    });

    it('does not report a sort on a column the result does not have', async () => {
      const summary = await viewer.open({
        target: target(),
        table,
        sort: { column: 'missing', direction: 'asc' },
      });
      expect(summary.sort).toBeUndefined();
    });

    describe('reload', () => {
      it('applies a filter from the first page and counts again', async () => {
        const first = await viewer.open({ target: target(), table, offset: 200, totalRows: 999 });
        const ok = await viewer.reload(first.id, {
          filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
        });
        expect(ok).toEqual({ applied: true });
        const sqls = executed();
        expect(sqls.at(-2)).toBe('SELECT * FROM "orders" WHERE "a" IS NULL LIMIT 100 OFFSET 0');
        expect(sqls.at(-1)).toBe('SELECT COUNT(*) FROM "orders" WHERE "a" IS NULL');
      });

      it('keeps the filter while paging and does not count again', async () => {
        const first = await viewer.open({
          target: target(),
          table,
          filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
        });
        const before = executed().length;
        await viewer.reload(first.id, { offset: 100 });
        expect(executed().slice(before)).toEqual([
          'SELECT * FROM "orders" WHERE "a" IS NULL LIMIT 100 OFFSET 100',
        ]);
      });

      it('sorts from the first page, keeping filter and count', async () => {
        const first = await viewer.open({
          target: target(),
          table,
          offset: 100,
          totalRows: 500,
          filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
        });
        await viewer.reload(first.id, { sort: { column: 'b', direction: 'asc' } });
        expect(executed().at(-1)).toBe(
          'SELECT * FROM "orders" WHERE "a" IS NULL ORDER BY "b" ASC LIMIT 100 OFFSET 0',
        );
        const latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
        expect(latest?.page?.totalRows).toBe(500);
      });

      it('keeps the sort when the filter changes and when paging', async () => {
        const first = await viewer.open({
          target: target(),
          table,
          sort: { column: 'b', direction: 'desc' },
        });
        const second = await viewer.reload(first.id, {
          filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
        });
        expect(second).toEqual({ applied: true });
        expect(executed().find((sql) => sql.includes('WHERE'))).toContain('ORDER BY "b" DESC');
      });

      it('removes a filter and a sort with null', async () => {
        const first = await viewer.open({
          target: target(),
          table,
          filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
          sort: { column: 'b', direction: 'asc' },
        });
        const reads = (): string[] => executed().filter((sql) => sql.startsWith('SELECT *'));
        await viewer.reload(first.id, { filter: null });
        expect(reads().at(-1)).toBe('SELECT * FROM "orders" ORDER BY "b" ASC LIMIT 100 OFFSET 0');
        const latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
        await viewer.reload(latest?.id ?? '', { sort: null });
        expect(reads().at(-1)).toBe('SELECT * FROM "orders" LIMIT 100 OFFSET 0');
      });

      it('can fix a failed filter, because the failed result is still a table view', async () => {
        const first = await viewer.open({
          target: target(),
          table,
          filter: { conditions: [], where: "a = 'x" },
        });
        expect(first.error).toBeDefined();
        expect(await viewer.reload(first.id, { filter: null })).toEqual({
          applied: true,
        });
        const latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
        expect(latest?.error).toBeUndefined();
      });

      it('keeps the rows when a filter is refused, and says why (V18.1)', async () => {
        const first = await viewer.open({ target: target(), table });
        const uri = tableDocumentUri(target(), table);
        const refused = await viewer.reload(first.id, {
          filter: { conditions: [], where: "a = 'x" },
        });
        expect(refused.applied).toBe(false);
        expect(refused.error).toContain('unclosed quote');
        expect(results.forDocument(uri).map((result) => result.id)).toEqual([first.id]);
        // The refused filter is forgotten: the next page is read as before.
        await viewer.reload(first.id, { offset: 100 });
        expect(executed().at(-1)).not.toContain('WHERE');
      });

      it('tidies a typed WHERE by the columns of the table', async () => {
        const driver = drivers.driver('mysql');
        driver.sessionMetadata.columns = [
          { name: 'deletedAt', dataType: 'int', nullable: false, primaryKey: false },
          { name: 'status', dataType: 'text', nullable: true, primaryKey: false },
        ];
        await viewer.open({
          target: target(),
          table,
          filter: { conditions: [], where: 'where DELETEDAT = 0 and status > 5;' },
        });
        const read = executed().find((sql) => sql.startsWith('SELECT *'));
        expect(read).toContain('"deletedAt" = 0 and "status" > 5');
        const full = await viewer.fullQuery(tableDocumentUri(target(), table));
        expect(full?.sql).toContain('"deletedAt" = 0');
      });

      it('refuses a result that is not a table view or no longer exists', async () => {
        const plain = results.add({
          documentUri: 'file:///q.sql',
          statement: 'SELECT 1',
          statementStart: 0,
          columns: [],
          rows: [],
          truncated: false,
          durationMs: 1,
        });
        expect(await viewer.reload(plain.id, { offset: 10 })).toEqual({ applied: false });
        expect(await viewer.reload('result-nope', { offset: 10 })).toEqual({ applied: false });
      });
    });
  });

  describe('paging', () => {
    const table = { name: 'orders' };

    function executed(): string[] {
      return drivers.driver('mysql').lastSession?.executed ?? [];
    }

    /** Answers the estimate and the count; everything else gets one row. */
    function serve(estimate: number | null, count: number): void {
      drivers.driver('mysql').sessionRowsFor = (sql) =>
        sql.startsWith('ESTIMATE')
          ? [[estimate]]
          : sql.startsWith('SELECT COUNT')
            ? [[count]]
            : undefined;
    }

    it('counts a small table exactly, even when an estimate is available', async () => {
      serve(500, 480);
      const summary = await viewer.open({ target: target(), table });
      expect(summary.page).toEqual({ offset: 0, pageSize: 100, totalRows: 480 });
      expect(executed().some((sql) => sql.startsWith('SELECT COUNT'))).toBe(true);
    });

    it('shows the estimate of a big table without counting it', async () => {
      serve(2_500_000, 2_400_000);
      const summary = await viewer.open({ target: target(), table });
      expect(summary.page).toEqual({
        offset: 0,
        pageSize: 100,
        totalRows: 2_500_000,
        approximate: true,
      });
      expect(executed().some((sql) => sql.startsWith('SELECT COUNT'))).toBe(false);
    });

    it('counts a filtered view exactly, since a table estimate says nothing about it', async () => {
      serve(2_500_000, 12);
      const summary = await viewer.open({
        target: target(),
        table,
        filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
      });
      expect(summary.page).toEqual({ offset: 0, pageSize: 100, totalRows: 12 });
      expect(executed().some((sql) => sql.startsWith('ESTIMATE'))).toBe(false);
    });

    it.each([null, -1, 0])('falls back to counting when the estimate is %s', async (estimate) => {
      serve(estimate, 77);
      expect((await viewer.open({ target: target(), table })).page?.totalRows).toBe(77);
    });

    it('falls back to counting when the estimate query fails', async () => {
      serve(2_500_000, 79);
      drivers.driver('mysql').failExecuteWhen = (sql) => sql.startsWith('ESTIMATE');
      expect((await viewer.open({ target: target(), table })).page).toEqual({
        offset: 0,
        pageSize: 100,
        totalRows: 79,
      });
    });

    it('keeps the estimate while paging, and replaces it when asked to count', async () => {
      serve(2_500_000, 2_400_000);
      const first = await viewer.open({ target: target(), table });
      await viewer.reload(first.id, { offset: 100 });
      let latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
      expect(latest?.page).toMatchObject({ offset: 100, totalRows: 2_500_000, approximate: true });
      await viewer.reload(latest?.id ?? '', { exactCount: true });
      latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
      expect(latest?.page).toEqual({ offset: 100, pageSize: 100, totalRows: 2_400_000 });
    });

    it('changes the page size, starts again from the first page and remembers it', async () => {
      const first = await viewer.open({ target: target(), table, offset: 300, totalRows: 1000 });
      await viewer.reload(first.id, { pageSize: 500 });
      let latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
      expect(latest?.page).toEqual({ offset: 0, pageSize: 500, totalRows: 1000 });
      expect(executed().at(-1)).toBe('SELECT * FROM "orders" LIMIT 500 OFFSET 0');
      // Paging afterwards keeps the new size, not the setting's.
      await viewer.reload(latest?.id ?? '', { offset: 500 });
      latest = results.forDocument(tableDocumentUri(target(), table)).at(-1);
      expect(latest?.page).toMatchObject({ offset: 500, pageSize: 500 });
    });

    it('keeps the chosen page size when the filter changes', async () => {
      const first = await viewer.open({ target: target(), table, pageSize: 25 });
      await viewer.reload(first.id, {
        filter: { conditions: [{ column: 'a', operator: 'isNull' }] },
      });
      expect(results.forDocument(tableDocumentUri(target(), table)).at(-1)?.page?.pageSize).toBe(
        25,
      );
    });

    it('treats a nonsense page size as at least one row', async () => {
      const summary = await viewer.open({ target: target(), table, pageSize: 0 });
      expect(summary.page?.pageSize).toBe(1);
    });
  });

  describe('viewOf', () => {
    it('tells the connection and table an open view shows', async () => {
      const table = { name: 'orders' };
      await viewer.open({ target: target(), table });
      expect(viewer.viewOf(tableDocumentUri(target(), table))).toEqual({
        target: target(),
        table,
      });
    });

    it('remembers that a view is a view, through paging', async () => {
      const table = { name: 'orders_v' };
      const first = await viewer.open({ target: target(), table, kind: 'view' });
      await viewer.reload(first.id, { offset: 0 });
      expect(viewer.viewOf(tableDocumentUri(target(), table))).toMatchObject({ kind: 'view' });
    });

    it('knows nothing of a document that is no table view', () => {
      expect(viewer.viewOf('file:///query.sql')).toBeUndefined();
    });
  });

  describe('fullQuery', () => {
    it('reads the whole table a view shows, filtered and sorted, without a page', async () => {
      const table = { name: 'orders' };
      await viewer.open({
        target: target(),
        table,
        filter: { conditions: [{ column: 'a', operator: 'notNull' }] },
        sort: { column: 'a', direction: 'desc' },
        offset: 300,
      });
      const query = await viewer.fullQuery(tableDocumentUri(target(), table));
      expect(query?.target).toEqual(target());
      expect(query?.table).toEqual(table);
      expect(query?.sql).toBe('SELECT * FROM "orders" WHERE "a" IS NOT NULL ORDER BY "a" DESC');
      expect(query?.sql).not.toContain('LIMIT');
    });

    it('lists the asked columns and follows a later reload', async () => {
      const table = { name: 'orders' };
      const first = await viewer.open({ target: target(), table });
      const uri = tableDocumentUri(target(), table);
      expect((await viewer.fullQuery(uri, ['a', 'b"c']))?.sql).toBe(
        'SELECT "a", "b"c" FROM "orders"',
      );
      await viewer.reload(first.id, { sort: { column: 'a', direction: 'asc' } });
      expect((await viewer.fullQuery(uri))?.sql).toBe('SELECT * FROM "orders" ORDER BY "a" ASC');
    });

    it('knows nothing of a document that is no table view', async () => {
      expect(await viewer.fullQuery('file:///query.sql')).toBeUndefined();
    });
  });
});

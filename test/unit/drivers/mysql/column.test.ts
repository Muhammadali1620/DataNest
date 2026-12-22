import { describe, expect, it } from 'vitest';
import {
  charsetOf,
  mysqlColumnSql,
  mysqlOptionClauses,
  renameAttributes,
} from '../../../../src/drivers/mysql/column';
import { column, ordersDesign } from '../../../helpers/designs';

const text = column('code', { type: 'varchar', length: '20' });

describe('mysqlColumnSql', () => {
  it('writes the collation only when the table has another one', () => {
    const attributes = { collation: 'latin1_bin' };
    expect(mysqlColumnSql(text, attributes, 'utf8mb4_unicode_ci')).toBe(
      '`code` varchar(20) COLLATE latin1_bin',
    );
    expect(mysqlColumnSql(text, attributes, 'latin1_bin')).toBe('`code` varchar(20)');
    expect(mysqlColumnSql(text)).toBe('`code` varchar(20)');
  });

  it('drops the collation of a column that is no longer text, or names its own', () => {
    const attributes = { collation: 'latin1_bin' };
    expect(mysqlColumnSql(column('code'), attributes, 'utf8mb4_bin')).toBe('`code` int');
    expect(mysqlColumnSql(column('code', { type: 'json' }), attributes, 'utf8mb4_bin')).toBe(
      '`code` json',
    );
    expect(
      mysqlColumnSql(
        column('code', { type: 'varchar character set ascii', length: '9' }),
        attributes,
        'utf8mb4_bin',
      ),
    ).toBe('`code` varchar(9) character set ascii');
  });

  it('keeps INVISIBLE, SRID and a column CHECK, with the comment before the CHECK', () => {
    expect(
      mysqlColumnSql(column('n', { comment: "it's" }), { invisible: true, check: '`n` > 0' }),
    ).toBe("`n` int INVISIBLE COMMENT 'it''s' CHECK (`n` > 0)");
    expect(mysqlColumnSql(column('p', { type: 'point', nullable: false }), { srid: 4326 })).toBe(
      '`p` point NOT NULL SRID 4326',
    );
    expect(mysqlColumnSql(column('p', { type: 'text' }), { srid: 4326 })).toBe('`p` text');
  });

  it('writes a computed column without numbering or default', () => {
    const total = column('total', {
      defaultValue: '0',
      autoIncrement: true,
      generated: { expression: ' price * 2 ', stored: false },
    });
    expect(mysqlColumnSql(total)).toBe('`total` int GENERATED ALWAYS AS (price * 2) VIRTUAL');
    expect(
      mysqlColumnSql(
        {
          ...total,
          type: 'varchar',
          length: '9',
          nullable: false,
          comment: 'c',
          generated: { expression: 'a', stored: true },
        },
        { collation: 'latin1_bin' },
        'utf8mb4_bin',
      ),
    ).toBe(
      "`total` varchar(9) COLLATE latin1_bin GENERATED ALWAYS AS (a) STORED NOT NULL COMMENT 'c'",
    );
  });
});

describe('column helpers', () => {
  it('names the character set of a collation', () => {
    expect(charsetOf('utf8mb4_uca1400_ai_ci')).toBe('utf8mb4');
    expect(charsetOf('binary')).toBe('binary');
  });

  it('renames the column inside its CHECK', () => {
    expect(renameAttributes({ check: 'json_valid(`a`)', invisible: true }, 'a', 'b`c')).toEqual({
      check: 'json_valid(`b``c`)',
      invisible: true,
    });
    const same = { check: '`a` > 0' };
    expect(renameAttributes(same, 'a', 'a')).toBe(same);
    expect(renameAttributes({ collation: 'x' }, 'a', 'b')).toEqual({ collation: 'x' });
  });

  it('writes the asked properties, leaving out empty ones; an emptied row format is DEFAULT', () => {
    const all = ['engine', 'collation', 'rowFormat', 'autoIncrement'] as const;
    const design = (options: Record<string, string>) =>
      ordersDesign({
        options: { engine: '', collation: '', rowFormat: '', autoIncrement: '', ...options },
      });
    expect(
      mysqlOptionClauses(
        design({
          engine: ' Aria ',
          collation: 'utf8mb4_bin',
          rowFormat: 'PAGE',
          autoIncrement: '7',
        }),
        all,
      ),
    ).toEqual([
      'ENGINE = Aria',
      'AUTO_INCREMENT = 7',
      'COLLATE = utf8mb4_bin',
      'ROW_FORMAT = PAGE',
    ]);
    expect(mysqlOptionClauses(design({}), all)).toEqual(['ROW_FORMAT = DEFAULT']);
    expect(mysqlOptionClauses(design({ engine: 'Aria' }), ['collation'])).toEqual([]);
    expect(mysqlOptionClauses(ordersDesign(), all)).toEqual([]);
  });
});

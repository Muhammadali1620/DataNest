// One column as MySQL and MariaDB write it, for CREATE and ALTER alike. A column is
// always rewritten whole, so what the designer does not show (collation, INVISIBLE, a
// MariaDB column CHECK, …) has to be written again or it is lost (D179).

import type { ColumnAttributes } from '../../core/model/objects';
import type { ColumnDesign, TableDesign } from '../../shared/table-design';
import { columnSql } from '../common/design-sql';
import { mysqlDefault } from './defaults';
import { quoteIdentifier, quoteString } from './quote';

/** Types that have a collation; MariaDB's JSON sets its own. */
const TEXT_TYPE = /^(national\s+)?(char|varchar|tinytext|text|mediumtext|longtext|enum|set)\b/iu;
const SPATIAL_TYPE =
  /^(geometry|point|linestring|polygon|multi(point|linestring|polygon)|geom(etry)?collection)\b/iu;
/** A collation typed together with the type wins over the one the column had. */
const OWN_COLLATION = /\b(collate|charset|character\s+set)\b/iu;

/** `utf8mb4_bin` → `utf8mb4`: every collation is named after its character set. */
export function charsetOf(collation: string): string {
  return collation.split('_', 1)[0] ?? collation;
}

/** The attributes of a column under its new name: a CHECK names the column itself. */
export function renameAttributes(
  attributes: ColumnAttributes,
  from: string,
  to: string,
): ColumnAttributes {
  return attributes.check === undefined || from === to
    ? attributes
    : {
        ...attributes,
        check: attributes.check.replaceAll(quoteIdentifier(from), quoteIdentifier(to)),
      };
}

/**
 * The whole definition. `tableCollation` is the table's collation once the statement has
 * run: a column that follows it says nothing of its own, so it reads as it did before.
 */
export function mysqlColumnSql(
  column: ColumnDesign,
  attributes: ColumnAttributes = {},
  tableCollation?: string,
): string {
  const type = column.type.trim();
  const { collation, invisible, srid, check } = attributes;
  const ownCollation =
    collation !== undefined &&
    collation !== tableCollation &&
    TEXT_TYPE.test(type) &&
    !OWN_COLLATION.test(type);
  return columnSql(column, {
    quote: quoteIdentifier,
    afterType: () => (ownCollation ? `COLLATE ${collation}` : ''),
    computed: ({ generated }) =>
      generated === undefined
        ? ''
        : `GENERATED ALWAYS AS (${generated.expression.trim()}) ${generated.stored ? 'STORED' : 'VIRTUAL'}`,
    autoIncrement: () => 'AUTO_INCREMENT',
    defaultSql: mysqlDefault,
    trailer: () =>
      [
        invisible === true ? 'INVISIBLE' : '',
        srid !== undefined && SPATIAL_TYPE.test(type) ? `SRID ${srid}` : '',
        column.comment === '' ? '' : `COMMENT ${quoteString(column.comment)}`,
        check === undefined ? '' : `CHECK (${check})`,
      ]
        .filter((part) => part !== '')
        .join(' '),
  });
}

/** Table properties in the order SHOW CREATE TABLE prints them; `names` picks some. */
export function mysqlOptionClauses(
  design: TableDesign,
  names: readonly ('engine' | 'collation' | 'rowFormat' | 'autoIncrement')[],
): string[] {
  const { options } = design;
  if (options === undefined) {
    return [];
  }
  const clauses: string[] = [];
  const add = (name: (typeof names)[number], keyword: string, empty = ''): void => {
    const value = options[name].trim() === '' ? empty : options[name].trim();
    if (names.includes(name) && value !== '') {
      clauses.push(`${keyword} = ${value}`);
    }
  };
  add('engine', 'ENGINE');
  add('autoIncrement', 'AUTO_INCREMENT');
  // The character set follows from the collation on both servers.
  add('collation', 'COLLATE');
  add('rowFormat', 'ROW_FORMAT', 'DEFAULT');
  return clauses;
}

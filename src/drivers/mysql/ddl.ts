// Structure changes in MySQL and MariaDB. Views are renamed with RENAME TABLE too.

import type { ObjectRef, RelationKind, TableRef } from '../../core/model/objects';
import type { SchemaDdl } from '../driver';
import { columnList, createTableSql, foreignKeySql, primaryKeySql } from '../common/design-sql';
import { mysqlAlterTable } from './alter';
import { mysqlChangeCheck } from './checks';
import { mysqlColumnSql, mysqlOptionClauses } from './column';
import { mysqlReplaceObject } from './replace';
import { quoteIdentifier, quoteString, quoteTable } from './quote';

const TYPES = [
  'int',
  'int unsigned',
  'bigint',
  'bigint unsigned',
  'smallint',
  'tinyint',
  'decimal',
  'float',
  'double',
  'boolean',
  'bit',
  'char',
  'varchar',
  'text',
  'mediumtext',
  'longtext',
  'json',
  'date',
  'time',
  'datetime',
  'timestamp',
  'year',
  'binary',
  'varbinary',
  'blob',
  'longblob',
  'enum',
  'set',
];

function qualified(object: { database?: string; name: string }): string {
  return quoteTable(
    object.database === undefined
      ? { name: object.name }
      : { database: object.database, name: object.name },
  );
}

export const mysqlDdl: SchemaDdl = {
  createDatabase: (name) => `CREATE DATABASE ${quoteIdentifier(name)}`,
  dropDatabase: (name) => `DROP DATABASE ${quoteIdentifier(name)}`,
  designer: {
    columnComments: true,
    tableComment: true,
    types: TYPES,
    reorder: true,
    autoIncrement: true,
    foreignKeys: true,
    uniqueIndexes: true,
    computedColumns: true,
    tableOptions: true,
  },
  alterTable: mysqlAlterTable,
  changeCheck: mysqlChangeCheck,
  createTable: (table, design, background) => {
    const columns = design.columns.map((column) =>
      mysqlColumnSql(
        column,
        background?.columnAttributes?.get(column.original ?? column.name),
        design.options?.collation,
      ),
    );
    // MySQL keeps indexes and keys inside CREATE TABLE.
    const indexes = design.indexes.map(
      (index) =>
        `${index.unique ? 'UNIQUE KEY' : 'KEY'} ${quoteIdentifier(index.name.trim())} ${columnList(design, index.columns, quoteIdentifier)}`,
    );
    const keys = design.foreignKeys.map((key) =>
      foreignKeySql(
        design,
        key,
        quoteIdentifier,
        quoteTable({
          ...table,
          ...(key.targetSchema === undefined ? {} : { database: key.targetSchema }),
          name: key.targetTable.trim(),
        }),
      ),
    );
    const options = [
      ...mysqlOptionClauses(
        design,
        // A row format is written only when one was picked: nothing has to be reset here.
        design.options?.rowFormat.trim() === ''
          ? ['engine', 'autoIncrement', 'collation']
          : ['engine', 'autoIncrement', 'collation', 'rowFormat'],
      ),
      ...(design.comment === '' ? [] : [`COMMENT = ${quoteString(design.comment)}`]),
    ];
    return [
      createTableSql(
        quoteTable({ ...table, name: design.name.trim() }),
        [...columns, ...primaryKeySql(design, quoteIdentifier), ...indexes, ...keys],
        options.map((option) => ` ${option}`).join(''),
      ),
    ];
  },
  dropRelation: (table: TableRef, kind: RelationKind) =>
    `DROP ${kind === 'table' ? 'TABLE' : 'VIEW'} ${quoteTable(table)}`,
  renameRelation: (table, _kind, newName) =>
    `RENAME TABLE ${quoteTable(table)} TO ${quoteTable({ ...table, name: newName })}`,
  truncateTable: (table) => `TRUNCATE TABLE ${quoteTable(table)}`,
  dropObject: (object: ObjectRef) => {
    switch (object.kind) {
      case 'table':
      case 'view':
        return `DROP ${object.kind === 'table' ? 'TABLE' : 'VIEW'} ${qualified(object)}`;
      case 'function':
      case 'procedure':
      case 'trigger':
      case 'event':
      case 'sequence':
        return `DROP ${object.kind.toUpperCase()} ${qualified(object)}`;
    }
  },
  replaceObject: (object, statements, original) => mysqlReplaceObject(object, statements, original),
};

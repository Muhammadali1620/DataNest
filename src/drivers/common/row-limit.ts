// What happens when a statement returns more rows than were asked for (V17.4). Stopping
// the server saves it the work, but a stopped statement is undone: `INSERT … RETURNING`
// would report success and write nothing. So only a statement that just reads is stopped;
// the rows of any other are read to the end and dropped.

import { isReadOnlyStatement } from '../../core/sql/read-only';
import { syntaxOf } from '../../core/sql/tokenizer';
import type { DriverId } from '../../shared/connection';

export function mayStopEarly(sql: string, driver: DriverId): boolean {
  return isReadOnlyStatement(sql, syntaxOf(driver));
}

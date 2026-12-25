# Results and editing

## The grid

Results open beside the SQL editor, or under it with the `datanest.results.position`
setting set to `below`, one tab per run (a document keeps its last 20). The
grid draws only the rows on screen, so a result of a million rows scrolls as smoothly as
one of ten; the rows themselves stay in the extension, and the page asks for the ones it
shows. Values keep their precision: a `BIGINT`, a `DECIMAL` or a timestamp is shown,
copied and exported exactly as the server sent it.

- **Sort** by clicking a header: ascending, descending, then the server's order again.
  Sorting covers every row, not just the ones on screen.
- **Find in results** searches every cell of every row; `Enter` and `Shift+Enter` step
  through the matches.
- **Columns**: drag a header by any part of it to put the column elsewhere: only what is on
  screen changes, never the table. Drag the line between two headers to resize, double-click
  it to fit the content. The **Columns** button hides, shows and pins columns.
- **Density**: the purple button in the toolbar makes the rows compact, normal or
  comfortable (24, 32 or 40 px) and sets the widest a column gets on its own (240 to
  900 px). It applies at once and is remembered. Defaults for everyone:
  `datanest.results.rowHeight` and `datanest.results.maxColumnWidth`.
- **Value panel** (`F4`): long text, pretty-printed JSON, a hex dump of binary data, images
  stored in BLOBs. **Record card** (`Shift+F4`): the focused row as a form.
- A foreign key cell links to the row it points at: the arrow in the cell, `Alt+click` or `F12`.
- Spatial values of MySQL and MariaDB show as text — `SRID=4326;POINT(1.5 -2)` — rather
  than bytes. They are shown, not edited.
- The value panel saves a cell to a file (**Save to File…**): a BLOB byte for byte, other
  values as UTF-8 text.

## Selecting and copying

Drag over the cells, or use the arrow keys with `Shift`, for a block; a drag past the edge
scrolls. `Ctrl+click` (`Cmd+click`) adds a cell anywhere or takes one out, and a drag with
`Ctrl` adds a block. `Ctrl+A` selects all. `Ctrl+C` copies the selection as TSV, ready to paste
into a spreadsheet: cells of one column come one per line, and scattered cells keep their
rows and columns with blanks between them. When more than one
cell is selected, the bar above the grid shows how many hold a value and, for numbers, their
sum, average, smallest and largest — exact for integers and decimals, marked `≈` when a
floating-point value is in the mix. **Copy as** offers
CSV, JSON, Markdown, SQL `INSERT` or `UPDATE` statements and an `IN (…)` list.
**Export Result** writes the whole result to CSV, JSON, SQL, Markdown or Excel.

## Editing rows

A result that comes from one table with a primary key (or another way to find a row
again) can be edited in place:

- `Enter` or `F2` (or a double click) edits a cell, with an editor that fits the column —
  a checkbox for booleans, a list for enums, a date for dates. **Set NULL** and
  **Set DEFAULT** are in the edit bar; `Delete` sets `NULL`.
- `Insert` adds a row; **Duplicate** copies the selected ones; `Ctrl+Delete` marks rows for
  deletion (and **Restore** takes the mark off).
- **Load from File…** in the value panel puts a file into a cell: its bytes into a binary
  column, its text into a text or JSON column (up to 16 MB).
- Changes wait, marked in the grid, until you save them: **Preview SQL** shows the
  statements, `Ctrl+S` saves them all in one transaction — on an error nothing is saved
  and the row that failed is shown. **Discard** throws them away.

Each change finds its row by the key and checks that the row is still what you saw, so
someone else's change is never overwritten silently.

A table without a primary or unique key can be edited too when the result shows all of its
columns (the badge says **Editable by values**): a row is found by all its values that
compare exactly — not floating-point numbers, binaries, JSON or large objects. If those
values match more than one row, nothing is saved, and you are told why.

## Tables page by page

**Open Table** shows a table a page at a time (`datanest.pageSize` rows, 200 by default).
Sorting and the filter bar (`column`, operator, value — or your own `WHERE` text) run on
the server, over the whole table. The row count is the server's fast estimate until you
press **Count**; **Load all** reads every row (after a question when there are many).
The page size menu has **Custom…** for any number of rows. Filter conditions are joined by
**AND**; click the word between two conditions to make it **OR** (`a AND b OR c` reads
`(a AND b) OR c`, as in SQL; the free `WHERE` text is always ANDed to the whole filter).

The `WHERE` field is for a condition of your own, without the word itself:
`deleted_at = 0 AND file LIKE '%.mp4'`. While you type it offers the columns, the operators
and the values seen in the loaded rows (`Ctrl+Space` brings the list back, `Tab` or `Enter`
takes the marked line). It forgives: column names and commands may be in any case, a value of
one word may lack its quotes (`status = new`), as may a date (`created > 2026-12-01`), and
a leading `WHERE` or a `;` at the end is dropped. The line above the grid shows the SQL that
ran. When the server refuses the condition, its message is under the field and the rows stay.

A bar above the SQL line of a table opens its other pages: **Properties**, **ER diagram**,
**Test data**, **Compare**, **⋯** (DDL, dump to SQL, copy to another connection) and the
table's **history**. The **Tools** button at the right of the toolbar opens the Tools page,
**Refresh** reads the rows again at once, and the clock in the Connections view title opens the
history of every statement.

Right-click a cell for copy, edit, duplicate, set NULL or empty, load from or save to a file,
and filters built from the cell's value; right-click inside any text box for cut, copy, paste,
select all, undo and redo. The value dialog colours JSON and XML/SVG and closes `{ [ ( < " '`
as you type, like an editor.

## The SQL line

The line above the grid shows the statement that ran; edit it and press `Ctrl+Enter`. While you
type it suggests what a SQL file would: tables, columns, functions, keywords. `Ctrl+Space`
shows the list, `Enter` or `Tab` takes the marked entry, `Esc` closes it.
Names may be typed in any case: `select * from users where fullname = 'Ann'` runs as
`select * from "Users" where "fullName" = 'Ann'` where the server tells case apart. Only a name
it would refuse is changed, and only when one table or column can be meant; the line then shows
what ran. `datanest.completion.enabled` turns the suggestions off here too.

## Editing many cells

An edit goes to every selected cell. **Delete** (or **Set NULL** and **Set empty string** in the
cell menu) changes the whole selection, and **Ctrl+D** (**Fill down**) copies the top cell of the
selection into the cells under it, column by column. **Fill selection…** (the button of the edit
bar, or the cell menu) opens a window with more ways to fill:

- one value, NULL, or the column's default;
- the top cell, copied down;
- a **series of numbers**: a start, a step (negative or decimal is fine), the least number of
  digits (`007`) and a text around the number, e.g. `user{n}@example.com`;
- a **series of dates**: a start (`2024-01-31`, with an optional time of day), a step and a unit
  (days, weeks, months, years). A month step keeps the last day of a short month.

The window shows the first values before anything is written. Each cell is an ordinary edit, so
the column's type decides whether the text is accepted: cells that refuse (a computed column,
NULL in a NOT NULL column, `abc` in an integer column) are skipped and counted, and the fill
fails only when no cell took it. Nothing reaches the database until you save, and **Revert**
undoes the fill. One fill covers up to 100,000 cells.

## Spatial values

Geometry and geography columns show their value as text: `SRID=4326;POINT(13.4 52.5)`, or
`POLYGON((0 0, 4 0, 4 4, 0 0))` when there is no SRID. This holds for MySQL, MariaDB and for
PostgreSQL with PostGIS, which is looked up once when the connection opens. A cell is
edited and copied as that text, and PostGIS reads it back as the same value. A value the
reader does not know (a circular string, a TIN) stays what the server sent.

Dumps and table copies write a MySQL or MariaDB geometry in the form the server keeps it, so
it comes back exactly, whichever SRID it has; PostGIS reads the text itself. Between the two
kinds of database the coordinates travel in the order the source stores them: for a
geographic SRID MySQL keeps the east-west axis first, as PostGIS does, so points keep their
place.

## Pin and history

**Pin** (the pin button of the toolbar, or **Pin or Unpin Result** in the Command Palette)
keeps a result: running the query again shows the new result in a tab beside it instead of
replacing it, and the oldest results no longer push it out. A pinned result is marked with a
pin on its tab. Unpin it to let the next run replace it again.

A result that a re-run replaced is not lost. **Result History** (the clock button, or the
Command Palette) lists the last ten such results of the editor; pick one to bring it back as a
tab, with all its rows. The history lives in memory only and is the first thing given up when
results take too much of it; closing the editor clears it.

## Charts

**Chart of Result** (the **Chart** button, or the Command Palette) draws the current
result as lines, bars or a pie in a tab beside it. DataNest guesses the labels and values
from the columns; change the type, the label column, the value columns and how equal
labels are combined (sum, average, count, minimum, maximum). Save the chart as SVG or PNG.
The chart is drawn from a copy of the rows at the moment it was opened.

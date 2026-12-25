# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow [SemVer](https://semver.org/).

## [2.6.0] - 2026-12-25

### Added

- SQL line above a result: suggestions while you type, the same as in a SQL file: tables, columns, functions, keywords and templates. `Ctrl+Space` shows them, `Enter` or `Tab` takes one, `Ctrl+Z` takes it back.
- SQL line above a result: table and column names may be typed in any case. `select * from users where fullname = 'Ann'` finds `"Users"` and `"fullName"` in PostgreSQL, Oracle, ClickHouse, Cassandra and InfluxDB, and tables in MySQL and MariaDB. Only a name the server would refuse is changed.

### Fixed

- SQL completion: after the name of a table come `WHERE`, `ORDER BY`, `LIMIT` and the other clauses; only more tables were offered there.
- SQL completion: `CURRENT_DATE` in PostgreSQL and `SYSDATE` and `SYSTIMESTAMP` in Oracle are inserted without parentheses, which the servers refuse.

## [2.5.0] - 2026-12-24

### Added

- Table filter: the `WHERE` field offers columns, operators, values seen in the loaded rows, `AND` and `OR` while you type (`Ctrl+Space` brings the list back).
- Table filter: the `WHERE` field forgives. Column names and commands may be in any case, a value of one word or a date may lack its quotes, `"text"` in double quotes is read as text, and a leading `WHERE` or a `;` at the end is dropped. Its example is made of the table's own columns.
- Result grid: `Ctrl+click` (`Cmd+click`) adds a cell to the selection or takes it out, and a drag with `Ctrl` adds a block. Copy, Copy as, the totals, Set NULL, Fill and the row actions work on everything that is selected. A drag past the edge scrolls. Ctrl+C says how many cells were copied.

### Changed

- Table filter: when the server refuses a filter, its message is shown under the field and the rows stay, instead of an error in place of the whole table.
- Result grid: a column is moved by dragging any part of its header (only on screen, the table does not change). Dragging was still off for those who had saved their view while it was off by default; it is on now, and the switch in View turns it off.
- Result grid: `Ctrl+click` on a foreign key cell selects it like any other cell. The related row opens with `Alt+click`, `F12` or the arrow in the cell.
- Export, All Rows: the rows are read on the editor's own connection, so what you export is what you queried. If the editor has since switched its database, schema or server, the export says so and stops.

### Fixed

- Result grid: dragging over cells selects the cells, not the text in them, and the separator between two headers can be caught on the line itself.
- Menus, the View settings, the column filter and dialogs are always drawn above the page; they could end up under the filter fields and the rows.
- An edited connection no longer keeps its open sessions on the old server, with the old login: they are reopened with the new settings. An editor with an open transaction asks first. Edits of rows read from the old server are not saved to the new one.
- Pages of Redis, MongoDB, etcd, Kafka, RabbitMQ and ZooKeeper that are already open follow a connection that becomes read-only or production.
- Cancel pressed while the connection is still being opened stops the statement; it used to run anyway.
- Dumps, dialogs and long commands on the pages no longer "time out" after 30 seconds while they are still running; Cancel and Stop stay available.
- etcd and ZooKeeper with Watch on: saving and refreshing take the new revision, and the ACL editor stays open while other things change.
- Redis, etcd and ZooKeeper: text you are typing is no longer lost when you set a TTL, a lease or rename the key.
- Kafka and RabbitMQ: the details show the payload of the message that is chosen, and a message whose hex is not valid can no longer be sent with an older content.
- Kafka: a topic made a moment ago, or one whose broker was restarted, opens after a short wait instead of failing with "This server is not the leader for that topic-partition".
- Connection form: a hidden port or proxy no longer blocks saving a MongoDB or Redis connection.
- Server monitor: switching between session and global settings while they load shows the chosen ones.
- Chart tooltips are not cut off at the right edge; the headers of Kafka, RabbitMQ, MongoDB and the compare pages fit a narrow column.
- Query variables: a negative number after a minus (`10-:x`) no longer starts a comment that hides the rest of the line.
- MySQL: `END$$` ends a statement when the delimiter is `$$`, as in phpMyAdmin exports.
- ClickHouse: `USE` with a comment around it is noticed; the next statements ran in the old database.
- SQLite table designer: a rebuild keeps the condition of partial indexes, and renaming a column no longer breaks triggers that name a column of the same name in another table.
- SQL Server: applying a changed procedure, function or view keeps the permissions granted on it. PostgreSQL: applying a view keeps its options, such as `security_invoker`, and its definition shows them.
- Oracle: `TIMESTAMP WITH LOCAL TIME ZONE` is shown with its zone and is no longer shifted when copied or dumped. Large numbers in `JSON` columns keep every digit, as do large integers in InfluxDB.
- MongoDB: `ISODate("…")` without a zone is read as UTC, as in mongosh. Importing a collection of large documents no longer goes over the server's limit.
- JSON export keeps every digit of the numbers inside JSON columns. Copying tables keeps the years 0001 to 0099. The data comparison script leaves out binary values too large to be read whole, with a comment, instead of writing them cut.
- SQL dumps of SQL Server and Oracle carry on the identity numbering from where it stood, so the numbers of deleted rows are not given out again. Oracle keeps the step too.
- Redis values that start with a byte order mark keep it on export and edit.
- Open in terminal: a named instance of SQL Server is opened by its name, and ClickHouse behind a tunnel is no longer mixed up with a local server.

### Security

- Passwords in `CREATE USER … IDENTIFIED WITH … BY` are masked in the log and the history, and passwords quoted in a server's error message are masked in the history.

## [2.4.0] - 2026-12-22

### Added

- Table designer for MySQL and MariaDB: computed columns. A column can be a default, virtual or stored; its expression is typed next to it, and it can be added, changed, moved, indexed and dropped like any other ([#3](https://github.com/Muhammadali1620/DataNest/issues/3)).
- Table designer for MySQL and MariaDB: the storage engine, the collation (with an option to convert the existing columns), the row format and the next AUTO_INCREMENT number ([#3](https://github.com/Muhammadali1620/DataNest/issues/3)). The SQL tab warns when the server will rewrite the whole table or the engine has no transactions.

### Fixed

- Table designer for MySQL and MariaDB: changing anything about a column no longer resets what the page does not show: its character set and collation, `INVISIBLE`, the SRID of a spatial column and, in MariaDB, a `CHECK` written in the column. A MariaDB `JSON` column lost both its collation and its JSON check that way.
- MySQL 8: editing a column whose default is an expression with a text in it (such as `(concat('a', 'b'))`) no longer fails with a syntax error.
- MariaDB: a check that belongs to a column can be dropped from the Checks tab.
- MySQL and MariaDB: an index with a prefix length or a descending part is kept as it is instead of losing them when it was renamed.
- Duplicate Table on MySQL and MariaDB keeps computed columns, collations, the engine and the row format, and the report names the indexes that were left out.
- The table designer opens tables with very long enums, defaults or comments.
- Saving edited rows after `USE` or `SET search_path` no longer writes into a table of the same name in the other database or schema: nothing is saved, and the message says why. After the switch, a query is edited in the table it really read. In SQL Server, a table of another database (`other.dbo.t`) is no longer edited as one of the current database.
- A row limit no longer undoes what a statement wrote: `INSERT … RETURNING` with more rows than the limit was rolled back in PostgreSQL and MariaDB while the page reported success. In PostgreSQL a cut query no longer breaks the transaction you have open.
- A result cut at the row limit says so again.
- Read-only connections and the production warning see T-SQL statements written one after another without a semicolon (`SELECT 1 DROP TABLE t`). `SELECT REPLACE(…)` is no longer taken for a change.
- Refresh and Auto refresh leave statements that may change data alone; an `INSERT … RETURNING` used to run again every few seconds. Auto refresh also waits while you type a value.
- Ticked rows are cleared when the rows are sorted or saved, and in MongoDB when the page changes: Delete could hit other rows.
- Inserting a row with the form: trying again after an error no longer inserts the row twice.
- The cell editor keeps line breaks (such a value opens in its dialog), and Enter in an untouched `NULL` cell no longer turns it into an empty text.
- Edits made while a save is running are refused instead of being lost, and a result with unsaved edits is no longer dropped when many results pile up.
- The record form keeps the focus and what is typed after each edit.
- Ctrl+C copies every selected row, up to 100,000, instead of silently stopping at 2,000.
- Results with very long statements, long enums, `NaN` and infinity, or texts over a million characters are shown. The Reversed layout works with two columns of one name.
- The column filter finds long values by the whole of them. PostgreSQL arrays, infinite dates and SQL Server's `time(7)` can be edited. Redis JSON values keep big numbers as they are.
- SQLite: a change that rebuilds the table keeps collations, descending indexes, the order of the primary key, deferred foreign keys, defaults that are expressions and the `AUTOINCREMENT` counter, and switches foreign keys back on. The inner tables of a full-text table are not listed.
- PostgreSQL and SQL Server: changing the type of a text column keeps its collation. PostgreSQL: keys and indexes on names that need quotes (`"Id"`) are recognised, and array types with a length are written correctly.
- Servers: replacing a file (upload, download, copy, saving from the editor) keeps the old one until the new content is whole, so a lost link or a cancel no longer leaves a cut or missing file. The owner, the rights and links stay.
- Two windows open at once no longer overwrite each other's connections, folders, servers and query history.
- Redis: restoring keys with "overwrite" deletes the old key only once its replacement is ready.
- Export of all tables asks before it replaces files, stops when cancelled, and no longer waits for a click after every table.
- JSON import finds keys that first appear far into the file; one that comes even later is reported instead of being left out.
- Data comparison tells big numbers inside JSON apart.
- SQL dumps of PostgreSQL: the rows of a partitioned table or of a table others inherit from are written once instead of twice, and partitions come back as partitions, with one chosen parent bringing all of its partitions. Foreign tables no longer stop the dump, and composite and range types are written, each after the types it is built on.
- SQL dumps of SQL Server: tables with a `rowversion` column load again, temporal tables come back with their history, and alias and table types are written before what uses them. Copying a table with a `rowversion`, importing into it and filling it with test data work too.
- SQL dumps of Oracle: tables with a `GENERATED ALWAYS` identity load again, and the column stays what it was.
- SQL dumps keep where sequences stand (PostgreSQL, SQL Server, MariaDB): a sequence of its own used to start over, so new rows ran into existing numbers. MariaDB sequences are now part of the dump.
- SQL dumps put functions, procedures and views in an order they can be created in, also when they need each other or when a table's default or check calls a function.
- PostgreSQL functions with a `BEGIN ATOMIC` body run as one statement from the editor and from a SQL file, and the constructors of range types are no longer listed among your functions.
- Moving a column by rebuilding the table (PostgreSQL, SQL Server, Oracle) creates triggers after the rows are back, so they no longer act on every row.
- An editor closed, or Disconnect chosen, while a connection is being opened no longer leaves the connection open.

### Security

- `mysql2`, `tedious`, `mongodb` and other libraries are updated to versions without known high-severity vulnerabilities.

## [2.3.0] - 2026-12-04

### Added

- Import Connections from .env understands Laravel Sail: in a Sail project, connections to the `mysql`, `mariadb`, `pgsql`, `redis`, `valkey` and `mongodb` services go to `127.0.0.1` on the port Docker publishes (`FORWARD_DB_PORT`, `FORWARD_REDIS_PORT`, `FORWARD_VALKEY_PORT`, `FORWARD_MONGODB_PORT`, else the port in the `.env`). Inside a dev container the `.env` is taken as it is ([#1](https://github.com/Muhammadali1620/DataNest/issues/1)).
- The `datanest.results.position` setting opens the results of a SQL editor below it instead of beside it, in the editor group already there or a new one ([#2](https://github.com/Muhammadali1620/DataNest/issues/2)).

## [2.2.0] - 2026-11-03

### Added

- Servers: the jump hosts of a server can be filled from another saved server ("Saved server" above the jump host's fields), with its saved password. The server being edited is not offered, and a server already picked for another hop of the chain is not offered twice; the same rule holds in the connection form.

## [2.1.0] - 2026-11-03

### Added

- Connections: an SSH tunnel and each of its jump hosts can be filled from a server saved in Servers: pick it in "Saved server" and the host, port, user, sign-in method, key file, jump hosts and proxy of that server are filled in, with its saved password or key passphrase. "Enter manually" and every field stay available, and a saved password is never sent to a host you changed after picking.

### Changed

- The usual ports are already typed into the port fields of an SSH server (22) and of a proxy (1080 for SOCKS5, 8080 for HTTP; they follow the proxy type until you type your own), instead of only being named under the field.
- The extension page describes Servers and shows three new screenshots of them.

## [2.0.1] - 2026-11-03

### Fixed

- The changelog shown with the extension no longer starts with an empty "Unreleased" heading.

## [2.0.0] - 2026-11-03

### Added

- Kafka: the schema registry can be signed in to with a user and password of its own or a Bearer token, kept like the connection's password; the connection's login is not sent to a registry told to use its own.
- Kafka: Protobuf messages read the types of the files their schema imports (through the registry's references, and the well-known google.protobuf types). RabbitMQ: operator policies next to the ordinary ones, and the description, tags and default queue type of a virtual host. SQLite on a server through the sqlite3 program keeps whole numbers beyond 2^53 whole.
- The pages of etcd, Kafka, ZooKeeper and RabbitMQ look like the rest of the extension: the mark of the database in the header, colours from the theme, and the shared capsule and danger button.
- Servers: "Add server" opens a form in the editor, like a new connection, with Test connection (SSH login and SFTP), jump hosts, a proxy and SSH algorithms; "Edit server" opens the same form and keeps a saved password you leave empty.
- etcd: watch every key under a folder from the tree, "etcd Cluster and Snapshot…" (members, alarms, and the whole store saved to a file with its checksum checked). RabbitMQ: a cluster page with nodes and how much of their memory, file descriptors, sockets and processes they use, limits of connections and queues for a virtual host, and policies made from fields.
- Kafka: show Avro, Protobuf and JSON Schema messages decoded through a schema registry (a Confluent-compatible one, set in the connection), manage the cluster's access rules (ACLs), and look at and change the settings of a topic or a broker.
- Servers: compare a file with a file of another server, and give or read owners and groups by name (taken from the server's own passwd and group files). SQLite files on a server can be changed through the sqlite3 program when Python 3 is missing, and reads inside an open transaction now show its changes.
- SQLite files on a server can be changed without sending the file back: tick "Allow changes" in the SSH settings of a SQLite connection, and statements that change the file run on the server through Python 3 there (its own SQLite takes the locks); the copy you browse is made again after a change.
- etcd and ZooKeeper: watch a key or znode live from its page (changes are listed as they happen), turn etcd authentication on and off from "Users and Roles", and give a ZooKeeper ACL to every znode below.
- Grafana Loki: check over TLS and follow a query with no time limit (`# tail: forever`). RabbitMQ: make and delete virtual hosts, change a user's password or tags (the password is kept when only the tags change), and live graphs of a queue's messages and rates.
- Servers: move files between servers and drag them inside the tree, change permissions and owner of a whole folder, compare a file with a local one, and set jump hosts and a proxy when adding or editing a server.
- Kafka: follow a topic live, reset a consumer group's offsets (to the start, the end, an offset or a moment), kafka:// URLs, favorites on connections, topics and groups, and a note about tunnels in the connection form.
- ZooKeeper: ACL editor, zookeeper:// URLs, session timeout in the connection form, server version in the tree, stars on znodes. etcd: stars on keys and folders, keep-alive for a key's lease while its page is open, "etcd Users and Roles…".
- Grafana Loki: follow a query live with `# tail:`, and commands that set `# range:` and `# tail:` of the open query. RabbitMQ: make and remove bindings, see the consumers of a queue, and an Administration page per virtual host with connections, users and permissions, and policies.
- Apache ZooKeeper: connect to one or several servers (digest sign-in, chroot, TLS) and browse the znodes as a tree, a page at a time. A znode opens on a page with its data, stat, ACL and children; saving checks the version so a change made meanwhile is never overwritten. Create a child (persistent, sequential or container), go to a znode by path, and delete a znode with everything below it. A znode the ACL hides is shown locked. `datanest.zookeeper.childrenPerLoad` sets the page size.
- Grafana Loki: connect to a Loki server over HTTP (basic authentication, a bearer token and a tenant), browse labels and their values in the tree, and run LogQL in the editor. Log lines come as rows (time, exact nanosecond stamp, labels as JSON, line) and metric queries as samples. A `# range: 6h` comment above a query sets its time window, and a comment-only statement (or the connection's Init SQL) sets the session's defaults. Loki is only read, and at most 5000 lines come back per query.
- RabbitMQ: browse a broker through its management plugin's HTTP API. The tree lists virtual hosts with their queues (coloured by how many messages wait) and exchanges; a queue opens on a page with its counts, properties, arguments and bindings, and Look at the first messages shows them without taking any (each is fetched and put back at once). Publish a message to a queue or an exchange, create and delete queues and exchanges, and remove all messages of a queue; a read-only connection offers no change, and production asks first.
- Apache Kafka: connect to a cluster with its bootstrap brokers (SASL PLAIN or SCRAM, TLS) and browse topics, partitions and consumer-group lag in the tree. A topic opens on a page that reads the last messages of a partition, from an offset or from a time, shows key, value and headers, and sends a message or a tombstone. Reading never moves what a consumer group has read: it uses a throw-away group and commits nothing. `datanest.kafka.showInternalTopics` lists the cluster's own topics.
- Apache Cassandra: connect to a node's CQL port (9042), browse keyspaces, tables and materialized views with their partition and clustering keys, and run CQL in the editor with completion, `CONSISTENCY` and exact large numbers. Collections and user-defined types appear as JSON. There is no read-only mode on the server: DataNest refuses the changing statements itself. Rows are changed with CQL, not in the grid.
- InfluxDB 2.x: connect with an API token, browse buckets, measurements, tags and fields in the tree, and run InfluxQL or Flux in the editor (the first word tells which). Results stream into the grid with their types, large integers stay exact, long queries can be cancelled. Writing points is not supported; a read-only token is the strict way to keep data safe.
- Neo4j: connect to a Neo4j server (5.19 or newer) over its HTTP port and query it with Cypher in the editor, with completion, `//` comments and exact large integers. The tree lists labels as tables and relationship types as `[TYPE]`, with their properties, indexes and constraints; open one to page, sort and filter it. Nodes, relationships and paths appear as JSON. A read-only connection is enforced by the server itself; the table cannot be edited, because a graph is changed with Cypher.
- Open Terminal on a saved server or one of its folders: a real shell in the editor's terminal panel (colours, full-screen programs, Ctrl+C, resizing), starting in the folder you opened it on, using the server's jump hosts, proxy and algorithms. After the shell ends or the link drops, any key logs in again. Run Command on Server… runs one command and shows its output in an output channel. A server marked read-only asks for confirmation first.
- etcd: browse an etcd v3 cluster over its HTTP/JSON gateway. Key names become folders at "/", read a page at a time with the number of keys below each; open a key to see its value, revisions and lease, save it with a revision check so a change made meanwhile is never overwritten, and attach, detach or revoke leases. Find keys by prefix, create and delete keys or whole folders. `datanest.etcd.keysPerLoad` sets the page size.
- Servers view: save SSH servers and browse their files over SFTP. Open and edit a file in the editor (saving writes it back, and a file changed on the server meanwhile shows the usual conflict), upload files and folders (also by dropping them from the explorer), download, copy to another path or server, move, rename, delete, create, change permissions. Transfers are streams with progress and Cancel; a server can be read-only; passwords stay in the secret storage and the list exports without them.
- libSQL and Turso: connect to a libSQL server (sqld or a hosted Turso database) over HTTP with an auth token, from the form or a `libsql://…?authToken=…` URL. It speaks SQLite's SQL, so the tree, table designer, dumps and copies work as for SQLite; transactions, cancelling and large integers work too. The server does not enforce read-only mode (sqld has no `PRAGMA query_only`): DataNest refuses changing statements itself, and a read-only token is the strict way.
- RedisJSON keys open as a tree of their document, one level at a time, with each node's value, JSONPath and text; copy a path or a value, edit a value or delete a member (with the usual read-only and production checks). The key shows a yellow JSON icon in the tree.
- Tools for the editor's language model and a `@datanest` chat participant: list connections, read a schema, and run one statement that only reads (at most 100 rows, each query approved by you, never on a switched-off connection). Passwords and hosts are never sent. `datanest.ai.enabled` turns it off; editors without a language model API do not show it.
- Result tabs come back after a restart: for a saved SQL file, the statements that only read are remembered (never rows or passwords) and return as empty tabs with a Run button. `datanest.results.restore` turns it off; `datanest.results.restoreRun` runs them again on its own, never on production or a switched-off connection.
- PostGIS geometry and geography values show as text (`SRID=4326;POINT(13.4 52.5)`) instead of hex; the text can be edited and copied as it is. Dumps and table copies write MySQL and MariaDB spatial columns in the form the server keeps, so geometries come back exactly with any SRID.
- SSH algorithms: under an SSH server, write a rule per kind of method (key exchange, host key, cipher, MAC, compression) in OpenSSH's `+name` / `-name` / `^name` / list syntax to reach an old server or tighten a strict one. Names are checked as you type, and a rule that allows weak methods shows a warning. It applies to tunnels, to a SQLite file copied from a server, and to the connection test.
- Export Index… and Import Documents… on an Elasticsearch/OpenSearch index, and Import as New Index… on the connection: a file with one document per line (with mappings and settings, documents only, or the `_bulk` format), read with a scroll and loaded with `_bulk`; keep or make up ids, and a report with the line of each refused document.
- Folders of connections can be nested, up to eight levels: New Subfolder…, Move Folder…, drag a folder onto another one, or write `Work/Prod` in the connection's Folder field. Removing a folder lifts what it held one level up.
- Export Keys… and Restore Keys… on a Redis database, folder or the selected keys: a portable file with one JSON record per line (all types, TTLs, binary bytes), read with SCAN and cancellable; on restore, skip, overwrite or put keys that exist under a prefix.
- SQL highlighting inside marked strings in JavaScript, TypeScript, Python, Go, PHP, Java, Kotlin and C#: a template tagged `sql`, a `/* sql */` or `// language=SQL` mark, `# sql` in Python, `<<<SQL` in PHP. Strings without a mark are untouched.
- Count Keys on a Redis folder: counts every key under the prefix with SCAN (up to 100 000 keys or 30 seconds, then "≥ N"), with a cancellable progress and a live count in the tree.
- Column headers can be dragged to reorder the columns (on by default; left half drops before, right half after, with an accent line). Alt+Shift+[ and ] move the focused column, and the Columns menu has left/right arrows. Pinned columns reorder among themselves.
- Drag a database, schema, table, view, routine or column from the tree into an editor to type its name, quoted for that database (`datanest.tree.dragNames`). The new setting `datanest.completion.enabled` turns DataNest's own SQL completion off without touching the editor's quick suggestions.
- Favorites: star a connection, database, schema, table or view (also Redis databases, MongoDB databases and collections, Elasticsearch indices) with the star button or Add to Favorites. Starred nodes also sit in a Favorites group at the top of the tree and expand like the originals.
- Density button in the result grid: compact, normal or comfortable rows, and the widest a column gets on its own (240–900 px). New settings `datanest.results.rowHeight` and `datanest.results.maxColumnWidth` set the defaults; your own choice in the grid wins.
- Disable Connection / Enable Connection: switch a connection off without deleting it. It turns grey in the tree, does not expand and is never connected to; its password, folder and color are kept.
- Pin a result: a re-run keeps it and shows the new result beside it. Result History brings back a result that a re-run replaced.
- Public API for other extensions: they register a database (`registerDriver`) and it works in the tree, the SQL editor and the result grid. New Connection (Database from Another Extension)… makes a connection to it. The guide is in `docs/contributing/plugin-api.md`.
- SQLite file on a server: turn on SSH for a SQLite connection and give the path on the server; the file (and its `-wal`) is copied over SFTP and opened read-only. Larger than `datanest.sqlite.remoteMaxSizeMb` (512 MB) is refused.
- Fill selected cells: Delete, Set NULL and Fill down (Ctrl+D) act on the whole selection; Fill Selection… writes one value, NULL, the default, the top cell copied down, or a series of numbers or dates.

### Fixed

- Servers and SSH tunnels: every request no longer waits 40 ms (removing 800 files took 30 s, now 0.2 s), a file you may not read says so instead of "Permission denied" or "Premature close", and a server with no cipher, MAC or compression in common is explained with the way out ("SSH algorithms").
- Exports and generated SQL: a one-column table with empty values keeps its rows in CSV; JSON export writes NaN and infinity as text, not null; SQLite infinity round-trips; ClickHouse names with a backslash no longer swallow the statements after them; a server owner number beyond 32 bits is refused; history lines no longer split an emoji.
- Pages look the same in every theme: state colours of text are readable in light themes, rows of buttons and grids of cards fit a narrow window, a chosen menu item and the item with the keyboard are visible in high contrast, and "Add Server" is "New Server".
- Quieter and tidier: the log no longer fills with a refused tree reveal or with SQLite's "experimental feature" warning, the user/password row of the connection forms stays inside its card on a narrow editor, and the hint of the connection URL names more kinds of address.
- Servers: aborting a command that runs on a server now returns at once (it used to wait for the command to end) and asks it to stop; "make a folder" and "remove a folder" say that the name is taken or the folder is not empty instead of the server's bare "Failure".
- The Servers view and SSH tunnels failed with "openSftp is not a function" ("openTunnel is not a function"): the SSH module was loaded wrapped in its export object.

## [1.7.0] - 2026-11-01

### Added

- SQL notebooks (`*.sqlnb`): cells of SQL and Markdown, a table under each cell, one connection and one session for the whole notebook.
- Placeholders of the database in queries — `?` (MySQL, SQLite), `$1` (PostgreSQL), `:1` (Oracle) — are asked for like `:name` variables.
- Project queries: Save, Open and Delete Project Query keep SQL in `.vscode/datanest-queries`, with the connection of the project named in a comment.
- Compare Results: two results of queries in the editor's diff view, matched by key columns or as whole rows, with the counts.

## [1.6.2] - 2026-10-31

### Changed

- Store listing: a clearer name and description, more search keywords, a README with
  screenshots and short summaries in ten languages. No change to the extension itself.

## [1.6.1] - 2026-10-31

### Changed

- The server version comes first in a connection's description, also while it is not connected.
- Tools → Settings has a section menu and aligned rows; setting texts render code and bold.
- A table expands only by its arrow: the toggle a double click causes is undone at once (`datanest.tree.expandOnlyByArrow`).

## [1.6.0] - 2026-10-31

### Added

- Tools: QR code (read and create), Task manager, Settings, crop, compress (on this machine or TinyPNG), SVG designer, public IP, DNS over HTTPS, ICMP ping, 20 colour previews; the page remembers its tab.
- Manager dashboard: live traffic and query charts.
- Server version after the connection name and size after the schema name in the tree (`datanest.tree.showSizes`).
- Red asterisk on NOT NULL columns in result headers.

### Changed

- Pages of a table switch in the same tab with a fixed bar.
- Recognisable database marks (simple-icons, CC0; the marks stay trademarks of their owners).

## [1.5.0] - 2026-10-31

### Added

- Manager page: log, dashboard, process list, dump and structure sync.
- Own drawn marks of every database in the connection form and the tree; colourful tab and header icons.
- Red asterisk on required fields.
- Move column up/down for every SQL database (a rebuild script for review where the engine cannot reorder).

### Changed

- The table bar is on every table page and switches pages in the same tab; no overflow menu.
- ER diagram from a table shows the whole schema with the camera on that table.
- Dump moved into the Manager.

### Fixed

- Double click on a table no longer flashes its folders.

## [1.4.0] - 2026-10-31

### Added

- Results: table bar (Properties, Data, ER diagram, test data, compare, history), AND/OR filters, Refresh and Tools buttons, custom page size, richer value panel with XML and JSON colouring and paired brackets, own context menus.
- Tree: Columns/Indexes/Foreign Keys/Triggers folders with counts, DDL on double click of a column, index, key or trigger, Query and Security nodes, column move up/down, per-kind icons.
- Table properties: DDL, Triggers and Checks tabs with counts.

- Checks tab for Oracle and SQLite.

### Changed

- Double click on a table opens only its data. Defaults: text left, grid lines. The "indexes kept as they are" notice is gone.

### Fixed

- SQLite table rebuild kept no CHECK constraints, STRICT or WITHOUT ROWID.
- Properties and tools on a view result page failed.
- Page arrows did not work on a single page.

## [1.3.0] - 2026-10-31

### Added

- Results: a form to insert a row (the Add row button stays), an up and a down arrow and
  a funnel on every column header (filter by a value or a condition), an arrow before
  every row that opens its fields top to bottom under it, a button on a foreign key cell
  that opens the related row (Ctrl+click still works), JSON typing like the editor in the
  value dialog (brackets and quotes pair, Enter indents, Tab), view as JSON or reversed,
  dragging columns by the header, a font choice, four kinds of lines, a row height stepper
  and an option to hide the execution time.
- Tools: a page of small local utilities, opened with "DataNest: Open Tools" (or the
  tools button in the results toolbar). General: MD5, SHA-1 and SHA-256 of a text, Base64,
  URL and Unicode encoding, random names, passwords and UUIDs, a Unix time converter.
  Network: interfaces, a TCP port check, DNS lookup and a TCP ping. Colors: a picker with
  derived shades and a live preview. Image: resize, to Base64 and an SVG editor. Nothing
  is sent to any service.

## [1.2.0] - 2026-10-31

### Added

- Results: the statement is above the table and can be edited and run in place with
  Ctrl+Enter (Cmd+Enter on a Mac).
- Results: check boxes on rows, for actions on several rows at once.
- Results: a magnifier on a cell opens its value in a dialog (text or JSON, format,
  compact, copy, load from and save to a file).
- Results: a View menu (row height, text size, lines, alignment, row numbers, check
  boxes) and automatic refresh every few seconds.
- Export: a dialog to export these rows, the whole table or every table of the
  database; an Import button on a table.
- The tree draws tables and views with their own coloured icons.

### Changed

- Results: bigger text and rows, the type under every column name, the row actions as
  icons under the toolbar, paging in the toolbar, rounder fields and buttons.

### Fixed

- Sorting or paging a table could move its results into a new split; the panel now
  stays where it is.

## [1.1.0] - 2026-10-31

### Changed

- Open a table from the tree with a double click; the button next to its name is gone.
- Brighter, rounder look: icon buttons in results have their own colours and rounded
  shapes, result tabs and the search box are pills, column type icons and the tree's
  icons are coloured by kind.
- A new look for every page, made to feel like part of the editor in any theme: the
  editor's icons, toolbars of icon buttons with tooltips, menus you can work with the
  keyboard, cards, badges and notices, check boxes like the editor's own, and short
  animations that stop when the system asks for reduced motion.
- Results: tabs like the editor's panels, one toolbar with search, filter, columns,
  value, record, chart, Copy as and a single Export menu, a status bar with the row
  count, edit state and paging, a type icon in every column header, striped rows, and
  clear empty, error and unsaved-changes states.
- Connection form: pick the database from cards, with compatible servers grouped below;
  the fields are grouped into sections, and Test and Save stay at the bottom of the page.
- Every page's tab has its own icon, and the tree's context menu groups Generate SQL and
  the data commands (dump, export, import, test data, copy, compare) into submenus.
- The empty Connections view also offers to open a SQLite file.
- Table designer, import, test data and users: the same clean form layout, with icon
  buttons, tab badges, examples only where you type, and a pinned bar with progress.
- ER diagram, chart, query plan and server monitor: tool pages with icon toolbars and a
  status bar; the diagram gets a grid, card-like tables and a legend, the monitor gets
  metric tiles with a queries-per-second sparkline.
- Schema and data compare, Redis, MongoDB and Elasticsearch pages: differences marked with
  a sign as well as a colour, a terminal-like Redis console, side panels for editing.

### Fixed

- The `datanest.format.*` settings are read for the document being formatted, so a folder of
  a multi-root workspace can keep its own SQL style; before, the folder's value was ignored
  and the editor logged a warning on every Format Document.
- Every page (connection form, results, table designer and the rest) gets its shared styles
  again: the build had moved them into files no page loaded, so in the editor fields and
  buttons fell back to the browser's own look and help meant only for screen readers showed
  on screen.
- The results table shows its first row — it was drawn under the header — and the header
  stays at the top while the rows scroll.

## [1.0.0] - 2026-10-31

DataNest 1.0: everything the most used database extension of the editor offers for working
with databases — and more — free, with no account and no telemetry. Measured against its
public feature list ([the checklist](docs/research/v10.1-parity-checklist.md)), the gaps
are closed: variables in queries, proxies and Unix sockets, editing tables without a key,
finding data across a database, documenting it, and the database's own command-line client.

### Added

- Query variables: write `:name` or `${name}` where a value goes, and DataNest asks for it
  when the statement runs, offering the value given last time
  (`datanest.queryVariables`). Values go in as literals of the connection's dialect.
- A saved `.sql` file remembers its connection and database: open it again, after a restart
  too, and it is bound as before. A new query saved as a file keeps its connection.
- The statement under the cursor is highlighted when a file holds several, and SQL folds by
  statements, block comments, `-- #region` markers and indentation. Settings
  `datanest.editor.codeLens`, `datanest.editor.highlightStatement` and
  `datanest.editor.foldStatements` turn the Run lenses, the highlight and the folding off.
- The tree shows each table's estimated rows, and its size and comment in the tooltip, from
  the server's own statistics (`datanest.tree.tableStats`). **Filter…** narrows a long
  Tables or Views folder.
- **Duplicate Table…** copies a table beside itself, with or without its rows; the server
  copies the rows, and keys, indexes and numbering follow the copy.
- **Open SQLite Database…** on `.db`, `.sqlite`, `.sqlite3` and `.db3` files in the Explorer.

- Totals of the selected cells above the grid: count, and for numbers sum, average, minimum
  and maximum — exact for integers and decimals.
- Tables without a key can be edited when the result shows all their columns: rows are found
  by their values, and nothing is saved when those match more than one row.
- The value panel saves a cell to a file and loads a file into a cell — a BLOB, a long text,
  a JSON document.
- MySQL and MariaDB spatial values show as WKT (`SRID=4326;POINT(1 2)`) instead of JSON.

- Connections through a SOCKS5 or HTTP proxy, with a user and password; with SSH, the proxy
  leads to the first SSH server.
- Unix sockets for MySQL, MariaDB, PostgreSQL and Redis on this machine.
- A **Show** button on every password box of the connection form.
- `datanest.connections.sync` lets the connection list travel with Settings Sync; passwords
  stay on each computer.

- **Find Data…**: a text in every text column of every table of a database or schema, by
  table and column; a hit opens the table filtered to its rows.
- **Document Database…**: tables, columns, keys, indexes, references and definitions as one
  Markdown document.
- **Open in Terminal**: the database's command-line client (`mysql`, `psql`, `sqlite3`,
  `sqlcmd`, `redis-cli`, `mongosh`, …), through the tunnel or proxy, the password in its
  environment variable.

- MongoDB **Export Documents…** and **Import Documents…**: canonical Extended JSON, one
  document per line; files of `mongoexport` load too.
- Elasticsearch: **Copy as cURL** without secrets, **Show Settings** of an index, and
  templates of the usual requests in a new query to an index.

### Changed

- Copying tables between schemas of one database now runs on one session and lets the
  server move the rows, instead of streaming them through the editor.

## [0.9.0] - 2026-10-30

The public beta: faster with big results, fully in Russian, usable from the keyboard and
with a screen reader, documented — and a way to tell us what does not work.

### Added

- The result grid works with screen readers: it is one stop of the Tab key, the cell under
  the keyboard is read out as you move, and new, deleted and changed rows and cells are
  said in words. `Shift+Alt+↑` sorts by the column of that cell, `Shift+Alt+←` and `→`
  change its width.
- The ER diagram can be used from the keyboard: arrows move the picture, `]` and `[` go
  from table to table and say which one, `Enter` opens it.
- A chart's values can be read with the arrow keys, by a screen reader too.
- Documentation: a user guide to every feature, the keyboard shortcuts and all settings, a
  FAQ with fixes for common connection problems, and a guide to adding a database driver
  ([docs](https://github.com/Muhammadali1620/DataNest/blob/main/docs/index.md)).
- **Report a Problem…** (Command Palette, or the "…" menu of the Connections view) opens
  the bug form on GitHub with the DataNest, editor and system versions filled in —
  nothing about your connections.
- Keyboard focus is visible on every page, and in high contrast themes selections and
  changes are outlined instead of shown by a background that the theme leaves dark.

### Fixed

- Sorting a result of a million rows by a text column took over a minute — 85 seconds for
  distinct names, 50 for dates — and the editor's extensions froze meanwhile; the page
  even gave up waiting after 30 seconds. Now numbers and dates sort in about a second and
  distinct text in several, and DataNest keeps answering while it sorts. The order is the
  same as before.
- Quick search in a big result ran on every key press and held the extensions for about
  a second each time; a search now runs in slices, a newer one stops the one still running,
  and the answer to old text no longer replaces the answer to what you typed last.
- Results of all editors together keep at most twenty million cells: twenty runs of a
  million rows could exhaust the memory of the extension host. The oldest results go
  first; the newest one and results with unsaved changes are always kept.

- In a Russian editor, about 380 messages of DataNest's own services and drivers still came
  in English: connection errors, timeouts in the history, refusals of the Redis console,
  mistakes in MongoDB statements and JSON, name checks, import, transfer, saving edits,
  SSH and TLS problems. They are translated now; only what the servers themselves say
  stays as they say it.
- Numbers in the tree and in questions are grouped the way the editor's language writes
  them, not the operating system's.
- An import that lost its connection no longer tries to move the table's sequence
  afterwards, which added a second, confusing failure to the report.
- Searching a big result again for the same text no longer flashes "no matches" for a
  moment.

### Changed

- The DataNest log says how long the extension took to start.

## [0.8.0] - 2026-10-30

Tools: an ER diagram, visual query plans, schema and data comparison with scripts, a server
monitor, users and privileges, and charts of query results.

### Added

- ER diagram of a database, schema or chosen tables: a box per table with its columns,
  primary and foreign key marks, and the keys between tables in crow's foot notation.
  Tables are laid out automatically — a referenced table left of the tables that point at
  it — and can be dragged; pan, zoom, find a table, highlight its keys, open its rows with
  a double click. Show all columns, key columns only or just names. Save the diagram as
  SVG or PNG in the colours of the current theme.
- Visual query plans: "Explain Plan" on the statement under the cursor opens its plan
  beside the editor as a tree — operation, table and index, condition, cost, rows — with
  the nodes that take the most time or cost marked, and warnings for full scans, sorts,
  temporary tables, spills, joins without a condition and estimates that are far off.
  "Explain Analyze" runs a reading statement for the real rows and times. Works on
  PostgreSQL, MySQL, MariaDB, SQLite, SQL Server (with its missing index advice),
  ClickHouse, Oracle, TiDB, CockroachDB and YugabyteDB.
- Schema comparison: compare two databases or schemas of the same kind and see what is
  new, different or only in the target — columns, keys, indexes and comments of tables,
  and the definitions of views, routines, triggers and sequences line by line. Tick the
  differences to keep and open a migration script in an editor on the target: it creates,
  alters and drops in an order that works, and runs only when you run it.
- Data comparison: compare the rows of two tables — in one database, two databases or
  two kinds of database — matched by key: how many are the same, which differ (with the
  changed cells marked), which are only on one side. Values spelled differently by
  different servers count as equal. A sync script inserts, updates and, if asked,
  deletes rows so the target matches, with values made to fit the target's columns.
- Server monitor: the sessions of a server with what each runs, how long and what it waits
  for (and who blocks it), longest first, refreshed every few seconds; cancel a statement
  or end a session after a question. The variables of the session and of the server with
  units, descriptions and the changed ones marked, and the status counters with their
  change per second; uptime, connections and queries or transactions per second at the
  top. On MySQL, MariaDB, PostgreSQL, SQL Server, ClickHouse, Oracle, TiDB, CockroachDB
  and YugabyteDB; a SQLite file shows its pragmas.
- Users and privileges: the accounts and roles of a server with what each may do — on the
  server, a database, a schema, a table, through roles. Make an account, change its
  password, lock it, grant and revoke privileges and roles, drop it; every change shows
  its SQL first (passwords hidden) and runs only when you say so, or opens in an editor.
  On MySQL, MariaDB, PostgreSQL, SQL Server, ClickHouse, Oracle, TiDB, CockroachDB and
  YugabyteDB.
- Charts of query results: "Chart" beside a result draws it as lines, bars or a pie —
  labels from a date or text column, values from the number columns, one point per row or
  rows of one label summed, averaged, counted or taken at their minimum or maximum. A
  line over dates spaces them by time; a pie folds its smallest slices into "Other". The
  values show under the pointer; save the chart as SVG or PNG in the theme's colours.

### Fixed

- A MySQL or MariaDB statement no longer waits forever when the server ends its session
  (an administrator's KILL, a restart); it fails at once, and so do the next ones.

## [0.7.0] - 2026-10-29

NoSQL: Redis, MongoDB and Elasticsearch, each with the tree, pages and an editor of its
own, and the same connections, SSH, TLS, production and read-only marks as SQL.

### Added

- Redis: connect to one server, through Sentinels or to a cluster, with a password or an
  ACL user, TLS and SSH (to one server); `redis://`, `rediss://` and `valkey://` URLs and
  Laravel's `REDIS_*` in `.env` fill the form. The tree lists the numbered databases with
  their key counts, and the keys of each grouped into folders by `:` (or any separator),
  loaded with `SCAN` a portion at a time so even millions of keys never block the server.
  Find a key as you type, filter a database by a pattern.
- A page per Redis key: type, size, memory, TTL that counts down; strings as text, JSON
  or hex; hashes, lists, sets, sorted sets and streams a page at a time, with editing,
  adding and deleting; rename, delete and new keys. Binary keys and values stay exact.
- A Redis console with suggestions for every command the server documents, the syntax
  of the one being typed and key names where a key goes, history, and replies printed as
  redis-cli prints them; and a server information page (INFO, by master in a cluster).
- Production connections ask before every Redis change, read-only ones refuse them, and
  safe mode asks before `FLUSHALL`, `FLUSHDB`, `CONFIG SET`, `KEYS` and the like.
- MongoDB: connect to one server, a replica set or an SRV record (`mongodb+srv://`, Atlas),
  with a password (SCRAM, LDAP) or a client certificate (X.509), TLS and SSH (to one
  server); `mongodb://` URLs and `MONGO_URL` or Laravel's `DB_CONNECTION=mongodb` in `.env`
  fill the form. The tree lists databases with their size, collections, time series and
  views, and the indexes of each collection with their keys and options (unique, TTL,
  partial, text, geo, hashed). Create and drop databases, collections and indexes, rename
  collections. Values keep their exact BSON type and documents their field order.
- A page per MongoDB collection: find documents with a filter, a sort and a projection in
  the shell's syntax, page through them, see them as a table (sort by a click on a column)
  or as text, with the count of what matches. Edit a document as text, add, copy and
  delete documents; a save never overwrites a document someone else changed meanwhile.
- MongoDB queries in the editor: a query document bound to a connection and a database
  runs the statement under the cursor with Ctrl+Enter or the ▶ Run above it — `find` with
  `.sort().limit()`, `aggregate`, counts, `distinct`, inserts, updates, deletes, indexes,
  `db.runCommand`, `use` and `show`. Results open beside the editor, page by page.
  Read-only connections refuse writes, production asks first, and safe mode asks before
  `drop` or a `deleteMany({})` that takes every document.
- Elasticsearch and OpenSearch: connect with a user and password or an API key, TLS and
  SSH, behind a proxy path; `elasticsearch://` URLs and `ELASTICSEARCH_URL` in `.env` fill
  the form. The tree lists indices with their health, documents and size, and the fields
  of each mapping, nested ones inside their field. Create and delete indices. Requests are
  written as in a console — `GET /products/_search` with a JSON body, `_bulk` line by line
  — and sent with Ctrl+Enter; the answer shows the hits as a table and the whole answer
  as text, 64-bit numbers exact. Read-only connections send only what reads, production
  asks first, and safe mode asks before deleting an index or every document.

### Fixed

- Errors of the database drivers kept their kind in the packaged extension: a dropped
  connection now reconnects on the next statement, and a cancelled statement stays quiet.

## [0.6.0] - 2026-10-29

More SQL databases: Microsoft SQL Server, ClickHouse and Oracle with drivers of their own,
and TiDB, CockroachDB, YugabyteDB and Amazon Aurora through the MySQL and PostgreSQL ones.

### Added

- Microsoft SQL Server (2016 and newer, Azure SQL) with everything the other databases
  have: the tree with schemas, routines, triggers and sequences, the SQL editor with
  `GO`, `[names]`, procedure bodies and batch variables, exact values (`DECIMAL`,
  `MONEY`, `datetime2(7)`, `datetimeoffset` with its offset), cancel, transactions, the
  table designer, editing, dumps, imports, exports, test data and copies to and from the
  other databases. Connect by host, `host\INSTANCE` or port, with TLS checks of your choice,
  or paste a `sqlserver://` URL.
- ClickHouse over its HTTP interface: databases, tables, views and materialized views,
  columns with their full types, the sorting key and skipping indexes; exact 64- and
  128-bit integers and decimals; sessions that keep `SET` and `USE`; cancel; read-only
  connections enforced by the server; the table designer (MergeTree, `Nullable`, column
  order), dumps, imports, exports, test data and copies to and from the other databases.
  Results are read-only, since rows have no key.
- Oracle Database (12.2 and newer, through node-oracledb's thin mode: no Instant Client):
  the service is the database and users are its schemas; exact `NUMBER(38)`, `TIMESTAMP(9)`
  and `TIMESTAMP WITH TIME ZONE` with its offset; intervals, LOBs and JSON; PL/SQL in the
  editor and in SQL files, with `/` lines, `q'[…]'` strings and SQL*Plus commands that are
  skipped; what `DBMS_OUTPUT` prints shown as the statement's message; compile errors with
  their line and column; cancel; transactions begun with `SET TRANSACTION` or a savepoint;
  names written without quotes found the way Oracle reads them (`orders` is `ORDERS`); the
  table designer (identity columns, comments), editing, dumps that load under another user,
  imports, exports, test data and copies to and from the other databases.

- Servers that speak MySQL's or PostgreSQL's protocol, checked on real servers: TiDB,
  CockroachDB, YugabyteDB and Amazon Aurora. The connection form offers them as
  “Compatible servers” with their port, account and TLS; `cockroachdb://`, `yugabytedb://`
  and `tidb://` URLs work too. Definitions, dumps, cancel and the designer follow what each
  server's catalogs have.

### Changed

- Dumps of MySQL databases start their snapshot without `READ ONLY`, which TiDB does not
  take next to `CONSISTENT SNAPSHOT`.
- Where a database has no transactions (ClickHouse), “all or nothing” imports stop at the
  first bad row and say that the rows before it stay.

### Fixed

- A statement that returns several sets of rows (a MySQL `CALL`, a SQL Server batch)
  shows the first set instead of mixing the rows of all of them under its columns.
- Copying tables between database systems gives foreign keys names of their own: keys
  from SQLite are all called `fk_1`, which MySQL and SQL Server refuse twice.
- The table designer edits SQL Server's nonclustered indexes instead of keeping them
  as they are.
- A date and time typed into a cell may have up to nine fraction digits and a space before
  the zone, the way SQL Server's `datetime2(7)` and `datetimeoffset` show them.
- Copying tables reads `CHAR(10 CHAR)`-style lengths and keeps a time default only where
  the target can hold it.

## [0.5.0] - 2026-10-29

Moving data in and out without other tools: SQL files of any size, dumps, imports,
whole-table exports, test data, and copies between connections of any kind.

### Added

- Run SQL File: a script of any size runs statement by statement as it is read, on a
  connection of its own, with progress and cancel. Stop at the first error or go on and
  get a report of every failed statement with its line. `DELIMITER`, MySQL `/*! … */`
  comments and psql commands are understood; `COPY … FROM stdin` is reported.
- Dump to SQL File: tables, a database or a schema — structure, data or both — written in
  one read-only snapshot and ordered to load into an empty database (types, routines,
  sequences, tables, rows, keys, triggers, views, events). Optional `DROP … IF EXISTS`.
- Import Data from File: CSV and JSON (arrays or JSON Lines) into a table, with the
  delimiter and header guessed, a column mapping, a preview of the converted values,
  all-or-nothing or skip-bad-rows modes and a list of every row that did not fit.
- Export Data: every row of a table or view straight from the server to CSV, JSON, SQL,
  Markdown or Excel, with progress and cancel. Exporting a table view writes the whole
  filtered and sorted table; a result cut by the row limit can be read again in full.
- Generate Test Data: a generator per column chosen from its name and type, a NULL
  share, a row count and a seed; insert the rows or open them as SQL.
- Copy to Another Connection: tables with their rows, keys and numbering go to another
  connection, also between MySQL, PostgreSQL and SQLite, with types and defaults
  translated and a report of what could not be carried over.

### Changed

- Queries read rows only as fast as they are used, so a slow consumer no longer makes
  a large result pile up in memory.

### Fixed

- PostgreSQL `E'…'` strings with a backslash-escaped quote no longer confuse the
  statement splitter.
- “New Table…” shows again on the Tables folder of the tree.
- MySQL: a default on a `TEXT`, `BLOB` or `JSON` column is written as an expression, as
  the server requires.
- PostgreSQL `NaN` and `Infinity` are no longer written as `NULL` in generated SQL.

## [0.4.0] - 2026-10-28

Connections for real work: remote and production databases, connections shared
with the team, transactions on your word, and per-connection session settings.

### Fixed

- Editing a connection no longer drops its TLS settings, or its production and
  read-only flags, when it is saved again.
- Saving grid edits in an editor with an open transaction no longer commits that
  transaction: the edits join it and wait for your Commit or Rollback.

### Added

- Project connections: a workspace folder can keep connections in
  `.vscode/datanest.json`, a file without passwords that the team commits. Each person
  keeps their own passwords on their own computer. The project shows above your
  folders in the tree; connections move into it and back, and the editor offers
  completion for the file. Untrusted workspaces list the file but do not use it.
- Transactions: the status bar shows whether the editor has a transaction open (as the
  server reports it) with Commit and Rollback buttons, and switches between auto-commit
  and manual commit, where the first change opens a transaction. DataNest asks before
  MySQL silently commits an open transaction (DDL), before an editor switches connection
  and before a disconnect, and says when a closed editor or a lost link rolled one back.
  New setting `datanest.transactionMode`.
- Session settings per connection: connect timeout (also for SSH hops), query timeout,
  keep-alive, time zone, MySQL character set and init SQL that every new session runs
  first. TCP keep-alive is always on.
- Filter the databases and schemas a connection shows, by ticking them or with patterns
  such as `app_*, !app_test`; the object search follows the same filter.
- Export the connection list to a file (without passwords) and import it on another
  computer, folders included.
- Connect through an SSH tunnel: log in with a password, a private key (with its
  passphrase) or an SSH agent. Secrets stay in the editor's secret storage. The first
  connection to a server shows its key fingerprint to trust, and a changed key is
  refused.
- Jump hosts: pass through up to five SSH servers on the way, each with its own login.
- SSL/TLS for MySQL, MariaDB and PostgreSQL: encrypt only, check the issuer, or check the
  issuer and the host name; your own CA certificate and a client certificate with its key.
  The host name is checked against the real server even through an SSH tunnel.
- Connection URLs: paste `postgres://…`, `mysql://…` or `sqlite:///…` into the form, or use
  “Add Connection from URL…”. TLS parameters such as `sslmode` are understood.
- Production connections: shown in red with a “P” in the tree and a red status bar
  item; every change (a statement, saving grid edits, a structure change) asks first.
- Read-only connections: changing statements are refused before they run, results are
  not editable, and the server session itself is read-only.
- Folders for connections: create, rename and remove them, drag connections (several at
  once) and folders around, or use “Move to Folder…”. Color labels for connections.
- “Import Connections from .env…” finds database URLs and `DB_HOST`/`PGHOST`-style
  variables in the workspace's `.env` files and adds the ones you pick.

### Changed

- The e2e tests open a scratch workspace folder, and a failed CI e2e run repeats its
  failures as an annotation.

## [0.3.0] - 2026-10-28

Database structure: read and change the schema without writing DDL by hand, and a
smarter SQL editor.

### Added

**Structure in the tree**

- Functions, procedures, sequences (PostgreSQL) and events (MySQL, MariaDB) next to
  tables and views; every table has Indexes, Foreign Keys and Triggers folders, and
  PostgreSQL overloads show their arguments.
- “Show DDL” on any object opens its definition in a new SQL editor bound to the same
  connection, ready to run: MySQL and MariaDB print it themselves, PostgreSQL gets a
  full `CREATE TABLE` with constraints, indexes, comments and triggers, SQLite shows
  the original text with the table's indexes and triggers.
- Create and drop databases and schemas; create, rename, empty and drop tables and
  views; drop functions, procedures, triggers, sequences and events. Every action
  shows its SQL first, with “Run” and “Open in Editor”; dropping a database or a
  schema also asks for its name.
- “Find Database Object…” searches the tables, views, routines, sequences and events
  of every connected connection in one list; choosing one opens its data or its DDL.

**Table designer**

- Columns with type, length, `NOT NULL`, default, primary key, auto numbering and
  comment, in any order; indexes and foreign keys (with `ON DELETE` / `ON UPDATE`)
  in tabs of their own; the SQL it will run is shown as you type.
- “Edit Table…” opens an existing table and turns the difference into
  `ALTER TABLE`: renames stay renames, MySQL rewrites only the columns that changed
  or moved, PostgreSQL applies everything in one transaction, SQLite changes what it
  can in place and otherwise rebuilds the table, keeping rows, indexes, triggers and
  views. Indexes the designer cannot express are kept as they are.

**Views, routines and triggers**

- “Edit Definition…” opens a view, function, procedure, trigger or event as SQL;
  “Apply” replaces it. MySQL first tries the new text out under a scratch name, so a
  typo or a missing privilege never drops the original; PostgreSQL and SQLite
  replace it in one transaction.
- “Generate SELECT / INSERT / UPDATE / DELETE” on a table writes the statement with
  its real columns and key into a new editor, with tab stops for the values.

**SQL editor**

- Format Document and Format Selection, in the dialect of the bound connection,
  with `datanest.format.*` settings for keyword, type and function case, indentation
  style, `AND`/`OR` placement, expression width and dense operators. `DELIMITER`
  commands and statements the formatter cannot read stay as they are.
- Smarter completion: columns of every joined table labelled with their alias,
  aliases themselves, CTEs and subqueries in `FROM` with the columns of their select
  list (`*` included), dialect functions inserted as calls with argument
  placeholders, and statement snippets (`sel`, `join`, `ins`, `upd`, `cte`, `upsert`…).
- Hover over a table or a column shows its type, `NOT NULL`, key, default, where a
  foreign key points and the comment; over a CTE, its columns. Go to Definition (F12)
  on a table, view, column or routine call opens its DDL, read-only.
- A failed statement shows its error as a squiggle in the editor and in Problems, on
  the word the server complained about.

### Fixed

- A SQLite `CREATE TRIGGER … BEGIN … END` with several statements in its body is no
  longer split into pieces when it runs.
- SQLite results with two columns of the same name (`SELECT a.id, b.id …`) showed
  the last value in both; each column now keeps its own.
- MySQL and SQLite error positions are read from their messages, so “jump to the
  error” in the results panel is exact there too.
- After a `;` completion treats the cursor as the start of a new statement, and
  `FROM schema.` offers the tables of that schema.
- MariaDB sequences no longer appear among the tables; MariaDB's “Unknown data type”
  is reported as a syntax error.

## [0.2.0] - 2026-10-28

> 0.2.0 was prepared but not published on its own; its changes ship with 0.3.0.

Working with data: edit rows in place, filter and page tables on the server, copy
and export in many formats, and keep a history of what ran.

### Added

**Editing**

- A result from one table with a primary key (or a unique key over `NOT NULL`
  columns) can be edited in place; anything else is read-only, and the panel says why.
- Type-aware cell editors: text, numbers without precision loss, booleans, dates,
  times, timestamps, JSON and enums, plus “Set NULL” and “Set DEFAULT”.
- Add, duplicate and delete rows, several at once (`Insert`, `Ctrl+Delete`).
- A queue of pending changes with highlighting, undo, “Preview SQL”, and saving in
  one transaction (`Ctrl+S`). Every row must change exactly one record, otherwise
  everything is rolled back and the queue stays.
- A record card (`Shift+F4`): one row as a vertical form, with the same editors.
- A value panel (`F4`): long text, formatted JSON that keeps every digit, a hex
  dump of binary data and images stored in BLOBs.

**Tables**

- A server-side filter builder (equals, contains, starts with, NULL, …) plus a
  hand-written `WHERE`; clicking a header sorts on the server.
- Paging: page size, go to page, “Load all” with a warning, and a fast estimated
  row count for big tables, with an exact `COUNT(*)` on demand.
- Following a foreign key from a cell (`Ctrl+click` or `F12`) opens the referenced
  table filtered to that row.
- Hide and pin columns, and fit column widths to their content.

**Copy and export**

- “Copy as” TSV, CSV, JSON, Markdown, SQL `INSERT`, SQL `UPDATE` and an `IN (…)` list.
- Export to SQL `INSERT`, Markdown and Excel (`.xlsx`), next to CSV and JSON.
  Long numbers and leading zeros stay text in Excel, so nothing is rounded.

**Queries**

- Query history: search, rerun, copy, delete, filter by connection
  (`datanest.historyLimit`). Passwords in statements are masked before saving.
- Safe mode asks before `DELETE`/`UPDATE` without `WHERE`, `DROP` and `TRUNCATE`
  (`datanest.safeMode`: `confirm`, `block` or `off`).

## [0.1.2] - 2026-10-24

### Fixed

- Column resizing no longer depends on `setPointerCapture`, which not every host
  provides; the drag works without it.

> 0.1.1 was tagged but never published: its release run failed before publishing,
> and a tag that is already pushed is not moved.

## [0.1.0] - 2026-10-24

The first working release: connect, browse, write SQL, read the results.

### Added

**Connections**

- MySQL and MariaDB (`mysql2`), PostgreSQL (`pg`) and SQLite (`node:sqlite` in a
  worker thread). Each driver is a separate bundle, loaded on first use.
- Connection form with “Test connection”, editing, duplicating and deleting.
  Passwords are kept in SecretStorage and never travel back to the page.
- One session per editor, reconnecting by itself after a dropped link — without
  ever repeating the statement that failed.

**Browsing**

- Connections view: connection → databases → schemas → tables and views → columns,
  with type, primary key, `NOT NULL` and defaults.
- Inline buttons and context menus: connect, disconnect, refresh, new query,
  open table, copy name, edit, duplicate, delete.
- Metadata cache with invalidation on Refresh and after a statement that changes
  structure; concurrent identical reads share one request.
- System databases and schemas hidden by default (`datanest.showSystemObjects`).

**SQL editor**

- “New Query” opens a SQL document bound to a connection and database, shown and
  switchable in the status bar.
- `Ctrl+Enter` runs the statement under the cursor or the selection,
  `Ctrl+Shift+Enter` the whole file, plus a “▶ Run” CodeLens per statement.
- Statement splitting that understands strings, comments, `$$ … $$` in PostgreSQL,
  backticks and `DELIMITER` in MySQL.
- Completion for dialect keywords, tables and columns, including after `alias.`.
- Elapsed-time indicator and cancelling a running query.

**Results**

- Virtualized grid with a sticky header, resizable columns, row numbers and an
  explicit `NULL`; rows stay in the extension host and load in windows.
- Sorting by clicking a header and a search over the whole result.
- Cell and range selection with the mouse and the keyboard, copy as TSV.
- Export to CSV or JSON — the whole result, not just what is on screen.
- One tab per statement, with affected rows, duration, and errors that point at
  the character the server complained about.
- “Open Table” from the tree, paged, with the total row count.

**Settings**

- `datanest.rowLimit`, `datanest.pageSize`, `datanest.queryTimeout`,
  `datanest.showSystemObjects`, `datanest.logLevel`.

### Notes

- No telemetry, no accounts, no feature behind a paywall.
- Values keep their precision: `BIGINT`, `DECIMAL`, timestamps and binary data are
  never rounded or reinterpreted on the way to the screen, the clipboard or a file.

import { release } from 'node:os';
import * as vscode from 'vscode';
import { bugReportUrl } from '../services/issue-report';
import type { Logger } from '../core/logging/logger';
import { ConnectionManager, type SessionTarget } from '../services/connection-manager';
import type { TableFilter } from '../shared/table-filter';
import type { ConnectionStore } from '../services/connection-store';
import type { MetadataCache } from '../services/metadata-cache';
import type { QueryEditors } from './editor/query-editor';
import {
  checkedRunner,
  runCommandHandlers,
  sqlTextRunner,
  type SqlTextRunner,
} from './editor/run-query';
import { SqlNotebooks } from './notebook/sql-notebooks';
import type { ProjectConnections } from '../services/project-connections';
import type { ResultStore } from '../services/result-store';
import { explainCommandHandlers } from './editor/explain-query';
import { askVariableValue } from './editor/query-variables';
import {
  type FilledStatements,
  fillVariables,
  type QueryVariableMemory,
} from '../services/query-variables';
import type { SqlStatement } from '../core/sql/split';
import { QueryPlanPanel } from './panels/query-plan-panel';
import type { QueryRunner } from '../services/query-runner';
import { EXPORT_FORMATS, type ExportFormat, isExportFormat } from '../services/result-export';
import type { ExportScope } from './export-commands';
import { connectionIdOf, isTreeNode, scopeOf, type TableNode, type TreeNode } from './tree/nodes';
import { definitionDocument, readDefinitionDocument } from '../services/object-definitions';
import type { ObjectRef, ObjectScope, TableRef } from '../core/model/objects';
import type { TableTab } from '../shared/protocols/table-designer';
import { propertiesTarget } from './panels/table-properties-target';
import { objectEditHandlers, type ObjectEditRegistry } from './editor/object-edit';
import type { ErrorDiagnostics } from './editor/error-diagnostics';
import { SchemaActions } from '../services/schema-actions';
import { browseSession } from '../services/browse-session';
import { schemaCommandHandlers, schemaPerformer } from './tree/schema-commands';
import { TableDesignerPanel } from './panels/table-designer-panel';
import type { DocumentBinding } from './editor/document-bindings';
import { schemaTexts, schemaUi } from './tree/schema-ui';
import type { ConnectionsTreeProvider } from './tree/connections-tree';
import { type CommandTarget, treeCommandHandlers } from './tree/tree-commands';
import { COMMAND_IDS, CONFIG_KEYS, CONFIG_SECTION, type CommandId } from './command-ids';
import { guardCommand } from './command-runner';
import { favoriteCommandHandlers } from './tree/favorite-commands';
import { type FavoritesStore, type TreeElement, unwrapFavorite } from './tree/favorites';
import { connectionCommandHandlers } from './connection-commands';
import { addConnectionFromUrl, importConnectionsFromEnv } from './connection-import';
import { folderCommandHandlers } from './tree/folder-commands';
import { projectCommandHandlers } from './project-commands';
import { filterCommandHandlers } from './tree/filter-commands';
import { transferCommandHandlers } from './connection-transfer-commands';
import { scriptCommandHandlers } from './script-commands';
import { managerCommandHandlers } from './manager-commands';
import { tableTransferCommandHandlers } from './transfer-commands';
import { openSqliteFileCommand } from './sqlite-file-commands';
import { toolCommandHandlers } from './tool-commands';
import { TableTransferService } from '../services/transfer/table-transfer';
import { importCommandHandlers } from './import-commands';
import { DataImportPanel } from './panels/data-import-panel';
import { TestDataPanel } from './panels/test-data-panel';
import { ErDiagramPanel } from './panels/er-diagram-panel';
import { diagramCommandHandlers } from './diagram-commands';
import { schemaCompareCommandHandlers } from './schema-compare-commands';
import { monitorCommandHandlers } from './monitor-commands';
import { ToolsPanel } from './panels/tools-panel';
import { toolsCommandHandlers } from './tools-commands';
import { userCommandHandlers } from './user-commands';
import { ExpansionKeeper, ignoreRefusal } from './tree/expansion-keeper';
import { showNodeActions } from './tree/node-actions-ui';
import { savedQueryCommandHandlers } from './tree/saved-query-commands';
import { readNodeSql, nodeSqlDatabase } from '../services/node-sql';
import { planColumnReorder } from '../services/column-reorder';
import type { SavedQueryStore } from '../services/saved-queries';
import { nodeId } from './tree/nodes';
import { UserAdminPanel } from './panels/user-admin-panel';
import { ResultChartPanel } from './panels/result-chart-panel';
import { ServerMonitorPanel } from './panels/server-monitor-panel';
import { dataCompareCommandHandlers } from './data-compare-commands';
import { DataComparePanel } from './panels/data-compare-panel';
import { SchemaComparePanel } from './panels/schema-compare-panel';
import { SqlDumper } from '../services/sql-dump';
import { ScriptRunner } from '../services/script-runner';
import { livePolicy, policyOf, type WritePolicy } from '../services/write-policy';
import { ConnectionFormPanel } from './panels/connection-form-panel';
import type { ServerStore } from '../services/server-store';
import type { QueryHistory } from '../services/history';
import { historyScopeOf, showHistory } from './history/history-picker';
import { showObjectSearch } from './search/object-search';
import { templateCommandHandlers } from './tree/template-commands';
import {
  createSettings,
  readQueryTimeoutMs,
  readQueryVariablesMode,
  readSafeMode,
} from './settings';
import { ResultsPanel } from './panels/results-panel';
import type { PluginConnectionHandlers } from './plugin-connection-commands';
import type { ResultHistoryHandlers } from './result-history-commands';
import { PingPanel } from './panels/ping-panel';
import type { TransactionStatus } from './editor/transaction-status';
import type { TransactionModes } from './editor/transaction-modes';
import type { RedisKeyBrowser } from '../services/redis/key-browser';
import type { EtcdKeyBrowser } from '../services/etcd/key-browser';
import { EtcdKeyModel } from './panels/etcd-key-model';
import { EtcdKeyPanel } from './panels/etcd-key-panel';
import { etcdAccessHandler } from './etcd/etcd-access-commands';
import { openSnapshotFile } from '../services/etcd/snapshot-file';
import { etcdClusterHandler } from './etcd/etcd-cluster-commands';
import { etcdCommandHandlers } from './etcd/etcd-commands';
import { etcdCommandUi } from './etcd/etcd-ui';
import type { ZookeeperNodeBrowser } from '../services/zookeeper/node-browser';
import { ZookeeperNodeModel } from './panels/zookeeper-node-model';
import { ZookeeperNodePanel } from './panels/zookeeper-node-panel';
import { zookeeperCommandHandlers } from './zookeeper/zookeeper-commands';
import { zookeeperCommandUi } from './zookeeper/zookeeper-ui';
import { KafkaTopicModel } from './panels/kafka-topic-model';
import { KafkaTopicPanel } from './panels/kafka-topic-panel';
import { kafkaAdminHandlers } from './kafka/kafka-admin-commands';
import { kafkaCommandHandlers } from './kafka/kafka-commands';
import { kafkaCommandUi } from './kafka/kafka-ui';
import { RabbitObjectModel } from './panels/rabbitmq-object-model';
import type { SettingsEvent } from './panels/policy-follower';
import { RabbitObjectPanel } from './panels/rabbitmq-object-panel';
import { lokiCommandHandlers } from './loki/loki-commands';
import { rabbitCommandHandlers } from './rabbitmq/rabbitmq-commands';
import { rabbitCommandUi } from './rabbitmq/rabbitmq-ui';
import { describeTarget, type DriverId } from '../shared/connection';
import { keyNodeOf, type RedisPlace, redisKeyCommandHandlers } from './redis/redis-key-commands';
import { redisKeyFileCommandHandlers } from './redis/redis-key-file-commands';
import type { ServerCommands } from './servers/server-commands';
import type { TerminalCommandName } from './servers/terminal-commands';
import { keyFileEditorDeps } from './redis/redis-key-file-ui';
import { askNewKey } from './redis/new-key';
import { RedisKeyPanel } from './panels/redis-key-panel';
import { RedisConsolePanel } from './panels/redis-console-panel';
import { RedisInfoPanel } from './panels/redis-info-panel';
import { RedisKeyModel } from './panels/redis-key-model';
import type { RedisKeyRef } from '../shared/redis-key';
import { pickRedisKey } from './redis/find-key';
import { mongoCommands } from './mongodb/mongo-commands';
import { MongoDocumentsPanel } from './panels/mongo-documents-panel';
import { MongoEditors } from './mongodb/mongo-editors';
import { ElasticEditors } from './elastic/elastic-editors';
import { elasticCommands } from './elastic/elastic-commands';
import { ElasticResultPanel } from './panels/elastic-result-panel';

export interface CommandDeps {
  /** This extension's version, for the bug form. */
  readonly extensionVersion: string;
  readonly logger: Logger;
  readonly channel: vscode.OutputChannel;
  readonly extensionUri: vscode.Uri;
  readonly store: ConnectionStore;
  /** Saved SSH servers, to fill a connection's tunnel from (V15.1). */
  readonly serverStore?: ServerStore;
  readonly manager: ConnectionManager;
  readonly tree: ConnectionsTreeProvider;
  readonly cache: MetadataCache;
  readonly editors: QueryEditors;
  readonly runner: QueryRunner;
  readonly history: QueryHistory;
  readonly showResults: (documentUri: string) => void;
  /** Filled here with what the result page asks the host for (V12.1). */
  readonly pageActions?: PageActions;
  /** Opens a table from the tree as a paged result. */
  readonly openTable: (node: TableNode) => Promise<void>;
  /** Marks the errors of a run in its editor (V3.11). */
  readonly diagnostics: ErrorDiagnostics;
  /** Which open editors edit the definition of an object. */
  readonly objectEdits: ObjectEditRegistry;
  /** Writes a result to a file the user picks. */
  readonly exportResult: (
    resultId: string,
    format: ExportFormat,
    scope?: ExportScope,
  ) => Promise<void>;
  /** Opens a chart of a result (V8.7). */
  readonly chartResult: (resultId: string) => void;
  /** Compares two results picked from the ones of this session (V12.4). */
  readonly compareResults: () => Promise<void>;
  readonly resultHistory: ResultHistoryHandlers;
  /** Connections of drivers that other extensions registered (V12.7). */
  readonly pluginConnections: PluginConnectionHandlers;
  /** The commands of the Servers view and its files (V13.16). */
  readonly servers: ServerCommands['handlers'];
  /** A shell and one-off commands on a server (V13.18). */
  readonly terminals: Record<TerminalCommandName, (...args: unknown[]) => unknown>;
  /** The connections of the project files; notebooks name them by their id there (V12.1). */
  readonly projectConnections: ProjectConnections;
  readonly results: ResultStore;
  /** The queries kept in the project (V12.3). */
  readonly projectQueries: {
    readonly save: () => Promise<void>;
    readonly open: () => Promise<void>;
    readonly remove: () => Promise<void>;
  };
  /** Writes every row of a tree table to a file (V5.4). */
  readonly exportTable: (target?: unknown) => Promise<void>;
  /** Reads the project connection files again. */
  readonly reloadProjects?: () => Promise<void>;
  /** The transaction of the active editor: its status and Commit/Rollback (V4.8). */
  readonly transactions: TransactionStatus;
  readonly transactionModes: TransactionModes;
  /** The values last given to query variables (V10.2.1). */
  readonly variableMemory: QueryVariableMemory;
  /** Opens a table page by page with a filter (V10.2.6: a hit of Find Data). */
  readonly openFiltered: (
    target: SessionTarget,
    table: TableRef,
    filter: TableFilter,
  ) => Promise<void>;
  /** The loaded keys of Redis databases (V7.2). */
  readonly redisKeys: RedisKeyBrowser;
  /** The folders of etcd connections as read so far (V13.19). */
  readonly etcdKeys: EtcdKeyBrowser;
  /** The znodes of ZooKeeper connections as read so far (V13.24). */
  readonly zookeeperNodes: ZookeeperNodeBrowser;
  /** The Connections view, to reveal a key found by a search. */
  readonly treeView: vscode.TreeView<TreeElement>;
  /** The starred nodes (V13.2). */
  readonly favorites: FavoritesStore;
  readonly redisKeySeparator: () => string;
  /** The saved queries of the tree's "Query" folders (V11.12). */
  readonly savedQueries: SavedQueryStore;
  /** The editor's secret store; the Tools page keeps its TinyPNG key there. */
  readonly secrets?: vscode.SecretStorage;
}

/** The items selected in the tree, which VS Code passes after the clicked one. */
function selectionOf(value: unknown): TreeNode[] | undefined {
  return Array.isArray(value) ? value.filter(isTreeNode) : undefined;
}

/** Registers every command in one place; handlers are guarded against unhandled errors. */
/** Actions of the result page that need what `registerCommands` builds. */
export interface PageActions {
  runSql?: SqlTextRunner;
  importInto?: (connectionId: string, table: TableRef) => Promise<void>;
}

export function registerCommands(deps: CommandDeps): vscode.Disposable[] {
  const runner = {
    logger: deps.logger,
    showError: (message: string) =>
      vscode.window.showErrorMessage(vscode.l10n.t('DataNest: {0}', message)),
  };
  const importDeps = {
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    logger: deps.logger,
    servers: deps.serverStore,
    plugins: deps.pluginConnections,
  };
  const connections = connectionCommandHandlers(importDeps);
  const folders = folderCommandHandlers({ store: deps.store });
  const projects = projectCommandHandlers(importDeps);
  const transfer = transferCommandHandlers({ store: deps.store, logger: deps.logger });
  const scripts = scriptCommandHandlers({
    store: deps.store,
    manager: deps.manager,
    runner: new ScriptRunner({ manager: deps.manager, logger: deps.logger }),
    bindings: deps.editors.bindings,
    refresh: (connectionId) => {
      deps.cache.invalidate(connectionId);
      deps.tree.refresh();
    },
    logger: deps.logger,
  });
  const tools = toolCommandHandlers({
    store: deps.store,
    manager: deps.manager,
    logger: deps.logger,
    openFiltered: deps.openFiltered,
  });
  const transfers = tableTransferCommandHandlers({
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    service: new TableTransferService({ manager: deps.manager, logger: deps.logger }),
    refresh: (connectionId) => {
      deps.cache.invalidate(connectionId);
      deps.tree.refresh();
    },
    logger: deps.logger,
  });
  const imports = importCommandHandlers({
    extensionUri: deps.extensionUri,
    openEditor: async (binding, sql) => await deps.editors.newQuery(binding, sql),
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    logger: deps.logger,
  });
  const diagrams = diagramCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    openTable: deps.openTable,
    logger: deps.logger,
  });
  const schemaCompare = schemaCompareCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    openEditor: async (binding, sql) => await deps.editors.newQuery(binding, sql),
    logger: deps.logger,
  });
  const managers = managerCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    history: deps.history,
    dumper: new SqlDumper({ manager: deps.manager, logger: deps.logger }),
    openEditor: async (binding, sql) => await deps.editors.newQuery(binding, sql),
    logger: deps.logger,
  });
  const monitors = monitorCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    logger: deps.logger,
  });
  const toolPages = toolsCommandHandlers({
    extensionUri: deps.extensionUri,
    logger: deps.logger,
    actions: {
      ...(deps.secrets === undefined ? {} : { secrets: deps.secrets }),
      closeConnections: async () => {
        for (const connectionId of deps.manager.connectedIds()) {
          await deps.manager.disconnect(connectionId);
        }
      },
      clearCache: () => {
        deps.cache.invalidate();
      },
    },
  });
  const users = userCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    openEditor: async (binding, sql) => await deps.editors.newQuery(binding, sql),
    logger: deps.logger,
  });
  const dataCompare = dataCompareCommandHandlers({
    extensionUri: deps.extensionUri,
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    openEditor: async (binding, sql) => await deps.editors.newQuery(binding, sql),
    logger: deps.logger,
  });
  const filters = filterCommandHandlers({
    store: deps.store,
    manager: deps.manager,
    cache: deps.cache,
    settings: createSettings(),
  });
  const fillQueryVariables = async (
    statements: readonly SqlStatement[],
    connectionId: string,
    driver: DriverId | undefined,
  ): Promise<FilledStatements | undefined> =>
    await fillVariables(statements, {
      mode: readQueryVariablesMode(),
      memory: deps.variableMemory,
      driver,
      dialect: async () => (await deps.manager.driverOf(connectionId)).dialect,
      ask: askVariableValue,
    });
  const runDeps = {
    runner: deps.runner,
    editors: deps.editors,
    store: deps.store,
    logger: deps.logger,
    showResults: deps.showResults,
    diagnostics: deps.diagnostics,
    isManual: (documentUri: string) => deps.transactionModes.modeOf(documentUri) === 'manual',
    transactionState: (documentUri: string) =>
      deps.manager.transactionState(ConnectionManager.editorOwner(documentUri)),
    fillVariables: fillQueryVariables,
  };
  const runCommands = runCommandHandlers(runDeps);
  const notebooks = new SqlNotebooks({
    store: deps.store,
    projects: deps.projectConnections,
    manager: deps.manager,
    runner: deps.runner,
    results: deps.results,
    run: checkedRunner(runDeps),
    bindings: deps.editors.bindings,
    logger: deps.logger,
  });
  if (deps.pageActions !== undefined) {
    deps.pageActions.runSql = sqlTextRunner(runDeps);
    deps.pageActions.importInto = imports.importInto;
  }
  const explains = explainCommandHandlers({
    extensionUri: deps.extensionUri,
    runner: deps.runner,
    editors: deps.editors,
    store: deps.store,
    logger: deps.logger,
    fillVariables: fillQueryVariables,
  });
  /** Opens the DDL of an object in a new SQL editor on its connection and database. */
  const showDefinition = async (connectionId: string, object: ObjectRef): Promise<void> => {
    const text = await readDefinitionDocument(deps.manager, connectionId, object);
    await deps.editors.newQuery(
      object.database === undefined
        ? { connectionId }
        : { connectionId, database: object.database },
      text,
    );
  };
  /** For pages that stay open while their connection is edited. */
  const pagePolicy = (connectionId: string): WritePolicy =>
    livePolicy(() => deps.store.get(connectionId));
  const onSettingsChange: SettingsEvent = (listener) => deps.store.onDidChange(listener);
  /** Opens the page of a key; the tree follows what the page renames or deletes. */
  const openRedisKey = (place: RedisPlace, key: RedisKeyRef): void => {
    const config = deps.store.get(place.connectionId);
    const policy = pagePolicy(place.connectionId);
    RedisKeyPanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId: place.connectionId,
      database: place.database,
      policy,
      onSettingsChange,
      model: new RedisKeyModel({
        key,
        database: place.database,
        connectionName: config?.name ?? '',
        get readOnly() {
          return policy.readOnly;
        },
        session: async () => await deps.redisKeys.session(place.connectionId, place.database),
      }),
      onChanged: (change) => {
        if (change.renamedFrom !== undefined) {
          deps.redisKeys.forget(change.connectionId, change.database, change.renamedFrom);
        }
        if (change.deleted === true) {
          deps.redisKeys.forget(change.connectionId, change.database, change.key);
        } else {
          deps.redisKeys.include(change.connectionId, change.database, { key: change.key });
        }
        deps.tree.refresh({
          kind: 'redisDatabase',
          connectionId: change.connectionId,
          database: change.database,
          keys: 0,
        });
      },
    });
  };
  /** The tree's session of an etcd connection. */
  const etcdSession = async (connectionId: string) =>
    await deps.manager.acquireEtcd(ConnectionManager.treeOwner(connectionId), { connectionId });
  const openEtcdKey = (
    connectionId: string,
    key: RedisKeyRef,
    options: { readonly watchPrefix?: boolean } = {},
  ): Promise<void> => {
    const config = deps.store.get(connectionId);
    const policy = pagePolicy(connectionId);
    EtcdKeyPanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId,
      policy,
      onSettingsChange,
      model: new EtcdKeyModel({
        key,
        connectionName: config?.name ?? '',
        get readOnly() {
          return policy.readOnly;
        },
        session: async () => await etcdSession(connectionId),
      }),
      onChanged: (change) => {
        // A key that appeared or went changes its folder's listing: read it again.
        deps.etcdKeys.reset(change.connectionId);
        deps.tree.refresh();
      },
      ...(options.watchPrefix === true ? { watchPrefix: true } : {}),
    });
    return Promise.resolve();
  };
  const etcdCluster = etcdClusterHandler({
    store: deps.store,
    session: etcdSession,
    ui: etcdCommandUi(deps.store),
    openSink: (path) => openSnapshotFile(path),
    today: () => new Date().toISOString().slice(0, 10),
    texts: { noEtcd: vscode.l10n.t('There is no etcd connection yet') },
  });
  const etcdCommands = etcdCommandHandlers({
    store: deps.store,
    browser: deps.etcdKeys,
    session: etcdSession,
    tree: deps.tree,
    ui: etcdCommandUi(deps.store),
    openKey: openEtcdKey,
    texts: {
      noEtcd: vscode.l10n.t('There is no etcd connection yet'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
    },
  });
  const etcdAccess = etcdAccessHandler({
    store: deps.store,
    session: etcdSession,
    ui: etcdCommandUi(deps.store),
    texts: {
      noEtcd: vscode.l10n.t('There is no etcd connection yet'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
    },
  });
  /** The tree's session of a ZooKeeper connection. */
  const zookeeperSession = async (connectionId: string) =>
    await deps.manager.acquireZookeeper(ConnectionManager.treeOwner(connectionId), {
      connectionId,
    });
  const openZookeeperNode = (connectionId: string, path: string): Promise<void> => {
    const config = deps.store.get(connectionId);
    const policy = pagePolicy(connectionId);
    ZookeeperNodePanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId,
      policy,
      onSettingsChange,
      model: new ZookeeperNodeModel({
        path,
        connectionName: config?.name ?? '',
        get readOnly() {
          return policy.readOnly;
        },
        session: async () => await zookeeperSession(connectionId),
      }),
      onChanged: (change) => {
        // A znode that appeared or went changes its parent's listing: read it again.
        deps.zookeeperNodes.reset(change.connectionId);
        deps.tree.refresh();
      },
      openNode: (other) => {
        void openZookeeperNode(connectionId, other);
      },
    });
    return Promise.resolve();
  };
  const zookeeperCommands = zookeeperCommandHandlers({
    store: deps.store,
    browser: deps.zookeeperNodes,
    session: zookeeperSession,
    tree: deps.tree,
    ui: zookeeperCommandUi(deps.store),
    openNode: openZookeeperNode,
    texts: {
      noZookeeper: vscode.l10n.t('There is no ZooKeeper connection yet'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
    },
  });
  /** The tree's session of a Kafka connection. */
  const kafkaSession = async (connectionId: string) =>
    await deps.manager.acquireKafka(ConnectionManager.treeOwner(connectionId), { connectionId });
  const openKafkaTopic = (
    connectionId: string,
    topic: string,
    internal: boolean,
  ): Promise<void> => {
    const config = deps.store.get(connectionId);
    const policy = pagePolicy(connectionId);
    KafkaTopicPanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId,
      policy,
      onSettingsChange,
      model: new KafkaTopicModel({
        topic,
        internal,
        connectionName: config?.name ?? '',
        get readOnly() {
          return policy.readOnly;
        },
        session: async () => await kafkaSession(connectionId),
      }),
      onDeleted: () => {
        deps.tree.refresh();
      },
    });
    return Promise.resolve();
  };
  const kafkaDeps = {
    store: deps.store,
    session: kafkaSession,
    tree: deps.tree,
    ui: kafkaCommandUi(deps.store),
    openTopic: openKafkaTopic,
    texts: {
      noKafka: vscode.l10n.t('There is no Kafka connection yet'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
    },
  };
  const kafkaCommands = kafkaCommandHandlers(kafkaDeps);
  const kafkaAdmin = kafkaAdminHandlers(kafkaDeps);
  /** The tree's session of a RabbitMQ connection. */
  const rabbitSession = async (connectionId: string) =>
    await deps.manager.acquireRabbit(ConnectionManager.treeOwner(connectionId), { connectionId });
  const openRabbitObject = (
    connectionId: string,
    kind: 'queue' | 'exchange' | 'vhost' | 'cluster',
    vhost: string,
    name: string,
  ): Promise<void> => {
    const config = deps.store.get(connectionId);
    const policy = pagePolicy(connectionId);
    RabbitObjectPanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId,
      policy,
      onSettingsChange,
      model: new RabbitObjectModel({
        kind,
        vhost,
        name,
        connectionName: config?.name ?? '',
        get readOnly() {
          return policy.readOnly;
        },
        session: async () => await rabbitSession(connectionId),
      }),
      onDeleted: () => {
        deps.tree.refresh();
      },
    });
    return Promise.resolve();
  };
  const rabbitCommands = rabbitCommandHandlers({
    store: deps.store,
    session: rabbitSession,
    tree: deps.tree,
    ui: rabbitCommandUi(deps.store),
    openObject: openRabbitObject,
    texts: {
      noRabbit: vscode.l10n.t('There is no RabbitMQ connection yet'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
    },
  });
  const lokiCommands = lokiCommandHandlers({
    store: deps.store,
    bindings: deps.editors.bindings,
    activeEditor: () => {
      const editor = vscode.window.activeTextEditor;
      if (editor === undefined) {
        return undefined;
      }
      return {
        uri: editor.document.uri.toString(),
        text: editor.document.getText(),
        replaceText: async (text) => {
          await editor.edit((edit) => {
            edit.replace(
              new vscode.Range(
                editor.document.positionAt(0),
                editor.document.positionAt(editor.document.getText().length),
              ),
              text,
            );
          });
        },
      };
    },
    ui: {
      pick: async (title, choices, current) =>
        await vscode.window
          .showQuickPick(
            choices.map((label) => ({ label, ...(label === current ? { description: '✓' } : {}) })),
            { title },
          )
          .then((picked) => picked?.label),
      inputDuration: async (title, prompt, check) =>
        await vscode.window.showInputBox({ title, prompt, validateInput: check }),
      warn: (message) => {
        void vscode.window.showWarningMessage(message);
      },
    },
  });
  const redisKeyFileCommands = redisKeyFileCommandHandlers({
    browser: deps.redisKeys,
    store: deps.store,
    tree: deps.tree,
    ...keyFileEditorDeps,
  });
  const redisKeyCommands = redisKeyCommandHandlers({
    browser: deps.redisKeys,
    store: deps.store,
    tree: deps.tree,
    askPattern: async (current) =>
      await vscode.window.showInputBox({
        title: vscode.l10n.t('Filter Keys'),
        prompt: vscode.l10n.t(
          'A pattern: * any characters, ? one, [abc] one of them. Empty shows every key.',
        ),
        value: current ?? '',
        placeHolder: 'user:*',
      }),
    pickConnection: async (ids) => {
      const chosen = await vscode.window.showQuickPick(
        ids.map((id) => {
          const config = deps.store.get(id);
          return {
            label: config?.name ?? id,
            description: config === undefined ? '' : describeTarget(config),
            id,
          };
        }),
        { placeHolder: vscode.l10n.t('Pick a Redis connection') },
      );
      return chosen?.id;
    },
    findKey: async (place, initial) =>
      await pickRedisKey(deps.redisKeys, place, initial, deps.logger),
    reveal: async (place, key) => {
      await deps.treeView.reveal(keyNodeOf(place, key, deps.redisKeySeparator()), {
        select: true,
        focus: true,
        expand: false,
      });
    },
    noRedisMessage: vscode.l10n.t('There is no Redis connection yet'),
    withCountProgress: async (title, task) => {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title, cancellable: true },
        async (_progress, token) => {
          await task({
            get aborted() {
              return token.isCancellationRequested;
            },
          });
        },
      );
    },
    openKey: async (place, key) => {
      openRedisKey(place, key);
      await Promise.resolve();
    },
    askNewKey,
    askName: async (current) =>
      await vscode.window.showInputBox({
        title: vscode.l10n.t('Rename Key'),
        prompt: vscode.l10n.t('The new name of "{0}"', current),
        value: current,
        validateInput: (text) => (text === '' ? vscode.l10n.t('A key needs a name') : undefined),
      }),
    confirm: async (message, detail, action) =>
      (await vscode.window.showWarningMessage(
        message,
        { modal: true, ...(detail === undefined ? {} : { detail }) },
        action,
      )) === action,
    openConsole: (place) => {
      const config = deps.store.get(place.connectionId);
      if (config !== undefined) {
        RedisConsolePanel.show({
          extensionUri: deps.extensionUri,
          logger: deps.logger,
          manager: deps.manager,
          config,
          database: place.database,
          policy: pagePolicy(place.connectionId),
          onSettingsChange,
          safeMode: readSafeMode,
        });
      }
    },
    openServerInfo: (place) => {
      const config = deps.store.get(place.connectionId);
      if (config !== undefined) {
        RedisInfoPanel.show({
          extensionUri: deps.extensionUri,
          logger: deps.logger,
          config,
          session: async () => await deps.redisKeys.session(place.connectionId, place.database),
        });
      }
    },
    texts: {
      deleteKeys: (names) =>
        names.length === 1
          ? vscode.l10n.t('Delete the key "{0}"?', names[0] ?? '')
          : vscode.l10n.t('Delete {0} keys?', names.length),
      deleteAction: vscode.l10n.t('Delete'),
      productionDetail: (connection) =>
        vscode.l10n.t('"{0}" is a production connection.', connection),
      replaceKey: (name) => vscode.l10n.t('The key "{0}" already exists. Replace it?', name),
      replaceAction: vscode.l10n.t('Replace'),
      changeAction: vscode.l10n.t('Change'),
      readOnly: vscode.l10n.t('The connection is read-only: nothing may change'),
      countingTitle: (prefix) => vscode.l10n.t('Counting keys under {0}…', prefix),
    },
  });
  // A double click on a table opens it and leaves its row as it was (V11.12).
  const expansion = new ExpansionKeeper<TreeNode>(
    {
      idOf: nodeId,
      expand: (node) => {
        ignoreRefusal(deps.treeView.reveal(node, { select: false, focus: false, expand: true }));
      },
      collapse: () => {
        void vscode.commands.executeCommand('list.collapse');
      },
    },
    undefined,
    undefined,
    undefined,
    () =>
      vscode.workspace
        .getConfiguration(CONFIG_SECTION)
        .get<boolean>(CONFIG_KEYS.treeExpandOnlyByArrow, true),
  );
  deps.tree.holdChildren = async (node) => {
    await expansion.quiet(node);
  };
  const expansionEvents = [
    deps.treeView.onDidExpandElement((event) => {
      if (isTreeNode(event.element)) {
        expansion.expanded(event.element);
      }
    }),
    deps.treeView.onDidCollapseElement((event) => {
      if (isTreeNode(event.element)) {
        expansion.collapsed(event.element);
      }
    }),
  ];
  const favoriteCommands = favoriteCommandHandlers({ favorites: deps.favorites });
  const treeCommands = treeCommandHandlers({
    manager: deps.manager,
    expansion,
    openNodeSql: async (connectionId, target) => {
      const text = await readNodeSql(deps.manager, connectionId, target);
      const database = nodeSqlDatabase(target);
      await deps.editors.newQuery(
        database === undefined ? { connectionId } : { connectionId, database },
        text,
      );
    },
    showActions: (node) => showNodeActions(node, deps.extensionUri),
    tree: deps.tree,
    // Refresh means "ask the server again", for SQL structure and Redis keys alike.
    cache: {
      invalidate: (connectionId?: string) => {
        deps.cache.invalidate(connectionId);
        deps.redisKeys.reset(connectionId);
        deps.etcdKeys.reset(connectionId);
        deps.zookeeperNodes.reset(connectionId);
      },
    },
    openTable: deps.openTable,
    showDefinition,
    clipboard: vscode.env.clipboard,
    noTargetMessage: vscode.l10n.t('Pick a connection in the DataNest view first'),
    reloadProjects: deps.reloadProjects,
    confirmDisconnect: async (connectionId) => {
      const open = deps.manager.ownersInTransaction(connectionId).length;
      if (open === 0) {
        return true;
      }
      const disconnect = vscode.l10n.t('Disconnect');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0} editor(s) have an open transaction. Disconnect anyway?', open),
        {
          modal: true,
          detail: vscode.l10n.t('The server rolls back every change that was not committed.'),
        },
        disconnect,
      );
      return choice === disconnect;
    },
  });
  const schemaDeps = {
    actions: new SchemaActions({ manager: deps.manager, cache: deps.cache, logger: deps.logger }),
    ui: schemaUi(),
    texts: schemaTexts(),
    tree: deps.tree,
    openEditor: async (binding: DocumentBinding, sql: string) =>
      await deps.editors.newQuery(binding, sql),
    policy: (connectionId: string) => policyOf(deps.store.get(connectionId)),
  };
  const perform = schemaPerformer(schemaDeps);
  const openDesigner = async (
    connectionId: string,
    scope: ObjectScope,
    table?: string,
    tab?: TableTab,
  ): Promise<unknown> =>
    TableDesignerPanel.show({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      connectionId,
      scope,
      ...(table === undefined ? {} : { table }),
      ...(tab === undefined ? {} : { tab }),
      driver: await deps.manager.driverOf(connectionId),
      metadata: async () =>
        deps.cache.wrap(
          connectionId,
          (await browseSession(deps.manager, connectionId, scope.database)).metadata,
        ),
      openSql: async (sql) => {
        await deps.editors.newQuery(
          scope.database === undefined
            ? { connectionId }
            : { connectionId, database: scope.database },
          sql,
        );
      },
      copyText: async (text) => {
        await vscode.env.clipboard.writeText(text);
      },
      editObject: async (object) => {
        await objectEdits.editObject(connectionId, object);
      },
      texts: {
        createTable: (name) => schemaDeps.texts.createTable(name),
        create: schemaDeps.texts.create,
        alterTable: (name) => schemaDeps.texts.alterTable(name),
        apply: schemaDeps.texts.apply,
        dropObject: (name) => schemaDeps.texts.dropObject(name),
        drop: schemaDeps.texts.drop,
      },
      perform,
    });
  const schemaCommands = schemaCommandHandlers({
    ...schemaDeps,
    manager: deps.manager,
    openDesigner: async (connectionId, scope, table) =>
      await openDesigner(connectionId, scope, table),
    planMove: async (connectionId, table, column, direction) => {
      const { metadata } = await browseSession(deps.manager, connectionId, table.database);
      const plan = await planColumnReorder(
        metadata,
        await deps.manager.driverOf(connectionId),
        table,
        column,
        direction,
      );
      return plan?.kind === 'action' ? plan.action : plan;
    },
  });
  const savedQueryCommands = savedQueryCommandHandlers({
    store: deps.savedQueries,
    tree: deps.tree,
    open: async (connectionId, scope, path) => {
      const uri = vscode.Uri.file(path);
      const document = await vscode.workspace.openTextDocument(uri);
      deps.editors.bindings.bind(
        uri.toString(),
        scope.database === undefined
          ? { connectionId }
          : { connectionId, database: scope.database },
      );
      await vscode.window.showTextDocument(document, { preview: false });
    },
    askName: async ({ title, value, validate }) =>
      await vscode.window.showInputBox({
        title,
        value,
        validateInput: validate,
        ignoreFocusOut: true,
      }),
    confirmDelete: async (title, deleteLabel) =>
      (await vscode.window.showWarningMessage(title, { modal: true }, deleteLabel)) === deleteLabel,
    showError: (message) => {
      void vscode.window.showErrorMessage(message);
    },
    texts: {
      newName: vscode.l10n.t('Name of the new query'),
      renameTo: (name) => vscode.l10n.t('New name for "{0}"', name),
      deleteQuery: (name) => vscode.l10n.t('Delete the saved query "{0}"?', name),
      delete: vscode.l10n.t('Delete'),
      failed: (message) => vscode.l10n.t('DataNest: {0}', message),
    },
  });
  const objectEdits = objectEditHandlers({
    manager: deps.manager,
    registry: deps.objectEdits,
    readDefinition: async (connectionId, object) =>
      await (
        await browseSession(deps.manager, connectionId, object.database)
      ).metadata.getDefinition(object),
    renderDefinition: async (connectionId, statements) =>
      definitionDocument(statements, (await deps.manager.driverOf(connectionId)).id),
    openDocument: async (binding, text) =>
      (await deps.editors.newQuery(binding, text)).uri.toString(),
    textOf: (documentUri) =>
      vscode.workspace.textDocuments
        .find((document) => document.uri.toString() === documentUri)
        ?.getText(),
    perform,
    info: (message) => {
      void vscode.window.showInformationMessage(message);
    },
    texts: {
      applyTitle: (name) => vscode.l10n.t('Replace "{0}" with the edited definition?', name),
      apply: vscode.l10n.t('Apply'),
      notAnObjectEditor: vscode.l10n.t(
        'This editor does not edit a database object: open one with "Edit Definition…" in the DataNest view',
      ),
      nothingToApply: vscode.l10n.t('Nothing to apply: the editor is empty'),
    },
  });
  const generate = templateCommandHandlers({
    dialectOf: async (connectionId) => (await deps.manager.driverOf(connectionId)).dialect,
    metadataOf: async (connectionId, database) =>
      deps.cache.wrap(
        connectionId,
        (await browseSession(deps.manager, connectionId, database)).metadata,
      ),
    openSnippet: async (binding, snippet) => {
      await deps.editors.newQuery(binding);
      await vscode.window.activeTextEditor?.insertSnippet(new vscode.SnippetString(snippet));
    },
  });
  let pings: PingPanel[] = [];
  const mongoEditors = new MongoEditors({
    extensionUri: deps.extensionUri,
    logger: deps.logger,
    manager: deps.manager,
    store: deps.store,
    safeMode: readSafeMode,
    // A connection's own timeout (V4.9) wins over the setting.
    maxTimeMS: (connectionId) => {
      const own = deps.store.get(connectionId)?.options?.queryTimeout;
      return own === undefined ? readQueryTimeoutMs() : own * 1000;
    },
  });
  const elasticEditors = new ElasticEditors({
    extensionUri: deps.extensionUri,
    logger: deps.logger,
    manager: deps.manager,
    store: deps.store,
    safeMode: readSafeMode,
    timeoutMs: (connectionId) => {
      const own = deps.store.get(connectionId)?.options?.queryTimeout;
      return own === undefined ? readQueryTimeoutMs() : own * 1000;
    },
  });
  const handlers: Record<CommandId, (target?: CommandTarget, ...rest: unknown[]) => unknown> = {
    [COMMAND_IDS.showLogs]: () => {
      deps.channel.show(true);
    },
    [COMMAND_IDS.reportIssue]: async () => {
      const url = bugReportUrl({
        extensionVersion: deps.extensionVersion,
        editorName: vscode.env.appName,
        editorVersion: vscode.version,
        platform: process.platform,
        arch: process.arch,
        osRelease: release(),
        language: vscode.env.language,
      });
      await vscode.env.openExternal(vscode.Uri.parse(url));
    },
    [COMMAND_IDS.addConnection]: connections.add,
    [COMMAND_IDS.createFolder]: folders.createFolder,
    [COMMAND_IDS.renameFolder]: folders.renameFolder,
    [COMMAND_IDS.createSubfolder]: folders.createSubfolder,
    [COMMAND_IDS.moveFolder]: folders.moveFolder,
    [COMMAND_IDS.removeFolder]: folders.removeFolder,
    [COMMAND_IDS.moveToFolder]: (target, ...rest: unknown[]) =>
      folders.moveToFolder(target, selectionOf(rest[0])),
    [COMMAND_IDS.setConnectionColor]: folders.setColor,
    [COMMAND_IDS.moveToProject]: projects.moveToProject,
    [COMMAND_IDS.moveToUser]: projects.moveToUser,
    [COMMAND_IDS.openProjectFile]: projects.openFile,
    [COMMAND_IDS.filterDatabases]: filters.filterDatabases,
    [COMMAND_IDS.filterSchemas]: filters.filterSchemas,
    [COMMAND_IDS.addConnectionFromUrl]: (target) =>
      addConnectionFromUrl(importDeps, typeof target === 'string' ? target : undefined),
    [COMMAND_IDS.importEnvConnections]: () => importConnectionsFromEnv(importDeps),
    [COMMAND_IDS.exportConnections]: () => transfer.exportConnections(),
    [COMMAND_IDS.importConnections]: (target) => transfer.importConnections(target),
    [COMMAND_IDS.editConnection]: connections.edit,
    [COMMAND_IDS.duplicateConnection]: connections.duplicate,
    [COMMAND_IDS.removeConnection]: connections.remove,
    [COMMAND_IDS.disableConnection]: connections.disable,
    [COMMAND_IDS.enableConnection]: connections.enable,
    [COMMAND_IDS.connect]: treeCommands.connect,
    [COMMAND_IDS.disconnect]: treeCommands.disconnect,
    [COMMAND_IDS.addFavorite]: favoriteCommands.add,
    [COMMAND_IDS.removeFavorite]: favoriteCommands.remove,
    [COMMAND_IDS.refreshTree]: treeCommands.refresh,
    [COMMAND_IDS.copyName]: treeCommands.copyName,
    [COMMAND_IDS.openTable]: treeCommands.openTable,
    [COMMAND_IDS.clickTable]: treeCommands.clickTable,
    [COMMAND_IDS.clickNode]: treeCommands.clickNode,
    [COMMAND_IDS.openNodeSql]: treeCommands.openNodeSql,
    [COMMAND_IDS.nodeActions]: treeCommands.nodeActions,
    [COMMAND_IDS.moveColumnUp]: schemaCommands.moveColumnUp,
    [COMMAND_IDS.moveColumnDown]: schemaCommands.moveColumnDown,
    [COMMAND_IDS.newSavedQuery]: savedQueryCommands.newSavedQuery,
    [COMMAND_IDS.openSavedQuery]: savedQueryCommands.openSavedQuery,
    [COMMAND_IDS.renameSavedQuery]: savedQueryCommands.renameSavedQuery,
    [COMMAND_IDS.deleteSavedQuery]: savedQueryCommands.deleteSavedQuery,
    [COMMAND_IDS.openAccount]: (target) => users.showUsers(target),
    [COMMAND_IDS.showDefinition]: treeCommands.showDefinition,
    [COMMAND_IDS.createDatabase]: schemaCommands.createDatabase,
    [COMMAND_IDS.dropDatabase]: schemaCommands.dropDatabase,
    [COMMAND_IDS.createSchema]: schemaCommands.createSchema,
    [COMMAND_IDS.dropSchema]: schemaCommands.dropSchema,
    [COMMAND_IDS.createTable]: schemaCommands.createTable,
    [COMMAND_IDS.designTable]: schemaCommands.designTable,
    [COMMAND_IDS.tableProperties]: async (arg: unknown) => {
      const open = propertiesTarget(arg);
      if (open !== undefined) {
        await openDesigner(open.connectionId, open.scope, open.table, open.tab);
      }
    },
    [COMMAND_IDS.generateSelect]: generate('select'),
    [COMMAND_IDS.generateInsert]: generate('insert'),
    [COMMAND_IDS.generateUpdate]: generate('update'),
    [COMMAND_IDS.generateDelete]: generate('delete'),
    [COMMAND_IDS.dropTable]: schemaCommands.dropTable,
    [COMMAND_IDS.renameTable]: schemaCommands.renameTable,
    [COMMAND_IDS.truncateTable]: schemaCommands.truncateTable,
    [COMMAND_IDS.dropObject]: schemaCommands.dropObject,
    [COMMAND_IDS.editObject]: objectEdits.edit,
    [COMMAND_IDS.applyObject]: async (target?: unknown) =>
      await objectEdits.apply(
        typeof target === 'string'
          ? target
          : vscode.window.activeTextEditor?.document.uri.toString(),
      ),
    [COMMAND_IDS.runSqlFile]: (target) => scripts.runFile(target),
    [COMMAND_IDS.importData]: (target) => imports.importData(target),
    [COMMAND_IDS.generateData]: (target) => imports.generateData(target),
    [COMMAND_IDS.compareData]: (target) => dataCompare.compareData(target),
    [COMMAND_IDS.compareSchemas]: (target) => schemaCompare.compareSchemas(target),
    [COMMAND_IDS.showMonitor]: (target) => monitors.showMonitor(target),
    [COMMAND_IDS.openManager]: (target) => managers.open(target),
    [COMMAND_IDS.openTools]: () => {
      toolPages.openTools();
    },
    [COMMAND_IDS.showUsers]: (target) => users.showUsers(target),
    [COMMAND_IDS.showErDiagram]: (target, ...rest: unknown[]) =>
      diagrams.showErDiagram(target, selectionOf(rest[0])),
    [COMMAND_IDS.transferTables]: (target, ...rest: unknown[]) =>
      transfers.transfer(target, selectionOf(rest[0])),
    [COMMAND_IDS.duplicateTable]: (target) => transfers.duplicate(target),
    [COMMAND_IDS.findData]: (target) => tools.findData(target),
    [COMMAND_IDS.documentSchema]: (target) => tools.documentSchema(target),
    [COMMAND_IDS.openTerminal]: (target) => tools.openTerminal(target),
    [COMMAND_IDS.openSqliteFile]: openSqliteFileCommand({
      store: deps.store,
      manager: deps.manager,
      treeView: deps.treeView,
    }),
    [COMMAND_IDS.filterTables]: async (target) => {
      if (!isTreeNode(target) || target.kind !== 'group') {
        return;
      }
      const text = await vscode.window.showInputBox({
        title:
          target.group === 'views' ? vscode.l10n.t('Filter Views') : vscode.l10n.t('Filter Tables'),
        prompt: vscode.l10n.t(
          'Words find names that contain them; * and ? are wildcards, ! hides: app_*, !tmp. Empty shows all.',
        ),
        value: deps.tree.groupFilter(target) ?? '',
      });
      if (text !== undefined) {
        deps.tree.setGroupFilter(target, text);
      }
    },
    [COMMAND_IDS.exportData]: (target) => deps.exportTable(target),
    [COMMAND_IDS.dumpSql]: (target) => managers.openDump(target),
    [COMMAND_IDS.exportResult]: async () => {
      const document = vscode.window.activeTextEditor?.document;
      const panel =
        document?.languageId === 'sql' ? ResultsPanel.find(document.uri.toString()) : undefined;
      const resultId = panel?.activeResultId;
      if (resultId === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Run a query first: there is no result to export'),
        );
        return undefined;
      }
      const format = await vscode.window.showQuickPick([...EXPORT_FORMATS], {
        placeHolder: vscode.l10n.t('Pick a format'),
      });
      if (format === undefined || !isExportFormat(format)) {
        return undefined;
      }
      await deps.exportResult(resultId, format);
      return undefined;
    },
    [COMMAND_IDS.compareResults]: () => deps.compareResults(),
    [COMMAND_IDS.addPluginConnection]: () => deps.pluginConnections.add(),
    [COMMAND_IDS.resultHistory]: () => deps.resultHistory.showHistory(),
    [COMMAND_IDS.pinResult]: () => {
      const document = [vscode.window.activeTextEditor, ...vscode.window.visibleTextEditors].find(
        (editor) => editor?.document.languageId === 'sql',
      )?.document;
      const panel = document === undefined ? undefined : ResultsPanel.find(document.uri.toString());
      const resultId = panel?.activeResultId;
      const pinned = resultId === undefined ? undefined : deps.resultHistory.togglePin(resultId);
      if (pinned === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Run a query first: there is no result to pin'),
        );
      }
      return undefined;
    },
    [COMMAND_IDS.newNotebook]: () => notebooks.create(),
    [COMMAND_IDS.selectNotebookConnection]: () => notebooks.selectConnection(),
    [COMMAND_IDS.saveProjectQuery]: () => deps.projectQueries.save(),
    [COMMAND_IDS.openProjectQuery]: () => deps.projectQueries.open(),
    [COMMAND_IDS.deleteProjectQuery]: () => deps.projectQueries.remove(),
    [COMMAND_IDS.chartResult]: () => {
      // The results panel itself may have the focus: then the SQL editor beside it counts.
      const document = [vscode.window.activeTextEditor, ...vscode.window.visibleTextEditors].find(
        (editor) => editor?.document.languageId === 'sql',
      )?.document;
      const panel = document === undefined ? undefined : ResultsPanel.find(document.uri.toString());
      const resultId = panel?.activeResultId;
      if (resultId === undefined) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Run a query first: there is no result to chart'),
        );
        return undefined;
      }
      deps.chartResult(resultId);
      return undefined;
    },
    [COMMAND_IDS.showHistory]: (scope) => {
      showHistory(
        { history: deps.history, store: deps.store, editors: deps.editors },
        historyScopeOf(scope),
      );
    },
    [COMMAND_IDS.searchObjects]: () => {
      const settings = createSettings();
      showObjectSearch({
        manager: deps.manager,
        store: deps.store,
        cache: deps.cache,
        showSystemObjects: () => settings.showSystemObjects(),
        openTable: deps.openTable,
        showDefinition,
        logger: deps.logger,
      });
    },
    [COMMAND_IDS.newQuery]: async (target?: CommandTarget) => {
      // From the tree the query starts on the clicked connection and database.
      const connectionId = connectionIdOf(target);
      if (connectionId === undefined) {
        return await deps.editors.newQuery();
      }
      const scope = isTreeNode(target) ? scopeOf(target) : {};
      return await deps.editors.newQuery(
        scope.database === undefined
          ? { connectionId }
          : { connectionId, database: scope.database },
      );
    },
    [COMMAND_IDS.selectConnection]: async () => await deps.editors.selectConnection(),
    [COMMAND_IDS.runQuery]: runCommands.run,
    [COMMAND_IDS.runAll]: runCommands.runAll,
    [COMMAND_IDS.runRange]: runCommands.runRange,
    [COMMAND_IDS.cancelQuery]: runCommands.cancel,
    [COMMAND_IDS.explainQuery]: explains.explain,
    [COMMAND_IDS.explainAnalyze]: explains.explainAnalyze,
    [COMMAND_IDS.commitTransaction]: () => deps.transactions.end('commit'),
    [COMMAND_IDS.rollbackTransaction]: () => deps.transactions.end('rollback'),
    [COMMAND_IDS.toggleTransactionMode]: () => {
      deps.transactions.toggleMode();
    },
    [COMMAND_IDS.showResults]: () => {
      const document = vscode.window.activeTextEditor?.document;
      if (document?.languageId !== 'sql') {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('Open a SQL query first: DataNest: New Query'),
        );
        return undefined;
      }
      deps.showResults(document.uri.toString());
      return undefined;
    },
    [COMMAND_IDS.redisLoadMoreKeys]: redisKeyCommands.loadMoreKeys,
    [COMMAND_IDS.redisCountKeys]: redisKeyCommands.countKeys,
    [COMMAND_IDS.addServer]: deps.servers.addServer,
    [COMMAND_IDS.editServer]: deps.servers.editServer,
    [COMMAND_IDS.removeServer]: deps.servers.removeServer,
    [COMMAND_IDS.disconnectServer]: deps.servers.disconnectServer,
    [COMMAND_IDS.toggleServerReadOnly]: deps.servers.toggleServerReadOnly,
    [COMMAND_IDS.refreshServers]: deps.servers.refreshServers,
    [COMMAND_IDS.exportServers]: deps.servers.exportServers,
    [COMMAND_IDS.importServers]: deps.servers.importServers,
    [COMMAND_IDS.openServerTerminal]: deps.terminals.openTerminal,
    [COMMAND_IDS.runServerCommand]: deps.terminals.runCommand,
    [COMMAND_IDS.sftpOpen]: deps.servers.open,
    [COMMAND_IDS.sftpUpload]: deps.servers.upload,
    [COMMAND_IDS.sftpUploadFolder]: deps.servers.uploadFolder,
    [COMMAND_IDS.sftpDownload]: deps.servers.download,
    [COMMAND_IDS.sftpRename]: deps.servers.rename,
    [COMMAND_IDS.sftpDelete]: deps.servers.delete,
    [COMMAND_IDS.sftpNewFolder]: deps.servers.newFolder,
    [COMMAND_IDS.sftpNewFile]: deps.servers.newFile,
    [COMMAND_IDS.sftpChmod]: deps.servers.chmod,
    [COMMAND_IDS.sftpChmodTree]: deps.servers.chmodTree,
    [COMMAND_IDS.sftpChown]: deps.servers.chown,
    [COMMAND_IDS.sftpCompare]: deps.servers.compareWithLocal,
    [COMMAND_IDS.sftpCompareServer]: deps.servers.compareWithServerFile,
    [COMMAND_IDS.sftpCopyPath]: deps.servers.copyPath,
    [COMMAND_IDS.sftpCopyTo]: deps.servers.copyTo,
    [COMMAND_IDS.sftpMoveTo]: deps.servers.moveTo,
    [COMMAND_IDS.sftpRefresh]: deps.servers.refresh,
    [COMMAND_IDS.redisExportKeys]: redisKeyFileCommands.exportKeys,
    [COMMAND_IDS.redisRestoreKeys]: redisKeyFileCommands.restoreKeys,
    [COMMAND_IDS.redisFilterKeys]: redisKeyCommands.filterKeys,
    [COMMAND_IDS.redisFindKey]: redisKeyCommands.findKey,
    [COMMAND_IDS.redisOpenKey]: redisKeyCommands.openKey,
    [COMMAND_IDS.etcdLoadMoreKeys]: etcdCommands.loadMoreKeys,
    [COMMAND_IDS.etcdOpenKey]: etcdCommands.openKey,
    [COMMAND_IDS.etcdFindKey]: etcdCommands.findKey,
    [COMMAND_IDS.etcdNewKey]: etcdCommands.newKey,
    [COMMAND_IDS.etcdManageAccess]: etcdAccess,
    [COMMAND_IDS.etcdCluster]: etcdCluster,
    [COMMAND_IDS.etcdWatchPrefix]: etcdCommands.watchPrefix,
    [COMMAND_IDS.etcdDeleteKeys]: etcdCommands.deleteKeys,
    [COMMAND_IDS.zookeeperLoadMoreNodes]: zookeeperCommands.loadMoreNodes,
    [COMMAND_IDS.zookeeperOpenNode]: zookeeperCommands.openNode,
    [COMMAND_IDS.zookeeperGoToNode]: zookeeperCommands.goToNode,
    [COMMAND_IDS.zookeeperNewNode]: zookeeperCommands.newNode,
    [COMMAND_IDS.zookeeperDeleteNodes]: zookeeperCommands.deleteNodes,
    [COMMAND_IDS.kafkaOpenTopic]: kafkaCommands.openTopic,
    [COMMAND_IDS.kafkaNewTopic]: kafkaCommands.newTopic,
    [COMMAND_IDS.kafkaDeleteTopic]: kafkaCommands.deleteTopic,
    [COMMAND_IDS.kafkaResetOffsets]: kafkaCommands.resetOffsets,
    [COMMAND_IDS.kafkaManageAcls]: kafkaAdmin.manageAcls,
    [COMMAND_IDS.kafkaManageSettings]: kafkaAdmin.manageSettings,
    [COMMAND_IDS.lokiSetRange]: lokiCommands.setRange,
    [COMMAND_IDS.lokiFollow]: lokiCommands.follow,
    [COMMAND_IDS.rabbitOpenObject]: rabbitCommands.openObject,
    [COMMAND_IDS.rabbitOpenCluster]: rabbitCommands.openCluster,
    [COMMAND_IDS.rabbitNewQueue]: rabbitCommands.newQueue,
    [COMMAND_IDS.rabbitNewExchange]: rabbitCommands.newExchange,
    [COMMAND_IDS.rabbitPurgeQueue]: rabbitCommands.purgeQueue,
    [COMMAND_IDS.rabbitDeleteObject]: rabbitCommands.deleteObject,
    [COMMAND_IDS.rabbitNewVhost]: rabbitCommands.newVhost,
    [COMMAND_IDS.rabbitDeleteVhost]: rabbitCommands.deleteVhost,
    [COMMAND_IDS.redisNewKey]: redisKeyCommands.newKey,
    [COMMAND_IDS.redisRenameKey]: redisKeyCommands.renameKey,
    [COMMAND_IDS.redisOpenConsole]: redisKeyCommands.openConsole,
    [COMMAND_IDS.redisServerInfo]: redisKeyCommands.serverInfo,
    [COMMAND_IDS.redisDeleteKeys]: (target, selection) =>
      redisKeyCommands.deleteKeys(target, selection),
    [COMMAND_IDS.mongoNewQuery]: async (target) => {
      await mongoEditors.newQuery(target);
    },
    [COMMAND_IDS.mongoRunQuery]: async () => {
      await mongoEditors.runAtCursor();
    },
    [COMMAND_IDS.mongoRunStatement]: async (range) => {
      await mongoEditors.runStatement(range);
    },
    [COMMAND_IDS.mongoPickDatabase]: async () => {
      await mongoEditors.pickDatabase();
    },
    ...elasticCommands({
      manager: deps.manager,
      store: deps.store,
      tree: deps.tree,
      editors: elasticEditors,
    }),
    ...mongoCommands({
      extensionUri: deps.extensionUri,
      logger: deps.logger,
      manager: deps.manager,
      store: deps.store,
      tree: deps.tree,
    }),
    [COMMAND_IDS.openPing]: () => {
      const panel = new PingPanel(deps.extensionUri, deps.logger);
      pings = [...pings.filter((open) => !open.isDisposed), panel];
      return panel;
    },
  };
  const commands = Object.entries(handlers).map(([id, handler]) =>
    // An entry of the Favorites group stands for its node: commands work on the node.
    vscode.commands.registerCommand(id, (...args: unknown[]) =>
      guardCommand(id, handler, runner)(...(args.map(unwrapFavorite) as never[])),
    ),
  );
  return [
    ...commands,
    notebooks,
    ...expansionEvents,
    mongoEditors,
    elasticEditors,
    {
      dispose: () => {
        for (const panel of pings) {
          panel.dispose();
        }
        pings = [];
        ConnectionFormPanel.disposeAll();
        TableDesignerPanel.disposeAll();
        DataImportPanel.disposeAll();
        TestDataPanel.disposeAll();
        ErDiagramPanel.disposeAll();
        QueryPlanPanel.disposeAll();
        SchemaComparePanel.disposeAll();
        ServerMonitorPanel.disposeAll();
        ToolsPanel.disposeAll();
        UserAdminPanel.disposeAll();
        ResultChartPanel.disposeAll();
        DataComparePanel.disposeAll();
        ResultsPanel.disposeAll();
        RedisKeyPanel.disposeAll();
        EtcdKeyPanel.disposeAll();
        ZookeeperNodePanel.disposeAll();
        RedisConsolePanel.disposeAll();
        RedisInfoPanel.disposeAll();
        MongoDocumentsPanel.disposeAll();
        ElasticResultPanel.disposeAll();
      },
    },
  ];
}

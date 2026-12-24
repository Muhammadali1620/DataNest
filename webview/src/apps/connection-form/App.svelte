<script lang="ts">
  import { onMount } from 'svelte';
  import SecretInput from '../../components/SecretInput.svelte';
  import {
    CONNECTION_COLORS,
    CONNECTION_LIMITS,
    filterSupport,
    isFileDriver,
    MAX_SSH_JUMPS,
    optionSupport,
    REDIS_MODES,
  } from '../../../../src/shared/connection';
  import {
    DEFAULT_PROXY_PORTS,
    type DriverId,
    type ProxyKind,
    type RedisMode,
    supportsSocket,
  } from '../../../../src/shared/connection';
  import type {
    ConnectionFormProtocol,
    ConnectionFormState,
  } from '../../../../src/shared/protocols/connection-form';
  import { PASSWORD_MAX_LENGTH } from '../../../../src/shared/protocols/connection-form';
  import type { RpcPeer } from '../../../../src/shared/rpc';
  import Field from '../../components/Field.svelte';
  import SshHopEditor from './SshHopEditor.svelte';
  import TlsEditor from './TlsEditor.svelte';
  import OptionsEditor from './OptionsEditor.svelte';
  import MongoFields from './MongoFields.svelte';
  import DriverPicker from './DriverPicker.svelte';
  import { driverChoices } from './driver-choices';
  import DbMark from '../../components/DbMark.svelte';
  import Icon from '../../components/Icon.svelte';
  import type { MessageKey } from '../../l10n/en';
  import type { Translate } from '../../lib/i18n';
  import { parseConnectionUrl } from '../../../../src/shared/connection-url';
  import {
    SERVER_PRESETS,
    serverPreset,
    type ServerPresetId,
  } from '../../../../src/shared/server-presets';
  import {
    applyPreset,
    applyServer,
    applyServerToJump,
    availableServers,
    type ServerLinks,
    serverStoredFor,
    applyUrl,
    changeRedisMode,
    sshAllowed,
    fieldsFrom,
    type FormFields,
    moveJump,
    newHopFields,
    portOffered,
    problemMessage,
    problemsOf,
    proxyPortAfterKind,
    toDraft,
    URL_PROBLEM_MESSAGES,
  } from './form-model';

  interface Props {
    rpc: RpcPeer<ConnectionFormProtocol['webview'], ConnectionFormProtocol['host']>;
    t: Translate;
  }

  const { rpc, t }: Props = $props();

  interface Notice {
    kind: 'ok' | 'error';
    text: string;
  }

  // The generic form keeps the declared type: `= $state(undefined)` would narrow it.
  let formState = $state<ConnectionFormState | undefined>(undefined);
  let fields = $state<FormFields | undefined>(undefined);
  /** What the Database list shows: a driver id, or `preset:<id>` for a compatible server. */
  let choice = $state('');
  let busy = $state<'test' | 'save' | undefined>(undefined);
  let notice = $state<Notice | undefined>(undefined);
  /** Problems are shown only after the first attempt, so a new form is not all red. */
  let showProblems = $state(false);
  /** Which saved server each hop and the proxy were filled from (V15.1); ids only. */
  let links = $state<ServerLinks>({ hops: {} });
  let urlText = $state('');
  let urlError = $state<string | undefined>(undefined);

  const DRIVER_LABELS: Readonly<Record<DriverId, MessageKey>> = {
    mysql: 'form.driver.mysql',
    postgres: 'form.driver.postgres',
    sqlite: 'form.driver.sqlite',
    mssql: 'form.driver.mssql',
    clickhouse: 'form.driver.clickhouse',
    oracle: 'form.driver.oracle',
    redis: 'form.driver.redis',
    mongodb: 'form.driver.mongodb',
    elasticsearch: 'form.driver.elasticsearch',
    libsql: 'form.driver.libsql',
    neo4j: 'form.driver.neo4j',
    cassandra: 'form.driver.cassandra',
    etcd: 'form.driver.etcd',
    kafka: 'form.driver.kafka',
    rabbitmq: 'form.driver.rabbitmq',
    zookeeper: 'form.driver.zookeeper',
    influxdb: 'form.driver.influxdb',
    loki: 'form.driver.loki',
    plugin: 'form.driver.plugin',
  };

  const REDIS_MODE_LABELS: Readonly<Record<RedisMode, MessageKey>> = {
    standalone: 'form.redis.mode.standalone',
    sentinel: 'form.redis.mode.sentinel',
    cluster: 'form.redis.mode.cluster',
  };

  const problems = $derived(fields === undefined ? [] : problemsOf(fields));
  /** The session section starts open when the connection already sets something there. */
  const hasOptions = $derived(formState?.input.options !== undefined);
  const filters = $derived(
    fields === undefined ? { databases: false, schemas: false } : filterSupport(fields.driver),
  );
  const isFile = $derived(fields !== undefined && isFileDriver(fields.driver));
  const isRedis = $derived(fields?.driver === 'redis');
  const isMongo = $derived(fields?.driver === 'mongodb');
  const isElastic = $derived(fields?.driver === 'elasticsearch');
  const isLibsql = $derived(fields?.driver === 'libsql');
  const isNeo4j = $derived(fields?.driver === 'neo4j');
  const isCassandra = $derived(fields?.driver === 'cassandra');
  const isEtcd = $derived(fields?.driver === 'etcd');
  const isKafka = $derived(fields?.driver === 'kafka');
  const isRabbit = $derived(fields?.driver === 'rabbitmq');
  const isZookeeper = $derived(fields?.driver === 'zookeeper');
  const isInflux = $derived(fields?.driver === 'influxdb');
  const isLoki = $derived(fields?.driver === 'loki');
  const withApiKey = $derived(isElastic && fields?.elasticAuth === 'apiKey');
  const secretLabel = $derived(
    withApiKey
      ? t('form.elastic.apiKey')
      : isLibsql
        ? t('form.libsql.token')
        : isInflux
          ? t('form.influx.token')
          : isLoki
            ? t('form.loki.secret')
            : t('form.password'),
  );
  const defaultPort = $derived(
    isNeo4j
      ? // A hosted server answers on 443 with TLS; a local one listens on 7474 without it.
        fields?.sslMode === 'off'
        ? 7474
        : 443
      : isLibsql
      ? // A hosted server answers on 443 with TLS; a local sqld listens on 8080 without it.
        fields?.sslMode === 'off'
        ? 8080
        : 443
      : formState?.drivers.find((driver) => driver.id === fields?.driver)?.defaultPort,
  );

  function errorFor(problem: Parameters<typeof problemMessage>[1]): string | undefined {
    if (!showProblems) {
      return undefined;
    }
    const key = problemMessage(problems, problem);
    return key === undefined ? undefined : t(key);
  }

  onMount(() => {
    const subscription = rpc.on('state', (next) => {
      formState = next;
      // The host is the source of truth: a fresh state replaces what is on screen (D21).
      fields = fieldsFrom(next);
      links = { hops: {} };
      choice = fields.driver;
      notice = undefined;
      showProblems = false;
    });
    rpc.emit('ready', {});
    return () => {
      subscription.dispose();
    };
  });

  const PRESET_LABELS: Readonly<Record<ServerPresetId, MessageKey>> = {
    tidb: 'form.preset.tidb',
    'aurora-mysql': 'form.preset.auroraMysql',
    cockroachdb: 'form.preset.cockroachdb',
    yugabytedb: 'form.preset.yugabytedb',
    'aurora-postgres': 'form.preset.auroraPostgres',
  };

  /** The cards of the database picker: the drivers, then the compatible servers. */
  const choices = $derived(
    driverChoices(
      (formState?.drivers ?? []).map((driver) => driver.id),
      SERVER_PRESETS,
      (driver) => t(DRIVER_LABELS[driver]),
      (preset) => t(PRESET_LABELS[preset]),
      (driverLabel) => t('form.presetHint', driverLabel),
    ),
  );
  const chosenPreset = $derived(
    choice.startsWith('preset:') ? serverPreset(choice.slice('preset:'.length)) : undefined,
  );

  function choiceChanged(): void {
    if (!fields) {
      return;
    }
    notice = undefined;
    const preset = choice.startsWith('preset:')
      ? serverPreset(choice.slice('preset:'.length))
      : undefined;
    if (preset !== undefined) {
      applyPreset(fields, preset);
      return;
    }
    fields.driver = choice as DriverId;
    // Moving between drivers offers the new default port instead of the old one.
    const next = formState?.drivers.find((driver) => driver.id === fields?.driver);
    // libSQL's default depends on TLS, so its field starts empty and the hint says which.
    fields.port =
      next?.defaultPort === undefined || fields.driver === 'libsql' || fields.driver === 'neo4j'
        ? ''
        : String(next.defaultPort);
    if (fields.driver === 'redis') {
      changeRedisMode(fields, fields.redisMode);
    }
  }

  function messageOf(error: unknown): string {
    return error instanceof Error && error.message !== '' ? error.message : t('form.unknownError');
  }

  async function run(action: 'test' | 'save'): Promise<void> {
    if (!fields || busy !== undefined) {
      return;
    }
    showProblems = true;
    if (problems.length > 0) {
      notice = { kind: 'error', text: t('form.fixProblems') };
      return;
    }
    busy = action;
    notice = undefined;
    try {
      const draft = toDraft(fields, links);
      if (action === 'test') {
        await rpc.request('test', draft);
        notice = { kind: 'ok', text: t('form.testOk') };
      } else {
        await rpc.request('save', draft);
        notice = { kind: 'ok', text: t('form.saved') };
      }
    } catch (error) {
      notice = { kind: 'error', text: messageOf(error) };
    } finally {
      busy = undefined;
    }
  }

  /** What is saved for a hop: flags only, the values stay in the host. */
  function storedFor(hopId: string): { password: boolean; passphrase: boolean } {
    const fromServer = serverStoredFor(links, formState?.servers, hopId);
    if (fromServer !== undefined) {
      return fromServer;
    }
    const found = formState?.storedSsh.find((entry) => entry.hopId === hopId);
    return { password: found?.password ?? false, passphrase: found?.passphrase ?? false };
  }

  function fillFromUrl(): void {
    if (!fields || urlText.trim() === '') {
      return;
    }
    const parsed = parseConnectionUrl(urlText);
    if (!parsed.ok) {
      urlError = t(URL_PROBLEM_MESSAGES[parsed.problem]);
      return;
    }
    applyUrl(fields, parsed.value);
    choice = fields.driver;
    urlError = undefined;
    urlText = '';
    notice = { kind: 'ok', text: t('form.url.filled') };
  }

  const choiceOf = (serverId: string) =>
    formState?.servers?.find((entry) => entry.server.id === serverId);

  /** The saved server holds this proxy's password, and the form has not replaced it. */
  const proxyStored = $derived(
    fields !== undefined &&
      !fields.proxyPassword.touched &&
      (formState?.hasStoredProxyPassword === true ||
        (links.proxy !== undefined && choiceOf(links.proxy)?.proxyPassword === true)),
  );

  function pickServer(serverId: string): void {
    const found = choiceOf(serverId);
    if (fields && found) {
      applyServer(fields, links, found, !isFile);
    }
  }

  function pickServerForJump(index: number, serverId: string): void {
    const found = choiceOf(serverId);
    if (fields && found) {
      applyServerToJump(fields, links, index, found);
    }
  }

  function addJump(): void {
    fields?.jumps.push(newHopFields());
  }

  function removeJump(index: number): void {
    fields?.jumps.splice(index, 1);
  }

  function move(index: number, by: -1 | 1): void {
    if (fields) {
      moveJump(fields.jumps, index, by);
    }
  }

  type TlsFile = 'sslCa' | 'sslCert' | 'sslKey';

  async function browseTls(field: TlsFile): Promise<void> {
    try {
      const { file } = await rpc.request('pickTlsFile', {});
      if (file !== undefined && fields) {
        fields[field] = file;
        notice = undefined;
      }
    } catch (error) {
      notice = { kind: 'error', text: messageOf(error) };
    }
  }

  async function browseKey(hop: { keyFile: string }): Promise<void> {
    try {
      const { file } = await rpc.request('pickKeyFile', {});
      if (file !== undefined) {
        hop.keyFile = file;
        notice = undefined;
      }
    } catch (error) {
      notice = { kind: 'error', text: messageOf(error) };
    }
  }

  async function browse(create: boolean): Promise<void> {
    if (!fields) {
      return;
    }
    try {
      const { file } = await rpc.request('pickFile', { create });
      if (file !== undefined) {
        fields.file = file;
        notice = undefined;
      }
    } catch (error) {
      notice = { kind: 'error', text: messageOf(error) };
    }
  }
</script>

<main>
  {#if fields === undefined}
    <p class="loading">{t('form.loading')}</p>
  {:else}
    <form
      class="page"
      onsubmit={(event) => {
        event.preventDefault();
        void run('save');
      }}
    >
      <header class="page-header">
        <!-- The mark of the chosen database, so the page shows at once which one it sets up. -->
        <span class="header-icon tile plain"
          ><DbMark driver={fields.driver} size={30} /></span
        >
        <div class="header-text">
          <h1>{formState?.connectionId === undefined ? t('form.titleNew') : t('form.titleEdit')}</h1>
          <p class="subtitle">{t('form.subtitle')}</p>
        </div>
      </header>

      <div class="content">
        <section class="card url-card">
          <Field label={t('form.url')} error={urlError} hint={t('form.url.hint')}>
            <span class="row">
              <input
                class="control grow"
                bind:value={urlText}
                aria-invalid={urlError !== undefined}
                aria-label={t('form.url')}
                placeholder="postgres://user@host:5432/db"
                autocomplete="off"
                spellcheck="false"
                onkeydown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    fillFromUrl();
                  }
                }}
              />
              <button type="button" class="button secondary" onclick={fillFromUrl}>
                {t('form.url.fill')}
              </button>
            </span>
          </Field>
        </section>

        <section class="card">
          <h2 class="section-title"><Icon name="server" tone="blue" />{t('form.section.type')}</h2>
          <DriverPicker
            choices={choices}
            value={choice}
            label={t('form.driver')}
            compatibleLabel={t('form.compatible')}
            onChange={(next: string) => {
              choice = next;
              choiceChanged();
            }}
          />
          {#if chosenPreset !== undefined}
            <p class="hint" data-testid="preset-hint">
              {t('form.presetHint', t(DRIVER_LABELS[chosenPreset.driver]))}
            </p>
          {/if}
        </section>

        <section class="card">
          <h2 class="section-title"><Icon name="plug" tone="green" />{t('form.section.connection')}</h2>
          {#if isFile}
            <Field
              label={fields.useSsh ? t('form.fileRemote') : t('form.file')}
              error={errorFor('file-empty')}
              hint={fields.useSsh ? t('form.fileRemoteHint') : undefined}
              required
            >
              <span class="row">
                <input
                  class="control grow"
                  bind:value={fields.file}
                  maxlength={CONNECTION_LIMITS.file}
                  aria-invalid={errorFor('file-empty') !== undefined}
                  aria-label={fields.useSsh ? t('form.fileRemote') : t('form.file')}
                  data-testid="file"
                  autocomplete="off"
                />
                <!-- A path on a server cannot be browsed from here. -->
                {#if !fields.useSsh}
                  <button type="button" class="button secondary" onclick={() => void browse(false)}>
                    {t('form.browse')}
                  </button>
                  <button type="button" class="button secondary" onclick={() => void browse(true)}>
                    {t('form.createFile')}
                  </button>
                {/if}
              </span>
            </Field>
          {:else}
            <div class="pair" class:single={!portOffered(fields)}>
              <Field
                label={t('form.host')}
                required={!(supportsSocket(fields.driver) && fields.socket.trim() !== '')}
                error={errorFor('host-empty')}
                hint={isMongo
                  ? fields.mongoMode === 'srv'
                    ? t('form.mongo.hostSrv')
                    : fields.mongoMode === 'replicaSet'
                      ? t('form.mongo.hostReplicaSet')
                      : undefined
                  : isKafka
                    ? t('form.kafka.hostHint')
                  : isLoki
                    ? t('form.loki.hostHint')
                  : isRabbit
                    ? t('form.rabbit.hostHint')
                  : isZookeeper
                    ? t('form.zookeeper.hostHint')
                  : isNeo4j
                    ? t('form.neo4j.hostHint')
                  : isCassandra
                    ? t('form.cassandra.hostHint')
                  : isLibsql
                    ? t('form.libsql.hostHint')
                    : !isRedis
                      ? undefined
                      : fields.redisMode === 'sentinel'
                      ? t('form.redis.hostSentinel')
                      : fields.redisMode === 'cluster'
                        ? t('form.redis.hostCluster')
                        : undefined}
              >
                <input
                  class="control"
                  bind:value={fields.host}
                  maxlength={CONNECTION_LIMITS.field}
                  aria-invalid={errorFor('host-empty') !== undefined}
                  aria-label={t('form.host')}
                  autocomplete="off"
                />
              </Field>
              {#if portOffered(fields)}
                <Field
                  label={t('form.port')}
                  error={errorFor('port-invalid')}
                  hint={defaultPort === undefined ? undefined : t('form.portHint', defaultPort)}
                >
                  <input
                    class="control"
                    bind:value={fields.port}
                    inputmode="numeric"
                    maxlength={5}
                    aria-invalid={errorFor('port-invalid') !== undefined}
                    aria-label={t('form.port')}
                    autocomplete="off"
                  />
                </Field>
              {/if}
            </div>

            {#if supportsSocket(fields.driver) && !(isRedis && fields.redisMode !== 'standalone')}
              <Field
                label={t('form.socket')}
                error={errorFor('socket-with-tunnel')}
                hint={t(isRedis ? 'form.socket.hintRedis' : fields.driver === 'postgres' ? 'form.socket.hintPostgres' : 'form.socket.hintMysql')}
              >
                <input
                  class="control"
                  bind:value={fields.socket}
                  maxlength={CONNECTION_LIMITS.file}
                  aria-label={t('form.socket')}
                  data-testid="socket"
                  autocomplete="off"
                />
              </Field>
            {/if}

            {#if isRedis}
              <Field label={t('form.redis.mode')}>
                <select
                  class="control"
                  value={fields.redisMode}
                  onchange={(event) => {
                    if (fields) {
                      changeRedisMode(fields, event.currentTarget.value as RedisMode);
                    }
                  }}
                  aria-label={t('form.redis.mode')}
                >
                  {#each REDIS_MODES as mode (mode)}
                    <option value={mode}>{t(REDIS_MODE_LABELS[mode])}</option>
                  {/each}
                </select>
              </Field>
              {#if fields.redisMode === 'sentinel'}
                <Field
                  required
                  label={t('form.redis.masterName')}
                  error={errorFor('redis-master-empty')}
                  hint={t('form.redis.masterNameHint')}
                >
                  <input
                    class="control"
                    bind:value={fields.masterName}
                    maxlength={CONNECTION_LIMITS.field}
                    aria-invalid={errorFor('redis-master-empty') !== undefined}
                    aria-label={t('form.redis.masterName')}
                    autocomplete="off"
                    spellcheck="false"
                  />
                </Field>
              {/if}
              {#if fields.redisMode !== 'standalone'}
                <Field
                  label={fields.redisMode === 'sentinel'
                    ? t('form.redis.nodesSentinel')
                    : t('form.redis.nodesCluster')}
                  error={errorFor('redis-node-invalid') ?? errorFor('redis-too-many-nodes')}
                  hint={t('form.redis.nodesHint')}
                >
                  <input
                    class="control"
                    bind:value={fields.redisNodes}
                    aria-invalid={errorFor('redis-node-invalid') !== undefined}
                    aria-label={fields.redisMode === 'sentinel'
                      ? t('form.redis.nodesSentinel')
                      : t('form.redis.nodesCluster')}
                    placeholder="10.0.0.2:26379, 10.0.0.3"
                    autocomplete="off"
                    spellcheck="false"
                  />
                </Field>
              {/if}
            {/if}

            {#if isMongo}
              <MongoFields {fields} {t} {errorFor} />
            {/if}
            {#if isKafka}
              <Field label={t('form.kafka.sasl')} hint={t('form.kafka.saslHint')}>
                <select class="control" bind:value={fields.kafkaSasl} aria-label={t('form.kafka.sasl')}>
                  <option value="none">{t('form.kafka.sasl.none')}</option>
                  <option value="plain">{t('form.kafka.sasl.plain')}</option>
                  <option value="scram-sha-256">{t('form.kafka.sasl.scram256')}</option>
                  <option value="scram-sha-512">{t('form.kafka.sasl.scram512')}</option>
                </select>
              </Field>
              <Field
                label={t('form.kafka.registry')}
                hint={t('form.kafka.registryHint')}
                error={errorFor('kafka-registry-invalid')}
              >
                <input
                  class="control"
                  type="text"
                  bind:value={fields.kafkaRegistry}
                  placeholder="http://localhost:8081"
                  aria-label={t('form.kafka.registry')}
                  aria-invalid={errorFor('kafka-registry-invalid') !== undefined}
                />
              </Field>
              {#if fields.kafkaRegistry.trim() !== ''}
                <Field
                  label={t('form.kafka.registryAuth')}
                  hint={t('form.kafka.registryAuthHint')}
                >
                  <select
                    class="control"
                    bind:value={fields.kafkaRegistryAuth}
                    aria-label={t('form.kafka.registryAuth')}
                  >
                    <option value="connection">{t('form.kafka.registryAuth.connection')}</option>
                    <option value="basic">{t('form.kafka.registryAuth.basic')}</option>
                    <option value="bearer">{t('form.kafka.registryAuth.bearer')}</option>
                  </select>
                </Field>
                {#if fields.kafkaRegistryAuth !== 'connection'}
                  <div class="pair">
                    {#if fields.kafkaRegistryAuth === 'basic'}
                      <Field
                        label={t('form.kafka.registryUser')}
                        required
                        error={errorFor('kafka-registry-user-missing')}
                      >
                        <input
                          class="control"
                          bind:value={fields.kafkaRegistryUser}
                          maxlength={CONNECTION_LIMITS.field}
                          aria-label={t('form.kafka.registryUser')}
                          aria-invalid={errorFor('kafka-registry-user-missing') !== undefined}
                          autocomplete="off"
                        />
                      </Field>
                    {/if}
                    <Field
                      label={fields.kafkaRegistryAuth === 'bearer'
                        ? t('form.kafka.registryToken')
                        : t('form.kafka.registryPassword')}
                      hint={fields.kafkaRegistrySecret.touched
                        ? undefined
                        : formState?.hasStoredRegistrySecret
                          ? t('form.kafka.registrySecretStored')
                          : undefined}
                    >
                      <SecretInput
                        bind:value={fields.kafkaRegistrySecret.value}
                        oninput={() => {
                          if (fields) {
                            fields.kafkaRegistrySecret.touched = true;
                          }
                        }}
                        maxlength={PASSWORD_MAX_LENGTH}
                        disabled={fields.kafkaRegistrySecret.erase}
                        label={fields.kafkaRegistryAuth === 'bearer'
                          ? t('form.kafka.registryToken')
                          : t('form.kafka.registryPassword')}
                        showLabel={t('form.showSecret')}
                        hideLabel={t('form.hideSecret')}
                      />
                    </Field>
                  </div>
                  {#if formState?.hasStoredRegistrySecret}
                    <label class="check">
                      <input type="checkbox" bind:checked={fields.kafkaRegistrySecret.erase} />
                      {t('form.kafka.eraseRegistrySecret')}
                    </label>
                  {/if}
                {/if}
              {/if}
            {/if}
            {#if isElastic}
              <div class="pair">
                <Field label={t('form.elastic.auth')}>
                  <select class="control" bind:value={fields.elasticAuth} aria-label={t('form.elastic.auth')}>
                    <option value="basic">{t('form.elastic.auth.basic')}</option>
                    <option value="apiKey">{t('form.elastic.auth.apiKey')}</option>
                  </select>
                </Field>
                <Field
                  label={t('form.elastic.pathPrefix')}
                  hint={t('form.elastic.pathPrefixHint')}
                  error={errorFor('elastic-prefix-invalid')}
                >
                  <input
                    class="control"
                    bind:value={fields.elasticPrefix}
                    maxlength={CONNECTION_LIMITS.field}
                    placeholder="/es"
                    aria-invalid={errorFor('elastic-prefix-invalid') !== undefined}
                    aria-label={t('form.elastic.pathPrefix')}
                    autocomplete="off"
                    spellcheck="false"
                  />
                </Field>
              </div>
            {/if}

            <div class="pair">
              {#if !withApiKey && !isLibsql}
              <Field
                label={isInflux ? t('form.influx.org') : isLoki ? t('form.loki.user') : t('form.user')}
                hint={isRedis
                  ? t('form.redis.userHint')
                  : isKafka
                    ? t('form.kafka.userHint')
                  : isRabbit
                    ? t('form.rabbit.userHint')
                  : isZookeeper
                    ? t('form.zookeeper.userHint')
                  : isEtcd
                    ? t('form.etcd.userHint')
                    : isInflux
                      ? t('form.influx.orgHint')
                      : isLoki
                        ? t('form.loki.userHint')
                        : undefined}
              >
                <input
                  class="control"
                  bind:value={fields.user}
                  maxlength={CONNECTION_LIMITS.field}
                  aria-label={isInflux ? t('form.influx.org') : isLoki ? t('form.loki.user') : t('form.user')}
                  autocomplete="off"
                />
              </Field>
              {/if}
              <Field
                label={secretLabel}
                hint={fields.passwordTouched
                  ? withApiKey
                    ? t('form.elastic.apiKeyHint')
                    : isLibsql
                      ? t('form.libsql.tokenHint')
                      : isInflux
                        ? t('form.influx.tokenHint')
                        : isLoki
                          ? t('form.loki.secretHint')
                          : undefined
                  : formState?.hasStoredPassword
                    ? t('form.passwordStored')
                    : formState?.importedPassword === true
                      ? t('form.passwordImported')
                      : undefined}
              >
                <SecretInput
                  bind:value={fields.password}
                  oninput={() => {
                    if (fields) {
                      fields.passwordTouched = true;
                    }
                  }}
                  maxlength={PASSWORD_MAX_LENGTH}
                  disabled={fields.erasePassword}
                  label={secretLabel}
                  showLabel={t('form.showSecret')}
                  hideLabel={t('form.hideSecret')}
                  testid="password"
                />
              </Field>
            </div>

            {#if formState?.hasStoredPassword}
              <label class="check">
                <input type="checkbox" bind:checked={fields.erasePassword} />
                {t('form.erasePassword')}
              </label>
            {/if}

            {#if isRedis && fields.redisMode === 'sentinel'}
              <div class="pair">
                <Field label={t('form.redis.sentinelUser')}>
                  <input
                    class="control"
                    bind:value={fields.sentinelUser}
                    maxlength={CONNECTION_LIMITS.field}
                    aria-label={t('form.redis.sentinelUser')}
                    autocomplete="off"
                  />
                </Field>
                <Field
                  label={t('form.redis.sentinelPassword')}
                  hint={fields.sentinelPassword.touched
                    ? undefined
                    : formState?.hasStoredSentinelPassword
                      ? t('form.redis.sentinelPasswordStored')
                      : t('form.redis.sentinelPasswordHint')}
                >
                  <SecretInput
                    bind:value={fields.sentinelPassword.value}
                    oninput={() => {
                      if (fields) {
                        fields.sentinelPassword.touched = true;
                      }
                    }}
                    maxlength={PASSWORD_MAX_LENGTH}
                    disabled={fields.sentinelPassword.erase}
                    label={t('form.redis.sentinelPassword')}
                    showLabel={t('form.showSecret')}
                    hideLabel={t('form.hideSecret')}
                  />
                </Field>
              </div>
              {#if formState?.hasStoredSentinelPassword}
                <label class="check">
                  <input type="checkbox" bind:checked={fields.sentinelPassword.erase} />
                  {t('form.redis.eraseSentinelPassword')}
                </label>
              {/if}
            {/if}

            {#if !isElastic && !isLibsql && !isEtcd && !isKafka}
            <Field
              label={isRedis
                ? t('form.redis.database')
                : isInflux
                  ? t('form.influx.bucket')
                  : isLoki
                    ? t('form.loki.tenant')
                    : isCassandra
                      ? t('form.cassandra.keyspace')
                    : isRabbit
                      ? t('form.rabbit.vhost')
                      : isZookeeper
                        ? t('form.zookeeper.chroot')
                      : t('form.database')}
              hint={isRedis
                ? t('form.redis.databaseHint')
                : isMongo
                  ? t('form.mongo.databaseHint')
                  : isInflux
                    ? t('form.influx.bucketHint')
                    : isLoki
                      ? t('form.loki.tenantHint')
                      : isCassandra
                      ? t('form.cassandra.keyspaceHint')
                      : isRabbit
                        ? t('form.rabbit.vhostHint')
                      : isZookeeper
                        ? t('form.zookeeper.chrootHint')
                        : t('form.databaseHint')}
              error={isRedis
                ? (errorFor('redis-database-invalid') ?? errorFor('redis-cluster-database'))
                : undefined}
            >
              <input
                class="control"
                bind:value={fields.database}
                maxlength={CONNECTION_LIMITS.field}
                inputmode={isRedis ? 'numeric' : undefined}
                placeholder={isRedis ? '0' : isZookeeper ? '/app' : undefined}
                aria-label={isRedis
                  ? t('form.redis.database')
                  : isInflux
                    ? t('form.influx.bucket')
                    : isLoki
                      ? t('form.loki.tenant')
                      : isCassandra
                        ? t('form.cassandra.keyspace')
                      : isRabbit
                        ? t('form.rabbit.vhost')
                        : isZookeeper
                          ? t('form.zookeeper.chroot')
                        : t('form.database')}
                autocomplete="off"
              />
            </Field>
            {/if}
      {/if}
        </section>

        <section class="card">
          <h2 class="section-title"><Icon name="tag" tone="orange" />{t('form.section.general')}</h2>
          {#if formState?.project !== undefined}
            <p class="place" data-testid="project-note">
              {t('form.place.inProject', formState.project.name)}
            </p>
          {:else if formState?.connectionId === undefined && (formState?.projects ?? []).length > 0}
            <Field label={t('form.place')} hint={t('form.place.hint')}>
              <select class="control" bind:value={fields.project} aria-label={t('form.place')}>
                <option value="">{t('form.place.mine')}</option>
                {#each formState?.projects ?? [] as project (project.key)}
                  <option value={project.key}>{t('form.place.project', project.name)}</option>
                {/each}
              </select>
            </Field>
          {/if}

          <Field label={t('form.name')} error={errorFor('name-empty')} required>
            <input
              class="control"
              bind:value={fields.name}
              maxlength={CONNECTION_LIMITS.name}
              aria-invalid={errorFor('name-empty') !== undefined}
              aria-label={t('form.name')}
              autocomplete="off"
            />
          </Field>

          <div class="pair">
            {#if fields.project === ''}
              <Field label={t('form.folder')} hint={t('form.folderHint')}>
                <input
                  class="control"
                  bind:value={fields.folder}
                  list="datanest-folders"
                  maxlength={CONNECTION_LIMITS.folderPath}
                  aria-label={t('form.folder')}
                  autocomplete="off"
                />
                <datalist id="datanest-folders">
                  {#each formState?.folders ?? [] as folder (folder)}
                    <option value={folder}></option>
                  {/each}
                </datalist>
              </Field>
            {:else}
              <span></span>
            {/if}
            <Field label={t('form.color')}>
              <select class="control" bind:value={fields.color} aria-label={t('form.color')}>
                <option value="">{t('form.color.none')}</option>
                {#each CONNECTION_COLORS as color (color)}
                  <option value={color}>{t(`form.color.${color}`)}</option>
                {/each}
              </select>
            </Field>
          </div>

          <div class="flags">
            <div>
              <label class="check">
                <input
                  type="checkbox"
                  bind:checked={fields.production}
                  aria-describedby="production-hint"
                />
                {t('form.production')}
              </label>
              <span class="hint" id="production-hint">{t('form.productionHint')}</span>
            </div>
            <div>
              <label class="check">
                <input type="checkbox" bind:checked={fields.readOnly} aria-describedby="read-only-hint" />
                {t('form.readOnly')}
              </label>
              <span class="hint" id="read-only-hint">{t('form.readOnlyHint')}</span>
            </div>
          </div>
        </section>

          <h2 class="group-title"><Icon name="shield" tone="red" />{t('form.section.security')}</h2>
            {#if optionSupport(fields.driver).tls}
            <fieldset class="section">
              <TlsEditor
                {fields}
                {t}
                certError={errorFor('ssl-key-without-cert')}
                keyError={errorFor('ssl-cert-without-key')}
                onBrowse={(field: TlsFile) => void browseTls(field)}
              />
            </fieldset>
            {/if}

            {#if !sshAllowed(fields)}
              <p class="hint" data-testid="redis-ssh-note">
                {isMongo ? t('form.mongo.sshNote') : t('form.redis.sshNote')}
              </p>
            {:else}
            <fieldset class="section">
              <legend>
                <label class="check">
                  <input type="checkbox" bind:checked={fields.useSsh} />
                  <Icon name="terminal" tone="teal" />{isFile ? t('form.ssh.useFile') : t('form.ssh.use')}
                </label>
              </legend>
              {#if fields.useSsh}
                {#if isKafka}
                  <p class="hint" data-testid="kafka-tunnel-note">{t('form.kafka.tunnelNote')}</p>
                {/if}
                <SshHopEditor
                  hop={fields.ssh}
                  stored={storedFor(fields.ssh.id)}
                  {showProblems}
                  {t}
                  servers={availableServers(formState?.servers, links, fields.ssh.id)}
                  selected={links.hops[fields.ssh.id]?.serverId}
                  onPickServer={pickServer}
                  onBrowseKey={() => {
                    if (fields) {
                      void browseKey(fields.ssh);
                    }
                  }}
                />

                {#if isFile}
                  <div>
                    <label class="check">
                      <input
                        type="checkbox"
                        bind:checked={fields.remoteWrite}
                        disabled={fields.readOnly}
                        aria-describedby="remote-write-hint"
                      />
                      {t('form.remoteWrite')}
                    </label>
                    <span class="hint" id="remote-write-hint">{t('form.remoteWriteHint')}</span>
                  </div>
                {/if}

                <div class="jumps">
                  <span class="label">{t('form.ssh.jumps')}</span>
                  <span class="hint">{t('form.ssh.jumpsHint')}</span>
                  {#each fields.jumps as jump, index (jump.id)}
                    {@const name = t('form.ssh.jump', index + 1)}
                    <fieldset class="section jump">
                      <legend>{name}</legend>
                      <SshHopEditor
                        hop={jump}
                        stored={storedFor(jump.id)}
                        {showProblems}
                        label={name}
                        {t}
                        servers={availableServers(formState?.servers, links, jump.id)}
                        selected={links.hops[jump.id]?.serverId}
                        onPickServer={(serverId: string) => {
                          pickServerForJump(index, serverId);
                        }}
                        onBrowseKey={() => void browseKey(jump)}
                      />
                      <div class="row">
                        <button
                          type="button"
                          class="button secondary"
                          disabled={index === 0}
                          aria-label={`${name}: ${t('form.ssh.moveUp')}`}
                          onclick={() => {
                            move(index, -1);
                          }}
                        >
                          {t('form.ssh.moveUp')}
                        </button>
                        <button
                          type="button"
                          class="button secondary"
                          disabled={index === fields.jumps.length - 1}
                          aria-label={`${name}: ${t('form.ssh.moveDown')}`}
                          onclick={() => {
                            move(index, 1);
                          }}
                        >
                          {t('form.ssh.moveDown')}
                        </button>
                        <button
                          type="button"
                          class="button secondary"
                          aria-label={`${name}: ${t('form.ssh.removeJump')}`}
                          onclick={() => {
                            removeJump(index);
                          }}
                        >
                          {t('form.ssh.removeJump')}
                        </button>
                      </div>
                    </fieldset>
                  {/each}
                  {#if fields.jumps.length < MAX_SSH_JUMPS}
                    <span>
                      <button type="button" class="button secondary" onclick={addJump}>
                        {t('form.ssh.addJump')}
                      </button>
                    </span>
                  {/if}
                </div>
              {/if}
            </fieldset>

            {#if !isFile}
            <fieldset class="section">
              <legend>
                <label class="check">
                  <input type="checkbox" bind:checked={fields.useProxy} data-testid="use-proxy" />
                  <Icon name="globe" tone="orange" />{t('form.proxy.use')}
                </label>
              </legend>
              {#if fields.useProxy}
                <p class="hint">{t('form.proxy.hint')}</p>
                {#if isKafka}
                  <p class="hint" data-testid="kafka-proxy-note">{t('form.kafka.tunnelNote')}</p>
                {/if}
                <Field label={t('form.proxy.kind')}>
                  <select
                    class="control"
                    value={fields.proxyKind}
                    onchange={(event) => {
                      if (fields) {
                        const kind = event.currentTarget.value as ProxyKind;
                        fields.proxyPort = proxyPortAfterKind(fields.proxyKind, kind, fields.proxyPort);
                        fields.proxyKind = kind;
                      }
                    }}
                    aria-label={t('form.proxy.kind')}
                  >
                    <option value="socks5">SOCKS5</option>
                    <option value="http">HTTP (CONNECT)</option>
                  </select>
                </Field>
                <div class="pair">
                  <Field label={t('form.proxy.host')} error={errorFor('proxy-host-empty')} required>
                    <input
                      class="control"
                      bind:value={fields.proxyHost}
                      maxlength={CONNECTION_LIMITS.field}
                      aria-invalid={errorFor('proxy-host-empty') !== undefined}
                      aria-label={t('form.proxy.host')}
                      data-testid="proxy-host"
                      autocomplete="off"
                    />
                  </Field>
                  <Field
                    label={t('form.proxy.port')}
                    error={errorFor('proxy-port-invalid')}
                    hint={t('form.portHint', DEFAULT_PROXY_PORTS[fields.proxyKind])}
                  >
                    <input
                      class="control"
                      bind:value={fields.proxyPort}
                      inputmode="numeric"
                      maxlength={5}
                      aria-invalid={errorFor('proxy-port-invalid') !== undefined}
                      aria-label={t('form.proxy.port')}
                      autocomplete="off"
                    />
                  </Field>
                </div>
                <div class="pair">
                  <Field label={t('form.proxy.user')}>
                    <input
                      class="control"
                      bind:value={fields.proxyUser}
                      maxlength={CONNECTION_LIMITS.field}
                      aria-label={t('form.proxy.user')}
                      autocomplete="off"
                    />
                  </Field>
                  <Field
                    label={t('form.proxy.password')}
                    hint={proxyStored
                      ? t('form.passwordStored')
                      : undefined}
                  >
                    <SecretInput
                      bind:value={fields.proxyPassword.value}
                      oninput={() => {
                        if (fields) {
                          fields.proxyPassword.touched = true;
                        }
                      }}
                      maxlength={PASSWORD_MAX_LENGTH}
                      disabled={fields.proxyPassword.erase}
                      label={t('form.proxy.password')}
                      showLabel={t('form.showSecret')}
                      hideLabel={t('form.hideSecret')}
                    />
                  </Field>
                </div>
                {#if formState?.hasStoredProxyPassword === true || proxyStored}
                  <label class="check">
                    <input type="checkbox" bind:checked={fields.proxyPassword.erase} />
                    {t('form.erasePassword')}
                  </label>
                {/if}
              {/if}
            </fieldset>
            {/if}
            {/if}

        <h2 class="group-title"><Icon name="settings-gear" tone="purple" />{t('form.section.advanced')}</h2>
          <details class="section options" open={hasOptions}>
            <summary>{t('form.options')}</summary>
            <OptionsEditor {fields} {t} {errorFor} />
          </details>

          <!-- Oracle filters only schemas: its database is the one service the connection names. -->
          {#if filters.databases || filters.schemas}
            <details class="section options" open={formState?.input.filter !== undefined}>
              <summary>{t('form.filter')}</summary>
              {#if filters.databases}
                <Field
                  label={t('form.filter.databases')}
                  error={errorFor('filter-too-long')}
                  hint={t('form.filter.hint')}
                >
                  <input
                    class="control"
                    bind:value={fields.filterDatabases}
                    placeholder="app_*, !app_test"
                    aria-label={t('form.filter.databases')}
                    autocomplete="off"
                    spellcheck="false"
                  />
                </Field>
              {/if}
              {#if filters.schemas}
                <Field
                  label={t('form.filter.schemas')}
                  error={filters.databases ? undefined : errorFor('filter-too-long')}
                  hint={filters.databases ? t('form.filter.schemasHint') : t('form.filter.hint')}
                >
                  <input
                    class="control"
                    bind:value={fields.filterSchemas}
                    placeholder="public, app_*"
                    aria-label={t('form.filter.schemas')}
                    autocomplete="off"
                    spellcheck="false"
                  />
                </Field>
              {/if}
            </details>
          {/if}
      </div>

      <footer class="actions-bar">
        {#if notice}
          <p
            class="notice fade-in"
            class:error={notice.kind === 'error'}
            class:success={notice.kind === 'ok'}
            role="status"
            data-testid="notice"
          >
            <Icon name={notice.kind === 'error' ? 'error' : 'pass'} /><span>{notice.text}</span>
          </p>
        {/if}
        <span class="spacer"></span>
        <button
          type="button"
          class="button secondary"
          onclick={() => {
            rpc.emit('close', {});
          }}
        >
          {t('form.cancel')}
        </button>
        <button
          type="button"
          class="button secondary"
          disabled={busy !== undefined}
          onclick={() => void run('test')}
        >
          <Icon name={busy === 'test' ? 'loading' : 'plug'} spin={busy === 'test'} />
          {busy === 'test' ? t('form.testing') : t('form.test')}
        </button>
        <button type="submit" class="button" disabled={busy !== undefined}>
          <Icon name={busy === 'save' ? 'loading' : 'save'} spin={busy === 'save'} />
          {busy === 'save' ? t('form.saving') : t('form.save')}
        </button>
      </footer>
    </form>
  {/if}
</main>

<style>
  main {
    height: 100vh;
  }

  .loading {
    padding: 16px;
    color: var(--dn-muted);
  }

  /* The page scrolls; the bar of actions stays at the bottom. */
  .page {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .page-header {
    display: flex;
    flex: none;
    gap: 12px;
    align-items: center;
    padding: 18px 24px 14px;
  }


  .subtitle {
    margin: 2px 0 0;
    color: var(--dn-muted);
  }

  .content {
    display: flex;
    flex: 1;
    flex-direction: column;
    gap: 12px;
    min-height: 0;
    padding: 4px 24px 24px;
    overflow-y: auto;
  }

  .content > :global(*) {
    width: 100%;
    max-width: 760px;
  }

  .card {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  .url-card {
    padding: 12px 16px;
  }

  .section-title {
    display: flex;
    gap: 8px;
    align-items: center;
    margin: 0 0 2px;
  }

  .group-title {
    display: flex;
    gap: 8px;
    align-items: center;
    margin: 8px 0 -4px;
    color: var(--dn-muted);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }

  .pair {
    display: grid;
    grid-template-columns: minmax(0, 2fr) minmax(0, 1fr);
    gap: 12px;
  }

  .pair.single {
    grid-template-columns: 1fr;
  }

  .row {
    display: flex;
    gap: 6px;
  }

  .grow {
    flex: 1;
    min-width: 0;
  }

  .check {
    display: flex;
    gap: 8px;
    align-items: center;
    cursor: pointer;
  }

  /* SSL, SSH and proxy: framed groups whose title is a switch. */
  .section {
    display: flex;
    flex-direction: column;
    gap: 12px;
    margin: 0;
    padding: 12px 16px;
    background: var(--dn-surface);
    border: 1px solid var(--dn-border);
    border-radius: var(--dn-radius-l);
  }

  .section legend {
    float: left;
    width: 100%;
    padding: 0;
    font-weight: 600;
  }

  .section legend + :global(*) {
    clear: both;
  }

  .place {
    margin: 0;
    padding: 6px 10px;
    border-left: 2px solid var(--vscode-focusBorder);
    background: var(--vscode-textBlockQuote-background, transparent);
    border-radius: 0 var(--dn-radius) var(--dn-radius) 0;
  }

  .flags {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 8px 16px;
  }

  .flags .hint {
    display: block;
    margin: 2px 0 0 26px;
    color: var(--dn-muted);
    font-size: var(--dn-font-small);
  }

  /* Session options and filters: folded sections with a chevron. */
  .options {
    padding: 0;
  }

  .options summary {
    display: flex;
    gap: 6px;
    align-items: center;
    padding: 10px 14px;
    font-weight: 600;
    list-style: none;
    cursor: pointer;
    border-radius: var(--dn-radius-l);
  }

  .options summary::-webkit-details-marker {
    display: none;
  }

  .options summary::before {
    /* The icon font's chevron-right, turned when open. */
    content: '\eab6';
    font: normal normal normal 16px/1 codicon;
    color: var(--dn-muted);
    transition: transform var(--dn-duration) var(--dn-ease);
  }

  .options[open] summary::before {
    transform: rotate(90deg);
  }

  .options summary:hover {
    background: var(--vscode-list-hoverBackground);
  }

  .options[open] {
    padding-bottom: 14px;
  }

  .options[open] > :global(:not(summary)) {
    margin: 0 16px;
  }

  .jumps {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .jumps .hint,
  .hint {
    color: var(--dn-muted);
    font-size: var(--dn-font-small);
  }

  .hint {
    margin: 0;
  }

  /* The bar of actions: what happened on the left, what to do on the right. */
  .actions-bar {
    display: flex;
    flex: none;
    flex-wrap: wrap;
    gap: 8px;
    align-items: center;
    padding: 10px 24px;
    background: var(--vscode-editor-background);
    border-top: 1px solid var(--dn-divider);
  }

  .actions-bar .notice {
    margin: 0;
    padding: 4px 10px;
  }

  .spacer {
    flex: 1;
  }

  @media (max-width: 520px) {
    .pair {
      grid-template-columns: 1fr;
    }

    .page-header,
    .content,
    .actions-bar {
      padding-right: 12px;
      padding-left: 12px;
    }
  }
</style>

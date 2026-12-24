<script lang="ts">
  import { untrack } from 'svelte';
  import Icon from '../../components/Icon.svelte';
  import {
    FILTER_OPERATORS,
    MAX_FILTER_CONDITIONS,
    needsValue,
    type TableFilter,
  } from '../../../../src/shared/table-filter';
  import type { MessageKey } from '../../l10n/en';
  import type { Translate } from '../../lib/i18n';
  import WhereInput from './WhereInput.svelte';
  import {
    addCondition,
    type Draft,
    draftOf,
    draftProblems,
    filterOf,
    isUnchanged,
    removeCondition,
    toggleJoin,
    updateCondition,
  } from './filter-model';

  interface Props {
    /** Columns of the table, for the column pickers; empty when none are known. */
    columns: readonly string[];
    /** Their types by name, for the hints of the WHERE field. */
    types?: ReadonlyMap<string, string> | undefined;
    /** The values seen in a column's loaded rows, for the same hints. */
    valuesOf?: ((column: string) => readonly string[]) | undefined;
    /** The filter the rows on screen were read with. */
    applied: TableFilter | undefined;
    /** True while a request is in flight. */
    busy: boolean;
    /** Sends a filter, or null to remove it; resolves to why the server refused it. */
    onApply: (filter: TableFilter | null) => Promise<string | undefined>;
    t: Translate;
  }

  const { columns, types, valuesOf, applied, busy, onApply, t }: Props = $props();

  // The bar is created afresh for every result, so the draft starts from what is
  // applied once and is never re-derived from it while the user types.
  let draft = $state<Draft>(untrack(() => draftOf(applied)));

  /** Why the last filter was refused; the rows on screen are still those of the one before. */
  let refusal = $state<string | undefined>(undefined);
  const refusalId = $props.id();

  const hintColumns = $derived(columns.map((name) => ({ name, dataType: types?.get(name) })));

  const problems = $derived(draftProblems(draft));
  const unchanged = $derived(isUnchanged(draft, applied));
  const canApply = $derived(!busy && problems.size === 0 && !unchanged);
  const hasAnything = $derived(draft.conditions.length > 0 || draft.where.trim() !== '');

  async function apply(): Promise<void> {
    if (!canApply) {
      return;
    }
    const filter = filterOf(draft);
    refusal = undefined;
    refusal = await onApply(
      filter.conditions.length === 0 && filter.where === undefined ? null : filter,
    );
  }

  async function clear(): Promise<void> {
    draft = draftOf(undefined);
    refusal = undefined;
    if (applied !== undefined) {
      refusal = await onApply(null);
    }
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void apply();
    }
  }
</script>

<div class="filter" data-testid="filter-bar" role="group" aria-label={t('filter.title')}>
  {#each draft.conditions as condition, index (condition.id)}
    <div class="row" data-testid="filter-row">
      {#if index === 0}
        <span class="join first" aria-hidden="true">{t('filter.where.label')}</span>
      {:else}
        <button
          type="button"
          class="join"
          class:or={condition.join === 'or'}
          data-testid="filter-join"
          aria-label={t('filter.join')}
          title={t('filter.joinHint')}
          onclick={() => {
            draft = toggleJoin(draft, condition.id);
          }}
        >
          {condition.join === 'or' ? t('filter.or') : t('filter.and')}
        </button>
      {/if}
      {#if columns.length > 0}
        <select
          class="control"
          aria-label={t('filter.column')}
          value={condition.column}
          onchange={(event) => {
            draft = updateCondition(draft, condition.id, { column: event.currentTarget.value });
          }}
        >
          {#if !columns.includes(condition.column)}
            <option value={condition.column}>{condition.column}</option>
          {/if}
          {#each columns as name (name)}
            <option value={name}>{name}</option>
          {/each}
        </select>
      {:else}
        <input
          class="control"
          aria-label={t('filter.column')}
          value={condition.column}
          oninput={(event) => {
            draft = updateCondition(draft, condition.id, { column: event.currentTarget.value });
          }}
        />
      {/if}
      <select
        class="control"
        aria-label={t('filter.operator')}
        value={condition.operator}
        onchange={(event) => {
          const operator = FILTER_OPERATORS.find((item) => item === event.currentTarget.value);
          if (operator !== undefined) {
            draft = updateCondition(draft, condition.id, { operator });
          }
        }}
      >
        {#each FILTER_OPERATORS as operator (operator)}
          <option value={operator}>{t(`filter.op.${operator}` as MessageKey)}</option>
        {/each}
      </select>
      {#if needsValue(condition.operator)}
        <input
          class="control value"
          class:incomplete={problems.get(condition.id) === 'missing-value'}
          aria-label={t('filter.value')}
          placeholder={t('filter.value')}
          value={condition.value}
          oninput={(event) => {
            draft = updateCondition(draft, condition.id, { value: event.currentTarget.value });
          }}
          onkeydown={onKey}
        />
      {:else}
        <span class="value"></span>
      {/if}
      <button
        type="button"
        class="icon-button"
        aria-label={t('filter.removeCondition')}
        title={t('filter.removeCondition')}
        onclick={() => {
          draft = removeCondition(draft, condition.id);
        }}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  {/each}
  <div class="row">
    <button
      type="button"
      class="button secondary"
      data-testid="filter-add"
      disabled={draft.conditions.length >= MAX_FILTER_CONDITIONS}
      onclick={() => {
        draft = addCondition(draft, columns[0] ?? '');
      }}
    >
      {t('filter.addCondition')}
    </button>
    <WhereInput
      value={draft.where}
      columns={hintColumns}
      valuesOf={valuesOf ?? (() => [])}
      invalid={refusal !== undefined && draft.where.trim() !== ''}
      describedBy={refusal === undefined ? undefined : refusalId}
      onInput={(where: string) => {
        draft = { ...draft, where };
        refusal = undefined;
      }}
      onSubmit={() => {
        void apply();
      }}
      {t}
    />
    <button
      type="button"
      class="button"
      data-testid="filter-apply"
      disabled={!canApply}
      onclick={() => {
        void apply();
      }}
    >
      {t('filter.apply')}
    </button>
    <button
      type="button"
      class="button secondary"
      data-testid="filter-clear"
      disabled={busy || (!hasAnything && applied === undefined)}
      onclick={() => {
        void clear();
      }}
    >
      {t('filter.clear')}
    </button>
  </div>
  {#if refusal !== undefined}
    <p class="refusal" id={refusalId} role="alert" data-testid="filter-error">
      <Icon name="error" size={14} /><span>{refusal}</span>
    </p>
  {/if}
</div>

<style>
  .filter {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 6px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--dn-divider);
  }

  .row {
    display: flex;
    gap: 6px;
    align-items: center;
  }

  .control.incomplete {
    border-color: var(--vscode-inputValidation-warningBorder, var(--vscode-editorWarning-foreground));
  }

  .value {
    flex: 1;
    min-width: 80px;
  }

  /* AND / OR: a small pill that flips on click; OR is tinted so it stands out. */
  .join {
    flex: none;
    width: 52px;
    padding: 4px 0;
    color: var(--vscode-foreground);
    background: color-mix(in srgb, var(--dn-accent) 16%, transparent);
    border: 1px solid color-mix(in srgb, var(--dn-accent) 45%, transparent);
    border-radius: 14px;
    font: inherit;
    font-size: var(--dn-font-small);
    text-align: center;
    cursor: pointer;
  }

  .join:hover:not(.first) {
    background: color-mix(in srgb, var(--dn-accent) 28%, transparent);
  }

  .join:focus-visible {
    outline: 1px solid var(--vscode-focusBorder);
    outline-offset: 1px;
  }

  .join.first {
    color: var(--dn-muted);
    background: transparent;
    border-color: transparent;
    cursor: default;
  }

  .join.or {
    color: var(--vscode-foreground);
    background: color-mix(in srgb, var(--dn-warning) 22%, transparent);
    border-color: color-mix(in srgb, var(--dn-warning) 60%, transparent);
  }

  .refusal {
    display: flex;
    gap: 6px;
    align-items: flex-start;
    margin: 0;
    color: var(--dn-danger);
    font-size: var(--dn-font-small);
    overflow-wrap: anywhere;
  }
</style>

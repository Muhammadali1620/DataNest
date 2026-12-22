<script lang="ts">
  // Engine, collation, row format and the next number of a MySQL or MariaDB table.
  import type { TableDesignerState } from '../../../../src/shared/protocols/table-designer';
  import {
    DEFAULT_TABLE_OPTIONS,
    DESIGN_LIMITS,
    type DesignProblem,
    ROW_FORMATS,
    type TableDesign,
    type TableOptionsDesign,
  } from '../../../../src/shared/table-design';
  import Field from '../../components/Field.svelte';
  import type { Translate } from '../../lib/i18n';
  import { problemMessage, updateOptions } from './design-model';

  interface Props {
    design: TableDesign;
    choices: NonNullable<TableDesignerState['features']['tableOptions']>;
    problems: readonly DesignProblem[];
    /** A stored table: its columns can be converted along with the collation. */
    editing: boolean;
    t: Translate;
    onchange: (design: TableDesign) => void;
  }

  const { design, choices, problems, editing, t, onchange }: Props = $props();

  const options = $derived<TableOptionsDesign>(design.options ?? DEFAULT_TABLE_OPTIONS);

  /** The value in use is always in its list, even when the server does not offer it. */
  function withCurrent(list: readonly string[], current: string): string[] {
    return current === '' || list.some((item) => item.toLowerCase() === current.toLowerCase())
      ? [...list]
      : [current, ...list];
  }

  /** The list's own spelling of a value, so the select shows it whatever its case. */
  function spelled(list: readonly string[], current: string): string {
    return list.find((item) => item.toLowerCase() === current.toLowerCase()) ?? current;
  }

  const engines = $derived(withCurrent(choices.engines, options.engine));
  const formats = $derived(withCurrent(ROW_FORMATS, options.rowFormat));

  function errorOf(option: 'collation' | 'autoIncrement'): string | undefined {
    const problem = problems.find((item) => item.kind === 'table-option' && item.option === option);
    return problem === undefined ? undefined : t(problemMessage(problem));
  }
</script>

<div class="options" data-testid="table-options">
  <Field label={t('designer.option.engine')}>
    <select
      class="control"
      value={spelled(engines, options.engine)}
      onchange={(event) => {
        onchange(updateOptions(design, { engine: event.currentTarget.value }));
      }}
    >
      {#if !editing || options.engine === ''}
        <option value="">{t('designer.option.serverDefault')}</option>
      {/if}
      {#each engines as engine (engine)}
        <option value={engine}>{engine}</option>
      {/each}
    </select>
  </Field>
  <Field label={t('designer.option.collation')} error={errorOf('collation')}>
    <input
      class="control"
      list="designer-collations"
      value={options.collation}
      maxlength={DESIGN_LIMITS.option}
      placeholder={t('designer.option.serverDefault')}
      aria-invalid={errorOf('collation') !== undefined}
      autocomplete="off"
      spellcheck="false"
      oninput={(event) => {
        onchange(updateOptions(design, { collation: event.currentTarget.value }));
      }}
    />
  </Field>
  <Field label={t('designer.option.rowFormat')}>
    <select
      class="control"
      value={spelled(formats, options.rowFormat)}
      onchange={(event) => {
        onchange(updateOptions(design, { rowFormat: event.currentTarget.value }));
      }}
    >
      <option value="">{t('designer.option.serverDefault')}</option>
      {#each formats as format (format)}
        <option value={format}>{format}</option>
      {/each}
    </select>
  </Field>
  <Field label={t('designer.option.autoIncrement')} error={errorOf('autoIncrement')}>
    <input
      class="control"
      inputmode="numeric"
      value={options.autoIncrement}
      maxlength={20}
      aria-invalid={errorOf('autoIncrement') !== undefined}
      autocomplete="off"
      oninput={(event) => {
        onchange(updateOptions(design, { autoIncrement: event.currentTarget.value }));
      }}
    />
  </Field>
</div>
{#if editing}
  <label class="convert" title={t('designer.option.convertHint')}>
    <input
      type="checkbox"
      checked={options.convertColumns === true}
      onchange={(event) => {
        onchange(updateOptions(design, { convertColumns: event.currentTarget.checked }));
      }}
    /><span>{t('designer.option.convert')}</span>
  </label>
{/if}
<datalist id="designer-collations">
  {#each choices.collations as collation (collation)}
    <option value={collation}></option>
  {/each}
</datalist>

<style>
  .options {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
    gap: var(--dn-gap-m);
  }

  .options .control {
    width: 100%;
    min-width: 0;
  }

  .convert {
    display: inline-flex;
    gap: 6px;
    align-items: center;
    align-self: flex-start;
  }
</style>

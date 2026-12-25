<script lang="ts">
  import { tick } from 'svelte';
  import type { Translate } from '../../lib/i18n';
  import HintList, { type HintRow } from './HintList.svelte';
  import {
    applyHint,
    exampleWhere,
    type Hint,
    type HintColumn,
    type HintKind,
    hintsAt,
    type Hints,
  } from './where-hints';

  interface Props {
    value: string;
    columns: readonly HintColumn[];
    /** The values seen in a column's loaded rows. */
    valuesOf: (column: string) => readonly string[];
    /** The server refused the condition: the field is marked. */
    invalid: boolean;
    /** The id of the message that says why. */
    describedBy?: string | undefined;
    onInput: (value: string) => void;
    /** Enter, when it does not take a hint. */
    onSubmit: () => void;
    t: Translate;
  }

  const { value, columns, valuesOf, invalid, describedBy, onInput, onSubmit, t }: Props = $props();

  const listId = $props.id();
  const LOOKS: Readonly<Record<HintKind, Pick<HintRow, 'icon' | 'tone'>>> = {
    column: { icon: 'symbol-field', tone: 'info' },
    operator: { icon: 'symbol-operator' },
    value: { icon: 'symbol-constant', tone: 'success' },
    keyword: { icon: 'symbol-keyword' },
    function: { icon: 'symbol-method', tone: 'purple' },
  };

  let input = $state<HTMLInputElement | undefined>(undefined);
  let hints = $state.raw<Hints | undefined>(undefined);
  /** The marked hint; -1 while none is, and Enter then applies the filter. */
  let active = $state(-1);
  let place = $state({ left: 0, top: 0, width: 0, height: 0 });

  const open = $derived(hints !== undefined && hints.items.length > 0);
  const listed = $derived(
    (hints?.items ?? []).map((item): HintRow => ({
      ...LOOKS[item.kind],
      label: item.label === '' ? "''" : item.label,
      detail: item.detail,
    })),
  );

  function show(): void {
    if (input === undefined) {
      return;
    }
    const caret = input.selectionStart ?? input.value.length;
    if (caret !== input.selectionEnd) {
      hide();
      return;
    }
    hints = hintsAt(input.value, caret, columns, valuesOf);
    active = hints.eager ? 0 : -1;
    const box = input.getBoundingClientRect();
    place = {
      left: box.left,
      top: box.bottom + 4,
      width: box.width,
      height: Math.max(120, Math.min(280, window.innerHeight - box.bottom - 12)),
    };
  }

  function hide(): void {
    hints = undefined;
    active = -1;
  }

  async function take(hint: Hint): Promise<void> {
    if (hints === undefined || input === undefined) {
      return;
    }
    const next = applyHint(input.value, hints, hint);
    onInput(next.text);
    await tick();
    input.focus();
    input.setSelectionRange(next.caret, next.caret);
    show();
  }

  function move(delta: number): void {
    const count = hints?.items.length ?? 0;
    active = active === -1 && delta < 0 ? count - 1 : (active + delta + count) % count;
  }

  function onKey(event: KeyboardEvent): void {
    if (event.key === ' ' && event.ctrlKey) {
      event.preventDefault();
      show();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (open) {
        move(event.key === 'ArrowDown' ? 1 : -1);
      } else {
        show();
      }
      return;
    }
    const marked = open ? hints?.items[active] : undefined;
    if (event.key === 'Tab' && !event.shiftKey && marked !== undefined) {
      event.preventDefault();
      void take(marked);
      return;
    }
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      hide();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      if (marked !== undefined) {
        void take(marked);
      } else {
        hide();
        onSubmit();
      }
    }
  }
</script>

<svelte:window onresize={hide} />

<input
  bind:this={input}
  class="control where"
  class:invalid
  data-testid="filter-where"
  role="combobox"
  aria-label={t('filter.where')}
  aria-autocomplete="list"
  aria-expanded={open}
  aria-controls={open ? listId : undefined}
  aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
  aria-invalid={invalid}
  aria-describedby={describedBy}
  autocomplete="off"
  spellcheck="false"
  placeholder={t('filter.wherePlaceholder', exampleWhere(columns))}
  title={t('filter.whereHint')}
  {value}
  oninput={(event) => {
    onInput(event.currentTarget.value);
    show();
  }}
  onkeydown={onKey}
  onclick={show}
  onblur={hide}
/>

{#if open}
  <HintList
    id={listId}
    label={t('filter.hints')}
    testid="where-hints"
    rows={listed}
    {active}
    {place}
    onTake={(index: number) => {
      const hint = hints?.items[index];
      if (hint !== undefined) {
        void take(hint);
      }
    }}
  />
{/if}

<style>
  .where {
    flex: 1;
    min-width: 120px;
    font-family: var(--dn-mono);
  }
</style>

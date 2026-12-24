<script lang="ts">
  import { tick } from 'svelte';
  import Icon from '../../components/Icon.svelte';
  import type { CodiconName } from '../../lib/codicons';
  import type { Translate } from '../../lib/i18n';
  import { topLayer } from '../../lib/top-layer';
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
  const ICONS: Readonly<Record<HintKind, CodiconName>> = {
    column: 'symbol-field',
    operator: 'symbol-operator',
    value: 'symbol-constant',
    keyword: 'symbol-keyword',
    function: 'symbol-method',
  };

  let input = $state<HTMLInputElement | undefined>(undefined);
  let list = $state<HTMLElement | undefined>(undefined);
  let hints = $state.raw<Hints | undefined>(undefined);
  /** The marked hint; -1 while none is, and Enter then applies the filter. */
  let active = $state(-1);
  let place = $state({ left: 0, top: 0, width: 0, height: 0 });

  const open = $derived(hints !== undefined && hints.items.length > 0);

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
    void tick().then(() => {
      const item = list?.querySelector('[aria-selected="true"]');
      // A test environment has no layout to scroll.
      if (typeof item?.scrollIntoView === 'function') {
        item.scrollIntoView({ block: 'nearest' });
      }
    });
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

{#if open && hints !== undefined}
  <ul
    bind:this={list}
    use:topLayer
    id={listId}
    class="hints"
    role="listbox"
    aria-label={t('filter.hints')}
    data-testid="where-hints"
    style="left: {place.left}px; top: {place.top}px; max-width: {place.width}px; max-height: {place.height}px;"
    onpointerdown={(event) => {
      // The field keeps the caret while its list is used.
      event.preventDefault();
    }}
  >
    {#each hints.items as hint, index (`${hint.kind}:${hint.label}`)}
      <li
        id={`${listId}-${index}`}
        class="hint"
        role="option"
        aria-selected={index === active}
        onpointerup={() => {
          void take(hint);
        }}
      >
        <span class="hint-icon {hint.kind}"><Icon name={ICONS[hint.kind]} size={14} /></span>
        <span class="hint-label">{hint.label === '' ? "''" : hint.label}</span>
        {#if hint.detail !== undefined}<span class="hint-detail">{hint.detail}</span>{/if}
      </li>
    {/each}
  </ul>
{/if}

<style>
  .where {
    flex: 1;
    min-width: 120px;
    font-family: var(--dn-mono);
  }

  .hints {
    position: fixed;
    z-index: 60;
    min-width: 260px;
    margin: 0;
    padding: 4px;
    overflow: auto;
    color: var(--vscode-editorSuggestWidget-foreground, var(--vscode-foreground));
    list-style: none;
    background: var(--vscode-editorSuggestWidget-background, var(--dn-surface));
    border: 1px solid var(--vscode-editorSuggestWidget-border, var(--dn-border));
    border-radius: 10px;
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
  }

  .hint {
    display: flex;
    gap: 8px;
    align-items: center;
    padding: 4px 8px;
    border-radius: 6px;
    white-space: nowrap;
    cursor: pointer;
  }

  .hint:hover {
    background: var(--vscode-list-hoverBackground);
  }

  .hint[aria-selected='true'] {
    color: var(--vscode-editorSuggestWidget-selectedForeground, var(--vscode-list-activeSelectionForeground));
    background: var(--vscode-editorSuggestWidget-selectedBackground, var(--vscode-list-activeSelectionBackground));
  }

  .hint-icon {
    display: inline-flex;
    flex: none;
    color: var(--dn-muted);
  }

  .hint-icon.column {
    color: var(--dn-info);
  }

  .hint-icon.value {
    color: var(--dn-success);
  }

  .hint-icon.function {
    color: var(--dn-purple);
  }

  .hint-label {
    overflow: hidden;
    font-family: var(--dn-mono);
    text-overflow: ellipsis;
  }

  .hint-detail {
    margin-left: auto;
    padding-left: 16px;
    color: var(--dn-muted);
    font-size: var(--dn-font-small);
  }
</style>

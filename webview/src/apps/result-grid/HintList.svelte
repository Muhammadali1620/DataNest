<script lang="ts" module>
  import type { CodiconName } from '../../lib/codicons';

  export interface HintRow {
    readonly icon: CodiconName;
    /** The colour of the icon. */
    readonly tone?: 'info' | 'success' | 'purple' | 'orange' | undefined;
    readonly label: string;
    /** Right after the label: the table a column belongs to. */
    readonly description?: string | undefined;
    /** At the far end: a type, the arguments of a function. */
    readonly detail?: string | undefined;
  }

  export interface HintPlace {
    readonly left: number;
    readonly top: number;
    readonly width: number;
    readonly height: number;
  }
</script>

<script lang="ts">
  import Icon from '../../components/Icon.svelte';
  import { topLayer } from '../../lib/top-layer';

  interface Props {
    id: string;
    label: string;
    testid: string;
    rows: readonly HintRow[];
    /** The marked row; -1 while none is. */
    active: number;
    place: HintPlace;
    onTake: (index: number) => void;
  }

  const { id, label, testid, rows, active, place, onTake }: Props = $props();

  let list = $state<HTMLElement | undefined>(undefined);

  $effect(() => {
    const item = active < 0 ? undefined : list?.children.item(active);
    // A test environment has no layout to scroll.
    if (typeof item?.scrollIntoView === 'function') {
      item.scrollIntoView({ block: 'nearest' });
    }
  });
</script>

<ul
  bind:this={list}
  use:topLayer
  {id}
  class="hints"
  role="listbox"
  aria-label={label}
  data-testid={testid}
  style="left: {place.left}px; top: {place.top}px; max-width: {place.width}px; max-height: {place.height}px;"
  onpointerdown={(event) => {
    // The field keeps the caret while its list is used.
    event.preventDefault();
  }}
>
  {#each rows as row, index (index)}
    <li
      id={`${id}-${index}`}
      class="hint"
      role="option"
      aria-selected={index === active}
      onpointerup={() => {
        onTake(index);
      }}
    >
      <span class="hint-icon {row.tone ?? ''}"><Icon name={row.icon} size={14} /></span>
      <span class="hint-label">{row.label}</span>
      {#if row.description !== undefined}<span class="hint-description">{row.description}</span>{/if}
      {#if row.detail !== undefined}<span class="hint-detail">{row.detail}</span>{/if}
    </li>
  {/each}
</ul>

<style>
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

  .hint-icon.info {
    color: var(--dn-info);
  }

  .hint-icon.success {
    color: var(--dn-success);
  }

  .hint-icon.purple {
    color: var(--dn-purple);
  }

  .hint-icon.orange {
    color: var(--dn-orange);
  }

  .hint-label {
    overflow: hidden;
    font-family: var(--dn-mono);
    text-overflow: ellipsis;
  }

  .hint-description,
  .hint-detail {
    overflow: hidden;
    color: var(--dn-muted);
    font-size: var(--dn-font-small);
    text-overflow: ellipsis;
  }

  .hint-detail {
    margin-left: auto;
    padding-left: 16px;
  }
</style>

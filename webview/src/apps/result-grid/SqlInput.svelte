<script lang="ts">
  import { tick } from 'svelte';
  import type { SqlHint, SqlHints } from '../../../../src/shared/protocols/result-grid';
  import { fittingHints, MAX_HINT_SQL_CHARS } from '../../../../src/shared/sql-hints';
  import { insertText } from '../../components/text-menu';
  import { caretBox } from '../../lib/caret';
  import type { Translate } from '../../lib/i18n';
  import HintList, { type HintRow } from './HintList.svelte';
  import { asksForHints, typedSince } from './sql-line';

  interface Props {
    value: string;
    onChange: (value: string) => void;
    rows: number;
    /** Asks the host what fits at an offset, as completion in a SQL file does. */
    hintsFor: (sql: string, offset: number) => Promise<SqlHints | undefined>;
    /** Ctrl+Enter. */
    onRun: () => void;
    t: Translate;
  }

  const { value, onChange, rows, hintsFor, onRun, t }: Props = $props();

  const listId = $props.id();
  const LOOKS: Readonly<Record<SqlHint['kind'], Pick<HintRow, 'icon' | 'tone'>>> = {
    keyword: { icon: 'symbol-keyword' },
    table: { icon: 'table', tone: 'orange' },
    view: { icon: 'eye', tone: 'orange' },
    column: { icon: 'symbol-field', tone: 'info' },
    function: { icon: 'symbol-method', tone: 'purple' },
    snippet: { icon: 'code' },
    alias: { icon: 'symbol-variable', tone: 'info' },
    cte: { icon: 'symbol-structure', tone: 'orange' },
  };
  const WIDTH = 560;

  let input = $state<HTMLTextAreaElement | undefined>(undefined);
  let hints = $state.raw<SqlHints | undefined>(undefined);
  let active = $state(0);
  let place = $state({ left: 0, top: 0, width: WIDTH, height: 0 });
  /** The text the hints on screen were given for. */
  let askedFor = '';
  /** Counts the questions, so an answer that comes late is not shown. */
  let asked = 0;

  const open = $derived(hints !== undefined && hints.items.length > 0);
  const listed = $derived(
    (hints?.items ?? []).map((item): HintRow => ({
      ...LOOKS[item.kind],
      label: item.label,
      description: item.description,
      detail: item.detail,
    })),
  );

  function hide(): void {
    asked += 1;
    hints = undefined;
  }

  async function ask(): Promise<void> {
    if (input === undefined) {
      return;
    }
    asked += 1;
    const question = asked;
    const { value: sql, selectionStart: caret, selectionEnd } = input;
    if (caret !== selectionEnd || sql.length > MAX_HINT_SQL_CHARS) {
      hide();
      return;
    }
    const answer = await hintsFor(sql, caret);
    if (question !== asked) {
      return;
    }
    const marked = hints?.items[active];
    // The word is there already: nothing is left to suggest.
    const [only] = answer?.items ?? [];
    const isDone =
      answer?.items.length === 1 && only?.insert === sql.slice(answer.from, answer.to);
    hints = isDone ? undefined : answer;
    askedFor = sql;
    // The mark stays on what the arrows chose while the answer was on its way.
    const same =
      active === 0
        ? 0
        : (answer?.items.findIndex(
            (item) => item.kind === marked?.kind && item.label === marked.label,
          ) ?? 0);
    active = Math.max(0, same);
    if (answer !== undefined) {
      const at = caretBox(input, answer.from);
      const width = Math.min(WIDTH, window.innerWidth - 16);
      place = {
        left: Math.max(8, Math.min(at.left - 34, window.innerWidth - width - 8)),
        top: at.bottom + 4,
        width,
        height: Math.max(120, Math.min(280, window.innerHeight - at.bottom - 12)),
      };
    }
  }

  function onInput(event: Event): void {
    const box = event.currentTarget as HTMLTextAreaElement;
    const caret = box.selectionStart;
    onChange(box.value);
    const kind = event instanceof InputEvent ? event.inputType : '';
    // Only typing opens the list, as in the editor; deleting and pasting do not.
    const isTyping = !/^(?:delete|insertFrom|history|insertLineBreak)/u.test(kind);
    if (!asksForHints(box.value, caret) || (!isTyping && !open)) {
      hide();
      return;
    }
    if (hints !== undefined) {
      // Narrowed at once; the host's answer follows.
      const typed = typedSince(askedFor, hints, box.value, caret);
      const items = typed === undefined ? [] : fittingHints(hints.items, typed);
      hints = items.length === 0 ? undefined : { from: hints.from, to: caret, items };
      askedFor = box.value;
      active = 0;
    }
    void ask();
  }

  async function take(index: number): Promise<void> {
    const hint = hints?.items[index];
    if (hints === undefined || hint === undefined || input === undefined) {
      return;
    }
    const { from, to } = hints;
    hide();
    input.focus();
    input.setSelectionRange(from, to);
    // Through the editor of the box, so Ctrl+Z takes the hint back.
    insertText(input, hint.insert);
    await tick();
    // That was an input too, but not a typed one.
    hide();
    const end = from + hint.insert.length;
    input.setSelectionRange(
      hint.selectFrom === undefined ? end : from + hint.selectFrom,
      hint.selectTo === undefined ? end : from + hint.selectTo,
    );
  }

  function onKey(event: KeyboardEvent): void {
    if (event.isComposing) {
      return;
    }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      hide();
      onRun();
      return;
    }
    if (event.key === ' ' && event.ctrlKey) {
      event.preventDefault();
      void ask();
      return;
    }
    if (!open) {
      return;
    }
    const count = listed.length;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        event.preventDefault();
        active = (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count;
        break;
      case 'Enter':
      case 'Tab':
        if (event.shiftKey) {
          hide();
          break;
        }
        event.preventDefault();
        void take(active);
        break;
      case 'Escape':
        event.preventDefault();
        event.stopPropagation();
        hide();
        break;
      case 'ArrowLeft':
      case 'ArrowRight':
      case 'Home':
      case 'End':
        hide();
        break;
    }
  }
</script>

<svelte:window onresize={hide} />

<textarea
  bind:this={input}
  class="sql"
  {rows}
  spellcheck="false"
  autocomplete="off"
  aria-label={t('sql.label')}
  aria-autocomplete="list"
  aria-controls={open ? listId : undefined}
  aria-activedescendant={open ? `${listId}-${active}` : undefined}
  placeholder={t('sql.placeholder')}
  title={t('sql.hint')}
  {value}
  oninput={onInput}
  onkeydown={onKey}
  onclick={hide}
  onblur={hide}
  data-testid="sql-input"
></textarea>

{#if open}
  <HintList
    id={listId}
    label={t('sql.hints')}
    testid="sql-hints"
    rows={listed}
    {active}
    {place}
    onTake={(index: number) => {
      void take(index);
    }}
  />
{/if}

<style>
  .sql {
    flex: 1;
    min-width: 0;
    padding: 4px 0;
    color: var(--vscode-input-foreground);
    background: transparent;
    border: none;
    outline: none;
    font-family: var(--dn-mono);
    font-size: 13px;
    line-height: 20px;
    resize: none;
  }
</style>

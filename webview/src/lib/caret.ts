// Where a character of a text box stands on the screen. The browser does not tell, so the text
// is laid out once more in an invisible copy of the box and measured there.

const COPIED = [
  'boxSizing',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontWeight',
  'letterSpacing',
  'lineHeight',
  'tabSize',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
] as const;

export interface CaretBox {
  readonly left: number;
  readonly top: number;
  /** The bottom of the line the character is on. */
  readonly bottom: number;
}

/** The place of the character at `offset`, in the coordinates of the window. */
export function caretBox(box: HTMLTextAreaElement, offset: number): CaretBox {
  const style = getComputedStyle(box);
  const copy = document.createElement('div');
  for (const name of COPIED) {
    copy.style[name] = style[name];
  }
  Object.assign(copy.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    width: `${box.clientWidth}px`,
    visibility: 'hidden',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'break-word',
  });
  copy.textContent = box.value.slice(0, offset);
  const mark = document.createElement('span');
  // The rest of the word decides where the line wraps.
  mark.textContent = /^\S+/u.exec(box.value.slice(offset))?.[0] ?? '\u200b';
  copy.append(mark);
  document.body.append(copy);
  const { offsetLeft, offsetTop } = mark;
  copy.remove();
  const line = Number.parseFloat(style.lineHeight) || 20;
  const around = box.getBoundingClientRect();
  const top = around.top + offsetTop - box.scrollTop;
  return { left: around.left + offsetLeft, top, bottom: top + line };
}

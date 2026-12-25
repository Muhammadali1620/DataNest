import { describe, expect, it } from 'vitest';
import { asksForHints, typedSince } from '../../../../../webview/src/apps/result-grid/sql-line';

const asks = (text: string): boolean =>
  asksForHints(text.replace('|', ''), text.includes('|') ? text.indexOf('|') : text.length);

describe('asksForHints', () => {
  it('does while a name is typed, after a dot and in open quotes', () => {
    for (const text of ['s', 'select * from pa', 'p.', 'p.de', 'from "', 'from "my ta', 'имя']) {
      expect(asks(text), text).toBe(true);
    }
    expect(asks('select * from pa| limit 20')).toBe(true);
  });

  it('does not after a space, a sign, a number or a closed quote', () => {
    for (const text of ['', 'select ', 'id =', 'limit 20', 'x(', 'from "packs"']) {
      expect(asks(text), text).toBe(false);
    }
  });
});

describe('typedSince', () => {
  const hints = { from: 14 };
  it('gives the word typed since the hints came', () => {
    expect(typedSince('select * from p', hints, 'select * from pac', 17)).toBe('pac');
    expect(typedSince('select * from p', hints, 'select * from ', 14)).toBe('');
  });

  it('gives nothing once the word is over or the text before it changed', () => {
    expect(typedSince('select * from p', hints, 'select * from p w', 17)).toBeUndefined();
    expect(typedSince('select * from p', hints, 'select a from pa', 16)).toBeUndefined();
    expect(typedSince('select * from p', hints, 'select * from p', 5)).toBeUndefined();
  });
});

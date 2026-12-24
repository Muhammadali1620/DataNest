import { describe, expect, it, vi } from 'vitest';
import { topLayer } from '../../../../webview/src/lib/top-layer';

describe('topLayer', () => {
  it('shows the element as a popover the page closes itself', () => {
    const node = document.createElement('div');
    const show = vi.fn(() => {
      // The attribute must be there first: without it the browser throws.
      expect(node.getAttribute('popover')).toBe('manual');
    });
    Object.assign(node, { showPopover: show });
    topLayer(node);
    expect(show).toHaveBeenCalledOnce();
  });

  it('leaves the element as it is where the browser has no top layer', () => {
    const node = document.createElement('div');
    Object.assign(node, { showPopover: undefined });
    topLayer(node);
    expect(node.hasAttribute('popover')).toBe(false);
  });
});

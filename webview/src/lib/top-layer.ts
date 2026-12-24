// Menus, popovers and dialogs are drawn in the browser's top layer (V18.3): above everything
// on the page whatever its order, `z-index` or clipping. With `z-index` alone the view
// settings were seen under the filter fields and the rows in the owner's VS Code.

/** Svelte action: shows the element in the top layer; its `z-index` stays for an engine without one. */
export function topLayer(node: HTMLElement): void {
  if (typeof node.showPopover !== 'function') {
    return;
  }
  // `manual`: the component itself decides when it closes, as it did before.
  node.setAttribute('popover', 'manual');
  node.showPopover();
}

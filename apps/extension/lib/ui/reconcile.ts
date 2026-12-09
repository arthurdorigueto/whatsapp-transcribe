/**
 * Keyed DOM reconciliation. A view describes the list it wants as
 * `{ key, sig, build, patch? }`; nodes whose signature did not change are kept
 * (same element, no CSS animation restart, no lost focus or scroll), changed
 * ones are rebuilt and stale ones removed. `patch` touches live values (such as
 * a progress bar) in place, so they never need a new node.
 */

export interface KeyedItem {
  readonly key: string;
  /** Everything that, when changed, requires a new element. */
  readonly sig: string;
  build(): HTMLElement;
  /** Updates fast-changing values on an element that is being reused. */
  patch?(element: HTMLElement): void;
}

export interface KeyedList {
  sync(items: readonly KeyedItem[]): void;
}

export function createKeyedList(host: HTMLElement): KeyedList {
  const cache = new Map<string, { sig: string; element: HTMLElement }>();

  return {
    sync(items) {
      const seen = new Set<string>();
      let cursor: ChildNode | null = host.firstChild;

      for (const item of items) {
        seen.add(item.key);
        let entry = cache.get(item.key);
        if (entry === undefined || entry.sig !== item.sig) {
          const element = item.build();
          const old = entry?.element;
          if (old !== undefined && old.parentNode === host) {
            // Swap in place so the cursor never points at a detached node.
            if (cursor === old) cursor = element;
            host.replaceChild(element, old);
          }
          entry = { sig: item.sig, element };
          cache.set(item.key, entry);
        } else {
          item.patch?.(entry.element);
        }

        if (entry.element === cursor) {
          cursor = cursor.nextSibling;
        } else {
          host.insertBefore(entry.element, cursor);
        }
      }

      // Anything left from the cursor on is stale (or a node we never owned).
      while (cursor !== null) {
        const next: ChildNode | null = cursor.nextSibling;
        cursor.remove();
        cursor = next;
      }
      for (const key of [...cache.keys()]) if (!seen.has(key)) cache.delete(key);
    },
  };
}

/** Writes text only when it changed, so the node is not touched needlessly. */
export function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

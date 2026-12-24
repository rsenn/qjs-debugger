/**
 * gui/context-menu.js — a popup list of actions at the pointer. Open with
 * show(x, y, items); a click on an enabled item runs it, any other click or
 * Esc closes the menu.
 */

import { colors, metrics } from './theme.js';
import { contains, fillRect, roundRect, text } from './widgets.js';

export class ContextMenu {
  items = null; /* [{ label, action, enabled? } | { label, info: true }] while open */
  #rect = null;
  #at = null; /* { x, y, width, height } as given to show() */

  get open() {
    return !!this.items;
  }

  /** open at (x, y), kept inside the width x height window */
  show(x, y, items, width, height) {
    this.items = items;
    this.#at = { x, y, width, height };
    this.place();
  }

  /** size and position the box; again after a label changed while open */
  place() {
    if(!this.open) return;

    const { rowH, pad, charW } = metrics;
    const { x, y, width, height } = this.#at;
    const w = Math.ceil(Math.max(...this.items.map(i => i.label.length)) * charW) + 4 * pad;
    const h = this.items.length * rowH + 2 * pad;

    this.#rect = { x: Math.round(Math.max(0, Math.min(width - w, x))), y: Math.round(Math.max(0, Math.min(height - h, y))), w, h };
  }

  close() {
    this.items = this.#rect = null;
  }

  #itemAt(x, y) {
    if(!this.open || !contains(this.#rect, x, y)) return undefined;
    return this.items[Math.floor((y - this.#rect.y - metrics.pad) / metrics.rowH)];
  }

  /** a mouse press while open: run the item under the pointer, close either way */
  click(x, y) {
    const item = this.#itemAt(x, y);
    this.close();
    if(item && !item.info && item.enabled !== false) item.action();
  }

  draw(vg, mouse) {
    if(!this.open) return;

    const { rowH, pad } = metrics;
    const { x, y, w, h } = this.#rect;
    const hover = this.#itemAt(mouse.x, mouse.y);

    roundRect(vg, x + 3, y + 4, w, h, 8, colors.shadow);
    roundRect(vg, x, y, w, h, 8, colors.card, colors.border);

    this.items.forEach((item, i) => {
      const iy = y + pad + i * rowH;
      const enabled = item.enabled !== false;
      const lit = item == hover && enabled && !item.info;
      if(lit) roundRect(vg, x + 4, iy, w - 8, rowH, 4, colors.accent);
      text(vg, x + 2 * pad, iy + 3, item.label, item.info ? colors.blue : lit ? colors.bright : enabled ? colors.text : colors.dim);
      /* a line under the last info row */
      if(item.info && !this.items[i + 1]?.info) fillRect(vg, x + 1, iy + rowH - 1, w - 2, 1, colors.border);
    });
  }
}

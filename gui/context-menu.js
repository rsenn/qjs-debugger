/**
 * gui/context-menu.js — a popup list of actions at the pointer. Open with
 * show(x, y, items); a click on an enabled item runs it, any other click or
 * Esc closes the menu.
 */

import { colors, metrics } from './theme.js';
import { contains, fillRect, strokeRect, text } from './widgets.js';

export class ContextMenu {
  items = null; /* [{ label, action, enabled? }] while open */
  #rect = null;

  get open() {
    return !!this.items;
  }

  /** open at (x, y), kept inside the width x height window */
  show(x, y, items, width, height) {
    const { rowH, pad, charW } = metrics;
    const w = Math.ceil(Math.max(...items.map(i => i.label.length)) * charW) + 4 * pad;
    const h = items.length * rowH + 2 * pad;

    this.items = items;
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
    if(item && item.enabled !== false) item.action();
  }

  draw(vg, mouse) {
    if(!this.open) return;

    const { rowH, pad } = metrics;
    const { x, y, w, h } = this.#rect;
    const hover = this.#itemAt(mouse.x, mouse.y);

    fillRect(vg, x, y, w, h, colors.titleBg);
    strokeRect(vg, x, y, w, h, colors.border);

    this.items.forEach((item, i) => {
      const iy = y + pad + i * rowH;
      const enabled = item.enabled !== false;
      if(item == hover && enabled) fillRect(vg, x + 1, iy - 1, w - 2, rowH, colors.currentLine);
      text(vg, x + 2 * pad, iy, item.label, enabled ? colors.text : colors.dim);
    });
  }
}

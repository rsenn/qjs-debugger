/**
 * gui/breakpoints-pane.js — the breakpoints and tracepoints, one row each
 * (enable box, location, condition, hits, delete), and below them the
 * switch for stopping on exceptions.
 */

import { basename } from 'path';
import { colors, metrics } from './theme.js';
import { centerY, contains, fillRect, fit, label, roundRect, scrollbar, strokeRect, textWidth } from './widgets.js';

const BOX = 11; /* check box edge */

export class BreakpointsPane {
  #scroll = 0;
  #rows = 1;
  #total = 0;
  #rect = null; /* of the last draw, for hit tests */

  scrollBy(n) {
    this.#scroll = Math.max(0, this.#scroll + n);
  }

  /* uniform scrollbar interface */
  get scrollInfo() {
    return { total: this.#total, visible: this.#rows, offset: this.#scroll };
  }

  setScrollOffset(o) {
    this.#scroll = Math.max(0, o);
  }

  #box(vg, x, y, rowH, on, color) {
    const top = y + Math.round((rowH - BOX) / 2);

    strokeRect(vg, x, top, BOX, BOX, on ? color : colors.dim);
    if(on) fillRect(vg, x + 3, top + 3, BOX - 5, BOX - 5, color);
  }

  draw(app, rect) {
    const { vg, dbg, mouse } = app;
    const { listRowH: rowH, listSize: size, pad } = metrics;
    const list = dbg.breakpoints;

    this.#rect = rect;
    this.#total = list.length + 1; /* the exceptions switch */
    this.#rows = Math.max(1, Math.floor((rect.h - pad) / rowH));
    this.#scroll = Math.max(0, Math.min(this.#scroll, this.#total - this.#rows));

    vg.Save();
    vg.IntersectScissor(rect.x, rect.y, rect.w, rect.h);

    let y = rect.y + pad;
    for(let i = this.#scroll; i < this.#total && i < this.#scroll + this.#rows; i++, y += rowH) {
      const top = centerY(y, rowH, size),
        x = rect.x + pad;

      if(contains({ x: rect.x, y, w: rect.w, h: rowH }, mouse.x, mouse.y)) roundRect(vg, rect.x + 4, y, rect.w - 8, rowH, 4, colors.hover);

      const b = list[i];
      if(!b) {
        this.#box(vg, x, y, rowH, dbg.stopOnException, colors.breakpoint);
        label(vg, x + BOX + 8, top, 'Stop on exceptions', colors.text, size);
        continue;
      }

      this.#box(vg, x, y, rowH, !b.disabled, b.trace ? colors.trace : colors.breakpoint);

      const name = `${b.num}  ${basename(b.file)}:${b.line}`;
      label(vg, x + BOX + 8, top, name, b.disabled ? colors.dim : colors.text, size);

      const rest = [b.condition && `if ${b.condition}`, b.trace && 'trace', b.temp && 'once', b.hits && `${b.hits} hit${b.hits == 1 ? '' : 's'}`, b.ignore && `ignore ${b.ignore}`].filter(Boolean).join(', ');
      const after = x + BOX + 18 + textWidth(vg, name, undefined, size);
      label(vg, after, top, fit(vg, rest, rect.x + rect.w - after - 24), colors.dim, size);
      label(vg, rect.x + rect.w - 18, top, '×', colors.dim, size);
    }

    scrollbar(vg, rect, this.#total, this.#rows, this.#scroll);
    vg.Restore();
  }

  /**
   * What is at (x, y): { bp, part } with part 'box', 'remove' or 'row';
   * { exceptions: true } for the switch; null elsewhere.
   */
  rowAt(app, x, y) {
    const rect = this.#rect;
    if(!rect || !contains(rect, x, y)) return null;

    const { listRowH: rowH, pad } = metrics;
    const i = this.#scroll + Math.floor((y - rect.y - pad) / rowH);
    if(i == app.dbg.breakpoints.length) return { exceptions: true };

    const bp = app.dbg.breakpoints[i];
    if(!bp) return null;

    const part = x < rect.x + pad + BOX + 4 ? 'box' : x >= rect.x + rect.w - 24 ? 'remove' : 'row';

    return { bp, part };
  }
}

/**
 * gui/stack-pane.js — backtrace rows; clicking a row selects the frame
 * (the app re-centers the source pane and refetches variables).
 */

import { basename } from 'path';
import { colors, metrics } from './theme.js';
import { centerY, contains, fillRect, fit, label, roundRect, scrollbar, textWidth } from './widgets.js';

export class StackPane {
  #scroll = 0;
  #rows = 1;
  #total = 0;

  /** a new stop: show the innermost frames again */
  reset() {
    this.#scroll = 0;
  }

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

  draw(app, rect) {
    const { vg, dbg } = app;
    const { listRowH: rowH, listSize: size, pad } = metrics;

    vg.Save();
    vg.IntersectScissor(rect.x, rect.y, rect.w, rect.h);

    if(!dbg.stack.length) {
      label(vg, rect.x + pad, rect.y + pad, dbg.child ? '(running)' : '(no stack)', colors.dim, size);
      vg.Restore();
      return;
    }

    this.#total = dbg.stack.length;
    this.#rows = Math.max(1, Math.floor((rect.h - pad) / rowH));
    this.#scroll = Math.max(0, Math.min(this.#scroll, this.#total - this.#rows));

    let y = rect.y + pad;
    for(let i = this.#scroll; i < this.#total && i < this.#scroll + this.#rows; i++, y += rowH) {
      const f = dbg.stack[i];
      const selected = i == dbg.currentFrame;

      if(selected) {
        fillRect(vg, rect.x, y, rect.w, rowH, colors.currentLine);
        fillRect(vg, rect.x, y, 3, rowH, colors.currentBar);
      } else if(contains({ x: rect.x, y, w: rect.w, h: rowH }, app.mouse.x, app.mouse.y)) roundRect(vg, rect.x + 4, y, rect.w - 8, rowH, 4, colors.hover);

      const name = `#${f.id ?? i}  ${f.name ?? '??'} ()`;
      const top = centerY(y, rowH, size);
      label(vg, rect.x + pad + 2, top, name, selected ? colors.bright : colors.text, size);
      const x = rect.x + pad + 18 + textWidth(vg, name, undefined, size);
      label(vg, x, top, fit(vg, `${basename(f.filename ?? '??')}:${f.line ?? '?'}`, rect.x + rect.w - x - pad), colors.dim, size);
    }

    scrollbar(vg, rect, this.#total, this.#rows, this.#scroll);

    vg.Restore();
  }

  /** Frame index at (x, y), or -1. */
  rowAt(app, rect, x, y) {
    const { listRowH: rowH, pad } = metrics;
    const i = this.#scroll + Math.floor((y - rect.y - pad) / rowH);
    return i >= 0 && i < app.dbg.stack.length ? i : -1;
  }
}

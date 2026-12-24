/**
 * gui/outline-pane.js: the symbols of the file in the source pane, listed
 * below the files tree when its 'outline' option is on.
 */

import { matcher } from './match.js';
import { outline } from './outline.js';
import { colors, metrics } from './theme.js';
import { centerY, circle, contains, fillRect, label, roundRect, scrollbar, symbolIcon, textWidth } from './widgets.js';

/* title bar toggles from the right: symbol kind and tooltip */
const TOGGLES = [
  ['data', 'Show data'],
  ['class', 'Show classes'],
  ['function', 'Show functions'],
];

const KIND_COLORS = { function: colors.magenta, class: colors.valObject, data: colors.varName };
const ICON_W = 18; /* the symbol's mark and the gap after it */

/* the outer scopes give way first, the identifier has to stay readable */
function shorten(vg, scope, name, room) {
  const fits = str => textWidth(vg, str + name, undefined, metrics.listSize) <= room;
  if(!scope || fits(scope)) return scope;

  for(let i = 1; i < scope.length - 1; i++) if(fits(`…${scope.slice(i)}`)) return `…${scope.slice(i)}`;
  return '…:';
}

export class OutlinePane {
  kinds = { function: true, class: false, data: false };
  listRect = null;
  typed = ''; /* pattern typed into the focused pane */
  selected = null; /* symbol of the cursor row */
  focused = false; /* the pane has the keyboard */
  #follow = false; /* the next draw scrolls to the cursor */
  #lines = null; /* the source the symbols were read from */
  #symbols = [];
  #scanned = new Map(); /* file -> { text, symbols }: stepping goes back and forth */
  #scroll = 0;
  #visible = 1;

  /** scan `source` again when it shows another text; scripts only */
  #update(source) {
    if(source.lines == this.#lines) return;

    this.#lines = source.lines;
    this.#scroll = 0;
    const script = /\.[cm]?[jt]s$|(^|\/)[^./]+$/.test(source.file ?? '');
    this.#symbols = script && this.#lines ? this.#scan(source.file, this.#lines.join('\n')) : [];
  }

  #scan(file, text) {
    let entry = this.#scanned.get(file);
    if(entry?.text != text) this.#scanned.set(file, (entry = { text, symbols: outline(text) }));
    return entry.symbols;
  }

  rows() {
    const match = this.typed ? matcher(this.typed, ':') : null;
    return this.#symbols.filter(s => this.kinds[s.kind] && (!match || match(s.label)));
  }

  setTyped(pattern) {
    this.typed = pattern;
    this.selected = null; /* the first match */
    this.#scroll = 0;
  }

  #cursorIndex(rows) {
    return Math.max(0, rows.indexOf(this.selected));
  }

  cursorRow() {
    const rows = this.rows();
    return rows[this.#cursorIndex(rows)];
  }

  moveCursor(n) {
    const rows = this.rows();
    this.selected = rows[Math.max(0, Math.min(rows.length - 1, this.#cursorIndex(rows) + n))];
    this.#follow = true;
  }

  get scrollInfo() {
    return { total: this.rows().length, visible: this.#visible, offset: this.#scroll };
  }

  setScrollOffset(o) {
    this.#scroll = Math.max(0, o);
  }

  scrollBy(n) {
    this.#scroll = Math.max(0, Math.min(Math.max(0, this.rows().length - this.#visible), this.#scroll + n));
  }

  /** the toggles, right aligned in the title bar: where they are drawn and hit */
  headerRects(vg, pane) {
    return TOGGLES.map(([kind, tip], i) => ({ kind, tip, x: pane.x + pane.w - 4 - 22 * (i + 1), y: pane.y + (metrics.titleH - 20) / 2, w: 22, h: 20 }));
  }

  drawHeader(app, pane) {
    const { vg, mouse } = app;

    for(const r of this.headerRects(vg, pane)) {
      const hover = contains(r, mouse.x, mouse.y);
      if(hover || this.kinds[r.kind]) roundRect(vg, r.x, r.y, r.w, r.h, 3, hover ? colors.hover : colors.card);
      symbolIcon(vg, r.x + r.w / 2, r.y + r.h / 2, r.kind, this.kinds[r.kind] ? KIND_COLORS[r.kind] : colors.dim);
    }
  }

  draw(app, content) {
    const { vg, source, dbg } = app;
    const { pad } = metrics;
    const { listRowH: rowH, listSize: size } = metrics;

    this.#update(source);

    if(this.typed) {
      const h = metrics.rowH + 8;
      fillRect(vg, content.x, content.y, content.w, h, colors.titleBg);
      label(vg, content.x + pad, content.y + 6, `filter: ${this.typed}`, colors.accent, size);
      content = { x: content.x, y: content.y + h, w: content.w, h: content.h - h };
    }
    this.listRect = content;

    const rows = this.rows();
    const visible = Math.max(1, Math.floor((content.h - pad) / rowH));
    const marked = new Set(dbg.breakpoints.filter(b => b.file == source.file).map(b => b.line));

    this.#visible = visible;
    const cursor = this.#cursorIndex(rows);
    if(this.#follow && (cursor < this.#scroll || cursor >= this.#scroll + visible)) this.#scroll = Math.max(0, cursor - (visible >> 1));
    this.#follow = false;
    this.#scroll = Math.min(this.#scroll, Math.max(0, rows.length - visible));

    vg.Save();
    vg.IntersectScissor(content.x, content.y, content.w, content.h);

    if(!rows.length) label(vg, content.x + pad, content.y + pad, this.typed ? 'no match' : 'no symbols', colors.dim, size);

    let y = content.y + pad;
    for(let i = this.#scroll; i < rows.length && i < this.#scroll + visible; i++, y += rowH) {
      const s = rows[i];
      const scope = shorten(vg, s.label.slice(0, s.label.length - s.name.length), s.name, content.w - 2 * pad - ICON_W - 14); /* 14: the dot */
      const x = content.x + pad + ICON_W;
      const chosen = this.focused ? i == cursor : s == this.selected;
      const top = centerY(y, rowH, size);

      if(chosen) fillRect(vg, content.x, y, content.w, rowH, this.focused ? colors.selection : colors.selectionIdle);
      else if(contains({ x: content.x, y, w: content.w, h: rowH }, app.mouse.x, app.mouse.y)) fillRect(vg, content.x, y, content.w, rowH, colors.hover);
      symbolIcon(vg, content.x + pad + 5, y + rowH / 2, s.kind, KIND_COLORS[s.kind]);
      label(vg, x, top, scope, chosen ? colors.text : colors.dim, size);
      label(vg, x + (scope ? textWidth(vg, scope, undefined, size) : 0), top, s.name, chosen ? colors.bright : colors.text, size);
      if(marked.has(s.bodyLine) || marked.has(s.line)) circle(vg, content.x + content.w - 16, y + rowH / 2, 4, colors.breakpoint);
    }

    scrollbar(vg, content, rows.length, visible, this.#scroll);
    vg.Restore();
  }

  /** symbol under (x, y) of the last draw, or undefined */
  rowAt(x, y) {
    if(!this.listRect || !contains(this.listRect, x, y)) return undefined;

    const i = Math.floor((y - this.listRect.y - metrics.pad) / metrics.listRowH);
    return i >= 0 ? this.rows()[this.#scroll + i] : undefined;
  }
}

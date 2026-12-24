/**
 * gui/vars-pane.js — variables of the selected frame as three
 * collapsible sections (Locals, Closure, Global), each an expandable
 * tree. The app owns all async state; this pane renders and hit-tests:
 *
 *   app.vars             { local, closure, global }, each:
 *                         null | 'pending' | [{ name, value, variablesReference }]
 *   app.varChildren       Map(ref -> rows | 'pending')
 *   app.expandedVars      Set(ref)
 *   app.expandedSections  Set('local' | 'closure' | 'global')
 */

import { colors, FONT_SIZE, metrics } from './theme.js';
import { centerY, chevron, contains, ellipsis, fillRect, label, roundRect, scrollbar, text } from './widgets.js';

const INDENT = 2; /* chars per tree level */

const SECTIONS = [
  ['local', 'Locals'],
  ['closure', 'Closure'],
  ['global', 'Global'],
];

/** colour of a value: by its type, else by how it looks */
function valueColor({ type, value }) {
  const str = String(value);
  if(type == 'string' || /^["']/.test(str)) return colors.valString;
  if(type == 'integer' || type == 'float' || type == 'number' || /^-?[\d.]+$/.test(str)) return colors.valNumber;
  if(/^(true|false|null|undefined)$/.test(str)) return colors.valKeyword;
  return colors.valObject;
}

export class VarsPane {
  #scroll = 0;
  #flat = []; /* rows of the last draw, for rowAt() */
  #lastRows = 1;
  filter = ''; /* show only the variables whose name contains it */

  scrollBy(n) {
    this.#scroll = Math.max(0, this.#scroll + n);
  }

  reset() {
    this.#scroll = 0;
  }

  /* uniform scrollbar interface */
  get scrollInfo() {
    return { total: this.#flat.length, visible: this.#lastRows, offset: this.#scroll };
  }

  setScrollOffset(o) {
    this.#scroll = Math.max(0, o);
  }

  /** Flatten section headers + their expanded variable trees into draw rows. */
  #flatten(app) {
    const rows = [];

    /* the engine reuses one variablesReference per object, so cyclic
       graphs (obj.self = obj) repeat an expanded ref down the branch —
       `path` stops the descent there */
    const visit = (v, depth, path) => {
      const ref = v.variablesReference | 0;
      rows.push({ kind: 'var', label: String(v.name ?? '?'), value: v.value, type: v.type, depth, ref });

      if(ref > 0 && app.expandedVars.has(ref) && !path.has(ref)) {
        const kids = app.varChildren.get(ref);
        if(!Array.isArray(kids)) rows.push({ kind: 'info', label: '...', value: undefined, depth: depth + 1, ref: 0 });
        else {
          const branch = new Set(path).add(ref);
          for(const k of kids) visit(k, depth + 1, branch);
        }
      }
    };

    for(const [section, title] of SECTIONS) {
      const vars = app.vars[section];
      const count = Array.isArray(vars) ? vars.length : null;
      rows.push({ kind: 'section', label: title, count, depth: 0, section });

      if(!app.expandedSections.has(section)) continue;

      if(vars == 'pending') rows.push({ kind: 'info', label: '...', depth: 1, ref: 0 });
      else if(Array.isArray(vars)) {
        if(!vars.length) rows.push({ kind: 'info', label: '(none)', depth: 1, ref: 0 });
        else {
          const want = this.filter.toLowerCase();
          for(const v of vars) if(!want || String(v.name).toLowerCase().includes(want)) visit(v, 1, new Set());
        }
      }
    }

    return rows;
  }

  draw(app, rect) {
    const { vg, dbg } = app;
    const { rowH, pad, charW } = metrics;

    vg.Save();
    vg.IntersectScissor(rect.x, rect.y, rect.w, rect.h);

    if(!dbg.stack.length) {
      const msg = dbg.child ? '(running)' : '(not stopped)';
      text(vg, rect.x + pad + 4, rect.y + pad, msg, colors.dim);
      this.#flat = [];
      vg.Restore();
      return;
    }

    this.#flat = this.#flatten(app);

    const rows = Math.max(1, Math.floor((rect.h - pad) / rowH));
    const max = Math.max(0, this.#flat.length - rows);
    if(this.#scroll > max) this.#scroll = max;
    this.#lastRows = rows;

    let y = rect.y + pad;
    for(let i = this.#scroll; i < this.#flat.length && i < this.#scroll + rows; i++, y += rowH) {
      const r = this.#flat[i];
      const row = { x: rect.x + 6, y, w: rect.w - 12, h: rowH };
      let x = row.x + pad + Math.round(Math.max(0, r.depth - 1) * INDENT * charW);
      const hover = contains(row, app.mouse.x, app.mouse.y);

      /* one card per scope: the header band, then its rows on a shade */
      if(r.kind == 'section') {
        roundRect(vg, row.x, row.y + 1, row.w, row.h - 1, 5, colors.card, hover ? colors.accent : colors.border);
        chevron(vg, x + 4, y + rowH / 2, app.expandedSections.has(r.section), colors.titleFg);
        const suffix = r.count == null ? '' : ` (${r.count})`;
        label(vg, x + 16, centerY(y, rowH, FONT_SIZE - 2), r.label + suffix, colors.bright);
        continue;
      }

      fillRect(vg, row.x, row.y, row.w, row.h, hover ? colors.hover : colors.sidebar);

      if(r.kind == 'info') {
        text(vg, x + 2 * charW, y + 3, r.label, colors.dim);
        continue;
      }

      if(r.ref > 0) chevron(vg, x + 4, y + rowH / 2, app.expandedVars.has(r.ref), colors.blue);
      x += Math.round(2 * charW);

      const name = `${r.label}:`;
      text(vg, x, y + 3, name, colors.varName);

      /* the value right aligned, cut to what the name leaves free */
      const room = row.x + row.w - pad - x - Math.round((name.length + 1) * charW);
      const value = ellipsis(String(r.value ?? '').replace(/\s+/g, ' '), room);
      text(vg, row.x + row.w - pad - Math.ceil(value.length * charW), y + 3, value, valueColor(r));
    }

    scrollbar(vg, rect, this.#flat.length, rows, this.#scroll);

    vg.Restore();
  }

  /** Flattened row at (x, y) from the last draw, or null. */
  rowAt(rect, x, y) {
    const { rowH, pad } = metrics;
    const i = this.#scroll + Math.floor((y - rect.y - pad) / rowH);
    return this.#flat[i] ?? null;
  }
}

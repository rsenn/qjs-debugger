/**
 * gui/vars-pane.js — variables of the selected frame as three
 * collapsible sections (Locals, Closure, Global), each an expandable
 * tree. Open nodes are remembered by their property path, so they stay
 * open from stop to stop. The app owns all async state; this pane renders
 * and hit-tests:
 *
 *   app.vars             { local, closure, global }, each:
 *                         null | 'pending' | [{ name, value, variablesReference }]
 *   app.varChildren       Map(ref -> rows | 'pending')
 *   app.expandedVars      Set(path key)
 *   app.expandedSections  Set('local' | 'closure' | 'global')
 */

import { colors, metrics } from './theme.js';
import { centerY, chevron, contains, fillRect, fit, label, roundRect, scrollbar, textWidth } from './widgets.js';

const INDENT = 16; /* px per tree level */

const SECTIONS = [
  ['local', 'Locals'],
  ['closure', 'Closure'],
  ['global', 'Global'],
];

/** colour of a value: by its type, else by how it looks */
function valueColor({ type, value }) {
  const str = String(value);
  if(type == 'string' || /^["']/.test(str)) return colors.valString;
  if(type == 'integer' || type == 'float' || type == 'number' || type == 'bigint' || /^-?[\d.]+n?$/.test(str)) return colors.valNumber;
  if(/^(true|false|null|undefined)$/.test(str)) return colors.valKeyword;
  return colors.valObject;
}

/** how to write property `name` of `parent` (an expression, or null for a variable), or null */
export function memberExpression(parent, name) {
  const identifier = /^[A-Za-z_$][\w$]*$/.test(name);

  if(name.startsWith('<') || name.startsWith('[') || name == '__proto__') return null;
  if(parent === null) return identifier ? name : null;
  if(/^(0|[1-9]\d*)$/.test(name)) return `${parent}[${name}]`;

  return identifier ? `${parent}.${name}` : `${parent}[${JSON.stringify(name)}]`;
}

export class VarsPane {
  #scroll = 0;
  #start = 0; /* first row drawn: #scroll, less while rows are still loading */
  #flat = []; /* rows of the last draw, for rowAt() */
  #lastRows = 1;
  filter = ''; /* show only the variables whose name contains it */

  scrollBy(n) {
    this.#scroll = Math.max(0, this.#scroll + n);
  }

  /* uniform scrollbar interface */
  get scrollInfo() {
    return { total: this.#flat.length, visible: this.#lastRows, offset: this.#start };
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
    const visit = (v, depth, path, parentKey, parentExpr) => {
      const ref = v.variablesReference | 0;
      const name = String(v.name ?? '?');
      const key = `${parentKey}\n${name}`;
      const expr = depth > 1 && parentExpr === null ? null : memberExpression(parentExpr, name);
      const open = ref > 0 && app.expandedVars.has(key) && !path.has(ref);
      rows.push({ kind: 'var', label: name, value: v.value, type: v.type, depth, ref, key, expr, open, changed: app.markChanged(key, v.value) });

      if(open) {
        const kids = app.varChildren.get(ref) ?? app.fetchChildren(ref);
        if(!Array.isArray(kids)) rows.push({ kind: 'info', label: '...', value: undefined, depth: depth + 1, ref: 0 });
        else {
          const branch = new Set(path).add(ref);
          for(const k of kids) visit(k, depth + 1, branch, key, expr);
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
          for(const v of vars) if(!want || String(v.name).toLowerCase().includes(want)) visit(v, 1, new Set(), section, null);
        }
      }
    }

    return rows;
  }

  draw(app, rect) {
    const { vg, dbg } = app;
    const { listRowH: rowH, listSize: size, pad } = metrics;

    vg.Save();
    vg.IntersectScissor(rect.x, rect.y, rect.w, rect.h);

    if(!dbg.stack.length) {
      const msg = dbg.child ? '(running)' : '(not stopped)';
      label(vg, rect.x + pad + 4, rect.y + pad, msg, colors.dim, size);
      this.#flat = [];
      vg.Restore();
      return;
    }

    this.#flat = this.#flatten(app);

    const rows = Math.max(1, Math.floor((rect.h - pad) / rowH));
    const max = Math.max(0, this.#flat.length - rows);
    const start = Math.min(this.#scroll, max);
    /* after a step the open nodes arrive over several frames: keep the wish until they are all in */
    /* null: the program is running; 'pending' and '...': not all in yet */
    const loading = SECTIONS.some(([section]) => !Array.isArray(app.vars[section])) || this.#flat.some(r => r.kind == 'info' && r.label == '...');
    if(!loading) this.#scroll = start;
    this.#start = start;
    this.#lastRows = rows;

    let y = rect.y + pad;
    for(let i = start; i < this.#flat.length && i < start + rows; i++, y += rowH) {
      const r = this.#flat[i];
      const row = { x: rect.x + 6, y, w: rect.w - 12, h: rowH };
      let x = row.x + pad + Math.max(0, r.depth - 1) * INDENT;
      const top = centerY(y, rowH, size);
      const hover = contains(row, app.mouse.x, app.mouse.y);

      /* one card per scope: the header band, then its rows on a shade */
      if(r.kind == 'section') {
        roundRect(vg, row.x, row.y + 1, row.w, row.h - 1, 5, colors.card, hover ? colors.accent : colors.border);
        chevron(vg, x + 4, y + rowH / 2, app.expandedSections.has(r.section), colors.titleFg);
        const suffix = r.count == null ? '' : ` (${r.count})`;
        label(vg, x + 16, top, r.label + suffix, colors.bright, size);
        continue;
      }

      fillRect(vg, row.x, row.y, row.w, row.h, hover ? colors.hover : colors.sidebar);

      if(r.kind == 'info') {
        label(vg, x + 16, top, r.label, colors.dim, size);
        continue;
      }

      if(r.ref > 0) chevron(vg, x + 4, y + rowH / 2, r.open, colors.blue);
      x += 16;

      const name = `${r.label}:`;
      label(vg, x, top, name, colors.varName, size);

      /* the value right aligned, cut to what the name leaves free */
      const room = row.x + row.w - pad - x - textWidth(vg, name, undefined, size) - 8;
      const full = String(r.value ?? '').replace(/\s+/g, ' ');
      const value = fit(vg, full, room);
      const at = row.x + row.w - pad - textWidth(vg, value, undefined, size);
      /* what the last step changed stands out; a cut value shows in full under the pointer */
      if(r.changed) fillRect(vg, at - 4, row.y + 2, row.x + row.w - pad - at + 8, row.h - 4, colors.redGlow);
      label(vg, at, top, value, r.changed ? colors.bright : valueColor(r), size);
      if(hover && value != full) app.fullText = `${r.label} = ${full}`;
    }

    scrollbar(vg, rect, this.#flat.length, rows, start);

    vg.Restore();
  }

  /** Flattened row at (x, y) from the last draw, or null. */
  rowAt(rect, x, y) {
    const { listRowH: rowH, pad } = metrics;
    const i = this.#start + Math.floor((y - rect.y - pad) / rowH);
    return this.#flat[i] ?? null;
  }
}

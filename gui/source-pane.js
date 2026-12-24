/**
 * gui/source-pane.js — read-only source view: line numbers, breakpoint
 * gutter dots, current-line highlight. Auto-centers on the stop line
 * (show()); wheel scrolling detaches until the next stop.
 */

import { readFileSync } from 'fs';
import { ALIGN_LEFT, ALIGN_TOP } from 'nanovg';
import { REPL } from 'repl';
import { colors, FONT, FONT_SIZE, metrics, syntax } from './theme.js';
import { centerY, circle, contains, ellipsis, fillRect, label, roundRect, scrollbar, text, textWidth } from './widgets.js';

/* colorizeJs is a pure function on REPL.prototype: per-char style names */
const colorizeJs = str => REPL.prototype.colorizeJs.call(null, str);

const GUTTER_DOT = 18; /* px reserved for the breakpoint dot */

/* `file` as the banner names it: below `root` relative, else its last two parts */
function shortName(root, file = '??') {
  if(root && file.startsWith(root + '/')) return file.slice(root.length + 1);

  const parts = file.split('/');
  return parts.length > 3 ? `…/${parts.slice(-2).join('/')}` : file;
}

export class SourcePane {
  file = null;
  #lines = null;
  #runs = null; /* per line: [{ style, text }] from colorizeJs */
  #top = 1; /* first visible line, 1-based */

  #mark = 0; /* line picked by a search, highlighted until the next show() */
  #wanted = 0; /* line to center on once the file is there (web: it loads later) */

  tabs = []; /* every file shown, in the order first shown */
  #left = 0; /* first visible column */
  #text = null; /* what #lines was made of */
  #longest = 0; /* columns of the longest line */
  #code = null; /* the lines' rect of the last draw: every hit test uses it */
  #tabRects = [];

  /** Load (if needed) and center on `line`; `mark` highlights a line (search results). */
  show(file, line, { mark = 0 } = {}) {
    this.#mark = mark;
    if(!this.tabs.includes(file)) this.tabs.push(file);
    if(file != this.file) {
      this.file = file;
      this.#lines = this.#runs = null;
      this.#top = 1;
      this.#left = 0;
      this.load();
    }

    this.#wanted = line;
    this.#center();
  }

  #center() {
    if(!this.#lines || !this.#wanted) return;

    this.#top = Math.max(1, this.#wanted - Math.floor(this.#visibleRows / 2));
    this.#wanted = 0;
  }

  /** the shown file's lines, or null; another array after every load() */
  /** the line a search or outline click highlighted, or null */
  get mark() {
    return this.#mark || null;
  }

  get lines() {
    return this.#lines;
  }

  /** (re)read the shown file */
  load() {
    try {
      const text = readFileSync(this.file, 'utf-8');
      if(this.#lines && text == this.#text) return;
      this.#text = text;
      this.#lines = text.split('\n');
      this.#runs = this.#colorize(text, this.#lines);
      this.#longest = this.#lines.reduce((n, l) => Math.max(n, l.replaceAll('\t', '    ').length), 0);
      this.#center();
    } catch(e) {
      this.#lines = this.#runs = null;
      this.#longest = 0;
    }
  }

  /** Group colorizeJs' per-char style names into per-line draw runs. */
  #colorize(text, lines) {
    const [, , styles] = colorizeJs(text);
    const runs = [];
    let off = 0;

    for(const line of lines) {
      const lineRuns = [];
      let cur = null;

      for(let j = 0; j < line.length; j++) {
        const style = styles[off + j] ?? 'default';
        if(cur && cur.style == style) cur.text += line[j];
        else lineRuns.push((cur = { style, text: line[j] }));
      }

      runs.push(lineRuns);
      off += line.length + 1; /* the '\n' */
    }

    return runs;
  }

  /** horizontal scroll, in columns */
  scrollColumns(n) {
    const visible = this.#code ? Math.floor((this.#code.w - this.#textOffset) / metrics.charW) : 80;
    this.#left = Math.max(0, Math.min(Math.max(0, this.#longest - visible + 2), this.#left + n));
  }

  /* gutter width: dot, line numbers, a gap */
  get #textOffset() {
    return GUTTER_DOT + Math.ceil(String(this.#lines?.length ?? 1).length * metrics.charW) + 2 * metrics.pad;
  }

  get codeRect() {
    return this.#code;
  }

  /** file of the tab under (x, y), or null */
  tabAt(x, y) {
    return this.#tabRects.find(t => contains(t, x, y))?.file ?? null;
  }

  scrollBy(n) {
    if(!this.#lines) return;
    this.#top = Math.max(1, Math.min(this.#lines.length, this.#top + n));
  }

  /* uniform scrollbar interface (see main.js #scrollTarget) */
  get scrollInfo() {
    return { total: this.#lines?.length ?? 0, visible: this.#visibleRows, offset: this.#top - 1 };
  }

  setScrollOffset(o) {
    if(this.#lines) this.#top = Math.max(1, Math.min(this.#lines.length, o + 1));
  }

  /** Hoverable expression under (x, y): an identifier with any dotted prefix. */
  wordAt(x, y) {
    const line = this.lineAt(x, y);
    if(line == null) return null;

    const str = this.#lines[line - 1].replaceAll('\t', '    ');
    const col = Math.floor((x - this.#code.x - this.#textOffset) / metrics.charW) + this.#left;
    if(x < this.#code.x + this.#textOffset || !(col >= 0 && col < str.length) || !/[\w$]/.test(str[col])) return null;

    let s = col,
      e = col;
    while(s > 0 && /[\w$.]/.test(str[s - 1])) s--;
    while(e < str.length - 1 && /[\w$]/.test(str[e + 1])) e++;

    const expr = str
      .slice(s, e + 1)
      .replace(/^[^A-Za-z_$]+/, '')
      .replace(/\.$/, '');
    return /^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/.test(expr) ? { expr, line } : null;
  }

  /** wordAt(), also accepting a pointer up to two columns off the identifier */
  wordNear(x, y) {
    for(const d of [0, -1, 1, -2, 2]) {
      const word = this.wordAt(x + d * metrics.charW, y);
      if(word) return word;
    }
    return null;
  }

  /** Line number of the row at (x, y), else null. */
  lineAt(x, y) {
    if(!this.#lines || !contains(this.#code, x, y)) return null;

    const line = this.#top + Math.floor((y - this.#code.y) / metrics.rowH);
    return line >= 1 && line <= this.#lines.length ? line : null;
  }

  /** Line number when (x, y) is in the breakpoint gutter, else null. */
  gutterHit(x, y) {
    return x - (this.#code?.x ?? 0) < this.#textOffset ? this.lineAt(x, y) : null;
  }

  #rows = 0;
  get #visibleRows() {
    return this.#rows || 20;
  }

  #drawTabs(app, rect) {
    const { vg, dbg, mouse } = app;
    const h = metrics.titleH;

    fillRect(vg, rect.x, rect.y, rect.w, h, colors.sidebar);
    fillRect(vg, rect.x, rect.y + h - 1, rect.w, 1, colors.border);

    const tabs = this.tabs.map(file => {
      const name = file.slice(file.lastIndexOf('/') + 1);
      const nameW = textWidth(vg, name);
      return { file, name, nameW, w: nameW + 46 };
    });

    /* drop leading tabs until the shown file's one fits */
    let from = 0;
    const current = tabs.findIndex(t => t.file == this.file);
    while(from < current && tabs.slice(from, current + 1).reduce((n, t) => n + t.w, 8) > rect.w) from++;

    this.#tabRects = [];
    let x = rect.x + 6;
    for(const t of tabs.slice(from)) {
      if(x + t.w > rect.x + rect.w && this.#tabRects.length) break;

      const r = { file: t.file, x, y: rect.y + 3, w: t.w, h: h - 3 };
      const active = t.file == this.file;
      this.#tabRects.push(r);

      if(active || contains(r, mouse.x, mouse.y)) roundRect(vg, r.x, r.y, r.w, r.h + 4, 5, active ? colors.bg : colors.card, colors.border);
      if(active) fillRect(vg, r.x + 2, r.y, r.w - 4, 2, colors.accent);

      text(vg, r.x + 10, centerY(r.y, r.h), '{ }', colors.currentBar, undefined, FONT_SIZE - 4);
      label(vg, r.x + 36, centerY(r.y, r.h, FONT_SIZE - 2), t.name, active ? colors.bright : colors.titleFg);
      if(dbg.program && t.file == dbg.program) fillRect(vg, r.x + 36, r.y + r.h - 3, t.nameW, 1, colors.dim);
      x += t.w + 2;
    }
  }

  /** "Paused at file:line" with the stop reason; returns its height */
  #drawBanner(app, rect) {
    const { vg, dbg } = app;
    const f = dbg.stack[dbg.currentFrame];
    if(!f) return 0;

    const h = metrics.rowH + 4;
    const reason = (dbg.lastStop?.reason ?? '').toUpperCase();

    fillRect(vg, rect.x, rect.y, rect.w, h, colors.currentLine);
    text(vg, rect.x + metrics.pad + 4, centerY(rect.y, h), ellipsis(`Paused at ${shortName(app.tree.root, f.filename)}:${f.line ?? '?'}`, rect.w - reason.length * metrics.charW - 48), colors.bannerText);

    if(reason) {
      const w = textWidth(vg, reason) + 16;
      roundRect(vg, rect.x + rect.w - w - 8, rect.y + 2, w, h - 4, 4, colors.card, colors.currentBar);
      label(vg, rect.x + rect.w - w, centerY(rect.y, h, FONT_SIZE - 2), reason, colors.bannerText);
    }
    return h;
  }

  draw(app, rect) {
    const { vg, dbg, mouse } = app;
    const { rowH, pad, charW, titleH } = metrics;

    fillRect(vg, rect.x, rect.y, rect.w, rect.h, colors.bg);
    this.#drawTabs(app, rect);

    const bannerH = this.#drawBanner(app, { ...rect, y: rect.y + titleH });
    const top = titleH + bannerH;
    const code = (this.#code = { x: rect.x, y: rect.y + top + 4, w: rect.w, h: rect.h - top - 4 });
    this.#rows = Math.max(1, Math.floor(code.h / rowH));

    vg.Save();
    vg.IntersectScissor(code.x, code.y, code.w, code.h);

    if(!this.#lines) {
      text(vg, code.x + pad, code.y + pad, this.file ? `cannot read ${this.file}` : '(no source)', colors.dim);
      vg.Restore();
      return;
    }

    const f = dbg.stack[dbg.currentFrame];
    const stopLine = f?.filename == this.file ? f.line : -1;
    const here = dbg.breakpoints.filter(b => b.file == this.file);
    /* of two on a line the enabled one shows */
    const bpLines = new Map([...here].sort((a, b) => !!b.disabled - !!a.disabled).map(b => [b.line, b]));

    const digits = String(this.#lines.length).length;
    const textX = code.x + this.#textOffset;

    let y = code.y;
    for(let n = this.#top; n < this.#top + this.#rows && n <= this.#lines.length; n++, y += rowH) {
      if(n == stopLine || n == this.#mark) {
        fillRect(vg, code.x, y, code.w, rowH, colors.currentLine);
        fillRect(vg, code.x, y, 3, rowH, colors.currentBar);
      } else if(contains({ x: code.x, y, w: code.w, h: rowH }, mouse.x, mouse.y)) fillRect(vg, code.x, y, code.w, rowH, colors.card);

      const bp = bpLines.get(n);
      if(bp) {
        const cx = code.x + 11,
          cy = y + rowH / 2;
        /* tracepoint: hollow square, conditional breakpoint: ring, else a glowing dot */
        if(bp.disabled) circle(vg, cx, cy, 4.5, null, colors.dim, 1.5);
        else if(bp.trace) roundRect(vg, cx - 5, cy - 5, 11, 11, 2, null, colors.trace);
        else if(bp.condition) circle(vg, cx, cy, 4.5, null, colors.breakpoint, 2);
        else {
          circle(vg, cx, cy, 8, colors.redGlow);
          circle(vg, cx, cy, 5, colors.breakpoint);
        }
      }

      text(vg, code.x + GUTTER_DOT, y + 3, String(n).padStart(digits), n == stopLine ? colors.currentBar : colors.dim);

      /* syntax-colored runs, clipped left of the gutter; vg.Text returns the x advance */
      vg.Save();
      vg.IntersectScissor(textX, y, code.x + code.w - textX, rowH);
      vg.FontFace(FONT);
      vg.FontSize(FONT_SIZE);
      vg.TextAlign(ALIGN_LEFT | ALIGN_TOP);

      let x = textX - Math.round(this.#left * charW);
      for(const run of this.#runs[n - 1] ?? []) {
        vg.FillColor(syntax[run.style] ?? colors.text);
        x = vg.Text(Math.round(x), y + 3, run.text.replaceAll('\t', '    '));
      }
      vg.Restore();
    }

    scrollbar(vg, code, this.#lines.length, this.#rows, this.#top - 1);

    /* where the view is horizontally, when a line is wider than it */
    const columns = Math.floor((code.w - this.#textOffset) / charW);
    if(this.#longest > columns) {
      const track = code.w - this.#textOffset - 12;
      const w = Math.max(20, (columns / this.#longest) * track);
      roundRect(vg, textX + Math.min(1, this.#left / (this.#longest - columns)) * (track - w), code.y + code.h - 8, w, 6, 3, colors.hover, colors.border);
    }

    vg.Restore();
  }
}

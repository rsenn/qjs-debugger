/**
 * gui/source-pane.js — read-only source view: line numbers, breakpoint
 * gutter dots, current-line highlight. Auto-centers on the stop line
 * (show()); wheel scrolling detaches until the next stop.
 */

import { readFileSync } from 'fs';
import { ALIGN_LEFT, ALIGN_TOP } from 'nanovg';
import { REPL } from 'repl';
import { colors, FONT, FONT_SIZE, metrics, syntax } from './theme.js';
import { fillRect, scrollbar, text } from './widgets.js';

/* colorizeJs is a pure function on REPL.prototype: per-char style names */
const colorizeJs = str => REPL.prototype.colorizeJs.call(null, str);

const GUTTER_DOT = 10; /* px reserved for the breakpoint dot */

export class SourcePane {
  file = null;
  #lines = null;
  #runs = null; /* per line: [{ style, text }] from colorizeJs */
  #top = 1; /* first visible line, 1-based */

  #mark = 0; /* line picked by a search, highlighted until the next show() */

  /** Load (if needed) and center on `line`; `mark` highlights a line (search results). */
  show(file, line, { mark = 0 } = {}) {
    this.#mark = mark;
    if(file != this.file) {
      this.file = file;
      this.#top = 1;
      try {
        const text = readFileSync(file, 'utf-8');
        this.#lines = text.split('\n');
        this.#runs = this.#colorize(text, this.#lines);
      } catch(e) {
        this.#lines = this.#runs = null;
      }
    }

    if(this.#lines && line) this.#top = Math.max(1, line - Math.floor(this.#visibleRows / 2));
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
  wordAt(rect, x, y) {
    if(!this.#lines) return null;

    const { rowH, pad, charW } = metrics;
    const numW = Math.ceil(String(this.#lines.length).length * charW);
    const textX = rect.x + GUTTER_DOT + numW + 2 * pad;

    const line = this.#top + Math.floor((y - rect.y - pad) / rowH);
    if(!(line >= 1 && line <= this.#lines.length)) return null;

    const str = this.#lines[line - 1].replaceAll('\t', '    ');
    const col = Math.floor((x - textX) / charW);
    if(!(col >= 0 && col < str.length) || !/[\w$]/.test(str[col])) return null;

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

  /** Line number when (x, y) is in the breakpoint gutter, else null. */
  gutterHit(rect, x, y) {
    if(!this.#lines) return null;

    const { rowH, pad } = metrics;
    const numW = Math.ceil(String(this.#lines.length).length * metrics.charW);
    if(x - rect.x > GUTTER_DOT + numW + 2 * pad) return null;

    const line = this.#top + Math.floor((y - rect.y - pad) / rowH);
    return line >= 1 && line <= this.#lines.length ? line : null;
  }

  #rows = 0;
  get #visibleRows() {
    return this.#rows || 20;
  }

  draw(app, rect) {
    const { vg, dbg } = app;
    const { rowH, pad } = metrics;

    this.#rows = Math.floor((rect.h - pad) / rowH);

    vg.Save();
    vg.IntersectScissor(rect.x, rect.y, rect.w, rect.h);

    if(!this.#lines) {
      text(vg, rect.x + pad, rect.y + pad, this.file ? `cannot read ${this.file}` : '(no source)', colors.dim);
      vg.Restore();
      return;
    }

    const f = dbg.stack[dbg.currentFrame];
    const stopLine = f?.filename == this.file ? f.line : -1;
    const here = dbg.breakpoints.filter(b => b.file == this.file);
    const bpLines = new Set(here.map(b => b.line));
    const traceLines = new Set(here.filter(b => b.trace).map(b => b.line));

    const numW = Math.ceil(String(this.#lines.length).length * metrics.charW);
    const textX = rect.x + GUTTER_DOT + numW + 2 * pad;

    let y = rect.y + pad;
    for(let n = this.#top; n < this.#top + this.#rows && n <= this.#lines.length; n++, y += rowH) {
      if(n == stopLine || n == this.#mark) fillRect(vg, rect.x, y - 1, rect.w, rowH, colors.currentLine);

      if(bpLines.has(n)) {
        const dotY = y + Math.floor((FONT_SIZE - 7) / 2);
        /* a tracepoint is a hollow square in the trace colour, a breakpoint a filled one */
        if(traceLines.has(n)) {
          fillRect(vg, rect.x + 2, dotY, 7, 7, colors.trace);
          fillRect(vg, rect.x + 4, dotY + 2, 3, 3, colors.panel);
        } else fillRect(vg, rect.x + 2, dotY, 7, 7, colors.breakpoint);
      }

      text(vg, rect.x + GUTTER_DOT + pad, y, String(n).padStart(String(this.#lines.length).length), n == stopLine ? colors.accent : colors.dim);
      if(n == stopLine) text(vg, rect.x + 2, y, '>', colors.accent);

      /* syntax-colored runs; vg.Text returns the x advance */
      vg.FontFace(FONT);
      vg.FontSize(FONT_SIZE);
      vg.TextAlign(ALIGN_LEFT | ALIGN_TOP);

      let x = textX;
      for(const run of this.#runs[n - 1] ?? []) {
        vg.FillColor(syntax[run.style] ?? colors.text);
        x = vg.Text(Math.round(x), y, run.text.replaceAll('\t', '    '));
      }
    }

    scrollbar(vg, rect, this.#lines.length, this.#rows, this.#top - 1);

    vg.Restore();
  }
}

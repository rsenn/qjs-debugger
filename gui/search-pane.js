/**
 * gui/search-pane.js — Ctrl-F: search the text of all imported sources.
 *
 * An overlay on the source pane: a query line on top, the matching lines
 * below as `file:line  text`. Enter on a changed query searches (smartcase
 * substring: case-insensitive unless the query has an upper-case letter),
 * Up/Down/PageUp/PageDown move the selection, Enter on an unchanged query or
 * a click opens the selected match in the source pane, Esc closes. The
 * results survive closing, so Ctrl-F again picks up where it left off.
 */

import { readFileSync } from 'fs';
import { colors, metrics } from './theme.js';
import { CommandLine } from './command-line.js';
import { fillRect, panel, scrollbar, text } from './widgets.js';

const MAX_RESULTS = 1000;
const KEY_ESCAPE = 256;
const KEY_PAGE_UP = 266;
const KEY_PAGE_DOWN = 267;

export class SearchPane {
  open = false;
  query = '';
  results = []; /* [{ file, line, text }] */
  files = 0;
  selected = 0;
  #top = 0;
  #rows = 1;
  #pending = false; /* a file was not there yet */
  #last = null; /* the query the results belong to */
  #before = null; /* focused input to restore on close */
  content = null;

  input = new CommandLine({ prompt: 'find: ', onSubmit: () => {} });

  show(app) {
    if(this.open) return void (app.focusedInput = this.input); /* clicked elsewhere meanwhile: refocus */
    this.open = true;
    this.#before = app.focusedInput;
    app.focusedInput = this.input;
  }

  close(app) {
    this.open = false;
    app.focusedInput = this.#before ?? app.cmdline;
  }

  /** every line of every imported source containing the query */
  search(app, query) {
    const smart = query == query.toLowerCase();
    const results = [];
    const files = app.dbg.sourceFiles();
    this.#pending = false;

    for(const file of files) {
      let content;
      try {
        content = readFileSync(file, 'utf-8');
      } catch(e) {
        if(e.pending) this.#pending = true;
        continue;
      }

      const lines = content.split('\n');
      for(let i = 0; i < lines.length && results.length < MAX_RESULTS; i++)
        if((smart ? lines[i].toLowerCase() : lines[i]).includes(query)) results.push({ file, line: i + 1, text: lines[i].trim() });
    }

    this.results = results;
    this.files = files.length;
    this.selected = 0;
    this.#top = 0;
    this.#last = query;
    this.query = query;
  }

  /** search again when a file of the last search has arrived */
  refresh(app) {
    if(!this.open || !this.#pending) return;

    const { selected } = this;
    this.search(app, this.#last);
    this.#select(selected);
  }

  /** open the selected match in the source pane */
  jump(app, i = this.selected) {
    const r = this.results[i];
    if(!r) return;

    this.selected = i;
    const file = app.dbg.engineName(r.file);
    app.source.show(file, r.line, { mark: r.line });
    app.tree.reveal(file);
    this.close(app);
  }

  #select(i) {
    if(!this.results.length) return;
    this.selected = Math.max(0, Math.min(this.results.length - 1, i));
    if(this.selected < this.#top) this.#top = this.selected;
    else if(this.selected >= this.#top + this.#rows) this.#top = this.selected - this.#rows + 1;
  }

  /** keys while open; true when consumed (the rest goes to the query line) */
  handleKey(app, key) {
    const { KEYS } = CommandLine;

    switch (key) {
      case KEY_ESCAPE:
        this.close(app);
        return true;
      case KEYS.UP:
        this.#select(this.selected - 1);
        return true;
      case KEYS.DOWN:
        this.#select(this.selected + 1);
        return true;
      case KEY_PAGE_UP:
        this.#select(this.selected - this.#rows);
        return true;
      case KEY_PAGE_DOWN:
        this.#select(this.selected + this.#rows);
        return true;
      case KEYS.ENTER: {
        const query = this.input.text;
        if(query && query != this.#last) this.search(app, query);
        else this.jump(app);
        return true;
      }
    }

    return false;
  }

  /* uniform scrollbar / wheel interface */
  get scrollInfo() {
    return { total: this.results.length, visible: this.#rows, offset: this.#top };
  }

  setScrollOffset(o) {
    this.#top = Math.max(0, Math.min(Math.max(0, this.results.length - this.#rows), o));
  }

  scrollBy(n) {
    this.setScrollOffset(this.#top + n);
  }

  /** the result under (x, y), or -1 */
  rowAt(x, y) {
    const c = this.content;
    if(!c) return -1;
    const i = this.#top + Math.floor((y - c.y - metrics.rowH - 4) / metrics.rowH);
    return y >= c.y + metrics.rowH + 4 && i >= 0 && i < this.results.length ? i : -1;
  }

  draw(app, rect) {
    const { vg } = app;
    const { rowH, pad, charW } = metrics;
    const total = this.results.length;
    const summary = this.#last == null ? '' : ` - ${total}${total >= MAX_RESULTS ? '+' : ''} matches in ${this.files} files`;

    const c = (this.content = panel(vg, rect, `Find in imported sources${summary}`));
    const inputH = rowH + 4;
    this.input.draw(vg, { x: c.x, y: c.y, w: c.w, h: inputH }, true);

    const list = { x: c.x, y: c.y + inputH, w: c.w, h: c.h - inputH };
    this.#rows = Math.max(1, Math.floor((list.h - pad) / rowH));
    if(this.#last != null && !total) text(vg, list.x + pad, list.y + pad, 'no matches', colors.dim);

    vg.Save();
    vg.IntersectScissor(list.x, list.y, list.w, list.h);

    const cwd = app.tree.root ?? '';
    let y = list.y + pad;
    for(let i = this.#top; i < total && i < this.#top + this.#rows; i++, y += rowH) {
      const r = this.results[i];
      if(i == this.selected) fillRect(vg, list.x, y - 1, list.w, rowH, colors.currentLine);

      let label = `${cwd && r.file.startsWith(cwd + '/') ? r.file.slice(cwd.length + 1) : r.file}:${r.line}`;
      const maxLabel = Math.floor(list.w / charW / 2);
      if(label.length > maxLabel) label = '…' + label.slice(label.length - maxLabel + 1);
      text(vg, list.x + pad, y, label, colors.accent);

      const textX = list.x + pad + Math.round((label.length + 2) * charW);
      const room = Math.floor((list.x + list.w - 8 - textX) / charW);
      text(vg, textX, y, r.text.length > room ? r.text.slice(0, Math.max(0, room - 1)) + '…' : r.text, colors.text);
    }

    scrollbar(vg, list, total, this.#rows, this.#top);
    vg.Restore();
    this.listRect = list;
  }
}

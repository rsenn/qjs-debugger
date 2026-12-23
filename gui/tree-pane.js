/**
 * gui/tree-pane.js — source tree browser on the left. Directories expand
 * lazily (one readdir per directory, cached); a click on a file opens it
 * in the source pane. The pane retracts to a narrow strip (main.js owns
 * the width and its animation); this class only draws rows and answers
 * hit tests.
 *
 * Two views: 'all' (the directory tree) and 'imports' (a flat list of
 * the files the program reaches through imports, as dbg.sourceFiles()).
 */

import { readdirSync } from 'fs';
import { isDirectory, join, relative, resolve } from 'path';
import { colors, metrics, syntax } from './theme.js';
import { contains, fillRect, scrollbar, text } from './widgets.js';

const HIDDEN = new Set(['node_modules']);

export class TreePane {
  #children = new Map(); /* dir -> [{ name, path, dir }] */
  #scroll = 0;
  #lastRows = 1;
  #total = 0;
  expanded = new Set();
  mode = 'all'; /* 'all' | 'imports' */
  sorted = true; /* by name (directories first), else listing / import order */
  imports = []; /* source file names of the 'imports' view */

  constructor(root) {
    this.root = resolve(root);
    this.expanded.add(this.root);
  }

  /** Entries of `dir` in readdir order; dot entries hidden. */
  #list(dir) {
    let list = this.#children.get(dir);
    if(list) return list;

    try {
      list = readdirSync(dir)
        .filter(name => !name.startsWith('.') && !HIDDEN.has(name))
        .map(name => {
          const path = join(dir, name);
          return { name, path, dir: !!isDirectory(path) };
        });
    } catch(e) {
      list = [];
    }

    this.#children.set(dir, list);
    return list;
  }

  /** The files of the 'imports' view; the names are the ones the engine knows. */
  setImports(files) {
    this.imports = files;
  }

  /** `list` by name, directories first, when sorting is on. */
  #order(list) {
    return this.sorted ? [...list].sort((a, b) => b.dir - a.dir || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) : list;
  }

  /** Visible rows, depth first: [{ name, path, dir, depth, open }]. */
  rows() {
    if(this.mode == 'imports') {
      const list = this.imports.map(file => {
        const path = resolve(file);
        return { name: path.startsWith(this.root + '/') ? relative(this.root, path) : path, path, dir: false, depth: 0, open: false };
      });
      return this.sorted ? list.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) : list;
    }

    const rows = [];
    const walk = (dir, depth) => {
      for(const e of this.#order(this.#list(dir))) {
        const open = e.dir && this.expanded.has(e.path);
        rows.push({ ...e, depth, open });
        if(open) walk(e.path, depth + 1);
      }
    };

    walk(this.root, 0);
    return rows;
  }

  /** Expand or collapse a directory row; forget its cached listing on collapse so a reopen rereads it. */
  toggle(row) {
    if(!row?.dir) return;
    if(this.expanded.delete(row.path)) this.#children.delete(row.path);
    else this.expanded.add(row.path);
  }

  /** Expand every directory above `file`, so the tree shows it. */
  reveal(file) {
    const path = resolve(file);
    if(!path.startsWith(this.root + '/')) return;

    let dir = this.root;
    for(const part of path.slice(this.root.length + 1).split('/').slice(0, -1)) {
      dir = join(dir, part);
      this.expanded.add(dir);
    }
  }

  get scrollInfo() {
    return { total: this.#total, visible: this.#lastRows, offset: this.#scroll };
  }

  setScrollOffset(o) {
    this.#scroll = Math.max(0, o);
  }

  scrollBy(n) {
    this.#scroll = Math.max(0, Math.min(Math.max(0, this.#total - this.#lastRows), this.#scroll + n));
  }

  /** Draw the rows into `content`; the file shown in the source pane is highlighted, files with breakpoints get a dot. */
  draw(app, content) {
    const { vg } = app;
    const { rowH, pad, charW } = metrics;
    const rows = this.rows();
    const visible = Math.max(1, Math.floor((content.h - pad) / rowH));
    const current = app.source.file ? resolve(app.source.file) : null;
    const marked = new Set(app.dbg.breakpoints.map(b => resolve(b.file)));

    this.#total = rows.length;
    this.#lastRows = visible;
    this.#scroll = Math.min(this.#scroll, Math.max(0, rows.length - visible));

    vg.Save();
    vg.IntersectScissor(content.x, content.y, content.w, content.h);

    let y = content.y + pad;
    for(let i = this.#scroll; i < rows.length && i < this.#scroll + visible; i++, y += rowH) {
      const r = rows[i];
      const x = content.x + pad + r.depth * 2 * charW;
      const isCurrent = !r.dir && r.path == current;

      if(isCurrent) fillRect(vg, content.x, y - 1, content.w, rowH, colors.currentLine);
      if(r.dir) text(vg, x, y, r.open ? '-' : '+', syntax.default);
      text(vg, x + 2 * charW, y, r.name, isCurrent ? colors.accent : r.dir ? colors.titleFg : colors.text);
      if(!r.dir && marked.has(r.path)) text(vg, content.x + content.w - 2 * charW - 6, y, '*', colors.accent);
    }

    scrollbar(vg, content, rows.length, visible, this.#scroll);
    vg.Restore();
  }

  /** Row under (x, y) of the last draw, or undefined. */
  rowAt(content, x, y) {
    if(!content || !contains(content, x, y)) return undefined;
    return this.rows()[this.#scroll + Math.floor((y - content.y - metrics.pad) / metrics.rowH)];
  }
}

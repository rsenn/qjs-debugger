/**
 * gui/tree-pane.js — source tree browser on the left. Directories expand
 * lazily (one readdir per directory, cached); a click on a file opens it
 * in the source pane. The pane retracts to a narrow strip (main.js owns
 * the width and its animation); this class only draws rows and answers
 * hit tests.
 *
 * Two views, both trees: 'all' (the working directory) and 'imports' (only
 * the files the program reaches through imports, as dbg.sourceFiles(); files
 * outside the working directory sit under their own top-level directory).
 */

import { readdirSync } from 'fs';
import { isDirectory, join, relative, resolve } from 'path';
import { CommandLine } from './command-line.js';
import { ignoreRules } from './ignore.js';
import { colors, FONT_SIZE, metrics } from './theme.js';
import { centerY, circle, contains, fillRect, folder, label, roundRect, scrollbar, text, textWidth } from './widgets.js';

const HIDDEN = new Set(['node_modules']);
const MAX_WALK = 5000; /* entries visited by 'expand all' and the filter */
const ICON_W = 22; /* folder icon and the gap after it */
const INDENT = 16; /* per directory level */

/** substring of the path, or a glob when it has * or ?; smartcase */
function matcher(pattern) {
  const flags = pattern == pattern.toLowerCase() ? 'i' : '';
  const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const re = /[*?]/.test(pattern) ? new RegExp(`(^|/)${source.replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`, flags) : new RegExp(source, flags);
  return path => re.test(path);
}

export class TreePane {
  #children = new Map(); /* dir -> [{ name, path, dir }] */
  #scroll = 0;
  #lastRows = 1;
  #total = 0;
  expanded = new Set();
  mode = 'all'; /* 'all' | 'imports' */
  sorted = true; /* by name (directories first), else listing / import order */
  imports = []; /* source file names of the 'imports' view */
  filter = ''; /* show only files matching this pattern */
  editing = false; /* the filter line has the keyboard */
  listRect = null; /* rows' rect of the last draw (below the filter line) */
  #filtered = null; /* { key, rows } */
  #ignored; /* (relative path, isDir) => hidden by .gitignore or the default pattern */
  showIgnored = false;
  #trie = null; /* the 'imports' view as directory nodes, built from this.imports */
  #collapsed = new Set(); /* directories closed in the 'imports' view (open by default) */
  #before = null; /* focused input to restore */

  filterInput = new CommandLine({ prompt: 'filter: ', onSubmit: (app, line) => this.#finishFilter(app, line.trim()), complete: () => null });

  constructor(root) {
    this.root = resolve(root);
    this.#ignored = ignoreRules(this.root);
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
        })
        .filter(e => this.showIgnored || !this.#ignored(relative(this.root, e.path), e.dir));
    } catch(e) {
      list = [];
    }

    this.#children.set(dir, list);
    return list;
  }

  /** The files of the 'imports' view; the names are the ones the engine knows. */
  setImports(files) {
    this.imports = files;
    this.#filtered = null;
    this.#trie = null;
  }

  /** type a new filter pattern; Enter applies (empty: show all), Esc keeps the old one */
  editFilter(app) {
    if(!this.editing) this.#before = app.focusedInput;
    this.editing = true;
    this.filterInput.text = this.filter;
    this.filterInput.cursor = this.filter.length;
    app.focusedInput = this.filterInput;
  }

  cancelFilter(app) {
    this.editing = false;
    app.focusedInput = this.#before ?? app.cmdline;
  }

  #finishFilter(app, pattern) {
    this.filter = pattern;
    this.#filtered = null;
    this.#trie = null;
    this.#scroll = 0;
    this.cancelFilter(app);
  }

  /** the 'all' view with or without the ignored entries */
  toggleIgnored() {
    this.showIgnored = !this.showIgnored;
    this.#children.clear();
    this.#filtered = null;
  }

  /** open `dir` and every directory below it */
  expandBranch(dir) {
    if(this.mode == 'imports') {
      for(const path of [...this.#collapsed]) if(path == dir || path.startsWith(dir + '/')) this.#collapsed.delete(path);
      return;
    }

    let budget = MAX_WALK;
    const walk = d => {
      this.expanded.add(d);
      for(const e of this.#list(d)) if(--budget > 0 && e.dir) walk(e.path);
    };
    walk(dir);
  }

  expandAll() {
    if(this.mode == 'imports') return this.#collapsed.clear();
    this.expandBranch(this.root);
  }

  collapseAll() {
    if(this.mode == 'imports') {
      const walk = node => {
        for(const d of node.dirs.values()) (this.#collapsed.add(d.path), walk(d));
      };
      walk(this.#importTrie());
      this.#scroll = 0;
      return;
    }

    this.expanded = new Set([this.root]);
    this.#scroll = 0;
  }

  /** `list` by name, directories first, when sorting is on. */
  #order(list) {
    return this.sorted ? [...list].sort((a, b) => b.dir - a.dir || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) : list;
  }

  /** Visible rows, depth first: [{ name, path, dir, depth, open }]. */
  rows() {
    if(this.mode == 'imports') return this.#importRows();

    if(this.filter) return this.#filteredRows();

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

  /**
   * The imported files as nested { name, path, dirs: Map, files: [] } nodes.
   * Below the working directory there is one node per directory; outside it a
   * chain of directories with nothing but one directory in it is one node.
   */
  #importTrie() {
    if(this.#trie) return this.#trie;

    const node = (name, path) => ({ name, path, dirs: new Map(), files: [] });
    const match = this.filter ? matcher(this.filter) : null;
    const inside = node('', this.root),
      outside = node('', '');

    for(const path of new Set(this.imports.map(file => resolve(file)))) {
      const own = path.startsWith(this.root + '/');
      if(match && !match(own ? relative(this.root, path) : path)) continue;

      const parts = (own ? relative(this.root, path) : path.slice(1)).split('/');
      const name = parts.pop();
      let at = own ? inside : outside;
      for(const part of parts) {
        if(!at.dirs.has(part)) at.dirs.set(part, node(part, `${at.path}/${part}`));
        at = at.dirs.get(part);
      }
      at.files.push({ name, path });
    }

    const squash = n => {
      while(!n.files.length && n.dirs.size == 1) {
        const [only] = n.dirs.values();
        n = { ...only, name: `${n.name}/${only.name}` };
      }
      return { ...n, dirs: new Map([...n.dirs].map(([k, d]) => [k, squash(d)])) };
    };
    for(const d of outside.dirs.values()) {
      const top = squash({ ...d, name: `/${d.name}` });
      inside.dirs.set(top.path, top);
    }

    return (this.#trie = inside);
  }

  #importRows() {
    const rows = [];
    const walk = (node, depth) => {
      const dirs = [...node.dirs.values()].map(d => ({ name: d.name, path: d.path, dir: true, node: d }));
      const entries = [...dirs, ...node.files.map(f => ({ ...f, dir: false }))];

      for(const { node: below, ...e } of this.#order(entries)) {
        const open = e.dir && (!!this.filter || !this.#collapsed.has(e.path));
        rows.push({ ...e, depth, open });
        if(open) walk(below, depth + 1);
      }
    };

    walk(this.#importTrie(), 0);
    return rows;
  }

  /** the files matching the filter, under the directories that lead to them (all open) */
  #filteredRows() {
    const key = `${this.sorted}:${this.filter}`;
    if(this.#filtered?.key == key) return this.#filtered.rows;

    const match = matcher(this.filter);
    let budget = MAX_WALK;
    const walk = (dir, depth) => {
      const rows = [];
      for(const e of this.#order(this.#list(dir))) {
        if(--budget <= 0) break;
        if(e.dir) {
          const below = walk(e.path, depth + 1);
          if(below.length) rows.push({ ...e, depth, open: true }, ...below);
        } else if(match(relative(this.root, e.path))) rows.push({ ...e, depth, open: false });
      }
      return rows;
    };

    this.#filtered = { key, rows: walk(this.root, 0) };
    return this.#filtered.rows;
  }

  /** Expand or collapse a directory row; forget its cached listing on collapse so a reopen rereads it. */
  toggle(row) {
    if(!row?.dir) return;
    if(this.mode == 'imports') return void (this.#collapsed.delete(row.path) || this.#collapsed.add(row.path));
    if(this.expanded.delete(row.path)) this.#children.delete(row.path);
    else this.expanded.add(row.path);
  }

  /** Expand every directory above `file`, so the tree shows it. */
  reveal(file) {
    const path = resolve(file);
    for(const dir of [...this.#collapsed]) if(path.startsWith(dir + '/')) this.#collapsed.delete(dir);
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

  /** the title bar's controls, right aligned: where they are drawn and hit */
  headerRects(vg, pane) {
    let x = pane.x + pane.w - 4;
    return ['hide', 'imports', 'all', 'sort'].map(id => {
      const w = textWidth(vg, id == 'hide' ? '‹' : id, undefined, FONT_SIZE - 4) + 8;
      x -= w;
      return { id, x, y: pane.y + 4, w, h: metrics.titleH - 8 };
    });
  }

  drawHeader(app, pane) {
    const { vg, mouse } = app;

    for(const r of this.headerRects(vg, pane)) {
      const active = r.id == 'sort' ? this.sorted : r.id == this.mode;
      if(contains(r, mouse.x, mouse.y)) roundRect(vg, r.x, r.y, r.w, r.h, 4, colors.hover);
      label(vg, r.x + 4, centerY(r.y, r.h, FONT_SIZE - 4), r.id == 'hide' ? '‹' : r.id, active ? colors.accent : colors.dim, FONT_SIZE - 4);
    }
  }

  /** Draw the rows into `content`; the file shown in the source pane is highlighted, files with breakpoints get a dot. */
  draw(app, content) {
    const { vg } = app;
    const { rowH, pad } = metrics;

    if(this.editing || this.filter) {
      const h = rowH + 8;
      if(this.editing) this.filterInput.draw(vg, { x: content.x, y: content.y, w: content.w, h }, app.focusedInput == this.filterInput);
      else {
        fillRect(vg, content.x, content.y, content.w, h, colors.titleBg);
        text(vg, content.x + pad, content.y + 5, `filter: ${this.filter}`, colors.accent);
      }
      content = { x: content.x, y: content.y + h, w: content.w, h: content.h - h };
    }
    this.listRect = content;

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
      const x = content.x + pad + r.depth * INDENT;
      const isCurrent = !r.dir && r.path == current;

      if(isCurrent) fillRect(vg, content.x, y, content.w, rowH, colors.currentLine);
      else if(contains({ x: content.x, y, w: content.w, h: rowH }, app.mouse.x, app.mouse.y)) fillRect(vg, content.x, y, content.w, rowH, colors.hover);

      if(r.dir) folder(vg, x, y + rowH / 2, r.open, colors.blue);
      const runnable = r.dir || /\.[cm]?js$/.test(r.name) || this.imports.includes(r.path);
      label(vg, x + ICON_W, centerY(y, rowH, FONT_SIZE - 2), r.name, isCurrent ? colors.bright : r.dir ? colors.blue : runnable ? colors.text : colors.dim);
      if(!r.dir && marked.has(r.path)) circle(vg, content.x + content.w - 16, y + rowH / 2, 4, colors.breakpoint);
    }

    scrollbar(vg, content, rows.length, visible, this.#scroll);
    vg.Restore();
  }

  /** Row under (x, y) of the last draw, or undefined. */
  rowAt(content, x, y) {
    content = content && this.listRect;
    if(!content || !contains(content, x, y)) return undefined;
    return this.rows()[this.#scroll + Math.floor((y - content.y - metrics.pad) / metrics.rowH)];
  }
}

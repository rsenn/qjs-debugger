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
 * With `outline` on, only the file in the source pane and the directories
 * above it are listed, and main.js puts the outline pane below.
 */

import { readdirSync } from 'fs';
import { isDirectory, join, relative, resolve } from 'path';
import { CommandLine } from './command-line.js';
import { ignoreRules } from './ignore.js';
import { matcher } from './match.js';
import { colors, metrics } from './theme.js';
import { centerY, chevron, circle, contains, fileIcon, fillRect, fit, folder, label, path, roundRect, scrollbar } from './widgets.js';

const HIDDEN = new Set(['node_modules']);
const MAX_WALK = 5000; /* entries visited by 'expand all' and the filter */
const ARROW_W = 14; /* the disclosure arrow */
const ICON_W = 22; /* folder or file icon and the gap after it */
const INDENT = 16; /* per directory level */

/* title bar buttons from the right, with what their tooltip says */
const BUTTONS = [
  ['hide', 'Hide the pane (Ctrl+B)'],
  ['outline', 'Outline of the shown file'],
  ['sort', 'Sort by name'],
  ['imports', "Only the program's imports"],
];

/* 12 x 12 glyphs of the buttons, around (x, y) */
const GLYPHS = {
  hide: (vg, x, y, c) => path(vg, [[x + 2, y - 5], [x - 3, y], [x + 2, y + 5]], c),
  outline: (vg, x, y, c) => {
    for(const [dx, dy, w, h] of [[-6, -6, 12, 3], [-6, 0, 3, 2], [-1, 0, 7, 2], [-6, 4, 3, 2], [-1, 4, 7, 2]]) fillRect(vg, x + dx, y + dy, w, h, c);
  },
  sort: (vg, x, y, c) => {
    for(const [dy, w] of [[-5, 5], [-1, 8], [3, 12]]) fillRect(vg, x - 6, y + dy, w, 2, c);
  },
  imports: (vg, x, y, c) => path(vg, [[x - 6, y - 5], [x + 6, y - 5], [x + 1.5, y + 0.5], [x + 1.5, y + 6], [x - 1.5, y + 4], [x - 1.5, y + 0.5]], c, true),
};

export class TreePane {
  #children = new Map(); /* dir -> [{ name, path, dir }] */
  #expanding = new Set(); /* directories an expansion waits for */
  #scroll = 0;
  #lastRows = 1;
  #total = 0;
  expanded = new Set();
  mode = 'imports'; /* 'all' | 'imports' */
  outline = false;
  current = null; /* file in the source pane, the one the outline view shows */
  #shown = 0; /* first row of the last draw */
  #seek = null; /* path the next draw scrolls to */
  typed = ''; /* pattern typed into the focused pane, over `filter` */
  selected = null; /* path of the cursor row */
  focused = false; /* the pane has the keyboard */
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
      if(e.pending) return []; /* not cached: refresh() comes when it is there */
      list = [];
    }

    this.#children.set(dir, list);
    return list;
  }

  /** forget the listings: they are read again at the next draw */
  refresh() {
    this.#children.clear();
    this.#filtered = null;

    const waiting = [...this.#expanding];
    this.#expanding.clear();
    for(const dir of waiting) this.expandBranch(dir);
  }

  /** The files of the 'imports' view; the names are the ones the engine knows. */
  setImports(files) {
    this.imports = files;
    this.#filtered = null;
    this.#trie = null;
  }

  /* the pattern in effect */
  get pattern() {
    return this.typed || this.filter;
  }

  /* true: only the current file and its directories are listed */
  get chained() {
    return this.outline && !!this.current && !this.typed;
  }

  /** the type-to-filter pattern; dropping it scrolls back to the current file */
  setTyped(pattern) {
    this.typed = pattern;
    this.selected = null; /* the first match */
    this.#filtered = null;
    this.#trie = null;
    this.#scroll = 0;
    if(!pattern && this.current) this.#seek = resolve(this.current);
  }

  /* the cursor in `rows`: the selected one, else the first matching file, else the shown file */
  #cursorIndex(rows) {
    let i = rows.findIndex(r => r.path == this.selected);
    if(i < 0 && this.typed) i = rows.findIndex(r => !r.dir);
    if(i < 0 && this.current) i = rows.findIndex(r => r.path == resolve(this.current));
    return Math.max(0, i);
  }

  cursorRow() {
    const rows = this.rows();
    return rows[this.#cursorIndex(rows)];
  }

  moveCursor(n) {
    const rows = this.rows();
    const row = rows[Math.max(0, Math.min(rows.length - 1, this.#cursorIndex(rows) + n))];
    if(row) this.#seek = this.selected = row.path;
  }

  /** `row` was picked from a filtered tree: what leads to it stays open */
  keepOpen(row) {
    this.reveal(row.dir ? `${row.path}/.` : row.path);
    if(row.dir) this.#collapsed.delete(row.path), this.expanded.add(row.path);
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
      if(!this.#children.has(d)) this.#expanding.add(d); /* not listed yet */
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
    this.#expanding.clear();
    this.#scroll = 0;
  }

  /** `list` by name, directories first, when sorting is on. */
  #order(list) {
    return this.sorted ? [...list].sort((a, b) => b.dir - a.dir || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) : list;
  }

  /** Visible rows, depth first: [{ name, path, dir, depth, open }]. */
  rows() {
    if(this.chained) return this.#chainRows();

    if(this.mode == 'imports') return this.#importRows();

    if(this.pattern) return this.#filteredRows();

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

  /** the current file under its directories; outside the root they are one row */
  #chainRows() {
    const path = resolve(this.current);
    const own = path.startsWith(this.root + '/');
    const parts = (own ? relative(this.root, path) : path.slice(1)).split('/');
    const name = parts.pop();
    const dirs = own ? parts : parts.length ? [`/${parts.join('/')}`] : [];

    let dir = own ? this.root : '';
    const rows = dirs.map((part, depth) => ({ name: part, path: (dir = own ? join(dir, part) : part), dir: true, depth, open: true }));

    return [...rows, { name, path, dir: false, depth: rows.length, open: false }];
  }

  /**
   * The imported files as nested { name, path, dirs: Map, files: [] } nodes.
   * Below the working directory there is one node per directory; outside it a
   * chain of directories with nothing but one directory in it is one node.
   */
  #importTrie() {
    if(this.#trie) return this.#trie;

    const node = (name, path) => ({ name, path, dirs: new Map(), files: [] });
    const match = this.pattern ? matcher(this.pattern) : null;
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
        const open = e.dir && (!!this.pattern || !this.#collapsed.has(e.path));
        rows.push({ ...e, depth, open });
        if(open) walk(below, depth + 1);
      }
    };

    walk(this.#importTrie(), 0);
    return rows;
  }

  /** the files matching the filter, under the directories that lead to them (all open) */
  #filteredRows() {
    const key = `${this.sorted}:${this.pattern}`;
    if(this.#filtered?.key == key) return this.#filtered.rows;

    const match = matcher(this.pattern);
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
    if(!row?.dir || this.chained) return;
    if(this.typed) return this.keepOpen(row);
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

  /** the title bar's buttons, right aligned: where they are drawn and hit */
  headerRects(vg, pane) {
    return BUTTONS.map(([id, tip], i) => ({ id, tip, x: pane.x + pane.w - 4 - 22 * (i + 1), y: pane.y + (metrics.titleH - 20) / 2, w: 22, h: 20 }));
  }

  drawHeader(app, pane) {
    const { vg, mouse } = app;
    const on = { outline: this.outline, sort: this.sorted, imports: this.mode == 'imports' };

    for(const r of this.headerRects(vg, pane)) {
      const hover = contains(r, mouse.x, mouse.y);
      if(hover || on[r.id]) roundRect(vg, r.x, r.y, r.w, r.h, 3, hover ? colors.hover : colors.card);
      GLYPHS[r.id](vg, r.x + r.w / 2, r.y + r.h / 2, on[r.id] ? colors.accent : colors.dim);
    }
  }

  /** Draw the rows into `content`; the file shown in the source pane is highlighted, files with breakpoints get a dot. */
  draw(app, content) {
    const { vg } = app;
    const { listRowH: rowH, listSize: size, pad } = metrics;

    const chain = this.chained;

    if(!chain && (this.editing || this.pattern)) {
      const h = metrics.rowH + 8;
      if(this.editing) this.filterInput.draw(vg, { x: content.x, y: content.y, w: content.w, h }, app.focusedInput == this.filterInput);
      else {
        fillRect(vg, content.x, content.y, content.w, h, colors.titleBg);
        label(vg, content.x + pad, content.y + 6, `filter: ${this.pattern}`, colors.accent, size);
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
    const cursor = this.focused ? this.#cursorIndex(rows) : -1;
    const sought = this.#seek ? rows.findIndex(r => r.path == this.#seek) : -1;
    this.#seek = null;
    if(!chain) {
      if(sought >= 0 && (sought < this.#scroll || sought >= this.#scroll + visible)) this.#scroll = Math.max(0, sought - (visible >> 1));
      this.#scroll = Math.min(this.#scroll, Math.max(0, rows.length - visible));
    }
    /* the outline view keeps the file itself, the last row, in sight */
    const scroll = (this.#shown = chain ? Math.max(0, rows.length - visible) : this.#scroll);

    vg.Save();
    vg.IntersectScissor(content.x, content.y, content.w, content.h);

    let y = content.y + pad;
    for(let i = scroll; i < rows.length && i < scroll + visible; i++, y += rowH) {
      const r = rows[i];
      const x = content.x + pad + r.depth * INDENT;
      const isCurrent = !r.dir && r.path == current;

      if(i == cursor) fillRect(vg, content.x, y, content.w, rowH, colors.selection);
      else if(isCurrent) fillRect(vg, content.x, y, content.w, rowH, colors.selectionIdle);
      else if(contains({ x: content.x, y, w: content.w, h: rowH }, app.mouse.x, app.mouse.y)) fillRect(vg, content.x, y, content.w, rowH, colors.hover);

      const cy = y + rowH / 2;
      if(r.dir) (chevron(vg, x + 4, cy, r.open, colors.titleFg), folder(vg, x + ARROW_W, cy, r.open, colors.blue));
      else fileIcon(vg, x + ARROW_W, cy, colors.titleFg);
      const runnable = r.dir || /\.[cm]?js$/.test(r.name) || this.imports.includes(r.path);
      const at = x + ARROW_W + ICON_W;
      label(vg, at, centerY(y, rowH, size), fit(vg, r.name, content.x + content.w - 20 - at), i == cursor || isCurrent ? colors.bright : runnable ? colors.text : colors.dim, size);
      if(!r.dir && marked.has(r.path)) circle(vg, content.x + content.w - 16, y + rowH / 2, 4, colors.breakpoint);
    }

    if(!rows.length && this.pattern) label(vg, content.x + pad, content.y + pad, 'no match', colors.dim, size);

    scrollbar(vg, content, rows.length, visible, scroll);
    vg.Restore();
  }

  /** Row under (x, y) of the last draw, or undefined. */
  rowAt(content, x, y) {
    content = content && this.listRect;
    if(!content || !contains(content, x, y)) return undefined;
    return this.rows()[this.#shown + Math.floor((y - content.y - metrics.pad) / metrics.listRowH)];
  }
}

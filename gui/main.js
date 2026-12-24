/**
 * gui/main.js — GUI debugger mode entry (phase 2: core debugging).
 *
 * Opens a glfw window with a nanovg GL3 context, lays out the panes
 * (toolbar, source, stack, variables, console) and runs a
 * setTimeout-driven frame loop so the QuickJS event loop keeps
 * servicing the debug session between frames (a blocking
 * while/poll loop would starve it).
 *
 * Immediate-mode MVC: the Debugger instance is the model (its
 * print/printRaw sinks feed the console pane, onEvent drives the
 * source pane), panes redraw from it every frame, and input maps
 * onto the same commands the REPL uses.
 */

import { setTimeout } from 'os';
import { exit } from 'std';
import { CONTEXT_VERSION_MAJOR, CONTEXT_VERSION_MINOR, context, createStandardCursor, KEY_ESCAPE, KEY_LEFT_CONTROL, KEY_RIGHT_CONTROL, KEY_F5, KEY_F10, KEY_F11, OPENGL_CORE_PROFILE, OPENGL_FORWARD_COMPAT, OPENGL_PROFILE, poll, RESIZABLE, SAMPLES, Window } from 'glfw';
import { ANTIALIAS, CreateGL3, DeleteGL3, STENCIL_STROKES } from 'nanovg';
import { readFileSync } from 'fs';
import { dirname, getcwd, resolve } from 'path';
import { colors, FONT_SIZE, metrics, loadFont, changeFontSize } from './theme.js';
import { centerY, contains, fillRect, label, panel, roundRect, scrollbarHit, scrollbarOffset, strokeRect, text, textWidth } from './widgets.js';
import { CommandLine } from './command-line.js';
import { ConsolePane } from './console-pane.js';
import { ContextMenu } from './context-menu.js';
import { SearchPane } from './search-pane.js';
import { SourcePane } from './source-pane.js';
import { StackPane } from './stack-pane.js';
import { BreakpointsPane } from './breakpoints-pane.js';
import { OutlinePane } from './outline-pane.js';
import { appendHistory, loadHistory, loadSettings, saveSettings } from './settings.js';
import { TreePane } from './tree-pane.js';
import { TypeFilter } from './type-filter.js';
import { VarsPane } from './vars-pane.js';
import { INPUT_H, WatchPane } from './watch-pane.js';
import * as toolbar from './toolbar.js';

/* glfw literals the module exports no constants for */
const RELEASE = 0;
const PRESS = 1;
const REPEAT = 2;
const MB_LEFT = 0;
const MB_RIGHT = 1;
const MOD_SHIFT = 1;
const MOD_CONTROL = 2;
const MOD_ALT = 4;

const FRAME_MS = 33;
const SCROLL_LINES = 3;
const BORDER_GRAB = 4; /* px on either side of a pane border */
const STRIP_W = 14; /* width of the retracted tree pane */
const MIN_TREE_W = 180; /* the title bar controls fit */

/* GLFW standard cursor shapes (the module exports no constants for them) */
const CURSOR_SHAPES = { arrow: 0x36001, ibeam: 0x36002, hand: 0x36004, hresize: 0x36005, vresize: 0x36006 };

/* words the source menu and the hover do not evaluate */
const KEYWORDS = /^(async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|false|finally|for|from|function|if|import|in|instanceof|let|new|null|of|return|static|super|switch|throw|true|try|typeof|var|void|while|with|yield)$/;

const SAVE_MS = 1000; /* how often the session is looked at for changes */

/* whether `file` can be read */
function exists(file) {
  try {
    return readFileSync(file) !== undefined;
  } catch(e) {
    return false;
  }
}

export function StartGUI(dbg) {
  const app = new GuiApp(dbg);
  app.restoreSession();
  app.initWindow();
  app.start();
  return app;
}

export class GuiApp {
  running = true;
  embedded = false; /* in a web page: nothing quits, the debuggee is not ours to kill */
  consoleTab = 'console'; /* or 'evaluate' */
  panes = {};
  content = {}; /* panel content rects from the last frame (for hit tests) */
  mouse = { x: 0, y: 0 };
  scrollDrag = null; /* { target, rect } while a scrollbar is held */
  paneDrag = null; /* 'src' | 'console' | 'stack' | 'vars' while a border is held */
  splits = { src: 0.6, console: 0.18, stack: 0.35, vars: 0.4, tree: 0.17 }; /* pane split fractions */
  treeOpen = true; /* false: retracted to a strip */
  treeW = 0; /* current (animated) width of the tree pane, px */
  tooltip = null; /* { text } for the source hover */
  #hover = { key: null, since: 0, pending: false };
  #cmdQueue = [];
  #cmdBusy = false;
  /* each: null | 'pending' | [{ name, value, variablesReference }] — selected frame's scopes */
  vars = { local: null, closure: null, global: null };
  varChildren = new Map(); /* ref -> rows | 'pending' (refs are valid per pause only) */
  expandedVars = new Set(); /* path keys of the open nodes: they outlive the pause */
  fullText = null; /* what a cut value under the pointer says in full */
  #before = new Map(); /* path key -> value at the previous stop in this frame */
  #now = new Map(); /* and as shown at this one */
  #frameKey = null;
  #click = { key: null, at: 0 };
  expandedSections = new Set(['local', 'closure']); /* global starts collapsed: dozens of builtins */
  displayValues = []; /* [{ num, expr, value }] evaluated at each stop */
  #varsSeq = 0;
  #dispSeq = 0;

  constructor(dbg) {
    this.dbg = dbg;
    this.console = new ConsolePane();
    this.source = new SourcePane();
    this.search = new SearchPane();
    this.menu = new ContextMenu();
    this.stack = new StackPane();
    this.breakpointsPane = new BreakpointsPane();
    this.stackTab = 'stack'; /* or 'breakpoints' */
    this.varsPane = new VarsPane();
    this.watches = new WatchPane();
    this.tree = new TreePane(getcwd());
    this.tree.setImports(dbg.sourceFiles());
    this.outline = new OutlinePane();
    this.settings = loadSettings();
    this.tree.outline = !!this.settings.outline;
    Object.assign(this.outline.kinds, this.settings.kinds);
    this.treeType = new TypeFilter(this.tree, row => this.pickTreeRow(row));
    this.outlineType = new TypeFilter(this.outline, symbol => this.pickSymbol(symbol));
    this.cmdline = new CommandLine({ boxed: true, placeholder: 'gdb command: break, next, bt, print … (help)' });
    this.cmdline.setHistory(loadHistory());
    this.cmdline.onHistory = appendHistory;
    this.evalLog = new ConsolePane();
    this.evalInput = new CommandLine({
      prompt: '> ',
      boxed: true,
      placeholder: 'Evaluate expression (Enter)…',
      onSubmit: (app, line) => app.evaluate(line),
      complete: (app, text, cursor) => app.dbg.getCompletions('print ' + text, cursor + 6),
    });
    /* read every frame by the variables pane, so there is nothing to submit */
    this.varFilter = new CommandLine({ prompt: '', boxed: true, placeholder: 'Filter variables…', onSubmit: () => {}, complete: () => null });
    this.focusedInput = this.cmdline;

    this.watchInput = new CommandLine({
      prompt: '+ ',
      boxed: true,
      placeholder: 'expression to watch',
      onSubmit: (app, line) => app.addWatch(line),
      /* complete as identifiers, like 'print <expr>' */
      complete: (app, text, cursor) => app.dbg.getCompletions('print ' + text, cursor + 6),
    });

    dbg.print = (...args) => this.console.push(args.join(' '));
    dbg.printRaw = s => this.console.pushRaw(s);
    dbg.onEvent = kind => this.#onDebugEvent(kind);
    dbg.echoSourceLine = false; /* the source pane shows the stopped-at line */
    dbg.echoDisplays = false; /* the watches pane shows them */

    if(dbg.program) this.source.show(dbg.program, 1);
  }

  #onDebugEvent(kind) {
    if(kind == 'stopped') {
      const f = this.dbg.stack[this.dbg.currentFrame];
      if(f?.filename) {
        this.source.show(f.filename, f.line);
        this.tree.reveal(f.filename);
      }
      this.tree.setImports(this.dbg.sourceFiles());
      this.stack.reset();
      this.#refreshVars(true);
    } else {
      this.vars = { local: null, closure: null, global: null };
      this.#varsSeq++;
      this.#dispSeq++;
      this.varChildren.clear();
      this.displayValues = [];
    }
  }

  /** Fetch the selected frame's locals/closure/global scopes and displays; panes render 'pending' meanwhile. */
  #refreshVars(stopped = false) {
    const { dbg } = this;
    const f = dbg.stack[dbg.currentFrame];
    const frameKey = f ? `${f.name}\n${f.filename}\n${dbg.stack.length - dbg.currentFrame}` : null;
    const same = frameKey !== null && frameKey == this.#frameKey;

    /* values are compared with the previous stop in the same frame */
    if(!same) this.#before = new Map();
    else if(stopped) this.#before = this.#now;
    if(!same || stopped) this.#now = new Map();
    this.#frameKey = frameKey;

    /* variablesReferences are only valid within one pause */
    this.varChildren.clear();
    if(stopped || !same) this.displayValues = [];

    if(!dbg.session || !dbg.stack.length) {
      this.vars = { local: null, closure: null, global: null };
      return;
    }

    const frame = dbg.stack[dbg.currentFrame]?.id ?? 0;
    const seq = ++this.#varsSeq;
    /* after a command in the same frame the old rows stay until the new ones are in */
    if(stopped || !same) this.vars = { local: 'pending', closure: 'pending', global: 'pending' };

    for(const [section, scope] of [
      ['local', 1],
      ['closure', 2],
      ['global', 0],
    ])
      dbg.session
        .variables([frame, scope])
        .then(vars => seq == this.#varsSeq && (this.vars[section] = vars ?? []))
        .catch(() => seq == this.#varsSeq && (this.vars[section] = []));

    this.refreshDisplays();
  }

  /** Evaluate tab: the expression and its value in the selected frame */
  evaluate(line) {
    const { dbg, evalLog } = this;
    line = line.trim();
    if(!line) return;

    evalLog.push(`(eval) ${line}`);
    evalLog.scrollToBottom();
    if(!dbg.session || !dbg.stack.length) return evalLog.push('the program is not stopped');

    dbg.session
      .evaluate(line, dbg.stack[dbg.currentFrame]?.id ?? 0)
      .then(body => evalLog.push(String(body?.result ?? body?.value ?? '')))
      .catch(err => evalLog.push(`${err?.message ?? err}`));
  }

  /** the console pane's shown log and its input line */
  get consoleViews() {
    return this.consoleTab == 'evaluate' ? [this.evalLog, this.evalInput] : [this.console, this.cmdline];
  }

  /** true: the keyboard filters the files or the outline list */
  get typing() {
    return this.focusedInput == this.treeType || this.focusedInput == this.outlineType;
  }

  /** the list `filter` got the keyboard */
  focusList(filter) {
    if(this.focusedInput == filter) return;

    this.releaseList();
    if(this.tree.editing) this.tree.cancelFilter(this);
    this.#beforeList = this.focusedInput;
    this.focusedInput = filter;
  }

  /** the lists give the keyboard back and drop what was typed */
  releaseList() {
    if(!this.typing) return;

    this.focusedInput.set('');
    this.focusedInput = this.#beforeList ?? this.cmdline;
  }

  #beforeList = null;

  /** files changed under the panes (the web UI's arrive later) */
  refreshFiles() {
    if(this.source.file) this.source.load();
    this.tree.refresh();
    this.search.refresh(this);
  }

  /** a row of the files list was clicked or entered */
  pickTreeRow(row) {
    if(!row) return;
    this.tree.selected = row.path;

    if(row.dir) return this.tree.toggle(row);
    if(this.tree.chained) return this.source.show(this.source.file, 1);
    if(this.tree.typed) this.tree.keepOpen(row);
    this.source.show(this.dbg.engineName(row.path), 1);
  }

  /** an outline row was clicked or entered */
  pickSymbol(symbol) {
    if(!symbol) return;
    this.outline.selected = symbol;
    this.source.show(this.source.file, symbol.line, { mark: symbol.line });
  }

  selectConsoleTab(id) {
    this.consoleTab = id;
    this.focusedInput = this.consoleViews[1];
  }

  /** the console title's tabs and Clear button: where they are drawn and hit */
  consoleHeader() {
    const { vg } = this;
    const c = this.panes.console;
    const { titleH } = metrics;
    let x = c.x + 8;
    const tabs = [
      ['console', 'Console'],
      ['evaluate', 'Evaluate'],
    ].map(([id, name]) => {
      const r = { id, name, x, y: c.y + 1, w: textWidth(vg, name) + 24, h: titleH - 2 };
      x += r.w + 4;
      return r;
    });
    const w = textWidth(vg, 'Clear') + 16;
    return [...tabs, { id: 'clear', name: 'Clear', x: c.x + c.w - w - 8, y: c.y + 4, w, h: titleH - 8 }];
  }

  /** the tabs of the stack's title bar */
  stackHeader() {
    const s = this.panes.stack;
    let x = s.x + 4;

    return [
      ['stack', 'Stack'],
      ['breakpoints', `Breakpoints${this.dbg.breakpoints.length ? ` (${this.dbg.breakpoints.length})` : ''}`],
    ].map(([id, name]) => {
      const r = { id, name, x, y: s.y + 1, w: textWidth(this.vg, name) + 20, h: metrics.titleH - 2 };
      x += r.w + 4;
      return r;
    });
  }

  #drawTabs(tabs, shown) {
    const { vg, mouse } = this;

    for(const r of tabs) {
      const active = r.id == shown;
      if(contains(r, mouse.x, mouse.y)) roundRect(vg, r.x, r.y, r.w, r.h, 4, colors.hover);
      label(vg, r.x + (r.id == 'clear' ? 8 : r.id == 'stack' || r.id == 'breakpoints' ? 10 : 12), centerY(r.y, r.h, FONT_SIZE - 2), r.name, active ? colors.bright : colors.titleFg);
      if(active) fillRect(vg, r.x, r.y + r.h - 1, r.w, 2, colors.accent);
    }
  }

  /** the variable filter box, at the right of the Variables title */
  filterRect() {
    const v = this.panes.vars;
    const w = Math.min(22 * metrics.charW, v.w - 14 * metrics.charW);
    return { x: v.x + v.w - w - 4, y: v.y + 1, w, h: metrics.titleH - 2 };
  }

  toggleSection(name) {
    if(!name) return;
    if(this.expandedSections.has(name)) this.expandedSections.delete(name);
    else this.expandedSections.add(name);
  }

  /** Re-evaluate all watch/display expressions in the selected frame. */
  refreshDisplays() {
    const { dbg } = this;

    if(!dbg.session || !dbg.stack.length || !dbg.displays.length) {
      this.displayValues = [];
      return;
    }

    const frame = dbg.stack[dbg.currentFrame]?.id ?? 0;
    const seq = ++this.#dispSeq;

    Promise.all(
      dbg.displays.map(d =>
        dbg.session
          .evaluate(d.expr, frame)
          .then(body => ({ num: d.num, expr: d.expr, value: body?.result ?? body?.value ?? '' }))
          .catch(err => ({ num: d.num, expr: d.expr, value: `<error: ${err?.message ?? err}>` })),
      ),
    ).then(values => seq == this.#dispSeq && (this.displayValues = values));
  }

  /** Watches pane input: add an expression (shared with the display command). */
  addWatch(line) {
    line = line.trim();
    if(!line) return;

    this.dbg.cmdDisplay(line).catch(err => this.dbg.print(`${err?.message ?? err}`));
    this.refreshDisplays();
  }

  removeWatch(num) {
    this.dbg.cmdUndisplay(String(num));
    this.displayValues = this.displayValues.filter(d => d.num != num);
  }

  /** Expand/collapse a variable row; children are fetched on first expand. */
  toggleVar(row) {
    if(!(row?.ref > 0)) return;

    if(!this.expandedVars.delete(row.key)) this.expandedVars.add(row.key);
  }

  /** ask for the properties behind `ref`; returns 'pending' until they are in */
  fetchChildren(ref) {
    const seq = this.#varsSeq;
    this.varChildren.set(ref, 'pending');

    this.dbg.session
      ?.variables(ref)
      .then(vars => seq == this.#varsSeq && this.varChildren.set(ref, vars ?? []))
      .catch(() => seq == this.#varsSeq && this.varChildren.set(ref, []));

    return 'pending';
  }

  /** note what `key` shows now; true when the previous stop showed something else */
  markChanged(key, value) {
    if(value === undefined) return false;

    this.#now.set(key, String(value));
    return this.#before.has(key) && this.#before.get(key) !== String(value);
  }

  /** a click on a variable: a second one right after it edits the value */
  pickVar(row) {
    if(row?.kind != 'var') return;

    const now = Date.now(),
      again = this.#click.key == row.key && now - this.#click.at < 400;
    this.#click = { key: again ? null : row.key, at: now };
    this.toggleVar(row);
    /* on an object a double click is just open and close */
    if(again && !(row.ref > 0)) this.editVar(row);
  }

  /** put the assignment of `row`'s value into the command line */
  editVar(row) {
    if(!row.expr || row.expr == 'this') return;

    const value = row.type == 'string' ? JSON.stringify(String(row.value)) : row.ref > 0 ? '' : String(row.value);
    this.prefill(`set var ${row.expr} = ${value}`);
  }

  /** Console input: echo the line and run it through the command queue. */
  submitCommand(line) {
    const { dbg } = this;

    line = line.trim();
    this.console.push(`(qjs-dbg) ${line || ''}`);
    this.console.scrollToBottom();

    if(!line) {
      if(!dbg.lastRepeat) return;
      line = dbg.lastRepeat;
    }

    this.#cmdQueue.push(line);
    this.#drainCommands();
  }

  #drainCommands() {
    if(this.#cmdBusy) return;

    const line = this.#cmdQueue.shift();
    if(line == undefined) return;

    this.#cmdBusy = true;
    this.dbg
      .execute(line)
      .catch(err => this.dbg.print(`${err?.message ?? err}`))
      .finally(() => {
        this.#cmdBusy = false;
        /* the command may have assigned something */
        if(this.dbg.stack.length && !this.dbg.busy) this.#refreshVars();
        this.#drainCommands();
      });
  }

  /** Evaluate the identifier under the cursor after a short dwell (source hover). */
  #updateHover() {
    const { dbg, mouse } = this;
    const rect = this.content.source;

    const usable = rect && !this.menu.open && !this.search.open && dbg.session && !dbg.busy && dbg.stack.length && contains(rect, mouse.x, mouse.y);
    const at = usable ? this.source.wordAt(mouse.x, mouse.y) : null;
    const word = at && !KEYWORDS.test(at.expr) ? at : null;
    const key = word ? `${word.expr}@${word.line}` : null;

    if(key != this.#hover.key) {
      this.#hover = { key, since: Date.now(), pending: false };
      this.tooltip = null;
      return;
    }

    if(!key || this.tooltip || this.#hover.pending) return;
    if(Date.now() - this.#hover.since < 350) return;

    this.#hover.pending = true;
    const frame = dbg.stack[dbg.currentFrame]?.id ?? 0;

    dbg.session
      .evaluate(word.expr, frame)
      .then(body => {
        if(this.#hover.key == key) this.tooltip = { text: `${word.expr} = ${body?.result ?? body?.value ?? ''}` };
      })
      .catch(() => {});
  }

  /** Scrollable view whose scrollbar zone is under (x, y), if it can scroll. */
  scrollTarget(x, y) {
    const { content } = this;
    const targets = [
      [this.tree, content.tree && this.tree.listRect],
      [this.outline, content.outline && this.outline.listRect],
      this.search.open ? [this.search, this.search.listRect] : [this.source, content.source && this.source.codeRect],
      [this.varsPane, content.vars],
      [this.watches, content.watches && this.watches.listRect(content.watches)],
      [this.stack, content.stack],
      [this.breakpointsPane, content.breakpoints],
      [this.consoleViews[0], content.console],
    ];

    for(const [target, rect] of targets)
      if(rect && scrollbarHit(rect, x, y)) {
        const { total, visible } = target.scrollInfo;
        if(total > visible) return { target, rect };
      }

    return null;
  }

  selectFrame(i) {
    const { dbg } = this;
    if(!(i >= 0 && i < dbg.stack.length) || i == dbg.currentFrame) return;

    dbg.currentFrame = i;
    const f = dbg.stack[i];
    if(f?.filename) this.source.show(f.filename, f.line);
    this.#refreshVars();
  }

  /** Toolbar/keyboard commands, routed through the same command interpreter as the REPL. */
  command(id) {
    const { dbg } = this;
    if(!toolbar.enabled(dbg, id)) return;

    if(id == 'pause') {
      dbg.interrupt();
      return;
    }

    /* on a not-started program, resuming buttons behave like gdb:
       Continue runs, Next/Step stop at the entry */
    let line = id;
    if(!dbg.child && id != 'run' && id != 'start') line = id == 'continue' ? 'run' : 'starti';

    dbg.execute(line).catch(err => dbg.print(`${err?.message ?? err}`));
  }

  initWindow() {
    Window.hint(CONTEXT_VERSION_MAJOR, 3);
    Window.hint(CONTEXT_VERSION_MINOR, 2);
    Window.hint(OPENGL_PROFILE, OPENGL_CORE_PROFILE);
    Window.hint(OPENGL_FORWARD_COMPAT, true);
    Window.hint(RESIZABLE, true);
    Window.hint(SAMPLES, 4);

    const size = (this.#session && this.settings.window) || [1280, 900];
    this.window = context.current = new Window(...size, `qjs-debugger — ${this.dbg.program ?? '(no program)'}`);

    const { width, height } = this.window.size;
    this.width = width;
    this.height = height;

    this.vg = CreateGL3(ANTIALIAS | STENCIL_STROKES);

    this.font = loadFont(this.vg);
    if(!this.font) this.dbg.print('gui: no usable font found (~/.fonts/MiscFixedSC613.ttf)');

    this.cursors = {};
    try {
      for(const [name, shape] of Object.entries(CURSOR_SHAPES)) this.cursors[name] = createStandardCursor(shape);
    } catch(e) {}
    this.#cursorShape = 'arrow';

    this.treeW = this.treeTarget();
    this.layout();
    this.#bindInput();
  }

  #cursorShape = 'arrow';

  #setCursorShape(name) {
    if(name == this.#cursorShape || this.cursors[name] == undefined) return;
    this.#cursorShape = name;
    this.window.setCursor(this.cursors[name]);
  }

  /** Pick the pointer shape from what is under the mouse. */
  #updateCursor() {
    const { x, y } = this.mouse;
    const { content, panes } = this;
    let shape = 'arrow';

    if(this.paneDrag) shape = this.paneDrag == 'src' || this.paneDrag == 'tree' ? 'hresize' : 'vresize';
    else if(this.scrollDrag) shape = 'hand';
    else if(this.scrollTarget(x, y)) shape = 'hand';
    else if(this.paneBorderAt(x, y)) shape = ['src', 'tree'].includes(this.paneBorderAt(x, y)) ? 'hresize' : 'vresize';
    else if(this.treeToggleHit(x, y) || this.treeModeHit(x, y) || this.outlineKindHit(x, y)) shape = 'hand';
    else if(content.outline && contains(content.outline, x, y)) shape = this.outline.rowAt(x, y) ? 'hand' : 'arrow';
    else if(content.tree && contains(content.tree, x, y)) shape = this.tree.rowAt(content.tree, x, y) ? 'hand' : 'arrow';
    else if(contains(panes.toolbar, x, y)) shape = toolbar.hit(this, panes.toolbar, x, y) ? 'hand' : 'arrow';
    else if(content.source && contains(content.source, x, y)) shape = this.source.tabAt(x, y) || this.source.gutterHit(x, y) != null ? 'hand' : 'ibeam';
    else if(content.vars && contains(this.filterRect(), x, y)) shape = 'ibeam';
    else if(contains(panes.console, x, y) && this.consoleHeader().some(r => contains(r, x, y))) shape = 'hand';
    else if(this.stackHeader().some(r => contains(r, x, y)) || (content.breakpoints && this.breakpointsPane.rowAt(this, x, y))) shape = 'hand';
    else if(content.stack && contains(content.stack, x, y)) shape = this.stack.rowAt(this, content.stack, x, y) >= 0 ? 'hand' : 'arrow';
    else if(content.vars && contains(content.vars, x, y)) {
      const row = this.varsPane.rowAt(content.vars, x, y);
      shape = row?.ref > 0 || row?.kind == 'section' ? 'hand' : 'arrow';
    }
    else if(content.watches && contains(content.watches, x, y)) {
      if(contains(this.watches.inputRect(content.watches), x, y)) shape = 'ibeam';
      else shape = this.watches.rowAt(content.watches, x, y) ? 'hand' : 'arrow';
    } else if(content.consoleInput && contains(content.consoleInput, x, y)) shape = 'ibeam';

    this.#setCursorShape(shape);
  }

  #bindInput() {
    const app = this;

    Object.assign(this.window, {
      handleSize(w, h) {
        app.width = w;
        app.height = h;
        app.layout();
      },

      handleCursorPos(x, y) {
        app.mouse = { x, y };

        if(app.scrollDrag) {
          const { target, rect } = app.scrollDrag;
          const { total, visible } = target.scrollInfo;
          target.setScrollOffset(scrollbarOffset(rect, y, total, visible));
        } else if(app.paneDrag) {
          app.#dragBorder(x, y);
        }
      },

      handleMouseButton(button, action) {
        if(button == MB_RIGHT && action == PRESS) return app.openMenu();
        if(button != MB_LEFT) return;

        if(action != PRESS) {
          app.scrollDrag = null;
          app.paneDrag = null;
          return;
        }

        const { x, y } = app.mouse;
        const { content } = app;

        if(app.menu.open) return app.menu.click(x, y);
        if(!contains(app.panes.tree, x, y)) app.releaseList();

        /* scrollbar press: jump there and start dragging the thumb */
        const scroll = app.scrollTarget(x, y);
        if(scroll) {
          const { total, visible } = scroll.target.scrollInfo;
          scroll.target.setScrollOffset(scrollbarOffset(scroll.rect, y, total, visible));
          app.scrollDrag = scroll;
          return;
        }

        /* pane borders: start resizing */
        const border = app.paneBorderAt(x, y);
        if(border) {
          app.paneDrag = border;
          return;
        }

        if(contains(app.panes.toolbar, x, y)) {
          const id = toolbar.hit(app, app.panes.toolbar, x, y);
          if(id) app.command(id);
        } else if(app.treeToggleHit(x, y)) {
          app.toggleTree();
        } else if(app.treeModeHit(x, y)) {
          const hit = app.treeModeHit(x, y);
          if(hit == 'sort') app.tree.sorted = !app.tree.sorted;
          else if(hit == 'outline') app.toggleOutline();
          else app.setTreeMode(app.tree.mode == 'imports' ? 'all' : 'imports');
        } else if(app.outlineKindHit(x, y)) {
          app.toggleOutlineKind(app.outlineKindHit(x, y));
        } else if(content.outline && contains(content.outline, x, y)) {
          app.focusList(app.outlineType);
          app.pickSymbol(app.outline.rowAt(x, y));
        } else if(content.tree && contains(content.tree, x, y)) {
          const row = app.tree.rowAt(content.tree, x, y);
          /* the filter line: open it, or leave it as it is being edited */
          if(!app.tree.typed && (app.tree.editing || app.tree.filter) && y < app.tree.listRect.y) return app.tree.editing || app.tree.editFilter(app);

          app.focusList(app.treeType);
          app.pickTreeRow(row);
        } else if(app.search.open && contains(app.panes.source, x, y)) {
          const i = app.search.rowAt(x, y);
          if(i >= 0) app.search.jump(app, i);
        } else if(content.source && contains(content.source, x, y)) {
          const tab = app.source.tabAt(x, y);
          if(tab) return app.source.show(tab, app.dbg.stack[app.dbg.currentFrame]?.filename == tab ? app.dbg.stack[app.dbg.currentFrame].line : 0);
          const line = app.source.gutterHit(x, y);
          if(line != null && app.source.file) app.dbg.toggleBreakpoint(app.source.file, line, { trace: app.shiftHeld() });
        } else if(app.stackHeader().some(r => contains(r, x, y))) {
          app.stackTab = app.stackHeader().find(r => contains(r, x, y)).id;
        } else if(content.breakpoints && contains(content.breakpoints, x, y)) {
          app.pickBreakpoint(app.breakpointsPane.rowAt(app, x, y));
        } else if(content.stack && contains(content.stack, x, y)) {
          app.selectFrame(app.stack.rowAt(app, content.stack, x, y));
        } else if(contains(app.filterRect(), x, y)) {
          app.focusedInput = app.varFilter;
        } else if(content.vars && contains(content.vars, x, y)) {
          const row = app.varsPane.rowAt(content.vars, x, y);
          if(row?.kind == 'section') app.toggleSection(row.section);
          else app.pickVar(row);
        } else if(content.watches && contains(content.watches, x, y)) {
          if(contains(app.watches.inputRect(content.watches), x, y)) {
            app.focusedInput = app.watchInput;
          } else {
            const row = app.watches.rowAt(content.watches, x, y);
            if(row?.remove) app.removeWatch(row.num);
          }
        } else if(content.console && contains(app.panes.console, x, y)) {
          const hit = app.consoleHeader().find(r => contains(r, x, y));
          if(hit?.id == 'clear') app.consoleViews[0].clear();
          else if(hit) app.selectConsoleTab(hit.id);
          else app.focusedInput = app.consoleViews[1];
        }
      },

      handleScroll(dx, dy) {
        app.menu.close();
        const { x, y } = app.mouse;
        
        /* Check if Ctrl is held down during the scroll event */
        /* Note: if your glfw bindings pass mods or you track state, check it here. 
           If GLFW scroll callback provides modifiers, use them. Otherwise, 
           track app.ctrlPressed via handleKey. */
        if(app.ctrlHeld()) {
          changeFontSize(app.vg, Math.sign(dy)); /* wheel up: larger */
          app.layout(); /* pane bounds depend on metrics.rowH */
          return;
        }

        const lines = -Math.sign(dy) * SCROLL_LINES;

        /* sideways: a horizontal wheel, or shift and the wheel */
        if(contains(app.panes.source, x, y) && !app.search.open && (dx || app.shiftHeld())) return app.source.scrollColumns(-Math.sign(dx || dy) * SCROLL_LINES * 2);

        if(app.content.outline && contains(app.content.outline, x, y)) app.outline.scrollBy(lines);
        else if(contains(app.panes.tree, x, y)) app.tree.scrollBy(lines);
        else if(contains(app.panes.source, x, y)) (app.search.open ? app.search : app.source).scrollBy(lines);
        else if(contains(app.panes.vars, x, y)) app.varsPane.scrollBy(lines);
        else if(contains(app.panes.stack, x, y)) (app.stackTab == 'stack' ? app.stack : app.breakpointsPane).scrollBy(lines);
        else if(contains(app.panes.watches, x, y)) app.watches.scrollBy(lines);
        else if(contains(app.panes.console, x, y)) app.consoleViews[0].scrollBy(-lines);
      },

      handleKey(key, scancode, action, mods) {
        // Track Ctrl modifier state globally for shortcuts
        /* the mods of a Ctrl release event still contain Ctrl, so track the keys themselves */
        if(key == KEY_LEFT_CONTROL || key == KEY_RIGHT_CONTROL) app.ctrlPressed = action != RELEASE;

        if(action != PRESS && action != REPEAT) return;

        /* a release can get lost (the browser changes tabs); AltGr is Ctrl+Alt */
        app.ctrlPressed = !!(mods & MOD_CONTROL) && !(mods & MOD_ALT);

        if(key == KEY_ESCAPE && app.menu.open) app.menu.close();
        else if(key == KEY_ESCAPE && app.typing) app.focusedInput.text ? app.focusedInput.set('') : app.releaseList();
        else if(key == KEY_ESCAPE && app.focusedInput == app.tree.filterInput) app.tree.cancelFilter(app);
        else if(key == 70 /* F */ && mods & MOD_CONTROL) app.search.show(app);
        else if(app.search.open && app.focusedInput == app.search.input && app.search.handleKey(app, key)) return;
        else if(key == KEY_ESCAPE && app.focusedInput == app.varFilter) {
          app.varFilter.text = '';
          app.varFilter.cursor = 0;
          app.focusedInput = app.consoleViews[1];
        } else if(key == KEY_ESCAPE) app.running = app.embedded;
        else if(key == KEY_F5) app.command(mods & MOD_SHIFT ? 'kill' : 'continue');
        else if(key == 295 /* F6 */) app.command('pause');
        else if(app.search.open && (key == 298 || (key == KEY_F10 && mods & MOD_CONTROL))) return; /* the source is covered */
        else if(key == 298 /* F9 */) {
          const line = app.#keyLine();
          if(line != null && app.source.file) app.dbg.toggleBreakpoint(app.source.file, line);
        } else if(key == KEY_F10 && mods & MOD_CONTROL) {
          const line = app.#keyLine();
          if(line != null && app.source.file && !app.dbg.busy) app.runTo(app.source.file, line);
        }
        else if(key == 301 /* F12 */) app.command('finish');
        else if(key == KEY_F10) app.command('next');
        else if(key == KEY_F11) app.command(mods & MOD_SHIFT ? 'finish' : 'step');
        else if(key == 82 /* R */ && mods & MOD_CONTROL) app.command(mods & MOD_SHIFT ? 'start' : 'run');
        else if(key == 66 /* B */ && mods & MOD_CONTROL) app.toggleTree();
        else app.focusedInput.handleKey(app, key);
      },

      handleChar(codepoint) {
        app.focusedInput.handleChar(codepoint);
      },
    });
  }

  /** Ctrl state for events that carry no mods (scroll): polled, falling back to the tracked keys */
  /** framebuffer pixels per window unit (2 on HiDPI), so nanovg rasterizes glyphs at device resolution */
  pixelRatio() {
    try {
      return this.window.framebufferSize.width / this.window.size.width || 1;
    } catch(e) {
      return 1;
    }
  }

  /** Shift state of a mouse click (the callback carries no mods) */
  shiftHeld() {
    try {
      return this.window.getKey(340 /* left shift */) == PRESS || this.window.getKey(344 /* right shift */) == PRESS;
    } catch(e) {
      return false;
    }
  }

  ctrlHeld() {
    try {
      return this.window.getKey(KEY_LEFT_CONTROL) == PRESS || this.window.getKey(KEY_RIGHT_CONTROL) == PRESS;
    } catch(e) {
      return !!this.ctrlPressed;
    }
  }

  layout() {
    const { toolbarH } = metrics;
    const w = this.width;
    const consoleH = Math.round(this.height * this.splits.console);
    const midY = toolbarH;
    const midH = this.height - toolbarH - consoleH;
    const treeW = Math.round(this.treeW);
    const rest = w - treeW;
    const srcW = Math.floor(rest * this.splits.src);
    const stackH = Math.floor(midH * this.splits.stack);
    const varsH = Math.floor(midH * this.splits.vars);

    this.panes = {
      toolbar: { x: 0, y: 0, w, h: toolbarH },
      tree: { x: 0, y: midY, w: treeW, h: midH },
      source: { x: treeW, y: midY, w: srcW, h: midH },
      stack: { x: treeW + srcW, y: midY, w: rest - srcW, h: stackH },
      vars: { x: treeW + srcW, y: midY + stackH, w: rest - srcW, h: varsH },
      watches: { x: treeW + srcW, y: midY + stackH + varsH, w: rest - srcW, h: midH - stackH - varsH },
      console: { x: 0, y: midY + midH, w, h: consoleH },
    };
  }

  /** right click: context menus of the panes */
  openMenu() {
    const { x, y } = this.mouse;
    const rect = this.content.tree;

    this.menu.close();
    if(this.content.breakpoints && contains(this.content.breakpoints, x, y)) return this.#openBreakpointsMenu(x, y);
    if(!this.search.open && this.content.source && contains(this.content.source, x, y)) return this.#openSourceMenu(x, y);
    if(this.content.outline && contains(this.content.outline, x, y)) return this.#openOutlineMenu(x, y);
    if(!rect || !contains(rect, x, y)) return this.#openCopyMenu(x, y);

    const { tree } = this;
    const row = tree.rowAt(rect, x, y);
    /* the branch under the pointer, else the one of the file in the source pane */
    const file = row?.path ?? (this.source.file ? resolve(this.source.file) : null);
    const branch = row?.dir ? row.path : file ? dirname(file) : tree.root;
    const dirs = !tree.pattern && !tree.chained; /* those views are fully open */

    this.menu.show(
      x,
      y,
      [
        { label: 'Expand current branch', enabled: dirs, action: () => (tree.reveal(branch), tree.expandBranch(tree.mode == 'imports' || branch.startsWith(tree.root) ? branch : tree.root)) },
        { label: 'Expand all', enabled: dirs, action: () => tree.expandAll() },
        { label: 'Collapse all', enabled: dirs, action: () => tree.collapseAll() },
        { label: 'Set filter pattern...', enabled: !this.content.outline, action: () => (this.releaseList(), tree.editFilter(this)) },
        { label: tree.showIgnored ? 'Hide ignored files' : 'Show ignored files', enabled: tree.mode == 'all', action: () => tree.toggleIgnored() },
      ],
      this.width,
      this.height,
    );
  }

  /** run a command for a click: its output goes to the console */
  run(line) {
    this.dbg.execute(line)?.catch(err => this.dbg.print(`${err?.message ?? err}`));
  }

  /** put `line` into the command line, to be completed and entered */
  prefill(line) {
    this.consoleTab = 'console';
    this.focusedInput = this.cmdline;
    this.cmdline.text = line;
    this.cmdline.cursor = line.length;
  }

  /** a click into the breakpoints list */
  pickBreakpoint(hit) {
    if(!hit) return;
    if(hit.exceptions) return this.run(this.dbg.stopOnException ? 'catch off' : 'catch throw');

    const { bp, part } = hit;
    if(part == 'box') this.run(`${bp.disabled ? 'enable' : 'disable'} ${bp.num}`);
    else if(part == 'remove') this.run(`delete ${bp.num}`);
    else this.source.show(bp.file, bp.line, { mark: bp.line });
  }

  #breakpointItems(bp) {
    return [
      { label: `${bp.disabled ? 'Enable' : 'Disable'} breakpoint ${bp.num}`, action: () => this.run(`${bp.disabled ? 'enable' : 'disable'} ${bp.num}`) },
      { label: 'Edit condition...', action: () => this.prefill(`condition ${bp.num} ${bp.condition ?? ''}`) },
      { label: 'Set ignore count...', action: () => this.prefill(`ignore ${bp.num} `) },
    ];
  }

  #openBreakpointsMenu(x, y) {
    const bp = this.breakpointsPane.rowAt(this, x, y)?.bp;
    const any = this.dbg.breakpoints.length > 0;

    this.menu.show(
      x,
      y,
      [
        ...(bp ? [...this.#breakpointItems(bp), { label: 'Delete breakpoint', action: () => this.run(`delete ${bp.num}`) }] : []),
        { label: 'Enable all', enabled: any, action: () => this.run('enable') },
        { label: 'Disable all', enabled: any, action: () => this.run('disable') },
        { label: 'Delete all', enabled: any, action: () => this.run(`delete ${this.dbg.breakpoints.map(b => b.num).join(' ')}`) },
      ],
      this.width,
      this.height,
    );
  }

  /** the source line a key acts on: under the pointer, else marked, else the stop line */
  #keyLine() {
    const { source, dbg } = this;
    const f = dbg.stack[dbg.currentFrame];

    return source.lineAt(this.mouse.x, this.mouse.y) ?? source.mark ?? (f?.filename == source.file ? f.line : null);
  }

  /** put `text` on the clipboard */
  copy(text) {
    this.window.setClipboardString(text);
  }

  /* [label, text] pairs as menu items, without the ones that have no text */
  #copyItems(pairs) {
    return pairs.filter(([, text]) => text !== undefined && text !== '').map(([label, text]) => ({ label, action: () => this.copy(String(text)) }));
  }

  /* the canvas has no text selection: the other panes offer what to copy */
  #openCopyMenu(x, y) {
    const { content, dbg } = this;
    const inside = pane => content[pane] && contains(content[pane], x, y);
    let items = [];

    if(inside('console')) {
      const [log] = this.consoleViews;
      items = this.#copyItems([
        ['Copy line', log.lineAt(content.console, y)],
        ['Copy all', log.text],
      ]);
    } else if(inside('stack')) {
      const f = dbg.stack[this.stack.rowAt(this, content.stack, x, y)];
      const frame = (f, i) => `#${f.id ?? i}  ${f.name ?? '??'} () at ${f.filename ?? '??'}:${f.line ?? '?'}`;
      items = this.#copyItems([
        ['Copy frame', f && frame(f, dbg.stack.indexOf(f))],
        ['Copy backtrace', dbg.stack.map(frame).join('\n')],
      ]);
    } else if(inside('vars')) {
      const row = this.varsPane.rowAt(content.vars, x, y);
      if(row?.kind == 'var')
        items = [
          ...(row.expr
            ? [
                { label: 'Set value...', enabled: row.expr != 'this', action: () => this.editVar(row) },
                { label: `Add watch '${row.expr}'`, action: () => this.addWatch(row.expr) },
              ]
            : []),
          ...this.#copyItems([
            ['Copy value', row.value],
            ['Copy name', row.label],
          ]),
        ];
    } else if(inside('watches')) {
      const row = this.watches.rowAt(content.watches, x, y);
      const shown = row && this.displayValues.find(d => d.num == row.num);
      items = this.#copyItems([['Copy value', shown?.value]]);
    }

    if(items.length) this.menu.show(x, y, items, this.width, this.height);
  }

  /** outline row menu: breakpoints on functions */
  #openOutlineMenu(x, y) {
    const { dbg, source } = this;
    const symbol = this.outline.rowAt(x, y);
    if(symbol?.kind != 'function') return;

    const { file } = source;
    const set = dbg.breakpoints.find(b => b.file == file && (b.line == symbol.bodyLine || b.line == symbol.line));
    const line = set?.line ?? symbol.bodyLine;

    this.menu.show(x, y, [{ label: `${set ? 'Remove' : 'Add'} breakpoint`, action: () => dbg.toggleBreakpoint(file, line) }], this.width, this.height);
  }

  /** source view menu; an identifier near the pointer is described on top */
  #openSourceMenu(x, y) {
    const { dbg, source } = this;
    const line = source.lineAt(x, y);
    if(line == null) return;

    const { file } = source;
    const near = source.wordNear(x, y);
    const word = near && !KEYWORDS.test(near.expr) ? near : null;
    const set = dbg.breakpoints.find(b => b.file == file && b.line == line);
    const info = word ? { label: word.expr, info: true } : null;
    const items = [
      ...(info ? [info] : []),
      { label: 'Run to here...', enabled: !dbg.busy && (!!dbg.child || !dbg.unsupported?.has('run')), action: () => this.runTo(file, line) },
      { label: word ? `Add watch '${word.expr}'` : 'Add watch...', action: () => (word ? this.addWatch(word.expr) : (this.focusedInput = this.watchInput)) },
      { label: `${set ? 'Remove' : 'Add'} breakpoint`, action: () => dbg.toggleBreakpoint(file, line) },
      ...(set ? this.#breakpointItems(set) : [{ label: 'Add conditional breakpoint...', action: () => this.prefill(`break ${file}:${line} if `) }]),
      ...this.#copyItems([
        ['Copy identifier', word?.expr],
        ['Copy line', source.lines?.[line - 1]],
      ]),
    ];

    this.menu.show(x, y, items, this.width, this.height);

    if(!info || !dbg.session || dbg.busy || !dbg.stack.length) return;

    dbg.session
      .evaluate(word.expr, dbg.stack[dbg.currentFrame]?.id ?? 0)
      .then(body => {
        if(this.menu.items != items) return;
        const value = String(body?.result ?? body?.value ?? '').replace(/\s+/g, ' ');
        const short = value.length > 60 ? value.slice(0, 57) + '...' : value;
        info.label = /^ReferenceError:/.test(value) ? `${word.expr}: not defined in this frame` : `${word.expr}${body?.type ? `: ${body.type}` : ''} = ${short}`;
        this.menu.place();
      })
      .catch(() => {});
  }

  /** run until file:line, starting the program when it is not running */
  runTo(file, line) {
    this.dbg.execute(`advance ${file}:${line}`).catch(err => this.dbg.print(`${err?.message ?? err}`));
  }

  /* what the title bar button under the pointer does */
  #buttonTip() {
    const { x, y } = this.mouse;
    const rects = [
      ...(this.treeOpen && this.content.tree ? this.tree.headerRects(this.vg, this.panes.tree) : []),
      ...(this.content.outline ? this.outline.headerRects(this.vg, this.panes.outline) : []),
    ];
    return rects.find(r => contains(r, x, y))?.tip ?? null;
  }

  /** Switch the tree between 'all' files and the files reachable by 'imports'. */
  setTreeMode(mode) {
    if(mode == 'imports') this.tree.setImports(this.dbg.sourceFiles());
    this.tree.mode = mode;
  }

  toggleOutline() {
    /* the outline view has no filter line: do not leave the keyboard in it */
    if(this.tree.editing) this.tree.cancelFilter(this);
    this.releaseList();
    this.tree.outline = !this.tree.outline;
    this.#saveOutline();
  }

  toggleOutlineKind(kind) {
    this.outline.kinds[kind] = !this.outline.kinds[kind];
    this.#saveOutline();
  }

  #saveOutline() {
    saveSettings((this.settings = Object.assign(loadSettings(), { outline: this.tree.outline, kinds: this.outline.kinds })));
  }

  /** the outline kind whose title bar toggle is under (x, y), or null */
  outlineKindHit(x, y) {
    if(!this.content.outline) return null;
    return this.outline.headerRects(this.vg, this.panes.outline).find(r => contains(r, x, y))?.kind ?? null;
  }

  /** the tree title bar button under (x, y): 'sort', 'imports', 'outline' or null */
  treeModeHit(x, y) {
    if(!this.treeOpen) return null;
    const hit = this.tree.headerRects(this.vg, this.panes.tree).find(r => contains(r, x, y));
    return hit && hit.id != 'hide' ? hit.id : null;
  }

  /** Width the tree pane is heading for: its split fraction when open, the strip when retracted. */
  treeTarget() {
    return this.treeOpen ? Math.round(Math.max(MIN_TREE_W, Math.min(this.width * 0.5, this.width * this.splits.tree))) : STRIP_W;
  }

  toggleTree() {
    this.releaseList();
    this.treeOpen = !this.treeOpen;
  }

  /** The chevron in the tree title bar, or anywhere on the retracted strip. */
  treeToggleHit(x, y) {
    const t = this.panes.tree;
    if(!this.treeOpen) return contains(t, x, y);
    return contains(this.tree.headerRects(this.vg, t)[0], x, y);
  }

  /** Draggable pane border under (x, y): 'tree' | 'src' | 'console' | 'stack' | 'vars' | null. */
  paneBorderAt(x, y) {
    const { tree, source, stack, vars, console: con } = this.panes;
    const near = (v, target) => Math.abs(v - target) <= BORDER_GRAB;
    const right = source.x + source.w;

    if(this.treeOpen && y >= tree.y && y < con.y && near(x, tree.w)) return 'tree';
    if(x >= right && y < con.y && near(y, stack.y + stack.h)) return 'stack';
    if(x >= right && y < con.y && near(y, vars.y + vars.h)) return 'vars';
    if(y >= source.y && y < con.y && near(x, right)) return 'src';
    if(near(y, con.y)) return 'console';
    return null;
  }

  /** Move the border held in paneDrag to the pointer, with minimum pane sizes. */
  #dragBorder(x, y) {
    const { toolbarH } = metrics;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const midH = this.height - toolbarH - Math.round(this.height * this.splits.console);

    switch (this.paneDrag) {
      case 'tree':
        this.splits.tree = clamp(x / this.width, MIN_TREE_W / this.width, 0.5);
        this.treeW = this.treeTarget();
        break;
      case 'src':
        this.splits.src = clamp((x - this.treeW) / (this.width - this.treeW), 0.15, 0.85);
        break;
      case 'console':
        this.splits.console = clamp((this.height - y) / this.height, 0.06, 0.6);
        break;
      case 'stack':
        this.splits.stack = clamp((y - toolbarH) / midH, 0.08, 0.92 - this.splits.vars);
        break;
      case 'vars':
        this.splits.vars = clamp((y - toolbarH) / midH - this.splits.stack, 0.08, 0.92 - this.splits.stack);
        break;
    }

    this.layout();
  }

  render() {
    const { vg, panes } = this;

    vg.BeginFrame(this.width, this.height, this.pixelRatio());
    this.fullText = null; /* the panes set it again */

    fillRect(vg, 0, 0, this.width, this.height, colors.bg);

    toolbar.draw(this, panes.toolbar);
    this.#drawTree();

    const src = panes.source;
    this.content.source = { x: src.x + 1, y: src.y, w: src.w - 2, h: src.h };
    this.source.draw(this, this.content.source);
    const stackContent = panel(vg, panes.stack, '');
    this.#drawTabs(this.stackHeader(), this.stackTab);
    this.content.stack = this.stackTab == 'stack' ? stackContent : null;
    this.content.breakpoints = this.stackTab == 'breakpoints' ? stackContent : null;
    (this.stackTab == 'stack' ? this.stack : this.breakpointsPane).draw(this, stackContent);
    this.content.vars = panel(vg, panes.vars, 'Variables');
    this.varsPane.filter = this.varFilter.text;
    this.varsPane.draw(this, this.content.vars);
    this.varFilter.draw(vg, this.filterRect(), this.focusedInput == this.varFilter);
    if(this.search.open) this.search.draw(this, panes.source);
    this.watches.draw(this, (this.content.watches = panel(vg, panes.watches, 'Watches')));

    /* console: scrollback above, its input line on the bottom row */
    const consoleContent = panel(vg, panes.console, '');
    const inputH = INPUT_H();
    const [log, input] = this.consoleViews;
    this.#drawTabs(this.consoleHeader(), this.consoleTab);
    this.content.console = { ...consoleContent, h: consoleContent.h - inputH };
    log.draw(vg, this.content.console);
    this.content.consoleInput = { x: consoleContent.x, y: consoleContent.y + consoleContent.h - inputH, w: consoleContent.w, h: inputH };
    input.draw(vg, this.content.consoleInput, this.focusedInput == input);

    this.#drawTooltip();
    this.menu.draw(vg, this.mouse);

    vg.EndFrame();
  }

  /** Tree pane: a titled panel, or the narrow strip once retracted. */
  #drawTree() {
    const { vg } = this;
    const t = this.panes.tree;
    const { charW, pad } = metrics;

    /* the keyboard went elsewhere: nothing stays filtered */
    for(const f of [this.treeType, this.outlineType]) if(f.text && this.focusedInput != f) f.set('');

    this.content.outline = null;
    if(t.w <= 0) return (this.content.tree = null);

    vg.Save();
    vg.IntersectScissor(t.x, t.y, t.w, t.h);

    if(this.treeOpen || t.w > STRIP_W + 8) {
      /* a narrow pane has no room for the title beside the header's controls */
      const room = Math.min(...this.tree.headerRects(vg, t).map(r => r.x)) - t.x;
      const [files, below] = this.#splitTree(t);
      this.content.tree = panel(vg, files, room > textWidth(vg, 'Files') + 16 ? 'Files' : '');
      this.tree.drawHeader(this, files);
      this.tree.draw(this, this.content.tree);
      if(this.focusedInput == this.treeType) strokeRect(vg, files.x, files.y, files.w, files.h, colors.accent);
      if(below) this.#drawOutline((this.panes.outline = below));
    } else {
      this.content.tree = null;
      fillRect(vg, t.x, t.y, t.w, t.h, colors.sidebar);
      strokeRect(vg, t.x, t.y, t.w, t.h, colors.border);
      text(vg, t.x + Math.floor((t.w - charW) / 2), t.y + pad, '›', colors.titleFg);
    }

    vg.Restore();
  }

  /* the files box and, in the outline view, the box below it */
  #splitTree(t) {
    const { rowH, titleH, pad } = metrics;

    this.tree.current = this.source.file;
    this.tree.focused = this.focusedInput == this.treeType;
    this.outline.focused = this.focusedInput == this.outlineType;
    if(!this.tree.outline || !this.tree.current) return [t, null];

    /* just the rows of the file and its directories (or of the matches and
       the filter line), at most half the pane */
    const line = this.tree.typed ? rowH + 8 : 0;
    const h = Math.min(Math.floor(t.h / 2), titleH + line + this.tree.rows().length * metrics.listRowH + 2 * pad);
    return [
      { ...t, h },
      { ...t, y: t.y + h, h: t.h - h },
    ];
  }

  #drawOutline(rect) {
    const { vg } = this;
    const room = Math.min(...this.outline.headerRects(vg, rect).map(r => r.x)) - rect.x;

    this.content.outline = panel(vg, rect, room > textWidth(vg, 'Outline') + 16 ? 'Outline' : '');
    this.outline.drawHeader(this, rect);
    this.outline.draw(this, this.content.outline);
    if(this.focusedInput == this.outlineType) strokeRect(vg, rect.x, rect.y, rect.w, rect.h, colors.accent);
  }

  #drawTooltip() {
    const button = this.menu.open ? null : this.#buttonTip();
    const tip = this.menu.open ? null : (button ?? this.tooltip?.text ?? this.fullText);
    if(!tip) return;

    const { vg, mouse } = this;
    const { rowH, pad, charW } = metrics;

    const str = tip.length > 160 ? tip.slice(0, 157) + '...' : tip;
    /* a button's name in the UI font, a value in the code font */
    const w = (button ? textWidth(vg, str) : Math.ceil(str.length * charW)) + 2 * pad;
    const h = rowH + 2 * pad;
    const x = Math.max(0, Math.min(this.width - w, mouse.x + 12));
    const y = Math.max(0, Math.min(this.height - h, mouse.y + 16));

    fillRect(vg, x, y, w, h, colors.titleBg);
    strokeRect(vg, x, y, w, h, colors.border);
    if(button) label(vg, x + pad, y + pad, str, colors.text);
    else text(vg, x + pad, y + pad, str, colors.text);
  }

  /** Ease the tree width toward its target; snaps once within a pixel. */
  #stepTreeAnimation() {
    const goal = this.treeTarget();
    this.animating = this.treeW != goal;
    if(!this.animating) return;

    this.treeW = Math.abs(goal - this.treeW) < 1 ? goal : this.treeW + (goal - this.treeW) * 0.4;
    this.layout();
  }

  start() {
    this.tick();
  }

  tick() {
    if(!this.running || this.window.shouldClose) return this.shutdown();
    if(Date.now() - this.#savedAt > SAVE_MS) this.saveSession();

    poll();
    this.#stepTreeAnimation();
    this.#updateHover();
    this.#updateCursor();
    this.render();
    this.window.swapBuffers();

    setTimeout(() => this.tick(), FRAME_MS);
  }

  #session = null; /* the program whose breakpoints and watches are kept */
  #saved = '';
  #savedAt = 0;

  /**
   * Bring back the breakpoints and watches of this program and the pane
   * sizes, and keep them from now on. Only the native window does: in a
   * browser the server owns the model.
   */
  restoreSession() {
    const { dbg, settings } = this;
    if(!dbg.program || dbg.external) return;

    this.#session = resolve(dbg.program);
    Object.assign(this.splits, settings.splits);

    const { breakpoints = [], watches = [] } = settings.sessions?.[this.#session] ?? {};

    for(const b of breakpoints) {
      if(b.file && !exists(b.file)) continue;

      const spec = b.spec ?? `${dbg.engineName(b.file)}:${b.line}`;
      const bp = dbg.break(spec, { condition: b.condition, trace: b.trace, text: b.text });
      if(!bp) continue;

      if(b.ignore) dbg.cmdIgnore(`${bp.num} ${b.ignore}`);
      if(b.disabled) dbg.setEnabled([bp.num], false);
    }
    for(const expr of watches) dbg.cmdDisplay(expr);
  }

  /** store what restoreSession() brings back, when it has changed */
  saveSession() {
    this.#savedAt = Date.now();
    if(!this.#session) return;

    const session = {
      /* a function name follows the code when it moves, a line number cannot */
      breakpoints: this.dbg.breakpoints
        .filter(b => !b.temp)
        .map(b => ({ ...(/:|^\d+$/.test(b.spec) ? { file: resolve(b.file), line: b.line } : { spec: b.spec }), condition: b.condition, trace: b.trace, text: b.text, ignore: b.ignore, disabled: b.disabled })),
      watches: this.dbg.displays.map(d => d.expr),
    };
    const state = { splits: this.splits, window: [this.width, this.height], session };
    const json = JSON.stringify(state);
    if(json == this.#saved) return;

    this.#saved = json;
    /* read again: another window may have stored its program meanwhile */
    const settings = (this.settings = loadSettings());
    Object.assign(settings, { splits: state.splits, window: state.window });
    settings.sessions = { ...settings.sessions, [this.#session]: session };
    saveSettings(settings);
  }

  shutdown() {
    this.saveSession();
    if(this.dbg.child) this.dbg.cmdKill();
    DeleteGL3(this.vg);
    this.window.destroy();
    exit(0);
  }
}

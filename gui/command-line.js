/**
 * gui/command-line.js — single-line gdb command input at the bottom of
 * the console pane. Submits through app.submitCommand() (the same
 * command interpreter as the REPL) and completes via
 * dbg.getCompletions(), so break/print/display completion works here
 * too.
 */

import { colors, FONT_SIZE, metrics, syntax } from './theme.js';
import { fillRect, roundRect, text } from './widgets.js';

const HISTORY_MAX = 1000; /* the REPL's limit */

export class CommandLine {
  text = '';
  cursor = 0;
  #history = [];
  #hIndex = 0;
  #saved = '';
  #killed = '';
  onHistory = null; /* (line) => {} — for a history kept across sessions */

  /** Reusable input: the console prompt by default, custom submit/complete for other panes. */
  constructor({ prompt = '(qjs-dbg) ', onSubmit, complete, boxed = false, placeholder = '' } = {}) {
    this.placeholder = placeholder; /* shown while empty */
    this.boxed = boxed; /* draw as an inset light edit box */
    this.prompt = prompt;
    this.onSubmit = onSubmit ?? ((app, line) => app.submitCommand(line));
    this.complete = complete ?? ((app, text, cursor) => app.dbg.getCompletions(text, cursor));
  }

  #set(text, cursor = text.length) {
    this.text = text;
    this.cursor = cursor;
  }

  insert(str) {
    this.#set(this.text.slice(0, this.cursor) + str + this.text.slice(this.cursor), this.cursor + str.length);
  }

  setHistory(lines) {
    this.#history = lines.slice(-HISTORY_MAX);
    this.#hIndex = this.#history.length;
  }

  /* step to history entry `i`; the unfinished line is kept below the last one */
  #recall(i, cursor) {
    if(this.#hIndex == this.#history.length) this.#saved = this.text;
    this.#hIndex = i;
    this.#set(i == this.#history.length ? this.#saved : this.#history[i], cursor);
  }

  /* the next entry in direction `dir` that begins with what is left of the cursor */
  #search(dir) {
    const prefix = this.text.slice(0, this.cursor);

    for(let i = this.#hIndex + dir; i >= 0 && i < this.#history.length; i += dir) if(this.#history[i].startsWith(prefix)) return this.#recall(i, this.cursor);
  }

  /* the column a word step from the cursor ends on */
  #word(dir) {
    const [part, re] = dir < 0 ? [this.text.slice(0, this.cursor), /[\w$]*[^\w$]*$/] : [this.text.slice(this.cursor), /^[^\w$]*[\w$]*/];
    return this.cursor + dir * part.match(re)[0].length;
  }

  #kill(from, to) {
    this.#killed = this.text.slice(from, to);
    this.#set(this.text.slice(0, from) + this.text.slice(to), from);
  }

  /* the terminal REPL's control keys; glfw sends no character for these */
  #control(key) {
    const { KEYS } = CommandLine;
    const plain = { A: KEYS.HOME, E: KEYS.END, B: KEYS.LEFT, F: KEYS.RIGHT, D: KEYS.DELETE, H: KEYS.BACKSPACE, P: KEYS.UP, N: KEYS.DOWN }[String.fromCharCode(key)];

    if(plain) return plain;
    if(key == KEYS.LEFT) this.cursor = this.#word(-1);
    else if(key == KEYS.RIGHT) this.cursor = this.#word(1);
    else if(key == 75 /* K */) this.#kill(this.cursor, this.text.length);
    else if(key == 85 /* U */) this.#kill(0, this.text.length);
    else if(key == 87 /* W */) this.#kill(this.#word(-1), this.cursor);
    else if(key == 89 /* Y */) this.insert(this.#killed);
    else return key;
    return null;
  }

  handleChar(codepoint) {
    const ch = String.fromCodePoint(codepoint);
    if(ch >= ' ') this.insert(ch);
  }

  /** Editing keys; returns true when consumed. */
  handleKey(app, key) {
    const { KEYS } = CommandLine;

    /* native only: the browser keeps Ctrl+V and sends the text as typed */
    if(app.ctrlPressed && key == 86 /* V */) {
      for(const ch of app.window.getClipboardString?.() ?? '') this.handleChar(ch == '\n' ? 32 : ch.codePointAt(0));
      return true;
    }

    if(app.ctrlPressed && (key = this.#control(key)) === null) return true;

    switch (key) {
      case KEYS.ENTER: {
        const line = this.text;
        if(line.trim()) {
          if(line != this.#history[this.#history.length - 1]) {
            this.#history.push(line);
            this.onHistory?.(line);
          }
          if(this.#history.length > HISTORY_MAX) this.#history.shift();
        }
        this.#hIndex = this.#history.length;
        this.#set('');
        this.onSubmit(app, line);
        return true;
      }

      case KEYS.BACKSPACE:
        if(this.cursor > 0) this.#set(this.text.slice(0, this.cursor - 1) + this.text.slice(this.cursor), this.cursor - 1);
        return true;

      case KEYS.DELETE:
        this.#set(this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1), this.cursor);
        return true;

      case KEYS.LEFT:
        this.cursor = Math.max(0, this.cursor - 1);
        return true;

      case KEYS.RIGHT:
        this.cursor = Math.min(this.text.length, this.cursor + 1);
        return true;

      case KEYS.HOME:
        this.cursor = 0;
        return true;

      case KEYS.END:
        this.cursor = this.text.length;
        return true;

      case KEYS.UP:
        if(this.#hIndex > 0) this.#recall(this.#hIndex - 1);
        return true;

      case KEYS.DOWN:
        if(this.#hIndex < this.#history.length) this.#recall(this.#hIndex + 1);
        return true;

      case KEYS.PAGE_UP:
        this.#search(-1);
        return true;

      case KEYS.PAGE_DOWN:
        this.#search(1);
        return true;

      case KEYS.TAB: {
        /* a remote model answers with a promise: apply it if nothing was typed meanwhile */
        const before = this.text;
        const res = this.complete(app, this.text, this.cursor);

        if(typeof res?.then == 'function') res.then(r => this.text == before && this.#completeWith(app, r));
        else this.#completeWith(app, res);
        return true;
      }
    }

    return false;
  }

  /** insert the chars shared by all candidates (repl semantics), or list them */
  #completeWith(app, res) {
    const tab = res?.tab ?? [];
    if(!tab.length) return;

    let len = tab[0].length;
    for(let i = 1; i < tab.length; i++) {
      let j = 0;
      while(j < len && tab[i][j] == tab[0][j]) j++;
      len = j;
    }

    if(len > res.pos) this.insert(tab[0].slice(res.pos, len));
    else if(tab.length > 1) app.console.push(tab.join('  '));
  }

  draw(vg, rect, focused = true) {
    const { pad, charW } = metrics;
    const c = this.boxed
      ? { bg: colors.editBg, text: colors.editText, prompt: colors.editPrompt, dim: colors.editDim, cursor: colors.editText, under: colors.editBg }
      : { bg: colors.titleBg, text: colors.text, prompt: colors.accent, dim: colors.dim, cursor: colors.border, under: colors.bg };

    if(this.boxed) {
      /* a light field sunk into the pane */
      fillRect(vg, rect.x, rect.y, rect.w, rect.h, colors.sidebar);
      roundRect(vg, rect.x + 4, rect.y + 2, rect.w - 8, rect.h - 4, 6, c.bg, focused ? colors.accent : colors.border);
      fillRect(vg, rect.x + 8, rect.y + 3, rect.w - 16, 1, colors.editShadow);
    } else fillRect(vg, rect.x, rect.y, rect.w, rect.h, c.bg);

    const y = rect.y + Math.floor((rect.h - FONT_SIZE) / 2) + 1;
    text(vg, rect.x + pad + 2, y, this.prompt, focused ? c.prompt : c.dim);

    const tx = rect.x + pad + 2 + Math.round(this.prompt.length * charW);
    const room = Math.floor((rect.x + rect.w - tx - pad) / charW);
    if(!this.text && this.placeholder) text(vg, tx + (focused ? Math.ceil(charW) + 4 : 0), y, this.placeholder.slice(0, Math.max(0, room - 1)), c.dim);
    text(vg, tx, y, this.text, c.text);

    if(!focused) return;

    /* block cursor */
    fillRect(vg, tx + Math.round(this.cursor * charW), y, Math.ceil(charW), FONT_SIZE, c.cursor);
    if(this.cursor < this.text.length) text(vg, tx + Math.round(this.cursor * charW), y, this.text[this.cursor], c.under);
  }
}

/* glfw key codes (the module exports them; kept local to avoid the import churn) */
CommandLine.KEYS = { ENTER: 257, TAB: 258, BACKSPACE: 259, DELETE: 261, RIGHT: 262, LEFT: 263, DOWN: 264, UP: 265, PAGE_UP: 266, PAGE_DOWN: 267, HOME: 268, END: 269 };

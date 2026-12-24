/**
 * gui/command-line.js — single-line gdb command input at the bottom of
 * the console pane. Submits through app.submitCommand() (the same
 * command interpreter as the REPL) and completes via
 * dbg.getCompletions(), so break/print/display completion works here
 * too.
 */

import { colors, FONT_SIZE, metrics, syntax } from './theme.js';
import { fillRect, roundRect, text } from './widgets.js';

export class CommandLine {
  text = '';
  cursor = 0;
  #history = [];
  #hIndex = 0;
  #saved = '';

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

  handleChar(codepoint) {
    const ch = String.fromCodePoint(codepoint);
    if(ch >= ' ') this.insert(ch);
  }

  /** Editing keys; returns true when consumed. */
  handleKey(app, key) {
    const { KEYS } = CommandLine;

    switch (key) {
      case KEYS.ENTER: {
        const line = this.text;
        if(line.trim()) {
          this.#history.push(line);
          if(this.#history.length > 200) this.#history.shift();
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
        if(this.#hIndex > 0) {
          if(this.#hIndex == this.#history.length) this.#saved = this.text;
          this.#set(this.#history[--this.#hIndex]);
        }
        return true;

      case KEYS.DOWN:
        if(this.#hIndex < this.#history.length) {
          this.#hIndex++;
          this.#set(this.#hIndex == this.#history.length ? this.#saved : this.#history[this.#hIndex]);
        }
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
CommandLine.KEYS = { ENTER: 257, TAB: 258, BACKSPACE: 259, DELETE: 261, RIGHT: 262, LEFT: 263, DOWN: 264, UP: 265, HOME: 268, END: 269 };

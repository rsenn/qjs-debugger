/**
 * web/shim/glfw.js: the part of qjs-glfw that gui/main.js uses, on a canvas
 * filling the page. Window coordinates are CSS pixels, the framebuffer has
 * the device's resolution.
 */

import { host } from './host.js';

export const CONTEXT_VERSION_MAJOR = 0x22002;
export const CONTEXT_VERSION_MINOR = 0x22003;
export const OPENGL_PROFILE = 0x22008;
export const OPENGL_CORE_PROFILE = 0x32001;
export const OPENGL_FORWARD_COMPAT = 0x22006;
export const RESIZABLE = 0x20003;
export const SAMPLES = 0x2100d;

export const KEY_ESCAPE = 256;
export const KEY_F5 = 294;
export const KEY_F10 = 299;
export const KEY_F11 = 300;
export const KEY_LEFT_CONTROL = 341;
export const KEY_RIGHT_CONTROL = 345;

const PRESS = 1,
  RELEASE = 0,
  REPEAT = 2;

const CODES = { Escape: 256, Enter: 257, NumpadEnter: 257, Tab: 258, Backspace: 259, Delete: 261, ArrowRight: 262, ArrowLeft: 263, ArrowDown: 264, ArrowUp: 265, PageUp: 266, PageDown: 267, Home: 268, End: 269, ShiftLeft: 340, ControlLeft: 341, ShiftRight: 344, ControlRight: 345 };
for(let i = 1; i <= 12; i++) CODES[`F${i}`] = 289 + i;

/* GLFW's standard cursor shapes as CSS cursors */
const CURSORS = { 0x36001: 'default', 0x36002: 'text', 0x36004: 'pointer', 0x36005: 'ew-resize', 0x36006: 'ns-resize' };

const keyOf = e => CODES[e.code] ?? (e.key.length == 1 ? e.key.toUpperCase().codePointAt(0) : 0);
const modsOf = e => (e.shiftKey ? 1 : 0) | (e.ctrlKey || e.metaKey ? 2 : 0) | (e.altKey ? 4 : 0);

/* shortcuts the browser keeps: clipboard, tabs, zoom, developer tools */
const forBrowser = e => (e.ctrlKey || e.metaKey) && (e.shiftKey ? /^[cij]$/i : /^[cvxtw+\-=0]$/i).test(e.key);

export const context = { current: null };
export const createStandardCursor = shape => CURSORS[shape] ?? 'default';
export const poll = () => {};

export class Window {
  static hint() {}

  shouldClose = false;
  #down = new Set();
  #wheel = [0, 0];
  #field = null; /* holds the keyboard focus */

  constructor(width, height, title) {
    const canvas = (this.canvas = document.getElementById('canvas'));
    document.title = title;
    this.#fit();
    this.#listen(canvas);
  }

  #fit() {
    const { canvas } = this;
    const ratio = window.devicePixelRatio || 1;
    this.width = canvas.clientWidth;
    this.height = canvas.clientHeight;
    canvas.width = Math.round(this.width * ratio);
    canvas.height = Math.round(this.height * ratio);
  }

  #listen(canvas) {
    const position = e => {
      const r = canvas.getBoundingClientRect();
      return [e.clientX - r.left, e.clientY - r.top];
    };
    const shift = e => this.#down[e.shiftKey ? 'add' : 'delete'](340);
    const button = (e, action) => {
      const b = [0, 2, 1][e.button]; /* DOM left, middle, right */
      shift(e);
      this.handleCursorPos?.(...position(e));
      this.handleMouseButton?.(b, action);
    };

    window.addEventListener('mousemove', e => this.handleCursorPos?.(...position(e)));
    canvas.addEventListener('mousedown', e => (e.preventDefault(), button(e, PRESS)));
    window.addEventListener('mouseup', e => button(e, RELEASE));
    canvas.addEventListener('contextmenu', e => e.preventDefault());

    /* one step per notch, also for the many small deltas of a touchpad */
    canvas.addEventListener(
      'wheel',
      e => {
        e.preventDefault();
        shift(e);
        const delta = [e.deltaX, e.deltaY].map((d, i) => {
          this.#wheel[i] += d * (e.deltaMode ? 40 : 1);
          if(Math.abs(this.#wheel[i]) < 40) return 0;
          const step = -Math.sign(this.#wheel[i]);
          this.#wheel[i] = 0;
          return step;
        });
        if(delta[0] || delta[1]) this.handleScroll?.(...delta);
      },
      { passive: false },
    );

    window.addEventListener('keydown', e => {
      /* dead keys and input methods: the browser composes in the text field */
      if(forBrowser(e) || e.isComposing || e.keyCode == 229 || e.key == 'Dead' || e.key == 'Process') return;
      e.preventDefault();

      const key = keyOf(e);
      this.#down.add(key);
      this.handleKey?.(key, 0, e.repeat ? REPEAT : PRESS, modsOf(e));
      /* AltGr arrives as Ctrl+Alt and still types a character */
      if(e.key.length == 1 && (!(e.ctrlKey || e.metaKey) || e.altKey)) this.handleChar?.(e.key.codePointAt(0));
    });
    window.addEventListener('keyup', e => {
      const key = keyOf(e);
      this.#down.delete(key);
      this.handleKey?.(key, 0, RELEASE, modsOf(e));
    });
    window.addEventListener('blur', () => this.#down.clear());
    window.addEventListener('paste', e => {
      e.preventDefault();
      this.#type(e.clipboardData.getData('text').replace(/[\r\n]+/g, ' '));
    });
    this.#listenText();
    this.#listenTouch(canvas, position);

    window.addEventListener('resize', () => {
      this.#fit();
      /* the context NanoVG made: its viewport does not follow the canvas */
      canvas.getContext('webgl2')?.viewport(0, 0, canvas.width, canvas.height);
      this.handleSize?.(this.width, this.height);
    });
  }

  #type(text) {
    for(const ch of text) this.handleChar?.(ch.codePointAt(0));
  }

  /* a canvas gets no composed text (dead keys, IME, soft keyboards): an
     invisible text field holds the focus and gives it */
  #listenText() {
    const field = (this.#field = document.createElement('textarea'));
    field.setAttribute('aria-label', 'keyboard input');
    field.autocapitalize = field.autocomplete = 'off';
    field.spellcheck = false;
    field.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;resize:none';
    document.body.append(field);

    field.addEventListener('compositionend', e => (this.#type(e.data), (field.value = '')));
    /* typed without key events, as soft keyboards do */
    field.addEventListener('beforeinput', e => {
      const key = { deleteContentBackward: 259, deleteContentForward: 261, insertLineBreak: 257 }[e.inputType];

      if(e.inputType == 'insertText' && !e.isComposing) this.#type(e.data ?? '');
      else if(key) (this.handleKey?.(key, 0, PRESS, 0), this.handleKey?.(key, 0, RELEASE, 0));
      else return;
      e.preventDefault();
    });
    field.focus({ preventScroll: true });
    window.addEventListener('focus', () => field.focus({ preventScroll: true }));
  }

  /* touch: tap clicks, drag scrolls (on a splitter: drags it), long press is the right button */
  #listenTouch(canvas, position) {
    const STEP = 48; /* pixels per wheel notch */
    let start = null,
      last = null,
      mode = null, /* 'tap' | 'scroll' | 'drag' | 'menu' */
      timer = null;

    const at = e => position(e.changedTouches[0]);
    const click = button => (this.handleMouseButton?.(button, PRESS), this.handleMouseButton?.(button, RELEASE));

    canvas.addEventListener(
      'touchstart',
      e => {
        e.preventDefault();
        start = last = at(e);
        mode = 'tap';
        this.handleCursorPos?.(...start);
        clearTimeout(timer);
        timer = setTimeout(() => mode == 'tap' && ((mode = 'menu'), click(1)), 500);
      },
      { passive: false },
    );

    canvas.addEventListener(
      'touchmove',
      e => {
        e.preventDefault();
        const pos = at(e);

        if(mode == 'tap' && Math.hypot(pos[0] - start[0], pos[1] - start[1]) > 10) {
          mode = /resize/.test(canvas.style.cursor) ? 'drag' : 'scroll';
          if(mode == 'drag') this.handleMouseButton?.(0, PRESS);
        }
        if(mode == 'drag') this.handleCursorPos?.(...pos);
        else if(mode == 'scroll') {
          const steps = [0, 1].map(i => Math.trunc((pos[i] - last[i]) / STEP));
          if(steps[0] || steps[1]) {
            this.handleScroll?.(Math.sign(steps[0]), Math.sign(steps[1]));
            last = last.map((v, i) => v + steps[i] * STEP);
          }
        }
      },
      { passive: false },
    );

    canvas.addEventListener('touchend', e => {
      e.preventDefault();
      clearTimeout(timer);
      if(mode == 'tap') {
        click(0);
        /* the soft keyboard comes up for edit lines and the list filters only */
        if(host.app && (host.app.typing || host.app.focusedInput?.prompt !== undefined)) this.#field.focus({ preventScroll: true });
        else this.#field.blur();
      } else if(mode == 'drag') this.handleMouseButton?.(0, RELEASE);
      mode = null;
    });
  }

  setClipboardString(text) {
    /* the clipboard API needs a secure context: not there over plain HTTP from another host */
    const select = () => {
      this.#field.value = text;
      this.#field.select();
      document.execCommand('copy');
      this.#field.value = '';
    };

    if(navigator.clipboard) navigator.clipboard.writeText(text).catch(select);
    else select();
  }

  get size() {
    return Object.assign([this.width, this.height], { width: this.width, height: this.height });
  }

  get framebufferSize() {
    const { width, height } = this.canvas;
    return Object.assign([width, height], { width, height });
  }

  getKey(key) {
    return this.#down.has(key) ? PRESS : RELEASE;
  }

  setCursor(cursor) {
    this.canvas.style.cursor = cursor;
  }

  swapBuffers() {}
  destroy() {}
}

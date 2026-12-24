/**
 * gui/type-filter.js: typing into a focused list filters it. It takes the
 * place of an edit line as app.focusedInput; the pane draws the pattern.
 */

const KEY_ENTER = 257;
const KEY_BACKSPACE = 259;
const KEY_DOWN = 264;
const KEY_UP = 265;
const KEY_PAD_ENTER = 335;

export class TypeFilter {
  text = '';

  /**
   * `pane` has a `typed` pattern, setTyped() and moveCursor(); `pick`
   * takes its cursor row.
   */
  constructor(pane, pick) {
    this.pane = pane;
    this.pick = pick;
  }

  set(text) {
    if(text != this.text) this.pane.setTyped((this.text = text));
  }

  handleKey(app, key) {
    if(key == KEY_BACKSPACE) this.set([...this.text].slice(0, -1).join(''));
    else if(key == KEY_UP) this.pane.moveCursor(-1);
    else if(key == KEY_DOWN) this.pane.moveCursor(1);
    else if(key == KEY_ENTER || key == KEY_PAD_ENTER) this.pick(this.pane.cursorRow());
  }

  handleChar(codepoint) {
    this.set(this.text + String.fromCodePoint(codepoint));
  }
}

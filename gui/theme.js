/**
 * gui/theme.js — colors, metrics and font for the GUI debugger.
 *
 * MiscFixedSC613 is a 6x13 semicondensed pixel font: draw it at
 * FONT_SIZE 13, integer pixel positions, no fractional scaling.
 */

import { gethome } from "path";
import { RGB, RGBA } from "nanovg";

export let FONT = 'Ubuntu Mono' /*'DejaVuSansM Nerd Font' "fixed"*/;
export let FONT_SIZE = 18;

export const FONT_PATHS = [
  "/usr/share/fonts/truetype/ubuntu/UbuntuMono[wght].ttf",
  /*gethome() + "/.fonts/MiscFixedSC613.ttf",
  gethome() + "/.fonts/miscfs__.ttf" 
  "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
  "/usr/share/fonts/truetype/freefont/FreeMono.ttf",
  "/home/roman/.fonts/DejaVuSansMNerdFont-Regular.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
  "/usr/share/fonts/TTF/DejaVuSansMono.ttf",*/
];

/* proportional font for titles and buttons */
export const UI_FONT = 'ui';
export const UI_FONT_PATHS = ['/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf', '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf', '/usr/share/fonts/truetype/ubuntu/Ubuntu-R.ttf', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', '/usr/share/fonts/TTF/DejaVuSans.ttf'];

/** Register the UI font on the nanovg context; returns the path or null. */
export function loadFont(vg) {
  /* without a proportional font the titles use the code font */
  const ui = UI_FONT_PATHS.some(path => vg.CreateFont(UI_FONT, path) >= 0);

  for(const path of FONT_PATHS)
    if(vg.CreateFont(FONT, path) >= 0) {
      if(!ui) vg.CreateFont(UI_FONT, path);
      /* the outlines are a 6x13 pixel grid at 1/12 em per pixel: only multiples of 12 land on whole pixels */
      if(/misc/i.test(path)) FONT_SIZE = 12;
      /* measure the monospace advance; column math everywhere uses it
         (TextBounds takes exactly (x, y, str, end, bounds) and returns
         the advance) */
      try {
        vg.FontFace(FONT);
        vg.FontSize(FONT_SIZE);
        const w = vg.TextBounds(0, 0, "MMMMMMMMMM", null, {});
        if(w > 0) metrics.charW = w / 10;
      } catch(e) {}
      return path;
    }

  return null;
}

/**
 * Dynamically adjust the UI font size and recalculate character metrics.
 * Clamps the size between 8px and 32px.
 */
export function changeFontSize(vg, delta) {
  FONT_SIZE = Math.max(8, Math.min(32, FONT_SIZE + delta));

  if(vg) {
    try {
      vg.FontFace(FONT);
      vg.FontSize(FONT_SIZE);
      const w = vg.TextBounds(0, 0, "MMMMMMMMMM", null, {});
      if(w > 0) metrics.charW = w / 10;
    } catch(e) {}
  }
}
/* the palette of the browser UI this look follows */
export const colors = {
  bg: RGB(24, 24, 27),
  panel: RGB(24, 24, 27),
  sidebar: RGB(17, 17, 19),
  card: RGB(31, 31, 35),
  border: RGB(45, 45, 50),
  hover: RGB(42, 42, 46),
  titleBg: RGB(17, 17, 19),
  titleFg: RGB(156, 163, 175),
  text: RGB(209, 213, 219),
  bright: RGB(243, 244, 246),
  dim: RGB(107, 114, 128),
  accent: RGB(59, 130, 246),
  green: RGB(74, 222, 128),
  amber: RGB(251, 191, 36),
  blue: RGB(96, 165, 250),
  red: RGB(239, 68, 68),
  redGlow: RGBA(239, 68, 68, 80),
  running: RGB(251, 191, 36),
  stopped: RGB(250, 204, 21),
  exited: RGB(251, 113, 133),
  idle: RGB(52, 211, 153),
  breakpoint: RGB(239, 68, 68),
  trace: RGB(96, 165, 250),
  currentLine: RGB(46, 42, 20),
  currentBar: RGB(234, 179, 8),
  selection: RGB(38, 92, 156) /* the cursor row of the focused list */,
  selectionIdle: RGB(52, 56, 66) /* a picked row of an unfocused one */,
  magenta: RGB(214, 90, 170),
  bannerText: RGB(253, 224, 71),
  shadow: RGBA(0, 0, 0, 110),
  editBg: RGB(232, 232, 228) /* boxed edit lines: console command, watch */,
  editText: RGB(20, 20, 24),
  editPrompt: RGB(30, 90, 190),
  editDim: RGB(120, 120, 124),
  editShadow: RGB(110, 110, 118),
  /* variable values by type */
  valString: RGB(206, 145, 120),
  valNumber: RGB(181, 206, 168),
  valKeyword: RGB(86, 156, 214),
  valObject: RGB(78, 201, 176),
  varName: RGB(147, 197, 253),
};

/* source syntax colors, keyed by the style names REPL.colorizeJs emits
   (same scheme as the repl: punctuation light blue, comments light green,
   identifiers yellow, keywords red) */
export const syntax = {
  default: RGB(90, 220, 220) /* punctuation, operators: cyan */,
  comment: RGB(130, 220, 130),
  string: RGB(100, 220, 220),
  regex: RGB(220, 120, 220),
  number: RGB(120, 200, 120),
  keyword: RGB(240, 100, 100),
  type: RGB(240, 100, 100),
  identifier: RGB(235, 220, 100),
  function: RGB(235, 220, 100),
  error: RGB(255, 80, 80),
};

/* everything vertical follows the font size */
export const metrics = {
  consoleH: 160,
  pad: 8,
  charW: 7 /* remeasured from the font in loadFont() */,
  get rowH() {
    return FONT_SIZE + 6;
  },
  /* the lists beside the source are set smaller and tighter, in UI_FONT */
  get listSize() {
    return FONT_SIZE - 3;
  },
  get listRowH() {
    return FONT_SIZE + 4;
  },
  get titleH() {
    return this.rowH + 8;
  },
  /* two text lines per button */
  get toolbarH() {
    return 2 * this.rowH + 16;
  },
};

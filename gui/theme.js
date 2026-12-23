/**
 * gui/theme.js — colors, metrics and font for the GUI debugger.
 *
 * MiscFixedSC613 is a 6x13 semicondensed pixel font: draw it at
 * FONT_SIZE 13, integer pixel positions, no fractional scaling.
 */

import { gethome } from "path";
import { RGB } from "nanovg";

export let FONT = 'Ubuntu Mono' /*'DejaVuSansM Nerd Font' "fixed"*/;
export let FONT_SIZE = 18;

const FONT_PATHS = [
  "/usr/share/fonts/truetype/ubuntu/UbuntuMono[wght].ttf",
  /*gethome() + "/.fonts/MiscFixedSC613.ttf",
  gethome() + "/.fonts/miscfs__.ttf" 
  "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
  "/usr/share/fonts/truetype/freefont/FreeMono.ttf",
  "/home/roman/.fonts/DejaVuSansMNerdFont-Regular.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
  "/usr/share/fonts/TTF/DejaVuSansMono.ttf",*/
];

/** Register the UI font on the nanovg context; returns the path or null. */
export function loadFont(vg) {
  for(const path of FONT_PATHS)
    if(vg.CreateFont(FONT, path) >= 0) {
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
  metrics.rowH = FONT_SIZE + 4;

  if(vg) {
    try {
      vg.FontFace(FONT);
      vg.FontSize(FONT_SIZE);
      const w = vg.TextBounds(0, 0, "MMMMMMMMMM", null, {});
      if(w > 0) metrics.charW = w / 10;
    } catch(e) {}
  }
}
export const colors = {
  bg: RGB(0, 0, 0),
  panel: RGB(0, 0, 0),
  border: RGB(70, 70, 76),
  titleBg: RGB(48, 48, 52),
  titleFg: RGB(210, 210, 210),
  text: RGB(220, 220, 220),
  dim: RGB(140, 140, 140),
  accent: RGB(90, 160, 255),
  running: RGB(230, 190, 80),
  stopped: RGB(120, 210, 120),
  exited: RGB(160, 160, 160),
  breakpoint: RGB(220, 80, 80),
  trace: RGB(80, 170, 230),
  currentLine: RGB(50, 60, 40),
  editBg: RGB(232, 232, 228) /* boxed edit lines: console command, watch */,
  editText: RGB(20, 20, 24),
  editPrompt: RGB(30, 90, 190),
  editDim: RGB(120, 120, 124),
  editShadow: RGB(110, 110, 118),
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

export const metrics = {
  toolbarH: 26,
  consoleH: 160,
  titleH: 18,
  rowH: FONT_SIZE + 1,
  pad: 6,
  charW: 7 /* remeasured from the font in loadFont() */,
};

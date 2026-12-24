/**
 * gui/widgets.js — immediate-mode drawing primitives shared by the panes.
 * Pure draw calls on the nanovg context; no retained state.
 */

import { ALIGN_LEFT, ALIGN_TOP } from 'nanovg';
import { colors, FONT, FONT_SIZE, metrics, UI_FONT } from './theme.js';

export function fillRect(vg, x, y, w, h, color) {
  vg.BeginPath();
  vg.Rect(x, y, w, h);
  vg.FillColor(color);
  vg.Fill();
}

export function strokeRect(vg, x, y, w, h, color) {
  vg.BeginPath();
  /* 0.5 offsets keep 1px lines crisp */
  vg.Rect(x + 0.5, y + 0.5, w - 1, h - 1);
  vg.StrokeColor(color);
  vg.StrokeWidth(1);
  vg.Stroke();
}

/** rounded rectangle, filled and/or outlined */
export function roundRect(vg, x, y, w, h, radius, fill, stroke) {
  vg.BeginPath();
  vg.RoundedRect(x + 0.5, y + 0.5, w - 1, h - 1, radius);
  if(fill) (vg.FillColor(fill), vg.Fill());
  if(stroke) (vg.StrokeColor(stroke), vg.StrokeWidth(1), vg.Stroke());
}

export function circle(vg, cx, cy, r, fill, stroke, width = 1.5) {
  vg.BeginPath();
  vg.Circle(cx, cy, r);
  if(fill) (vg.FillColor(fill), vg.Fill());
  if(stroke) (vg.StrokeColor(stroke), vg.StrokeWidth(width), vg.Stroke());
}

/** open path through [x, y] points; `fill` closes and fills it, else it is stroked */
export function path(vg, points, color, fill = false) {
  vg.BeginPath();
  points.forEach(([x, y], i) => (i ? vg.LineTo(x, y) : vg.MoveTo(x, y)));

  if(fill) {
    vg.ClosePath();
    vg.FillColor(color);
    vg.Fill();
  } else {
    vg.StrokeColor(color);
    vg.StrokeWidth(1.6);
    vg.Stroke();
  }
}

/* a 14 x 11 folder with its left edge at x, centred on cy */
export function folder(vg, x, cy, open, color) {
  const top = cy - 5.5,
    bottom = top + 11;

  /* back with its tab */
  path(
    vg,
    [
      [x, bottom],
      [x, top],
      [x + 5, top],
      [x + 7, top + 2],
      [x + 13, top + 2],
      [x + 13, open ? top + 5 : bottom],
    ],
    color,
    !open,
  );
  if(!open) return;

  /* the front flap, tipped forward */
  path(
    vg,
    [
      [x, bottom],
      [x + 3, top + 5],
      [x + 16, top + 5],
      [x + 13, bottom],
    ],
    color,
    true,
  );
}

/** tree disclosure arrow centred at (cx, cy): pointing down when open */
export function chevron(vg, cx, cy, open, color) {
  const r = 4;
  const points = open
    ? [
        [cx - r, cy - r / 2],
        [cx, cy + r / 2],
        [cx + r, cy - r / 2],
      ]
    : [
        [cx - r / 2, cy - r],
        [cx + r / 2, cy],
        [cx - r / 2, cy + r],
      ];
  path(vg, points, color);
}

/** Draw one line of text at integer pixel position (pixel font). */
export function text(vg, x, y, str, color = colors.text, font = FONT, size = FONT_SIZE) {
  vg.FontFace(font);
  vg.FontSize(size);
  vg.TextAlign(ALIGN_LEFT | ALIGN_TOP);
  vg.FillColor(color);

  // Math.floor/Math.round prevents subpixel blur on text baselines
  vg.Text(Math.floor(x), Math.floor(y), str);
}

/** text() in the proportional UI font */
export const label = (vg, x, y, str, color, size = FONT_SIZE - 2) => text(vg, x, y, str, color, UI_FONT, size);

export function textWidth(vg, str, font = UI_FONT, size = FONT_SIZE - 2) {
  vg.FontFace(font);
  vg.FontSize(size);
  return Math.ceil(vg.TextBounds(0, 0, str, null, {}));
}

/** `str` cut to `width` px of the UI font, ending in an ellipsis */
export function fit(vg, str, width, size = metrics.listSize) {
  if(textWidth(vg, str, UI_FONT, size) <= width) return str;

  let lo = 0,
    hi = str.length;
  while(lo < hi) {
    const n = (lo + hi + 1) >> 1;
    if(textWidth(vg, str.slice(0, n) + '…', UI_FONT, size) <= width) lo = n;
    else hi = n - 1;
  }
  return lo ? str.slice(0, lo) + '…' : '';
}

/* a sheet with a folded corner, its left edge at x, centred on cy */
export function fileIcon(vg, x, cy, color) {
  const top = cy - 7,
    bottom = cy + 7;

  path(
    vg,
    [
      [x + 1.5, top],
      [x + 8, top],
      [x + 11.5, top + 3.5],
      [x + 11.5, bottom],
      [x + 1.5, bottom],
      [x + 1.5, top],
    ],
    color,
  );
  fillRect(vg, x + 4, cy, 5, 1, color);
  fillRect(vg, x + 4, cy + 3, 5, 1, color);
}

/** the mark of an outline symbol, centred at (cx, cy) */
export function symbolIcon(vg, cx, cy, kind, color) {
  if(kind == 'function')
    path(
      vg,
      [
        [cx - 5, cy],
        [cx, cy - 5],
        [cx + 5, cy],
        [cx, cy + 5],
      ],
      color,
      true,
    );
  else if(kind == 'class') roundRect(vg, cx - 5, cy - 5, 10, 10, 2, color);
  else circle(vg, cx, cy, 3.5, color);
}

/** `str` cut to `width` px of the monospace font, ending in an ellipsis */
export function ellipsis(str, width) {
  const n = Math.floor(width / metrics.charW);
  return str.length <= n ? str : n > 1 ? str.slice(0, n - 1) + '…' : '';
}

/** top of a text line centred in a box of height `h` */
export const centerY = (y, h, size = FONT_SIZE) => y + (h - size) / 2 + 1;

/**
 * Panel frame with title bar; returns the content rect
 * { x, y, w, h } below the title.
 */
export function panel(vg, rect, title) {
  const { x, y, w, h } = rect;
  const { titleH, pad } = metrics;

  fillRect(vg, x, y, w, h, colors.sidebar);
  fillRect(vg, x, y + titleH - 1, w, 1, colors.border);
  strokeRect(vg, x, y, w + 1, h + 1, colors.border);
  if(title) label(vg, x + pad, centerY(y, titleH, FONT_SIZE - 3), title, colors.bright, FONT_SIZE - 3);

  return { x: x + 1, y: y + titleH, w: w - 2, h: h - titleH - 1 };
}

export function contains(rect, x, y) {
  return !!rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

/** Clickable zone at the right edge; the visual bar is 6px of it. */
export const SCROLLBAR_W = 10;

/** Right-edge scroll indicator; hidden when everything fits. */
export function scrollbar(vg, rect, total, visible, offset) {
  if(!(total > visible)) return;

  const x = rect.x + rect.w - 8;
  const th = Math.max(20, (visible / total) * rect.h);
  const ty = rect.y + (Math.min(offset, total - visible) / (total - visible)) * (rect.h - th);
  roundRect(vg, x, ty, 7, th, 3, colors.hover, colors.border);
}

export function scrollbarHit(rect, x, y) {
  return x >= rect.x + rect.w - SCROLLBAR_W && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

/** Offset-from-top for a pointer at `y` on the track (thumb-centered, clamped). */
export function scrollbarOffset(rect, y, total, visible) {
  if(!(total > visible)) return 0;

  const th = Math.max(20, (visible / total) * rect.h);
  const f = (y - rect.y - th / 2) / (rect.h - th);
  return Math.round(Math.max(0, Math.min(1, f)) * (total - visible));
}

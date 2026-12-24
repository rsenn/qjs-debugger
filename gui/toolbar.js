/**
 * gui/toolbar.js — the header: status pill, a centred group of execution
 * buttons (icon and label, shortcut below), the program on the right. Pure
 * immediate-mode: layout is recomputed per call, clicks resolve through hit().
 */

import { colors, FONT_SIZE, metrics } from './theme.js';
import { centerY, circle, contains, ellipsis, fillRect, label, path, roundRect, text, textWidth } from './widgets.js';

/* `key` is the second line of the button, the binding is in main.js handleKey.
   `gap` puts a separator before the button */
const BUTTONS = [
  { id: 'run', label: 'Run', key: 'Ctrl+R', color: 'green' },
  { id: 'start', label: 'Start', key: 'Ctrl+Shift+R', color: 'green' },
  { id: 'continue', label: 'Continue', key: 'F5', color: 'green', gap: true },
  { id: 'pause', label: 'Pause', key: 'F6', color: 'amber' },
  { id: 'next', label: 'Over', key: 'F10', color: 'blue', gap: true },
  { id: 'step', label: 'Into', key: 'F11', color: 'blue' },
  { id: 'finish', label: 'Out', key: 'Shift+F11', color: 'blue' },
  { id: 'kill', label: 'Kill', key: 'Shift+F5', color: 'red', gap: true },
];

const ICON_W = 14;

/** Is the target stopped at a frame (resuming commands make sense)? */
function stopped(dbg) {
  return !!dbg.session && !dbg.busy && dbg.stack.length > 0;
}

export function enabled(dbg, id) {
  if(dbg.unsupported?.has(id)) return false;

  switch (id) {
    case 'run':
    case 'start':
      return (!!dbg.program || dbg.external) && !dbg.busy;
    case 'continue':
      return stopped(dbg) || ((!!dbg.program || dbg.external) && !dbg.child && !dbg.busy);
    case 'pause':
      return !!dbg.session && dbg.busy;
    case 'next':
    case 'step':
      /* on a not-started program these act like gdb 'start' */
      return stopped(dbg) || ((!!dbg.program || dbg.external) && !dbg.child && !dbg.busy);
    case 'finish':
      return stopped(dbg);
    case 'kill':
      return !!dbg.child;
  }
  return false;
}

function layout(vg, rect) {
  const widths = BUTTONS.map(b => Math.max(ICON_W + 6 + textWidth(vg, b.label), textWidth(vg, b.key, undefined, FONT_SIZE - 5)) + 16);
  const total = widths.reduce((sum, w, i) => sum + w + (BUTTONS[i].gap ? 9 : 2), 0);
  const group = { x: Math.round(rect.x + Math.max(150, (rect.w - total) / 2)), y: rect.y + 5, w: total + 8, h: rect.h - 10 };

  let x = group.x + 4;
  const buttons = BUTTONS.map((b, i) => {
    if(b.gap) x += 9;
    const r = { ...b, x, y: group.y + 3, w: widths[i], h: group.h - 6 };
    x += widths[i] + 2;
    return r;
  });
  return { group, buttons };
}

/** 14 px vector icon at (x, y): the fonts need not have the glyphs */
function icon(vg, id, x, y, color) {
  const tri = (dx = 0, s = 1) =>
    path(
      vg,
      [
        [x + 3 + dx, y + 2],
        [x + 3 + dx + 9 * s, y + 7],
        [x + 3 + dx, y + 12],
      ],
      color,
      true,
    );
  const line = (...points) =>
    path(
      vg,
      points.map(([px, py]) => [x + px, y + py]),
      color,
    );

  switch (id) {
    case 'run':
    case 'continue':
      return tri();
    case 'start':
      fillRect(vg, x + 1, y + 2, 2, 10, color);
      return tri(2, 0.8);
    case 'pause':
      fillRect(vg, x + 3, y + 2, 3, 10, color);
      return fillRect(vg, x + 9, y + 2, 3, 10, color);
    case 'next':
      line([2, 9], [3, 5], [7, 3], [11, 5], [12, 9]);
      line([9, 7], [12, 9], [13, 5]);
      return circle(vg, x + 7, y + 12, 1.8, color);
    case 'step':
      line([7, 1], [7, 8]);
      line([4, 5], [7, 8], [10, 5]);
      return circle(vg, x + 7, y + 12, 1.8, color);
    case 'finish':
      line([7, 9], [7, 2]);
      line([4, 5], [7, 2], [10, 5]);
      return circle(vg, x + 7, y + 12, 1.8, color);
    case 'kill':
      return fillRect(vg, x + 2, y + 2, 10, 10, color);
  }
}

/* Running, Paused, ... with the colour of the pill */
export function statusText(dbg) {
  if(!dbg.program && !dbg.external) return ['No program', colors.dim];
  if(dbg.connected === false) return ['Disconnected', colors.exited];
  if(!dbg.child) return dbg.lastStop?.type == 'exited' ? ['Exited', colors.exited] : ['Not started', colors.idle];
  if(dbg.busy || !dbg.stack.length) return ['Running', colors.running];
  return ['Paused', colors.stopped];
}

export function draw(app, rect) {
  const { vg, dbg, mouse } = app;

  fillRect(vg, rect.x, rect.y, rect.w, rect.h, colors.sidebar);
  fillRect(vg, rect.x, rect.y + rect.h - 1, rect.w, 1, colors.border);

  const [status, color] = statusText(dbg);
  const pillH = metrics.rowH + 4;
  const pill = { x: rect.x + 12, y: rect.y + Math.round((rect.h - pillH) / 2), w: textWidth(vg, status) + 36, h: pillH };
  roundRect(vg, pill.x, pill.y, pill.w, pill.h, pill.h / 2, colors.card, color);
  circle(vg, pill.x + 14, pill.y + pill.h / 2, 4, color);
  label(vg, pill.x + 25, centerY(pill.y, pill.h, FONT_SIZE - 2), status, color);

  const { group, buttons } = layout(vg, rect);
  roundRect(vg, group.x, group.y, group.w, group.h, 8, colors.card, colors.border);

  for(const b of buttons) {
    const on = enabled(dbg, b.id);
    const hover = on && contains(b, mouse.x, mouse.y);
    const fg = on ? colors[b.color] : colors.dim;

    if(b.gap) fillRect(vg, b.x - 6, group.y + 8, 1, group.h - 16, colors.border);
    if(hover) roundRect(vg, b.x, b.y, b.w, b.h, 5, colors.hover);

    const lineW = ICON_W + 6 + textWidth(vg, b.label);
    const x = b.x + Math.round((b.w - lineW) / 2);
    const top = b.y + Math.round((b.h - 2 * metrics.rowH) / 2) + 2;
    icon(vg, b.id, x, top + Math.round((FONT_SIZE - 14) / 2), fg);
    label(vg, x + ICON_W + 6, top, b.label, fg);
    label(vg, b.x + Math.round((b.w - textWidth(vg, b.key, undefined, FONT_SIZE - 5)) / 2), top + metrics.rowH, b.key, colors.dim, FONT_SIZE - 5);
  }

  /* program, right aligned in what is left */
  const room = rect.x + rect.w - (group.x + group.w) - 24;
  const name = ellipsis(dbg.program?.slice(dbg.program.lastIndexOf('/') + 1) ?? '(no program)', room - 16);
  if(name) {
    const w = Math.ceil(name.length * metrics.charW) + 16;
    const x = rect.x + rect.w - w - 12;
    roundRect(vg, x, pill.y, w, pill.h, 4, colors.card, colors.border);
    text(vg, x + 8, centerY(pill.y, pill.h), name, colors.titleFg);
  }
}

export function hit(app, rect, x, y) {
  for(const b of layout(app.vg, rect).buttons) if(contains(b, x, y)) return enabled(app.dbg, b.id) ? b.id : null;
  return null;
}

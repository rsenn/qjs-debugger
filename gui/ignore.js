/**
 * gui/ignore.js — which paths the file pane hides by default: the rules of
 * the root's .gitignore, or DEFAULT_IGNORE when there is none.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

const DEFAULT_IGNORE = /(\.git\b|\bbuild\/)/;

/** one .gitignore line as { re, negate, dirOnly }, or null for blanks and comments */
function rule(line) {
  let pattern = line.replace(/(?<!\\)\s+$/, '');
  if(!pattern || pattern.startsWith('#')) return null;

  const negate = pattern.startsWith('!');
  if(negate) pattern = pattern.slice(1);
  const dirOnly = pattern.endsWith('/');
  if(dirOnly) pattern = pattern.slice(0, -1);
  /* a slash before the end ties the pattern to the root, else it matches at any depth */
  const anchored = pattern.includes('/');
  pattern = pattern.replace(/^\//, '');

  let re = '';
  for(const [token] of pattern.matchAll(/\*\*\/|\/\*\*$|\*\*|\*|\?|\[[^\]]*\]|\\.|./g)) {
    if(token == '**/') re += '(?:.*/)?';
    else if(token == '/**') re += '/.*';
    else if(token == '**') re += '.*';
    else if(token == '*') re += '[^/]*';
    else if(token == '?') re += '[^/]';
    else if(token.length > 2 && token[0] == '[') re += token.replace(/^\[!/, '[^');
    else if(token[0] == '\\') re += token;
    else re += token.replace(/[.+^${}()|[\]]/, '\\$&');
  }

  try {
    return { re: new RegExp(`${anchored ? '^' : '(?:^|/)'}${re}$`), negate, dirOnly };
  } catch(e) {
    return null;
  }
}

/** (path relative to root, is it a directory) => hidden? */
export function ignoreRules(root) {
  let text;
  try {
    text = readFileSync(join(root, '.gitignore'), 'utf-8');
  } catch(e) {}

  if(typeof text != 'string') return (path, dir) => DEFAULT_IGNORE.test(dir ? path + '/' : path);

  const rules = text.split('\n').map(rule).filter(Boolean);
  /* like git: the last rule that matches decides */
  return (path, dir) => rules.reduce((hidden, r) => ((!r.dirOnly || dir) && r.re.test(path) ? !r.negate : hidden), false);
}

/**
 * web/shim/repl.js: the highlighter of qjs-modules' REPL as far as gui/ uses
 * it: colorizeJs(source) -> [state, level, styles], styles[i] naming the
 * style of character i.
 */

const KEYWORDS = new Set(
  'async await break case catch class const continue debugger default delete do else enum export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while with yield'.split(' '),
);

const TOKEN = new RegExp(
  [
    '(?<comment>//[^\\n]*|/\\*[\\s\\S]*?(?:\\*/|$))',
    '(?<string>"(?:[^"\\\\\\n]|\\\\.)*"?|\'(?:[^\'\\\\\\n]|\\\\.)*\'?|`(?:[^`\\\\]|\\\\[\\s\\S])*`?)',
    '(?<regex>(?<![\\w$)\\]]\\s*)/(?![*/])(?:[^/\\\\\\n[]|\\\\.|\\[(?:[^\\]\\\\\\n]|\\\\.)*\\])+/[a-z]*)',
    '(?<number>\\b\\d[\\w.]*)',
    '(?<word>[A-Za-z_$][\\w$]*)',
    '(?<punct>\\S)',
  ].join('|'),
  'g',
);

export class REPL {
  colorizeJs(str) {
    const styles = new Array(str.length).fill('default');

    for(const m of str.matchAll(TOKEN)) {
      let [style] = Object.entries(m.groups).find(([, v]) => v !== undefined);
      if(style == 'word') style = KEYWORDS.has(m[0]) ? 'keyword' : 'identifier';
      else if(style == 'punct') style = 'default';
      styles.fill(style, m.index, m.index + m[0].length);
    }

    return ['', 0, styles];
  }
}

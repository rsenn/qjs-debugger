/**
 * gui/outline.js: the symbols of a JavaScript source text.
 *
 * A tokenizer and a bracket-matching walk, not a parser: enough to name
 * functions, classes and data with the scopes around them. No imports, so
 * the web UI runs it unchanged.
 */

const PUNCT = />>>=|\.\.\.|===|!==|>>>|<<=|>>=|\*\*=|&&=|\|\|=|\?\?=|=>|==|!=|<=|>=|\+\+|--|&&|\|\||\?\?|\?\.|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|<<|>>|\*\*|[{}()[\];,<>+\-*/%&|^!~?:=.@]/y;
const SKIP = /\s+|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const WORD = /#?[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*/uy;
const NUMBER = /\.?\d(?:[eE][+-]|[\w.])*/y;
const STRING = /"(?:\\[\s\S]|[^"\\\n])*"?|'(?:\\[\s\S]|[^'\\\n])*'?/y;
const REGEX = /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\/[a-z]*/y;
const TEMPLATE = /(?:\\[\s\S]|\$(?!\{)|[^`\\$])*(`|\$\{|$)/y;

/* after these words a '/' starts a regex */
const BEFORE_REGEX = new Set(['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await']);
/* `if(x) {` is not a method */
const CONTROL = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'function']);
const MODIFIERS = new Set(['static', 'get', 'set', 'async', '*']);

/** [{ type, value, line, newline }]; comments are dropped */
function tokenize(text) {
  const tokens = [];
  const braces = []; /* true: the '}' goes back into a template */
  let pos = 0,
    line = 1,
    newline = false;

  const match = re => {
    re.lastIndex = pos;
    return re.exec(text)?.[0];
  };
  const advance = str => {
    for(let i = str.indexOf('\n'); i >= 0; i = str.indexOf('\n', i + 1)) (line++, (newline = true));
    pos += str.length;
  };
  const push = (type, value) => {
    tokens.push({ type, value, line, newline });
    newline = false;
    advance(value);
  };
  /* from after '`' or '}' to the closing '`' or the next '${' */
  const template = () => {
    TEMPLATE.lastIndex = pos;
    const [str, end] = TEMPLATE.exec(text);
    if(end == '${') braces.push(true);
    push('string', str);
  };
  const regexAllowed = () => {
    const t = tokens.at(-1);
    if(!t) return true;
    if(t.type == 'word') return BEFORE_REGEX.has(t.value);
    return t.type == 'punct' && ![')', ']', '++', '--'].includes(t.value);
  };

  if(text.startsWith('#!')) advance(match(/#![^\n]*/y));

  while(pos < text.length) {
    const c = text[pos];
    let str;

    if((str = match(SKIP))) advance(str);
    else if((str = match(WORD))) push('word', str);
    else if((str = match(NUMBER))) push('number', str);
    else if((str = match(STRING))) push('string', str);
    else if(c == '`') (advance(c), template());
    else if(c == '/' && regexAllowed() && (str = match(REGEX))) push('regex', str);
    else if(c == '}' && braces.pop()) (advance(c), template());
    else if((str = match(PUNCT))) {
      if(str == '{') braces.push(false);
      push('punct', str);
    } else advance(c);
  }

  return tokens;
}

/** index of the partner of every bracket token */
function pairs(tokens) {
  const pair = new Map(),
    open = [];

  for(let i = 0; i < tokens.length; i++) {
    const { type, value } = tokens[i];
    if(type != 'punct') continue;
    if(value == '(' || value == '[' || value == '{') open.push(i);
    else if((value == ')' || value == ']' || value == '}') && open.length) {
      const j = open.pop();
      pair.set(i, j);
      pair.set(j, i);
    }
  }

  return pair;
}

/**
 * Symbols of `text` in source order: [{ kind, label, scope, name, line,
 * bodyLine }]. `kind` is 'function', 'class' or 'data'; `label` is
 * 'outer:inner:name'; a breakpoint on a function goes to `bodyLine`.
 * Data declared inside a function is left out.
 */
export function outline(text) {
  const tokens = tokenize(text);
  const pair = pairs(tokens);
  const symbols = [];
  const bodies = new Map(); /* index of a '{' -> { kind, name } */
  const stack = [{ kind: 'module', name: null, end: tokens.length, depth: 0 }];

  const value = i => tokens[i]?.value;
  const isName = i => ['word', 'string', 'number'].includes(tokens[i]?.type);
  const unquote = i => (tokens[i].type == 'string' ? value(i).slice(1, -1) : value(i));
  const close = i => pair.get(i) ?? tokens.length;

  const add = (kind, name, at, bodyLine) => {
    const scope = stack.filter(s => s.name).map(s => s.name);
    const line = tokens[at].line;
    symbols.push({ kind, name, scope, label: [...scope, name].join(':'), line, bodyLine: bodyLine ?? line });
  };

  /* line of the first statement in the block at `i` that compiles to code:
     `let a, b;` does not, a breakpoint there never fires */
  const firstLine = i => {
    let k = i + 1;
    while(k < close(i) && (value(k) == 'let' || value(k) == 'var')) {
      let j = k + 1;
      while(tokens[j]?.type == 'word' && value(j + 1) == ',') j += 2;
      if(tokens[j]?.type != 'word' || value(j + 1) != ';') break;
      k = j + 2;
    }
    return k < close(i) ? tokens[k].line : undefined;
  };

  const body = (i, kind, name) => bodies.set(i, { kind, name });

  /* the name the expression starting at `i` is assigned to: { name, at } */
  const assigned = i => {
    if(value(i - 1) == '=') {
      let k = i - 2;
      if(tokens[k]?.type != 'word') return null;
      let name = value(k);
      while(value(k - 1) == '.' && tokens[k - 2]?.type == 'word') name = `${value((k -= 2))}.${name}`;
      /* a default value of a parameter is no declaration */
      if((stack.at(-1).depth > 0 || stack.at(-1).inParens) && ['(', ',', '{'].includes(value(k - 1))) return null;
      return { name: name.replace(/^this\./, ''), at: k };
    }
    if(value(i - 1) == ':' && isName(i - 2) && ['{', ','].includes(value(i - 3))) return { name: unquote(i - 2), at: i - 2 };
    return null;
  };

  const isFunctionValue = i => {
    if(value(i) == 'async') i++;
    return value(i) == 'function' || value(i) == 'class' || value(i + 1) == '=>' || (value(i) == '(' && value(close(i) + 1) == '=>');
  };

  /* the ',' or ';' or closing bracket ending the expression at `i` */
  const skip = i => {
    for(; i < tokens.length; i++) {
      if([',', ';', ')', ']', '}'].includes(value(i))) return i;
      if(['(', '[', '{'].includes(value(i))) i = close(i);
      const t = tokens[i],
        next = tokens[i + 1];
      const ends = t && (t.type != 'punct' || [')', ']', '}'].includes(t.value));
      if(next?.newline && ends && next.type != 'punct' && !['in', 'of', 'instanceof'].includes(next.value)) return i + 1;
    }
    return i;
  };

  const declaration = i => {
    for(let k = i + 1; k < tokens.length; ) {
      if(tokens[k].type == 'word') {
        if(!(value(k + 1) == '=' && isFunctionValue(k + 2))) add('data', value(k), k);
        k++;
      } else if(value(k) == '{' || value(k) == '[') {
        const end = close(k);
        for(let j = k + 1; j < end; j++) if(tokens[j].type == 'word' && [',', '}', ']', '='].includes(value(j + 1)) && value(j - 1) != '=') add('data', value(j), j);
        k = end + 1;
      } else return;

      if(value(k) == '=') k = skip(k + 1);
      if(value(k) != ',') return;
      k++;
    }
  };

  const functionKeyword = i => {
    let k = i + 1;
    if(value(k) == '*') k++;
    const own = tokens[k]?.type == 'word' ? k++ : null;
    if(value(k) != '(') return;

    const to = assigned(value(i - 1) == 'async' ? i - 1 : i);
    const name = to?.name ?? (own === null ? null : value(own));
    const brace = close(k) + 1;
    if(value(brace) != '{') return;

    body(brace, 'function', name);
    if(name) add('function', name, to?.at ?? own, firstLine(brace));
  };

  const classKeyword = i => {
    const own = tokens[i + 1]?.type == 'word' && value(i + 1) != 'extends' ? i + 1 : null;
    let k = own === null ? i + 1 : own + 1;
    if(value(k) != '{' && value(k) != 'extends') return;
    while(k < tokens.length && value(k) != '{') k = ['(', '['].includes(value(k)) ? close(k) + 1 : k + 1;

    const to = assigned(i);
    const name = to?.name ?? (own === null ? null : value(own));
    body(k, 'class', name);
    if(name) add('class', name, to?.at ?? own);
  };

  const arrow = i => {
    let start = value(i - 1) == ')' ? (pair.get(i - 1) ?? i - 1) : i - 1;
    if(value(start - 1) == 'async') start--;

    const to = assigned(start);
    const brace = value(i + 1) == '{' ? i + 1 : null;
    if(brace !== null) body(brace, 'function', to?.name ?? null);
    if(to) add('function', to.name, to.at, brace === null ? undefined : firstLine(brace));
  };

  /* `name(...) {` in a class body or an object literal; `i` is the '(' */
  const method = i => {
    const brace = close(i) + 1;
    if(value(brace) != '{') return;

    let k = i - 1;
    if(value(k) == ']') k = pair.get(k) ?? k;
    else if(!isName(k)) return;

    const inClass = stack.at(-1).kind == 'class' && stack.at(-1).depth == 0;
    const before = value(k - 1);
    const starts = before == '{' || before == ',' || MODIFIERS.has(before) || (inClass && (before == ';' || before == '}' || tokens[k].newline));
    if(!starts || before == '.' || (!inClass && CONTROL.has(value(k)))) return;

    const name = value(k) == '[' ? `[${tokens.slice(k + 1, i - 1).map(t => t.value).join('')}]` : unquote(k);
    body(brace, 'function', name);
    add('function', name, k, firstLine(brace));
  };

  /* `name;` or `name = value` directly in a class body */
  const field = i => {
    const prev = tokens[i - 1];
    const ends = prev.type != 'punct' || [')', ']', '}'].includes(prev.value);
    if(!(['{', ';', '}', 'static'].includes(prev.value) || (tokens[i].newline && ends))) return;

    const next = tokens[i + 1];
    if(next?.value == '=') {
      if(!isFunctionValue(i + 2)) add('data', unquote(i), i);
    } else if(next?.value == ';' || next?.value == '}' || (next?.newline && next.value != '(' && !MODIFIERS.has(value(i)))) add('data', unquote(i), i);
  };

  for(let i = 0; i < tokens.length; i++) {
    while(stack.length > 1 && i >= stack.at(-1).end) stack.pop();

    const { type, value: v } = tokens[i];
    const top = stack.at(-1);

    if(type == 'punct') {
      if(v == '(') (method(i), top.depth++);
      else if(v == '[') top.depth++;
      else if(v == ')' || v == ']') top.depth--;
      else if(v == '=>') arrow(i);
      else if(v == '{') {
        /* a pattern or literal among arguments, not a body */
        const block = bodies.get(i) ?? { kind: 'block', name: assigned(i)?.name, inParens: top.depth > 0 || top.inParens };
        stack.push({ ...block, end: close(i), depth: 0 });
      }
    } else if(value(i - 1) == '.' || value(i + 1) == ':') continue;
    else if(v == 'function') functionKeyword(i);
    else if(v == 'class') classKeyword(i);
    else if((v == 'const' || v == 'let' || v == 'var') && value(i - 1) != '(' && !stack.some(s => s.kind == 'function')) declaration(i);
    else if(top.kind == 'class' && top.depth == 0 && isName(i)) field(i);
  }

  return symbols;
}

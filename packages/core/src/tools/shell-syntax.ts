export interface Span { from: number; to: number }
export type ShellStyle = 'sh' | 'ps' | 'cmd';

/** Mask data without moving offsets. Leave substitutions to the caller when their grammar is ambiguous. */
export function shellMask(text: string, style: ShellStyle = 'sh', executableOnly = false, joins?: Span[], subs?: string[], hereBody = false, recover?: (tail: string) => string): string | undefined {
  let chars: string[] | undefined;
  const hide = (from: number, to: number, fill = ' ') => {
    if (!joins && !subs) (chars ??= text.split('')).fill(fill, from, to);
  };
  const escape = style === 'sh' ? '\\' : style === 'cmd' ? '^' : '`';
  // With a POSIX body collector, return the outer input separately. An expansion remains
  // an unknown word, but its operators and quotes belong only to the collected command.
  let outer = '', from = 0, boundary = 0;
  const replace = (start: number, end: number, value: string) => {
    outer += text.slice(from, start) + value;
    from = end;
  };
  // PowerShell subexpressions have a different quoting grammar.
  const psSubstitution = (at: number) => {
    const re = /\$\(((?:[^()'"`\\#]|\\[\s\S]|'[^']*'|"(?:[^"\\$`]|\\[\s\S])*")*)\)/y;
    re.lastIndex = at;
    const match = re.exec(text);
    if (!match) return -1;
    subs?.push(match[1]);
    if (joins && /[\\`]\r?\n/.test(match[1])) {
      const inner: Span[] = [];
      if (shellMask(match[1], style, false, inner) === undefined) return -1;
      for (const s of inner) joins.push({ from: at + 2 + s.from, to: at + 2 + s.to });
    }
    return re.lastIndex - 1;
  };
  const escapedEnd = (at: number) => {
    const next = text[at + 1];
    const end = next === '\r' && text[at + 2] === '\n' ? at + 3 : at + 2;
    if (next === '\n' || end === at + 3) joins?.push({ from: at, to: end });
    return end;
  };
  const backtick = (at: number, collect: boolean) => {
    for (let i = at + 1; i < text.length; i++) {
      if (text[i] === '\\') i = escapedEnd(i) - 1;
      else if (text[i] === '`') {
        // The outer backquotes remove one level of escaping before the shell reads their body.
        if (collect && subs) {
          subs.push(text.slice(at + 1, i).replace(/\\([$`\\])/g, '$1'));
          replace(at, i + 1, '$()');
        }
        return i;
      }
    }
    return -1;
  };
  const substitution = (at: number, depth: number): number => {
    if (style === 'ps') return psSubstitution(at);
    if (depth >= 64) return -1;
    if (text[at + 2] === '(') {
      // Numeric arithmetic runs no command. Leave variable evaluation and subscripts to the shell.
      let parens = 0;
      for (let i = at + 3; i < text.length; i++) {
        if (text[i] === '(') parens++;
        else if (text[i] === ')') {
          if (!parens) {
            if (text[i + 1] !== ')') return -1;
            if (!depth && subs) replace(at, i + 2, '$()');
            return i + 1;
          }
          parens--;
        } else if (!/[0-9\s+*/%#<>=!&|^~?:,-]/.test(text[i])) return -1;
      }
      return -1;
    }
    const end = scan(at + 2, depth + 1);
    if (end === undefined) return -1;
    if (!depth && subs) {
      subs.push(text.slice(at + 2, end));
      replace(at, end + 1, '$()');
    }
    return end;
  };
  function scan(start: number, depth: number): number | undefined {
    let doc: { word: string; tabs: boolean; expands: boolean } | undefined;
    let escapedTo = -1;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (recover && !depth && !doc && (c === '\n' || c === ';')) boundary = i + 1;
      if (hereBody && !depth && !text.startsWith('$(', i) && c !== '`') {
        // Quotes and comments are data in an expanding heredoc. Only backslash quotes $, `, \ or newline.
        if (c === '\\' && /[$`\\\n]/.test(text[i + 1] ?? '')) i++;
        continue;
      }
      if (doc && c === '\n') {
        let start = i + 1;
        for (;;) {
          const end = text.indexOf('\n', start);
          const line = text.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
          if ((doc.tabs ? line.replace(/^\t+/, '') : line) === doc.word) {
            const to = end < 0 ? text.length : end;
            hide(i, to, 'x'); i = to - 1; break;
          }
          if (executableOnly && doc.expands && /`|\$\(/.test(line)) return;
          if (end < 0) return;
          start = end + 1;
        }
        doc = undefined;
      } else if ((joins || subs) && style !== 'cmd' && text.startsWith('$(', i)) {
        i = substitution(i, depth);
        if (i < 0) return;
        escapedTo = i + 1;
      } else if (depth && c === ')') {
        return i;
      } else if (depth && (c === '(' || text.startsWith('case', i) && /^case(?=\s)/.test(text.slice(i)) && /[\s;|&(]/.test(text[i - 1]))) {
        // Grouping and case patterns have their own closing parentheses.
        return;
      } else if (depth && c === '$' && text[i + 1] === '{') {
        const name = /^\$\{[#]?\w+\}/.exec(text.slice(i));
        if (!name) return;
        i += name[0].length - 1;
      } else if (style === 'sh' && text.startsWith('<<', i)) {
        if (text.startsWith('<<<', i)) { i += 2; continue; }
        const m = /^<<(-?)[ \t]*(?:'([\w.-]+)'|"([\w.-]+)"|([\w.-]+))(?=[\s;|&]|$)/.exec(text.slice(i));
        if (!m || doc) return;
        const rest = text.slice(i + m[0].length).split('\n', 1)[0];
        if (!/^[ \t\r]*(?:#.*)?$/.test(rest)) return;
        doc = { tabs: !!m[1], word: m[2] ?? m[3] ?? m[4], expands: !!m[4] };
        i += m[0].length - 1;
      } else if (c === escape) {
        if (i + 1 >= text.length) {
          return;
        }
        const end = escapedEnd(i);
        escapedTo = end;
        hide(i, end, 'x'); i = end - 1;
      } else if ((style !== 'cmd' && c === '#' && i !== escapedTo && (i === start || /[ \t\n;|&()<>]/.test(text[i - 1]))) ||
        (style === 'cmd' && (i === 0 || /[\n&]/.test(text[i - 1])) && /^[ \t]*@?(?:rem\b|::)/i.test(text.slice(i)))) {
        const end = text.indexOf('\n', i);
        if (style === 'sh' && subs && !depth) replace(i, end < 0 ? text.length : end, '');
        hide(i, end < 0 ? text.length : end); i = (end < 0 ? text.length : end) - 1;
      } else if (style === 'ps' && /^(?:<#|@['"])/.test(text.slice(i, i + 2))) {
        return;
      } else if (style === 'sh' && c === '`') {
        if (executableOnly) return;
        const start = i;
        i = backtick(i, !depth);
        if (i < 0) return;
        hide(start, i + 1, 'x');
      } else if (c === '"' || (style !== 'cmd' && c === "'")) {
        const start = i;
        while (++i < text.length) {
          if (text[i] === c) {
            if (style === 'ps' && text[i + 1] === c) { i++; continue; }
            break;
          }
          if (c === '"' && style !== 'cmd' && (joins || subs) && text.startsWith('$(', i)) {
            i = substitution(i, depth);
            if (i < 0) return;
            continue;
          }
          if (style === 'sh' && c === '"' && (joins || subs) && text[i] === '`') {
            i = backtick(i, !depth);
            if (i < 0) return;
            continue;
          }
          if (style === 'sh' && c === '"' && (text.startsWith('$(', i) || text[i] === '`')) return;
          if (executableOnly && style === 'ps' && c === '"' && text.startsWith('$(', i)) return;
          if ((style === 'sh' && c !== "'" && text[i] === '\\') || (style === 'ps' && c === '"' && text[i] === '`')) i = escapedEnd(i) - 1;
        }
        if (i >= text.length) return;
        hide(start, i + 1, 'x');
      }
    }
    return doc || depth ? undefined : text.length;
  }
  if (scan(0, 0) === undefined) {
    if (!recover) return;
    // Preserve the already parsed statements and inspect even the successfully extracted children
    // of the unfinished statement. Only its uncertain tail needs the conservative raw scan.
    const prefix = boundary ? shellMask(text.slice(0, boundary), style, false, undefined, []) : '';
    return prefix === undefined ? recover(text) : prefix + recover(text.slice(boundary));
  }
  return from ? outer + text.slice(from) : chars ? chars.join('') : text;
}

/** Remove only physical newlines escaped by this interpreter. A quoted literal or a comment keeps its newline. */
export function logicalShellLine(text: string, style: ShellStyle): string | undefined {
  if (!/[\\^`](?:\r?\n|$)/.test(text)) return text;
  const joins: Span[] = [];
  if (shellMask(text, style, false, joins) === undefined) return;
  let pos = 0, joined = '';
  for (const { from, to } of joins) { joined += text.slice(pos, from); pos = to; }
  return pos ? joined + text.slice(pos) : text;
}

/** Loop extents in a data-masked command. Unknown compound syntax leaves the old conservative guard in force. */
export function loopSpans(mask: string, style: 'sh' | 'ps' | 'cmd'): Span[] | undefined {
  const loops: Span[] = [];
  if (style === 'sh') {
    const stack: number[] = [];
    for (const m of mask.matchAll(/(?:^|[;\n&|({]|(?:\b(?:do|then|else|elif)\b))\s*(while|until|for|select|done)\b/g)) {
      if (m[1] !== 'done') stack.push(m.index!);
      else {
        const from = stack.pop();
        if (from === undefined) return;
        loops.push({ from, to: m.index! + m[0].length });
      }
    }
    return stack.length ? undefined : loops;
  }
  const close = (at: number, left: string, right: string) => {
    let depth = 0;
    for (let i = at; i < mask.length; i++) {
      if (mask[i] === left) depth++;
      if (mask[i] === right && --depth === 0) return i + 1;
    }
    return -1;
  };
  if (style === 'ps') {
    const conditions = new Set<number>();
    for (const m of mask.matchAll(/\b(while|for|foreach)\s*\(|\bdo\s*\{/gi)) {
      if (conditions.has(m.index!)) continue;
      let body = m.index! + m[0].length - 1;
      if (m[1]) {
        body = close(body, '(', ')');
        if (body < 0) return;
        while (body < mask.length && /\s/.test(mask[body])) body++;
        if (mask[body] !== '{') return;
      }
      const end = close(body, '{', '}');
      if (end < 0) return;
      loops.push({ from: m.index!, to: end });
      if (!m[1]) {
        const suffix = /^\s*while\b/i.exec(mask.slice(end));
        if (suffix) conditions.add(end + suffix[0].length - 5);
      }
    }
    return loops;
  }
  for (const m of mask.matchAll(/\bfor\s+(?=(?:\/[lfdr]\b|%))/gi)) {
    const header = /^[^\n]*?\bin\s*\(/i.exec(mask.slice(m.index!));
    if (!header) return;
    const end = close(m.index! + header[0].length - 1, '(', ')');
    const start = end >= 0 && /^\s*do\s+/i.exec(mask.slice(end));
    if (!start) return;
    const body = end + start[0].length;
    const to = mask[body] === '(' ? close(body, '(', ')') : body + /^[^&|\n]*/.exec(mask.slice(body))![0].length;
    if (to < 0) return;
    loops.push({ from: body, to });
  }
  return loops;
}

/** Split only at outer list separators. Keep a list containing || together and leave unfamiliar syntax to the shell. */
export function shellSpans(text: string): Span[] | undefined {
  if (text.includes("$'") || /(?:^|[\s;])set\s+(?:[-+]\w*x\w*|-o\s+xtrace)\b/.test(text)) return;
  const mask = shellMask(text);
  if (!mask || /(?:^|[\s;])(?:trap|exec|set\s+[-+]\w*x|shopt|alias|unfunction)\b|\b(?:PIPESTATUS|pipestatus|__fv_\w+)\b|\$_\b/.test(mask)) return;
  // A failed conditional is exempt from errexit. Returning its status from a new function is not.
  if (/\bset\s+(?:-\w*e\w*|-o\s+errexit)\b/.test(mask) && /&&|\|\||(?:^|[\s;])!\s/.test(mask)) return;
  const spans: Span[] = [], close: string[] = [];
  let start = 0, last = 0, and: number[] = [], or = false, continuation = false, expecting = true;
  const add = (a: number, b: number) => {
    while (a < b && /\s/.test(mask[a])) a++;
    while (b > a && /\s/.test(mask[b - 1])) b--;
    if (a < b) spans.push({ from: a, to: b });
  };
  const flush = (end: number) => {
    if (!or) for (const at of and) { add(start, at); start = at + 2; }
    add(start, end); and = []; or = false;
  };
  const tokens = /\{[\w.,-]+\}|\[\[|\]\]|&&|\|\||[;&|]&|[<>]&|&>>?|;;|[(){};|&\n]|[^\s(){};|&<>\[\]]+|\S/g;
  for (const m of mask.matchAll(tokens)) {
    const t = m[0], i = m.index!;
    if (t === '\n' && (continuation || close.length)) { if (!continuation) expecting = true; continue; }
    if (t !== '\n') continuation = false;
    if ((t === '}' || t === '{') && !/^[\s;|&()]?$/.test(mask[i + 1] ?? '') && mask[i - 1] !== '$') return;
    if (close.length && t === close.at(-1) && ([')', '}', ']]'].includes(t) || expecting || t === 'esac')) { close.pop(); expecting = false; }
    else if (t === '(' || t === '{' || t === '[[') { close.push(t === '(' ? ')' : t === '{' ? '}' : ']]'); expecting = true; }
    else if (t === ')' && close.includes('esac')) { expecting = true; }
    else if ([')', '}', ']]'].includes(t)) return;
    else if (expecting && /^(if|case|while|until|for|select)$/.test(t)) { close.push(t === 'if' ? 'fi' : t === 'case' ? 'esac' : 'done'); expecting = true; }
    else if (t === ';' || t === '&' || t === '\n') {
      if (!close.length) {
        if (t === '&' && and.length) return;
        flush(i); start = i + t.length;
      }
      expecting = true;
    } else if (t === '&&' || t === '||' || t === '|' || t === '|&') {
      if (!close.length) { if (t === '&&') and.push(i); if (t === '||') or = true; }
      continuation = true; expecting = true;
    } else if (t === ';&' || t === ';;') { if (!close.includes('esac')) return; expecting = true; }
    else expecting = /^(?:then|else|elif|do|!)$/.test(t);
    last = i + t.length;
  }
  if (close.length || continuation || /\)\s*\n\s*\{/.test(mask) || /^\s*(?:function\s+\S+\s*\n|#!)/m.test(mask)) return;
  flush(last);
  return spans.length > 1 ? spans : undefined;
}

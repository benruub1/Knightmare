// Minimal LaTeX-to-MathML renderer for the statistics metrics reference.
// MathML is a native, dependency-free alternative to KaTeX/MathJax and lets
// browsers typeset fractions, subscripts, superscripts and big operators
// accessibly. Only the small subset of LaTeX used by the metric reference is
// supported; the original source is kept in `data-latex` for reference.

const MATH_NS = 'http://www.w3.org/1998/Math/MathML';

function mathEl<K extends keyof MathMLElementTagNameMap>(
  name: K,
  text?: string,
): MathMLElementTagNameMap[K] {
  const element = document.createElementNS(MATH_NS, name);
  if (text !== undefined) element.textContent = text;
  return element;
}

function row(children: Node[]): Element {
  if (children.length === 1) return children[0] as Element;
  const mrow = mathEl('mrow');
  for (const child of children) mrow.append(child);
  return mrow;
}

const SYMBOLS: Record<string, string> = {
  times: '×',
  cdot: '·',
  pm: '±',
  mp: '∓',
  le: '≤',
  leq: '≤',
  ge: '≥',
  geq: '≥',
  ne: '≠',
  neq: '≠',
  approx: '≈',
  equiv: '≡',
  sim: '∼',
  infty: '∞',
  sum: '∑',
  prod: '∏',
  int: '∫',
  Delta: 'Δ',
  delta: 'δ',
  sigma: 'σ',
  mu: 'μ',
  alpha: 'α',
  beta: 'β',
  gamma: 'γ',
  lambda: 'λ',
  pi: 'π',
  to: '→',
  rightarrow: '→',
  leftarrow: '←',
  in: '∈',
  mid: '∣',
  ldots: '…',
  cdots: '⋯',
  percent: '%',
  lvert: '|',
  rvert: '|',
  vert: '|',
};

const OPERATOR_SYMBOLS = new Set([
  'times', 'cdot', 'pm', 'mp', 'le', 'leq', 'ge', 'geq', 'ne', 'neq',
  'approx', 'equiv', 'in', 'mid', 'to', 'rightarrow', 'leftarrow',
  'sum', 'prod', 'int', 'max', 'min',
]);

class LatexMathParser {
  private pos = 0;

  constructor(private readonly source: string) {}

  parse(): Element {
    const children = this.parseRow();
    return row(children);
  }

  private peek(): string | undefined {
    return this.source[this.pos];
  }

  private skipSpaces(): void {
    while (this.peek() !== undefined && /\s/.test(this.peek()!)) this.pos += 1;
  }

  private parseRow(stopAtBrace = false, stopAtRight = false): Node[] {
    const nodes: Node[] = [];
    for (;;) {
      this.skipSpaces();
      const char = this.peek();
      if (char === undefined) break;
      if (stopAtBrace && char === '}') break;
      if (stopAtRight && this.isCommand('right')) break;
      const node = this.parseScripted();
      if (node) nodes.push(node);
    }
    return nodes;
  }

  private isCommand(name: string): boolean {
    if (this.peek() !== '\\') return false;
    return /^\\([A-Za-z]+)/.exec(this.source.slice(this.pos))?.[1] === name;
  }

  /** Read the delimiter after \left or \right, including escaped ones. */
  private parseDelimiter(): string {
    this.skipSpaces();
    const char = this.peek();
    if (char === undefined) return '';
    if (char === '\\') {
      const command = this.readCommand();
      return SYMBOLS[command] ?? command;
    }
    this.pos += 1;
    return char === '-' ? '−' : char;
  }

  /** A stretchy MathML fence so paired absolute-value bars match the
   *  height of the expression between them. */
  private fence(symbol: string, form: 'prefix' | 'postfix'): Element {
    const mo = mathEl('mo', symbol);
    mo.setAttribute('fence', 'true');
    mo.setAttribute('stretchy', 'true');
    mo.setAttribute('symmetric', 'true');
    mo.setAttribute('form', form);
    return mo;
  }

  private parseScripted(): Element | null {
    let base = this.parsePrimary();
    if (!base) return null;
    let sub: Element | null = null;
    let sup: Element | null = null;
    for (;;) {
      this.skipSpaces();
      const char = this.peek();
      if (char === '_' && sub === null) {
        this.pos += 1;
        sub = this.parseScriptArgument();
      } else if (char === '^' && sup === null) {
        this.pos += 1;
        sup = this.parseScriptArgument();
      } else {
        break;
      }
    }
    if (sub && sup) {
      const node = mathEl('msubsup');
      node.append(base, sub, sup);
      return node;
    }
    if (sub) {
      const node = mathEl('msub');
      node.append(base, sub);
      return node;
    }
    if (sup) {
      const node = mathEl('msup');
      node.append(base, sup);
      return node;
    }
    return base;
  }

  private parseScriptArgument(): Element {
    this.skipSpaces();
    if (this.peek() === '{') {
      this.pos += 1;
      const children = this.parseRow(true);
      if (this.peek() === '}') this.pos += 1;
      return row(children);
    }
    const primary = this.parsePrimary();
    return primary ?? mathEl('mrow');
  }

  private parseGroupArgument(): Element {
    this.skipSpaces();
    if (this.peek() === '{') {
      this.pos += 1;
      const children = this.parseRow(true);
      if (this.peek() === '}') this.pos += 1;
      return row(children);
    }
    const primary = this.parsePrimary();
    return primary ?? mathEl('mrow');
  }

  private readCommand(): string {
    // Called with this.pos at the backslash.
    this.pos += 1;
    const start = this.pos;
    while (this.pos < this.source.length && /[A-Za-z]/.test(this.source[this.pos]!)) {
      this.pos += 1;
    }
    if (this.pos === start) {
      const single = this.source[this.pos] ?? '';
      this.pos += 1;
      return single;
    }
    return this.source.slice(start, this.pos);
  }

  private readRawGroup(): string {
    this.skipSpaces();
    if (this.peek() !== '{') {
      const next = this.peek() ?? '';
      if (next) this.pos += 1;
      return next;
    }
    this.pos += 1;
    let depth = 1;
    let text = '';
    while (this.pos < this.source.length && depth > 0) {
      const char = this.source[this.pos]!;
      this.pos += 1;
      if (char === '{') {
        depth += 1;
        text += char;
      } else if (char === '}') {
        depth -= 1;
        if (depth > 0) text += char;
      } else {
        text += char;
      }
    }
    return text;
  }

  private parsePrimary(): Element | null {
    this.skipSpaces();
    const char = this.peek();
    if (char === undefined) return null;
    if (char === '{') {
      this.pos += 1;
      const children = this.parseRow(true);
      if (this.peek() === '}') this.pos += 1;
      return row(children);
    }
    if (char === '\\') {
      const command = this.readCommand();
      if (command === 'frac') {
        const numerator = this.parseGroupArgument();
        const denominator = this.parseGroupArgument();
        const node = mathEl('mfrac');
        node.append(numerator, denominator);
        return node;
      }
      if (command === 'text' || command === 'operatorname' || command === 'mathrm') {
        return mathEl(
          'mtext',
          this.readRawGroup().replace(/\\([%_$#&{}])/g, '$1'),
        );
      }
      if (command === 'sqrt') {
        this.skipSpaces();
        if (this.peek() === '[') {
          // Optional root index is uncommon here; skip it.
          while (this.pos < this.source.length && this.source[this.pos] !== ']') this.pos += 1;
          if (this.peek() === ']') this.pos += 1;
        }
        const body = this.parseGroupArgument();
        const node = mathEl('msqrt');
        node.append(body);
        return node;
      }
      if (command === 'bar') {
        const body = this.parseGroupArgument();
        const node = mathEl('mover');
        node.setAttribute('accent', 'true');
        node.append(body, mathEl('mo', '¯'));
        return node;
      }
      if (command === 'left') {
        const open = this.parseDelimiter();
        const children = this.parseRow(false, true);
        let close = '';
        this.skipSpaces();
        if (this.isCommand('right')) {
          this.readCommand();
          close = this.parseDelimiter();
        }
        const fenced = mathEl('mrow');
        if (open && open !== '.') fenced.append(this.fence(open === 'lvert' || open === 'rvert' ? '|' : open, 'prefix'));
        for (const child of children) fenced.append(child);
        if (close && close !== '.') fenced.append(this.fence(close === 'lvert' || close === 'rvert' ? '|' : close, 'postfix'));
        return fenced;
      }
      if (command === 'right') {
        // Unmatched \right: consume its delimiter instead of leaking text.
        this.parseDelimiter();
        return null;
      }
      if (command === 'big' || command === 'Big' || command === 'bigg' || command === 'Bigg') {
        this.skipSpaces();
        const delimiter = this.peek();
        if (delimiter === undefined) return null;
        this.pos += 1;
        return mathEl('mo', delimiter === '-' ? '−' : delimiter);
      }
      if (command === ',' || command === 'quad' || command === 'qquad' || command === ';' || command === '!') {
        const space = mathEl('mspace');
        space.setAttribute('width', command === 'qquad' ? '2em' : command === 'quad' ? '1em' : '0.25em');
        return space;
      }
      if (command === '%' || command === 'percent') return mathEl('mo', '%');
      if (command === 'max' || command === 'min') return mathEl('mo', command);
      const symbol = SYMBOLS[command];
      if (symbol !== undefined) {
        const node = mathEl(OPERATOR_SYMBOLS.has(command) ? 'mo' : 'mi', symbol);
        if (command === 'sum' || command === 'prod' || command === 'int') {
          node.setAttribute('largeop', 'true');
        }
        return node;
      }
      // Unknown command: keep it visible rather than dropping content.
      return mathEl('mi', command);
    }
    if (/[0-9]/.test(char) || (char === '.' && /[0-9]/.test(this.source[this.pos + 1] ?? ''))) {
      const match = /^[0-9]+(?:\.[0-9]+)?/.exec(this.source.slice(this.pos));
      const text = match ? match[0] : char;
      this.pos += text.length;
      return mathEl('mn', text);
    }
    if (/[A-Za-z]/.test(char)) {
      this.pos += 1;
      return mathEl('mi', char);
    }
    this.pos += 1;
    const mapped =
      char === '-'
        ? '−'
        : char === '*'
          ? '×'
          : char;
    return mathEl('mo', mapped);
  }
}

/**
 * Render a LaTeX-style formula as accessible MathML inside a wrapper element.
 * `container` is replaced with a `.statistics-metrics__formula` block that
 * carries the original source in `data-latex`.
 */
export function renderFormula(container: HTMLElement, latex: string): HTMLElement {
  container.innerHTML = '';
  const wrapper = document.createElement('div');
  wrapper.className = 'statistics-metrics__formula';
  wrapper.dataset.latex = latex;
  const math = document.createElementNS(MATH_NS, 'math');
  math.setAttribute('xmlns', MATH_NS);
  math.setAttribute('display', 'block');
  math.setAttribute('aria-label', latex);
  const parsed = new LatexMathParser(latex).parse();
  math.append(parsed);
  wrapper.append(math);
  container.append(wrapper);
  return wrapper;
}

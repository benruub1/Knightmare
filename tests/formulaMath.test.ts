import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
if (!('document' in globalThis)) {
  (globalThis as Record<string, unknown>).document = dom.window.document;
}
const doc = dom.window.document;

import { renderFormula } from '../src/analysis/formulaMath';
import { METRIC_REFERENCES } from '../src/analysis/metricsReference';

const render = (latex: string): HTMLElement => {
  const container = doc.createElement('div');
  renderFormula(container, latex);
  return container;
};

const fences = (root: ParentNode): Element[] =>
  [...root.querySelectorAll('mo')].filter(mo => mo.getAttribute('fence') === 'true');

test('paired absolute-value bars are stretchy fences wrapping the expression', () => {
  const volatility = METRIC_REFERENCES.find(metric => metric.id === 'volatility')!;
  const container = render(volatility.formula);
  const math = container.querySelector('math')!;
  assert.equal(math.getAttribute('aria-label'), volatility.formula);

  const bars = fences(math).filter(mo => mo.textContent === '|');
  assert.equal(bars.length, 2, 'both absolute-value bars are fences');
  for (const bar of bars) {
    assert.equal(bar.getAttribute('stretchy'), 'true');
    assert.equal(bar.getAttribute('symmetric'), 'true');
    assert.equal(bar.getAttribute('fence'), 'true');
  }
  assert.deepEqual(
    bars.map(bar => bar.getAttribute('form')),
    ['prefix', 'postfix'],
  );
  // Both bars and their divided/subscripted contents live in one mrow so
  // MathML sizes the fences to the full height of the enclosed expression.
  const fencedRow = bars[0]!.parentElement!;
  assert.equal(fencedRow.tagName.toLowerCase(), 'mrow');
  assert.equal(fencedRow.lastElementChild, bars[1]);
  assert.ok(fencedRow.children.length > 2, 'expression sits between the fences');
  assert.ok(
    [...fencedRow.children].some(child => child.tagName.toLowerCase() === 'msub'),
    'subscripted terms are inside the fenced row',
  );
  assert.ok(
    [...fencedRow.children].some(child => child.tagName.toLowerCase() === 'mo' && child.textContent === '−'),
    'subtraction stays inside the absolute-value expression',
  );
});

test('all paired delimiters in the metrics reference render as fenced rows without leaking commands', () => {
  for (const metric of METRIC_REFERENCES) {
    if (!metric.formula.includes('\\left')) continue;
    const container = render(metric.formula);
    const math = container.querySelector('math')!;
    assert.ok(fences(math).length >= 2, `${metric.id} has paired fence elements`);
    for (const bad of [...math.querySelectorAll('mi')]) {
      assert.notEqual(bad.textContent, 'left', `${metric.id} does not leak \\left`);
      assert.notEqual(bad.textContent, 'right', `${metric.id} does not leak \\right`);
    }
  }
  const ame = METRIC_REFERENCES.find(metric => metric.id === 'volatilityEffectAme')!;
  const brackets = fences(render(ame.formula).querySelector('math')!).map(mo => mo.textContent);
  assert.deepEqual(brackets, ['[', ']']);
});

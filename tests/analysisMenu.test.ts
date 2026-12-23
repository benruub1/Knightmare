// The Analysis hover menu mirrors Library: one entry per template, in the
// order configured in Settings. The default page is marked with a star.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import { renderAnalysisMenu } from '../src/analysisMenu';
import { createDefaultPages, createPage, type AnalysisPage } from '../src/layout/layoutModel';

const setup = (): { menu: HTMLElement; doc: Document } => {
  const dom = new JSDOM('<!doctype html><div data-analysis-menu></div>');
  const menu = dom.window.document.querySelector<HTMLElement>('[data-analysis-menu]')!;
  return { menu, doc: dom.window.document };
};

const entries = (menu: HTMLElement): HTMLAnchorElement[] => [
  ...menu.querySelectorAll<HTMLAnchorElement>('a'),
];

test('the menu follows the saved page order and marks the default', () => {
  const { menu } = setup();
  const pages: AnalysisPage[] = [
    createPage('analysis', 'Analysis', 'analysis'),
    createPage('analysis', 'Study', 'study'),
    createPage('editor', 'Board editor', 'editor'),
  ];

  renderAnalysisMenu(menu, { pages, defaultPageId: 'study', currentPageId: 'analysis' });

  assert.deepEqual(
    entries(menu).map(link => link.dataset.pageId),
    ['analysis', 'study', 'editor'],
  );
  assert.deepEqual(
    entries(menu).map(link => link.textContent),
    ['Analysis', 'Study★', 'Board editor'],
  );
});

test('each entry opens the Analysis view for its own template', () => {
  const { menu } = setup();
  const { pages, defaultPageId } = createDefaultPages();

  renderAnalysisMenu(menu, { pages, defaultPageId, currentPageId: defaultPageId });

  const links = entries(menu);
  assert.equal(links.length, pages.length);
  for (const link of links) {
    assert.equal(link.dataset.view, 'analysis');
    assert.equal(link.getAttribute('href'), '#');
    assert.equal(link.getAttribute('role'), 'menuitem');
    assert.ok(link.dataset.pageId);
  }
});

test('the open template is the only highlighted entry', () => {
  const { menu } = setup();
  const { pages, defaultPageId } = createDefaultPages();

  renderAnalysisMenu(menu, { pages, defaultPageId, currentPageId: 'editor' });

  const active = entries(menu).filter(link => link.classList.contains('active'));
  assert.deepEqual(
    active.map(link => link.dataset.pageId),
    ['editor'],
  );
  assert.equal(active[0]!.getAttribute('aria-current'), 'page');
  assert.equal(
    entries(menu).find(link => link.dataset.pageId === defaultPageId)?.hasAttribute('aria-current'),
    false,
  );
});

test('only the default entry carries the star marker', () => {
  const { menu } = setup();
  const { pages, defaultPageId } = createDefaultPages();

  renderAnalysisMenu(menu, { pages, defaultPageId });

  const stars = entries(menu).map(link => link.querySelector('.topnav__dropdown-default'));
  assert.equal(stars.filter(Boolean).length, 1);
  const starred = entries(menu).find(link => link.dataset.pageId === defaultPageId)!;
  assert.equal(starred.querySelector('.topnav__dropdown-default')?.textContent, '★');
  assert.equal(starred.querySelector('.topnav__dropdown-default')?.getAttribute('title'), 'Default template');
});

test('re-rendering replaces stale entries instead of appending', () => {
  const { menu } = setup();
  const { pages, defaultPageId } = createDefaultPages();

  renderAnalysisMenu(menu, { pages, defaultPageId });
  const first = entries(menu).length;
  renderAnalysisMenu(menu, { pages: pages.slice(0, 1), defaultPageId });

  assert.equal(first, pages.length);
  assert.equal(entries(menu).length, 1);
});

test('a missing default id falls back to the supplied order', () => {
  const { menu } = setup();
  const pages = [
    createPage('analysis', 'First', 'first'),
    createPage('editor', 'Second', 'second'),
  ];

  renderAnalysisMenu(menu, { pages, defaultPageId: 'gone' });

  assert.deepEqual(
    entries(menu).map(link => link.dataset.pageId),
    ['first', 'second'],
  );
  assert.equal(menu.querySelector('.topnav__dropdown-default'), null);
});

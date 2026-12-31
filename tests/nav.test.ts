// Navigation bar structure and behavior, driven by the real index.html
// shell (read via process.cwd(), same fixture pattern as pgn.test.ts) so
// the tests fail if markup and behavior drift apart.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { JSDOM } from 'jsdom';

import { initNav } from '../src/nav';

let dom: JSDOM;
let doc: Document;
let selected: string[];
let pageIds: Array<string | undefined>;
let clicks: number;
let nav: ReturnType<typeof initNav>;

const click = (el: Element): void => {
  el.dispatchEvent(
    new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }),
  );
};

before(() => {
  const htmlPath = join(process.cwd(), 'index.html');
  assert.ok(existsSync(htmlPath), `index.html missing at ${htmlPath}`);
  dom = new JSDOM(readFileSync(htmlPath, 'utf8'));
  doc = dom.window.document;
  selected = [];
  pageIds = [];
  clicks = 0;
  nav = initNav(doc, {
    onSelect: (view, pageId) => {
      clicks += 1;
      selected.push(view);
      pageIds.push(pageId);
    },
  });
});
test('nav: header exposes brand, three section groups, and a settings link', () => {
  const header = doc.querySelector('header#top.site-header');
  assert.ok(header, 'header#top missing');

  const brand = header!.querySelector<HTMLAnchorElement>('.site-title[data-view="analysis"]');
  assert.ok(brand, 'brand link missing');
  assert.ok(brand!.querySelector('img.site-title__logo')?.getAttribute('src')?.includes('Knightmare_logo.png'));
  assert.equal(brand!.querySelector('.site-title__name')?.textContent, 'Knightmare');

  const items = [...header!.querySelectorAll<HTMLElement>('.topnav > a, .topnav__group > a')];
  assert.deepEqual(
    items.map(a => a.textContent?.trim()),
    ['Analysis', 'Library', 'Players', 'Statistics'],
  );
  for (const item of items) {
    if (item.textContent?.includes('Library')) continue;
    assert.ok(item.querySelector('svg'), `icon missing on ${item.textContent}`);
  }

  const dropdown = header!.querySelector<HTMLElement>('[aria-label="Library sections"]')!;
  assert.ok(dropdown, 'Library hover menu missing');
  assert.deepEqual(
    [...dropdown.querySelectorAll('a')].map(a => a.textContent?.trim()),
    ['Games', 'Studies', 'Positions'],
  );
  assert.equal(dropdown.querySelector<HTMLElement>('[data-view="games"]')?.getAttribute('href'), '#');

  const analysisGroup = header!.querySelector<HTMLElement>('.topnav__group [data-nav-group="analysis"]')!;
  assert.ok(analysisGroup, 'Analysis is a hover group');
  assert.equal(analysisGroup.getAttribute('href'), '#');
  const analysisMenu = header!.querySelector<HTMLElement>('[data-analysis-menu]')!;
  assert.ok(analysisMenu, 'Analysis hover menu missing');
  assert.equal(analysisMenu.getAttribute('aria-label'), 'Analysis pages');

  const settings = header!.querySelector<HTMLAnchorElement>('.site-buttons a.icon-btn[data-view="settings"]');
  assert.ok(settings, 'settings link missing');
  assert.equal(settings!.getAttribute('aria-label'), 'Settings');
  assert.equal(settings!.getAttribute('title'), 'Settings');
  assert.equal(settings!.getAttribute('href'), '#');
  assert.equal(settings!.querySelectorAll('svg path').length, 3, 'settings icon is a menu');
});

test('nav: implemented sections are enabled, including Statistics', () => {
  const topnav = doc.querySelector('.topnav')!;
  const enabled = [...topnav.querySelectorAll('.topnav > a[data-view], .topnav__group > a[data-view]')];
  assert.deepEqual(
    enabled.map(el => el.getAttribute('data-view')),
    ['analysis', 'games', 'players', 'statistics'],
    'top-level sections are analysis + library (opening Games) + players + statistics',
  );
  assert.deepEqual(
    [...doc.querySelectorAll('[aria-label="Library sections"] [data-view]')].map(el =>
      el.getAttribute('data-view'),
    ),
    ['games', 'study', 'library'],
    'games, studies, and positions live under the Library menu',
  );

  const soon = [...topnav.querySelectorAll<HTMLElement>('a:not([data-view])')];
  assert.equal(soon.length, 0, 'no inert placeholders remain in the top navigation');
  for (const link of soon) {
    assert.equal(link.getAttribute('aria-disabled'), 'true');
    assert.equal(link.getAttribute('href'), null, 'disabled links must not be focusable');
    assert.equal(link.getAttribute('title'), 'Not yet available');
  }

  const settings = doc.querySelector('.site-buttons a.icon-btn[data-view="settings"]')!;
  assert.equal(settings.getAttribute('aria-disabled'), null, 'Settings is implemented');
});

test('nav: selecting Analysis fires onSelect and keeps its active state', () => {
  selected = [];
  clicks = 0;
  const analysis = doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!;
  // dispatch from the inner label: delegation must resolve through closest()
  click(analysis.querySelector('span')!);
  assert.deepEqual(selected, ['analysis']);
  assert.equal(clicks, 1);
  assert.ok(analysis.classList.contains('active'));
  assert.equal(analysis.getAttribute('aria-current'), 'page');
});

test('nav: brand click selects the Analysis view', () => {
  selected = [];
  click(doc.querySelector('.site-title')!);
  assert.deepEqual(selected, ['analysis']);
});

test('nav: a programmatic view change moves the active highlight', () => {
  const library = doc.querySelector<HTMLElement>('.topnav__group > a[data-nav-group="library"]')!;
  const games = doc.querySelector<HTMLElement>('[aria-label="Library sections"] [data-view="games"]')!;
  click(games);
  assert.ok(library.classList.contains('active'));
  // Opening a game from the library switches the panel to Analysis; the
  // navigation must follow instead of still showing Library.
  nav.setActive('analysis');
  assert.equal(library.classList.contains('active'), false);
  assert.equal(library.getAttribute('aria-current'), null);
  const analysis = doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!;
  assert.ok(analysis.classList.contains('active'));
  assert.equal(analysis.getAttribute('aria-current'), 'page');
});

test('nav: library sub-sections keep the Library group active', () => {
  selected = [];
  const library = doc.querySelector<HTMLElement>('.topnav__group > a[data-nav-group="library"]')!;
  const games = doc.querySelector<HTMLElement>('[aria-label="Library sections"] [data-view="games"]')!;
  click(games);
  assert.deepEqual(selected, ['games']);
  assert.ok(library.classList.contains('active'));
  assert.ok(games.classList.contains('active'));
  assert.equal(games.getAttribute('aria-current'), 'page');
  const positions = doc.querySelector<HTMLElement>('[aria-label="Library sections"] [data-view="library"]')!;
  click(positions);
  assert.deepEqual(selected, ['games', 'library']);
  assert.ok(positions.classList.contains('active'));
  click(doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!);
});

test('nav: clicking Library opens Games and moves the active state', () => {
  selected = [];
  const library = doc.querySelector<HTMLElement>('.topnav__group > a[data-nav-group="library"]')!;
  click(library.querySelector('span')!);
  assert.deepEqual(selected, ['games']);
  assert.ok(library.classList.contains('active'));
  assert.equal(library.getAttribute('aria-current'), 'page');
  const analysis = doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!;
  assert.equal(analysis.classList.contains('active'), false);
  // restore for the remaining tests
  click(analysis);
  assert.ok(analysis.classList.contains('active'));
});

test('nav: disabled sections stay inert while Settings navigates', () => {
  selected = [];
  clicks = 0;
  const active = doc.querySelector('.topnav > a.active, .topnav__group > a.active');
  for (const link of doc.querySelectorAll('.topnav > a:not([data-view])')) click(link);
  assert.deepEqual(selected, [], 'disabled items must be inert');
  assert.equal(clicks, 0);
  assert.equal(
    doc.querySelector('.topnav > a.active, .topnav__group > a.active'),
    active,
    'active state must be unchanged by disabled clicks',
  );

  const settings = doc.querySelector<HTMLElement>('.site-buttons [data-view="settings"]')!;
  click(settings);
  assert.deepEqual(selected, ['settings']);
  assert.equal(clicks, 1);
  assert.ok(settings.classList.contains('active'));
  assert.equal(settings.getAttribute('aria-current'), 'page');
  // restore Analysis for the remaining tests
  click(doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!);
});

test('nav: Library dropdown is dismissed on selection and reopens after mouseleave', () => {
  const group = doc.querySelector<HTMLElement>('.topnav__group [data-nav-group="library"]')!.closest<HTMLElement>('.topnav__group')!;
  const item = group.querySelector<HTMLElement>('.topnav__dropdown [data-view="games"]')!;
  click(item);
  assert.ok(group.classList.contains('dropdown-dismissed'), 'selection closes the dropdown');
  group.dispatchEvent(new dom.window.MouseEvent('mouseleave', { bubbles: false }));
  assert.equal(group.classList.contains('dropdown-dismissed'), false, 'leaving re-arms hover');
  click(doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!);
});

test('nav: a future section slots in via data-view and takes the active state', () => {
  selected = [];
  const topnav = doc.querySelector('.topnav')!;
  const future = doc.createElement('a');
  future.setAttribute('data-view', 'study');
  future.setAttribute('href', '#');
  topnav.appendChild(future);

  click(future);
  assert.deepEqual(selected, ['study']);
  assert.ok(future.classList.contains('active'));
  assert.equal(future.getAttribute('aria-current'), 'page');
  const analysis = doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!;
  assert.equal(analysis.classList.contains('active'), false, 'active must move off Analysis');
  assert.equal(analysis.hasAttribute('aria-current'), false);

  // back again
  click(analysis);
  assert.deepEqual(selected, ['study', 'analysis']);
  assert.ok(analysis.classList.contains('active'));
  future.remove();
});

test('nav: analysis template entries pass their page id and keep the group active', () => {
  selected = [];
  pageIds = [];
  clicks = 0;
  const menu = doc.querySelector<HTMLElement>('[data-analysis-menu]')!;
  const link = doc.createElement('a');
  link.href = '#';
  link.dataset.view = 'analysis';
  link.dataset.pageId = 'editor';
  link.textContent = 'Board editor';
  menu.append(link);

  click(link);
  assert.deepEqual(selected, ['analysis']);
  assert.deepEqual(pageIds, ['editor']);
  const anchor = doc.querySelector<HTMLElement>('.topnav [data-nav-group="analysis"]')!;
  assert.ok(anchor.classList.contains('active'));
  assert.equal(anchor.getAttribute('aria-current'), 'page');
  assert.equal(
    link.classList.contains('active'),
    false,
    'template entries are marked by the controller render pass, not setActive',
  );

  link.remove();
  click(anchor);
  assert.deepEqual(selected, ['analysis', 'analysis']);
  assert.deepEqual(pageIds, ['editor', undefined], 'the section anchor opens the default');
});

test('nav: locking blocks navigation and dropdowns during layout editing', () => {
  selected = [];
  clicks = 0;
  nav.setLocked(true);
  assert.equal(nav.isLocked(), true);
  assert.ok(doc.body.classList.contains('layout-editing'));
  click(doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!);
  click(doc.querySelector<HTMLElement>('.site-title')!);
  assert.deepEqual(selected, []);
  assert.equal(clicks, 0);

  nav.setLocked(false);
  assert.equal(nav.isLocked(), false);
  assert.equal(doc.body.classList.contains('layout-editing'), false);
  click(doc.querySelector<HTMLElement>('.site-title')!);
  assert.deepEqual(selected, ['analysis']);
});

test('nav: Statistics dropdown exposes Dashboard and Metrics and tracks the active sub-page', () => {
  selected = [];
  pageIds = [];
  const statisticsGroup = doc.querySelector<HTMLElement>('.topnav__group [data-nav-group="statistics"]')!;
  assert.ok(statisticsGroup, 'Statistics is a hover group');
  const menu = doc.querySelector<HTMLElement>('[aria-label="Statistics sections"]')!;
  assert.ok(menu, 'Statistics hover menu missing');
  const entries = [...menu.querySelectorAll<HTMLAnchorElement>('a[data-view="statistics"]')];
  assert.deepEqual(entries.map(entry => entry.textContent?.trim()), ['Dashboard', 'Metrics']);
  assert.deepEqual(entries.map(entry => entry.getAttribute('data-page-id')), ['dashboard', 'metrics']);

  const dashboard = entries[0]!;
  const metrics = entries[1]!;
  click(metrics);
  assert.deepEqual(selected, ['statistics']);
  assert.deepEqual(pageIds, ['metrics']);
  assert.ok(statisticsGroup.parentElement!.classList.contains('dropdown-dismissed'));
  assert.ok(statisticsGroup.classList.contains('active'));
  assert.equal(statisticsGroup.getAttribute('aria-current'), 'page');
  assert.equal(metrics.classList.contains('active'), true);
  assert.equal(metrics.getAttribute('aria-current'), 'page');
  assert.equal(dashboard.classList.contains('active'), false);

  nav.setActive('statistics', 'dashboard');
  assert.equal(dashboard.classList.contains('active'), true);
  assert.equal(metrics.classList.contains('active'), false);
  assert.ok(statisticsGroup.classList.contains('active'));

  // Clicking the section title opens the default Dashboard page.
  click(statisticsGroup.querySelector('span')!);
  assert.deepEqual(pageIds.slice(-1), [undefined]);
  nav.setActive('statistics', 'dashboard');
  assert.equal(dashboard.classList.contains('active'), true);
  click(doc.querySelector<HTMLElement>('.topnav [data-view="analysis"]')!);
});

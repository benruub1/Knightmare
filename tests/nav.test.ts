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
let clicks: number;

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
  clicks = 0;
  initNav(doc, {
    onSelect: view => {
      clicks += 1;
      selected.push(view);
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

  const dropdown = header!.querySelector<HTMLElement>('.topnav__dropdown')!;
  assert.ok(dropdown, 'Library hover menu missing');
  assert.deepEqual(
    [...dropdown.querySelectorAll('a')].map(a => a.textContent?.trim()),
    ['Games', 'Studies', 'Positions'],
  );
  assert.equal(dropdown.querySelector<HTMLElement>('[data-view="games"]')?.getAttribute('href'), '#');

  const tabs = doc.querySelector<HTMLElement>('.library-tabs')!;
  assert.equal(tabs.hidden, true, 'library tabs are hidden until Library is active');
  assert.deepEqual(
    [...tabs.querySelectorAll('a')].map(a => a.textContent?.trim()),
    ['Games', 'Studies', 'Positions'],
  );

  const settings = header!.querySelector<HTMLAnchorElement>('.site-buttons a.icon-btn[data-view="settings"]');
  assert.ok(settings, 'settings link missing');
  assert.equal(settings!.getAttribute('aria-label'), 'Settings');
  assert.equal(settings!.getAttribute('title'), 'Settings');
  assert.equal(settings!.getAttribute('href'), '#');
  assert.equal(settings!.querySelectorAll('svg path').length, 3, 'settings icon is a menu');
});

test('nav: implemented sections are enabled; Statistics stays an honest placeholder', () => {
  const topnav = doc.querySelector('.topnav')!;
  const enabled = [...topnav.querySelectorAll('.topnav > a[data-view], .topnav__group > a[data-view]')];
  assert.deepEqual(
    enabled.map(el => el.getAttribute('data-view')),
    ['analysis', 'games', 'players'],
    'top-level sections are analysis + library (opening Games) + players',
  );
  assert.deepEqual(
    [...doc.querySelectorAll('.library-tabs [data-view]')].map(el => el.getAttribute('data-view')),
    ['games', 'study', 'library'],
    'games, studies, and positions live under Library',
  );

  const soon = [...topnav.querySelectorAll<HTMLElement>('a:not([data-view])')];
  assert.equal(soon.length, 1, 'Statistics should be inert');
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

test('nav: library sub-sections keep the Library group active', () => {
  selected = [];
  const library = doc.querySelector<HTMLElement>('.topnav__group > a[data-nav-group="library"]')!;
  const games = doc.querySelector<HTMLElement>('.library-tabs [data-view="games"]')!;
  click(games);
  assert.deepEqual(selected, ['games']);
  assert.ok(library.classList.contains('active'));
  assert.ok(games.classList.contains('active'));
  assert.equal(games.getAttribute('aria-current'), 'page');
  const positions = doc.querySelector<HTMLElement>('.library-tabs [data-view="library"]')!;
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

// Shared hierarchy picker: tri-state derivation, all-collections behavior and
// independent filter state. No backend is needed; the tree is the contract.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

import {
  filterForSelection,
  filterFromTree,
  flattenLeaves,
  nodeState,
  renderHierarchyPicker,
  toggleNode,
} from '../src/hierarchyPicker';
import type { LibraryTree, LibraryTreeNode } from '../src/libraryDb';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
for (const key of ['document', 'HTMLElement', 'HTMLButtonElement', 'Element', 'Node', 'Event'] as const) {
  if (!(key in globalThis)) {
    (globalThis as Record<string, unknown>)[key] = (dom.window as unknown as Record<string, unknown>)[key];
  }
}

const node = (
  key: string,
  label: string,
  nodeType: string,
  filter: LibraryTreeNode['filter'] = {},
  children: LibraryTreeNode[] = [],
): LibraryTreeNode => ({
  key,
  label,
  nodeType,
  parentKey: null,
  gameCount: 0,
  filter,
  connected: null,
  children,
});

const tree = (): LibraryTree => ({
  roots: [
    node('all', 'All games', 'all'),
    node('otb', 'OTB', 'group', {}, [
      node('otb:games', 'OTB games', 'classification', { classification: 'otb' }),
      node('collection:c1', 'Club games', 'collection', { collectionIds: ['c1'] }, [
        node('collection:c2', 'Team matches', 'collection', { collectionIds: ['c2'] }),
      ]),
    ]),
    node('online', 'Online', 'group', {}, [
      node('online:lichess', 'Lichess', 'provider', { classification: 'online', provider: 'lichess' }),
      node('online:chesscom', 'Chess.com', 'provider', { classification: 'online', provider: 'chesscom' }),
    ]),
    node('custom', 'Custom', 'group', { custom: true }, [
      node('custom:uncollected', 'Unassigned games', 'custom', { custom: true }),
    ]),
  ],
});

const find = (nodes: LibraryTreeNode[], key: string): LibraryTreeNode => {
  const walk = (list: LibraryTreeNode[]): LibraryTreeNode | undefined => {
    for (const item of list) {
      if (item.key === key) return item;
      const found = walk(item.children);
      if (found) return found;
    }
    return undefined;
  };
  const found = walk(nodes);
  if (!found) throw new Error(`missing ${key}`);
  return found;
};

test('parent selection fills and clears every descendant', () => {
  const current = tree();
  const selected = new Set<string>();
  const online = find(current.roots, 'online');
  toggleNode(online, selected);
  assert.equal(nodeState(online, selected), 'full');
  assert.deepEqual([...selected].sort(), ['online:chesscom', 'online:lichess']);
  toggleNode(online, selected);
  assert.equal(nodeState(online, selected), 'empty');
  assert.equal(selected.size, 0);
});

test('child selection produces a half-filled ancestor derived from descendants', () => {
  const current = tree();
  const selected = new Set<string>(['online:lichess']);
  const online = find(current.roots, 'online');
  assert.equal(nodeState(online, selected), 'partial');
  selected.add('online:chesscom');
  assert.equal(nodeState(online, selected), 'full');
  const lichess = find(current.roots, 'online:lichess');
  toggleNode(lichess, selected);
  assert.equal(nodeState(online, selected), 'partial');
});

test('filter excludes one provider while including the other', () => {
  const current = tree();
  const filter = filterFromTree(current, ['online:lichess']);
  assert.deepEqual(filter.providers, ['lichess']);
  assert.ok(!filter.providers.includes('chesscom'));
  assert.deepEqual(filter.classifications, ['online']);
});

test('a scoped collection contributes only its collection id, never its scope', () => {
  // Mirrors the backend tree: a collection under an online provider
  // carries classification + providerIds as its scope. Selecting it alone
  // must not widen the filter to the whole classification/provider.
  const scoped: LibraryTree = {
    roots: [
      node('online', 'Online', 'group', {}, [
        node('online:lichess', 'Lichess', 'provider', {
          classification: 'online',
          providerIds: ['provider-system-lichess'],
        }, [
          node('collection:team', 'Team', 'collection', {
            collectionIds: ['team'],
            classification: 'online',
            providerIds: ['provider-system-lichess'],
          }),
        ]),
      ]),
    ],
  };
  const raw = filterFromTree(scoped, ['collection:team']);
  assert.deepEqual(raw.collectionIds, ['team']);
  assert.deepEqual(raw.classifications, []);
  assert.deepEqual(raw.providerIds, []);

  const viaSelection = filterForSelection(scoped, ['collection:team']);
  assert.deepEqual(viaSelection.collectionIds, ['team']);
  assert.deepEqual(viaSelection.classifications, []);
  assert.deepEqual(viaSelection.providerIds, []);

  // Selecting the provider itself still scopes to the whole provider.
  const provider = filterFromTree(scoped, ['online:lichess']);
  assert.deepEqual(provider.providerIds, ['provider-system-lichess']);
  assert.deepEqual(provider.classifications, ['online']);
});

test('nested custom collections and unassigned games derive correct filters', () => {
  const current = tree();
  const filter = filterFromTree(current, [
    'collection:c2',
    'custom:uncollected',
  ]);
  assert.deepEqual(filter.collectionIds, ['c2']);
  assert.equal(filter.custom, true);
  assert.ok(flattenLeaves(current.roots).includes('collection:c2'));
});

test('all-collections selection covers every leaf and can be cleared', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const controller = renderHierarchyPicker(container, tree(), [], () => {});
  assert.equal(container.querySelector('[data-node-key="all"]'), null, 'All games is not a filter option');
  const all = container.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(all.dataset.state, 'empty');
  all.click();
  assert.equal(
    container.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.dataset.state,
    'full',
  );
  assert.equal(controller.keys().length, flattenLeaves(tree().roots).length);
  container.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!.click();
  const refreshed = container.querySelector<HTMLButtonElement>('[data-action="hierarchy-all"]')!;
  assert.equal(refreshed.dataset.state, 'empty');
  assert.equal(controller.keys().length, 0);
  container.remove();
});

test('all three indicators share one fixed outer size', () => {
  const css = readFileSync(join(process.cwd(), 'src/app.css'), 'utf8');
  assert.match(
    css,
    /\.hierarchy-picker__bullet\s*\{[^}]*width:\s*0\.7rem;[^}]*height:\s*0\.7rem;/s,
    'the bullet has fixed width and height for every state',
  );
  const container = document.createElement('div');
  const controller = renderHierarchyPicker(container, tree(), ['online:lichess'], () => {});
  assert.ok(controller.keys().length > 0);
  for (const bullet of container.querySelectorAll('.hierarchy-picker__bullet')) {
    assert.equal(bullet.textContent, '', 'state is drawn, not encoded as a glyph');
    assert.ok(['empty', 'partial', 'full'].includes(bullet.getAttribute('data-state') ?? ''));
  }
  assert.ok(
    container.querySelector('.hierarchy-picker__bullet[data-state="partial"]'),
    'a partially selected ancestor renders the partial state',
  );
  container.remove();
});

test('separate pickers keep independent selection state', () => {
  const current = tree();
  const first = renderHierarchyPicker(document.createElement('div'), current, ['online:lichess'], () => {});
  const second = renderHierarchyPicker(document.createElement('div'), current, ['otb:games'], () => {});
  assert.deepEqual(first.filter().providers, ['lichess']);
  assert.deepEqual(second.filter().classifications, ['otb']);
  assert.deepEqual(second.filter().providers, []);
});

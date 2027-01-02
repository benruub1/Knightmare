// Move-games modal for user-created providers. Only providers of the same
// classification (excluding the source) are selectable; games keep their ids,
// PGNs, memberships and provenance — only the provider link changes.

import { dialogShell } from './dialogs';
import type { LibraryApi, LibraryTree, LibraryTreeNode } from './libraryDb';
import { providerIdOf, renderProviderPicker, selectableProviders } from './providerPicker';

export interface MoveGamesValues {
  sourceId: string;
  destinationId: string;
}

export interface MoveSource {
  id: string;
  name: string;
  classification: 'otb' | 'online';
  gameCount: number;
}

export function moveGamesDialog(source: MoveSource, tree: LibraryTree): Promise<MoveGamesValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'move-provider-games';

    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Move games';

    const summary = document.createElement('p');
    summary.className = 'cm-dialog-note';
    summary.textContent = `${source.name} · ${source.gameCount} ${source.gameCount === 1 ? 'game' : 'games'} currently assigned`;

    const allowed = (node: LibraryTreeNode): boolean =>
      node.menu?.classification === source.classification &&
      node.capabilities?.canContainGames === true &&
      providerIdOf(node) !== source.id;
    const choices = selectableProviders(tree, allowed);
    if (choices.length === 0) {
      summary.textContent += ' — no other destination of this type is available';
    }

    const destination = document.createElement('div');
    destination.className = 'hierarchy-picker';
    destination.dataset.field = 'destination-provider';
    const picker = renderProviderPicker(
      destination,
      tree,
      choices.length ? providerIdOf(choices[0]) : null,
      undefined,
      allowed,
    );

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const move = document.createElement('button');
    move.type = 'button';
    move.className = 'cm-btn cm-btn--primary';
    move.dataset.action = 'move-games';
    move.textContent = 'Move';
    move.disabled = choices.length === 0;
    actions.append(cancel, move);

    panel.append(heading, summary, destination, actions);

    const detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    function done(value: MoveGamesValues | null): void {
      detach();
      overlay.remove();
      resolve(value);
    }
    cancel.addEventListener('click', () => done(null));
    move.addEventListener('click', () => {
      const destinationId = picker.id();
      if (!destinationId) return;
      done({ sourceId: source.id, destinationId });
    });
  });
}

/** Prompt, persist, and report how many games were moved. */
export async function moveProviderGamesFromPrompt(
  api: LibraryApi,
  source: MoveSource,
  tree: LibraryTree,
): Promise<number | null> {
  const values = await moveGamesDialog(source, tree);
  if (!values) return null;
  return api.moveProviderGames(values.sourceId, values.destinationId);
}

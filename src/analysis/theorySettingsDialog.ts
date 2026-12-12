// Study selection overlay for Theory arrows. Mirrors the Library folder tree:
// collapsed categories, checkboxes, per-study overrides. Selection is
// persisted by StudyTheoryService and takes effect after the index rebuilds.

import { dialogShell } from '../dialogs';
import { library, type Folder, type Study } from '../libraryDb';
import { allStudies, type StudyTheoryService, type TheorySource } from './studyTheory';

const checkbox = (label: string, checked: boolean, title: string): HTMLInputElement => {
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.title = title;
  input.setAttribute('aria-label', label);
  return input;
};

const folderIcon = (): HTMLSpanElement => {
  const icon = document.createElement('span');
  icon.className = 'theory-tree__icon';
  icon.textContent = '📁';
  icon.setAttribute('aria-hidden', 'true');
  return icon;
};

export const openTheorySettings = async (
  service: StudyTheoryService,
  source: TheorySource = library,
  onApply?: () => void,
): Promise<void> => {
  const { overlay, panel } = dialogShell();
  panel.classList.add('theory-settings');
  const heading = document.createElement('h2');
  heading.textContent = 'Theory studies';
  const hint = document.createElement('p');
  hint.className = 'cm-hint';
  hint.textContent = 'Choose which studies contribute arrows to the current position.';
  const playerSide = document.createElement('button');
  playerSide.type = 'button';
  playerSide.className = 'theory-settings__player-side';
  playerSide.dataset.theoryPlayerSide = 'true';
  const bullet = document.createElement('span');
  bullet.className = 'theory-settings__bullet';
  bullet.setAttribute('aria-hidden', 'true');
  const playerSideLabel = document.createElement('span');
  playerSideLabel.textContent = 'Only player side theory';
  playerSide.append(bullet, playerSideLabel);
  playerSide.title =
    'Show theory arrows only when the player at the bottom of the board is to move';
  const syncPlayerSide = (): void => {
    const enabled = service.isPlayerSideOnly;
    playerSide.setAttribute('aria-checked', String(enabled));
    playerSide.setAttribute('role', 'checkbox');
    bullet.textContent = enabled ? '●' : '○';
  };
  playerSide.addEventListener('click', () => {
    service.setPlayerSideOnly(!service.isPlayerSideOnly);
    syncPlayerSide();
    onApply?.();
  });
  syncPlayerSide();

  const tree = document.createElement('div');
  tree.className = 'theory-tree';
  panel.append(heading, hint, playerSide, tree);

  const folders = await source.listFolders().catch(() => [] as Folder[]);
  const studies = await allStudies(source);
  const childrenOf = (parent: string | null): Folder[] =>
    folders
      .filter(folder => folder.parentId === parent)
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const studiesOf = (folderId: string | null): Study[] =>
    studies
      .filter(study => study.folderId === folderId)
      .sort((a, b) => a.title.localeCompare(b.title));

  const changed = (): void => {
    service.invalidate();
    onApply?.();
  };

  const appendStudy = (host: HTMLElement, study: Study): void => {
    const row = document.createElement('label');
    row.className = 'theory-tree__item theory-tree__item--study';
    const input = checkbox(`Include ${study.title}`, service.isStudyEnabled(study.id), study.title);
    input.addEventListener('change', () => {
      service.setStudyEnabled(study.id, input.checked);
      changed();
    });
    row.append(input, document.createTextNode(study.title));
    host.append(row);
  };

  const appendFolder = (host: HTMLElement, folder: Folder): void => {
    const details = document.createElement('details');
    details.className = 'theory-tree__folder';
    // Categories start collapsed, as in the library sidebar.
    details.open = false;
    const summary = document.createElement('summary');
    const input = checkbox(`Include ${folder.name}`, service.isFolderEnabled(folder.id), folder.name);
    // Checkbox clicks must not also toggle the disclosure.
    input.addEventListener('click', event => event.stopPropagation());
    input.addEventListener('change', () => {
      service.setFolderEnabled(folder.id, input.checked);
      changed();
    });
    summary.append(input, folderIcon(), document.createTextNode(folder.name));
    details.append(summary);
    const children = document.createElement('div');
    children.className = 'theory-tree__children';
    for (const child of childrenOf(folder.id)) appendFolder(children, child);
    for (const study of studiesOf(folder.id)) appendStudy(children, study);
    details.append(children);
    host.append(details);
  };

  const root = document.createElement('div');
  root.className = 'theory-tree__children';
  for (const folder of childrenOf(null)) appendFolder(root, folder);
  for (const study of studiesOf(null)) appendStudy(root, study);
  if (!root.childElementCount) {
    const empty = document.createElement('p');
    empty.className = 'cm-hint';
    empty.textContent = 'No studies yet.';
    root.append(empty);
  }
  tree.append(root);

  const actions = document.createElement('div');
  actions.className = 'cm-actions';
  const done = document.createElement('button');
  done.type = 'button';
  done.className = 'cm-btn cm-btn--primary';
  done.textContent = 'Done';
  done.addEventListener('click', () => overlay.remove());
  actions.append(done);
  panel.append(actions);
  overlay.addEventListener('click', event => {
    if (event.target === overlay) overlay.remove();
  });
};

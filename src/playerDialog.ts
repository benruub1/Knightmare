// Add/edit player window.
//
// Creating a player and editing one use the same form: a name, optional
// notes and the player's online identities. The account editor deliberately
// mirrors the panel inside an existing player profile — a platform picker and
// a username, repeatable for as many accounts as the player has — so there is
// one mental model for "add an online account" everywhere.
//
// The dialog only collects values; the caller owns the database calls and
// can reject the save (the form stays open and shows the error).
import { dialogShell } from './dialogs';
import type { PlayerIdentity } from './libraryDb';
import type { OnlineAccountWithState, OnlinePlatform } from './onlineDb';

export interface PlayerAccountDraft {
  platform: OnlinePlatform;
  username: string;
}

export interface PlayerIdentityDraft {
  identityType: 'otb' | 'alias';
  name: string;
}

export interface PlayerDialogValues {
  name: string;
  notes: string | null;
  /** OTB names / aliases that do not exist yet. */
  addedIdentities: PlayerIdentityDraft[];
  /** Existing identity ids the user removed from the form. */
  removedIdentityIds: string[];
  /** Accounts that do not exist yet. */
  addedAccounts: PlayerAccountDraft[];
  /** Existing accounts whose username changed. */
  renamedAccounts: { id: string; username: string }[];
  /** Existing account ids the user removed from the form. */
  removedAccountIds: string[];
}

export interface PlayerDialogOptions {
  mode: 'create' | 'edit';
  name?: string;
  notes?: string | null;
  /** Accounts already linked to the player (edit mode). */
  accounts?: OnlineAccountWithState[];
  /** Additional human identities already linked to the player (edit mode). */
  identities?: PlayerIdentity[];
  /** Persist the form. Reject to keep the dialog open with an error. */
  onSubmit(values: PlayerDialogValues): Promise<void>;
}

const PLATFORM_LABELS: Record<OnlinePlatform, string> = {
  lichess: 'Lichess',
  chesscom: 'Chess.com',
};

const platformLabel = (platform: OnlinePlatform): string => PLATFORM_LABELS[platform];

interface DraftAccount {
  /** Set for an account that already exists in the database. */
  id?: string;
  platform: OnlinePlatform;
  username: string;
}

export function openPlayerDialog(opts: PlayerDialogOptions): Promise<boolean> {
  return new Promise(resolve => {
    const editing = opts.mode === 'edit';
    const original = (opts.accounts ?? []).map(account => ({
      id: account.id,
      platform: account.platform,
      username: account.username,
    }));
    let drafts: DraftAccount[] = original.map(account => ({ ...account }));

    const { overlay, panel } = dialogShell();
    panel.classList.add('player-dialog');

    const title = document.createElement('h3');
    title.className = 'cm-dialog-title';
    title.textContent = editing ? 'Edit player' : 'Add player';

    const nameField = document.createElement('label');
    nameField.className = 'cm-field';
    nameField.textContent = 'Name';
    const nameInput = document.createElement('input');
    nameInput.className = 'cm-input player-dialog__name';
    nameInput.type = 'text';
    nameInput.value = opts.name ?? '';
    nameInput.autocomplete = 'off';
    nameInput.spellcheck = false;
    nameField.append(nameInput);

    const notesField = document.createElement('label');
    notesField.className = 'cm-field';
    notesField.textContent = 'Notes (optional)';
    const notesInput = document.createElement('textarea');
    notesInput.className = 'cm-input player-dialog__notes';
    notesInput.rows = 2;
    notesInput.value = opts.notes ?? '';
    notesField.append(notesInput);

    // Additional human identities: OTB names and aliases. Online usernames
    // are accounts, never identities.
    const identitiesSection = document.createElement('section');
    identitiesSection.className = 'player-dialog__identities';
    const identitiesTitle = document.createElement('h4');
    identitiesTitle.className = 'player-dialog__accounts-title';
    identitiesTitle.textContent = 'Other names';
    const identitiesHint = document.createElement('p');
    identitiesHint.className = 'player-dialog__hint';
    identitiesHint.textContent =
      'Optional OTB names or aliases of this person. They help match imported games; online usernames are accounts.';
    const identityList = document.createElement('div');
    identityList.className = 'player-dialog__identity-list';
    let identities: PlayerIdentity[] = [...(opts.identities ?? [])];
    let removedIdentityIds: string[] = [];
    let addedIdentities: PlayerIdentityDraft[] = [];

    const identityForm = document.createElement('form');
    identityForm.className = 'player-dialog__add';
    const identityType = document.createElement('select');
    identityType.className = 'player-dialog__identity-type';
    identityType.setAttribute('aria-label', 'Identity kind');
    for (const [value, label] of [
      ['otb', 'OTB name'],
      ['alias', 'Alias'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      identityType.append(option);
    }
    const identityName = document.createElement('input');
    identityName.className = 'player-dialog__identity-name';
    identityName.type = 'text';
    identityName.placeholder = 'Name';
    identityName.setAttribute('aria-label', 'Identity name');
    identityName.autocomplete = 'off';
    const addIdentity = document.createElement('button');
    addIdentity.type = 'submit';
    addIdentity.className = 'cm-btn player-dialog__add-identity';
    addIdentity.textContent = 'Add name';
    identityForm.append(identityType, identityName, addIdentity);
    identitiesSection.append(identitiesTitle, identitiesHint, identityList, identityForm);

    const renderIdentities = (): void => {
      identityList.replaceChildren();
      const rows: Array<{ key: string; type: string; name: string; remove: () => void }> = [
        ...identities.map(identity => ({
          key: identity.id,
          type: identity.identityType,
          name: identity.name,
          remove: () => {
            identities = identities.filter(item => item.id !== identity.id);
            removedIdentityIds.push(identity.id);
            renderIdentities();
          },
        })),
        ...addedIdentities.map((identity, index) => ({
          key: `new-${index}`,
          type: identity.identityType,
          name: identity.name,
          remove: () => {
            addedIdentities = addedIdentities.filter((_, at) => at !== index);
            renderIdentities();
          },
        })),
      ];
      if (rows.length === 0) {
        const empty = document.createElement('p');
        empty.className = 'player-dialog__empty';
        empty.textContent = 'No other names recorded.';
        identityList.append(empty);
        return;
      }
      for (const row of rows) {
        const line = document.createElement('div');
        line.className = 'player-dialog__identity';
        const kind = document.createElement('span');
        kind.className = 'player-dialog__identity-kind';
        kind.textContent = row.type === 'otb' ? 'OTB' : 'Alias';
        const name = document.createElement('span');
        name.className = 'player-dialog__identity-label';
        name.textContent = row.name;
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'cm-btn player-dialog__remove-identity';
        remove.textContent = 'Remove';
        remove.addEventListener('click', row.remove);
        line.append(kind, name, remove);
        identityList.append(line);
      }
    };
    identityForm.addEventListener('submit', event => {
      event.preventDefault();
      const name = identityName.value.trim();
      if (!name) {
        showError('Enter a name for the identity.');
        identityName.focus();
        return;
      }
      showError('');
      addedIdentities.push({ identityType: identityType.value as 'otb' | 'alias', name });
      identityName.value = '';
      renderIdentities();
      identityName.focus();
    });

    const accountsSection = document.createElement('section');
    accountsSection.className = 'player-dialog__accounts';
    const accountsTitle = document.createElement('h4');
    accountsTitle.className = 'player-dialog__accounts-title';
    accountsTitle.textContent = 'Online accounts';
    const accountsHint = document.createElement('p');
    accountsHint.className = 'player-dialog__hint';
    accountsHint.textContent =
      'Optional. Link one or more Lichess or Chess.com usernames to this player; they are not players themselves and imported games stay in the library.';
    const list = document.createElement('div');
    list.className = 'player-dialog__account-list';
    accountsSection.append(accountsTitle, accountsHint, list);

    const addForm = document.createElement('form');
    addForm.className = 'player-dialog__add';
    const platformSelect = document.createElement('select');
    platformSelect.className = 'player-dialog__platform';
    platformSelect.setAttribute('aria-label', 'Online platform');
    for (const [value, label] of Object.entries(PLATFORM_LABELS)) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      platformSelect.append(option);
    }
    const usernameInput = document.createElement('input');
    usernameInput.className = 'player-dialog__username';
    usernameInput.type = 'text';
    usernameInput.placeholder = 'Username';
    usernameInput.setAttribute('aria-label', 'Online username');
    usernameInput.autocomplete = 'off';
    usernameInput.spellcheck = false;
    const addAccount = document.createElement('button');
    addAccount.type = 'submit';
    addAccount.className = 'cm-btn player-dialog__add-account';
    addAccount.textContent = 'Add account';
    addForm.append(platformSelect, usernameInput, addAccount);
    accountsSection.append(addForm);

    const errorEl = document.createElement('div');
    errorEl.className = 'cm-dialog-error player-dialog__error';
    errorEl.setAttribute('role', 'alert');

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn player-dialog__cancel';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'button';
    save.className = 'cm-btn cm-btn--primary player-dialog__save';
    save.textContent = editing ? 'Save changes' : 'Add player';
    actions.append(cancel, save);

    panel.append(title, nameField, notesField, identitiesSection, accountsSection, errorEl, actions);

    const showError = (message: string): void => {
      errorEl.textContent = message;
    };

    const renderAccounts = (): void => {
      list.innerHTML = '';
      if (!drafts.length) {
        const empty = document.createElement('p');
        empty.className = 'player-dialog__empty';
        empty.textContent = 'No online accounts linked yet.';
        list.append(empty);
        return;
      }
      drafts.forEach((draft, index) => {
        const row = document.createElement('div');
        row.className = 'player-dialog__account';
        if (draft.id) row.dataset.accountId = draft.id;

        const platform = document.createElement('span');
        platform.className = 'accounts__platform-badge';
        platform.dataset.platform = draft.platform;
        platform.textContent = platformLabel(draft.platform);

        const username = document.createElement('input');
        username.className = 'player-dialog__account-username';
        username.type = 'text';
        username.value = draft.username;
        username.placeholder = 'Username';
        username.autocomplete = 'off';
        username.spellcheck = false;
        username.setAttribute(
          'aria-label',
          `${platformLabel(draft.platform)} username ${index + 1}`,
        );
        username.addEventListener('input', () => {
          draft.username = username.value;
        });

        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'cm-btn player-dialog__remove-account';
        remove.dataset.accountId = draft.id ?? '';
        remove.textContent = 'Remove';
        remove.title = 'Remove this account from the player; its imported games stay in the library.';
        remove.addEventListener('click', () => {
          drafts = drafts.filter(candidate => candidate !== draft);
          renderAccounts();
        });

        row.append(platform, username, remove);
        list.append(row);
      });
    };

    const addDraftAccount = (): void => {
      const platform = platformSelect.value as OnlinePlatform;
      const username = usernameInput.value.trim();
      if (!username) {
        showError('Enter a username for the online account.');
        usernameInput.focus();
        return;
      }
      if (
        drafts.some(
          draft =>
            draft.platform === platform &&
            draft.username.trim().toLowerCase() === username.toLowerCase(),
        )
      ) {
        showError(`That ${platformLabel(platform)} username is already linked.`);
        usernameInput.focus();
        return;
      }
      showError('');
      drafts.push({ platform, username });
      usernameInput.value = '';
      renderAccounts();
      usernameInput.focus();
    };

    addForm.addEventListener('submit', event => {
      event.preventDefault();
      addDraftAccount();
    });

    const close = (saved: boolean): void => {
      document.removeEventListener('keydown', onKey, true);
      overlay.remove();
      resolve(saved);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault();
        close(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => close(false));
    overlay.addEventListener('click', event => {
      if (event.target === overlay) close(false);
    });

    save.addEventListener('click', () => {
      showError('');
      const name = nameInput.value.trim();
      if (!name) {
        showError('Enter a player name.');
        nameInput.focus();
        return;
      }
      const cleaned = drafts.map(draft => ({
        ...draft,
        username: draft.username.trim(),
      }));
      if (cleaned.some(draft => !draft.username)) {
        showError('Every online account needs a username, or remove it.');
        return;
      }
      const duplicate = cleaned.find(
        (draft, index) =>
          cleaned.findIndex(
            other =>
              other.platform === draft.platform &&
              other.username.toLowerCase() === draft.username.toLowerCase(),
          ) !== index,
      );
      if (duplicate) {
        showError(
          `The ${platformLabel(duplicate.platform)} username ${duplicate.username} is linked twice.`,
        );
        return;
      }

      const keptIds = new Set(
        cleaned.map(draft => draft.id).filter((id): id is string => Boolean(id)),
      );
      const values: PlayerDialogValues = {
        name,
        notes: notesInput.value.trim() || null,
        addedIdentities,
        removedIdentityIds,
        addedAccounts: cleaned
          .filter(draft => !draft.id)
          .map(draft => ({ platform: draft.platform, username: draft.username })),
        renamedAccounts: cleaned
          .filter((draft): draft is DraftAccount & { id: string } => Boolean(draft.id))
          .filter(draft => {
            const before = original.find(account => account.id === draft.id);
            return before ? before.username !== draft.username : false;
          })
          .map(draft => ({ id: draft.id, username: draft.username })),
        removedAccountIds: original
          .filter(account => !keptIds.has(account.id))
          .map(account => account.id),
      };

      const label = save.textContent;
      save.disabled = true;
      save.textContent = 'Saving…';
      void opts
        .onSubmit(values)
        .then(() => close(true))
        .catch((e: unknown) => {
          showError(e instanceof Error ? e.message : String(e));
          save.disabled = false;
          save.textContent = label;
        });
    });

    renderIdentities();
    renderAccounts();
    nameInput.focus();
    nameInput.setSelectionRange(nameInput.value.length, nameInput.value.length);
  });
}

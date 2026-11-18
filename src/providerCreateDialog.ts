// Compact create-provider modal. A provider is created independently of any
// collection; root-level collections keep their own separate provider flow.

import { dialogShell } from './dialogs';
import type { LibraryApi } from './libraryDb';

export interface NewProviderValues {
  name: string;
  classification: 'otb' | 'online';
}

export interface CreatedProviderResult {
  values: NewProviderValues;
  providerId: string;
}

export function createProviderDialog(): Promise<NewProviderValues | null> {
  return new Promise(resolve => {
    const { overlay, panel } = dialogShell();
    overlay.dataset.dialog = 'add-provider';

    const heading = document.createElement('p');
    heading.className = 'cm-dialog-title';
    heading.textContent = 'Add provider';

    const name = document.createElement('input');
    name.className = 'cm-input';
    name.dataset.field = 'provider-name';
    name.placeholder = 'Provider name';

    const classification = document.createElement('select');
    classification.className = 'cm-input';
    classification.dataset.field = 'provider-classification';
    for (const [value, label] of [
      ['otb', 'OTB'],
      ['online', 'Online'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      classification.append(option);
    }

    const error = document.createElement('p');
    error.className = 'cm-dialog-note cm-dialog-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;

    const actions = document.createElement('div');
    actions.className = 'cm-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'cm-btn';
    cancel.dataset.action = 'cancel';
    cancel.textContent = 'Cancel';
    const create = document.createElement('button');
    create.type = 'button';
    create.className = 'cm-btn cm-btn--primary';
    create.dataset.action = 'create-provider';
    create.textContent = 'Create';
    actions.append(cancel, create);

    panel.append(heading, name, classification, error, actions);

    const detach = (() => {
      const onKey = (event: KeyboardEvent): void => {
        if (event.key === 'Escape') done(null);
      };
      document.addEventListener('keydown', onKey, true);
      return () => document.removeEventListener('keydown', onKey, true);
    })();
    function done(value: NewProviderValues | null): void {
      detach();
      overlay.remove();
      resolve(value);
    }
    cancel.addEventListener('click', () => done(null));
    create.addEventListener('click', () => {
      const trimmed = name.value.trim();
      if (!trimmed) {
        error.textContent = 'Enter a provider name.';
        error.hidden = false;
        return;
      }
      done({ name: trimmed, classification: classification.value as NewProviderValues['classification'] });
    });
    name.focus();
  });
}

/** Convenience wrapper used by the games view: prompt then persist. */
export async function createProviderFromPrompt(api: LibraryApi): Promise<CreatedProviderResult | null> {
  const values = await createProviderDialog();
  if (!values) return null;
  const provider = await api.createProvider(values.name, values.classification);
  return { values, providerId: provider.id };
}

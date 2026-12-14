// External links (donations, issue tracker) are opened by the system browser.
// The desktop webview does not follow target="_blank" anchors on its own, so
// the Tauri opener plugin handles those clicks; the browser build simply opens
// a new tab.

import { openUrl } from '@tauri-apps/plugin-opener';

import { hasTauriRuntime } from './bridge';

/** Open an http(s) URL outside the app. Other schemes are ignored. */
export const openExternalUrl = async (url: string): Promise<void> => {
  if (!/^https?:\/\//i.test(url)) return;
  if (hasTauriRuntime()) {
    await openUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener,noreferrer');
};

/** Wire every `[data-external-link]` anchor below `root`. */
export const initExternalLinks = (root: ParentNode): void => {
  for (const link of root.querySelectorAll<HTMLAnchorElement>('[data-external-link]')) {
    link.addEventListener('click', event => {
      event.preventDefault();
      void openExternalUrl(link.href).catch(error => {
        console.error('Could not open external link', error);
      });
    });
  }
};

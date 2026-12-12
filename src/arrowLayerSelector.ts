// Standalone Engine / Explorer / Theory selector.
//
// The row used to live inside the explorer panel, which tied its styling and
// lifetime to that component. It now owns its host element and state, so it
// can be placed anywhere on the page (or reused outside the analysis view)
// without depending on the surrounding panel structure.

import {
  DEFAULT_ARROW_LAYERS,
  type ArrowLayer,
  type ArrowLayerState,
} from './boardArrows';

interface LayerOption {
  id: ArrowLayer;
  label: string;
  title: string;
}

const LAYER_OPTIONS: readonly LayerOption[] = [
  { id: 'engine', label: 'Engine', title: 'Show engine arrows' },
  { id: 'explorer', label: 'Explorer', title: 'Show explorer arrows' },
  {
    id: 'theory',
    label: 'Theory',
    title: 'Show opening-theory arrows from studies',
  },
];

export interface ArrowLayerSelectorOptions {
  initial?: Partial<ArrowLayerState>;
  onChange?: (layers: ArrowLayerState) => void;
  /** Opens the study-selection overlay for the Theory layer. */
  onSettings?: () => void;
}

export interface ArrowLayerSelectorController {
  readonly root: HTMLElement;
  readonly layers: ArrowLayerState;
  /** Replace the selection from outside (for example after restoring prefs). */
  setLayers(next: Partial<ArrowLayerState>): void;
  /**
   * Layout-editor template: show Theory and its settings affordance without
   * changing the real layer selection, so the component is measured at the
   * width it actually uses when Theory is on.
   */
  setTemplate(active: boolean): void;
  destroy(): void;
}

/**
 * Build the compact, rounded selector into `root`. The host is cleared first,
 * so the function can be called again on a re-mounted component.
 */
export const createArrowLayerSelector = (
  root: HTMLElement,
  options: ArrowLayerSelectorOptions = {},
): ArrowLayerSelectorController => {
  const doc = root.ownerDocument;
  const layers: ArrowLayerState = {
    ...DEFAULT_ARROW_LAYERS,
    ...options.initial,
  };
  const buttons = new Map<ArrowLayer, HTMLButtonElement>();
  let theoryGroup: HTMLElement | undefined;
  let template = false;

  root.replaceChildren();
  root.classList.add('arrow-layer-selector');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Board arrow layers');

  const sync = (): void => {
    for (const [id, button] of buttons) {
      const pressed = id === 'theory' && template ? true : layers[id];
      button.setAttribute('aria-pressed', String(pressed));
    }
    theoryGroup?.setAttribute('data-active', String(layers.theory || template));
  };

  for (const option of LAYER_OPTIONS) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'arrow-layer-selector__option';
    button.dataset.arrowLayer = option.id;
    button.textContent = option.label;
    button.title = option.title;
    button.setAttribute('aria-pressed', String(layers[option.id]));
    button.addEventListener('click', () => {
      if (template) return; // layout-editor template is a stable depiction
      layers[option.id] = !layers[option.id];
      sync();
      options.onChange?.({ ...layers });
    });
    buttons.set(option.id, button);

    if (option.id === 'theory' && options.onSettings) {
      // The settings icon belongs to the Theory bubble: it is a sibling of the
      // Theory toggle inside one group, so clicking it can never toggle the
      // layer, and CSS hides it while Theory is off. No separator is drawn.
      const group = doc.createElement('span');
      group.className = 'arrow-layer-selector__group';
      group.dataset.arrowGroup = option.id;
      group.append(button);

      const settings = doc.createElement('button');
      settings.type = 'button';
      settings.className = 'arrow-layer-selector__settings';
      settings.textContent = '⋮';
      settings.title = 'Choose studies for theory arrows';
      settings.setAttribute('aria-label', 'Theory arrow settings');
      settings.addEventListener('click', event => {
        event.stopPropagation();
        if (template) return;
        options.onSettings?.();
      });
      group.append(settings);
      root.append(group);
      theoryGroup = group;
    } else {
      root.append(button);
    }
  }

  sync();

  return {    root,
    get layers() {
      return { ...layers };
    },
    setLayers(next) {
      for (const option of LAYER_OPTIONS) {
        const value = next[option.id];
        if (typeof value === 'boolean') layers[option.id] = value;
      }
      sync();
    },
    setTemplate(active) {
      if (template === active) return;
      template = active;
      sync();
    },
    destroy() {
      root.replaceChildren();
      buttons.clear();
    },
  };
};

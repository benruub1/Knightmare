// Customizable Analysis pages and their component layouts.
//
// Layouts are stored as plain JSON in localStorage. A page owns both the
// spatial arrangement of its components (`layout`) and the scrolling/column
// configuration of the workspace. The editor works on a temporary copy of a
// page and only writes back through AnalysisPagesController.saveLayout.

import type { KeyValueStore } from '../settings';
import defaultPagesData from './defaultPages.json';

export type PageKind = 'analysis' | 'editor';
export type LayoutColumn = 'left' | 'middle' | 'right';
export type LayoutPreset = 'three' | 'two' | 'full' | 'custom';
export type ScrollMode = 'independent' | 'shared' | 'custom';
export type ComponentCategory = 'boards' | 'analysis' | 'editor';

export const LAYOUT_COLUMNS: readonly LayoutColumn[] = ['left', 'middle', 'right'];

export const COLUMN_LABELS: Record<LayoutColumn, string> = {
  left: 'Left',
  middle: 'Middle',
  right: 'Right',
};

export type ComponentType =
  | 'library'
  | 'moveTree'
  | 'analysisBoard'
  | 'gameAnalysis'
  | 'engine'
  | 'explorer'
  | 'arrowLayers'
  | 'editorBoard'
  | 'positionInfo'
  | 'editorOptions'
  | 'whitePieces'
  | 'blackPieces'
  | 'fenIO';

export interface ComponentSettingDef {
  key: string;
  label: string;
  type: 'boolean';
  default: boolean;
}

export interface ComponentDef {
  type: ComponentType;
  label: string;
  description: string;
  category: ComponentCategory;
  minWidth: number;
  minHeight: number;
  /** The Content Area height follows its rendered content by default. A
   *  vertical Content Area resize opts into a fixed height, which is stored
   *  and clamped like the board's. */
  autoHeight?: boolean;
  defaultWidth: number;
  defaultHeight: number | null;
  mandatory: boolean;
  resizable: boolean;
  /** Which board this component belongs to, if any. */
  board: PageKind | null;
  defaultColumn: LayoutColumn;
  settings: readonly ComponentSettingDef[];
}

export const COMPONENT_DEFS: Record<ComponentType, ComponentDef> = {
  library: {
    type: 'library',
    label: 'Library',
    description: 'Search and filter positions from the local library.',
    category: 'analysis',
    minWidth: 200,
    minHeight: 120,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'left',
    settings: [],
  },
  moveTree: {
    type: 'moveTree',
    label: 'Move Tree',
    description: 'The game notation and variation tree.',
    category: 'analysis',
    minWidth: 200,
    minHeight: 180,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'left',
    settings: [],
  },
  analysisBoard: {
    type: 'analysisBoard',
    label: 'Analysis Board',
    description: 'The main board used for analysis and playing moves.',
    category: 'boards',
    minWidth: 260,
    minHeight: 260,
    defaultWidth: 100,
    defaultHeight: 520,
    mandatory: false,
    resizable: true,
    board: 'analysis',
    defaultColumn: 'middle',
    settings: [],
  },
  gameAnalysis: {
    type: 'gameAnalysis',
    label: 'Game Analysis',
    description: 'Evaluation graph and accuracy summary for the game.',
    category: 'analysis',
    minWidth: 260,
    minHeight: 96,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'middle',
    settings: [],
  },
  engine: {
    type: 'engine',
    label: 'Engine',
    description: 'Live engine evaluation and principal variations.',
    category: 'analysis',
    minWidth: 220,
    minHeight: 160,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'right',
    settings: [],
  },
  explorer: {
    type: 'explorer',
    label: 'Opening Explorer',
    description: 'Opening statistics and moves from the local database.',
    category: 'analysis',
    minWidth: 220,
    minHeight: 160,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'right',
    settings: [],
  },
  arrowLayers: {
    type: 'arrowLayers',
    label: 'Arrow Layers',
    description: 'Toggle engine, explorer and theory arrows on the board.',
    category: 'analysis',
    minWidth: 150,
    minHeight: 40,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'right',
    settings: [],
  },
  editorBoard: {
    type: 'editorBoard',
    label: 'Board Editor',
    description: 'A free-placement board for composing positions.',
    category: 'boards',
    minWidth: 260,
    minHeight: 300,
    defaultWidth: 100,
    defaultHeight: 520,
    mandatory: false,
    resizable: true,
    board: 'editor',
    defaultColumn: 'middle',
    settings: [
      {
        key: 'swapPieceBoxes',
        label: 'Swap piece selection boxes when the board is flipped',
        type: 'boolean',
        default: true,
      },
    ],
  },
  positionInfo: {
    type: 'positionInfo',
    label: 'Position Information',
    description: 'Castling, en passant and side-to-move details.',
    category: 'editor',
    minWidth: 220,
    minHeight: 160,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'left',
    settings: [],
  },
  editorOptions: {
    type: 'editorOptions',
    label: 'Editor Options',
    description: 'Turn, castling and board-editor controls.',
    category: 'editor',
    minWidth: 220,
    minHeight: 120,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'left',
    settings: [],
  },
  whitePieces: {
    type: 'whitePieces',
    label: 'White Piece Selection',
    description: 'Choose the white piece to place on the board.',
    category: 'editor',
    minWidth: 300,
    minHeight: 40,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    autoHeight: true,
    board: null,
    defaultColumn: 'right',
    settings: [],
  },
  blackPieces: {
    type: 'blackPieces',
    label: 'Black Piece Selection',
    description: 'Choose the black piece to place on the board.',
    category: 'editor',
    minWidth: 300,
    minHeight: 40,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    autoHeight: true,
    board: null,
    defaultColumn: 'right',
    settings: [],
  },
  fenIO: {
    type: 'fenIO',
    label: 'FEN Import / Export',
    description: 'Load a position from FEN or copy the current one.',
    category: 'editor',
    minWidth: 240,
    minHeight: 160,
    defaultWidth: 100,
    defaultHeight: null,
    mandatory: false,
    resizable: true,
    board: null,
    defaultColumn: 'middle',
    settings: [],
  },
};

export const COMPONENT_TYPES = Object.keys(COMPONENT_DEFS) as ComponentType[];

export const COMPONENT_CATEGORIES: readonly {
  id: ComponentCategory;
  label: string;
}[] = [
  { id: 'boards', label: 'Boards' },
  { id: 'analysis', label: 'Analysis' },
  { id: 'editor', label: 'Editor tools' },
];

export interface ColumnConfig {
  id: LayoutColumn;
  /** Relative width; columns are normalized to a 100% total. */
  width: number;
  /** Used by the custom scrolling mode. */
  scroll: boolean;
}

export type HorizontalAlignment = 'left' | 'center' | 'right';
export type VerticalAlignment = 'top' | 'center' | 'bottom';

/**
 * A component has two boxes. The outer box is the **Layout Container**: it
 * owns space in the column (width, height, padding, min size) and participates
 * in normal flow. The inner box is the **Content Area**: it owns the actual UI
 * and can be moved/resized within the container.
 */
export interface LayoutBox {
  /** Outer: % of the column. Inner: legacy % of the container's content box. */
  width: number;
  /**
   * Explicit pixel width of the Content Area. When set it wins over `width`
   * so the content keeps its size when the Layout Container is resized. It is
   * null for legacy layouts until the first measurement/drag.
   */
  widthPx?: number | null;
  /** Fixed pixel height, or null for content-driven sizing. */
  height: number | null;
  /** Padding of the container in pixels. */
  padding: number;
  /** Horizontal placement of this box inside its parent. */
  alignH: HorizontalAlignment;
  /** Vertical placement of this box inside its parent. */
  alignV: VerticalAlignment;
  /**
   * Inner only: free pixel position of the Content Area inside the Layout
   * Container's content box. `null` means the alignment above is in charge.
   * Additive and optional, so older saves keep their exact placement.
   */
  x?: number | null;
  y?: number | null;
  minWidth: number;
  minHeight: number;
}

export interface LayoutItem {
  type: ComponentType;
  column: LayoutColumn;
  order: number;
  /** Percentage of the column width, 25..100 (mirror of outer.width). */
  width: number;
  /** Fixed pixel height (mirror of outer.height). */
  height: number | null;
  settings: Record<string, boolean>;
  collapsed: boolean;
  outer: LayoutBox;
  inner: LayoutBox;
}

export interface AnalysisPage {
  id: string;
  name: string;
  kind: PageKind;
  permanent: boolean;
  layout: LayoutItem[];
  columns: ColumnConfig[];
  scroll: ScrollMode;
  preset: LayoutPreset;
}

export interface PagesState {
  version: 6;
  pages: AnalysisPage[];
  defaultPageId: string;
}

export const DEFAULT_ANALYSIS_PAGE_ID = 'analysis';
export const DEFAULT_SECOND_ANALYSIS_PAGE_ID = 'analysis-1';
export const DEFAULT_PREPARATION_PAGE_ID = 'preparation';
export const DEFAULT_STUDY_PAGE_ID = 'study';
export const DEFAULT_EDITOR_PAGE_ID = 'editor';

export const MIN_COLUMN_WIDTH = 12;
export const MAX_COLUMN_WIDTH = 76;

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const isAlignH = (value: unknown): value is HorizontalAlignment =>
  value === 'left' || value === 'center' || value === 'right';

const isAlignV = (value: unknown): value is VerticalAlignment =>
  value === 'top' || value === 'center' || value === 'bottom';

/** Convert a pre-v5 single-axis alignment into the two explicit axes. */
const legacyAlignment = (value: unknown): { alignH: HorizontalAlignment; alignV: VerticalAlignment } => {
  if (value === 'center') return { alignH: 'center', alignV: 'center' };
  if (value === 'end') return { alignH: 'right', alignV: 'bottom' };
  // 'start', 'stretch' and anything unknown fill from the top-left. A 100%
  // box makes the horizontal choice irrelevant anyway.
  return { alignH: 'left', alignV: 'top' };
};

const sanitizeBox = (
  raw: unknown,
  def: ComponentDef,
  legacyWidth: number,
  legacyHeight: number | null,
  outer: boolean,
): LayoutBox => {
  const value = (raw ?? {}) as Partial<LayoutBox> & { align?: unknown };
  const width = Number.isFinite(value.width)
    ? clamp(value.width as number, outer ? 25 : 10, 100)
    : outer
      ? legacyWidth
      : 100;
  const height =
    typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0
      ? Math.max(def.minHeight, Math.round(value.height))
      : outer
        ? legacyHeight
        : null;
  const widthPx =
    !outer &&
    typeof value.widthPx === 'number' &&
    Number.isFinite(value.widthPx) &&
    value.widthPx > 0
      ? Math.max(1, Math.round(value.widthPx))
      : null;
  const fallback = legacyAlignment(value.align);
  // A legacy narrow outer box with no recorded placement was centred; keep
  // that appearance. An explicit legacy `align` still migrates faithfully.
  const hasLegacyAlign = value.align !== undefined && value.align !== null;
  const defaultAlignH =
    !hasLegacyAlign && outer && legacyWidth < 100 ? 'center' : fallback.alignH;
  const alignH = isAlignH(value.alignH) ? value.alignH : defaultAlignH;
  const alignV = isAlignV(value.alignV) ? value.alignV : fallback.alignV;
  // Free positions are optional and only meaningful for the Content Area.
  // Negative or unusable values fall back to alignment placement.
  const offset = (candidate: unknown): number | null =>
    !outer &&
    typeof candidate === 'number' &&
    Number.isFinite(candidate) &&
    candidate >= 0
      ? Math.round(candidate)
      : null;
  return {
    width,
    widthPx,
    x: offset(value.x),
    y: offset(value.y),
    height,
    padding:
      outer && Number.isFinite(value.padding)
        ? clamp(value.padding as number, 0, 96)
        : 0,
    alignH,
    alignV,
    minWidth: Math.max(
      def.minWidth,
      Number.isFinite(value.minWidth) ? Math.round(value.minWidth as number) : def.minWidth,
    ),
    minHeight: def.autoHeight
      ? def.minHeight
      : Math.max(
          1,
          Number.isFinite(value.minHeight)
            ? Math.round(value.minHeight as number)
            : def.minHeight,
        ),
  };
};

/** Fresh inner/outer boxes for a newly added component. */
export const createLayoutBoxes = (
  type: ComponentType,
  width = 100,
  height: number | null = null,
): { outer: LayoutBox; inner: LayoutBox } => {
  const def = COMPONENT_DEFS[type];
  return {
    outer: sanitizeBox(undefined, def, width, height, true),
    inner: sanitizeBox(undefined, def, 100, null, false),
  };
};

const item = (
  type: ComponentType,
  column: LayoutColumn,
  order: number,
  settings: Record<string, boolean> = {},
): LayoutItem => {
  const { outer, inner } = createLayoutBoxes(type);
  return {
    type,
    column,
    order,
    width: outer.width,
    height: outer.height,
    settings: { ...settings },
    collapsed: false,
    outer,
    inner,
  };
};

const defaultSettings = (type: ComponentType): Record<string, boolean> => {
  const settings: Record<string, boolean> = {};
  for (const def of COMPONENT_DEFS[type].settings) settings[def.key] = def.default;
  return settings;
};

export const defaultColumns = (): ColumnConfig[] => [
  { id: 'left', width: 22, scroll: true },
  { id: 'middle', width: 56, scroll: true },
  { id: 'right', width: 22, scroll: true },
];

export const defaultLayout = (kind: PageKind): LayoutItem[] =>
  kind === 'editor'
    ? [
        item('positionInfo', 'left', 0),
        item('editorOptions', 'left', 1),
        item('editorBoard', 'middle', 0, defaultSettings('editorBoard')),
        item('fenIO', 'middle', 1),
        item('whitePieces', 'right', 0),
        item('blackPieces', 'right', 1),
      ]
    : [
        item('library', 'left', 0),
        item('moveTree', 'left', 1),
        item('analysisBoard', 'middle', 0),
        item('gameAnalysis', 'middle', 1),
        item('arrowLayers', 'right', 0),
        item('engine', 'right', 1),
        item('explorer', 'right', 2),
      ];

export const createPage = (
  kind: PageKind,
  name: string,
  id?: string,
  permanent = false,
): AnalysisPage => ({
  id: id ?? `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
  name,
  kind,
  permanent,
  layout: defaultLayout(kind),
  columns: defaultColumns(),
  scroll: 'independent',
  preset: 'three',
});

/** The stock workspace, exported from a hand-arranged session and kept in
 *  `defaultPages.json` so the shipped pages match what the editor actually
 *  produces (column widths, outer/inner boxes, per-component settings) instead
 *  of a hand-maintained approximation. */
const defaultPageSeeds = defaultPagesData as unknown as AnalysisPage[];

export const createDefaultPages = (): PagesState => ({
  version: 6,
  // sanitizePage returns fresh objects, so callers may mutate the result
  // without touching the shared seed data.
  pages: defaultPageSeeds.map(seed => sanitizePage(seed)),
  defaultPageId: DEFAULT_ANALYSIS_PAGE_ID,
});

const isColumn = (value: unknown): value is LayoutColumn =>
  value === 'left' || value === 'middle' || value === 'right';

const isComponentType = (value: unknown): value is ComponentType =>
  typeof value === 'string' && value in COMPONENT_DEFS;

const isPreset = (value: unknown): value is LayoutPreset =>
  value === 'three' || value === 'two' || value === 'full' || value === 'custom';

const isScrollMode = (value: unknown): value is ScrollMode =>
  value === 'independent' || value === 'shared' || value === 'custom';

export const isPermanentPage = (page: AnalysisPage): boolean =>
  page.permanent || page.id === DEFAULT_ANALYSIS_PAGE_ID;

export const pageHasAnalysisBoard = (page: AnalysisPage): boolean =>
  page.layout.some(entry => entry.type === 'analysisBoard');

export const pageHasEditorBoard = (page: AnalysisPage): boolean =>
  page.layout.some(entry => entry.type === 'editorBoard');

const isPieceSelection = (type: ComponentType): boolean =>
  type === 'whitePieces' || type === 'blackPieces';

const isBoardComponent = (type: ComponentType): boolean =>
  type === 'analysisBoard' || type === 'editorBoard';

export const boardTypeFor = (kind: PageKind): ComponentType =>
  kind === 'editor' ? 'editorBoard' : 'analysisBoard';

export interface ComponentAvailability {
  available: boolean;
  reason?: string;
}

/**
 * Central compatibility rules. Every surface (library, save validation and
 * sanitization) uses this one function so the rules cannot drift apart.
 */
export const componentAvailability = (
  page: AnalysisPage,
  type: ComponentType,
): ComponentAvailability => {
  const def = COMPONENT_DEFS[type];
  if (page.layout.some(entry => entry.type === type)) {
    return { available: false, reason: 'Already on this page.' };
  }
  if (isPermanentPage(page) && type === 'editorBoard') {
    return {
      available: false,
      reason: 'The permanent analysis page must keep the analysis board.',
    };
  }
  if (def.board !== null && def.board !== page.kind) {
    return {
      available: false,
      reason:
        page.kind === 'editor'
          ? 'Board editor pages use the board editor, not the analysis board.'
          : 'Analysis pages use the analysis board, not the board editor.',
    };
  }
  if (isBoardComponent(type)) {
    const other = type === 'analysisBoard' ? 'editorBoard' : 'analysisBoard';
    if (page.layout.some(entry => entry.type === other)) {
      return {
        available: false,
        reason: 'The analysis board and board editor cannot coexist on one page.',
      };
    }
  }
  if (isPieceSelection(type)) {
    if (!pageHasEditorBoard(page)) {
      return { available: false, reason: 'Add the board editor first.' };
    }
    if (pageHasAnalysisBoard(page)) {
      return {
        available: false,
        reason: 'Piece selection is only available with the board editor.',
      };
    }
  }
  if (type === 'arrowLayers' && page.kind !== 'analysis') {
    return {
      available: false,
      reason: 'Arrow layers belong to the analysis board.',
    };
  }
  return { available: true };
};

export const canAddComponent = (page: AnalysisPage, type: ComponentType): boolean =>
  componentAvailability(page, type).available;

const renumberColumns = (layout: LayoutItem[]): void => {
  for (const column of LAYOUT_COLUMNS) {
    layout
      .filter(entry => entry.column === column)
      .sort((a, b) => a.order - b.order)
      .forEach((entry, index) => {
        entry.order = index;
      });
  }
};

export const cloneLayout = (layout: LayoutItem[]): LayoutItem[] =>
  layout.map(entry => ({ ...entry, settings: { ...entry.settings } }));

export const cloneColumns = (columns: ColumnConfig[]): ColumnConfig[] =>
  columns.map(column => ({ ...column }));

export const clonePage = (page: AnalysisPage): AnalysisPage => ({
  ...page,
  layout: cloneLayout(page.layout),
  columns: cloneColumns(page.columns),
});

export const addComponentToPage = (
  page: AnalysisPage,
  type: ComponentType,
): AnalysisPage | undefined => {
  if (!canAddComponent(page, type)) return undefined;
  const def = COMPONENT_DEFS[type];
  const columns = page.columns.length > 0 ? page.columns : defaultColumns();
  const target = columns.some(column => column.id === def.defaultColumn)
    ? def.defaultColumn
    : columns[0]!.id;
  const layout = cloneLayout(page.layout);
  const order = layout.filter(entry => entry.column === target).length;
  const { outer, inner } = createLayoutBoxes(type, def.defaultWidth, def.defaultHeight);
  layout.push({
    type,
    column: target,
    order,
    width: outer.width,
    height: outer.height,
    settings: defaultSettings(type),
    collapsed: false,
    outer,
    inner,
  });
  return { ...page, layout, columns: cloneColumns(columns) };
};

export const removeComponentFromPage = (
  page: AnalysisPage,
  type: ComponentType,
): AnalysisPage => {
  if (COMPONENT_DEFS[type].mandatory) return page;
  if (isPermanentPage(page) && type === 'analysisBoard') return page;
  const remove = new Set<ComponentType>([type]);
  // Piece selectors depend on the board editor.
  if (type === 'editorBoard') {
    remove.add('whitePieces');
    remove.add('blackPieces');
  }
  const layout = cloneLayout(page.layout).filter(entry => !remove.has(entry.type));
  renumberColumns(layout);
  return { ...page, layout };
};

export const setComponentSettings = (
  page: AnalysisPage,
  type: ComponentType,
  settings: Record<string, boolean>,
): AnalysisPage => {
  const layout = cloneLayout(page.layout).map(entry =>
    entry.type === type ? { ...entry, settings: { ...settings } } : entry,
  );
  return { ...page, layout };
};

export const setComponentCollapsed = (
  page: AnalysisPage,
  type: ComponentType,
  collapsed: boolean,
): AnalysisPage => {
  const layout = cloneLayout(page.layout).map(entry =>
    entry.type === type ? { ...entry, collapsed } : entry,
  );
  return { ...page, layout };
};

export const normalizeColumnWidths = (columns: ColumnConfig[]): ColumnConfig[] => {
  if (columns.length === 0) return defaultColumns();
  const total = columns.reduce(
    (sum, column) => sum + (Number.isFinite(column.width) ? Math.max(1, column.width) : 1),
    0,
  );
  return columns.map(column => ({
    ...column,
    width:
      Math.round(
        ((Number.isFinite(column.width) ? Math.max(1, column.width) : 1) / total) * 1000,
      ) / 10,
  }));
};

const widthsFor = (ids: LayoutColumn[]): number[] => {
  if (ids.length === 1) return [100];
  if (ids.length === 2) return [30, 70];
  return [22, 56, 22];
};

const primaryColumn = (ids: LayoutColumn[]): LayoutColumn =>
  ids.includes('middle') ? 'middle' : ids[0]!;

const buildColumns = (ids: LayoutColumn[], widths = widthsFor(ids)): ColumnConfig[] =>
  normalizeColumnWidths(
    ids.map((id, index) => ({
      id,
      width: widths[index] ?? 100 / ids.length,
      scroll: true,
    })),
  );

export const applyPreset = (page: AnalysisPage, preset: LayoutPreset): AnalysisPage => {
  if (preset === 'custom') return { ...page, preset: 'custom' };
  const ids: LayoutColumn[] =
    preset === 'three' ? ['left', 'middle', 'right'] : preset === 'two' ? ['left', 'middle'] : ['middle'];
  const primary = primaryColumn(ids);
  const layout = cloneLayout(page.layout).map(entry =>
    ids.includes(entry.column) ? entry : { ...entry, column: primary, order: Number.MAX_SAFE_INTEGER },
  );
  renumberColumns(layout);
  return {
    ...page,
    layout,
    columns: buildColumns(ids),
    scroll: preset === 'full' ? 'shared' : 'independent',
    preset,
  };
};

export const setColumnEnabled = (
  page: AnalysisPage,
  column: LayoutColumn,
  enabled: boolean,
): AnalysisPage => {
  const active = page.columns.map(entry => entry.id);
  if (enabled === active.includes(column)) return page;
  let ids: LayoutColumn[];
  if (enabled) {
    ids = LAYOUT_COLUMNS.filter(id => id === column || active.includes(id));
  } else {
    ids = active.filter(id => id !== column);
  }
  if (ids.length === 0) return page;
  const primary = primaryColumn(ids);
  const layout = cloneLayout(page.layout).map(entry => {
    if (ids.includes(entry.column)) return entry;
    return { ...entry, column: primary, order: Number.MAX_SAFE_INTEGER };
  });
  renumberColumns(layout);
  const existing = new Map(page.columns.map(entry => [entry.id, entry]));
  const widths = widthsFor(ids);
  const columns = normalizeColumnWidths(
    ids.map((id, index) => ({
      id,
      width: existing.get(id)?.width ?? widths[index] ?? 100 / ids.length,
      scroll: existing.get(id)?.scroll ?? true,
    })),
  );
  return { ...page, layout, columns, preset: 'custom' };
};

export const setScrollMode = (page: AnalysisPage, scroll: ScrollMode): AnalysisPage => ({
  ...page,
  scroll,
});

export const setColumnScroll = (
  page: AnalysisPage,
  column: LayoutColumn,
  scroll: boolean,
): AnalysisPage => ({
  ...page,
  scroll: 'custom',
  columns: page.columns.map(entry => (entry.id === column ? { ...entry, scroll } : entry)),
});

export const setColumnWidths = (
  page: AnalysisPage,
  widths: Record<LayoutColumn, number>,
): AnalysisPage => ({
  ...page,
  columns: normalizeColumnWidths(
    page.columns.map(column => ({
      ...column,
      width: Number.isFinite(widths[column.id]) ? widths[column.id] : column.width,
    })),
  ),
  preset: 'custom',
});

export const columnScroll = (page: AnalysisPage, column: LayoutColumn): boolean => {
  if (page.scroll === 'shared') return false;
  if (page.scroll === 'independent') return true;
  return page.columns.find(entry => entry.id === column)?.scroll ?? true;
};

const sanitizeColumns = (raw: unknown): ColumnConfig[] => {
  if (!Array.isArray(raw)) return defaultColumns();
  const seen = new Set<LayoutColumn>();
  const columns: ColumnConfig[] = [];
  for (const value of raw) {
    if (!value || typeof value !== 'object') continue;
    const entry = value as Partial<ColumnConfig>;
    if (!isColumn(entry.id) || seen.has(entry.id)) continue;
    seen.add(entry.id);
    const width =
      typeof entry.width === 'number' && Number.isFinite(entry.width)
        ? clamp(entry.width, MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH)
        : 100 / raw.length;
    columns.push({ id: entry.id, width, scroll: entry.scroll !== false });
  }
  return columns.length > 0 ? normalizeColumnWidths(columns) : defaultColumns();
};

const sanitizeItem = (raw: unknown, kind: PageKind): LayoutItem | undefined => {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as Partial<LayoutItem>;
  if (!isComponentType(value.type)) return undefined;
  const def = COMPONENT_DEFS[value.type];
  if (def.board !== null && def.board !== kind) return undefined;
  if (!isColumn(value.column)) return undefined;
  const settings: Record<string, boolean> = {};
  for (const setting of def.settings) {
    const rawSetting = value.settings?.[setting.key];
    settings[setting.key] = typeof rawSetting === 'boolean' ? rawSetting : setting.default;
  }
  const width = Number.isFinite(value.width) ? clamp(value.width as number, 25, 100) : 100;
  const height =
    typeof value.height === 'number' && Number.isFinite(value.height) && value.height > 0
      ? Math.max(def.minHeight, Math.round(value.height))
      : null;
  const outer = sanitizeBox(value.outer, def, width, height, true);
  const inner = sanitizeBox(value.inner, def, 100, null, false);
  outer.width = clamp(outer.width, 25, 100);
  // Resizing the Content Area must never grow or move the Layout Container.
  // Older saves grew the container to fit the content; clamp the content to
  // the stored container instead so reopening preserves the outer box.
  if (outer.height !== null && inner.height !== null) {
    const available = Math.max(1, outer.height - outer.padding * 2);
    inner.height = Math.min(inner.height, available);
  }
  return {
    type: value.type,
    column: value.column,
    order: Number.isFinite(value.order) ? Math.max(0, Math.trunc(value.order as number)) : 0,
    width: outer.width,
    height: outer.height,
    settings,
    collapsed: value.collapsed === true,
    outer,
    inner,
  };
};

/** Enforce one instance per type, board compatibility and a mandatory board. */
export const sanitizePage = (page: AnalysisPage): AnalysisPage => {
  const permanent = isPermanentPage(page);
  const kind: PageKind = permanent ? 'analysis' : page.kind === 'editor' ? 'editor' : 'analysis';
  const seen = new Set<ComponentType>();
  const layout: LayoutItem[] = [];
  for (const raw of Array.isArray(page.layout) ? page.layout : []) {
    const clean = sanitizeItem(raw, kind);
    if (!clean || seen.has(clean.type)) continue;
    seen.add(clean.type);
    layout.push(clean);
  }
  if (seen.has('analysisBoard')) {
    for (const dependent of ['editorBoard', 'whitePieces', 'blackPieces'] as const) {
      const index = layout.findIndex(entry => entry.type === dependent);
      if (index >= 0) {
        layout.splice(index, 1);
        seen.delete(dependent);
      }
    }
  }
  if (!seen.has('editorBoard')) {
    for (const dependent of ['whitePieces', 'blackPieces'] as const) {
      const index = layout.findIndex(entry => entry.type === dependent);
      if (index >= 0) {
        layout.splice(index, 1);
        seen.delete(dependent);
      }
    }
  }
  if (kind !== 'analysis') {
    const index = layout.findIndex(entry => entry.type === 'arrowLayers');
    if (index >= 0) {
      layout.splice(index, 1);
      seen.delete('arrowLayers');
    }
  }
  if (permanent && !seen.has('analysisBoard')) {
    layout.unshift(item('analysisBoard', 'middle', 0, defaultSettings('analysisBoard')));
  }
  const columns = sanitizeColumns(page.columns);
  const active = new Set(columns.map(column => column.id));
  const primary = primaryColumn(columns.map(column => column.id));
  for (const entry of layout) {
    if (!active.has(entry.column)) entry.column = primary;
  }
  renumberColumns(layout);
  const scroll = isScrollMode(page.scroll) ? page.scroll : 'independent';
  const preset = isPreset(page.preset) ? page.preset : 'custom';
  return {
    id: page.id,
    name: page.name.trim() || (kind === 'editor' ? 'Board editor' : 'Analysis'),
    kind,
    permanent,
    layout,
    columns,
    scroll,
    preset,
  };
};

const ensureArrowLayers = (page: AnalysisPage): void => {
  if (page.kind !== 'analysis') return;
  if (page.layout.some(entry => entry.type === 'arrowLayers')) return;
  const def = COMPONENT_DEFS.arrowLayers;
  const columns = page.columns.length > 0 ? page.columns : defaultColumns();
  const column = columns.some(entry => entry.id === def.defaultColumn)
    ? def.defaultColumn
    : columns[0]!.id;
  for (const entry of page.layout) {
    if (entry.column === column) entry.order += 1;
  }
  const { outer, inner } = createLayoutBoxes('arrowLayers', def.defaultWidth, def.defaultHeight);
  page.layout.push({
    type: 'arrowLayers',
    column,
    order: 0,
    width: outer.width,
    height: outer.height,
    settings: defaultSettings('arrowLayers'),
    collapsed: false,
    outer,
    inner,
  });
  renumberColumns(page.layout);
};

export const sanitizePages = (state: PagesState | undefined): PagesState => {
  if (!state || !Array.isArray(state.pages)) return createDefaultPages();
  // Version 3 introduced the standalone arrow-layer selector; version 4 added
  // explicit inner/outer boxes; version 5 added the second Analysis and
  // Preparation templates; version 6 corrects the stock arrangements. Legacy
  // layouts get boxes in sanitizeItem().
  const version = state.version as number;
  const migrating = version < 3;
  const ids = new Set<string>();
  const pages: AnalysisPage[] = [];
  for (const raw of state.pages) {
    if (!raw || typeof raw.id !== 'string' || !raw.id.trim()) continue;
    if (ids.has(raw.id)) continue;
    ids.add(raw.id);
    pages.push(
      sanitizePage({
        id: raw.id,
        name: typeof raw.name === 'string' ? raw.name : '',
        kind: raw.kind === 'editor' ? 'editor' : 'analysis',
        permanent: raw.permanent === true || raw.id === DEFAULT_ANALYSIS_PAGE_ID,
        layout: Array.isArray(raw.layout) ? raw.layout : [],
        columns: Array.isArray(raw.columns) ? raw.columns : [],
        scroll: raw.scroll,
        preset: raw.preset,
      }),
    );
  }
  // Nothing usable was stored: treat it like a missing value so the user gets
  // the whole stock workspace instead of a bare permanent page.
  if (pages.length === 0) return createDefaultPages();
  let permanent = pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID);
  if (!permanent) {
    permanent = createPage('analysis', 'Analysis', DEFAULT_ANALYSIS_PAGE_ID, true);
    pages.unshift(permanent);
  }
  permanent.permanent = true;
  permanent.kind = 'analysis';
  if (!pageHasAnalysisBoard(permanent)) {
    permanent.layout.unshift(
      item('analysisBoard', 'middle', 0, defaultSettings('analysisBoard')),
    );
    renumberColumns(permanent.layout);
  }
  for (const page of pages) {
    if (page !== permanent) page.permanent = false;
  }
  if (migrating) {
    for (const page of pages) ensureArrowLayers(page);
  }
  // Version 5 added the second Analysis page and Preparation. Add them once to
  // older saves, right after the permanent page, so the templates are
  // discoverable without wiping the user's own arrangement. Saving as the
  // current version records the migration: a page deleted later stays deleted
  // instead of reappearing on the next load.
  if (version < 5) {
    let insertAt = pages.indexOf(permanent) + 1;
    for (const id of [DEFAULT_SECOND_ANALYSIS_PAGE_ID, DEFAULT_PREPARATION_PAGE_ID]) {
      if (pages.some(page => page.id === id)) continue;
      const seed = defaultPageSeeds.find(page => page.id === id);
      if (seed) pages.splice(insertAt++, 0, sanitizePage(seed));
    }
  }
  // Version 5 shipped the first capture of the stock pages; version 6 ships
  // the corrected Analysis/Preparation, Analysis, Preparation and Study
  // arrangements. Refresh only pages the user still has, so a page deleted on
  // purpose stays deleted.
  if (version === 5) {
    const stockAnalysisIds = new Set([
      DEFAULT_ANALYSIS_PAGE_ID,
      DEFAULT_SECOND_ANALYSIS_PAGE_ID,
      DEFAULT_PREPARATION_PAGE_ID,
      DEFAULT_STUDY_PAGE_ID,
    ]);
    for (const seed of defaultPageSeeds) {
      if (!stockAnalysisIds.has(seed.id)) continue;
      const index = pages.findIndex(page => page.id === seed.id);
      if (index !== -1) pages[index] = sanitizePage(seed);
    }
    permanent =
      pages.find(page => page.id === DEFAULT_ANALYSIS_PAGE_ID) ?? permanent;
  }
  return { version: 6, pages, defaultPageId: permanent.id };
};

export const loadPages = (store: KeyValueStore): PagesState => {
  const raw = store.getItem('analysis.pages');
  if (!raw) return createDefaultPages();
  try {
    return sanitizePages(JSON.parse(raw) as PagesState);
  } catch {
    return createDefaultPages();
  }
};

export const savePages = (store: KeyValueStore, state: PagesState): void => {
  store.setItem('analysis.pages', JSON.stringify(sanitizePages(state)));
};

export const pageById = (state: PagesState, id: string): AnalysisPage | undefined =>
  state.pages.find(page => page.id === id);

export const analysisPages = (state: PagesState): AnalysisPage[] =>
  state.pages.filter(page => page.kind === 'analysis');

export const canDeletePage = (state: PagesState, id: string): boolean => {
  const page = pageById(state, id);
  if (!page) return false;
  return !isPermanentPage(page);
};

export const duplicatePage = (state: PagesState, id: string): AnalysisPage | undefined => {
  const source = pageById(state, id);
  if (!source) return undefined;
  const copy = clonePage({
    ...source,
    id: `page-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    name: `${source.name} copy`,
    permanent: false,
  });
  const index = state.pages.findIndex(page => page.id === id);
  state.pages.splice(index + 1, 0, copy);
  return copy;
};

export const movePage = (state: PagesState, id: string, delta: number): boolean =>
  movePageTo(state, id, state.pages.findIndex(page => page.id === id) + delta);

/** Move a page to an absolute index. Array position is the persisted order. */
export const movePageTo = (state: PagesState, id: string, toIndex: number): boolean => {
  const index = state.pages.findIndex(page => page.id === id);
  if (index < 0) return false;
  const next = clamp(toIndex, 0, state.pages.length - 1);
  if (next === index) return false;
  const [page] = state.pages.splice(index, 1);
  state.pages.splice(next, 0, page!);
  return true;
};

export const removePage = (state: PagesState, id: string): boolean => {
  if (!canDeletePage(state, id)) return false;
  const index = state.pages.findIndex(page => page.id === id);
  if (index < 0) return false;
  state.pages.splice(index, 1);
  return true;
};

export const resetPageLayout = (page: AnalysisPage): AnalysisPage => ({
  ...clonePage(page),
  layout: defaultLayout(page.kind),
  columns: defaultColumns(),
  scroll: 'independent',
  preset: 'three',
});

export const componentSetting = (
  itemValue: LayoutItem,
  key: string,
): boolean | undefined => {
  const def = COMPONENT_DEFS[itemValue.type].settings.find(setting => setting.key === key);
  if (!def) return undefined;
  const value = itemValue.settings[key];
  return typeof value === 'boolean' ? value : def.default;
};

/** Update one component box, keeping the legacy mirrors and the
 *  outer ≥ inner invariant in one place. */
export const setComponentBox = (
  page: AnalysisPage,
  type: ComponentType,
  which: 'outer' | 'inner',
  patch: Partial<LayoutBox>,
): AnalysisPage => ({
  ...page,
  layout: page.layout.map(entry => {
    if (entry.type !== type) return entry;
    const outer = { ...entry.outer };
    const inner = { ...entry.inner };
    Object.assign(which === 'outer' ? outer : inner, patch);
    outer.width = clamp(outer.width, 25, 100);
    inner.width = clamp(inner.width, 10, 100);
    if (which === 'inner' && patch.width !== undefined) {
      // An explicit percentage replaces any older measured pixel width.
      inner.widthPx = null;
    }
    // The Content Area is constrained by the Layout Container; it never grows
    // the container or changes its position in the flow.
    if (outer.height !== null && inner.height !== null) {
      const available = Math.max(1, outer.height - outer.padding * 2);
      inner.height = Math.min(inner.height, available);
    }
    outer.minWidth = Math.max(outer.minWidth, inner.minWidth + outer.padding * 2);
    outer.minHeight = Math.max(outer.minHeight, inner.minHeight + outer.padding * 2);
    return { ...entry, width: outer.width, height: outer.height, outer, inner };
  }),
});

/** Place the Content Area on one axis. Exactly three states per axis:
 *  left/center/right and top/center/bottom. */
export const setComponentAlignment = (
  page: AnalysisPage,
  type: ComponentType,
  axis: 'horizontal' | 'vertical',
  value: HorizontalAlignment | VerticalAlignment,
): AnalysisPage => ({
  ...page,
  layout: page.layout.map(entry => {
    if (entry.type !== type) return entry;
    const inner = { ...entry.inner };
    if (axis === 'horizontal') {
      if (isAlignH(value)) {
        inner.alignH = value;
        // Explicit alignment is the source of truth again; drop the free
        // offsets so the two placement models can never disagree.
        inner.x = null;
        inner.y = null;
      }
    } else if (isAlignV(value)) {
      inner.alignV = value;
      inner.x = null;
      inner.y = null;
    }
    return { ...entry, inner };
  }),
});

/** Store a free pixel position for the Content Area inside its container's
 *  content box. When an axis is omitted its current offset is preserved; the
 *  renderer clamps the value to the live container before painting it. */
export const setComponentPosition = (
  page: AnalysisPage,
  type: ComponentType,
  position: { x?: number | null; y?: number | null },
): AnalysisPage => ({
  ...page,
  layout: page.layout.map(entry => {
    if (entry.type !== type) return entry;
    const inner = { ...entry.inner };
    if (position.x !== undefined) {
      inner.x =
        position.x !== null && Number.isFinite(position.x) && position.x >= 0
          ? Math.round(position.x)
          : null;
    }
    if (position.y !== undefined) {
      inner.y =
        position.y !== null && Number.isFinite(position.y) && position.y >= 0
          ? Math.round(position.y)
          : null;
    }
    return { ...entry, inner };
  }),
});

/** Cycle through the three horizontal or vertical placements. Used by the
 *  compact chrome buttons; the settings dialog exposes all six directly. */
export const cycleComponentAlignment = (
  page: AnalysisPage,
  type: ComponentType,
  axis: 'horizontal' | 'vertical',
): AnalysisPage => {
  const item = page.layout.find(entry => entry.type === type);
  if (!item) return page;
  if (axis === 'horizontal') {
    const order: HorizontalAlignment[] = ['left', 'center', 'right'];
    const next = order[(order.indexOf(item.inner.alignH) + 1) % order.length]!;
    return setComponentAlignment(page, type, 'horizontal', next);
  }
  const order: VerticalAlignment[] = ['top', 'center', 'bottom'];
  const next = order[(order.indexOf(item.inner.alignV) + 1) % order.length]!;
  return setComponentAlignment(page, type, 'vertical', next);
};

export const layoutFingerprint = (page: AnalysisPage): string =>
  JSON.stringify({
    layout: page.layout,
    columns: page.columns,
    scroll: page.scroll,
    preset: page.preset,
  });

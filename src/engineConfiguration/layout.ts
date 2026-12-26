// Column layout for the engine configuration window.
//
// Options are assumed to have equal height, so the layout is a pure function
// of the visible option count and the available width: pick as many columns
// as fit, then fill them top-to-bottom (column 1, then column 2, ...). Using
// the smallest row count that fits the chosen column count minimizes the total
// height; the last occupied column simply holds the remainder.

export const ENGINE_OPTION_MIN_COLUMN_WIDTH = 224;
export const ENGINE_OPTION_COLUMN_GAP = 12;

export interface EngineOptionLayout {
  /** Columns that actually hold options (never more than the option count). */
  columns: number;
  /** Cards in every full column; the last occupied column may hold fewer. */
  rowsPerColumn: number;
  /** Card count per occupied column, in column order. */
  columnSizes: number[];
}

/** How many columns of at least the minimum width fit in `availableWidth`. */
export function columnCountForWidth(availableWidth: number, optionCount: number): number {
  if (optionCount <= 0) return 0;
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return 1;
  const fitting = Math.floor(
    (availableWidth + ENGINE_OPTION_COLUMN_GAP) /
      (ENGINE_OPTION_MIN_COLUMN_WIDTH + ENGINE_OPTION_COLUMN_GAP),
  );
  return Math.max(1, Math.min(fitting, optionCount));
}

/**
 * Distribute `visibleCount` options column-major across the columns that fit
 * in `availableWidth`.
 *
 * Example: 23 options in 1400px (5 columns) → 5 rows per column, sizes
 * [5, 5, 5, 5, 3].
 */
export function computeEngineOptionLayout(
  visibleCount: number,
  availableWidth: number,
): EngineOptionLayout {
  if (visibleCount <= 0) {
    return { columns: 0, rowsPerColumn: 0, columnSizes: [] };
  }
  const desiredColumns = columnCountForWidth(availableWidth, visibleCount);
  const rowsPerColumn = Math.ceil(visibleCount / desiredColumns);
  const columnSizes: number[] = [];
  let remaining = visibleCount;
  while (remaining > 0) {
    const size = Math.min(rowsPerColumn, remaining);
    columnSizes.push(size);
    remaining -= size;
  }
  return { columns: columnSizes.length, rowsPerColumn, columnSizes };
}

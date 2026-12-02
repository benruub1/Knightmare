// Lichess-style wheel navigation over the analysis board, adapted from lila's
// ui/analyse/src/view/components.ts + ui/lib/src/view/stepwiseScroll.ts.
//
// Wheel events over the board step the move tree; everything else keeps its
// normal scrolling. The listener is installed once and never re-registered on
// board updates (chessground reuses the same element).

export interface BoardStepNavigation {
  next(): void;
  prev(): void;
}

/** Small pixel deltas from high-resolution trackpads are accumulated. */
const PIXEL_THRESHOLD = 10;
const BOARD_TAGS = new Set(['PIECE', 'SQUARE', 'CG-BOARD']);

/**
 * Port of lila's stepwiseScroll: ctrl-wheel (trackpad zoom) is ignored,
 * non-board targets keep their own scrolling, and one navigation step fires
 * each time the accumulated pixel delta crosses the threshold.
 */
export function stepwiseScroll(
  scrollAction: (event: WheelEvent) => void,
  shouldSkip: (event: WheelEvent) => boolean,
): (event: WheelEvent) => void {
  let accumulated = 0;
  return event => {
    if (event.ctrlKey) return; // pinch-zoom, not navigation
    if (shouldSkip(event)) return;
    event.preventDefault(); // only when we actually handle the gesture
    if (event.deltaMode === 0) {
      accumulated += event.deltaY;
      if (Math.abs(accumulated) < PIXEL_THRESHOLD) return;
    }
    accumulated = 0;
    scrollAction(event);
  };
}

/**
 * Bind wheel navigation to a board container. Repeated calls are harmless:
 * the element is tagged so a re-render cannot stack duplicate listeners.
 * Returns an unbind function (mainly useful for tests).
 */
export function bindBoardWheel(
  element: HTMLElement,
  navigation: BoardStepNavigation,
): () => void {
  if (element.dataset.boardWheelBound === 'true') return () => {};
  element.dataset.boardWheelBound = 'true';

  const onWheel = stepwiseScroll(
    event => {
      if (event.deltaY > 0) navigation.next();
      else if (event.deltaY < 0) navigation.prev();
    },
    event => {
      const target = event.target as HTMLElement | null;
      if (!target || target === element) return false;
      return !BOARD_TAGS.has(target.tagName.toUpperCase());
    },
  );
  // Non-passive is required for preventDefault() to stop the page/column from
  // scrolling (Chrome treats wheel listeners as passive by default on root).
  element.addEventListener('wheel', onWheel, { passive: false });

  return () => {
    element.removeEventListener('wheel', onWheel);
    delete element.dataset.boardWheelBound;
  };
}

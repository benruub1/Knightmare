// Shared in-app drag gesture for the layout editor.
//
// WebView2 never delivers the HTML5 drag-and-drop events reliably, and embedded
// Chromium builds differ in which pointer/mouse events they surface. The
// gesture therefore listens to both pointer and mouse events on the document in
// the capture phase:
//
// - whichever event family the host delivers drives the drag;
// - capture-phase listeners cannot be hidden by a child calling
//   stopPropagation();
// - finishing is idempotent, so a pointerup followed by a compatibility
//   mouseup cannot drop twice;
// - pointer capture is requested when available but is not required (some
//   WebView2 hosts lose it when the cursor leaves the control).
//
// The movement threshold keeps plain clicks working: nothing starts until the
// pointer really travels.

const STORAGE_KEY = 'knightmare:layout-drag-debug';

let sequence = 0;
let debug = false;
try {
  debug =
    typeof localStorage !== 'undefined' && localStorage.getItem(STORAGE_KEY) === '1';
} catch {
  debug = false;
}

/** Enable or toggle the layout-drag diagnostics. The setting survives a
 *  reload and is intentionally console-only; normal use logs nothing. */
export const setLayoutDragDebug = (enabled?: boolean): boolean => {
  debug = enabled ?? !debug;
  try {
    localStorage.setItem(STORAGE_KEY, debug ? '1' : '0');
  } catch {
    // Storage can be unavailable (private mode, non-browser tests).
  }
  console.info(`[layout-drag] diagnostics ${debug ? 'enabled' : 'disabled'}`);
  return debug;
};

export const layoutDragDebug = (...args: unknown[]): void => {
  if (debug) console.info('[layout-drag]', ...args);
};

if (typeof window !== 'undefined') {
  (window as unknown as { __knightmareLayoutDebug?: typeof setLayoutDragDebug })
    .__knightmareLayoutDebug = setLayoutDragDebug;
}

export interface DragHandlers {
  /** Called once, after the movement threshold is crossed. */
  onStart?: () => void;
  onMove?: (clientX: number, clientY: number, event: MouseEvent) => void;
  /** Only called when the gesture crossed the threshold and was released. */
  onDrop?: (clientX: number, clientY: number, event: MouseEvent) => void;
  /** Only called when a started gesture was cancelled. */
  onCancel?: () => void;
  /** Always called exactly once, including for a click without movement. */
  onEnd?: (dropped: boolean) => void;
}

export interface DragOptions {
  threshold?: number;
  label?: string;
  /** Element that should receive pointer capture when the host supports it. */
  capture?: Element | null;
}

const asMouse = (event: Event): MouseEvent => event as MouseEvent;

/** Start a drag gesture from a pointerdown or mousedown event. */
export function beginDragGesture(
  event: MouseEvent,
  handlers: DragHandlers,
  options: DragOptions = {},
): void {
  if (event.button !== 0) return;
  const threshold = options.threshold ?? 4;
  const label = options.label ?? 'item';
  const id = ++sequence;
  const startX = event.clientX;
  const startY = event.clientY;
  let started = false;
  let finished = false;
  let moves = 0;

  const currentTarget = event.currentTarget;
  const captureTarget =
    options.capture ?? (currentTarget instanceof Element ? currentTarget : null);
  const pointerId =
    typeof (event as PointerEvent).pointerId === 'number'
      ? (event as PointerEvent).pointerId
      : undefined;
  let captured = false;

  // Capture only once the gesture really starts. Capturing on the initial
  // press would retarget the compatibility mouseup/click to the capture
  // element on some Chromium builds, which breaks a plain click on a library
  // item (the click would no longer target the button).
  const capturePointer = (): void => {
    if (captured || !captureTarget || pointerId === undefined) return;
    try {
      captureTarget.setPointerCapture(pointerId);
      captured = true;
    } catch {
      // Not supported for this target/pointer; the document listeners still work.
    }
  };

  const removeListeners = (): void => {
    document.removeEventListener('pointermove', move, true);
    document.removeEventListener('mousemove', move, true);
    document.removeEventListener('pointerup', up, true);
    document.removeEventListener('mouseup', up, true);
    document.removeEventListener('pointercancel', cancel, true);
    window.removeEventListener('blur', cancel);
  };

  const end = (dropped: boolean, releaseEvent?: MouseEvent): void => {
    if (finished) return;
    finished = true;
    removeListeners();
    if (captured && captureTarget && pointerId !== undefined) {
      try {
        captureTarget.releasePointerCapture(pointerId);
      } catch {
        // Already released by the host.
      }
    }
    if (!started) {
      layoutDragDebug('end', { id, label, started: false, dropped: false });
      handlers.onEnd?.(false);
      return;
    }
    try {
      if (dropped && releaseEvent) {
        layoutDragDebug('drop', {
          id,
          label,
          x: releaseEvent.clientX,
          y: releaseEvent.clientY,
          moves,
        });
        handlers.onDrop?.(
          releaseEvent.clientX,
          releaseEvent.clientY,
          releaseEvent,
        );
      } else {
        layoutDragDebug('cancel', { id, label, moves });
        handlers.onCancel?.();
      }
    } finally {
      handlers.onEnd?.(dropped);
    }
  };

  const move = (raw: Event): void => {
    if (finished) return;
    const moveEvent = asMouse(raw);
    if (!started) {
      if (
        Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) <
        threshold
      ) {
        return;
      }
      started = true;
      // A real drag is in progress; capture now so movement keeps coming even
      // over child elements. Plain clicks never reach this point.
      capturePointer();
      layoutDragDebug('start', {
        id,
        label,
        event: moveEvent.type,
        pointerType: (moveEvent as PointerEvent).pointerType,
      });
      handlers.onStart?.();
    }
    moves += 1;
    if (moves <= 3 || moves % 10 === 0) {
      layoutDragDebug('move', {
        id,
        label,
        x: moveEvent.clientX,
        y: moveEvent.clientY,
        event: moveEvent.type,
        moves,
      });
    }
    if (moveEvent.cancelable) moveEvent.preventDefault();
    handlers.onMove?.(moveEvent.clientX, moveEvent.clientY, moveEvent);
  };

  const up = (raw: Event): void => {
    end(true, asMouse(raw));
  };

  const cancel = (): void => {
    end(false);
  };

  layoutDragDebug('down', {
    id,
    label,
    x: startX,
    y: startY,
    event: event.type,
    pointerType: (event as PointerEvent).pointerType,
  });

  // Capture phase so interactive children of a component cannot swallow the
  // ongoing gesture with stopPropagation().
  document.addEventListener('pointermove', move, true);
  document.addEventListener('mousemove', move, true);
  document.addEventListener('pointerup', up, true);
  document.addEventListener('mouseup', up, true);
  document.addEventListener('pointercancel', cancel, true);
  window.addEventListener('blur', cancel);
}

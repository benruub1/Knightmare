// Lichess-inspired player information bars integrated with the board frame.
// The bar above the board always shows the player whose pieces are on top, and
// the bar below shows the player whose pieces are on the bottom; flipping the
// board therefore moves each name with its pieces. Tags come from the PGN of
// the game currently loaded into the analysis tree (App.headers).

export type PgnHeaders = ReadonlyArray<readonly [string, string]>;
export type BoardOrientation = 'white' | 'black';

interface Side {
  name: string;
  elo?: string;
}

interface GameHeaderData {
  white?: Side;
  black?: Side;
  result?: string;
}

const lookup = (headers: PgnHeaders, key: string): string => {
  const lower = key.toLowerCase();
  return headers.find(([name]) => name.toLowerCase() === lower)?.[1]?.trim() ?? '';
};

/** PGN results are shown exactly as stored in the combined label. */
export const displayResult = (result: string): string => result.trim();

export type ScoreKind = 'win' | 'loss' | 'draw';

/** A player's half of the result: 1, 0 or 1/2 (undefined for unfinished). */
export function playerScore(
  result: string | undefined,
  color: BoardOrientation,
): { text: string; kind: ScoreKind } | undefined {
  switch (result?.trim()) {
    case '1-0':
      return color === 'white' ? { text: '1', kind: 'win' } : { text: '0', kind: 'loss' };
    case '0-1':
      return color === 'white' ? { text: '0', kind: 'loss' } : { text: '1', kind: 'win' };
    case '1/2-1/2':
      return { text: '1/2', kind: 'draw' };
    default:
      return undefined;
  }
}

/** Substitute the linked players' current canonical names for display. The
 *  original PGN names stay untouched; only the rendered headers change. */
export const headersWithPlayerNames = (
  headers: PgnHeaders,
  names: { white?: string | null; black?: string | null },
): PgnHeaders => {
  const white = names.white?.trim();
  const black = names.black?.trim();
  if (!white && !black) return headers;
  return headers.map(([key, value]) => {
    const lower = key.toLowerCase();
    if (white && lower === 'white') return [key, white] as const;
    if (black && lower === 'black') return [key, black] as const;
    return [key, value] as const;
  });
};

/** Derive the active game's player/result information from its tags. */
export function gameHeaderData(headers: PgnHeaders): GameHeaderData | null {
  const whiteName = lookup(headers, 'White');
  const blackName = lookup(headers, 'Black');
  if (!whiteName && !blackName) return null;

  const data: GameHeaderData = {};
  const whiteElo = lookup(headers, 'WhiteElo');
  const blackElo = lookup(headers, 'BlackElo');
  if (whiteName) data.white = { name: whiteName, ...(whiteElo ? { elo: whiteElo } : {}) };
  if (blackName) data.black = { name: blackName, ...(blackElo ? { elo: blackElo } : {}) };
  const result = lookup(headers, 'Result');
  if (result) data.result = displayResult(result);
  return data;
}

const sideText = (side: Side): string =>
  side.elo ? `${side.name} (${side.elo})` : side.name;

/** Full combined description, used for accessibility and tests. */
export const combinedGameLabel = (data: GameHeaderData): string =>
  [data.white && sideText(data.white), data.result, data.black && sideText(data.black)]
    .filter((part): part is string => Boolean(part))
    .join(' — ');

/** Score → light-grey separator → bold name → non-bold rating in brackets. */
const renderStrip = (side: Side, color: BoardOrientation, result?: string): DocumentFragment => {
  const fragment = document.createDocumentFragment();
  const score = playerScore(result, color);
  if (score) {
    const scoreEl = document.createElement('span');
    scoreEl.className = `player-strip__score player-strip__score--${score.kind}`;
    scoreEl.textContent = score.text;
    const separator = document.createElement('span');
    separator.className = 'player-strip__separator';
    separator.setAttribute('aria-hidden', 'true');
    separator.textContent = '|';
    fragment.append(scoreEl, ' ', separator, ' ');
  }
  const name = document.createElement('span');
  name.className = 'player-strip__name';
  name.textContent = side.name;
  fragment.append(name);
  if (side.elo) {
    const rating = document.createElement('span');
    rating.className = 'player-strip__rating';
    rating.textContent = `(${side.elo})`;
    fragment.append(' ', rating);
  }
  return fragment;
};

/**
 * Render the two board-attached player bars. No data (FEN, multi-game group,
 * untagged sample) removes the bars entirely and restores the board's corners.
 */
export function renderGamePlayers(
  frame: HTMLElement,
  headers: PgnHeaders,
  orientation: BoardOrientation,
): boolean {
  const top = frame.querySelector<HTMLElement>('.analyse__player-strip--top')!;
  const bottom = frame.querySelector<HTMLElement>('.analyse__player-strip--bottom')!;
  const row = frame.closest<HTMLElement>('.analyse__board-row');
  const data = gameHeaderData(headers);
  const hadPlayers = frame.classList.contains('has-players');

  top.replaceChildren();
  bottom.replaceChildren();
  frame.removeAttribute('aria-label');

  if (!data) {
    frame.classList.remove('has-players');
    row?.classList.remove('has-players');
    top.hidden = true;
    bottom.hidden = true;
    return hadPlayers;
  }

  const topColor: BoardOrientation = orientation === 'white' ? 'black' : 'white';
  const bottomColor: BoardOrientation = orientation === 'white' ? 'white' : 'black';
  const topSide = topColor === 'white' ? data.white : data.black;
  const bottomSide = bottomColor === 'white' ? data.white : data.black;

  frame.classList.add('has-players');
  row?.classList.add('has-players');
  top.hidden = !topSide;
  bottom.hidden = !bottomSide;
  if (topSide) top.append(renderStrip(topSide, topColor, data.result));
  if (bottomSide) bottom.append(renderStrip(bottomSide, bottomColor, data.result));
  frame.setAttribute('aria-label', combinedGameLabel(data));
  return hadPlayers !== frame.classList.contains('has-players');
}

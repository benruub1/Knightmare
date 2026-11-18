// Port of scalachess 18.0.0 `Divider` (core/src/main/scala/Divider.scala).
// The original receives boards *before* each move; callers pass the same
// sequence so phase indices line up with Lichess' `Division.middle/end`.
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later.

export interface RawDivision {
  middle?: number;
  end?: number;
  plies: number;
}

interface Bitboards {
  occupied: bigint;
  white: bigint;
  black: bigint;
  pawns: bigint;
  kings: bigint;
}

const FIRST_RANK = 0xffn;
const LAST_RANK = 0xffn << 56n;
const HOME_ROW = 0x0303n;

const bit = (square: number): bigint => 1n << BigInt(square);

const popcount = (value: bigint): number => {
  let count = 0;
  for (let bits = value; bits !== 0n; bits &= bits - 1n) count += 1;
  return count;
};

const parseBoard = (fen: string): Bitboards | undefined => {
  const placement = fen.split(/\s+/)[0];
  if (!placement) return undefined;
  let rank = 7;
  let file = 0;
  let occupied = 0n;
  let white = 0n;
  let black = 0n;
  let pawns = 0n;
  let kings = 0n;

  for (const char of placement) {
    if (char === '/') {
      if (file !== 8 || rank === 0) return undefined;
      rank -= 1;
      file = 0;
      continue;
    }
    if (char >= '1' && char <= '8') {
      file += Number(char);
      if (file > 8) return undefined;
      continue;
    }
    const role = char.toLowerCase();
    if (!'pnbrqk'.includes(role) || file > 7) return undefined;
    const square = rank * 8 + file;
    const squareBit = bit(square);
    occupied |= squareBit;
    if (char === role) black |= squareBit;
    else white |= squareBit;
    if (role === 'p') pawns |= squareBit;
    if (role === 'k') kings |= squareBit;
    file += 1;
  }

  if (rank !== 0 || file !== 8) return undefined;
  return { occupied, white, black, pawns, kings };
};

const majorsAndMinors = (board: Bitboards): number =>
  popcount(board.occupied & ~(board.kings | board.pawns));

const backrankSparse = (board: Bitboards): boolean =>
  popcount(FIRST_RANK & board.white) < 4 || popcount(LAST_RANK & board.black) < 4;

const score = (y: number, white: number, black: number): number => {
  switch (white) {
    case 0:
      switch (black) {
        case 1:
          return 1 + y;
        case 2:
          return y < 6 ? 2 + (6 - y) : 0;
        case 3:
        case 4:
          return y < 7 ? 3 + (7 - y) : 0;
        default:
          return 0;
      }
    case 1:
      switch (black) {
        case 0:
          return 1 + (8 - y);
        case 1:
          return 5 + Math.abs(4 - y);
        case 2:
          return 4 + (7 - y);
        case 3:
          return 5 + (7 - y);
        default:
          return 0;
      }
    case 2:
      switch (black) {
        case 0:
          return y > 2 ? 2 + (y - 2) : 0;
        case 1:
          return 4 + (y - 1);
        case 2:
          return 7;
        default:
          return 0;
      }
    case 3:
      switch (black) {
        case 0:
          return y > 1 ? 3 + (y - 1) : 0;
        case 1:
          return 5 + (y - 1);
        default:
          return 0;
      }
    case 4:
      return black === 0 && y > 1 ? 3 + (y - 1) : 0;
    default:
      return 0;
  }
};

const MIXEDNESS_REGIONS: readonly bigint[] = Array.from({ length: 49 }, (_, index) => {
  const x = index % 7;
  const y = Math.floor(index / 7);
  return HOME_ROW << BigInt(x + 8 * y);
});

const mixedness = (board: Bitboards): number => {
  let total = 0;
  MIXEDNESS_REGIONS.forEach((region, index) => {
    const y = Math.floor(index / 7) + 1;
    total += score(y, popcount(board.white & region), popcount(board.black & region));
  });
  return total;
};

export const divideFens = (fens: readonly string[]): RawDivision => {
  if (fens.length === 0) return { plies: 0 };
  const boards: Bitboards[] = [];
  for (const fen of fens) {
    const board = parseBoard(fen);
    if (!board) return { plies: fens.length };
    boards.push(board);
  }

  const middleIndex = boards.findIndex(
    board => majorsAndMinors(board) <= 10 || backrankSparse(board) || mixedness(board) > 150,
  );
  const endIndex =
    middleIndex === -1 ? -1 : boards.findIndex(board => majorsAndMinors(board) <= 6);
  const middle =
    middleIndex !== -1 && (endIndex === -1 || middleIndex < endIndex) ? middleIndex : undefined;

  return {
    ...(middle === undefined ? {} : { middle }),
    ...(endIndex === -1 ? {} : { end: endIndex }),
    plies: fens.length,
  };
};

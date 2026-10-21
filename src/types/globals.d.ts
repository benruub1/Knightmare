// Minimal ambient types, adapted from lila (ui/@types/lichess/index.d.ts + chessground.d.ts)
// Copyright (c) 2012-2026 the lila authors, AGPL-3.0-or-later
// Modifications: reduced to the analysis-board subset only.
import * as cg from '@lichess-org/chessground/types';

declare global {
  type CgApi = import('@lichess-org/chessground/api').Api;
  type CgConfig = import('@lichess-org/chessground/config').Config;
  type Color = cg.Color;
  type Role = cg.Role;
  type Key = cg.Key;
  type FEN = cg.FEN;
  type Dests = cg.Dests;
  type Piece = cg.Piece;

  type VariantKey =
    | 'standard'
    | 'chess960'
    | 'antichess'
    | 'fromPosition'
    | 'kingOfTheHill'
    | 'threeCheck'
    | 'atomic'
    | 'horde'
    | 'racingKings'
    | 'crazyhouse';

  type Uci = string;
  type San = string;
  type Ply = number;
}

export {};

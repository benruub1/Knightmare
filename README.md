# Knightmare — Chess Analysis Desktop

A standalone desktop chess analysis application that reuses as much of the
[Lichess lila](https://github.com/lichess-org/lila) analysis frontend as
practical — analysis board, move tree with variations, local engine
evaluation (Stockfish wasm), opening preparation, and a personal game
database — **without** any gameplay, puzzles, tournaments, chat, or social
features.

## Goals

- High-quality analysis board (chessground): smooth dragging, animations,
  legal-move indicators, arrows/circles, last-move highlighting.
- Move tree with nested variations, comments, glyphs, and full keyboard
  navigation matching Lichess interaction quality.
- Local engine analysis: evaluation gauge, multiple principal variations,
  hover previews of engine lines (Stockfish wasm in-browser/in-app).
- PGN import/export, saved studies/chapters, personal notes.
- Personal game database with filters, game download from online sources,
  and an aggregate opening tree (OpeningTree-style statistics across all
  games matching the active filters).

## Intended architecture

- **Shell:** Tauri 2 (desktop) with a TypeScript frontend.
- **Shared core:** move-tree model adapted from lila's `ui/lib/src/tree`,
  chess rules/PGN via chessops, board via `@lichess-org/chessground`.
- **Analysis UI:** views/move-list/engine panels adapted from lila's
  `ui/analyse` and `ui/lib/src/ceval`, decoupled from Lichess services.
- **Data:** local storage for games/studies; local aggregate index powering
  the opening tree; optional download from Lichess's public game-export API.
- No Lila server, MongoDB, Redis, lila-ws, or fishnet dependencies.

## Status

- **M0 / M1 (current):** Tauri 2 shell builds (`cargo build`), analysis
  board with chessground (legal-move indicators, last-move highlight,
  click/drag input, auto-queen), move tree with nested variations, PGN
  import/export, plain-DOM move list, keyboard navigation (arrows /
  Home / End). Core tree/PGN logic is adapted from lila's
  `ui/lib/src/tree` and `ui/analyse/src` (see provenance headers).
- Gates: `pnpm typecheck`, `pnpm build`, `pnpm test` (node:test),
  `cargo build` in `src-tauri/`.
- Reference checkout of lila lives separately and is not modified.

## Milestones

- **M0** Board foundation (chessground, FEN, moves, promotion) ✅
- **M1** Move tree, PGN import/export, navigation, variations ✅
- **M2** Engine analysis (eval gauge, multi-PV, hover previews)
- **M3** Preferences, themes/piece sets, sounds, annotations
- **M4** Personal game database (import, filters, download)
- **M5** Aggregate opening tree over the personal database
- **M6** Studies, saved variations, notes, lossless PGN round-trip

## Licensing

Application source will be maintained under a license to be chosen before
first distribution. Reused Lila code is AGPL-3.0-or-later (see
`THIRD_PARTY_NOTICES.md`); all third-party licences must be verified before
distribution.

# Knightmare

Knightmare is a standalone desktop chess analysis application: a board, an
engine, and a personal library of games, positions, and studies — without a
browser tab, an online account, or a server.

## What is Knightmare?

Knightmare brings the analysis workflow of a modern chess site to a local
desktop application. It is built for players who want to review their own
games, prepare openings, annotate positions, and study with an engine while
keeping everything on their own computer.

It reuses the analysis board, move-tree, and engine-panel approach from
[Lichess lila](https://github.com/lichess-org/lila) but has no gameplay,
puzzles, tournaments, chat, or social features. There is no Lichess account,
MongoDB, Redis, or Fishnet dependency.

## Features

- **Analysis board** with smooth dragging, legal-move hints, last-move
  highlighting, arrows, and square highlights.
- **Move tree** with nested variations, comments, glyphs, and keyboard
  navigation.
- **Local engine analysis** through an external UCI engine (for example
  Stockfish): evaluation gauge, multiple principal variations, engine arrows,
  and hover previews. The engine is not bundled.
- **PGN import and export**, including full variations, comments, NAGs, and
  shape annotations.
- **Personal game database** with PGN import, duplicate detection, player
  discovery, filters, and an aggregate opening explorer.
- **Positions and studies library** with folders, tags, search, sorting,
  bulk moves, and full-tree persistence.
- **Player profiles** and optional synchronisation of Lichess and Chess.com
  games into the local library.
- **Preferences** for board themes, piece sets, notation, sounds, layout, and
  engine settings, applied live.
- **Browser mode**: the same Rust backend can serve the frontend to a local
  browser at `http://127.0.0.1:8787/`.

All library data, annotations, and settings are stored locally. Installing,
updating, or uninstalling Knightmare does not touch an unrelated application's
data, and Stable and Dev installations keep separate databases.

## Architecture

- **Frontend:** TypeScript, using `@lichess-org/chessground` for the board and
  `chessops` for chess rules and PGN handling.
- **Desktop framework:** Tauri 2.
- **Backend:** Rust, exposing database, engine, import, and sync commands over
  Tauri's IPC (and over HTTP in browser mode).
- **Database:** SQLite, stored in the per-user local application data
  directory (`%LOCALAPPDATA%\com.github.benruub1.knightmare\` on Windows).

## Installation

Download the latest Knightmare Windows installer from the
[Releases page](https://github.com/benruub1/Knightmare/releases).

1. Download the Windows installer (`knightmare-setup.exe`).
2. Run the setup executable.
3. Follow the installation instructions.
4. Launch Knightmare from the Start Menu.

The installer does not require administrator rights, Git, pnpm, Rust, or a
terminal. Knightmare checks for updates automatically and notifies you when a
new version is available.

The optional development channel, **Knightmare Dev**, installs alongside
Stable with its own Start Menu shortcut and its own data directory.

### Development

To build Knightmare from source you need Node.js with pnpm, a Rust toolchain,
and the platform dependencies required by Tauri 2.

```sh
pnpm install
pnpm tauri dev
```

`pnpm tauri dev` rebuilds the frontend before launching. `pnpm build` produces
the `dist/` bundle on its own when you only need to inspect the build output.
Local development bundles skip the startup update check; test the updater with
an installed Knightmare Dev build.

Useful commands:

```sh
pnpm test                 # frontend and script tests
pnpm typecheck            # TypeScript type check
pnpm build:stable         # local unsigned Stable installers
pnpm build:dev            # local unsigned Dev installers
```

Engine analysis is optional. To fetch Stockfish into the git-ignored
`engine/stockfish/` directory for local development, run `pnpm setup`.

See [`docs/distribution.md`](docs/distribution.md) for channel design and
installer details, and [`RELEASING.md`](RELEASING.md) for the release and
signing runbook.

## License & Acknowledgements

The application source license is to be chosen before the first public
distribution; no `LICENSE` file is present yet. Reused Lichess lila code is
AGPL-3.0-or-later. Chess rules and PGN handling come from
[chessops](https://github.com/niklasf/chessops), and the board is
[chessground](https://github.com/lichess-org/chessground). See
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) for the full list of
third-party components and their licenses.

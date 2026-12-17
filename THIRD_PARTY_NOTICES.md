# Third-Party Notices

> **STATUS: commercial-distribution audit complete (2026-12-14).**
>
> Knightmare itself is licensed **AGPL-3.0-or-later** (see `LICENSE` and
> `NOTICE`). The audit below records every third-party component that ships
> with the application, its license, and the compatibility reasoning. A license
> scan of both lockfiles (`pnpm licenses list` and `cargo metadata`) was run on
> this date; no shipped component is non-commercial or otherwise incompatible
> with an AGPL-3.0-or-later distribution.

## Knightmare licence

| Component | Licence |
|---|---|
| Knightmare source and original assets | **AGPL-3.0-or-later** |

Commercial use, redistribution, modification, and donations are permitted under
the AGPL. The obligations are the AGPL's own: preserve notices, keep the source
under the same licence, and offer the complete corresponding source (including
to users interacting with a modified version over a network).

### Compatibility summary

- Lichess lila, chessground, chessops, shakmaty, and pgn-reader are
  **GPL-3.0-or-later**. GPLv3 and AGPLv3 are designed to combine: GPLv3 §13
  explicitly permits linking or combining GPLv3-covered code with AGPLv3 code,
  and the combined work may be conveyed under AGPLv3.
- GPLv2-or-later artwork (the Cburnett and Merida piece sets) may be used under
  GPLv3 terms through the "or later" option, then combined with the AGPLv3 work
  under GPLv3 §13.
- Permissive licences (MIT, Apache-2.0, BSD, ISC, Zlib, CC0, Unlicense,
  Unicode-3.0, MPL-2.0, LGPL-2.1-or-later) are compatible with an AGPLv3
  distribution; their attribution requirements are recorded below.
- No CC BY-NC or otherwise non-commercial component, and no unlicensed sampled
  audio, remains in the shipped tree.

## npm dependencies

Runtime dependencies (bundled into the frontend):

| Component | Use | Licence |
|---|---|---|
| `@lichess-org/chessground` 10.5.0 | Board rendering and interaction | **GPL-3.0-or-later** |
| `chessops` 0.15.1 | Chess rules, FEN/UCI/SAN/PGN parsing | **GPL-3.0-or-later** |
| `@badrap/result` 0.3.1 | Result type (chessops dependency, also imported directly) | **MIT** |
| `@tauri-apps/api` 2.13.0 | Tauri IPC and plugin bindings | **Apache-2.0 OR MIT** |
| `@tauri-apps/plugin-opener` 2.7.3 | Opens donation and issue-tracker links in the system browser | **MIT OR Apache-2.0** |
| `@tauri-apps/plugin-process` 2.4.0 | Process/relaunch plugin | **MIT OR Apache-2.0** |
| `@tauri-apps/plugin-updater` 2.14.1 | Update check and install | **MIT OR Apache-2.0** |

Development-only dependencies (not shipped in the application bundle):

| Component | Use | Licence |
|---|---|---|
| `@tauri-apps/cli` 2.13.0 and platform binary | Tauri CLI | **Apache-2.0 OR MIT** |
| `typescript` 7.0.2 and platform compiler | Type checking | **Apache-2.0** |
| `esbuild` 0.28.2 and platform binary | Bundler | **MIT** |
| `jsdom` 30.1.3 | DOM for frontend tests | **MIT** |
| `@types/node` 24.19.2, `@types/jsdom` 30.0.0 | Type definitions | **MIT** |

`pnpm licenses list` also reports the following transitive licenses, all
compatible with AGPLv3: Apache-2.0, BSD-2-Clause, BSD-3-Clause,
BlueOak-1.0.0, CC0-1.0, ISC, MIT, MIT-0, and MIT OR Apache-2.0. The complete
per-package report can be regenerated with `pnpm licenses list`.

## Lichess lila (adapted source)

| Component | Use | Licence |
|---|---|---|
| **Lichess lila** (`lichess-org/lila`) | Move-tree model (`ui/lib/src/tree`), PGN import/export, controller wiring adapted into `src/tree/` and `src/app.ts`; ambient types from `ui/@types/lichess`; board/theme naming and the explorer board CSS adapted from `ui/lib/css/theme/board/_boards.scss`. | **AGPL-3.0-or-later** |

Copied and adapted code retains lila's AGPL-3.0-or-later terms. Every adapted
file carries a provenance header naming its lila source. Lila's `COPYING.md`
exceptions were reviewed; only free assets were copied (see below).

## Board and piece assets (Settings → Board)

Files under `assets/board/` and `assets/piece/` are copied from the lila
reference tree. Board textures are applied through CSS custom properties; each
piece set is twelve SVGs (white and black P/R/N/B/Q/K). The catalogues live in
`src/prefs.ts`.

### Board textures

`public/images/board/` — the lila authors and
[pirouetti](https://lichess.org/@/pirouetti) — **AGPLv3+**.

Offered themes: blue, blue2, blue3, blue-marble, brown, canvas (canvas2),
green, green-plastic, grey, horsey, ic, leather, maple, maple2, marble, metal,
newspaper (SVG), olive, pink (pink-pyramid), purple, purple-diag, wood, wood2,
wood3, wood4.

### Piece sets

Only sets whose lila licence permits commercial use are shipped.

| Set | Author(s) | Licence |
|---|---|---|
| cburnett | Colin M.L. Burnett | GPLv2+ (used under GPLv3 terms) |
| merida | Armando Hernandez Marroquin | GPLv2+ (used under GPLv3 terms) |
| chessnut | Alexis Luengas | Apache 2.0 |
| letter | usolando | AGPLv3+ |
| pirouetti | pirouetti | AGPLv3+ |
| shapes | flugsio | CC BY-SA 4.0 |
| pixel | therealqtpi | AGPLv3+ |
| rhosgfx | RhosGFX | CC0 1.0 |
| fantasy | Maurizio Monge | MIT |
| spatial | Maurizio Monge | MIT |
| celtic | Maurizio Monge | MIT |
| kiwen-suwi | neverRare | CC BY 4.0 |
| firi | James Faure | CC BY 4.0 |
| mpchess | Maxime Chupin | GPLv3+ |
| totoy | Kosal Sen | CC BY 4.0 |
| papercut | Nikolay Anzarov | CC BY 4.0 |

CC BY sets require attribution and preserve their own licence terms. CC BY-SA
sets (shapes) additionally require share-alike for the asset. These obligations
are satisfied by this notice and by retaining the asset files unchanged.

### Assets removed for commercial distribution

The following **non-commercial (CC BY-NC-SA)** piece sets were deleted from
`assets/piece/` and from the `PIECE_SETS` catalogue in `src/prefs.ts`:

caliente, staunty, maestro, anarcandy, fresca, gioco, icpieces, tatiana,
dubrovny, cardinal, xkcd, horsey, disguised, california, cooke,
minimal-warmth.

Sets lila lists as freeware-without-terms (chess7, companion, leipzig,
reillycraig, riohacha), personal-use-only (alpha), or non-derivative
(shahi-ivory-brown) were already deliberately excluded.

A stored preference that still names a removed set resolves to the default
(`cburnett`) through `pieceSet()`, so existing installations keep working.

## Opening data

`assets/openings/a.tsv` … `e.tsv` come from
[lichess-org/chess-openings](https://github.com/lichess-org/chess-openings)
(ECO code, opening name and PGN moves per line). The dataset is released under
**CC0 1.0 Universal** (public domain dedication); its `COPYING.txt` ships next
to the data in `assets/openings/`. Knightmare parses it locally to identify
openings by position.

## Sounds

Knightmare ships **no sampled audio**. The move, capture, check, and checkmate
cues in `src/sound.ts` are synthesised at runtime with WebAudio oscillators and
short generated noise buffers, so there is no third-party recording to license.

The previously copied lila `public/sound/standard` files (Move, Capture, Check,
Checkmate) were removed from `src/sound/`, and `scripts/build.mjs` no longer
copies a `sound/` directory. Those files fall under lila's non-free "other
sounds in public/sound" exception and were therefore unsuitable for a
commercial distribution. The playback structure (global 100ms gate,
latest-call-wins trailing play, SAN-driven layering) remains adapted from lila's
`ui/site/src/sound.ts` and is covered by lila's AGPL-3.0-or-later terms.

## Rust / Tauri crates

The full dependency graph was inventoried with `cargo metadata`. Direct
components:

| Component | Use | Licence |
|---|---|---|
| `tauri` 2.13.0 | Desktop shell | **Apache-2.0 OR MIT** |
| `tauri-build` 2.8.0 | Build script | **Apache-2.0 OR MIT** |
| `tauri-plugin-dialog` / `tauri-plugin-opener` / `tauri-plugin-process` / `tauri-plugin-updater` | Native dialogs, external URLs, relaunch and updates | **Apache-2.0 OR MIT** |
| `shakmaty` 0.30.2 | Chess rules, position replay, EPD/SAN handling | **GPL-3.0-or-later** |
| `pgn-reader` 0.29.1 | PGN parsing for historical-game replay | **GPL-3.0-or-later** |
| `rusqlite` 0.33.0 | SQLite access (bundled SQLite) | **MIT** |
| `reqwest` 0.13.5 | HTTP client for online-game sync | **MIT OR Apache-2.0** |
| `rustls` 0.23.46 | TLS | **Apache-2.0 OR ISC OR MIT** |
| `serde` / `serde_json` | Serialisation | **MIT OR Apache-2.0** |
| `sha2` | Content hashing | **MIT OR Apache-2.0** |
| `tokio` | Async runtime | **MIT** |
| `bytes`, `futures-util` | Async I/O utilities | **MIT** |

The complete transitive graph (Tauri/wry/tao, GTK/WebKit bindings, Windows and
macOS platform crates, SQLite, TLS, ICU, etc.) uses only these licence
families: MIT, Apache-2.0, BSD-2/3-Clause, ISC, Zlib, CC0-1.0, Unlicense,
Unicode-3.0, MPL-2.0, LGPL-2.1-or-later, and GPL-3.0-or-later. All are
compatible with AGPLv3 distribution. **No non-commercial, proprietary, or
unlicensed crate is present.** The graph can be regenerated with:

```sh
cargo metadata --manifest-path src-tauri/Cargo.toml --format-version 1
```

## Not bundled

| Component | Status |
|---|---|
| **Stockfish** | Not bundled. Users may point Knightmare at an external UCI engine; that engine remains under its own license. `pnpm setup` downloads Stockfish only into the git-ignored `engine/stockfish/` directory for local development. |
| **Lichess logo / branding** | Not copied. `Knightmare_logo*.png` and `src-tauri/icons/` belong to this project. |
| **Online services** | No hosted service is operated by Knightmare. Direct connections to Lichess and Chess.com use their public APIs under those platforms' terms. |

## Source-reference checkout

`lila-master/` is a local, git-ignored reference checkout used during
development. It is not part of the source tree, the build, or any installer.

## Obligations checklist

- [x] Choose the application licence (AGPL-3.0-or-later) and add `LICENSE` /
      `NOTICE`
- [x] Record the licence in `package.json` and `src-tauri/Cargo.toml`
- [x] Generate a complete npm licence report (`pnpm licenses list`)
- [x] Generate a complete Rust/cargo licence report (`cargo metadata`)
- [x] Record every adapted lila file with a provenance header
- [x] Remove non-commercial piece sets and unlicensed sampled sounds
- [x] Document remaining third-party assets and their attribution here
- [x] Confirm licence compatibility with AGPL-3.0-or-later
- [ ] Re-run this audit whenever a dependency or asset is added

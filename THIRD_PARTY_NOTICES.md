# Third-Party Notices

> **STATUS: npm dependency licences verified (2026-10-21) via
> `pnpm licenses list`. Full Rust/cargo inventory and asset review still
> required before any distribution.**

## Verified npm dependencies

| Component | Use | License (verified) |
|---|---|---|
| `@lichess-org/chessground` 10.5.0 | Board rendering and interaction | **GPL-3.0-or-later** |
| `chessops` 0.15.1 | Chess rules, FEN/UCI/SAN/PGN parsing | **GPL-3.0-or-later** |
| `@badrap/result` 0.3.1 | Result type (chessops dependency, also imported directly) | **MIT** |
| `esbuild` 0.28.2 (dev) | Bundler for app and test builds | **MIT** |
| `typescript` 7.0.2 (dev) | Type checking | **Apache-2.0** |
| `@types/node` 24.19.2 (dev) | Node types for tests | **MIT** |
| `undici-types` (dev, transitive) | Types (via `@types/node`) | **MIT** |
| `@tauri-apps/cli` 2.12.3 (dev) | Tauri CLI | **Apache-2.0 OR MIT** |
| `@tauri-apps/cli-linux-x64-gnu` (dev, transitive) | Tauri CLI binary | **Apache-2.0 OR MIT** |
| `@esbuild/linux-x64` (dev, transitive) | esbuild binary | **MIT** |
| `@typescript/typescript-linux-x64` (dev, transitive) | TypeScript compiler binary | **Apache-2.0** |

## Lila (source reference / adapted code)

| Component | Use | License notes |
|---|---|---|
| **Lichess lila** (`lichess-org/lila`) | Move-tree model (`ui/lib/src/tree`), PGN import/export, controller wiring adapted into `src/tree/` and `src/app.ts`; ambient types from `ui/@types/lichess` | **AGPL-3.0-or-later** (`LICENSE`, `COPYING.md`), with per-asset exceptions (some piece sets and sounds are CC BY-NC-SA / non-free). Copied code inherits AGPL obligations, including network-use provisions. Every adapted file carries a provenance header. |
| **Lichess sound assets** (`public/sound/standard`: Move, Capture; Check/Checkmate resolve to `Silence`) | Board move/capture/check audio, copied into `src/sound/`, playback rule adapted from `ui/site/src/sound.ts` | Same repository terms as lila above; **per-asset sound licensing must be re-verified before distribution** (the lila tree already flags sounds as possibly CC BY-NC-SA / non-free). |

## Lila board and piece assets (Settings → Board)

Copied verbatim from the lila reference checkout into `assets/board/` and
`assets/piece/`. Board textures are applied with CSS custom properties;
piece sets are 12 SVGs each (white and black P/R/N/B/Q/K). The theme and
set catalogues live in `src/prefs.ts`.

**Board textures** — `public/images/board/` — the lila authors and
[pirouetti](https://lichess.org/@/pirouetti) — **AGPLv3+**. Offered themes:
blue, blue2, blue3, blue-marble, brown, canvas (canvas2), green,
green-plastic, grey, horsey, ic, leather, maple, maple2, marble, metal,
newspaper (SVG), olive, pink (pink-pyramid), purple, purple-diag, wood,
wood2, wood3, wood4.

**Piece sets** — `public/piece/` — licences from lila's `COPYING.md`:

| Set | Author(s) | Licence | Distribution note |
|---|---|---|---|
| cburnett | Colin M.L. Burnett | GPLv2+ | copyleft |
| merida | Armando Hernandez Marroquin | GPLv2+ | copyleft |
| chessnut | Alexis Luengas | Apache 2.0 | permissive |
| letter | usolando | AGPLv3+ | copyleft |
| pirouetti | pirouetti | AGPLv3+ | copyleft |
| shapes | flugsio | CC BY-SA 4.0 | share-alike |
| pixel | therealqtpi | AGPLv3+ | copyleft |
| rhosgfx | RhosGFX | CC0 1.0 | public domain |
| fantasy | Maurizio Monge | MIT | permissive |
| spatial | Maurizio Monge | MIT | permissive |
| celtic | Maurizio Monge | MIT | permissive |
| kiwen-suwi | neverRare | CC BY 4.0 | attribution |
| firi | James Faure | CC BY 4.0 | attribution |
| mpchess | Maxime Chupin | GPLv3+ | copyleft |
| totoy | Kosal Sen | CC BY 4.0 | attribution |
| papercut | Nikolay Anzarov | CC BY 4.0 | attribution |
| caliente | avi | CC BY-NC-SA 4.0 | **non-commercial** |
| staunty | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| maestro | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| anarcandy | caderek | CC BY-NC-SA 4.0 | **non-commercial** |
| fresca | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| gioco | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| icpieces | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| tatiana | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| dubrovny | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| cardinal | sadsnake1 | CC BY-NC-SA 4.0 | **non-commercial** |
| xkcd | Randall Munroe | CC BY-NC-SA 2.5 | **non-commercial** |
| horsey | cham, michael1241 | CC BY-NC-SA 4.0 | **non-commercial** |
| disguised | danegraphics | CC BY-NC-SA 4.0 | **non-commercial** |
| california | Jerry S. | CC BY-NC-SA 4.0 | **non-commercial** |
| cooke | fejfar | CC BY-NC-SA 4.0 | **non-commercial** |
| minimal-warmth | blunder_reign | CC BY-NC-SA 4.0 | **non-commercial** |

The **non-commercial (NC)** sets are used here for personal, non-commercial
use only. A commercial distribution must remove them (or obtain separate
permission); the catalogue in `src/prefs.ts` is the single place to edit.
Sets lila lists as freeware-without-terms (chess7, companion, leipzig,
reillycraig, riohacha), personal-use-only (alpha) or non-derivative
(shahi-ivory-brown) were deliberately **not** copied.

The lila theme names and coordinate colours are adapted from
`ui/lib/css/theme/board/_boards.scss`; the set list from
`modules/pref/src/main/PieceSet.scala` (AGPLv3+).

## Rust / Tauri (top-level crates)

| Component | Use | License (verified from registry `Cargo.toml`) |
|---|---|---|
| `tauri` 2.12.5 | Desktop shell | **Apache-2.0 OR MIT** |
| `tauri-build` 2.7.4 | Build script | **Apache-2.0 OR MIT** |
| `shakmaty` 0.30.2 | Chess rules, position replay, EPD/SAN handling (M6 explorer) | **GPL-3.0-or-later** |
| `pgn-reader` 0.29.1 | PGN parsing for historical-game replay (M6 explorer) | **GPL-3.0-or-later** |

The full transitive cargo tree (wry, tao, gtk/webkit bindings, etc.) still
needs a complete licence inventory before distribution.

## Not yet adopted

| Component | Expected use | License notes |
|---|---|---|
| **Stockfish** (wasm/js builds: `@lichess-org/stockfish-web`, `stockfish.wasm`, `stockfish-nnue.wasm`, `stockfish.js`, `stockfish-mv.wasm`) | Local engine analysis (M2) | Engine binaries ship under their own licenses; verify each npm package. NNUE network files used by lila are listed as CC0 in lila's `public/lifat/README.md`. |
| **snabbdom** | Virtual DOM (if lila views are reused) | Verify on npm before adoption. |
| **Other npm / Rust dependencies** | Future features (storage, etc.) | Inventory generated from lockfiles once dependencies are installed. |

## Lila asset caution

Visual and audio assets **have** been copied from lila's `public/` directory:
board textures, piece sets and move sounds (see the asset sections above).
Lila's `COPYING.md` exceptions table was consulted first. Several offered
piece sets are **non-commercial (CC BY-NC-SA)**; they are documented per set
above and must be removed or separately licensed before any commercial
distribution. The lichess logo was not copied — `Knightmare_logo*.png` and
`src-tauri/icons/icon.png` belong to this project. The `lila-master/`
reference checkout is a local build aid and is git-ignored.

## Obligations checklist (before first distribution)

- [x] Generate a complete npm licence report (`pnpm licenses`)
- [ ] Generate a complete Rust/cargo licence report for Tauri builds
- [x] Record the exact lila files adapted (provenance headers in
      `src/tree/*.ts`, `src/types/globals.d.ts`, `src/app.ts`, `src/movelist.ts`,
      `src/gameAnalysis.ts`, `src/divider.ts`, and `src/analysis/*.ts`)
- [ ] Decide and apply this project's own license (AGPL compatibility
      question follows from the lila adaptations above)
- [ ] Verify each Stockfish/wasm package and NNUE asset licence (M2)
- [ ] Replace or remove any asset whose licence is incompatible with the
      intended distribution model

# Third-Party Notices

> **STATUS: PLACEHOLDER — no third-party code or assets have been copied
> into this repository yet.** A verified license inventory is required
> before any distribution of this application.

This project is expected to reuse or depend on components from the
following projects. Each must receive an individual license review at the
moment its code, assets, or binary is actually adopted.

## Expected reuse / dependencies

| Component | Expected use | License notes (to be verified) |
|---|---|---|
| **Lichess lila** (`lichess-org/lila`) | Source reference / adapted code for the analysis UI, move tree, engine client, PGN tools | Repository states **AGPL-3.0-or-later** (`LICENSE`, `COPYING.md`), with per-asset exceptions (some piece sets and sounds are CC BY-NC-SA / non-free). Copied code inherits AGPL obligations, including network-use provisions. |
| **Chessground** (`@lichess-org/chessground`) | Board rendering and interaction | License text not verifiable from the local lila checkout (`node_modules` absent) — verify on npm before adoption. |
| **Chessops** (`chessops`) | Chess rules, FEN/UCI/SAN/PGN parsing | Verify on npm before adoption. |
| **Stockfish** (wasm/js builds: `@lichess-org/stockfish-web`, `stockfish.wasm`, `stockfish-nnue.wasm`, `stockfish.js`, `stockfish-mv.wasm`) | Local engine analysis | Engine binaries ship under their own licenses; verify each npm package. NNUE network files used by lila are listed as CC0 in lila's `public/lifat/README.md`. |
| **snabbdom** | Virtual DOM (if lila views are reused) | Verify on npm before adoption. |
| **Tauri 2** | Desktop application shell | Verify each crate license (Rust `cargo` + npm `@tauri-apps/*`) before distribution. |
| **Other npm / Rust dependencies** | Build tooling, storage, etc. | Inventory to be generated from lockfiles once dependencies are installed. |

## Lila asset caution

If any visual or audio assets are ever copied from lila's `public/`
directory (piece sets, board images, sounds, fonts), consult lila's
`COPYING.md` exceptions table first: several piece sets and sounds are
**non-commercial (CC BY-NC-SA)** or listed as **non-free**, and the lichess
logo may only be used to refer to lichess.org.

## Obligations checklist (before first distribution)

- [ ] Generate a complete npm licence report (`pnpm licenses`)
- [ ] Generate a complete Rust/cargo licence report for Tauri builds
- [ ] Record the exact lila files adapted, and decide license compatibility
      strategy for this project (AGPL vs. clean-room reimplementation)
- [ ] Verify each Stockfish/wasm package and NNUE asset licence
- [ ] Verify chessground and chessops licences
- [ ] Replace or remove any asset whose licence is incompatible with the
      intended distribution model

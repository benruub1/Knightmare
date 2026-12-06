# Knightmare — Chess Analysis Desktop

A standalone desktop chess analysis application that reuses as much of the
[Lichess lila](https://github.com/lichess-org/lila) analysis frontend as
practical — analysis board, move tree with variations, local UCI engine
evaluation, opening preparation, and a personal game
database — **without** any gameplay, puzzles, tournaments, chat, or social
features.

## Goals

- High-quality analysis board (chessground): smooth dragging, animations,
  legal-move indicators, arrows/circles, last-move highlighting.
- Move tree with nested variations, comments, glyphs, and full keyboard
  navigation matching Lichess interaction quality.
- Local engine analysis: evaluation gauge, multiple principal variations,
  hover previews of engine lines (external UCI engine, not bundled).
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
- **Transport:** one frontend, two backends to the same Rust core —
  Tauri's IPC inside the desktop window, HTTP (commands + a
  server-sent-event stream) in a browser.
- No Lila server, MongoDB, Redis, lila-ws, or fishnet dependencies.

## Status

- **M0 / M1:** Tauri 2 shell builds (`cargo build`), analysis
  board with chessground (legal-move indicators, last-move highlight,
  click/drag input, auto-queen), move tree with nested variations, PGN
  import/export, plain-DOM move list, keyboard navigation (arrows /
  Home / End). Core tree/PGN logic is adapted from lila's
  `ui/lib/src/tree` and `ui/analyse/src` (see provenance headers).
- **M2 (engine + library):** local Stockfish through the Rust backend
  (UCI bridge, multi-PV eval panel, gauge, engine arrows, hover
  previews, settings persisted under lila's `ceval.*` localStorage
  keys), plus the Position Library MVP: SQLite-backed save/open
  (full-tree PGN storage), folder + tag management, metadata editing,
  delete-with-confirm, tag filter, and persistence across app restarts.
- **M3 (Position Library Completion):**
  - [x] Full-tree persistence: saved positions store the whole session
    PGN with two Knightmare-only headers — `[KMPath "e4 e5 Nf3"]` (SAN
    chain to the saved node) and `[KMRootGlyphs "1 4"]` (root
    assessment NAGs) — so history, variations, and comments survive;
    reopening SAN-replays to the saved node (preorder FEN search as
    fallback for stale paths) and strips the KM headers from the
    session, so exports/re-saves never show them.
  - [x] Folder management: nested folders (create under the selected
    folder), prefilled rename, hover Rename/Delete on user folders
    (seeded `default:*` folders are permanent and show no actions),
    empty-folder delete with confirmation, non-empty folder delete
    with a destination picker (top level or any folder outside the
    deleted subtree; contents refiled transactionally — positions are
    never deleted with a folder), sidebar position/subfolder counts.
  - [x] Server-side search/filter/sort/pagination: one
    `db_position_query` command does substring search over
    name/description (LIKE-escaped), exact-folder filter, match-all
    tag filtering (AND), whitelisted sorts (`name|created|modified`
    with `asc|desc`; name sort is NULL-last via
    `(p.name IS NULL) ASC, p.name COLLATE NOCASE`), and limit/offset
    pagination with a total count (limit clamped to 1..=500, default
    50). The library shows 50 rows per page with a "Showing X of Y"
    status and a Load more button.
  - [x] Tag management: sidebar tag browser with position counts,
    multi-tag AND filter through an "Add tag…" dropdown (active tags
    excluded) with removable chips, rename (links preserved),
    delete-with-confirm (links removed, positions kept).
  - [x] Bulk operations: multi-select rows and move to a folder (or
    top level) in one action, with a selection count and notice.
  - [x] Unit tests (node:test + cargo) and a real-app E2E suite
    driving the Tauri shell through the WebKit remote inspector
    (full-tree save/open round-trip incl. engine restart on the
    restored FEN, folder/tag/bulk/sort flows, 50/500-row pagination
    and search at scale, persistence across relaunch).
  - Known limitation: root assessment glyphs can round-trip
    (`KMRootGlyphs`) but have no authoring UI yet — the context menu
    only offers glyphs on move elements, not at the game root.
- **M4 (PGN Import & Player Discovery):**
  - [x] Schema V2 (additive, one-time file backup to
    `chess.db.backup-v1` before migrating a V1 database): `games` gains
    `eco`, `opening`, `imported_at`, `source`, `content_hash` columns
    plus a partial unique index on `content_hash` (NULLs allowed —
    "import anyway" copies and games without a hash never collide).
    Existing rows keep NULLs; nothing else changes.
  - [x] Import service (`db_game_import`): each PGN game is parsed and
    stored in its own SQLite savepoint — a malformed game records an
    `ImportFailure` (game index + error) and never blocks the rest of
    the file. ECO/Opening/FEN headers are lifted into their columns
    (and kept in the PGN text); `source` (file name) and `imported_at`
    are stamped on every imported row. A SHA-256 `content_hash` over
    whitespace-normalized PGN text powers duplicate detection.
  - [x] Dedup strategy: before inserting, the hash is looked up
    against existing games in the same import batch and the database.
    With "skip duplicates" enabled (default in the UI) an exact
    re-import reports every game as a duplicate and stores nothing;
    unchecking it inserts the copy with a NULL hash so the unique
    index stays intact. Duplicates are skipped *before* player
    discovery, so skipped games create no player rows.
  - [x] Player discovery: explicit `[White]/[Black]` links
    (`white_id`/`black_id`) win; otherwise each non-blank name is
    matched against existing players by normalized key
    (trim + collapse whitespace + lowercase) — the oldest match is
    reused, a different spelling of the same person creates a second
    row, and the games row keeps the exact display spelling it was
    imported with. Blank/whitespace-only names store no link.
  - [x] Games view (minimal): a "Games" section in the nav lets the
    user pick a `.pgn` file, choose a destination folder and whether
    to skip duplicates, then shows a structured report —
    `X imported · Y duplicates skipped · Z failed · N players
    created · M reused` with per-game failure details — plus the
    folder list with game counts. Import is the only game-collection
    operation for now (browse/filter/open come later).
  - [x] Unit/integration tests: Rust (migration backup + V2 columns,
    import happy path / parse-failure isolation / duplicate skip vs
    import-anyway / player reuse / blank names / ECO lifting, plus a
    WAL file-database durability test proving a second connection sees
    the commit) and TypeScript (import orchestration, report parsing,
    parser edge cases, Games-view wiring, six-section nav).
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e4.py`, 7 phases):
    fixture import through the file picker with SQLite verification
    (ECO/Opening/source/imported_at/content_hash/player links),
    duplicate re-import, a move-variant file (new hash, same players),
    restart persistence, an M3 regression spot-check, and cleanup
    back to a pristine database.
- **M5 (Game Library & Player Profiles):**
  - [x] Schema unchanged (stays v2, no new migration or index): the
    existing `games(collection_id, white_id, black_id, result)` and
    `players(name_norm)` indexes already cover the new access paths,
    so the milestone adds queries only — no data rewrite, no backup
    step, nothing to undo.
  - [x] `db_game_query` — one server-side command for the whole
    library browser: AND-combined filters (name/player substring with
    LIKE escaping, player + `white|black|either`, opponent, absolute
    or perspective result, inclusive date range, location, include
    undated), whitelisted sort (`date|white|black|result` ×
    `asc|desc`, NULL keys last, id tiebreak) and clamped
    limit/offset (1..=500, default 50) with a total count. Only one
    page of metadata rows ever reaches the frontend; the PGN text is
    fetched by `db_game_get` only when a row is opened.
  - [x] Filter semantics: perspective `win/loss/draw/unknown` requires
    a player and resolves from that player's side (absolute tokens
    `1-0|0-1|1/2-1/2|*` do not); color requires a player; opponent
    alone matches either side; folder filters use a recursive CTE for
    the whole subtree, plus `unfiled` (no collection) and `topLevel`
    (collections with no folder).
  - [x] Date handling: bounds accept `YYYY`, `YYYY-MM`, or
    `YYYY-MM-DD` (partial bounds widen to the whole year/month).
    A game with an incomplete PGN date (`2024`, `2024.??.??`) matches
    when its possible range intersects the requested range; undated
    games are included by default (passing bounds) and can be hidden
    with "Include undated".
  - [x] `db_player_query` + `db_player_statistics` — live aggregates
    computed on read, never maintained counters: total/white/black
    games, wins/losses/draws (perspective), unfinished games (`*`,
    deliberately not folded into draws), and first/last game dates
    over dates with a known 4-digit year (raw PGN ordering, reported
    as stored).
  - [x] Games view browse: toolbar (debounced name/player search,
    player/opponent selects from the player table, color, result,
    date from/to, include-undated, location with folder hierarchy,
    sort), a White/Black/Result/Date/Event/Opening/ECO/Collection
    table with "Showing X of Y", Load more, and a filtered empty
    state with Clear filters. Row click / Enter / Space opens the
    full PGN read-only on the analysis board (engine follows the
    loaded position; nothing is written back).
  - [x] Players view (nav enabled): searchable two-pane list with
    live game records, then a profile with the statistics grid and
    the player's game history in that player's perspective
    (opponent, color, result), paginated and clickable through to the
    same read-only analysis load.
  - [x] Tests: Rust 75 (6 new game-query/player-query cases), TS 210
    (new browse/player-view suites plus the real-index.html nav
    update), `pnpm typecheck`/`pnpm build` clean.
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e5.py`, 10 phases /
    97 checks) launched with an isolated `XDG_DATA_HOME`, so the
    suite owns a throwaway database and proves the user's real
    library is untouched. Covers seeded folders/collections, a
    7-game fixture (variation, draw, unfinished, incomplete date,
    undated), SQLite verification, browse sorts/search/empty states,
    profile statistics and perspective history, every combined
    filter, 55-game pagination (50-row pages + Load more), opening a
    game with its variation tree and engine FEN, restart persistence,
    and M3/M4 regression (including duplicate re-import).
- **M6 (Multi-game Explorer):**
  - [x] `db_explorer_query` — read-only statistics for one position
    over the games matching the library scope. Historical games are
    stored as full PGN text, so each in-scope PGN is replayed on
    demand (no per-move table, no schema migration, no counters to
    keep in sync). Rust gains `shakmaty` (rules/replay) and
    `pgn-reader` (PGN reader), both GPL-3.0-or-later.
  - [x] Position identity is an EPD key (placement + side to move +
    castling rights + en-passant only when a legal ep capture
    exists), matching chessops' EPD output; halfmove/fullmove clocks
    are ignored.
  - [x] Statistical rules: `totalGames` counts distinct games whose
    mainline reaches the position; a game counts at most once per
    move (first occurrence) so percentages stay <= 100%; per-move
    `games`/`percentage`/`whiteWins`/`draws`/`blackWins`/`unknown`
    are from the game result (`*` is never folded into draws);
    terminal games count in the total but add no move. Mainline only.
  - [x] Robustness: malformed PGNs and non-standard variants are
    excluded and reported as `skippedGames`. Because `pgn-reader`
    silently drops unparseable tokens, a strict token guard validates
    the movetext first (comments, variations, NAGs, move numbers,
    results skipped; SAN syntax delegated to shakmaty), so a
    malformed game is skipped rather than replayed as a different
    game.
  - [x] Scope filters reuse the game browser's single WHERE builder
    (`collections::pgns_matching`): collection/folder subtree,
    unfiled/top-level, player, and player color; color without a
    player is rejected. (M8 later extended the same builder with
    opponent, result, date, opening, and ECO filters.)
  - [x] Analysis view gains a third column: scope selects, Back,
    Reset, explorer line, summary (total + skipped), a move table
    with SAN, percentage, game count, a W/D/B/unknown bar, and one
    explicit Analyze button per row. Explorer navigation is isolated
    from the editable move tree; only Analyze transfers the line via
    `playUciList`. The panel re-anchors whenever the board moves and
    ignores non-navigational redraws, so it never disagrees with the
    board.
  - [x] Tests: Rust 86 (11 explorer cases: aggregation, first
    occurrence, terminal games, unknown results, malformed/variant
    skipping, EPD/ep semantics, filters), TS 219 (9 explorer-view
    behavior cases plus the existing suites), `pnpm typecheck`/
    `pnpm build` clean.
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e6.py`, 8 phases /
    84 checks) with an isolated `XDG_DATA_HOME`: fixture import,
    exact counts/percentages/result bars and ordering, explorer-only
    navigation plus Back/Reset, explicit Analyze adding e4/e5 to a
    separate tree, location/player/color scopes, empty position,
    malformed-game `1 skipped` reporting, and the real database
    proven untouched. M5 E2E rerun: 97/97.
- **M7 (Opening/Endgame Studies):**
  - [x] Schema V3 replaces the unused chapter-like study positions
    with study-owned starting positions (`study_id`, `name`, `fen`,
    full `tree_pgn`, `sort_order`, optional provenance
    `saved_position_id`). Each position is an independent snapshot:
    editing or deleting a saved position never mutates study content,
    and deleting a study cascades only its own positions. Existing
    V1/V2 data is preserved through the normal backup/migration path.
  - [x] Study CRUD and ordering: studies have a title, kind
    (`opening|endgame|general`), folder, description, and one or more
    ordered positions. The backend supports create-with-initial-
    position, filtered search by folder subtree/kind/name, metadata
    updates, position add/update/remove, and transactional reorder;
    FEN validation rejects illegal setups.
  - [x] Study editor inside Analysis: open at a position's root
    without replaying a saved session path, preserve root glyphs and
    full annotated trees (comments, NAGs, variations, shapes), and
    save explicitly. Dirty tracking guards position/study/view
    switches, PGN loads, and window close; leaving a study restores
    the prior analysis session (PGN, path, orientation).
  - [x] One study, many starts: add the current board as a bare FEN
    start, switch positions, rename, reorder, and remove them.
    Existing saved positions can seed a new study or be added to an
    existing one from the Library's Study action without duplicating
    the saved row.
  - [x] Study home: folder/kind/search-filtered library with create,
    edit, delete, and open. While a study is open the Explorer's
    Analyze action is hidden so historical navigation cannot mutate
    the study tree; normal Save Position is hidden too. Root/move
    marks reuse the existing shape format with palette
    recolour/remove/clear.
  - [x] Tests: Rust 89 (study CRUD, ordering/reorder/remove, snapshot
    reuse, unlink/delete safety, FEN validation, migration chain), TS
    222 (3 new study round-trip/CRUD/editor tests), `pnpm typecheck`/
    `pnpm build` clean.
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e7.py`, 10 phases /
    78 checks) with an isolated `XDG_DATA_HOME`: annotated saved
    position → study creation, tree navigation, comment and mark
    save/recolour/remove, dirty guards on position switch and PGN load
    (cancel and discard), independent starts (add/switch/reorder/
    remove), saved-position reuse, blank endgame study + filtering/
    deletion, saved-position deletion preserving the study snapshot,
    restart persistence, and the real database proven untouched.
    M5/M6 E2E reruns: 97/97 and 84/84.
- **M8 (Analysis layout & explorer filters):**
  - [x] Three-column Analysis layout: library filters and the move
    tree on the left, the board in the centre, and the engine above
    the explorer on the right. Responsive layouts collapse to two
    columns, then one, without losing any panel.
  - [x] Library filter panel above the tree with player typeahead
    (local, case-insensitive suggestions and keyboard selection),
    collection/folder location, colour, and inclusive from/to dates.
    Typing only narrows the suggestions; selecting a player applies
    the filter.
  - [x] Advanced dialog reuses the shared `dialogShell`/`cm-field`
    chrome for opponent typeahead, result, opening name, ECO, and
    include-undated. Result is disabled until a player is selected.
    The basic panel shows an active-filter count and a one-click
    clear action.
  - [x] Explorer queries extend the same WHERE builder used by the
    game browser; opening/ECO are case-insensitive substring matches
    and dates are inclusive. `includeUndated` defaults to true.
  - [x] The engine panel has a reserved fixed height and scrolls its
    own PV lines, so expanded engine output cannot move the explorer
    down the right column.
  - [x] Tests: Rust 90 (new advanced-filter scope case), TS 224 (new
    player typeahead and advanced-filter cases), `pnpm typecheck`/
    `pnpm build` clean.
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e8.py`, 30 checks)
    with an isolated `XDG_DATA_HOME`: desktop layout geometry,
    engine-growth/explorer-stability check, fixture import, player
    suggestions, colour/date filters, advanced opponent/result/
    opening/ECO/undated filters, badge/active count, clear, and the
    real database proven untouched. M5/M6/M7 E2E reruns: 97/97,
    84/84, and 78/78.
- **M9 (Library navigation, save targets & transfers):**
  - [x] Navigation is now `Analysis / Library / Players / Statistics`;
    Games and Studies live under Library tabs
    `Positions / Games / Studies`. The Library link stays active on
    every sub-tab, and the tab strip only appears inside the Library
    group.
  - [x] Imported PGN file names are first-class location filters:
    both the Games browser and the Analysis explorer expose them under
    a grouped `PGN files` section (alongside `Collections`) and query
    them through the shared server-side source filter.
  - [x] One Save action with explicit targets: a tree can be saved as
    a game, as a study, or as a FEN-only position; a position with no
    tree only offers the FEN target. Saving a game captures the full
    annotated tree and metadata, while saving a study opens the study
    at its root. The old “Save position” wording is gone.
  - [x] PGN/FEN import and export moved to nav overflow menus, with
    modal dialogs replacing the persistent textarea/download link.
    Export retains `[%eval ...]` and comments; the move tree hides
    eval-only comments while keeping authored text.
  - [x] Study controls live in a compact bar inside the left column
    instead of spanning the top of the board. The Analysis page never
    page-scrolls at desktop sizes: the board stays visible and the
    engine, explorer, filters, and move list scroll internally.
  - [x] Engine and explorer render as outlined cards; the engine
    settings overlay sits above engine lines without moving the
    explorer.
  - [x] Tests: Rust 91 (source aggregation/filtering), TS 227 (nav,
    library tabs, source filters, eval visibility), `pnpm typecheck`/
    `pnpm build` clean.
  - [x] Real-app E2E (`~/.cache/knightmare-e2e/e2e9.py`, 6 phases /
    49 checks) with an isolated `XDG_DATA_HOME`: nav/layout/engine
    overlay, Library sub-tabs, grouped PGN source filters, nav PGN/FEN
    transfer, game/study/FEN-only saves, compact study bar, and the
    real database proven untouched. M5–M8 E2E reruns: 97/97, 84/84,
    78/78, 30/30.
- **M10 (Analysis Library filters, explorer board clicks & arrow layers):**
  - [x] The Games page keeps its original 50-row `Load more` browser
    and always-visible filter toolbar; the compact paged rows and
    filter collapse were moved off this page.
  - [x] The Analysis `Library` panel now collapses to an
    always-visible summary after a non-search filter change and on
    player Enter/blur. The summary toggle reopens it; `Clear filters`
    expands it and resets every control. The toolbar shows
    `No filters applied` or `N filters active`.
  - [x] Below the filters, `Library` lists the matching games with
    White and Black names, result, and date, but only after a filter
    is active — the unfiltered analysis view does not query or load
    games. Clicking a row (or pressing Enter/Space) opens the full PGN
    on the analysis board and loads its move tree. The list follows
    every filter change, clears when filters are cleared, and loads
    additional matches in bounded pages.
  - [x] The top-level `Library` link opens Games directly. Hovering or
    focusing it reveals a Games/Studies/Positions menu, and the
    in-library tabs follow the same order.
  - [x] Clicking an explorer move now plays that line on the analysis
    board and re-anchors the explorer. The separate per-row
    `Analyze` button is gone; the old in-panel line with Back/Reset
    remains only as the fallback used while an editable study is open
    (or when no board callback is supplied).
  - [x] Explorer rows show `W/D/B` outcome percentages (plus `U` for
    unfinished games) below the frequency bar; exact counts are in
    the outcome titles.
  - [x] Engine, explorer, and opening-theory arrows are independent
    layers with their own toggles. Engine arrows keep paleBlue/
    paleGrey, explorer arrows use chessground's paleGreen, and the
    theory layer is wired but intentionally empty until
    study-backed theory exists.
  - [x] Tests: TS 234 (new `boardArrows` coverage; restored games-page
    load-more cases; new Analysis filter-collapse and filtered-game-list
    cases; explorer-click and outcome cases), Rust 91,
    `pnpm typecheck`/`pnpm build` clean.
  - [x] Real-app E2E: M5 verifies the restored 50-row `Load more`
    browser, M6 covers click-to-board explorer moves, outcome
    percentages, and independent arrow toggles, M7 covers the removed
    per-row Analyze button, and M8 covers the Analysis Library filter
    collapse, filtered game rows, and opening a row's PGN/move tree.
    All M5–M9 suites pass with isolated `XDG_DATA_HOME`s, and the real
    database is untouched.
- **M11 (Library page cleanup):**
  - [x] The Analysis explorer starts empty: no unfiltered aggregate query
    runs until a PGN source or another filter is chosen, with a prompt
    explaining how to begin.
  - [x] Imported PGN filenames are the only game collections. The Games
    browser lists them with game counts, the import picker no longer asks
    for a destination collection, and both Games and explorer location
    filters use the same source value.
  - [x] Library folders are scoped per page. Positions shows
    `Puzzles`/custom folders/`Other`; Studies shows `Openings`/`Endgames`/
    custom folders/`Other`. `Other` is the virtual unfiled bucket
    (`folder_id IS NULL`), not a renamed real folder. V4 moves saved
    positions and studies out of now-hidden defaults so nothing
    disappears; `default:puzzles` is seeded as the real puzzle folder.
  - [x] Folder dropdowns use `Other` for the no-folder option, and the
    Studies sidebar gains a `New` folder action.
  - [x] Layout uses the available width: left-aligned Library/Studies,
    full-width Games browse, and compact fixed table columns.
  - [x] Tests: TS 234, Rust 92, `pnpm typecheck` and `pnpm build` clean.
    The V4 test covers hidden-default positions/studies moving to Other and
    source counts matching the PGN-file list.
- Gates: `pnpm typecheck`, `pnpm build`, `pnpm test` (node:test,
  234 tests), `cargo test` (92 tests), `cargo check --all-targets`
  in `src-tauri/`.
- Reference checkout of lila lives in the git-ignored `lila-master/` directory
  and is only read, never modified.
- **M12 (portable builds + browser front end):**
  - [x] Platform-aware engine lookup: the Stockfish binary is resolved
    per host platform (`engine/stockfish/stockfish-<platform>-…`), from
    next to the executable, from the bundle's resource directory, or from
    the `KNIGHTMARE_STOCKFISH` override.
  - [x] `scripts/fetch-stockfish.mjs` downloads the official Stockfish
    release for this machine — or for another one
    (`--platform=windows`), which is how the Windows binary is prepared
    from Linux or macOS.
  - [x] Windows packaging: `src-tauri/tauri.windows.conf.json` is merged
    into the main configuration on Windows only and selects the NSIS/MSI
    targets. Engines are **not** bundled; the release uses only user-managed
    external engines.
  - [x] Browser front end: the Rust backend serves the app over HTTP
    (`POST /api/invoke`, `GET /api/events`, `POST /api/emit`) and
    `src/bridge.ts` picks IPC or HTTP at runtime, so the same front end
    runs in the desktop window and in a browser against the same
    database, the same engine and the same event stream.
  - Tests: TS 379, Rust 124. The Rust suite includes a check that every
    command registered with Tauri is also reachable over HTTP, so the two
    front ends cannot drift apart.
- **M13 (analysis layout):**
  - [x] The Game Analysis layer starts collapsed: only its header strip
    sits under the board, and the board grows to the full column width
    (476px → 680px on a 1440×900 viewport). Clicking the strip opens it.
  - [x] The panel's bottom status row (`Local analysis · … · N evals`) is
    gone; the header badge carries the source and its tooltip the status.
  - [x] Nothing in the board column scrolls sideways: the panel is
    border-box, and chessground's file-coordinate strip now starts at the
    board edge. It used to overhang by 24px — which also pushed the file
    letters half a square off their file.
  - [x] The engine bar ends with the settings button, after the progress
    bar.
  - [x] The notation lives in the corner of the square it names: the rank
    number (1-8) in the top-left corner of the first column, the file letter
    (A-H) in the bottom-right corner of the first row, so only a1 carries
    both. The board has rounded corners.
  - [x] The board keeps the same size whether the Game Analysis panel is
    open or not, and the panel's header never moves; the board is maximized
    but always leaves a strip of background on both sides so it never
    touches the panels next to it.
  - [x] The panel sits right under the board in both states: collapsed it
    is a thin strip, expanded it opens downwards, and its header never
    moves.
  - [x] The panel's expanded state is remembered (`analysis.panel-open` in
    localStorage): expanded when the app is closed comes back expanded,
    collapsed stays collapsed.
  - Tests: TS 390.
- **M14 (Settings):**
  - [x] A Settings section in the main navigation bar (gear, top right):
    a left-hand menu with Board (default), Display, Gameplay, Sound and
    Other settings; the controls sit to its right.
  - [x] Board → every 2D board theme in the Lichess reference checkout (25
    themes), each tile showing the real texture. The chosen theme fills the
    live board immediately and drives the notation colours.
  - [x] Board → 32 Lichess piece sets whose licence is recorded in lila's
    `COPYING.md`; each tile previews a white and a black knight. Sets listed
    as freeware-without-terms, personal-use-only or non-derivative are not
    offered. The chosen set paints the live board, the drag ghost and the
    PV mini-boards.
  - [x] Board → notation on/off. The rank number stays in the top-left
    corner of its square and the file letter in the bottom-right; contrast
    comes from the selected theme and swaps with the board orientation.
  - [x] Board → engine bar on/off. Off removes the gauge completely; the
    choice is remembered between sessions.
  - [x] Display → full-screen (desktop window API, browser Fullscreen API
    fallback) and reduce motion. Full-screen is deliberately not under Board.
  - [x] Gameplay → piece animation, legal-move dots, last-move and check
    highlights.
  - [x] Sound → enable move sounds, volume, and a test button.
  - [x] Other → remember the Game Analysis panel's state, and reset every
    preference to its default (engine/library/study data is untouched).
  - [x] Every preference is validated on read and stored under its own
    localStorage key; changes repaint instantly without reloading or
    re-creating the board. `assets/board` and `assets/piece` ship with the
    frontend (3.8 MB), so the browser and desktop builds behave the same.
  - Tests: TS 418.

## Running the app

```sh
pnpm install                     # once
pnpm build                       # bundle the frontend into dist/
pnpm tauri dev                   # run the desktop app
```

Engine analysis is optional. The installer does not ship a chess engine;
during development you can fetch the official Stockfish binary for this
machine into the git-ignored `engine/stockfish/` directory with `pnpm setup`.
To fetch the Windows binary from Linux or macOS:
`node scripts/fetch-stockfish.mjs --platform=windows`.

> **Engine selection status:** the current release resolves an engine from
> the `KNIGHTMARE_STOCKFISH` environment variable (or a development checkout
> path). A Settings → Engines → Add Engine browser is not implemented yet;
> see *Outstanding engine work* below.

## Browser front end

The app can be opened in a browser as well. The Rust backend serves the
same frontend over HTTP and exposes the same commands the webview uses, so
a browser is a second front end for the *running* app — same library, same
engine, same live events:

```sh
pnpm web                         # build the frontend and start the app with --web
```

then open <http://127.0.0.1:8787/>. The desktop window stays open; both
front ends drive the same backend.

- `KNIGHTMARE_WEB=1` starts the server (the `--web` flag does the same).
- `KNIGHTMARE_WEB_PORT` (default `8787`) and `KNIGHTMARE_WEB_HOST`
  (default `127.0.0.1`) configure it.
- The server binds to loopback on purpose: it has full access to the
  library and the engine. Only set `KNIGHTMARE_WEB_HOST=0.0.0.0` on a
  trusted network.

How it works: `src/bridge.ts` picks the transport — Tauri's IPC inside the
webview, `POST /api/invoke` plus a server-sent-event stream in a browser —
so the application code is identical in both.

## Distribution (1.0.0)

Release builds use Tauri 2's native bundler and the official Tauri v2 updater.
There are two independent channels:

- **Knightmare** (`com.github.benruub1.knightmare`) follows stable `v*`
  releases. It keeps the production data directory and identifier.
- **Knightmare Dev** (`com.github.benruub1.knightmare.dev`) follows every push
  to the `dev` branch. It has its own data directory, executable name, MSI
  upgrade code, updater endpoint and signing key, so both applications can be
  installed and run at the same time.

The application version is `1.0.0` in `package.json`,
`src-tauri/Cargo.toml` and `src-tauri/tauri.conf.json`; future releases
follow semantic versioning (patch for fixes, minor for features, major for
breaking changes). Dev builds use `<base>-dev.<run>.<attempt>`.

- **Linux:** `deb` and `AppImage` (`pnpm build:stable`).
- **Windows:** `nsis` and `msi` for both channels (`pnpm build:stable` /
  `pnpm build:dev` on Windows; the platform-specific
  `src-tauri/tauri.windows.conf.json` selects those targets).
- **macOS:** not configured for 1.0.0.

`pnpm build:stable` and `pnpm build:dev` produce **unsigned** local
installers. Release signing is exclusive to the GitHub Actions workflows,
which set `TAURI_SIGNING_PRIVATE_KEY` and
`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` from the channel-specific secrets only
for the duration of the signed build. Local development never needs a private
key. To opt into signing a local build, pass `--sign` to
`scripts/build-channel.mjs` and provide the channel key
(`TAURI_SIGNING_PRIVATE_KEY_PROD` or `TAURI_SIGNING_PRIVATE_KEY_DEV`); the
script maps it onto the standard Tauri variables. `pnpm build:prod` remains
an alias for `pnpm build:stable`.

See [`RELEASING.md`](RELEASING.md) for the signing and release procedure and
[`docs/distribution.md`](docs/distribution.md) for the full channel design,
local build commands, CI publishing, required GitHub secrets,
repository-visibility requirements, key rotation, Windows update testing,
troubleshooting and recovery.

The installer contains only the compiled application and the frontend assets
in `dist/`. It deliberately does **not** contain a chess engine, PGN files,
user databases, credentials, source maps or development artefacts.

### User data

The library database is created at `chess.db` inside the OS application data
directory reported by Tauri (`app_data_dir()`), for example
`~/.local/share/com.github.benruub1.knightmare/chess.db` on Linux and
`%APPDATA%\com.github.benruub1.knightmare\chess.db` on Windows. Knightmare Dev
uses the separate `com.github.benruub1.knightmare.dev` directory and never
opens, copies or migrates the stable database. Installing, updating or reinstalling either
application never writes to the other's data directory, and uninstalling does
not remove it. Existing databases are migrated in place with a backup copy
(`chess.db.backup-v{N}`) taken before each schema upgrade.

### Outstanding engine work

Chess engines are intentionally user-managed and are not bundled or
downloaded. The current release can use an engine through the
`KNIGHTMARE_STOCKFISH` environment variable, but the planned
Settings → Engines → Add Engine → Browse flow is not implemented yet. When no
engine is configured the application still starts and the engine panel
reports that no engine is available; library, board, PGN, studies and
analysis-graph functionality remain usable.

## Windows build

Windows builds are native: Rust (MSVC toolchain), Node and pnpm on the
Windows machine, then

```sh
pnpm install
pnpm build:stable                 # Stable NSIS and MSI installers
pnpm build:dev                    # Dev NSIS and MSI installers
```

- `src-tauri/tauri.windows.conf.json` is merged into the main configuration
  on Windows only and selects the NSIS/MSI targets for both channels. It does
  not bundle an engine.
- Signed builds (including updater `.sig` files) are produced by the release
  workflows. Locally, set the channel key variables above and run
  `pnpm build:stable` or `pnpm build:dev`; the script enables signing when it
  sees a key.
- Use the channel scripts rather than a raw `pnpm tauri build`: the scripts
  apply the Dev overlay and the numeric MSI version required by WiX.
- The frontend is platform independent; the backend needs the MSVC
  toolchain and the WebView2 runtime (the installer downloads it).
- Cross-compiling from Linux or macOS is not supported: Tauri on Windows
  needs the MSVC linker and WebView2, and neither is available in WSL.

## Milestones

- **M0** Board foundation (chessground, FEN, moves, promotion) ✅
- **M1** Move tree, PGN import/export, navigation, variations ✅
- **M2** Engine analysis (eval gauge, multi-PV, hover previews) ✅
- **M3** Preferences, themes/piece sets, sounds, annotations ✅ (preferences
  and themes/piece sets land in M14)
- **M4** Personal game database: PGN import, player discovery ✅
- **M5** Game library browser & player profiles ✅
- **M6** Multi-game Explorer over the personal database ✅
- **M7** Opening/endgame studies with independent starting positions,
  annotated trees, notes, marks, and lossless PGN round-trip ✅
- **M8** Three-column analysis layout, richer explorer filters, and a
  fixed-height engine panel ✅
- **M9** Library navigation, grouped PGN source filters, explicit
  game/study/FEN save targets, nav import/export, and no-scroll
  analysis layout ✅
- **M10** Collapsible Analysis Library filters, explorer click-to-board
  moves with W/D/B outcomes, and independent engine/explorer/theory
  arrow layers ✅
- **M11** Empty-until-filtered explorer, PGN filenames as the only game
  collections, scoped Positions/Studies folders with virtual Other, and
  full-width Library layouts ✅
- **M12** Native Windows packaging (NSIS) and a browser front end served by
  the same Rust backend ✅
- **M13** Analysis layout: collapsed Game Analysis strip, bigger board, no
  sideways scrolling, settings button on the right of the engine bar ✅
- **M14** Settings: Board themes/pieces/notation/engine bar, Display,
  Gameplay, Sound and Other preferences, applied live and persisted ✅

### Online chess accounts (separate track)

Importing Lichess and Chess.com games into the existing library — online
accounts are linked to players, never players themselves. The assessment and
the plan live in
[`docs/online-accounts-architecture.md`](docs/online-accounts-architecture.md).

- **Milestone 1** — architecture assessment and integration design ✅
- **Milestone 2** — database: `online_accounts`, per-account synchronisation
  checkpoints, game provenance (`source_platform`, `external_game_id`,
  `imported_via_account_id`), and database-level duplicate prevention ✅
- **Milestone 3** — account management: a panel in the player profile and a
  standalone manager dialog — add, enable/disable and remove Lichess and
  Chess.com accounts, several per player, without touching the player list ✅
- **Milestone 4+** — the Lichess adapter, incremental synchronisation,
  Chess.com, player-level sync — planned

## Licensing

Application source will be maintained under a license to be chosen before
first distribution. Reused Lila code is AGPL-3.0-or-later (see
`THIRD_PARTY_NOTICES.md`); all third-party licences must be verified before
distribution.

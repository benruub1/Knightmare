# Online chess accounts — architecture assessment (Milestone 1)

Status: **milestones 1–8 implemented.** Sections 8–15 record the milestone
history and are kept for provenance. **Section 16 is the current runtime
contract:** it supersedes the milestone-6 pagination description in §13 with
Lichess PGN streaming and refines the Chess.com design in §14 with a bounded
archive queue. Milestone 5 added the bulk importer and database-level duplicate
prevention; milestone 6 introduced resumable checkpoints, overlap and progress
events; milestone 7 added Chess.com conditional monthly archives; milestone 8
added the per-player "Update player" action. All of them now run through the
shared import pipeline described in §16.
Scope: how Lichess and Chess.com accounts can be added to Knightmare without
disrupting the existing player, game, statistics and preparation features.

Every statement below was verified against the current tree
(`opencode v2.2.7` app, commit `df5731d` + uncommitted work).

---

## 1. Current architecture

### 1.1 Layers

```
index.html + src/*.ts        Frontend (TypeScript, no framework)
        │  src/bridge.ts     invoke/emit/listen — Tauri IPC *or* HTTP+SSE
        ▼
src-tauri/src/main.rs         Tauri app, command registration
src-tauri/src/web.rs          Browser build: same commands over /api/invoke
src-tauri/src/engine.rs       Stockfish process management (std::thread + events)
src-tauri/src/db/*.rs         SQLite persistence (rusqlite, bundled SQLite)
```

The browser build is **not** a separate implementation: `src-tauri/src/web.rs:406`
dispatches the same `db::*` command functions that `main.rs:80` registers with
Tauri. Anything added to the backend must be registered in **two** places
(`main.rs` `generate_handler!` and the `web.rs` match arm), plus the frontend
wrapper in `src/libraryDb.ts`.

### 1.2 Database

Single SQLite file `chess.db` in the Tauri app-data dir
(`src-tauri/src/db/mod.rs:65`, `main.rs:46-64`). One
`std::sync::Mutex<Option<Connection>>` for the whole app
(`db/mod.rs:69-74`); WAL mode, `foreign_keys = ON`, `synchronous = NORMAL`
(`db/mod.rs:76-95`). Every command takes the lock briefly via
`state.with(|conn| ...)` (`db/mod.rs:130-142`).

Tables (DDL in `src-tauri/src/db/migrate.rs`):

| Table | Purpose | Key columns |
| --- | --- | --- |
| `players` | Real people | `id`, `name`, `name_norm`, `notes`, timestamps |
| `games` | Every game (manual **and** imported) | `white_id`/`black_id` → `players`, denormalized `white_name`/`black_name`, `result`, `date`, `event`, `site`, `round`, `eco`, `opening`, **`pgn` (full document)**, `content_hash`, `imported_at`, `source` |
| `game_collections` | Named groups of games | `folder_id` → `folders` |
| `folders` | Folder tree (Games/Positions/Studies/Other) | `parent_id` |
| `positions`, `studies`, `study_positions` | Opening/endgame material | — |
| `tags`, `position_tags`, `study_tags` | Tags **for positions and studies only** | — |
| `engine_profiles`, `analysis_datasets`, `position_evaluations`, `evaluation_checkpoints` | Engine analysis (v5) | — |

Games have **no tag table** and no folder column; they reach folders through
`game_collections.folder_id`. Games and positions/studies are separate tables,
not one table with a `kind` discriminator.

### 1.3 Migrations

No migration files: `migrate.rs` holds an ordered `&[&str]` of raw SQL batches
(`V1..V5`, `migrate.rs:306`), applied inside one transaction per version, with
`PRAGMA user_version` as the version marker (`migrate.rs:327-355`). Before any
upgrade the file is copied to `chess.db.backup-v{N}` (`migrate.rs:363-376`).
`init_schema` (migrations + folder seed) runs on **every** app open
(`migrate.rs:394-398`); the seed is `INSERT OR IGNORE` and idempotent
(`migrate.rs:379-390`).

### 1.4 The existing PGN import pipeline

This is the pipeline an online importer must reuse rather than replace.

```
file picker (src/gamesView.ts)
  → file.text()
  → splitPgnGames()                 src/libraryDb.ts:475-502
       · parsePgnGames()            src/tree/pgnImport.ts:153  (chessops)
       · renderFullPgn()            src/tree/pgnExport.ts:119  (re-render, lossless)
       · headers → GameInput fields
  → api.importGames(...)            src/libraryDb.ts:544
  → Tauri/HTTP command db_game_import
  → import_games()                  src-tauri/src/db/collections.rs:941
       · one transaction for the batch
       · one SAVEPOINT per game     collections.rs:974-1001
       · duplicate check by content_hash
       · player discovery           players::resolve_or_create
       · insert_game()              collections.rs:722
  → ImportReport                    db/types.rs:150
       { total, imported, duplicate, failed, playersCreated, playersReused, ids, errors }
```

Properties that matter:

- **The whole PGN is stored as one opaque blob** in `games.pgn`. Unknown
  headers, comments, NAGs, variations and `%cal`/`%csl` shapes survive the
  round trip (`src/tree/pgnImport.ts:34,140` → `src/tree/pgnExport.ts:126-135`).
- Headers are *also* denormalized into columns at insert time
  (`collections.rs:615-634` `extract_header`), so the library can filter by
  date/result/opening without re-parsing.
- Duplicate detection is a **SHA-256 of the whitespace-normalised PGN**
  (`db/mod.rs:174-181`) with a partial unique index
  `games_content_hash_idx` (`migrate.rs:139`).
- **Import links or creates players**: `players::resolve_or_create`
  matches exact normalized canonical names, reusing one player only when
  unambiguous; otherwise it creates a new player from the PGN
  `White`/`Black` name. The recorded PGN name stays on the participant and is
  what non-online games display; online games lead with the linked account
  username, followed by the player's name in parentheses.

### 1.5 Statistics and preparation fed by `games`

- **Player statistics** are pure SQL over `games`, keyed on `white_id`/`black_id`
  (`players.rs:23-42`): totals, wins, draws, losses, unknown results, first/last
  game date. Denormalized names are *not* used for statistics.
- **Library filters** are a shared WHERE builder (`collections.rs:268-462`)
  used by the game browser and the opening explorer: folder subtree, name
  search (over `white_name`/`black_name` *and* linked players' `name_norm`),
  player + colour, opponent, result perspective, opening/ECO substring, date
  range, collection, `source` equality.
- **Opening explorer** (`db/explorer.rs`) reads matching `games.pgn` texts and
  replays them with `pgn-reader` 0.29 + `shakmaty` 0.30
  (`explorer.rs:35-38`), one contribution per game.
- **Analysis** (`engine.rs`, `analysis_datasets`, `position_evaluations`) is
  driven from a game already opened in the board.

### 1.6 Frontend

- `src/main.ts` owns the view switch (`data-view`), the analysis board
  (`src/app.ts`), and wires the panels.
- `src/libraryDb.ts` is the frontend data layer: a `LibraryApi` interface
  (`libraryDb.ts:625-733`) with one method per backend command, created by
  `createLibraryApi(inv)` (`libraryDb.ts:734`) and exported as `library`
  (`libraryDb.ts:922`). It is transport-agnostic — it takes an `Invoke`
  function, so it works in the Tauri and browser builds alike.
- `src/playersView.ts` — player list with search, sort, pagination and a
  per-player detail view with a game history (`playersView.ts:50,107,275-284`).
- `src/gamesView.ts` — game browser with filters, a location selector, and
  **"collections" that are really imported PGN filenames**: the location value
  `__source__:<filename>` (`gamesView.ts:37,151-178`) filters on
  `games.source`.

### 1.7 Dependencies

`src-tauri/Cargo.toml`: `rusqlite` (bundled), `serde`, `serde_json`,
`sha2`, `pgn-reader`, `shakmaty`, `tauri`.
**There is no HTTP client yet** — no `reqwest`, no `ureq`. Tauri 2 brings an
async runtime (`tauri::async_runtime`) that can be used for the fetch layer.

---

## 2. Gap analysis — plan vs. reality

| # | Plan assumption | Reality in this codebase | Consequence |
| --- | --- | --- | --- |
| G1 | Add `source_platform` + `external_game_id` to `games` | `games.source` **already exists** but means *the imported PGN filename*, and the Games page uses it as a pseudo-collection (`gamesView.ts:37`) | **Do not reuse `source` for the platform.** New columns are required, or the Games-page location filter breaks. |
| G2 | `UNIQUE (source_platform, external_game_id)` | A partial unique index on `content_hash` already exists | Two constraints will coexist. A PGN-text hash is **not** a stable external identity (the same game from Lichess and Chess.com has different text), so the external id must become the authority for online games. |
| G3 | "Never automatically create opponent players" | The current import **always** auto-creates players from the `White`/`Black` headers (`collections.rs:1042-1068`) | The online import path must be a **separate function**, not a flag on `import_one`. The schema already allows `white_id`/`black_id = NULL` with the name kept denormalized. |
| G4 | Import games "into the existing game model" | Fully supported: `games.pgn` is an opaque document and headers round-trip | Imported games automatically feed player statistics and the opening explorer **provided the player link is set**. |
| G5 | Sync per player, per account, resumable, progress visible | The DB has a single mutex around one connection (`db/mod.rs:69`); the engine shows the precedent for background work (`engine.rs:393,407`: `std::thread::spawn` + `AppHandle.emit`) | A sync must **lock per batch, not for the whole run**, or every other DB command blocks for the duration. |
| G6 | Adapter per platform, UI-independent pipeline | No HTTP client dependency exists | Milestone 4 must add one (`reqwest` with rustls + `stream`, or `ureq` + `rustls`). |
| G7 | New commands for accounts/sync | Commands are registered twice (`main.rs:80`, `web.rs:406`) and the frontend wraps them in `libraryDb.ts` | Every new command needs 3 registration points; the browser build otherwise 404s on it. |
| G8 | "Do not overwrite existing games" | `db_game_update` rewrites `pgn`, names, result, dates (`collections.rs:820-895`) but never `content_hash`/`source`/`imported_at` | Online sync must use **insert-only** semantics (never `db_game_update`). |
| G9 | Accounts never appear as players | `players` has no online concept; names are not unique | A separate `online_accounts` table is required; no player row is created for an account. |
| G10 | 100k+ games | Games are ~1–3 KB PGN blobs; `migrate.rs:363-376` copies the whole DB file before a migration | 100k games ≈ 100–300 MB; migrations need ~2× free disk, and the explorer re-reads `games.pgn` text (see §7, R4). |

---

## 3. Proposed design

### 3.1 Data model (migration V6)

```sql
-- Online accounts: many per player, never players themselves.
CREATE TABLE online_accounts (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  player_id         TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  platform          TEXT NOT NULL CHECK (platform IN ('lichess', 'chesscom')),
  username          TEXT NOT NULL,
  username_norm     TEXT NOT NULL,
  platform_user_id  TEXT,
  enabled           INTEGER NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  modified_at       INTEGER NOT NULL
);
-- One online identity ↔ one player, enforced by the database.
CREATE UNIQUE INDEX online_accounts_identity_idx
  ON online_accounts(platform, platform_user_id) WHERE platform_user_id IS NOT NULL;
CREATE UNIQUE INDEX online_accounts_username_idx
  ON online_accounts(platform, username_norm);
CREATE INDEX online_accounts_player_idx ON online_accounts(player_id);

-- Per-account synchronisation checkpoint.
CREATE TABLE online_account_sync_state (
  online_account_id       TEXT PRIMARY KEY REFERENCES online_accounts(id) ON DELETE CASCADE,
  last_successful_sync    INTEGER,
  latest_game_timestamp   INTEGER,
  provider_cursor         TEXT,
  initial_import_complete INTEGER NOT NULL DEFAULT 0,
  sync_status             TEXT NOT NULL DEFAULT 'idle'
                          CHECK (sync_status IN ('idle', 'running', 'partial', 'error', 'complete')),
  last_error              TEXT,
  games_imported          INTEGER NOT NULL DEFAULT 0,
  updated_at              INTEGER NOT NULL
);

-- Provenance on the existing games table (no new game table).
ALTER TABLE games ADD COLUMN source_platform TEXT
  CHECK (source_platform IS NULL OR source_platform IN ('lichess', 'chesscom'));
ALTER TABLE games ADD COLUMN external_game_id TEXT;
ALTER TABLE games ADD COLUMN imported_via_account_id TEXT
  REFERENCES online_accounts(id) ON DELETE SET NULL;

-- The authority for "this online game is already imported".
CREATE UNIQUE INDEX games_source_external_idx
  ON games(source_platform, external_game_id) WHERE external_game_id IS NOT NULL;
CREATE INDEX games_imported_account_idx ON games(imported_via_account_id);
CREATE INDEX games_source_platform_idx ON games(source_platform);
```

Notes:

- `games.imported_at` **already exists** (`migrate.rs:135`, epoch ms) — the
  plan's `imported_at` is satisfied; it is set by the import service
  (`collections.rs:767-774`).
- `source_platform` / `external_game_id` are nullable, so every existing
  manually-added game stays valid and untouched.
- `ON DELETE SET NULL` on `imported_via_account_id`: deleting an account must
  not delete the games it imported (plan, Part 5).
- `ON DELETE CASCADE` on `online_accounts.player_id`: deleting a player
  removes their accounts and their checkpoints, but not the games.
- A **partial** unique index (`WHERE external_game_id IS NOT NULL`) keeps
  manual games out of the constraint entirely.

### 3.2 Import pipeline (UI-independent)

```
sync service (Rust, src-tauri/src/sync/)
  ├── orchestrator.rs   per-player run: pick enabled accounts, run them
  │                     sequentially, persist checkpoints after each batch
  ├── importer.rs       normalisation + bulk insert + duplicate handling
  ├── adapters/lichess.rs   fetch account, fetch game window
  └── adapters/chesscom.rs  fetch account, fetch monthly archives
        │
        ▼
   db::* commands (db/online_accounts.rs, db/sync.rs)  ← the only DB writers
        │
        ▼
   progress events: "sync://progress" { accountId, playerId, platform, username,
                                         phase, imported, duplicates, failed, error }
        │
        ▼
   frontend (src/onlineDb.ts + src/onlineAccountsView.ts) — listens, renders
```

The service never talks to the UI; the UI only starts a run and listens to
events. The same service will later back a scheduled task, exactly as the
plan requires (Part 3, final recommendation).

### 3.3 Platform adapter

With two providers, **enum dispatch** is simpler than trait objects and needs
no extra crate (async fn in traits is not `dyn`-compatible):

```rust
pub enum Platform { Lichess, ChessCom }

pub struct AccountIdentity {
    pub username: String,
    pub platform_user_id: Option<String>,
}

pub struct RawGame {
    pub external_id: String,     // provider game id
    pub pgn: String,
    pub played_at: Option<i64>,  // epoch seconds
    pub white: String,
    pub black: String,
    pub result: Option<String>,
}

impl Platform {
    async fn validate_username(&self, username: &str) -> Result<AccountIdentity, String>;
    async fn fetch_account(&self, username: &str) -> Result<AccountIdentity, String>;
    async fn fetch_games(&self, id: &AccountIdentity, window: TimeWindow)
        -> Result<Vec<RawGame>, String>;
}
```

Provider specifics that shape the adapter:

| | Lichess | Chess.com |
| --- | --- | --- |
| Endpoint | `GET /api/user/{username}` (id, perfs), `GET /api/games/user/{username}?since=&until=&max=` | `GET /pub/player/{username}` (numeric `player_id`), archives `GET /pub/player/{u}/games/{YYYY/MM}` |
| Format | NDJSON stream (`Accept: application/x-chess-pgn`), one JSON object per game with `id`, `createdAt`, `players`, `moves` | JSON archive per month; each game carries its complete `pgn`, `uuid`, `url` and `end_time` |
| Incremental | `since`/`until` epoch seconds → **timestamp-based** | **archive-based** (month granularity); conditional requests with `ETag`/`Last-Modified` |
| Identity | numeric user id (account JSON `id`) | numeric `player_id` (stable across renames) |
| Limits | documented rate limits + a descriptive `User-Agent` is required | `User-Agent` required; be polite between archives |
| Streaming | yes (NDJSON) | zip → per-game PGN files |

Both adapters must send a `User-Agent` identifying the app; both endpoints
require it.

### 3.4 Duplicate prevention (no per-game queries)

Per batch of ≤ 500 games:

1. **One** pre-filter query for the whole batch:
   ```sql
   SELECT external_game_id FROM games
    WHERE source_platform = ?1
      AND external_game_id IN (?, ?, ... /* 500 */);
   ```
   → the batch's known-duplicate set (one query per 500 games, not per game).
2. Insert the remaining games with a **cached prepared statement** inside one
   transaction:
   ```sql
   INSERT INTO games (collection_id, white_id, black_id, white_name, black_name,
                      result, date, event, site, round, eco, opening, pgn,
                      content_hash, imported_at, source, source_platform,
                      external_game_id, imported_via_account_id,
                      created_at, modified_at)
   VALUES (?1, ... , ?21, ?21)
   ON CONFLICT DO NOTHING;
   ```
   `ON CONFLICT DO NOTHING` without a conflict target covers **both** unique
   indexes (external id *and* `content_hash`), so a concurrent/manual import of
   the same PGN can never abort the batch. `conn.changes()` after each
   execution tells us whether the row was inserted or skipped, which gives an
   exact duplicate count.
3. Roll the batch back on error (the existing per-game savepoint pattern in
   `collections.rs:974-1001` can be reused per batch, or per game if we want
   partial-batch survival).

Result: the same game reached through two different players' accounts is
inserted once (John imports `ABC123` → inserted; Peter imports `ABC123` →
skipped by the index), and a second import of the same account inserts nothing.

### 3.5 Player and opponent linking

| Situation | `white_id`/`black_id` | `white_name`/`black_name` |
| --- | --- | --- |
| The account owner | linked to the account's `player_id` | the player's real name |
| The opponent | **NULL** (never auto-created) | the opponent's online name, kept for display/search |
| Both sides are account owners of *known* players | linked to both | their real names |

Opponent names therefore appear in the library's name search
(`collections.rs:296-308` searches `white_name`/`black_name` too) but produce
**no player row**. A later manual "match opponent → player" action can set
`black_id`; that is a `db_game_update` on selected games, not part of sync.

### 3.6 Synchronisation state, checkpoints, resumability

`online_account_sync_state` holds one row per account:

- `latest_game_timestamp` — the newest `played_at` seen → the `since` cursor
  for the next run (Lichess). For Chess.com the cursor is the last processed
  month (`provider_cursor`).
- `initial_import_complete` — false while the history is still streaming in;
  true after the first full pass.
- **Overlap window** — on each run, ask for `since = latest_game_timestamp -
  2 days` so games that were finished late (or indexed late) are not missed.
  The external-id index absorbs the re-delivered games.
- `sync_status` — `idle` / `running` / `complete` / `partial` / `error`, plus
  `last_error`.
- `provider_cursor` is a provider-neutral string: epoch seconds for Lichess,
  `YYYY-MM` for Chess.com. Each planner only accepts the format it
  understands, so a cursor can never be misread across platforms.
- `online_archive_cache` (migration V7) stores the `ETag`/`Last-Modified` pair
  of each Chess.com month, so incremental runs can ask conditionally and skip
  an unchanged month with `304 Not Modified`. It caches validators, never game
  bodies; rows cascade away with the account.
- The checkpoint is written **after every batch** (one small UPDATE per
  batch), so an interrupted run resumes from the last committed batch.

### 3.7 Progress reporting

`AppHandle.emit` (`engine.rs` already uses this pattern) + the existing
`src/bridge.ts` `emit`/`listen` transport means one event name works in the
desktop build *and* the browser build (SSE at `/api/events`,
`web.rs:200`). Event payload:
`{ accountId, playerId, platform, username, phase: 'importing' | 'done' | 'error',
   imported, duplicates, failed, message }`.

### 3.8 Concurrency constraint (important)

`DbState` holds a single `std::sync::Mutex<Option<Connection>>`
(`db/mod.rs:69-74`). A sync that holds the lock for its whole run would freeze
every other command (library browsing, the board, the engine's DB writes).

Rule: **lock per batch**. The sync thread acquires the connection, writes one
batch and the checkpoint, releases the lock, then continues. Between batches
it should also yield to the API rate limit. This bounds the worst-case
blocking to one batch (~500 games).

### 3.9 Where the code goes

```
src-tauri/src/db/migrate.rs        + V6 SQL
src-tauri/src/db/online_accounts.rs  CRUD + queries (new)
src-tauri/src/db/sync.rs             sync state + bulk import commands (new)
src-tauri/src/sync/mod.rs            orchestrator (new module)
src-tauri/src/sync/importer.rs       normalisation + bulk insert (new)
src-tauri/src/sync/lichess.rs        adapter (new)
src-tauri/src/sync/chesscom.rs       adapter (new)
src-tauri/src/main.rs                register the new commands
src-tauri/src/web.rs                 register the same commands for the browser build
src/onlineDb.ts                      frontend API wrapper (new)
src/onlineAccountsView.ts            account management UI (new)
src/playersView.ts                   "Update player" action + account list
src/libraryDb.ts                     unchanged (a separate module keeps it clean)
```

---

## 4. Milestone mapping onto this codebase

| Milestone | Concrete work here | Acceptance |
| --- | --- | --- |
| 1 | this document | ✅ |
| 2 | `migrate.rs` V6; `db/online_accounts.rs`; `db/sync.rs` bulk import with `ON CONFLICT DO NOTHING` | ✅ `cargo test` green; migration tested on a copy of a real `chess.db`; existing games untouched |
| 3 | account CRUD commands + `src/onlineAccountsView.ts` (its own panel in the player profile and a standalone manager dialog) | ✅ accounts can be added/disabled/removed; the player list is unchanged; no player is ever created |
| 4 | `Cargo.toml` += HTTP client; `sync/http.rs`, `sync/lichess.rs`; account validation; preview fetch/convert; "Verify" and "Fetch latest" UI | ✅ account validated; games fetched and converted; nothing stored; no network in tests |
| 5 | `sync/importer.rs` wired to `db/sync.rs`; opponent rule (§3.5) | importing twice inserts nothing the second time; the same game via two players is inserted once | ✅ |
| 6 | checkpoints, overlap window, per-batch persistence, resume, progress events | a second sync downloads only new games; an interrupted sync resumes | ✅ |
| 7 | `sync/chesscom.rs` (archives, ETag/Last-Modified, month cursor) | ✅ Chess.com games land in the same `games` rows through the same importer |
| 8 | per-player "Update player" action in `playersView.ts`, account-level progress UI | ✅ `db_online_player_sync` selects only that player's enabled accounts; syncing John never touches Peter |
| 9 | scale tests (100k), fault injection, statistics correctness | no duplicates, no data loss, statistics unchanged for manual games |
| 10 | deferred | — |

### 4.1 Testing conventions to follow

- **Rust**: `#[cfg(test)]` modules next to the code; `db::open_test_db()`
  (in-memory, `db/mod.rs:968-977`) and the WAL-file helper in
  `collections.rs:1087-1130` for durability checks.
- **TypeScript**: `node:test` + `node:assert/strict` under `tests/`
  (459 tests at the time of writing); the runner is `scripts/test.mjs`,
  typecheck is `tsc --noEmit`, build is `scripts/build.mjs`.
- **No network in tests**: the adapter seam must allow a fake adapter
  (injected fixture) so Milestone 5/6 are testable offline. The Lichess
  adapter should be exercised against a small recorded fixture, not the live
  API, in CI.

---

## 5. Effects on existing features

| Feature | Effect |
| --- | --- |
| Player statistics | **Improves**: imported games linked to a player are counted automatically (`players.rs:23-42`). |
| Library filters | **Improves**: imported games are filterable by date/opening/result/opponent name like any other game. |
| Opening explorer | **Improves**: more games to aggregate; `explorer.rs` re-reads `games.pgn` text — watch performance with 100k+ rows (R4). |
| Game analysis / mistakes | Unchanged; works on any game opened in the board. |
| Manual PGN import | Unchanged: `games.source` keeps its meaning; the new columns stay NULL. |
| Games page "collections" | Optional: set `games.source = 'lichess:<username>'` for online imports so each account becomes a pseudo-collection for free (decision D2). |
| Engine / analysis tables | Untouched. |

---

## 6. Decisions taken (and why)

| # | Decision | Rationale |
| --- | --- | --- |
| D1 | New columns `source_platform` / `external_game_id`; `games.source` keeps its current meaning | `source` is already the PGN filename and drives the Games-page location filter (§2, G1) |
| D2 | Online games get `source = 'lichess:<username>'` / `'chesscom:<username>'` | free grouping in the Games page; no new grouping UI needed. Reversible if unwanted |
| D3 | A separate import function, not a flag on `import_one` | the manual import must keep auto-creating players; online imports must not (§2, G3) |
| D4 | HTTP + sync live in Rust, not in the frontend | the DB is there, the pipeline must be UI-independent, and it works unchanged in the browser build |
| D5 | Enum dispatch for the two adapters | no `async-trait`/boxing dependency; trivial to convert to trait objects when a third platform appears |
| D6 | Lock the DB per batch, never per run | the app has a single connection behind a mutex (§3.8) |
| D7 | `content_hash` kept, external id is the authority | the hash still catches a manual import of the same file; the external id catches the same game from two sources |
| D8 | One event name (`sync://progress`) for both builds | the bridge already transports events in both builds |

---

## 7. Risks

| # | Risk | Mitigation |
| --- | --- | --- |
| R1 | API rate limits / bans while importing 100k games | batched requests, `User-Agent`, backoff on 429, resumable checkpoints, small initial test runs |
| R2 | A platform changes its export format | adapters are isolated; a parse failure fails one game, not the batch (savepoint pattern) |
| R3 | Renamed / renamed-to-reused usernames | the stable `platform_user_id` is stored; identity is matched on it, not on the username |
| R4 | Explorer and name searches over 100k+ PGN blobs | measure; `eco`/`opening` columns are already indexed for narrowing; consider a `games` FTS index if needed |
| R5 | DB growth (100–300 MB) plus the pre-migration file copy | check free disk before a migration; the backup copy is already the app's habit (`migrate.rs:363`) |
| R6 | Sync threads writing while the UI reads | single mutex, batch-scoped locking, WAL mode |
| R7 | Accidentally creating players for opponents | enforced in code (the online path never creates players for opponents) **and** testable: `players_created` must stay 0 |

---

## 8. Milestone 2 — what was implemented

Milestone 2 is **done**: the database supports online accounts and imported
games. No platform API is contacted yet.

### Schema (v6)

`migrate.rs` gained `V6`, which creates `online_accounts` and
`online_account_sync_state`, adds the three provenance columns to `games`,
and creates the indexes listed in §3.1. The migration is additive: every
existing row keeps NULL provenance, and the partial unique index ignores
rows without an external id.

Verified on a **copy of the real application database** (51 players, 50
games, schema v5): the migration produced `chess.db.backup-v5`, kept every
row, left the provenance columns empty, and the unique index rejected a
repeated online game. The reusable harness is the ignored test
`migrates_an_external_database_fixture` (point `KNIGHTMARE_MIGRATE_FIXTURE`
at a copy and run it with `--ignored`).

### Modules and commands

| File | Contents |
| --- | --- |
| `src-tauri/src/db/online_accounts.rs` | account CRUD, identity checks, per-player listing |
| `src-tauri/src/db/sync.rs` | the checkpoint, the bulk import, the date helper |
| `src-tauri/src/db/types.rs` | the DTOs (`OnlineAccount`, `OnlineSyncState`, `OnlineAccountWithState`, the inputs, `OnlineImportReport`) |
| `src/onlineDb.ts` | the typed frontend wrapper for the new commands |

New commands (registered in **both** `main.rs` and `web.rs`; a test asserts
that they exist in both):

`db_online_account_create`, `db_online_account_list`,
`db_online_account_get`, `db_online_account_update`,
`db_online_account_delete`, `db_online_account_sync_state`,
`db_online_account_sync_state_update`, `db_online_games_import`.

### Design refinements made during the implementation

1. **The owner side comes from the adapter.** `OnlineGameInput.ownerSide`
   (`"white"` / `"black"` / null) says which side the account owner played.
   The backend then links that side to the account's player and leaves the
   opponent unlinked — no name matching, no player creation. The adapter
   knows the owner from the platform payload (Lichess gives both user ids per
   game), so the backend never has to guess.
2. **`source` defaults to `<platform>:<username>`** (decision D2), so every
   account becomes a Games-page pseudo-collection without new UI. The caller
   can override it.
3. **The import reports the ids it stored**, so the caller can open the new
   games without a second query.
4. **`insert_game` keeps its old signature.** The provenance travels in the
   existing `ImportMeta` struct instead of the frontend-facing `GameInput`,
   so the PGN import path and the manual path are untouched.
5. **One statement, one transaction, one savepoint per game.** The insert is
   prepared once (`ON CONFLICT DO NOTHING ... RETURNING id`); a conflict
   returns no row and is counted as a duplicate.

### Test coverage added

- `db/online_accounts.rs`: an account needs an existing player; a player may
  have several accounts (including several per platform); one identity
  belongs to one player; usernames compare case-insensitively; the platform
  id is unique too; unknown platforms are rejected; accounts can be disabled
  and re-enabled; deleting a player removes their accounts; deleting an
  account keeps its games.
- `db/sync.rs`: provenance is stored; the opponent never becomes a player;
  the same game is stored once; the same game through two players is stored
  once; a batch mixes new games, duplicates and failures; the owner side
  decides the linked colour; a game without an owner side stays unlinked; a
  manually added game is never touched; the checkpoint is created and
  patched.
- `db/mod.rs`: a v5 database migrates to v6 without losing games, and the
  external-fixture harness above.
- `tests/onlineDb.test.ts`: the wrapper's wire format, and that every command
  exists in both registrations.

## 9. Milestone 3 — what was implemented

Milestone 3 is **done**: online accounts can be managed from the app. No
platform API is contacted yet — a username is stored as typed until the
Lichess/Chess.com adapters (Milestone 4) can check it.

### Where it lives

Online accounts are **not** players and never appear in the player list. The
management interface has two faces, both from the same component
(`src/onlineAccountsView.ts`):

1. **In the player profile** — an "Online accounts" panel below the game
   history, scoped to the open player. It shows that player's accounts and
   carries the add form (the player is implicit, so the picker is hidden).
2. **A standalone manager** — the "Online accounts" button in the Players
   toolbar opens a modal that lists every account in the library, with a
   player picker in the add form. Escape or "Close" dismisses it.

The nav is untouched: no new top-level section, no new view.

### What a row shows

| Element | Meaning |
| --- | --- |
| Platform badge | Lichess / Chess.com |
| Username | as typed, stored with a normalized copy for the unique index |
| Status pill | the account's synchronisation checkpoint: "Never synced", "Syncing…", "Up to date", "Partly synced", "Failed", or "Disabled" |
| Meta | games imported so far and the date of the last successful sync |
| Actions | Enable/Disable, and Remove (two-step: the row asks first) |

### What the panel can do

- Add a Lichess or Chess.com account for a player, with several accounts per
  player and per platform allowed.
- Enable and disable an account (a disabled account is skipped by a later
  synchronisation run).
- Remove an account — the games it imported stay in the library.
- Show the backend's refusal as-is, e.g. *"this lichess account is already
  linked to Albert Bootsman"*.

### Files

| File | Contents |
| --- | --- |
| `src/onlineAccountsView.ts` | the component and the manager dialog |
| `src/onlineDb.ts` | the typed command wrapper (Milestone 2) |
| `src/playersView.ts` | mounts the panel in the profile, scopes it to the open player, opens the manager |
| `src/main.ts` | supplies the player list for the manager and the refresh hook |
| `index.html` | the toolbar button and the profile panel |
| `src/app.css` | the panel styles |

### Tests added

`tests/onlineAccountsView.test.ts` (9 tests) covers: the rows and their
status, the scope following the selected player and the hidden player
picker, adding an account (payload, cleared field, refreshed list), the
empty-username guard, a backend refusal shown to the user, disabling and
re-enabling, removal asking first, cancel keeping the account, a confirmed
removal, and the manager dialog (lists every account, offers every player,
closes on Escape).

## 10. Open questions (need a decision before Milestone 4 closes)

1. **Rated vs casual, and how much history?** Plan says "import all finished
   games" with configurable limits. Suggested default: all finished games,
   no limit, with a per-account "max games" override.
2. **Chess variants** (Chess960, Antichess, …): the tree model supports
   variants (`lichessVariant`), but `games` has no variant column. Options:
   store the variant in the PGN headers only (works today), or add a
   `variant` column in V6. *Recommendation: headers only for now.*
3. **`source` grouping** (D2): accept `lichess:<username>` as the pseudo
   collection name, or leave `source` NULL for online games?
4. **Credentials**: Lichess game archives are public, but the export API is
   anonymous and rate-limited; Chess.com archives are public too. Do we ever
   need tokens (e.g. for private accounts)? *Recommendation: no auth in v1;
   surface a clear "private account" error.*
5. **Where the account list lives in the UI**: a dedicated "Online accounts"
   screen in the sidebar, or a dialog from the Players page? *Recommendation:
   a dialog/panel from the Players page, keeping the nav unchanged.*

## 11. Milestone 4 — Lichess integration (done)

### 11.1 Plan

The plan was deliberately narrow: prove that a username can be validated and a
small page of games can be retrieved and converted, without storing anything or
touching the existing game model. Import and synchronization stay in
milestones 5–6.

1. **One transport seam.** The adapters must not depend on a live API in tests.
   Add `sync/http.rs` with an `HttpClient` trait (`get` → status, headers,
   body), a reqwest-backed implementation for production, and a fake for tests.
   Blocking I/O is acceptable because commands run on Tauri's IPC/HTTP worker
   thread and a single response is bounded by a timeout.
2. **One adapter for Lichess.** Add `sync/lichess.rs`:
   - `GET /api/user/{username}` → canonical name and stable user id;
   - `GET /api/games/user/{username}?max=…&since=…&until=…&pgnInJson=true&finished=true`
     → NDJSON, one complete PGN per game;
   - convert each object to the existing `OnlineGameInput`
     (`externalGameId`, `pgn`, names, owner side, played timestamp).
   - Map 404/401/403/429/5xx/network/parse failures to readable
     `PlatformError` values instead of exposing HTTP internals.
3. **Chess.com stays a stub.** *(Superseded by §14.)* `sync/mod.rs`
   dispatches by platform; at milestone 4 it returned a clear "milestone 7"
   error for Chess.com while sharing the same interface.
4. **Two commands, no writes except the stable id:**
   - `db_online_account_verify` validates `{ platform, username }`;
   - `db_online_games_preview` loads a saved account, verifies it, stores its
     `platform_user_id` when missing/changed, fetches a capped window
     (`max` default 20, hard cap 200), and returns the converted games.
5. **A visible, honest UI.** In the existing online-accounts panel add
   "Verify" to every row and "Fetch latest" (five games) that opens a preview
   dialog. The dialog says that nothing was imported; there is no import button
   until milestone 5.
6. **Tests before/without the network.**
   - Rust: fake transport; valid/invalid/closed/unknown/rate-limited/server/
     network/malformed responses; NDJSON and PGN fallback; owner side by id and
     by username; timestamps; unfinished and PGN-less games; URL construction.
   - TypeScript: wrapper payloads, the new command names in **both**
     registrations, the Verify action (including persistence only on success),
     and the preview dialog (including its "not imported" message).
   - One `#[ignore]` live round-trip for manual verification.

Non-goals in this milestone: storing fetched games, duplicate handling (already
built in milestone 2 but not wired here), checkpoints/overlap, large streaming
imports, retries across batches, and Chess.com.

### 11.2 What was implemented

| File | Contents |
| --- | --- |
| `src-tauri/Cargo.toml` | `reqwest` (blocking, JSON, rustls without a default provider) and `rustls` with the `ring` provider. No cmake/OpenSSL build dependency. |
| `src-tauri/src/sync/http.rs` | `HttpRequest`/`HttpResponse`, `HttpClient`, reqwest client (User-Agent, 20 s timeout, connect timeout, redirect limit), readable error chain, fake transport used by tests. |
| `src-tauri/src/sync/lichess.rs` | username validation, account verification, export request construction, NDJSON parser, plain-PGN fallback, id/site extraction, owner-side detection, date/time conversion. |
| `src-tauri/src/sync/mod.rs` | `Platform`, `AccountIdentity`, capped `GameWindow`, `PlatformError`/kind, adapter dispatch, live round-trip test (ignored by default). |
| `src-tauri/src/db/types.rs` | `OnlineAccountVerifyInput`, `OnlineAccountIdentity`, `OnlineGamesFetchInput`, `OnlineGamesPreview`; `OnlineGameInput` is now serializable for the preview response. |
| `src-tauri/src/db/mod.rs` | `db_online_account_verify`, `db_online_games_preview`. |
| `src-tauri/src/main.rs`, `web.rs` | Both commands registered in both builds. |
| `src/onlineDb.ts` | typed `verifyAccount` / `previewGames` methods and DTOs. |
| `src/onlineAccountsView.ts` | per-row "Verify" and "Fetch latest"; success/error messages; preview dialog. |
| `src/app.css` | success message, preview list, disabled-action styling. |
| `tests/onlineDb.test.ts`, `tests/onlineAccountsView.test.ts` | wire format, both registrations, verify and preview flows. |

### 11.3 Behaviour and edge cases

- A username is trimmed and checked against Lichess's allowed characters before
  any request; an empty or malformed value never reaches the network.
- The account's stored username remains what the user typed. Verification
  returns the platform's canonical spelling for display and requests, and
  writes only `platform_user_id` (the stable identity).
- `pgnInJson=true` is requested, so the stored PGN is Lichess's complete
  document (headers, comments, clocks, variations) — the same opaque format the
  existing importer already round-trips.
- Owner side is decided by the stable user id when available, otherwise by a
  case-insensitive username comparison (PGN fallback). The opponent is never
  linked and no player row is created at this stage.
- Games whose status is `started`/`created`, and objects without a PGN, are
  skipped. The request also asks for `finished=true`.
- 429 responses become "rate limit reached; try again in N seconds" when
  `Retry-After` is present. 404, 401/403, 5xx, network and parse failures each
  have their own message; the UI shows the backend string as-is.
- The fetch window is capped for milestone 4 because the response is held in
  memory. Milestone 6 replaces this with streaming and checkpoints.
- No database row for a game is written by milestone 4. The only write is the
  account's stable platform id.

### 11.4 Verification

- `cargo test`: **165 passed, 0 failed, 2 ignored** (the external-database
  fixture and the live Lichess round-trip).
- `pnpm test`: **443 passed, 0 failed**.
- `pnpm typecheck`: clean.
- Manual live check (run once against Lichess):
  `cargo test --manifest-path src-tauri/Cargo.toml live_lichess_round_trip -- --ignored`
  → verified `DrNykterstein` (`drnykterstein`) and fetched one complete game
  with a non-empty PGN and timestamp.
- No test in the default suite uses the network.

### 11.5 Acceptance

| Requirement | Status |
| --- | --- |
| Retrieve account information | ✅ |
| Validate usernames | ✅ (client-side format + platform lookup) |
| Retrieve historical games | ✅ (bounded window; chronological filters supported) |
| Parse PGN data | ✅ (NDJSON `pgn` + plain-PGN fallback) |
| Convert to the app's existing format | ✅ `OnlineGameInput`, no separate game model |
| Handle API errors and rate limits | ✅ typed errors, readable messages, `Retry-After` |
| Small-number testing | ✅ default 20, UI 5, live check 1 |
| No large history import yet | ✅ no game writes; hard cap 200 |
| Existing app untouched | ✅ no changes to manual import, players, statistics or library |

Milestone 5 is now the natural next step: send `preview.games` through
`db_online_games_import`, which already implements bulk insert, database-level
duplicate rejection and the "never create the opponent" rule.


---

## 12. Milestone 5 — Lichess game import (done)

### 12.1 Plan

Milestone 4 ended with games converted but deliberately unstored. Milestone 5
connects that output to the existing library without building a second game
management system:

1. **A UI-independent import pipeline.** Add `sync/importer.rs` with two
   steps: `fetch_batch` (verify + fetch; network only, no database lock) and
   `store_batch` (bulk insert + checkpoint; database only). Any caller — the
   account panel today, a player-level action or a scheduler later — uses the
   same functions.
2. **One command for the whole run.** `db_online_games_sync` loads the
   account, releases the database lock for the network call, then re-enters
   the database to store the batch. `db_online_games_import` stays available
   for callers that already hold converted games.
3. **Reuse the existing importer.** `db/sync.rs` already inserted batches with
   one indexed pre-filter query and `ON CONFLICT DO NOTHING`. Milestone 5 adds
   only the "second player fills their side of an existing game" rule.
4. **Record the run.** After a successful import, advance
   `last_successful_sync`, `latest_game_timestamp` and `games_imported`, and
   set `sync_status` to `complete` (or `partial` if the importer rejected
   individual games). A failed fetch/import records `error` plus the message
   and leaves the previous cursor and counters intact.
5. **Make it visible.** Add an "Import" action to every account row. It fetches
   the newest 20 games and opens a report (new / already in library / failed,
   with per-game errors). "Fetch latest" remains a read-only preview.
6. **Test offline.** Fixture-driven tests cover import, repeat import, both
   players seeing the same game, checkpoint movement, failure recording and
   the Chess.com stub; TypeScript tests cover the command payload, the report
   dialog and error handling.

Non-goals (milestone 6): full historical streaming, `since`-cursor selection,
overlap windows, per-batch resume, progress events, retries across batches and
scheduled runs. The batch stays capped at 200 games for the same reason as
milestone 4: the response is held in memory.

### 12.2 What was implemented

| File | Contents |
| --- | --- |
| `src-tauri/src/sync/importer.rs` | `fetch_batch` (network, no DB), `store_batch` (DB, no network), `record_failure`, fixture tests. |
| `src-tauri/src/db/sync.rs` | Duplicate games now fill the importing player's still-empty side, so a game between two existing players ends up linked to both; an existing link is never overwritten. |
| `src-tauri/src/db/types.rs` | `OnlineGamesSyncInput` / `OnlineGamesSyncReport`. |
| `src-tauri/src/db/mod.rs` | `db_online_games_sync`: account lookup → network fetch without the DB lock → transactional store → checkpoint; `online_accounts`/`sync` are `pub(crate)` so the importer can reuse them. |
| `src-tauri/src/main.rs`, `web.rs` | Command registered in both builds. |
| `src/onlineDb.ts` | `syncGames` plus the sync/report DTOs. |
| `src/onlineAccountsView.ts` | Per-row "Import" action, success/error notice, import report dialog; preview note now points to Import. |
| `src/app.css` | Report summary and per-game error styling. |
| `tests/onlineDb.test.ts`, `tests/onlineAccountsView.test.ts` | Command payload/registration, successful import, all-duplicates import, failed import. |
| `docs/online-accounts-architecture.md` | This section. |

### 12.3 Behaviour and edge cases

- **Pipeline order:** verify the account → fetch the bounded window → store in
  one transaction → advance the checkpoint. The database mutex is not held
  during the HTTP request, so a slow platform cannot freeze the library.
- **Duplicates:** the batch pre-filter answers "which external ids are already
  stored?" with one indexed query; the insert still relies on the unique
  `(source_platform, external_game_id)` index with `ON CONFLICT DO NOTHING`.
  Importing the same window twice inserts nothing the second time.
- **Two players, one game:** the first import links the account owner on the
  side they played. When the same game arrives through the other player's
  account, the duplicate row is not inserted; its empty opposite side is
  filled. A link that already exists is never replaced.
- **Unknown opponents:** only the account's player is linked. The opponent
  keeps their name on the game (searchable as before) and no player row is
  created. Manual games have no external id and are never matched or changed.
- **Checkpoint:** `games_imported` counts games first stored through this
  account, so a duplicate seen later through another account does not inflate
  it. `latest_game_timestamp` is the newest `playedAt` seen, never moved
  backwards. `last_successful_sync` is only set by a committed run.
- **Failures:** a platform error (404/401/403/429/5xx/network/parse) or a
  database error records `sync_status = error`, `last_error = message`, and
  leaves `last_successful_sync`, the cursor and the counters unchanged. The
  UI shows the adapter's message verbatim.
- **Partial batches:** individual malformed games are reported per index and
  skipped; if any fail, the run's status is `partial` rather than `complete`.
- **Chess.com (as of milestone 5):** rejected before any database write with
  the "milestone 7" message. Milestone 7 replaces that stub; see §14.
- **Source:** games default to `games.source = '<platform>:<username>'`, so
  the existing Games page groups them like an imported PGN file; an optional
  collection can be supplied by future callers.

### 12.4 Verification

- `cargo test`: **170 passed, 0 failed, 2 ignored** (external-database fixture
  and the live Lichess round-trip). New coverage: fetch-and-import, checkpoint
  advance, idempotent repeat import, both-sides linking, no-overwrite,
  failure recording, Chess.com rejection.
- `pnpm test`: **446 passed, 0 failed**.
- `pnpm typecheck`: clean.
- No test in the default suite uses the network.
- Existing manual games, players, statistics and the opening explorer are
  untouched: online games are ordinary `games` rows with nullable provenance.

### 12.5 Acceptance

| Requirement | Status |
| --- | --- |
| Bulk insert games | ✅ one transaction, one prepared statement, 500-id pre-filter chunks |
| Database-level duplicate prevention | ✅ partial unique index + `ON CONFLICT DO NOTHING` |
| Associate games with existing players | ✅ account owner linked; second account fills the other side |
| Unknown opponents never become players | ✅ name kept, no player row |
| Preserve existing manually entered games | ✅ NULL provenance rows are never matched or overwritten |
| Avoid overwriting existing games | ✅ conflicting inserts are skipped; only empty sides are filled |
| Import the same account twice | ✅ second run inserts 0, reports duplicates |
| Import the same game through two players | ✅ one row, both sides linked |

Milestone 6 is complete: the checkpoint now drives the run, progress is saved
after every page, interrupted imports resume, and the UI reports pages,
duplicates and history completion. Milestone 7 adds Chess.com through the same
pipeline.

---

## 13. Milestone 6 — incremental, resumable synchronisation (done)

> **Historical design.** This section describes the original bounded-page
> planner. The current Lichess implementation streams one PGN export instead;
> the surviving checkpoint, duplicate, progress and resumability contracts are
> documented in §16, which takes precedence wherever the two differ.

### 13.1 Plan

Milestone 5 could store one bounded window. Milestone 6 turns that into a
whole-history scan with a durable place to stop:

1. **Plan the run from the checkpoint.** An interrupted history import has a
   `provider_cursor` (the next `since` as a decimal string) and resumes there.
   A completed account starts a small overlap before its newest stored game.
   A first run starts at the oldest game. An explicit `since` from the caller
   overrides all of that.
2. **Page oldest-first.** Each request is bounded (default 500 games, capped
   at 1000). Lichess is asked for `sort=dateAsc`, so the response is a
   forward slice of the history, not the newest games.
3. **Store one page per checkpoint.** The page is imported and the checkpoint
   is written in the same command invocation. A failure between pages leaves
   the previous cursor intact.
4. **Stop on a short page.** A page with fewer games than requested is the
   last one. An exact full page costs one extra request, which is cheaper and
   simpler than guessing the end.
5. **Report progress.** The command emits `online://sync` after every page and
   once at the end; the frontend shows pages, new games and duplicates while
   the run is in progress, then opens the report.

`since` is inclusive (Lichess's semantics), so page two normally repeats the
newest game of page one. That single boundary duplicate is intentional: it
guarantees that same-second games are not skipped. If the cursor would not
advance at all, it moves forward by one second; there is no provider-side
cursor that could do better.

### 13.2 What was implemented

| File | Contents |
| --- | --- |
| `src-tauri/src/sync/service.rs` | UI-independent orchestrator: `SyncOptions` (page size, overlap, page limit, explicit bounds), `plan`, `run`, aggregate `SyncProgress`/`SyncOutcome`, `SyncFailure`, and tests against the real database. |
| `src-tauri/src/sync/importer.rs` | `fetch_page`, `store_batch(page, checkpoint)` returning the stored report plus the new checkpoint, `mark_running`, `record_failure`. A page keeps the account `running`; the final page clears the cursor and records `complete`/`partial`. |
| `src-tauri/src/sync/mod.rs` | `GameSort` and `GameWindow.sort` (`OldestFirst` for sync, `NewestFirst` for previews); `HARD_MAX` raised to 1000. |
| `src-tauri/src/sync/lichess.rs` | `sort=dateAsc` in ascending windows. |
| `src-tauri/src/db/types.rs` | `OnlineGamesSyncReport` gains `pages` and `resumed`; new `OnlineSyncProgressEvent`; `max` documented as the page size. |
| `src-tauri/src/db/mod.rs` | `db_online_games_sync` verifies once, plans from the checkpoint, runs the service loop with the DB lock held only while storing a page, and emits `online://sync` (`importing`, `done`, `error`). |
| `src-tauri/src/web.rs` | `online://sync` forwarded to browser clients; the browser dispatch supplies the app handle for the sync command. |
| `src/onlineDb.ts` | Report fields, progress-event DTO, `SYNC_EVENT`, guarded `listenSyncProgress`. |
| `src/onlineAccountsView.ts` | Sync/Continue/Retry action, live progress notice, report with pages/resumed/history status. |
| `tests/onlineDb.test.ts`, `tests/onlineAccountsView.test.ts` | Wire format, progress unwrapping, no-op without a transport, action labels, progress streaming, report content. |
| `docs/online-accounts-architecture.md` | This section. |

### 13.3 Behaviour and edge cases

- **Checkpoint contract.** While a run is progressing, the account is
  `running` and `provider_cursor` holds the next `since`. The final page
  clears the cursor, sets `initial_import_complete`, records `complete` (or
  `partial` when a game failed to import) and stamps `last_successful_sync`.
  `games_imported` only counts games first stored through this account.
- **Resume.** A numeric cursor is used even if the previous run ended in
  `error`; the cursor and counters are not touched by `record_failure`, so
  Retry continues at the same page instead of starting the history over.
  Checkpoints are provider-agnostic strings: the timestamp planner ignores a
  non-numeric cursor and the Chess.com month planner ignores a numeric one
  (§14).
- **Incremental window.** A completed account starts at
  `latest_game_timestamp - 2 days`, or `last_successful_sync / 1000 - 2 days`
  when no game timestamp exists. The overlap absorbs clock drift and
  second-granular boundaries; the unique index turns the repeats into
  duplicates.
- **Boundary and same-second games.** `since` is inclusive, so the boundary
  game is requested twice. If a full page's timestamps cannot move the cursor
  (all games share one second), the cursor advances by one second; games past
  the page boundary in that same second cannot be reached, and the adapter's
  timestamps are the only available ordering.
- **Empty account.** One request returns no games, the run is `complete`, and
  the account has a successful sync timestamp with zero imports.
- **Exact page multiple.** A full page is followed by one more request; that
  request returns the boundary game or nothing and ends the scan.
- **Page limit.** `max_pages` (default 10,000) is a safety valve for a broken
  provider. Hitting it records an error, leaves the cursor at the last stored
  page, and the next run continues there.
- **Failure recording.** A fetch error (404/401/403/429/5xx/network/parse), a
  database error, or the page limit sets `sync_status = error` and
  `last_error`, but never rewinds the cursor or the counters. The UI offers
  Retry; the next run resumes.
- **Concurrency.** The database mutex is held while reading the checkpoint,
  writing the running marker, storing each page and recording a failure. It
  is never held during an HTTP request, so a slow platform cannot freeze the
  library.
- **Progress payload.** `accountId`, `playerId`, `platform`, `username`,
  `phase`, `page`/`pages`, `fetchedGames`, `importedGames`, `duplicateGames`,
  `failedGames`, `finished`, `resumed`, and `message` (error only).
- **Chess.com (as of milestone 6):** rejected before any database write with
  the "milestone 7" message; the orchestrator and UI were already
  platform-agnostic. Milestone 7 implements it in §14.

### 13.4 Verification

- `cargo test`: **187 passed, 0 failed, 2 ignored** (the live Lichess
  round-trip and the external-database fixture). New coverage: full-history
  pagination, incremental overlap, resume after a failed page, empty account,
  exact full page, 5,000-game account, explicit `since`, cursor parsing,
  page limits, same-second cursors, full pages without timestamps, and a
  failed page's stored-progress report.
- `pnpm test`: **451 passed, 0 failed**.
- `pnpm typecheck`: clean.
- No test in the default suite uses the network. The 5,000-game test runs
  through the real importer and an in-memory SQLite database.
- Existing manual games, players, statistics and the opening explorer are
  untouched: online games remain ordinary `games` rows with nullable
  provenance.

### 13.5 Acceptance

| Requirement | Status |
| --- | --- |
| Checkpoint per account | ✅ `online_account_sync_state`, written after every page |
| Retrieve only new games | ✅ incremental runs start at the newest game minus the overlap |
| Overlap window | ✅ two days by default, configurable in `SyncOptions` |
| Save progress per batch | ✅ cursor + counters committed with each stored page |
| Resume interrupted imports | ✅ numeric cursor; Retry/Continue continue at the saved page |
| Record errors and allow retries | ✅ `error` status + `last_error`; cursor untouched |
| Display synchronisation results | ✅ live `online://sync` progress and a pages/resumed/history report |
| Test with thousands of games | ✅ 5,000-game run in bounded pages, no duplicates |
| Never duplicate or overwrite games | ✅ existing unique index and `ON CONFLICT DO NOTHING` |
| Keep platform logic out of the UI | ✅ adapter + `sync/service.rs`; the command only wires closures |

---

## 14. Milestone 7 — Chess.com (done)

Milestone 7 is **done**: a Chess.com account can be verified, previewed and
synchronised from the same account row and the same UI as a Lichess account.
Its games are stored as ordinary `games` rows by the milestone-5 importer, so
statistics, preparation, filters and the Games page work without platform
branches. No account becomes a player and no opponent is ever created.

### 14.1 Plan

Chess.com's published-data API cannot filter by timestamp. A player's history
is a list of monthly archives:

```
GET /pub/player/{username}                     → player_id, canonical username
GET /pub/player/{username}/games/archives      → archive URLs, oldest first
GET /pub/player/{username}/games/{YYYY}/{MM}   → every game of that month
```

That forces three design choices:

1. **The durable cursor is a month, not a second.** `provider_cursor` stores
   the next `YYYY-MM` to process, so a run that stops mid-history resumes at
   the exact month. Explicit `since`/`until` snap outwards to whole months
   because a month is the smallest unit the provider can return.
2. **Incremental runs re-read one overlap month.** `latest_game_timestamp`
   maps to its UTC month; a completed account starts there (the month
   containing `latest - 2 days`). A saved cursor takes precedence, so an
   interrupted run continues exactly where it stopped. The unique index turns
   the re-read games into duplicates.
3. **An unchanged month should not be downloaded twice.** Chess.com answers
   every archive with `ETag` and `Last-Modified`. Storing the pair per
   account/month lets the next run send `If-None-Match`/`If-Modified-Since`;
   a `304 Not Modified` is handled as an empty page that still advances the
   cursor.

`input.max` remains the Lichess page size. For Chess.com it is ignored:
archives are indivisible, and the real bound is the provider's archive list
(with a 10,000-month safety valve).

### 14.2 What was implemented

| File | Contents |
| --- | --- |
| `src-tauri/src/sync/chesscom.rs` | `ChessComClient` (`verify`, `archives`, `fetch_archive`, `fetch_games`), `ArchiveMonth` (`YYYY-MM` parse/key/step/start/end), conditional requests, preview walk, request spacing (250 ms in production, zero in tests), and tests. |
| `src-tauri/src/sync/time.rs` | Shared UTC calendar helpers: `days_from_civil`, `civil_from_days`, `month_of_epoch`, `month_start_epoch` (no date crate). |
| `src-tauri/src/sync/pgn.rs` | Shared PGN header/date helpers (`header`, `played_at`); Lichess now uses them too. |
| `src-tauri/src/sync/mod.rs` | Chess.com added to `verify_account`/`fetch_games`; the `Unsupported` error variant is gone; dispatch test. |
| `src-tauri/src/sync/importer.rs` | `FetchedBatch.archive`, `FetchedArchive { month, validators }`; `PageCheckpoint.next_cursor` is now a provider-neutral `Option<String>`; validators written best-effort after the checkpoint. |
| `src-tauri/src/sync/service.rs` | `ArchiveOptions`, `ArchivePlan`, `plan_archives`, `run_archives` (injected list/fetch/store/progress, exactly like `run`), archive tests including resume and 5,000 games. |
| `src-tauri/src/db/migrate.rs` | V7 `online_archive_cache (online_account_id, month, etag, last_modified, updated_at)`, primary key `(account, month)`, cascading with the account. |
| `src-tauri/src/db/sync.rs` | `ArchiveValidators`, `archive_validators`, `store_archive_validators` plus a round-trip/clear test. |
| `src-tauri/src/db/mod.rs` | `db_online_games_sync` branches by platform: Lichess keeps the timestamp planner, Chess.com uses `plan_archives` + `run_archives`, loading validators per month outside the DB lock. Progress events carry `resumed` explicitly. |
| `tests/onlineAccountsView.test.ts` | A `YYYY-MM` cursor shows **Continue**, so the label never assumes a numeric checkpoint. |
| `docs/online-accounts-architecture.md` | This section. |

### 14.3 Behaviour and edge cases

- **Identity.** Chess.com's numeric `player_id` is the stable id stored in
  `platform_user_id`; a rename keeps the same account row. If the API omits
  it, the lowercased canonical username is used.
- **External game id.** The per-game `uuid` is preferred. Without it the URL
  id keeps the preceding segment (`live/123`, `daily/42`) so a live and a
  daily game cannot collide; PGN `Link`/`Site` headers are the last fallback.
  A game with no id or no PGN is skipped, not stored.
- **Archive order.** The archive list is sorted and deduplicated oldest-first.
  A first run walks it forward; the checkpoint is always the next month.
- **Resume.** A saved `YYYY-MM` cursor is used even after an `error`. The
  checkpoint and counters survive `record_failure`, so Continue resumes at the
  interrupted month. A numeric Lichess cursor is ignored by the archive
  planner, and vice versa.
- **Month limit.** `max_months` (default 10,000) records `PageLimit` and keeps
  the next month, exactly like Lichess's page limit.
- **Empty history or empty range.** No archive is fetched; one completed
  checkpoint is written and the run reports `pages: 1`, leaving the account
  `complete` instead of looking interrupted.
- **Month without games / `304`.** An empty page still advances the cursor and
  can finish the run; `not_modified` is not a failure.
- **Conditional cache failure.** Reading or writing validators is
  best-effort: a database problem means an unconditional request or a skipped
  cache write, never a failed import.
- **Politeness and failures.** Requests are 250 ms apart. 404 is
  `NotFound`, 401/403 `Unavailable`, 429 `RateLimited` (naming
  `Retry-After`), 5xx `Provider`, malformed JSON `Parse`, transport failures
  `Network` — each with a readable message.
- **Concurrency.** The DB mutex is taken for the checkpoint, the validators
  and each stored month, never during an HTTP request.
- **UI.** Same `Sync`/`Continue`/`Retry` action, same progress notice, same
  report; a `YYYY-MM` cursor shows Continue.

### 14.4 Verification

- `cargo test`: **218 passed, 0 failed, 3 ignored** (live Lichess and
  Chess.com round-trips and the external-database fixture). New coverage:
  account verification and its failures, archive listing/sorting, archive
  conversion (owner side, timestamps, uuid/URL/PGN ids), conditional headers
  and `304`, preview windows across months, month arithmetic, archive
  planning, full-history and incremental archive runs, resume from a month
  cursor, month limit, empty account, empty month, 5,000 games across ten
  monthly pages, checkpoint round-trip, and the platform dispatch.
- `pnpm test`: **452 passed, 0 failed**.
- `pnpm typecheck`: clean.
- No default test uses the network. The live round-trips are `#[ignore]`d;
  `live_chesscom_round_trip` was run once by hand against the real API
  (account lookup, archive list, oldest archive, validators).
- Existing manual games, players, statistics, preparation and the Games page
  are untouched: Chess.com games are ordinary `games` rows with nullable
  provenance and the same `ON CONFLICT DO NOTHING` protection.

### 14.5 Acceptance

| Requirement | Status |
| --- | --- |
| Chess.com adapter: account, archives, monthly games | ✅ `sync/chesscom.rs` |
| Archives cover the whole history | ✅ oldest-first month walk, resumable cursor |
| `ETag`/`Last-Modified` conditional requests | ✅ `online_archive_cache` (V7); `304` skips the body |
| Month cursor | ✅ `provider_cursor = YYYY-MM`, ignored by other planners |
| Same `games` rows and importer | ✅ identical `OnlineGameInput` → `db/sync.rs` bulk import |
| Duplicate prevention | ✅ external-id unique index + `ON CONFLICT DO NOTHING` |
| Never create opponent players | ✅ only the account's player is linked |
| Never overwrite existing games | ✅ inserts only; duplicate link fills a NULL side |
| Resumable after failure/restart | ✅ checkpoint per month, validators best-effort |
| Keep platform logic out of the UI and command | ✅ adapter + `sync/service.rs`; the command only wires closures |
| Test before declaring done | ✅ 218 Rust, 452 TypeScript, typecheck clean |

## 15. Milestone 8 — per-player update (done)

Milestone 8 is **done**: the player profile has an **Update player** button
that synchronises every enabled online account of that player, one after
another, and reports what each account did. The action is player-specific by
construction: the backend selects the accounts with
`online_accounts::enabled_for_player(player_id)`, so updating John can never
read, write or even look at Peter's accounts.

### 15.1 Plan

The profile already owns the "online accounts" panel, but each account was
synced by its own row button. A player with several accounts therefore needed
several clicks, and there was no answer to "is this player up to date?". The
milestone adds the missing orchestration, deliberately at three separate
layers:

1. **Selection — database.** `enabled_for_player` returns the accounts of one
   player where `enabled = 1`, ordered by platform then username. This is the
   only query that decides the subject of a run.
2. **Orchestration — service.** `sync::service::run_player` walks the given
   accounts sequentially. It never queries the database and never touches
   another player. A failure is recorded per account and the loop continues,
   so one broken account cannot block the rest.
3. **Presentation — view.** `playersView` starts the run, subscribes to the
   existing account-level `online://sync` progress events, filters them by
   `playerId`, forwards them to the scoped accounts panel, and reloads
   statistics, history and the account list from the database afterwards.

No new event type and no new import path: the run reuses the single-account
synchronisation, so checkpoints, resumability, duplicate handling and progress
events behave exactly as in milestones 6 and 7.

### 15.2 What was implemented

| File | Contents |
| --- | --- |
| `src-tauri/src/db/types.rs` | `OnlinePlayerSyncInput` (`playerId`), `OnlinePlayerSyncOutcome` (`report` XOR `error`), `OnlinePlayerSyncReport` (one outcome per visited account). |
| `src-tauri/src/sync/service.rs` | `run_player(player_id, accounts, sync)`: sequential loop, per-account success/failure, continue after error, zero accounts is a clean no-op. Tests for order, continue-after-failure and the empty run. |
| `src-tauri/src/db/online_accounts.rs` | `enabled_for_player` is now used by the command (the `allow(dead_code)` is gone). New test: John's two enabled accounts are selected in list order, his disabled one and Peter's account are excluded. |
| `src-tauri/src/db/mod.rs` | `db_online_player_sync` validates the player, selects the accounts, then calls `run_player` with the shared `sync_account` (the body extracted from `db_online_games_sync`). No database lock is held across HTTP. |
| `src-tauri/src/main.rs`, `src-tauri/src/web.rs` | `db_online_player_sync` registered in both builds. |
| `src/onlineDb.ts` | `OnlinePlayerSyncInput/Outcome/Report` plus `online.syncPlayer`, with the `db_online_player_sync` wire format. |
| `src/onlineAccountsView.ts` | `applyProgress(event)`: updates the matching row's badge and meta text from a run started elsewhere, ignores events for accounts outside the view, and reloads the row when the account ends. Live status is kept outside the loaded account objects; the database remains authoritative. A failed account keeps its message visible after the reload. |
| `src/playersView.ts` | The update button and status line, a progress subscription filtered by `player.id`, a one-line summary (`Updated N of M accounts · new games (duplicates known) · failures · more history`), and reloads of profile, history, list and account panel. Injectable `syncPlayer`/`listenProgress` so tests and embedded hosts can drive it. |
| `index.html`, `src/app.css` | `.players__update` in the profile head and the `.players__sync-status` line (ok / partial / error colours). |
| `tests/playersView.test.ts` | Update calls only the open player, foreign progress is ignored, the run summary and button state, the empty-account message, and the failure path. |
| `tests/onlineAccountsView.test.ts` | `applyProgress` streams into the row and reloads on completion, marks a failure with its reason, and ignores foreign accounts. |
| `tests/onlineDb.test.ts` | `db_online_player_sync` wire format, command reachability in both builds, and the player report shape. |

### 15.3 Behaviour and edge cases

- **Player isolation.** The command derives the account set from `player_id`;
  the frontend never sends account ids for a player run. A stale player id is
  an error (`players::get`), not an empty run. A player with no enabled
  accounts gets an empty report and the UI says so.
- **Sequential, not parallel.** Accounts run one after another, matching the
  account-level behaviour and avoiding two runs against the same platform
  (and two writers on the same SQLite connection) at once.
- **One failure does not stop the run.** Each outcome carries either a
  `report` or an `error`; the checkpoint of a failing account is recorded by
  the existing single-account path, so Retry/Continue still works per account.
- **Progress.** Events stay account-level (`online://sync`); a player run
  simply produces one stream per account. `playersView` forwards only events
  whose `playerId` is the open player. `OnlineAccountsView` accepts only
  accounts it currently lists, so a stale or foreign event cannot create a
  row.
- **UI truth.** During the run the badge reads "Syncing…" and the meta text
  shows the page/new-game counters from the event. When an account ends, the
  row is reloaded from the database; the summary counts new games across the
  accounts, reports failures, and notes when any account still has history to
  import. The profile's statistics and history reload too, because imported
  games change them.
- **No overlap.** The button is disabled while a run is in progress; opening
  another profile keeps it disabled until the first run ends, and the result
  is only written to the profile that started it (`selected?.id === id`).
- **Best-effort subscription.** A host without an event transport still runs
  the update; live progress is then absent, but the final summary is still
  written from the report.

### 15.4 Verification

- `cargo test`: **222 passed, 0 failed, 3 ignored** (live Lichess and
  Chess.com round-trips and the external-database fixture). New coverage:
  `run_player` visits accounts in order, continues after a failed account,
  and does nothing for an empty list; `enabled_for_player` excludes another
  player's and a disabled account.
- `pnpm test`: **459 passed, 0 failed**.
- `pnpm typecheck`: clean.
- `cargo check`: clean apart from the two pre-existing dead-code warnings
  (`Platform::label`, `HttpRequest::header_value`).
- No default test uses the network; all milestone-8 tests run against the
  in-memory database and fake transports.

### 15.5 Acceptance

| Requirement | Status |
| --- | --- |
| Per-player "Update player" action in `playersView.ts` | ✅ button in the profile head, disabled while running |
| Account-level progress UI | ✅ `applyProgress` streams page/new-game counters into the account row; summary in the profile |
| Syncing John never touches Peter | ✅ `enabled_for_player` filters by player and `enabled`; covered by a database test, a `run_player` test and the view tests |
| No new import path or duplicate risk | ✅ reuses `sync_account`; the existing unique indexes and `ON CONFLICT DO NOTHING` still apply |
| A failure does not block the player | ✅ per-account outcome, loop continues, summary reports failures |
| Player run is independent of the UI | ✅ `run_player` takes accounts and a closure; the command only wires the database |
| Test before declaring done | ✅ 222 Rust, 459 TypeScript, typecheck clean |

---

## 16. Current retrieval runtime — Lichess streaming and bounded Chess.com queue

This section is the authoritative description of online retrieval. It keeps the
milestone 1–8 contracts — one `games` table, one bulk importer, resumable
per-account checkpoints, no separate online-game database and no automatic
opponent creation — but replaces the milestone-6 paging loop.

The design was informed by the retrieval architecture of OpeningTree
(`LichessIterator`, `BaseLichessIterator`, `BaseUrlIterator`, `ChessComIterator`
and `PGNReader`). It is an independent Rust implementation; no GPL-3.0 source
was copied.

### 16.1 Why the paging loop was replaced

The previous Lichess planner requested pages of 500 games with
`sort=dateAsc`, but sent epoch **seconds** in `since`/`until`. Lichess expects
milliseconds, so page two re-requested the same oldest window. With
`max_pages = 10_000`, a full-history sync could therefore keep re-importing the
same games without ever reaching `initial_import_complete = 1`.

The current implementation avoids page arithmetic entirely for Lichess: one
long-lived PGN export is streamed from the requested timestamp to the end of
the account history. Chess.com cannot filter by timestamp, so it keeps monthly
archives but downloads them through a bounded queue instead of one blocking
request at a time.

### 16.2 Lichess: one streaming PGN export

`sync::service::run_lichess_stream` asks for:

```text
GET https://lichess.org/api/games/user/{username}
    ?clocks=false&evals=false&finished=true
    &sort=dateAsc[&since=…][&until=…]
Accept: application/x-chess-pgn
```

- `since`, `until` and checkpoints remain epoch **seconds** throughout the app.
  `LichessExport::url` is the only production boundary that converts them to
  milliseconds (`saturating_mul(1_000)`). The legacy preview URL was fixed to
  use the same conversion.
- Production sets no `max`, so there is no artificial 20-game cap. `max_games`
  exists only for explicit bounds and the ignored live benchmark. `sort=dateAsc`
  lets an inclusive cursor replay a few same-second games safely.
- `sync::stream::PgnFrameReader` reassembles games across arbitrary byte-chunk
  boundaries, handles CRLF/BOM/Unicode text and Lichess's repeated-newline
  document separators, and exposes the number of buffered bytes. Malformed
  records are counted and skipped without losing later games.
- Complete games are parsed as soon as they are framed and handed to the caller
  in fixed-size batches (default 500 games). The final batch may be empty but
  is still committed so a clean stream end closes the checkpoint.
- After a batch is stored, the checkpoint cursor is the batch's
  `max(played_at)`, **inclusive**. It is intentionally not `+1`: Lichess's
  `since` is inclusive, so same-second games are re-requested and the existing
  `UNIQUE (source_platform, external_game_id)` index turns them into duplicates
  rather than gaps.
- `initial_import_complete` is set only when the stream reports a clean `Ended`
  event. A dropped connection, cancellation or parse/network failure leaves the
  account `running`/`error` with the last committed batch as its resume point.

### 16.3 Chess.com: bounded archive queue

`sync::service::run_archive_queue` keeps the monthly archive model from §14:

1. One archive-list request produces sorted, deduplicated `YYYY-MM` months.
2. Validators are read from `online_archive_cache` on the caller thread and
   used to build `If-None-Match` / `If-Modified-Since` requests. `304 Not
   Modified` becomes an empty archive that still advances the month cursor.
3. Up to `DEFAULT_ARCHIVE_CONCURRENCY = 3` archives are downloaded concurrently
   on the retrieval runtime, with 250 ms request spacing. Each result carries
   its original index.
4. Downloads may arrive out of order, but `store_batch` is called in archive
   order. `provider_cursor` is therefore always the next whole month; a
   cancelled queue resumes at the last committed month, never in the middle.
5. Updated archives are re-requested on incremental runs. New external ids with
   new PGN content are inserted; replayed games are duplicates. No row is
   updated in place.
6. `max_months` remains the safety valve. Hitting it records `PageLimit` after
   committing the bounded months, and the next run continues at the cursor.

### 16.4 Runtime, cancellation and progress

- `db_online_games_sync`, `db_online_player_sync` and the new
  `db_online_sync_cancel(accountId)` commands are plain `#[tauri::command]`
  functions. Blocking SQLite work therefore never runs on Tauri's async
  runtime.
- `sync::http::retrieval_runtime()` owns a two-worker Tokio runtime for all
  network work. It is independent of Tauri's UI/IPC runtime and is reused for
  every account.
- Cancellation is account-keyed through `sync::cancel::CancelRegistry`. A
  cancel stops the HTTP connection, archive workers and stream polling; batches
  already committed before the cancel remain durable and the account resumes
  from them.
- `OnlineSyncProgressEvent.phase` still uses only `importing`, `done` and
  `error`, so the untouched UI needs no changes. `stage` adds meaningful states
  (`started`, `downloading`, `receiving`, `saving_batch`, `batch_completed`,
  `completed`, `failed`). `processedGames` counts parsed games; the existing
  `fetchedGames`/`importedGames`/`duplicateGames`/`failedGames` counters are
  run totals. Progress is emitted per batch/month, not per game, and no
  percentages are invented.
- `SyncMetrics` is attached to the terminal event and sync report:
  `connectMs`, `firstGameMs`, `downloadMs`, `parseMs`, `insertMs`, `totalMs`,
  `peakBufferBytes` and `requests`.

  | Field | Lichess stream | Chess.com queue |
  | --- | --- | --- |
  | `connectMs` | Response headers after request start | `0`; the bounded `get_body` call does not expose a separate connect phase |
  | `downloadMs` | Body bytes after headers | Sum of whole-response times for all archive requests, including connection |
  | `firstGameMs` | First parsed game from run start | First archive batch delivered from run start |
  | `parseMs` | Accumulated PGN parse time | JSON conversion time; often below the 1 ms timer resolution on small archives |
  | `insertMs` | Time inside `store_batch` | Time inside one `store_batch` per committed month |
  | `peakBufferBytes` | Largest incomplete PGN frame held across chunks; `0` means no split frame | `0` (whole months are bounded in memory) |
  | `requests` | `1` | `1 + archive count` |
  | `totalMs` | Full run wall time, including database commits | Full run wall time, including archive listing |

### 16.5 Verification

Default suite (no network):

- `cargo check`: clean.
- `cargo test`: **242 passed, 0 failed, 5 ignored**.
- `pnpm test`: **459 passed, 0 failed**.
- `pnpm typecheck`: clean.

New and retained coverage includes 20-, 500- and 5,000-game Lichess streams,
one-byte split chunks, CRLF/Unicode frames, invalid PGN, interrupted streams,
replayed streams, inclusive/coalesced timestamp URLs with all filters, an
unbounded export URL with neither `max` nor `sort`, bounded channel batches,
single and many archive months, out-of-order archive arrival, conditional
validators, updated archives, interrupted downloads, cancellation and duplicate
prevention.

#### Bounded live measurements

Both tests use a real HTTPS API, an **in-memory** SQLite database and explicit
small bounds. They are ignored by default. Reproduce with:

```bash
cargo test --manifest-path src-tauri/Cargo.toml \
  live_bounded_lichess_stream_reports_metrics -- \
  --ignored --nocapture --exact sync::service::tests::live_bounded_lichess_stream_reports_metrics

cargo test --manifest-path src-tauri/Cargo.toml \
  live_bounded_chesscom_queue_reports_metrics -- \
  --ignored --nocapture --exact sync::service::tests::live_bounded_chesscom_queue_reports_metrics
```

Measured on the development machine with a debug build; timings vary with
network conditions. `parseMs = 0` means under the 1 ms timer resolution, not
that parsing was skipped.

| Run | Games | Connect | First game | Download | Parse | Insert | Total | Peak buffer | Requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Lichess `max=20`, batch size 5 | 20 parsed / 20 received, 5 batches | 148 ms | 151 ms | 736 ms | 0 ms | 5 ms | 887 ms | 0 bytes | 1 |
| Chess.com `erik`, one oldest archive | 103 parsed / 103 received, 1 archive | n/a (0) | 395 ms | 395 ms | 0 ms | 10 ms | 406 ms | 0 bytes (n/a) | 2 |

The Chess.com row also made one archive-list request before the single archive
request. No performance improvement over the old paginated path is claimed from
these small samples; they establish that the instrumentation works and that a
bounded live run completes with one connection (Lichess) or two bounded
requests (Chess.com).

### 16.6 Acceptance

| Requirement | Status |
| --- | --- |
| Stream Lichess PGN export instead of paging | ✅ one `application/x-chess-pgn` request |
| Buffer incomplete PGN and parse complete games immediately | ✅ `PgnFrameReader` + fixed-size batches |
| No arbitrary game cap | ✅ no production `max`; explicit bounds only |
| Seconds internally, milliseconds only in Lichess URLs | ✅ export and legacy preview URL |
| Inclusive, committed checkpoint cursor | ✅ `max(played_at)`, duplicates absorbed by unique index |
| Bounded Chess.com archive queue | ✅ concurrency 3, 250 ms spacing, ordered commits |
| ETag/Last-Modified caching and month cursor | ✅ `online_archive_cache`, `304` advances cursor |
| Updated archives without duplicates | ✅ insert-only bulk import, `ON CONFLICT DO NOTHING` |
| No blocking Tauri async runtime | ✅ dedicated retrieval runtime; DB stays on caller thread |
| Cancellation stops network and preserves batches | ✅ account-keyed `db_online_sync_cancel` |
| Meaningful progress without invented percentages | ✅ `stage`, `processedGames`, `metrics`, unchanged `phase` |
| No UI/collection/player-detail changes | ✅ existing DTO fields extended compatibly |
| Tested offline and with bounded live runs | ✅ 279 Rust + 470 TypeScript tests after all later stages; two ignored live benchmarks recorded above |

## 17. Stability stage — termination and UI blocking (done)

### 17.1 Diagnosis

The reported `Gdk-Message: Error flushing display: Broken pipe` is treated as a
secondary observation, not a proven root cause. No deterministic panic was
found in the active retrieval path.

Two concrete problems explain the symptoms:

1. **Synchronous Tauri commands.** `db_online_games_sync`,
   `db_online_player_sync` and the initial validation in their common path ran
   the whole import inline on the Tauri command/main loop. Pointer movement can
   still composite while click handlers and IPC commands are starved, which
   matches "the mouse moves but clicks do nothing".
2. **Linear diagnostic retention and large write transactions.**
   `OnlineImportReport.imported_ids` grew by one id per inserted game and was
   merged across every batch even though the UI only displays counts. Chess.com
   archives were committed as one unbounded transaction with a savepoint per
   game. Together these made a long import gradually more expensive and more
   likely to be killed or appear hung. Progress-driven `innerHTML` rebuilds in
   the account list added avoidable main-thread churn.

Statistics were **not** recalculated per game; they are computed by SQLite on
read. The single DB mutex is never held across HTTP work, and retrieval itself
already runs on a dedicated runtime from section 16.

### 17.2 Fixes applied

| Area | Change |
| --- | --- |
| Blocking commands | `db_online_games_sync` and `db_online_player_sync` are async dispatchers. `spawn_sync_task` in `sync/background.rs` runs verification, retrieval, parsing/normalisation and commits on named OS threads, then returns the existing report through a oneshot. Tauri's main loop and async runtime stay free; dropping the front-end promise does not cancel the work. |
| Browser bridge | `web.rs` calls the same blocking bodies on its own request threads so browser mode gets identical behaviour without depending on a Tauri runtime. |
| Report memory | `db::sync::merge_import_report` keeps exact counters but caps `importedIds` at 100 and `errors` at 100. Counts and error indices remain correct. |
| DB transactions | `import_games` commits in 500-game chunks. Each game still has its savepoint, and a Chess.com checkpoint is written only after every chunk of that batch succeeded, so the resume boundary is unchanged. |
| Progress fan-out | `ThrottledProgressEmitter` sends at most one non-terminal event per 120 ms; stage transitions, errors and completion are immediate. The frontend updates the two live fields of a matching row in place instead of rebuilding the whole account list per event. |
| Browser events | SSE clients use a bounded 256-message queue; a client that stops reading is disconnected rather than accumulating messages indefinitely. |

The command payloads, progress event shape, `phase` values, checkpoint
semantics, retrieval architecture, Game model and collection code are
unchanged. No cancellation or shutdown policy was changed in this stage.

### 17.3 Verification

| Check | Result |
| --- | --- |
| `cargo check --all-targets` | clean |
| `cargo test` | 247 passed, 0 failed, 6 ignored |
| Ignored offline 100,000-game stream stress | 100,000 received / 100,000 inserted / 0 duplicates / 0 failed; 403 progress events for 200 batches; 100 retained ids; 7.57 s |
| 1,000-game stream stress | 1,000 received / inserted; 7 events; 59 ms |
| 10,000-game stream stress | 10,000 received / inserted; 43 events; 623 ms |
| `pnpm test` | 460 passed, 0 failed |
| `pnpm typecheck` | clean |
| `git diff --check` | clean |

The stress tests print games received, parse time, games inserted, duplicates,
failures, terminal stage, event count, batch count, retained report ids and
elapsed time. They are offline and deterministic; the existing live benchmarks
remain ignored.

### 17.4 Stage 1 limitations

- This stage fixes the blocking execution path but does **not** yet add a
  global task registry, task IDs, duplicate-run prevention, shutdown join, or
  the persistent application-wide progress indicator. Those are Stage 2/3.
- The front-end `syncGames`/`syncPlayer` promises still resolve with the final
  report; an abandoned view keeps its promise pending until the worker ends.
  Progress events continue independently until then.
- Live GUI testing under WSLg/GTK was still unavailable in this environment;
  the freeze was diagnosed statically and reproduced with bounded offline
  stress tests rather than by observing the original forced close.

## 18. Background task runtime (done)

Section 17 moved the work off Tauri's threads; this stage gives every run a
lifecycle that is independent of the view which started it.

### 18.1 Contract

`sync/tasks.rs` owns a process-wide `SyncTaskManager`. Each accepted run gets a
unique `taskId` (`account-<n>-<ms>` or `player-<n>-<ms>`), a `kind`, the account
and/or player it belongs to, a `mode`, and one of these terminal or live states:

- `waiting` → `connecting` → `downloading` → `processing` → `saving` →
  `completed` / `failed` / `cancelled`.

The raw retrieval stages are translated by `display_stage`; no percentage is
computed. `progress` carries `stage`, `page`, `fetchedGames`, `processedGames`,
`importedGames`, `duplicateGames`, `failedGames`, `finished`, `resumed` and the
terminal `metrics`. These are additive to the existing `StreamProgress` shape.

`status(taskId)`, `list()` and `cancelTask(taskId)` are pollable from any page.
`cancelAccount(accountId)` cancels whichever live task owns that account, and
`cancel_all(reason)` is used on `ExitRequested`. Waiters are notified on terminal
status; `wait_for_idle` is bounded so shutdown cannot hang. Terminal tasks stay
in memory for polling and are pruned after 50, with live account guards removed
immediately.

### 18.2 Duplicate prevention and player runs

`account_tasks` maps one account to at most one live task. The guard is checked
before registration and again under both registry locks, so normal sync,
backfill and player-level runs cannot overlap for the same account. A player
task first resolves that player's enabled accounts, rejects the whole request if
any account is busy, then creates one aggregate task plus one child task per
account. Accounts are visited sequentially; a failed account is recorded and
the next one still runs, and the aggregate `importedGames` is the sum of child
reports.

Legacy `db_online_games_sync` / `db_online_player_sync` still return their full
reports: they start a task, await its terminal status, and then return the
report or error. Closing a view drops only its event subscription; it never
cancels the task. The browser bridge calls the same blocking bodies and falls
back to the cancel registry when no task is registered.

### 18.3 Startup recovery

A `running` row is evidence of a process that died mid-run: its worker thread is
gone and cannot resume by itself. `sync::recover_running` runs on open and only
resets `sync_status` to `idle` plus `updated_at`. Cursors, counters, oldest
boundaries and backfill progress are left exactly as the last committed batch
wrote them. No task is synthesised: the next explicit run resumes from the DB.

### 18.4 Tests

`sync/tasks.rs` covers unique ids, mode-independent duplicate prevention,
pollable status/list, explicit cancellation and waiter notification, player
children and imported totals, `cancel_all`, checkpoint preservation on cancel,
and the fact that a rejected backfill request does not rewrite an account's
checkpoint. `sync/background.rs` covers dedicated-thread execution.

## 19. Persistent global progress (done)

`src/syncProgress.ts` mounts one compact indicator on the app shell in
`src/main.ts`, so it survives navigation between players, games and settings.
It listens to `online://sync-task`, coalesces bursts with a trailing refresh,
and polls `listTasks()` as a fallback when an event was missed. It renders only
its own subtree; no accounts or collection view is rebuilt on progress.

The compact row shows counts and the current stage — never a percentage. The
detail panel opened from it lists each account task with its stage, counters,
error and an explicit cancel button. Closing the panel only removes the event
subscription. `src/app.css` contains the `.sync-progress*` styles.

Tests in `tests/syncProgress.test.ts` verify the persistent indicator, the
on-demand panel, coalescing of many events, and that completed tasks no longer
offer cancellation.

## 20. Configurable initial history limits (done)

### 20.1 Schema and DTOs

V8 is additive and migration-safe:

- `online_accounts.initial_historical_limit` defaults to `10000`; `-1` means
  all games.
- `online_account_sync_state` gains `initial_limit_complete`,
  `initial_limit_progress`, `oldest_game_timestamp`, `oldest_provider_cursor`,
  `oldest_backfill_complete`, `backfill_active`, `backfill_target` and
  `backfill_progress`.

An upgrade from V7 creates `chess.db.backup-v7` through the existing backup
mechanism. `v7_database_migrates_to_v8_without_replaying_checkpoints` opens a
real file copy, migrates it, and proves that players, games, archive
validators, cursors, errors and counters survive while the new columns start
empty.

### 20.2 Configuration is not an import

Recommended presets are 1,000 / 5,000 / **10,000 (default)** / 25,000 / All.
The frontend also accepts a validated positive custom integer. Backend
`validate_history_limit` rejects `0`, negative values other than `-1`, and
non-integers at the command boundary. `updateAccount` writes only the account
row. The regression test
`changing_the_initial_limit_never_touches_games_or_checkpoints` compares the
whole checkpoint before and after the change, including both progress
counters, both cursors, status, error, game count and imported rows.

`initial_limit_complete` means "configured limit reached **or** whole history
scanned"; `initial_import_complete` keeps its original whole-history meaning.
A bounded run therefore looks `partial` to the legacy report while the new
state can be `initialLimitComplete: true`.

### 20.3 Bounded newest-first normal sync

`plan_normal` and `plan_archives_normal` walk newest-first until the configured
budget is consumed. The oldest game (and, for Chess.com, month) actually
committed becomes the boundary for a later backfill. Implicit bounds from the
checkpoint are used only for the initial scan; explicit caller bounds still win
and immediately fall back to the legacy planner. Reaching the budget finishes
cleanly as `completed`, not as a user cancellation.

## 21. Independent historical backfill (done)

### 21.1 Separate action and checkpoint

"Import older games" is a separate per-account action with presets 1,000 /
5,000 / 10,000 / All remaining. It calls `db_online_sync_start_backfill`, which
validates the target, checks the account guard, calls `prepare_backfill`, then
reuses the normal account-task guard. Normal sync, backfill and player-level
runs can never overlap for one account.

`prepare_backfill` resumes an interrupted backfill with the same target and
starts a fresh budget for a different target. It never touches the newest-game
cursor, the initial limit progress or imported games. `plan_backfill` and
`plan_archives_backfill` walk newest-first with `until` set to the oldest
committed boundary, so each successive backfill moves further backwards.

### 21.2 Committed-only advancement

`PageCheckpoint` now carries `mode`, `direction`, `scanned_games`,
`oldest_played_at` and `history_complete`. `store_batch` increments only the
mode-specific counters after `import_games` commits, and writes only that
mode's provider cursor. A failed store leaves the checkpoint untouched. A
Chess.com budget that stops inside a month keeps the same month cursor, so the
next run re-reads it; duplicates are absorbed by
`UNIQUE (source_platform, external_game_id)`.

### 21.3 Mode in reports and UI

`OnlineGamesSyncInput.mode` / `backfillLimit`, `OnlineBackfillInput`, task
statuses/receipts and `OnlineGamesSyncReport.mode` / `backfillLimit` make the
two operations distinguishable end-to-end. Player-level runs are always
`normal`. The account row shows scanned history/backfill counts in its meta
line, and the sync report dialog explains when the initial limit is complete
but older games remain.

### 21.4 Tests

- Lichess: planner tests for bounded normal/backfill budgets and run tests
  through `drive_stream_events` with the real importer and database.
- Chess.com: planner tests for month boundaries and run tests through
  `run_archive_queue`, including a backfill that scans an overlap month and
  imports genuinely older games.
- Importer: independent checkpoint advancement and failed-store rollback.
- DB: `prepare_backfill` resume/restart semantics and non-destructive startup
  recovery.
- Tasks: mode-independent duplicate guard, account-keyed cancellation, and no
  side effects when a backfill request is rejected.
- TypeScript: the API command surface, limit persistence/validation and the
  "Import older games" control.

## 22. Final verification and completion report

### 22.1 Verification performed

| Check | Result |
| --- | --- |
| `cargo fmt --check` | clean |
| `cargo check --all-targets` | clean, no warnings |
| `cargo test` | **279 passed, 0 failed, 6 ignored** |
| `pnpm typecheck` | clean |
| `pnpm test` | **470 passed, 0 failed** |
| `git diff --check` | clean |

The six ignored Rust tests are the live Lichess/Chess.com round trips, the two
bounded live metrics checks, the external-migration fixture test and the
100,000-game offline stress test. The stress test was run separately and
reported 100,000 received / inserted, 403 progress events for 200 batches, 100
retained ids and 7.57 s; the 1,000- and 10,000-game offline cases reported 7 /
58.86 ms and 43 / 623.30 ms events/time respectively.

### 22.2 Files changed for this work

**Backend:** `src-tauri/src/db/migrate.rs`, `db/types.rs`, `db/sync.rs`,
`db/online_accounts.rs`, `db/mod.rs`; `src-tauri/src/sync/service.rs`,
`sync/importer.rs`, `sync/tasks.rs`, `sync/background.rs`; `src-tauri/src/main.rs`,
`src-tauri/src/web.rs`, `src-tauri/src/handle.rs`.

**Frontend:** `src/onlineDb.ts`, `src/onlineAccountsView.ts`,
`src/syncProgress.ts`, `src/main.ts`, `src/app.css`.

**Tests:** inline Rust tests in the modules above, plus `tests/onlineDb.test.ts`,
`tests/onlineAccountsView.test.ts`, `tests/syncProgress.test.ts`,
`tests/playersView.test.ts`. **Docs:** this file. No commit, push, review or
merge was performed.

### 22.3 Known limitations

- Task state is in memory. Terminal tasks remain pollable for 50 tasks, but a
  process restart only resumes from the persistent DB checkpoint; it does not
  recreate the old task id.
- Live GUI verification under WSLg/GTK was unavailable, so the original GDK
  broken-pipe termination was not reproduced. The structural causes (blocking
  commands, unbounded diagnostics, large transactions and per-event DOM
  rebuilds) were removed and covered by offline tests.
- Live network tests remain ignored; they need real accounts and connectivity.
- A Chess.com month is indivisible. When a budget stops mid-month, the next
  backfill re-reads that month; the repeated games are counted as duplicates.
- Player-level "Sync Player" remains normal-only. Historical backfill is an
  explicit per-account action by design.
- `-1` (All / All remaining) intentionally has no game budget; very large
  histories are still bounded only by the provider and the existing safety
  valves (`maxPages`, `maxMonths`).

### 22.4 Remaining work outside this scope

- Optional follow-up: a GUI-driven smoke test on a real desktop session to
  confirm the GDK display teardown path observed by the reporter.
- Optional follow-up: run the ignored live benchmarks against real Lichess and
  Chess.com accounts, and the external migration fixture test against a DB
  copy.
- No collection, player-detail or general UI redesign was attempted; those
  remain explicitly out of scope.

## 23. Lichess streaming response failure (done)

### 23.1 Diagnosis

The report `cannot read the response body: error decoding response body` came
from `sync/http.rs`, where `AsyncHttpClient::get_stream()` mapped every
`bytes_stream()` error to a plain string. Reqwest 0.13 maps all body-stream
errors to `ErrorKind::Decode` in `bytes_stream()`, so the text hid the actual
source. Reqwest's `Client::timeout` is a **total** deadline covering the whole
body stream; the client set it to 300 seconds. A long Lichess export that was
still streaming after five minutes was therefore terminated mid-body and
surfaced as a misleading decode error. The old mapping also discarded
`is_timeout`, `is_connect`, `is_body`, `is_decode`, the source chain, HTTP
status and response headers.

Flow tracing confirmed the error is raised before frame/line parsing, DB
writes or checkpoint advancement. Batches already stored through
`importer::store_batch()` remain committed and their cursor stays intact.

The previous streaming path used PGN (`Accept: application/x-chess-pgn`);
NDJSON was only used by the buffered preview adapter. The stream now uses the
stated NDJSON contract: export URLs include `pgnInJson=true`, the Accept header
is `application/x-ndjson`, and an incremental `NdjsonLineReader` emits complete
lines from arbitrary byte chunks.

### 23.2 Fix

- `src-tauri/src/sync/http.rs`: replaced the client-level total timeout with a
  300-second **per-read** timeout; connect timeout stays at 10 seconds. The
  buffered `get_body()` path keeps a per-request 300-second total deadline
  because archives are small. Added `HttpBodyFailure`, preserving
  classification flags, the full Reqwest source chain, HTTP status,
  `Content-Type`, `Content-Encoding` and `Content-Length`. No credentials or
  account names are included.
- `src-tauri/src/sync/stream.rs`: added `NdjsonLineReader` and
  `consume_lichess_ndjson_stream_channel`. Lines survive arbitrary chunk splits,
  CRLF, empty lines and a final line without a newline. Malformed lines and
  intentional skips are counted separately. Body errors include bytes received,
  complete lines, games parsed/rejected/skipped and response metadata.
- `src-tauri/src/sync/lichess.rs`: added `parse_game_json` for one-line
  conversion, kept line-numbered buffered errors, and added `pgnInJson=true` to
  export URLs.
- `src-tauri/src/sync/service.rs`: the Lichess stream uses NDJSON, and terminal
  failure messages name the last successfully committed game ID. Committed
  pages and both checkpoint families are otherwise unchanged.

No HTTP protocol switch, compression feature, automatic retry, schema change,
checkpoint reset or game deletion was introduced. Chess.com's bounded archive
queue still uses `get_body()` on the same client and passed the full suite.

### 23.3 Tests and verification

New mock-stream coverage includes one-byte NDJSON splits, multiple lines in one
chunk, final line without a newline, empty lines, malformed lines counted
without losing valid games, body failure after committed chunks, timeout versus
connection-reset classification, HTTP 429/5xx classification, and a service-level
failure that preserves the committed cursor/games and names the last committed
game. Existing interrupted-stream, replay and duplicate tests still cover safe
resume.

Final verification: `cargo fmt --check`, `cargo check --all-targets`,
`cargo test` (**279 passed, 0 failed, 6 ignored**), `pnpm typecheck`,
`pnpm test` (470 passed) and `git diff --check` all passed. Live Lichess
reproduction remains an ignored manual test; the timeout classification is
verified through structured mock failures rather than a live five-minute run.

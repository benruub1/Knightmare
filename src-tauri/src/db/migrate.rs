// Schema migrations, versioned with `PRAGMA user_version`.
//
// Migrations are plain SQL batches applied in order; each runs inside a
// transaction together with the version bump, so a failure leaves the
// database untouched at its previous version. Before any migration touches an
// existing (version >= 1) database, the main file is checkpointed and copied
// to `chess.db.backup-v{N}` so a failed upgrade can be rolled back by hand.

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use super::now_ms;

const V1: &str = r#"
CREATE TABLE folders (
  id         TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  name       TEXT NOT NULL,
  parent_id  TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX folders_parent_idx ON folders(parent_id);

CREATE TABLE players (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  name        TEXT NOT NULL,
  name_norm   TEXT NOT NULL,
  notes       TEXT,
  created_at  INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);
CREATE INDEX players_norm_idx ON players(name_norm);

CREATE TABLE game_collections (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  name        TEXT NOT NULL,
  description TEXT,
  folder_id   TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  created_at  INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);
CREATE INDEX collections_folder_idx ON game_collections(folder_id);

CREATE TABLE games (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  collection_id TEXT REFERENCES game_collections(id) ON DELETE CASCADE,
  white_id      TEXT REFERENCES players(id) ON DELETE SET NULL,
  black_id      TEXT REFERENCES players(id) ON DELETE SET NULL,
  white_name    TEXT,
  black_name    TEXT,
  result        TEXT NOT NULL DEFAULT '*',
  date          TEXT,
  event         TEXT,
  site          TEXT,
  round         TEXT,
  pgn           TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  modified_at   INTEGER NOT NULL
);
CREATE INDEX games_collection_idx ON games(collection_id);
CREATE INDEX games_white_idx ON games(white_id);
CREATE INDEX games_black_idx ON games(black_id);
CREATE INDEX games_date_idx ON games(date);
CREATE INDEX games_event_idx ON games(event);

CREATE TABLE positions (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  name        TEXT,
  fen         TEXT NOT NULL CHECK (length(fen) > 0),
  stm         TEXT GENERATED ALWAYS AS (substr(fen, instr(fen, ' ') + 1, 1)) VIRTUAL,
  description TEXT,
  difficulty  INTEGER CHECK (difficulty IS NULL OR (difficulty BETWEEN 1 AND 5)),
  folder_id   TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  tree_pgn    TEXT,
  created_at  INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);
CREATE INDEX positions_folder_idx ON positions(folder_id);
CREATE INDEX positions_stm_idx ON positions(stm);
CREATE INDEX positions_name_idx ON positions(name);

CREATE TABLE studies (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  title       TEXT NOT NULL,
  description TEXT,
  type        TEXT NOT NULL DEFAULT 'general' CHECK (type IN ('opening', 'endgame', 'general')),
  folder_id   TEXT REFERENCES folders(id) ON DELETE RESTRICT,
  created_at  INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);
CREATE INDEX studies_folder_idx ON studies(folder_id);

CREATE TABLE study_positions (
  study_id    TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  position_id TEXT NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  sort_order  INTEGER NOT NULL,
  PRIMARY KEY (study_id, position_id)
);
CREATE INDEX study_positions_order_idx ON study_positions(study_id, sort_order);

CREATE TABLE tags (
  id          TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  name        TEXT NOT NULL,
  name_norm   TEXT NOT NULL UNIQUE,
  created_at  INTEGER NOT NULL,
  modified_at INTEGER NOT NULL
);

CREATE TABLE position_tags (
  position_id TEXT NOT NULL REFERENCES positions(id) ON DELETE CASCADE,
  tag_id      TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (position_id, tag_id)
);
CREATE INDEX position_tags_tag_idx ON position_tags(tag_id);

CREATE TABLE study_tags (
  study_id TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  tag_id   TEXT NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (study_id, tag_id)
);
CREATE INDEX study_tags_tag_idx ON study_tags(tag_id);
"#;

/// Milestone 4: PGN import columns on `games`. Purely additive — existing
/// rows keep NULLs (no import path existed before this version, so nothing
/// real is backfilled) and every pre-V2 query keeps working. `content_hash`
/// identifies imported game content for duplicate detection; the partial
/// unique index is the safety net behind the import service's explicit
/// lookup (import-anyway inserts store NULL so deliberate copies never
/// collide).
const V2: &str = r#"
ALTER TABLE games ADD COLUMN eco TEXT;
ALTER TABLE games ADD COLUMN opening TEXT;
ALTER TABLE games ADD COLUMN imported_at INTEGER;
ALTER TABLE games ADD COLUMN source TEXT;
ALTER TABLE games ADD COLUMN content_hash TEXT;
CREATE UNIQUE INDEX games_content_hash_idx ON games(content_hash) WHERE content_hash IS NOT NULL;
"#;

/// Milestone 7: studies become self-contained. The old `study_positions`
/// table was a join table over `positions` (the "chapter" model); the new
/// table owns each starting position's FEN and complete move tree, while an
/// optional `saved_position_id` keeps provenance/reuse without duplicating
/// the saved-position row. Existing memberships are migrated by snapshotting
/// the linked position, then the old table is replaced. `ON DELETE SET NULL`
/// means deleting a saved position never deletes study content, and deleting
/// a study cascades only its own positions.
const V3: &str = r#"
CREATE TABLE study_positions_v3 (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  study_id          TEXT NOT NULL REFERENCES studies(id) ON DELETE CASCADE,
  saved_position_id TEXT REFERENCES positions(id) ON DELETE SET NULL,
  name              TEXT,
  description       TEXT,
  fen               TEXT NOT NULL CHECK (length(fen) > 0),
  tree_pgn          TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  modified_at       INTEGER NOT NULL
);
INSERT INTO study_positions_v3
  (study_id, saved_position_id, name, description, fen, tree_pgn,
   sort_order, created_at, modified_at)
SELECT sp.study_id, p.id, p.name, p.description, p.fen, p.tree_pgn,
       sp.sort_order, p.created_at, p.modified_at
FROM study_positions sp JOIN positions p ON p.id = sp.position_id;
DROP TABLE study_positions;
ALTER TABLE study_positions_v3 RENAME TO study_positions;
CREATE INDEX study_positions_study_idx ON study_positions(study_id, sort_order);
CREATE INDEX study_positions_saved_idx ON study_positions(saved_position_id);
"#;

/// Milestone 11: library folders are scoped per page. Positions only expose
/// Puzzles/custom folders plus the virtual Other bucket (folder_id NULL);
/// studies expose Openings/Endgames/custom plus Other. Move anything sitting
/// in a now-hidden default folder into Other so it never disappears.
const V4: &str = r#"
UPDATE positions SET folder_id = NULL
WHERE folder_id IN ('default:games', 'default:openings', 'default:endgames', 'default:positions');
UPDATE studies SET folder_id = NULL
WHERE folder_id IN ('default:games', 'default:positions', 'default:puzzles');
"#;

/// Milestone 4: engine-profile registry plus persistent, per-profile analysis
/// datasets, position aggregates, and append-only evaluation checkpoints.
///
/// Deliberately separate from `games`: one game may have many independent
/// datasets (Stockfish, Lc0, custom), and no engine ever overwrites another
/// engine's evaluations. A dataset is the ownership boundary for every
/// evaluation; checkpoints retain search history instead of rewriting one row.
/// Games cascade to datasets, evaluations, and checkpoints. Profiles are
/// retained as provenance (`ON DELETE RESTRICT`) so historical evaluations
/// cannot lose their engine identity.
const V5: &str = r#"
CREATE TABLE engine_profiles (
  id                  TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  engine_id           TEXT NOT NULL CHECK (length(trim(engine_id)) > 0),
  engine_name         TEXT NOT NULL CHECK (length(trim(engine_name)) > 0),
  engine_version      TEXT,
  engine_type         TEXT NOT NULL CHECK (engine_type IN ('stockfish', 'lc0', 'custom')),
  executable_ref      TEXT NOT NULL CHECK (length(trim(executable_ref)) > 0),
  backend             TEXT,
  network_identity    TEXT,
  network_path        TEXT,
  options_json        TEXT NOT NULL DEFAULT '{}',
  fingerprint         TEXT NOT NULL UNIQUE CHECK (length(fingerprint) = 64),
  metadata_json       TEXT NOT NULL DEFAULT '{}',
  availability_status TEXT NOT NULL DEFAULT 'unknown'
                      CHECK (availability_status IN
                        ('unknown', 'available', 'missing-executable', 'missing-network',
                         'version-mismatch', 'configuration-mismatch', 'unavailable')),
  availability_detail TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX engine_profiles_engine_idx ON engine_profiles(engine_id);
CREATE INDEX engine_profiles_availability_idx ON engine_profiles(availability_status);

CREATE TABLE analysis_datasets (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id           TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  engine_profile_id TEXT NOT NULL REFERENCES engine_profiles(id) ON DELETE RESTRICT,
  label             TEXT,
  policy_name       TEXT NOT NULL,
  policy_json       TEXT NOT NULL,
  requested_depth   INTEGER CHECK (requested_depth IS NULL OR requested_depth >= 0),
  requested_time_ms INTEGER CHECK (requested_time_ms IS NULL OR requested_time_ms >= 0),
  requested_nodes   INTEGER CHECK (requested_nodes IS NULL OR requested_nodes >= 0),
  min_depth         INTEGER CHECK (min_depth IS NULL OR min_depth >= 0),
  configuration_key TEXT NOT NULL,
  dedupe_key        TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'not-started'
                    CHECK (status IN
                      ('not-started', 'queued', 'running', 'partially-analysed',
                       'completed', 'cancelled', 'failed', 'stale')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  completed_at      INTEGER,
  UNIQUE (game_id, engine_profile_id, dedupe_key)
);
CREATE INDEX analysis_datasets_game_idx ON analysis_datasets(game_id, created_at DESC);
CREATE INDEX analysis_datasets_profile_idx ON analysis_datasets(engine_profile_id, created_at DESC);
CREATE INDEX analysis_datasets_incomplete_idx ON analysis_datasets(status)
  WHERE status IN ('not-started', 'queued', 'running', 'partially-analysed', 'stale');

CREATE TABLE position_evaluations (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id           TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  analysis_id       TEXT NOT NULL REFERENCES analysis_datasets(id) ON DELETE CASCADE,
  engine_profile_id TEXT NOT NULL REFERENCES engine_profiles(id) ON DELETE RESTRICT,
  position_key      TEXT NOT NULL CHECK (length(trim(position_key)) > 0),
  fen               TEXT NOT NULL CHECK (length(trim(fen)) > 0),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (analysis_id, position_key)
);
CREATE INDEX position_evaluations_analysis_idx
  ON position_evaluations(analysis_id, position_key);
CREATE INDEX position_evaluations_profile_idx
  ON position_evaluations(engine_profile_id, position_key);

CREATE TABLE evaluation_checkpoints (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  analysis_id       TEXT NOT NULL REFERENCES analysis_datasets(id) ON DELETE CASCADE,
  evaluation_id     TEXT NOT NULL REFERENCES position_evaluations(id) ON DELETE CASCADE,
  game_id           TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  engine_profile_id TEXT NOT NULL REFERENCES engine_profiles(id) ON DELETE RESTRICT,
  position_key      TEXT NOT NULL CHECK (length(trim(position_key)) > 0),
  score_type        TEXT NOT NULL CHECK (score_type IN ('cp', 'mate')),
  cp                INTEGER,
  mate              INTEGER,
  perspective       TEXT NOT NULL DEFAULT 'white' CHECK (perspective = 'white'),
  depth             INTEGER NOT NULL CHECK (depth >= 0),
  sel_depth         INTEGER CHECK (sel_depth IS NULL OR sel_depth >= 0),
  nodes             INTEGER CHECK (nodes IS NULL OR nodes >= 0),
  time_ms           INTEGER CHECK (time_ms IS NULL OR time_ms >= 0),
  multipv           INTEGER NOT NULL DEFAULT 1 CHECK (multipv >= 1),
  pv_json           TEXT NOT NULL DEFAULT '[]',
  search_completed  INTEGER NOT NULL DEFAULT 0 CHECK (search_completed IN (0, 1)),
  acceptance        TEXT NOT NULL
                    CHECK (acceptance IN
                      ('accepted', 'below-target', 'interrupted', 'rejected', 'superseded')),
  acceptance_reason TEXT,
  is_latest         INTEGER NOT NULL DEFAULT 0 CHECK (is_latest IN (0, 1)),
  is_accepted       INTEGER NOT NULL DEFAULT 0 CHECK (is_accepted IN (0, 1)),
  created_at        INTEGER NOT NULL,
  CHECK (
    (score_type = 'cp' AND cp IS NOT NULL AND mate IS NULL) OR
    (score_type = 'mate' AND mate IS NOT NULL AND cp IS NULL)
  )
);
CREATE INDEX evaluation_checkpoints_history_idx
  ON evaluation_checkpoints(analysis_id, position_key, created_at DESC);
CREATE INDEX evaluation_checkpoints_profile_idx
  ON evaluation_checkpoints(engine_profile_id, position_key, created_at DESC);
CREATE INDEX evaluation_checkpoints_acceptance_idx
  ON evaluation_checkpoints(analysis_id, acceptance, created_at DESC);
CREATE UNIQUE INDEX evaluation_checkpoints_one_latest_idx
  ON evaluation_checkpoints(evaluation_id) WHERE is_latest = 1;
CREATE UNIQUE INDEX evaluation_checkpoints_one_accepted_idx
  ON evaluation_checkpoints(evaluation_id) WHERE is_accepted = 1;
"#;

/// Milestone 2 (online accounts): the account records themselves, a
/// per-account synchronisation checkpoint, and the provenance of imported
/// games.
///
/// Purely additive. `online_accounts` holds the online identities linked to
/// existing players — an account is never a player, and one online identity
/// may only be linked once (unique per platform + username, and per platform
/// + stable provider id when one is known). Deleting a player removes their
/// accounts (CASCADE) but not the games those accounts imported.
///
/// `games` gains three nullable columns. Existing manually added games keep
/// working untouched: their provenance stays NULL and no unique constraint
/// applies to them. The partial unique index on
/// `(source_platform, external_game_id)` is the authority for "this online
/// game is already imported" — it ignores rows without an external id, so
/// manual games never collide, and it catches the same game arriving through
/// two different players' accounts.
const V6: &str = r#"
CREATE TABLE online_accounts (
  id               TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  player_id        TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  platform         TEXT NOT NULL CHECK (platform IN ('lichess', 'chesscom')),
  username         TEXT NOT NULL,
  username_norm    TEXT NOT NULL,
  platform_user_id TEXT,
  enabled          INTEGER NOT NULL DEFAULT 1,
  created_at       INTEGER NOT NULL,
  modified_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX online_accounts_identity_idx
  ON online_accounts(platform, platform_user_id) WHERE platform_user_id IS NOT NULL;
CREATE UNIQUE INDEX online_accounts_username_idx
  ON online_accounts(platform, username_norm);
CREATE INDEX online_accounts_player_idx ON online_accounts(player_id);

CREATE TABLE online_account_sync_state (
  online_account_id       TEXT PRIMARY KEY REFERENCES online_accounts(id) ON DELETE CASCADE,
  last_successful_sync    INTEGER,
  latest_game_timestamp   INTEGER,
  provider_cursor         TEXT,
  initial_import_complete INTEGER NOT NULL DEFAULT 0,
  sync_status             TEXT NOT NULL DEFAULT 'idle'
                         CHECK (sync_status IN ('idle', 'running', 'complete', 'partial', 'error')),
  last_error              TEXT,
  games_imported          INTEGER NOT NULL DEFAULT 0,
  updated_at              INTEGER NOT NULL
);

ALTER TABLE games ADD COLUMN source_platform TEXT
  CHECK (source_platform IS NULL OR source_platform IN ('lichess', 'chesscom'));
ALTER TABLE games ADD COLUMN external_game_id TEXT;
ALTER TABLE games ADD COLUMN imported_via_account_id TEXT DEFAULT NULL
  REFERENCES online_accounts(id) ON DELETE SET NULL;
CREATE UNIQUE INDEX games_source_external_idx
  ON games(source_platform, external_game_id) WHERE external_game_id IS NOT NULL;
CREATE INDEX games_imported_account_idx ON games(imported_via_account_id);
CREATE INDEX games_source_platform_idx ON games(source_platform);
"#;

/// Milestone 7 (Chess.com): conditional-request validators for monthly
/// archives.
///
/// Chess.com serves a player's history as one JSON document per month. The
/// `ETag`/`Last-Modified` pair of the last successful fetch is kept per
/// account and month, so an incremental run can ask `If-None-Match` and get a
/// cheap `304 Not Modified` for an unchanged overlap month. The table only
/// caches validators, never game bodies: a month whose validators match has
/// already been imported and its cursor has advanced. Rows disappear with the
/// account.
const V7: &str = r#"
CREATE TABLE online_archive_cache (
  online_account_id TEXT NOT NULL REFERENCES online_accounts(id) ON DELETE CASCADE,
  month             TEXT NOT NULL,
  etag              TEXT,
  last_modified     TEXT,
  updated_at        INTEGER NOT NULL,
  PRIMARY KEY (online_account_id, month)
);
"#;

/// Milestone 8 (bounded history + independent backfill): per-account history
/// limits and a second, independent checkpoint that walks towards the OLDEST
/// games.
///
/// Everything here is additive. Existing accounts get the recommended 10,000
/// game limit; their newest-game cursor, provider cursor, counters and game
/// rows are untouched. The new state columns are either defaulted or nullable,
/// so an interrupted V7 database upgrades without losing its place. The
/// oldest cursor is separate from `provider_cursor`: a normal sync may stop at
/// the configured limit while backfill continues toward the beginning of the
/// account's history, and the two must never overwrite each other.
const V8: &str = r#"
ALTER TABLE online_accounts
  ADD COLUMN initial_historical_limit INTEGER NOT NULL DEFAULT 10000
  CHECK (initial_historical_limit = -1 OR initial_historical_limit > 0);

ALTER TABLE online_account_sync_state
  ADD COLUMN initial_limit_complete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE online_account_sync_state
  ADD COLUMN initial_limit_progress INTEGER NOT NULL DEFAULT 0;
ALTER TABLE online_account_sync_state ADD COLUMN oldest_game_timestamp INTEGER;
ALTER TABLE online_account_sync_state ADD COLUMN oldest_provider_cursor TEXT;
ALTER TABLE online_account_sync_state
  ADD COLUMN oldest_backfill_complete INTEGER NOT NULL DEFAULT 0;
ALTER TABLE online_account_sync_state
  ADD COLUMN backfill_active INTEGER NOT NULL DEFAULT 0;
ALTER TABLE online_account_sync_state ADD COLUMN backfill_target INTEGER
  CHECK (backfill_target IS NULL OR backfill_target = -1 OR backfill_target > 0);
ALTER TABLE online_account_sync_state
  ADD COLUMN backfill_progress INTEGER NOT NULL DEFAULT 0;
"#;

/// Milestone 9: game provenance as a relationship rather than a single set of
/// nullable columns on `games`.
///
/// Strictly additive: existing games, collections, accounts and checkpoints
/// are not modified. One `game_sources` row is created for every existing game
/// so the virtual library hierarchy and safe account removal can be built on
/// a single source of truth. Online rows snapshot the provider id and username
/// so provenance survives account deletion. `games.collection_id` is left
/// unchanged; many-to-many collection membership is a later, independent
/// addition.
const V9: &str = r#"
CREATE TABLE game_sources (
  id                  TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id             TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  source_kind         TEXT NOT NULL
                      CHECK (source_kind IN ('internal', 'pgn', 'online')),
  provider            TEXT CHECK (provider IS NULL OR provider IN ('lichess', 'chesscom')),
  provider_game_id    TEXT,
  account_id          TEXT REFERENCES online_accounts(id) ON DELETE SET NULL,
  account_provider_id TEXT,
  account_username    TEXT,
  source_label        TEXT,
  created_at          INTEGER NOT NULL,
  modified_at         INTEGER NOT NULL
);
CREATE INDEX game_sources_game_idx ON game_sources(game_id);
CREATE INDEX game_sources_kind_idx ON game_sources(source_kind);
CREATE INDEX game_sources_provider_idx ON game_sources(provider, provider_game_id);
CREATE INDEX game_sources_account_idx ON game_sources(account_id);
CREATE INDEX game_sources_label_idx ON game_sources(source_label);
CREATE UNIQUE INDEX game_sources_unique_idx ON game_sources(
  game_id, source_kind,
  IFNULL(provider, ''), IFNULL(provider_game_id, ''),
  IFNULL(account_id, ''), IFNULL(account_provider_id, ''),
  IFNULL(account_username, ''), IFNULL(source_label, '')
);

INSERT INTO game_sources
  (game_id, source_kind, provider, provider_game_id, account_id,
   account_provider_id, account_username, source_label,
   created_at, modified_at)
SELECT
  g.id,
  CASE
    WHEN g.source_platform IS NOT NULL OR g.external_game_id IS NOT NULL THEN 'online'
    WHEN g.source IS NOT NULL AND TRIM(g.source) <> '' THEN 'pgn'
    ELSE 'internal'
  END,
  COALESCE(g.source_platform, a.platform,
    CASE WHEN g.source LIKE '%:%' THEN substr(g.source, 1, instr(g.source, ':') - 1) END),
  g.external_game_id,
  g.imported_via_account_id,
  a.platform_user_id,
  COALESCE(a.username,
    CASE WHEN g.source LIKE '%:%' THEN substr(g.source, instr(g.source, ':') + 1) END),
  g.source,
  g.created_at,
  g.modified_at
FROM games g
LEFT JOIN online_accounts a ON a.id = g.imported_via_account_id
WHERE NOT EXISTS (SELECT 1 FROM game_sources gs WHERE gs.game_id = g.id);
"#;

/// Milestone 12: game classification and hierarchical user collections.
///
/// Additive only. Classification is derived from existing online provenance
/// where it is known; everything else remains OTB until explicitly changed.
/// `game_collections.parent_id` adds self-hierarchy without touching the
/// shared `folders` tree used by positions/studies. Many-to-many membership is
/// stored separately and backfilled from the legacy `games.collection_id`,
/// which is kept for compatibility.
const V10: &str = r#"
ALTER TABLE games
  ADD COLUMN classification TEXT NOT NULL DEFAULT 'otb'
  CHECK (classification IN ('otb', 'online'));

UPDATE games
   SET classification = 'online'
 WHERE source_platform IS NOT NULL
    OR EXISTS (SELECT 1 FROM game_sources gs
                WHERE gs.game_id = games.id AND gs.source_kind = 'online');

CREATE INDEX games_classification_idx ON games(classification, source_platform);

ALTER TABLE game_collections
  ADD COLUMN parent_id TEXT REFERENCES game_collections(id) ON DELETE SET NULL;
CREATE INDEX game_collections_parent_idx ON game_collections(parent_id);

CREATE TABLE game_collection_games (
  game_id       TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  collection_id TEXT NOT NULL REFERENCES game_collections(id) ON DELETE CASCADE,
  added_at      INTEGER NOT NULL,
  PRIMARY KEY (game_id, collection_id)
);
CREATE INDEX game_collection_games_collection_idx
  ON game_collection_games(collection_id, game_id);

INSERT INTO game_collection_games (game_id, collection_id, added_at)
SELECT id, collection_id, created_at
  FROM games
 WHERE collection_id IS NOT NULL
   AND EXISTS (SELECT 1 FROM game_collections c WHERE c.id = games.collection_id);
"#;

/// Milestone 13: scoped user collections.
///
/// Additive only. A user collection can live under a virtual system location
/// (`otb`, online generally, or one provider) while keeping its own
/// `parent_id` hierarchy inside that scope. NULL scope means Custom.
const V11: &str = r#"
ALTER TABLE game_collections
  ADD COLUMN classification TEXT CHECK (classification IS NULL OR classification IN ('otb', 'online'));
ALTER TABLE game_collections
  ADD COLUMN provider TEXT CHECK (provider IS NULL OR provider IN ('lichess', 'chesscom'));
CREATE INDEX game_collections_scope_idx
  ON game_collections(classification, provider, parent_id);
"#;

/// Milestone 14: first-class providers.
///
/// Additive only. System providers are inserted with stable ids. Every game
/// receives a required provider; ambiguous legacy games are assigned to an
/// explicit fallback provider instead of being guessed. `classification` is
/// retained as a denormalized mirror for existing queries.
const V12: &str = r#"
CREATE TABLE providers (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('otb', 'online')),
  is_system     INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX providers_classification_idx ON providers(classification, name);

INSERT INTO providers (id, name, classification, is_system, created_at, updated_at) VALUES
  ('provider-system-otb', 'Unsorted OTB', 'otb', 1, 1, 1),
  ('provider-system-lichess', 'Lichess', 'online', 1, 1, 1),
  ('provider-system-chesscom', 'Chess.com', 'online', 1, 1, 1),
  ('provider-system-online-other', 'Other platforms', 'online', 1, 1, 1);

ALTER TABLE games
  ADD COLUMN provider_id TEXT NOT NULL DEFAULT 'provider-system-otb';

-- SQLite cannot add a REFERENCES column with a non-NULL default. Enforce the
-- required relationship with triggers instead, keeping the migration additive.
CREATE TRIGGER games_provider_required_insert BEFORE INSERT ON games
WHEN NEW.provider_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM providers p WHERE p.id = NEW.provider_id)
BEGIN
  SELECT RAISE(ABORT, 'game must reference a valid provider');
END;
CREATE TRIGGER games_provider_required_update BEFORE UPDATE OF provider_id ON games
WHEN NEW.provider_id IS NULL
  OR NOT EXISTS (SELECT 1 FROM providers p WHERE p.id = NEW.provider_id)
BEGIN
  SELECT RAISE(ABORT, 'game must reference a valid provider');
END;

UPDATE games
   SET provider_id = 'provider-system-lichess',
       classification = 'online'
 WHERE source_platform = 'lichess';
UPDATE games
   SET provider_id = 'provider-system-chesscom',
       classification = 'online'
 WHERE source_platform = 'chesscom';
UPDATE games
   SET provider_id = 'provider-system-online-other',
       classification = 'online'
 WHERE classification = 'online' AND source_platform IS NULL;
UPDATE games
   SET classification = 'otb'
 WHERE provider_id = 'provider-system-otb';

CREATE INDEX games_provider_idx ON games(provider_id);

ALTER TABLE game_collections
  ADD COLUMN provider_id TEXT REFERENCES providers(id);
CREATE INDEX game_collections_provider_id_idx ON game_collections(provider_id);
"#;

/// Milestone 15: fixed system collections and exactly three system providers.
///
/// The two classification roots become persistent, renamable system
/// collections with immutable ids/classifications. The legacy fallback
/// providers are retired: OTB keeps its stable id but is renamed to "OTB
/// games", and games on "Other platforms" move to an existing user-created
/// online provider or to an explicitly created user-defined fallback.
const V13: &str = r#"
CREATE TABLE system_collections (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  classification TEXT NOT NULL UNIQUE CHECK (classification IN ('otb', 'online')),
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
INSERT INTO system_collections (id, name, classification, created_at, updated_at) VALUES
  ('system-collection-otb', 'OTB', 'otb', 1, 1),
  ('system-collection-online', 'Online', 'online', 1, 1);

-- Stable id, fixed classification; only the visible name changes.
UPDATE providers SET name = 'OTB games', updated_at = 1
 WHERE id = 'provider-system-otb';

-- Retire the generic online fallback. Prefer any existing user-created online
-- provider; create a user-defined one only when a destination is actually
-- needed.
INSERT INTO providers (id, name, classification, is_system, created_at, updated_at)
SELECT 'provider-user-other-online', 'Other online games', 'online', 0, 1, 1
 WHERE (
        EXISTS (SELECT 1 FROM games WHERE provider_id = 'provider-system-online-other')
        OR EXISTS (SELECT 1 FROM game_collections WHERE provider_id = 'provider-system-online-other')
       )
   AND NOT EXISTS (SELECT 1 FROM providers WHERE classification = 'online' AND is_system = 0);

UPDATE games
   SET provider_id = COALESCE(
        (SELECT p.id FROM providers p
          WHERE p.classification = 'online' AND p.is_system = 0
            AND p.id <> 'provider-user-other-online'
          ORDER BY p.created_at, p.id LIMIT 1),
        'provider-user-other-online')
 WHERE provider_id = 'provider-system-online-other';

UPDATE game_collections
   SET provider_id = COALESCE(
        (SELECT p.id FROM providers p
          WHERE p.classification = 'online' AND p.is_system = 0
            AND p.id <> 'provider-user-other-online'
          ORDER BY p.created_at, p.id LIMIT 1),
        'provider-user-other-online')
 WHERE provider_id = 'provider-system-online-other';

DELETE FROM providers WHERE id = 'provider-system-online-other';
"#;

/// Milestone 16: optional game metadata entered in the Save Game dialog.
///
/// Additive only. Ratings and game-level comments are nullable, so every
/// existing game stays valid and a missing rating is distinct from a rating of
/// zero. No existing column or association is touched.
const V14: &str = r#"
ALTER TABLE games ADD COLUMN white_elo INTEGER;
ALTER TABLE games ADD COLUMN black_elo INTEGER;
ALTER TABLE games ADD COLUMN comments TEXT;
"#;

/// Milestone 17: user-managed external UCI engines.
///
/// A configuration is a display name plus an absolute executable path. The
/// executable is never copied into the database or the installation. The
/// detected identification is cached for display and for the name+version
/// uniqueness rule; `version_key` is the normalized comparison value and is
/// `unknown` when no reliable version could be detected. The unique index is
/// the backend enforcement behind the explicit duplicate check.
const V15: &str = r#"
CREATE TABLE engines (
  id              TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  display_name    TEXT NOT NULL CHECK (length(trim(display_name)) > 0),
  name_norm       TEXT NOT NULL CHECK (length(trim(name_norm)) > 0),
  executable_path TEXT NOT NULL CHECK (length(trim(executable_path)) > 0),
  detected_name   TEXT,
  detected_version TEXT,
  detected_author TEXT,
  version_key     TEXT NOT NULL CHECK (length(trim(version_key)) > 0),
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE UNIQUE INDEX engines_name_version_idx ON engines(name_norm, version_key);
"#;

/// Schema v16: occurrence-based analysis persistence.
///
/// Strictly additive. The legacy position-keyed tables remain untouched and
/// every existing dataset is marked `legacy`, so old analyses stay readable
/// without pretending their position keys are occurrence identities.
///
/// A game revision is the exact pair (starting FEN, ordered main-line UCI
/// moves). Analyses point at one revision; evaluations are keyed by
/// `(analysis_id, ply)`. `fen` and `position_key` remain diagnostic columns
/// only, and no transposition or board-position reuse is implied.
const V16: &str = r#"
CREATE TABLE game_revisions (
  id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id      TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  revision_key TEXT NOT NULL CHECK (length(revision_key) = 64),
  start_fen    TEXT NOT NULL CHECK (length(trim(start_fen)) > 0),
  mainline_json TEXT NOT NULL CHECK (length(trim(mainline_json)) > 0),
  created_at   INTEGER NOT NULL,
  UNIQUE (game_id, revision_key)
);
CREATE INDEX game_revisions_game_idx ON game_revisions(game_id, created_at DESC);

CREATE TABLE analysis_positions (
  id           TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  analysis_id  TEXT NOT NULL REFERENCES analysis_datasets(id) ON DELETE CASCADE,
  game_id      TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  ply          INTEGER NOT NULL CHECK (ply >= 0),
  fen          TEXT NOT NULL CHECK (length(trim(fen)) > 0),
  position_key TEXT NOT NULL CHECK (length(trim(position_key)) > 0),
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  UNIQUE (analysis_id, ply)
);
CREATE INDEX analysis_positions_analysis_idx ON analysis_positions(analysis_id, ply);
CREATE INDEX analysis_positions_game_idx ON analysis_positions(game_id, ply);

CREATE TABLE analysis_evaluation_checkpoints (
  id                TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  analysis_id       TEXT NOT NULL REFERENCES analysis_datasets(id) ON DELETE CASCADE,
  position_id       TEXT NOT NULL REFERENCES analysis_positions(id) ON DELETE CASCADE,
  game_id           TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  engine_profile_id TEXT NOT NULL REFERENCES engine_profiles(id) ON DELETE RESTRICT,
  ply               INTEGER NOT NULL CHECK (ply >= 0),
  fen               TEXT NOT NULL CHECK (length(trim(fen)) > 0),
  position_key      TEXT NOT NULL CHECK (length(trim(position_key)) > 0),
  score_type        TEXT NOT NULL CHECK (score_type IN ('cp', 'mate')),
  cp                INTEGER,
  mate              INTEGER,
  perspective       TEXT NOT NULL DEFAULT 'white' CHECK (perspective = 'white'),
  depth             INTEGER NOT NULL CHECK (depth >= 0),
  sel_depth         INTEGER CHECK (sel_depth IS NULL OR sel_depth >= 0),
  nodes             INTEGER CHECK (nodes IS NULL OR nodes >= 0),
  time_ms           INTEGER CHECK (time_ms IS NULL OR time_ms >= 0),
  multipv           INTEGER NOT NULL DEFAULT 1 CHECK (multipv >= 1),
  bestmove          TEXT,
  pv_json           TEXT NOT NULL DEFAULT '[]',
  search_completed  INTEGER NOT NULL DEFAULT 0 CHECK (search_completed IN (0, 1)),
  acceptance        TEXT NOT NULL
                    CHECK (acceptance IN
                      ('accepted', 'below-target', 'interrupted', 'rejected', 'superseded')),
  acceptance_reason TEXT,
  reused_from_checkpoint_id TEXT,
  is_latest         INTEGER NOT NULL DEFAULT 0 CHECK (is_latest IN (0, 1)),
  is_accepted       INTEGER NOT NULL DEFAULT 0 CHECK (is_accepted IN (0, 1)),
  created_at        INTEGER NOT NULL,
  CHECK (
    (score_type = 'cp' AND cp IS NOT NULL AND mate IS NULL) OR
    (score_type = 'mate' AND mate IS NOT NULL AND cp IS NULL)
  )
);
CREATE INDEX analysis_checkpoints_history_idx
  ON analysis_evaluation_checkpoints(analysis_id, ply, created_at DESC);
CREATE INDEX analysis_checkpoints_profile_idx
  ON analysis_evaluation_checkpoints(engine_profile_id, ply, created_at DESC);
CREATE UNIQUE INDEX analysis_checkpoints_one_latest_idx
  ON analysis_evaluation_checkpoints(position_id) WHERE is_latest = 1;
CREATE UNIQUE INDEX analysis_checkpoints_one_accepted_idx
  ON analysis_evaluation_checkpoints(position_id) WHERE is_accepted = 1;

ALTER TABLE analysis_datasets
  ADD COLUMN game_revision_id TEXT REFERENCES game_revisions(id) ON DELETE CASCADE;
ALTER TABLE analysis_datasets
  ADD COLUMN identity_model TEXT NOT NULL DEFAULT 'legacy'
  CHECK (identity_model IN ('legacy', 'occurrence'));
CREATE INDEX analysis_datasets_revision_idx
  ON analysis_datasets(game_revision_id, created_at DESC);
"#;

const V17: &str = r#"
ALTER TABLE games ADD COLUMN opening_ply INTEGER;
"#;

const V18: &str = r#"
ALTER TABLE players ADD COLUMN has_been_in_game INTEGER NOT NULL DEFAULT 0;

CREATE TABLE player_identities (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  player_id     TEXT NOT NULL REFERENCES players(id) ON DELETE CASCADE,
  identity_type TEXT NOT NULL CHECK (identity_type IN ('otb', 'alias')),
  name          TEXT NOT NULL,
  name_norm     TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  modified_at   INTEGER NOT NULL
);
CREATE INDEX player_identities_norm_idx ON player_identities(name_norm);
CREATE INDEX player_identities_player_idx ON player_identities(player_id);
-- Needed by the composite foreign key below: an identity can only be
-- attached to the participant of its own player.
CREATE UNIQUE INDEX player_identities_id_player_idx ON player_identities(id, player_id);

CREATE TABLE game_participants (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id       TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  color         TEXT NOT NULL CHECK (color IN ('white', 'black')),
  original_name TEXT NOT NULL,
  player_id     TEXT REFERENCES players(id) ON DELETE SET NULL,
  identity_id   TEXT REFERENCES player_identities(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  modified_at   INTEGER NOT NULL,
  UNIQUE (game_id, color),
  CHECK (identity_id IS NULL OR player_id IS NOT NULL),
  FOREIGN KEY (identity_id, player_id)
    REFERENCES player_identities(id, player_id)
);
CREATE INDEX game_participants_player_idx ON game_participants(player_id);
CREATE INDEX game_participants_game_idx ON game_participants(game_id);
CREATE INDEX game_participants_identity_idx ON game_participants(identity_id);
"#;

/// Backfill: every game keeps its two sides with the original names and the
/// existing player links; has_been_in_game records which players already
/// appeared in a game so only those can be pruned later.
const V19: &str = r#"
INSERT OR IGNORE INTO game_participants
  (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
SELECT id, 'white', IFNULL(white_name, ''), white_id, NULL,
       created_at, modified_at
  FROM games;
INSERT OR IGNORE INTO game_participants
  (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
SELECT id, 'black', IFNULL(black_name, ''), black_id, NULL,
       created_at, modified_at
  FROM games;
UPDATE players
   SET has_been_in_game = 1
 WHERE id IN (SELECT player_id FROM game_participants WHERE player_id IS NOT NULL);
"#;

/// Keep participants in step with the legacy mirror for every write path,
/// including raw inserts (online sync) and duplicate-owner linking.
const V20: &str = r#"
CREATE TRIGGER games_participants_after_insert
AFTER INSERT ON games
BEGIN
  INSERT OR IGNORE INTO game_participants
    (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
  VALUES (NEW.id, 'white', IFNULL(NEW.white_name, ''), NEW.white_id, NULL,
          NEW.created_at, NEW.modified_at);
  INSERT OR IGNORE INTO game_participants
    (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
  VALUES (NEW.id, 'black', IFNULL(NEW.black_name, ''), NEW.black_id, NULL,
          NEW.created_at, NEW.modified_at);
  UPDATE players SET has_been_in_game = 1
   WHERE id IN (NEW.white_id, NEW.black_id);
END;

-- No INSERT in this trigger: SQLite aborts an INSERT OR IGNORE that runs
-- inside a trigger fired by a foreign-key action. Creation is covered by the
-- insert trigger above and by the V19 backfill.
CREATE TRIGGER games_participants_after_update
AFTER UPDATE OF white_id, black_id, white_name, black_name ON games
BEGIN
  UPDATE game_participants
     SET identity_id = CASE WHEN player_id IS NEW.white_id THEN identity_id ELSE NULL END,
         player_id = NEW.white_id,
         original_name = IFNULL(NEW.white_name, ''),
         modified_at = NEW.modified_at
   WHERE game_id = NEW.id AND color = 'white';
  UPDATE game_participants
     SET identity_id = CASE WHEN player_id IS NEW.black_id THEN identity_id ELSE NULL END,
         player_id = NEW.black_id,
         original_name = IFNULL(NEW.black_name, ''),
         modified_at = NEW.modified_at
   WHERE game_id = NEW.id AND color = 'black';
  UPDATE players SET has_been_in_game = 1
   WHERE id IN (NEW.white_id, NEW.black_id);
END;

-- Heal games inserted between the V19 backfill and these triggers (online
-- imports and duplicates): every game keeps exactly its two sides.
INSERT OR IGNORE INTO game_participants
  (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
SELECT id, 'white', IFNULL(white_name, ''), white_id, NULL, created_at, modified_at
  FROM games;
INSERT OR IGNORE INTO game_participants
  (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
SELECT id, 'black', IFNULL(black_name, ''), black_id, NULL, created_at, modified_at
  FROM games;
UPDATE players SET has_been_in_game = 1
 WHERE id IN (SELECT player_id FROM game_participants WHERE player_id IS NOT NULL);
"#;

/// Stage 2 (game length): mainline ply count plus extraction tracking.
/// `ply_count` is NULL until extracted (NULL = unknown, 0 = a game with no
/// moves). `metadata_extracted_version` is the backfill completion marker:
/// 0 = legacy row never processed by the shared extractor; it is stamped
/// with `game_metadata::METADATA_EXTRACTED_VERSION` when extraction runs,
/// even when individual fields end up NULL (see `metadata_extraction_error`
/// for why). Additive only; existing rows keep NULL ply counts.
const V21: &str = r#"
ALTER TABLE games ADD COLUMN ply_count INTEGER;
ALTER TABLE games ADD COLUMN metadata_extracted_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE games ADD COLUMN metadata_extraction_error TEXT;
CREATE INDEX games_ply_count_idx ON games(ply_count);
CREATE INDEX games_metadata_version_idx ON games(metadata_extracted_version, id);
"#;

/// Stage 4 (time controls): structured metadata extracted from the PGN
/// `TimeControl` header. `time_control_raw` preserves the trimmed original;
/// `time_control_json` is the staged parse (`[]` for `-`/`?`, NULL when
/// missing or malformed); base/increment summarize the first stage.
/// Additive only; existing rows keep NULLs until backfill (Stage 7).
const V22: &str = r#"
ALTER TABLE games ADD COLUMN time_control_raw TEXT;
ALTER TABLE games ADD COLUMN time_control_json TEXT;
ALTER TABLE games ADD COLUMN time_control_base_seconds INTEGER;
ALTER TABLE games ADD COLUMN time_control_increment_seconds INTEGER;
"#;

/// Stage 5 (time categories): the canonical category derived from the
/// Stage 4 structured time control by `game_metadata::classify_time_control`.
/// NULL means "not yet classified" (legacy rows); processed rows always
/// carry a value, including `unknown`/`untimed`. Additive only.
const V23: &str = r#"
ALTER TABLE games ADD COLUMN time_control_category TEXT
  CHECK (time_control_category IS NULL OR time_control_category IN
    ('bullet', 'blitz', 'rapid', 'classical', 'correspondence', 'untimed', 'unknown'));
CREATE INDEX games_time_category_idx ON games(time_control_category);
"#;

/// Stage 8 follow-up (game orientation): the board orientation the user
/// played the game in, persisted with a manual save. NULL for imported
/// games (and legacy rows); the UI then shows White at the bottom.
/// Additive only.
const V24: &str = r#"
ALTER TABLE games ADD COLUMN orientation TEXT
  CHECK (orientation IS NULL OR orientation IN ('white', 'black'));
"#;

/// Remove player aliases/OTB identities. `game_participants` is rebuilt
/// without `identity_id` (and its CHECK/FK/index), preserving every row and
/// player link; the triggers are recreated without the identity column.
/// Non-online display uses each participant's recorded PGN name directly.
const V25: &str = r#"
DROP TRIGGER IF EXISTS games_participants_after_insert;
DROP TRIGGER IF EXISTS games_participants_after_update;

CREATE TABLE game_participants_new (
  id            TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))),
  game_id       TEXT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  color         TEXT NOT NULL CHECK (color IN ('white', 'black')),
  original_name TEXT NOT NULL,
  player_id     TEXT REFERENCES players(id) ON DELETE SET NULL,
  created_at    INTEGER NOT NULL,
  modified_at   INTEGER NOT NULL,
  UNIQUE (game_id, color)
);
INSERT INTO game_participants_new
  (id, game_id, color, original_name, player_id, created_at, modified_at)
SELECT id, game_id, color, original_name, player_id, created_at, modified_at
  FROM game_participants;
DROP TABLE game_participants;
ALTER TABLE game_participants_new RENAME TO game_participants;
CREATE INDEX game_participants_player_idx ON game_participants(player_id);
CREATE INDEX game_participants_game_idx ON game_participants(game_id);

DROP TABLE player_identities;

CREATE TRIGGER games_participants_after_insert
AFTER INSERT ON games
BEGIN
  INSERT OR IGNORE INTO game_participants
    (game_id, color, original_name, player_id, created_at, modified_at)
  VALUES (NEW.id, 'white', IFNULL(NEW.white_name, ''), NEW.white_id,
          NEW.created_at, NEW.modified_at);
  INSERT OR IGNORE INTO game_participants
    (game_id, color, original_name, player_id, created_at, modified_at)
  VALUES (NEW.id, 'black', IFNULL(NEW.black_name, ''), NEW.black_id,
          NEW.created_at, NEW.modified_at);
  UPDATE players SET has_been_in_game = 1
   WHERE id IN (NEW.white_id, NEW.black_id);
END;

-- No INSERT in this trigger: SQLite aborts an INSERT OR IGNORE that runs
-- inside a trigger fired by a foreign-key action. Creation is covered by the
-- insert trigger above and by the V19 backfill.
CREATE TRIGGER games_participants_after_update
AFTER UPDATE OF white_id, black_id, white_name, black_name ON games
BEGIN
  UPDATE game_participants
     SET player_id = NEW.white_id,
         original_name = IFNULL(NEW.white_name, ''),
         modified_at = NEW.modified_at
   WHERE game_id = NEW.id AND color = 'white';
  UPDATE game_participants
     SET player_id = NEW.black_id,
         original_name = IFNULL(NEW.black_name, ''),
         modified_at = NEW.modified_at
   WHERE game_id = NEW.id AND color = 'black';
  UPDATE players SET has_been_in_game = 1
   WHERE id IN (NEW.white_id, NEW.black_id);
END;
"#;

/// Move count as a generated column: always `(ply_count + 1) / 2`, never
/// independently maintained. VIRTUAL keeps it out of storage while staying
/// queryable (and NULL whenever ply_count is unknown). Additive only.
const V26: &str = r#"
ALTER TABLE games ADD COLUMN move_count INTEGER
  GENERATED ALWAYS AS ((ply_count + 1) / 2) VIRTUAL;
"#;

/// Saved per-engine UCI option values (Phase 3 configuration persistence).
///
/// One row per explicitly-set option on a configured engine. Absence of a row
/// means "use the engine's announced default"; rows are kept when an option
/// is temporarily unavailable so a later engine build/backend cannot silently
/// discard the user's preference. Keyed by the configured engine, never by
/// path (two display names may share one executable).
const V27: &str = r#"
CREATE TABLE engine_option_values (
  engine_id    TEXT NOT NULL REFERENCES engines(id) ON DELETE CASCADE,
  option_name  TEXT NOT NULL CHECK (length(trim(option_name)) > 0),
  value        TEXT NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (engine_id, option_name)
);
"#;

/// Explicit folder capabilities for game collections and providers. They
/// are independent: a folder may contain games, subfolders, both (mixed)
/// or neither, and none of this is inferred from the current children.
/// Existing rows default to mixed and visible, preserving today's storage
/// behavior — in particular the system Lichess/Chess.com providers stay
/// mixed so imported online games keep landing directly in them while
/// users can also create subfolders beneath them. Internal provider
/// storage (account source labels such as `chess.com:<user>`) has no
/// folder rows and stays out of the logical hierarchy entirely.
const V28: &str = r#"
ALTER TABLE game_collections ADD COLUMN can_contain_games INTEGER NOT NULL DEFAULT 1
  CHECK (can_contain_games IN (0, 1));
ALTER TABLE game_collections ADD COLUMN can_contain_subfolders INTEGER NOT NULL DEFAULT 1
  CHECK (can_contain_subfolders IN (0, 1));
ALTER TABLE game_collections ADD COLUMN visible INTEGER NOT NULL DEFAULT 1
  CHECK (visible IN (0, 1));
ALTER TABLE providers ADD COLUMN can_contain_games INTEGER NOT NULL DEFAULT 1
  CHECK (can_contain_games IN (0, 1));
ALTER TABLE providers ADD COLUMN can_contain_subfolders INTEGER NOT NULL DEFAULT 1
  CHECK (can_contain_subfolders IN (0, 1));
ALTER TABLE providers ADD COLUMN visible INTEGER NOT NULL DEFAULT 1
  CHECK (visible IN (0, 1));
"#;

/// Ordered migrations; index + 1 is the schema version they produce.
pub const MIGRATIONS: &[&str] = &[
    V1, V2, V3, V4, V5, V6, V7, V8, V9, V10, V11, V12, V13, V14, V15, V16, V17, V18, V19, V20, V21, V22, V23, V24,
    V25, V26, V27, V28,
];

/// The fixed game-folder hierarchy. OTB and Online are the persistent
/// classification roots; Lichess and Chess.com are the system providers nested
/// under Online. Ids are stable, so restoring a missing row never breaks an
/// existing game/provider association.
pub const DEFAULT_SYSTEM_COLLECTIONS: &[(&str, &str, &str)] = &[
    ("system-collection-otb", "OTB", "otb"),
    ("system-collection-online", "Online", "online"),
];

pub const DEFAULT_PROVIDERS: &[(&str, &str, &str)] = &[
    ("provider-system-otb", "OTB games", "otb"),
    ("provider-system-lichess", "Lichess", "online"),
    ("provider-system-chesscom", "Chess.com", "online"),
];

/// Deterministic default folders, re-inserted on every open (INSERT OR
/// IGNORE keeps the operation idempotent and preserves user renames only if
/// the id itself still exists — renames win, the row is never clobbered).
pub const DEFAULT_FOLDERS: &[(&str, &str, i64)] = &[
    ("default:games", "Games", 0),
    ("default:openings", "Openings", 1),
    ("default:endgames", "Endgames", 2),
    ("default:positions", "Positions", 3),
    ("default:puzzles", "Puzzles", 4),
];

pub fn current_version(conn: &Connection) -> Result<u32, String> {
    conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
        .map_err(|e| format!("cannot read schema version: {e}"))
        .map(|v| v as u32)
}

/// Bring the database up to `migrations.len()`, backing up first when an
/// existing database is about to be modified.
pub fn run_migrations(
    conn: &Connection,
    db_path: &Path,
    migrations: &[&str],
) -> Result<u32, String> {
    let current = current_version(conn)?;
    let target = migrations.len() as u32;
    if current > target {
        return Err(format!(
            "database schema version {current} is newer than this app supports ({target})"
        ));
    }
    if current < target && current >= 1 {
        backup_db_file(conn, db_path, current)?;
    }
    for (index, sql) in migrations.iter().enumerate().skip(current as usize) {
        let version = index + 1;
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("cannot start migration transaction: {e}"))?;
        tx.execute_batch(sql)
            .map_err(|e| format!("migration to version {version} failed: {e}"))?;
        tx.execute_batch(&format!("PRAGMA user_version = {version}"))
            .map_err(|e| format!("cannot set schema version: {e}"))?;
        tx.commit()
            .map_err(|e| format!("cannot commit migration to version {version}: {e}"))?;
    }
    Ok(target)
}

pub fn run_app_migrations(conn: &Connection, db_path: &Path) -> Result<u32, String> {
    run_migrations(conn, db_path, MIGRATIONS)
}

/// Copy the database file to `chess.db.backup-v{from_version}` so a failed
/// or unwanted migration can be rolled back by restoring the copy.
pub fn backup_db_file(
    conn: &Connection,
    db_path: &Path,
    from_version: u32,
) -> Result<PathBuf, String> {
    // Fold any WAL content into the main file so the plain copy is complete.
    conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").ok();
    let mut dest = db_path.as_os_str().to_owned();
    dest.push(format!(".backup-v{from_version}"));
    let dest = PathBuf::from(dest);
    std::fs::copy(db_path, &dest)
        .map_err(|e| format!("cannot back up database to {}: {e}", dest.display()))?;
    Ok(dest)
}

/// Idempotent seed of the default folders (runs on every open).
pub fn seed_defaults(conn: &Connection) -> Result<(), String> {
    let now = now_ms();
    for (id, name, sort_order) in DEFAULT_FOLDERS {
        conn.execute(
            "INSERT OR IGNORE INTO folders (id, name, parent_id, sort_order, created_at)
       VALUES (?1, ?2, NULL, ?3, ?4)",
            rusqlite::params![id, name, sort_order, now],
        )
        .map_err(|e| format!("cannot seed default folders: {e}"))?;
    }
    ensure_default_game_hierarchy(conn)?;
    Ok(())
}

/// Ensure the default OTB / Online > Lichess, Chess.com hierarchy exists.
///
/// `INSERT OR IGNORE` keeps this safe to run on every open: an existing row
/// (including one the user renamed) is never overwritten or duplicated, while a
/// row missing because of an older database or a data repair is restored under
/// its stable id. Existing games and folder associations therefore keep
/// pointing at the same provider ids.
pub fn ensure_default_game_hierarchy(conn: &Connection) -> Result<(), String> {
    // Older intermediate schema versions do not have these tables yet (some
    // migration tests seed at v3). There is nothing to repair there; the
    // migrations themselves create the defaults when they run.
    let has_table = |name: &str| -> Result<bool, String> {
        conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
            rusqlite::params![name],
            |row| row.get::<_, i64>(0),
        )
        .map(|n| n > 0)
        .map_err(|e| e.to_string())
    };
    if !has_table("system_collections")? || !has_table("providers")? {
        return Ok(());
    }
    for (id, name, classification) in DEFAULT_SYSTEM_COLLECTIONS {
        conn.execute(
            "INSERT OR IGNORE INTO system_collections
               (id, name, classification, created_at, updated_at)
             VALUES (?1, ?2, ?3, 1, 1)",
            rusqlite::params![id, name, classification],
        )
        .map_err(|e| format!("cannot seed default system collections: {e}"))?;
    }
    for (id, name, classification) in DEFAULT_PROVIDERS {
        conn.execute(
            "INSERT OR IGNORE INTO providers
               (id, name, classification, is_system, created_at, updated_at)
             VALUES (?1, ?2, ?3, 1, 1, 1)",
            rusqlite::params![id, name, classification],
        )
        .map_err(|e| format!("cannot seed default providers: {e}"))?;
    }
    Ok(())
}

/// Migrations + default folders; the single entry point used by app open and
/// by tests.
pub fn init_schema(conn: &Connection, db_path: &Path) -> Result<u32, String> {
    let version = run_app_migrations(conn, db_path)?;
    seed_defaults(conn)?;
    Ok(version)
}

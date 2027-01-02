// Local SQLite library database.
//
// One file, `chess.db`, lives in the local app data directory
// (`%LOCALAPPDATA%\com.github.benruub1.knightmare\` on Windows,
// `~/.local/share/com.github.benruub1.knightmare/` on Linux — via Tauri's
// `app_local_data_dir()`). It is created on first launch, migrated in place,
// and never written anywhere else; the repo's `Database/` directory is a
// read-only fixture and is not involved.
//
// Builds before the local-data change used `app_data_dir()` (roaming app data
// on Windows). On first launch such a database is copied into the local
// directory with SQLite's online backup API, via a temporary file and an
// atomic rename; the legacy file is never modified or deleted.
//
// Contents (schema v1): folders (one shared hierarchy for positions,
// studies, and collections), game collections with their games (full PGN
// text per game — unknown headers, variations, comments, NAGs, and
// %cal/%csl shape directives all live inside that text, so nothing about a
// game's annotations needs per-move tables), players (optional links plus
// denormalized names on games; matches never auto-merge), saved positions
// (FEN + optional solution tree stored as PGN in `tree_pgn`), studies
// (ordered position memberships), and tags (normalized unique names with
// per-type link tables).
//
// Migrations: `PRAGMA user_version` + the ordered SQL batches in
// `migrate::MIGRATIONS`. Existing databases are backed up to
// `chess.db.backup-v{N}` before any migration touches them.
//
// Annotations & analysis: board arrows/square highlights ride in tree
// comments as %cal/%csl directives and round-trip through the existing PGN
// import/export code; comments and NAGs likewise. Milestone 4 adds persisted
// engine profiles, independent per-game analysis datasets, position
// aggregates, and append-only evaluation checkpoints (see `engine_profiles`,
// `analysis_datasets`, and `position_evaluations`). Derived graph/accuracy
// values remain in memory and are recalculated from selected checkpoints.
//
// Export/import: games move via PGN (see `db_game_import`); a full JSON
// logical dump/restore (stable ids, all tables) is a planned follow-up API,
// not implemented in this foundation.
//
// Concurrency: a single `Mutex<Option<Connection>>` per app; WAL +
// busy_timeout; commands run on Tauri's IPC worker thread (or on an HTTP
// worker thread for the browser front end), never on the webview UI thread.
// Multi-statement operations use explicit transactions. A database that
// cannot be opened or migrated leaves the app running: the state records
// the error and every command fails with it instead of panicking.

mod advanced_filter;
mod analysis_datasets;
mod collections;
mod engine_profiles;
pub(crate) mod engines;
mod explorer;
pub(crate) mod folder_ops;
mod folders;
pub(crate) mod game_metadata;
pub(crate) mod game_sources;
mod library_tree;
mod migrate;
pub(crate) mod occurrence_analyses;
pub(crate) mod online_accounts;
pub(crate) mod participants;
pub(crate) mod players;
mod position_evaluations;
mod positions;
pub(crate) mod providers;
mod statistics;
mod studies;
pub(crate) mod sync;
pub(crate) mod system_collections;
mod tags;
mod types;

pub use types::*;

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{backup::Backup, params, Connection, OptionalExtension};
use tauri::{AppHandle, Emitter, Manager};

use crate::handle::DbHandle;
use crate::sync::cancel::{registry as cancel_registry, CancelToken};
use crate::sync::chesscom::{ArchiveMonth, ChessComClient};
use crate::sync::{
    self as platform_sync,
    http::{AsyncHttpClient, ReqwestHttpClient},
    service::StreamProgress,
    tasks, GameWindow, Platform,
};

pub const DB_FILE: &str = "chess.db";

/// Written into the local data directory after a legacy database has been
/// imported. It prevents a later launch from resurrecting data that the user
/// deliberately deleted from the current location.
const LEGACY_MIGRATION_MARKER: &str = ".legacy-db-imported";

/// Name of the temporary file used while copying a legacy database. It lives
/// in the destination directory so the final rename is atomic.
const MIGRATION_TEMP_FILE: &str = "chess.db.migrating";

/// What happened when looking for a database in the old (roaming) location.
#[derive(Debug, PartialEq, Eq)]
pub enum LegacyMigration {
    /// No legacy database exists, or source and destination are the same
    /// directory (Linux keeps app data and local app data in one place).
    NotNeeded,
    /// The legacy database was copied into the local data directory. The
    /// original file was left untouched.
    Migrated { from: PathBuf, to: PathBuf },
    /// The destination already has a database, so the legacy copy was left
    /// alone rather than overwritten.
    TargetExists { legacy: PathBuf, target: PathBuf },
    /// A previous launch already imported the legacy database, but the current
    /// database has since been removed. Do not import it again.
    AlreadyImported { legacy: PathBuf, target: PathBuf },
}

/// Resolve the directory for persistent user data.
///
/// Tauri's local app data directory is `%LOCALAPPDATA%\<identifier>` on
/// Windows and `$XDG_DATA_HOME/<identifier>` on Linux. Roaming app data is a
/// fallback only: a library database should not roam between machines.
pub fn resolve_data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    match app.path().app_local_data_dir() {
        Ok(dir) => Ok(dir),
        Err(local_error) => {
            eprintln!(
                "[knightmare] db: local app data dir unavailable ({local_error}); \
                 falling back to roaming app data dir"
            );
            app.path().app_data_dir().map_err(|roaming_error| {
                format!(
                    "no usable app data directory \
                     (local: {local_error}; roaming: {roaming_error})"
                )
            })
        }
    }
}

/// Open the application database in the local data directory, importing a
/// legacy roaming database on first launch when necessary.
pub fn open_app_database(app: &AppHandle) -> DbState {
    let dir = match resolve_data_dir(app) {
        Ok(dir) => dir,
        Err(error) => {
            eprintln!("[knightmare] db: {error}");
            return DbState::failed(error);
        }
    };

    let legacy = app.path().app_data_dir().ok();
    if let Some(legacy_dir) = legacy {
        match migrate_legacy_database_from(&legacy_dir, &dir) {
            Ok(LegacyMigration::Migrated { from, to }) => eprintln!(
                "[knightmare] db: imported legacy database from {} to {}",
                from.display(),
                to.display()
            ),
            Ok(LegacyMigration::TargetExists { legacy, target }) => eprintln!(
                "[knightmare] db: {} already exists; leaving legacy database {} untouched",
                target.display(),
                legacy.display()
            ),
            Ok(LegacyMigration::AlreadyImported { legacy, .. }) => eprintln!(
                "[knightmare] db: legacy database {} was imported previously; not importing again",
                legacy.display()
            ),
            Ok(LegacyMigration::NotNeeded) => {}
            Err(error) => eprintln!("[knightmare] db: legacy migration failed: {error}"),
        }
    }

    DbState::open(dir)
}

/// Copy `legacy_dir/chess.db` into `new_dir` if the new location has no
/// database yet.
///
/// The copy uses SQLite's online backup API, so a database with uncheckpointed
/// WAL content is copied consistently. It is written to a temporary file in
/// the destination directory and atomically renamed into place. An interrupted
/// attempt leaves only the temporary file, which the next attempt replaces.
/// The legacy database is never modified or deleted.
pub fn migrate_legacy_database_from(
    legacy_dir: &Path,
    new_dir: &Path,
) -> Result<LegacyMigration, String> {
    let legacy = legacy_dir.join(DB_FILE);
    let target = new_dir.join(DB_FILE);

    if legacy_dir == new_dir || !legacy.is_file() {
        return Ok(LegacyMigration::NotNeeded);
    }
    if target.exists() {
        return Ok(LegacyMigration::TargetExists { legacy, target });
    }
    if new_dir.join(LEGACY_MIGRATION_MARKER).exists() {
        return Ok(LegacyMigration::AlreadyImported { legacy, target });
    }

    std::fs::create_dir_all(new_dir)
        .map_err(|e| format!("cannot create data directory {}: {e}", new_dir.display()))?;

    let temp = new_dir.join(MIGRATION_TEMP_FILE);
    remove_sqlite_files(&temp);

    let result = copy_database(&legacy, &temp);
    if let Err(error) = result {
        remove_sqlite_files(&temp);
        return Err(error);
    }

    // Check once more before renaming so a database created concurrently is
    // never overwritten.
    if target.exists() {
        remove_sqlite_files(&temp);
        return Ok(LegacyMigration::TargetExists { legacy, target });
    }
    if let Err(error) = std::fs::rename(&temp, &target) {
        remove_sqlite_files(&temp);
        return Err(format!(
            "cannot move imported database into {}: {error}",
            target.display()
        ));
    }

    // The marker is best-effort: if it cannot be written, the next launch sees
    // the target and skips migration anyway.
    let marker = new_dir.join(LEGACY_MIGRATION_MARKER);
    let contents = format!(
        "imported-from={}\nimported-at-unix-ms={}\n",
        legacy.display(),
        now_ms()
    );
    if let Err(error) = std::fs::write(&marker, contents) {
        eprintln!(
            "[knightmare] db: could not write migration marker {}: {error}",
            marker.display()
        );
    }

    Ok(LegacyMigration::Migrated {
        from: legacy,
        to: target,
    })
}

/// Copy `source` to `destination` using SQLite's backup API.
fn copy_database(source: &Path, destination: &Path) -> Result<(), String> {
    let source_conn = Connection::open(source)
        .map_err(|e| format!("cannot open legacy database {}: {e}", source.display()))?;
    let mut destination_conn = Connection::open(destination).map_err(|e| {
        format!(
            "cannot create temporary database {}: {e}",
            destination.display()
        )
    })?;
    {
        let backup = Backup::new(&source_conn, &mut destination_conn)
            .map_err(|e| format!("cannot start database backup: {e}"))?;
        backup
            .run_to_completion(64, Duration::from_millis(5), None)
            .map_err(|e| format!("cannot copy legacy database: {e}"))?;
    }
    destination_conn
        .close()
        .map_err(|(_, e)| format!("cannot close imported database: {e}"))?;
    // Make the rename durable across a power loss.
    if let Ok(file) = std::fs::File::open(destination) {
        let _ = file.sync_all();
    }
    Ok(())
}

fn remove_sqlite_files(path: &Path) {
    let _ = std::fs::remove_file(path);
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut sidecar = path.as_os_str().to_owned();
        sidecar.push(suffix);
        let _ = std::fs::remove_file(PathBuf::from(sidecar));
    }
}

/// Event emitted while an online account is being synchronised. The frontend
/// subscribes to this name; `web.rs` forwards it to browser clients.
pub const ONLINE_SYNC_EVENT: &str = "online://sync";

/// Owned connection plus enough metadata to answer `db_info` and to fail
/// commands gracefully when the file was never openable.
pub struct DbState {
    conn: Mutex<Option<Connection>>,
    path: PathBuf,
    schema_version: u32,
    init_error: Option<String>,
}

fn open_at(path: &Path) -> Result<(Connection, u32), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create data directory {}: {e}", parent.display()))?;
    }
    let conn =
        Connection::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    conn.busy_timeout(Duration::from_secs(5))
        .map_err(|e| format!("cannot set busy timeout: {e}"))?;
    // foreign_keys is per-connection (not part of the schema), WAL keeps the
    // UI responsive during writes, NORMAL is the standard WAL pairing.
    conn.execute_batch(
        "PRAGMA foreign_keys = ON;
       PRAGMA journal_mode = WAL;
       PRAGMA synchronous = NORMAL;",
    )
    .map_err(|e| format!("cannot configure database: {e}"))?;
    let version = migrate::init_schema(&conn, path)?;
    // V20's unique-name constraint is deferred while legacy duplicates exist.
    // The index itself records whether it is applied; the player interface
    // resolves the conflicts one by one.
    match players::ensure_name_uniqueness(&conn) {
        Ok(true) => {}
        Ok(false) => eprintln!(
            "[knightmare] db: duplicate player names exist; the unique-name constraint stays deferred until they are resolved"
        ),
        Err(error) => eprintln!("[knightmare] db: could not enforce unique player names: {error}"),
    }
    // Any `running` row belongs to a worker from a previous process. Reset the
    // status only; committed cursors and counters stay where they are.
    sync::recover_running(&conn)?;
    // Versioned one-time metadata data migration: rows below the current
    // extraction version are reprocessed (transactionally, per row) until
    // none remain. Once complete this is an index probe that finds nothing,
    // never a full scan; an interrupted pass resumes on the next start and
    // failed rows keep their old version for a retry.
    match game_metadata::backfill_metadata(&conn) {
        Ok(report) if report.processed > 0 => eprintln!(
            "[knightmare] db: metadata backfill processed {} games ({} updated, {} failed)",
            report.processed, report.updated, report.failed
        ),
        Ok(_) => {}
        Err(error) => eprintln!("[knightmare] db: metadata backfill failed: {error}"),
    }
    Ok((conn, version))
}

impl DbState {
    /// Open (creating if needed) the database in `dir`; on failure, return a
    /// state that reports the error from every command.
    pub fn open(dir: PathBuf) -> Self {
        let path = dir.join(DB_FILE);
        match open_at(&path) {
            Ok((conn, schema_version)) => DbState {
                conn: Mutex::new(Some(conn)),
                path,
                schema_version,
                init_error: None,
            },
            Err(error) => {
                eprintln!("[knightmare] db: {error}");
                DbState {
                    conn: Mutex::new(None),
                    path,
                    schema_version: 0,
                    init_error: Some(error),
                }
            }
        }
    }

    pub fn failed(message: String) -> Self {
        DbState {
            conn: Mutex::new(None),
            path: PathBuf::new(),
            schema_version: 0,
            init_error: Some(message),
        }
    }

    pub fn with<T>(&self, f: impl FnOnce(&Connection) -> Result<T, String>) -> Result<T, String> {
        let guard = self
            .conn
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        match &*guard {
            Some(conn) => f(conn),
            None => Err(self
                .init_error
                .clone()
                .unwrap_or_else(|| "database is not open".to_string())),
        }
    }

    pub fn info(&self) -> DbInfo {
        DbInfo {
            path: self.path.display().to_string(),
            schema_version: self.schema_version,
            error: self.init_error.clone(),
        }
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Trim + collapse inner whitespace + lowercase. Used for player search
/// keys and tag uniqueness.
pub fn normalize_name(name: &str) -> String {
    name.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

/// Stable identity for imported game content: SHA-256 over the PGN text
/// with whitespace collapsed, so the same file re-parsed through the same
/// render path always hashes the same, while formatting-only differences
/// (blank lines, spacing) do not. Movetext is part of the text, so two
/// games between the same players with different moves never collide.
pub fn content_hash(pgn: &str) -> String {
    use sha2::{Digest, Sha256};
    let normalized = pgn.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut hasher = Sha256::new();
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

/// Escape LIKE metacharacters so user input matches literally; pair with
/// `LIKE ? ESCAPE '\'`.
pub(crate) fn escape_like(query: &str) -> String {
    query
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_")
}

/// Structural FEN validation: field count, board shape, side to move,
/// castling rights, en-passant square, and move clocks. Chess legality
/// (kings, check, etc.) is the frontend's job via chessops.
pub fn validate_fen_structure(fen: &str) -> Result<(), String> {
    let fields: Vec<&str> = fen.split_whitespace().collect();
    if fields.len() != 6 {
        return Err(format!("FEN must have 6 fields, got {}", fields.len()));
    }
    let ranks: Vec<&str> = fields[0].split('/').collect();
    if ranks.len() != 8 {
        return Err(format!("FEN board must have 8 ranks, got {}", ranks.len()));
    }
    for rank in ranks {
        let mut squares = 0u32;
        for c in rank.chars() {
            match c {
                '1'..='8' => squares += c.to_digit(10).unwrap_or(0),
                'p' | 'n' | 'b' | 'r' | 'q' | 'k' | 'P' | 'N' | 'B' | 'R' | 'Q' | 'K' => {
                    squares += 1
                }
                _ => return Err(format!("invalid piece character {c:?} in rank {rank:?}")),
            }
        }
        if squares != 8 {
            return Err(format!("rank {rank:?} has {squares} squares, expected 8"));
        }
    }
    if fields[1] != "w" && fields[1] != "b" {
        return Err(format!(
            "side to move must be 'w' or 'b', got {:?}",
            fields[1]
        ));
    }
    let castling = fields[2];
    if castling != "-" {
        if castling.len() > 4 || !castling.chars().all(|c| matches!(c, 'K' | 'Q' | 'k' | 'q')) {
            return Err(format!("invalid castling rights {castling:?}"));
        }
        let mut seen = Vec::new();
        for c in castling.chars() {
            if seen.contains(&c) {
                return Err(format!("duplicate castling right {c:?}"));
            }
            seen.push(c);
        }
    }
    let ep = fields[3];
    if ep != "-" {
        let bytes = ep.as_bytes();
        let valid = bytes.len() == 2
            && (b'a'..=b'h').contains(&bytes[0])
            && (b'1'..=b'8').contains(&bytes[1]);
        if !valid {
            return Err(format!("invalid en-passant square {ep:?}"));
        }
    }
    fields[4].parse::<u32>().map_err(|_| {
        format!(
            "halfmove clock must be a non-negative integer, got {:?}",
            fields[4]
        )
    })?;
    let fullmove: u32 = fields[5]
        .parse()
        .map_err(|_| format!("fullmove number must be an integer, got {:?}", fields[5]))?;
    if fullmove == 0 {
        return Err("fullmove number must be at least 1".into());
    }
    Ok(())
}

// ---------------------------------------------------------------- commands

#[tauri::command]
pub fn db_info(state: DbHandle) -> DbInfo {
    state.info()
}

// --------------------------------------------------------------- folders

#[tauri::command]
pub fn db_folder_create(
    state: DbHandle,
    name: String,
    parent_id: Option<String>,
    sort_order: Option<i64>,
) -> Result<Folder, String> {
    state.with(|conn| folders::create(conn, &name, parent_id.as_deref(), sort_order))
}

#[tauri::command]
pub fn db_folder_list(state: DbHandle) -> Result<Vec<FolderWithCounts>, String> {
    state.with(folders::list_with_counts)
}

#[tauri::command]
pub fn db_folder_rename(state: DbHandle, id: String, name: String) -> Result<Folder, String> {
    state.with(|conn| folders::rename(conn, &id, &name))
}

#[tauri::command]
pub fn db_folder_set_parent(
    state: DbHandle,
    id: String,
    parent_id: Option<String>,
) -> Result<Folder, String> {
    state.with(|conn| folders::set_parent(conn, &id, parent_id.as_deref()))
}

/// Delete a folder. Without `moveTo` the folder must be empty; with it, the
/// direct subfolders and all positions/studies/collections are re-homed
/// there first.
#[tauri::command]
pub fn db_folder_delete(
    state: DbHandle,
    id: String,
    move_to: Option<String>,
) -> Result<(), String> {
    state.with(|conn| folders::delete(conn, &id, move_to.as_deref()))
}

// --------------------------------------------------------------- players

#[tauri::command]
pub fn db_player_create(
    state: DbHandle,
    name: String,
    notes: Option<String>,
) -> Result<Player, String> {
    state.with(|conn| players::create(conn, &name, notes.as_deref()))
}

#[tauri::command]
pub fn db_player_get(state: DbHandle, id: String) -> Result<Player, String> {
    state.with(|conn| players::get(conn, &id))
}

#[tauri::command]
pub fn db_player_list(
    state: DbHandle,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<Player>, String> {
    state.with(|conn| players::list(conn, limit.unwrap_or(50), offset.unwrap_or(0)))
}

#[tauri::command]
pub fn db_player_search(
    state: DbHandle,
    query: String,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<Player>, String> {
    state.with(|conn| players::search(conn, &query, limit.unwrap_or(50), offset.unwrap_or(0)))
}

/// Player search with per-row aggregates (totals, W/D/L, first/last game)
/// for the library's player list.
#[tauri::command]
pub fn db_player_query(
    state: DbHandle,
    input: PlayerQueryInput,
) -> Result<PlayerQueryResult, String> {
    state.with(|conn| players::query(conn, &input))
}

/// Live aggregates for one player's profile.
#[tauri::command]
pub fn db_player_statistics(state: DbHandle, id: String) -> Result<PlayerStatistics, String> {
    state.with(|conn| players::statistics(conn, &id))
}

#[tauri::command]
pub fn db_player_update(
    state: DbHandle,
    id: String,
    name: Option<String>,
    notes: Option<Option<String>>,
) -> Result<Player, String> {
    state.with(|conn| {
        let player = players::update(
            conn,
            &id,
            name.as_deref(),
            notes.as_ref().map(|n| n.as_deref()),
        )?;
        // A rename may have resolved the last duplicate name.
        players::ensure_name_uniqueness(conn)?;
        Ok(player)
    })
}

#[tauri::command]
pub fn db_player_delete(
    state: DbHandle,
    id: String,
    mode: Option<String>,
) -> Result<(), String> {
    state.with(|conn| {
        players::delete_with_mode(
            conn,
            &id,
            mode.as_deref().unwrap_or(players::PLAYER_REMOVE_KEEP_GAMES),
        )
    })
}

/// Merge one player into another; games and accounts move and the source row
/// is removed in the same transaction.
#[tauri::command]
pub fn db_player_merge(
    state: DbHandle,
    source_id: String,
    target_id: String,
) -> Result<PlayerMergeResult, String> {
    state.with(|conn| {
        let result = players::merge_players(conn, &source_id, &target_id)?;
        players::ensure_name_uniqueness(conn)?;
        Ok(result)
    })
}

/// Normalized player names shared by several profiles (legacy data that the
/// user must resolve before the uniqueness index can be created).
#[tauri::command]
pub fn db_player_duplicates(state: DbHandle) -> Result<Vec<DuplicatePlayerName>, String> {
    state.with(players::duplicate_name_groups)
}

/// Retry the deferred unique-name constraint; returns whether it is applied.
#[tauri::command]
pub fn db_player_finalize_names(state: DbHandle) -> Result<bool, String> {
    state.with(players::ensure_name_uniqueness)
}

// ----------------------------------------------------------- collections

#[tauri::command]
pub fn db_collection_create(
    state: DbHandle,
    name: String,
    folder_id: Option<String>,
    description: Option<String>,
    parent_id: Option<String>,
    classification: Option<String>,
    provider: Option<String>,
    provider_id: Option<String>,
) -> Result<GameCollection, String> {
    state.with(|conn| {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("cannot start collection create: {e}"))?;
        let mut new_provider_id: Option<String> = provider_id.clone();
        if parent_id.is_none() && new_provider_id.is_none() {
            // A root-level collection also needs a provider. They are separate
            // entities with independent names after creation. Reuse an existing
            // user provider of the same name/classification rather than making
            // a duplicate.
            let classification = classification
                .as_deref()
                .ok_or_else(|| "a root-level collection needs a classification".to_string())?;
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM providers
                      WHERE is_system = 0 AND classification = ?1 AND lower(name) = lower(?2)
                      ORDER BY created_at, id LIMIT 1",
                    params![classification, name.trim()],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            new_provider_id = Some(match existing {
                Some(id) => id,
                None => providers::create(&tx, &name, classification)?.id,
            });
        }
        let collection = collections::create_collection_scoped(
            &tx,
            &name,
            folder_id.as_deref(),
            description.as_deref(),
            parent_id.as_deref(),
            classification.as_deref(),
            provider.as_deref(),
            new_provider_id.as_deref(),
        )?;
        tx.commit()
            .map_err(|e| format!("cannot commit collection create: {e}"))?;
        Ok(collection)
    })
}

#[tauri::command]
pub fn db_collection_list(
    state: DbHandle,
    folder_id: Option<String>,
) -> Result<Vec<GameCollection>, String> {
    state.with(|conn| collections::list_collections(conn, folder_id.as_deref()))
}

#[tauri::command]
pub fn db_collection_get(state: DbHandle, id: String) -> Result<GameCollection, String> {
    state.with(|conn| collections::get_collection(conn, &id))
}

#[tauri::command]
pub fn db_collection_update(
    state: DbHandle,
    id: String,
    name: Option<String>,
    description: Option<Option<String>>,
) -> Result<GameCollection, String> {
    state.with(|conn| {
        collections::update_collection(
            conn,
            &id,
            name.as_deref(),
            description.as_ref().map(|d| d.as_deref()),
        )
    })
}

#[tauri::command]
pub fn db_collection_move(
    state: DbHandle,
    id: String,
    folder_id: Option<String>,
) -> Result<GameCollection, String> {
    state.with(|conn| collections::move_collection(conn, &id, folder_id.as_deref()))
}

/// Edit a folder's name and type (capabilities) in one operation, moving
/// any contents the new type can no longer hold to validated destinations.
#[tauri::command]
pub fn db_collection_edit(
    state: DbHandle,
    id: String,
    edit: types::CollectionEditInput,
) -> Result<GameCollection, String> {
    state.with(|conn| collections::update_collection_edit(conn, &id, &edit))
}

/// Move a user collection in the hierarchy; cycles are rejected.
#[tauri::command]
pub fn db_collection_set_parent(
    state: DbHandle,
    id: String,
    parent_id: Option<String>,
) -> Result<GameCollection, String> {
    state.with(|conn| collections::set_collection_parent(conn, &id, parent_id.as_deref()))
}

/// Add games to a user collection without removing other memberships.
#[tauri::command]
pub fn db_collection_add_games(
    state: DbHandle,
    collection_id: String,
    game_ids: Vec<String>,
) -> Result<(), String> {
    state.with(|conn| collections::add_games_to_collection(conn, &collection_id, &game_ids))
}

/// Remove games from a user collection; games themselves are preserved.
#[tauri::command]
pub fn db_collection_remove_games(
    state: DbHandle,
    collection_id: String,
    game_ids: Vec<String>,
) -> Result<(), String> {
    state.with(|conn| collections::remove_games_from_collection(conn, &collection_id, &game_ids))
}

/// Delete a user collection without deleting its games.
#[tauri::command]
pub fn db_collection_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| collections::delete_collection(conn, &id))
}

// ------------------------------------------------------ system collections

#[tauri::command]
pub fn db_system_collection_list(
    state: DbHandle,
) -> Result<Vec<system_collections::SystemCollection>, String> {
    state.with(system_collections::list)
}

#[tauri::command]
pub fn db_system_collection_rename(
    state: DbHandle,
    id: String,
    name: String,
) -> Result<system_collections::SystemCollection, String> {
    state.with(|conn| system_collections::rename(conn, &id, &name))
}

// -------------------------------------------------------------- providers

#[tauri::command]
pub fn db_provider_list(state: DbHandle) -> Result<Vec<types::Provider>, String> {
    state.with(providers::list)
}

#[tauri::command]
pub fn db_provider_create(
    state: DbHandle,
    name: String,
    classification: String,
) -> Result<types::Provider, String> {
    state.with(|conn| providers::create(conn, &name, &classification))
}

#[tauri::command]
pub fn db_provider_rename(
    state: DbHandle,
    id: String,
    name: String,
) -> Result<types::Provider, String> {
    state.with(|conn| providers::rename(conn, &id, &name))
}

#[tauri::command]
pub fn db_provider_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| providers::delete(conn, &id))
}

/// Move all of a user provider's games to another provider of the same
/// classification. Games and their provenance are preserved.
#[tauri::command]
pub fn db_provider_move_games(
    state: DbHandle,
    source_id: String,
    destination_id: String,
) -> Result<i64, String> {
    state.with(|conn| providers::move_games(conn, &source_id, &destination_id))
}

// ---------------------------------------------------------------- folders

/// Create an ordinary organizational folder. Unlike db_collection_create this
/// never creates or reuses a provider: folders and sources are separate
/// backend entities. Capabilities are explicit: omitted values keep the
/// mixed, visible defaults.
#[tauri::command]
pub fn db_game_folder_create(
    state: DbHandle,
    name: String,
    parent_id: Option<String>,
    classification: Option<String>,
    provider_id: Option<String>,
    can_contain_games: Option<bool>,
    can_contain_subfolders: Option<bool>,
) -> Result<GameCollection, String> {
    state.with(|conn| {
        collections::create_collection_scoped_with_capabilities(
            conn,
            &name,
            None,
            None,
            parent_id.as_deref(),
            classification.as_deref(),
            None,
            provider_id.as_deref(),
            types::FolderCapabilities {
                can_contain_games: can_contain_games.unwrap_or(true),
                can_contain_subfolders: can_contain_subfolders.unwrap_or(true),
                visible: true,
            },
        )
    })
}

/// Delete a destination folder. `mode` is "move" (requires destination_id) or
/// "delete_games" (explicit permanent deletion).
#[tauri::command]
pub fn db_folder_delete_destination(
    state: DbHandle,
    provider_id: String,
    mode: String,
    destination_id: Option<String>,
) -> Result<folder_ops::FolderDeleteReport, String> {
    let parsed = match mode.as_str() {
        "move" => folder_ops::DestinationDeletion::Move {
            destination_id: destination_id
                .ok_or_else(|| "a destination is required".to_string())?,
        },
        "delete_games" => folder_ops::DestinationDeletion::DeleteGames,
        other => return Err(format!("unknown destination deletion mode: {other}")),
    };
    state.with(|conn| folder_ops::delete_destination(conn, &provider_id, parsed))
}

/// Delete an organizational folder and its subtree. `mode` is "move",
/// "delete_games" or "promote_children".
#[tauri::command]
pub fn db_folder_delete_container(
    state: DbHandle,
    collection_id: String,
    mode: String,
    destination_id: Option<String>,
) -> Result<folder_ops::FolderDeleteReport, String> {
    let parsed = match mode.as_str() {
        "move" => folder_ops::ContainerDeletion::Move {
            destination_id: destination_id
                .ok_or_else(|| "a destination is required".to_string())?,
        },
        "delete_games" => folder_ops::ContainerDeletion::DeleteGames,
        "promote_children" => folder_ops::ContainerDeletion::PromoteChildren,
        other => return Err(format!("unknown container deletion mode: {other}")),
    };
    state.with(|conn| folder_ops::delete_container(conn, &collection_id, parsed))
}

/// Unified folder deletion. `folder_kind` is the tree node kind so the backend
/// can route by stable id instead of relying on legacy `collectionId` payloads.
#[tauri::command]
pub fn db_game_folder_delete(
    state: DbHandle,
    folder_id: String,
    folder_kind: String,
    mode: String,
    destination_id: Option<String>,
) -> Result<folder_ops::FolderDeleteReport, String> {
    if folder_kind == "provider" || folder_id.starts_with("provider-") {
        let parsed = match mode.as_str() {
            "move" => folder_ops::DestinationDeletion::Move {
                destination_id: destination_id
                    .ok_or_else(|| "a destination is required".to_string())?,
            },
            "delete_games" => folder_ops::DestinationDeletion::DeleteGames,
            other => return Err(format!("unknown destination deletion mode: {other}")),
        };
        return state.with(|conn| folder_ops::delete_destination(conn, &folder_id, parsed));
    }
    if folder_kind == "system-collection" {
        // The OTB group is backed by the fixed OTB provider; Online is protected.
        if folder_id == system_collections::SYSTEM_COLLECTION_ONLINE {
            return Err("this folder is required for online games".into());
        }
        let parsed = match mode.as_str() {
            "move" => folder_ops::DestinationDeletion::Move {
                destination_id: destination_id
                    .ok_or_else(|| "a destination is required".to_string())?,
            },
            "delete_games" => folder_ops::DestinationDeletion::DeleteGames,
            other => return Err(format!("unknown destination deletion mode: {other}")),
        };
        return state
            .with(|conn| folder_ops::delete_destination(conn, providers::PROVIDER_OTB, parsed));
    }
    let parsed = match mode.as_str() {
        "move" => folder_ops::ContainerDeletion::Move {
            destination_id: destination_id
                .ok_or_else(|| "a destination is required".to_string())?,
        },
        "delete_games" => folder_ops::ContainerDeletion::DeleteGames,
        "promote_children" => folder_ops::ContainerDeletion::PromoteChildren,
        other => return Err(format!("unknown container deletion mode: {other}")),
    };
    state.with(|conn| folder_ops::delete_container(conn, &folder_id, parsed))
}

// ----------------------------------------------------------------- games

#[tauri::command]
pub fn db_game_create(
    state: DbHandle,
    input: GameInput,
    collection_id: Option<String>,
    provider_id: Option<String>,
    classification: Option<String>,
    provider: Option<String>,
    collection_ids: Option<Vec<String>>,
) -> Result<Game, String> {
    let options = collections::GameWriteOptions {
        provider_id,
        classification,
        provider,
        collection_ids: collection_ids.unwrap_or_default(),
    };
    if collection_id.is_some() && !options.collection_ids.is_empty() {
        return Err("use collectionIds for game memberships".into());
    }
    state.with(|conn| {
        if let Some(collection) = collection_id.as_deref() {
            collections::create_game(conn, Some(collection), &input)
        } else {
            collections::create_game_with_options(conn, &input, &options)
        }
    })
}

#[tauri::command]
pub fn db_game_get(state: DbHandle, id: String) -> Result<Game, String> {
    state.with(|conn| collections::get_game(conn, &id))
}

#[tauri::command]
pub fn db_game_list(
    state: DbHandle,
    collection_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<Game>, String> {
    state.with(|conn| {
        collections::list_games(
            conn,
            collection_id.as_deref(),
            limit.unwrap_or(50),
            offset.unwrap_or(0),
        )
    })
}

/// Server-side game library search: combined filters, sort, and pagination
/// evaluated in SQLite; rows are metadata-only (no PGN).
#[tauri::command]
pub fn db_game_query(state: DbHandle, input: GameQueryInput) -> Result<GameQueryResult, String> {
    state.with(|conn| collections::query(conn, &input))
}

/// Export the games matching a library filter as a multi-game PGN document.
#[tauri::command]
pub fn db_game_export(state: DbHandle, input: GameQueryInput) -> Result<String, String> {
    state.with(|conn| collections::export_pgns(conn, &input))
}

/// Distinct imported PGN filenames, used by the game library and analysis
/// location filters.
#[tauri::command]
pub fn db_game_sources(state: DbHandle) -> Result<Vec<String>, String> {
    state.with(collections::list_sources)
}

/// Imported PGN filenames with their game counts, used as the Games page
/// collections.
#[tauri::command]
pub fn db_game_source_counts(state: DbHandle) -> Result<Vec<types::GameSourceSummary>, String> {
    state.with(collections::list_source_counts)
}

/// Distinct event names already present in the library (save-game
/// suggestions).
#[tauri::command]
pub fn db_game_events(state: DbHandle) -> Result<Vec<String>, String> {
    state.with(collections::list_events)
}

/// Read-only opening explorer: aggregates the next moves from one canonical
/// position over the games matching the library scope filters.
#[tauri::command]
pub fn db_explorer_query(
    state: DbHandle,
    input: ExplorerQueryInput,
) -> Result<ExplorerResponse, String> {
    state.with(|conn| explorer::query(conn, &input))
}

#[tauri::command]
pub fn db_game_update(state: DbHandle, input: GameUpdateInput) -> Result<Game, String> {
    state.with(|conn| collections::update_game(conn, &input))
}

/// The two participants of a game (original PGN names and linked players).
#[tauri::command]
pub fn db_game_participants(
    state: DbHandle,
    game_id: String,
) -> Result<Vec<GameParticipant>, String> {
    state.with(|conn| participants::list_for_game(conn, &game_id))
}

/// Assign, reassign or clear the player of one side.
#[tauri::command]
pub fn db_game_participant_set(
    state: DbHandle,
    game_id: String,
    color: String,
    player_id: Option<String>,
) -> Result<GameParticipant, String> {
    state.with(|conn| {
        participants::set_player(
            conn,
            &game_id,
            &color,
            player_id.as_deref(),
        )
    })
}

/// Explicitly rename the original PGN name of one side.
#[tauri::command]
pub fn db_game_participant_name(
    state: DbHandle,
    game_id: String,
    color: String,
    name: String,
) -> Result<GameParticipant, String> {
    state.with(|conn| participants::set_original_name(conn, &game_id, &color, &name))
}

/// Participants without a linked player, newest games first.
#[tauri::command]
pub fn db_game_participants_unassigned(
    state: DbHandle,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<GameParticipant>, String> {
    state.with(|conn| {
        participants::list_unassigned(conn, limit.unwrap_or(50), offset.unwrap_or(0))
    })
}

#[tauri::command]
pub fn db_game_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| collections::delete_game(conn, &id))
}

/// Delete several games; games and their PGNs are removed, collections stay.
#[tauri::command]
pub fn db_game_delete_many(state: DbHandle, ids: Vec<String>) -> Result<i64, String> {
    state.with(|conn| collections::delete_games(conn, &ids))
}

/// Move several games to one destination: provider (which also derives their
/// classification) plus the folder memberships selected in the library tree.
#[tauri::command]
pub fn db_game_set_destination(
    state: DbHandle,
    ids: Vec<String>,
    provider_id: String,
    collection_ids: Vec<String>,
) -> Result<i64, String> {
    state.with(|conn| {
        collections::set_games_destination(conn, &ids, &provider_id, &collection_ids)
    })
}

/// Every game id matching a query, without pagination (used by Select All).
#[tauri::command]
pub fn db_game_query_ids(state: DbHandle, input: GameQueryInput) -> Result<Vec<String>, String> {
    state.with(|conn| collections::query_ids(conn, &input))
}

/// Transactional batch import for PGN: per-game savepoints inside one batch
/// transaction, with player discovery, content-hash duplicate detection,
/// and a structured report (see `collections::import_games`).
/// Stage 7 Phase B: report what a metadata backfill would change for
/// records below the current extraction version. Performs no writes.
#[tauri::command]
pub fn db_metadata_backfill_dry_run(
    state: DbHandle,
) -> Result<MetadataBackfillDryRunReport, String> {
    state.with(|conn| game_metadata::metadata_backfill_dry_run(conn))
}

/// Stage 7 Phase C: production metadata backfill. Explicit invocation
/// only — verifies a backup first, then updates eligible records in
/// bounded batches with per-record transactions. Never automatic.
#[tauri::command]
pub fn db_metadata_backfill_run(state: DbHandle) -> Result<MetadataBackfillRunReport, String> {
    state.with(|conn| game_metadata::metadata_backfill_run(conn, &state.path, 100))
}

/// Distinct displayed values for one library column (filter-row
/// autocomplete), honouring the current library filters.
#[tauri::command]
pub fn db_game_column_values(
    state: DbHandle,
    input: GameColumnValuesInput,
) -> Result<Vec<String>, String> {
    state.with(|conn| collections::column_values(conn, &input))
}

/// The allowlisted advanced-filter fields, their operators, options and
/// autocomplete sources. The UI renders from this single source.
#[tauri::command]
pub fn db_filter_schema() -> Result<Vec<FilterFieldDef>, String> {
    Ok(advanced_filter::schema())
}

#[tauri::command]
pub fn db_game_import(
    state: DbHandle,
    games: Vec<GameInput>,
    collection_id: Option<String>,
    source: Option<String>,
    skip_duplicates: Option<bool>,
    provider_id: Option<String>,
    classification: Option<String>,
    provider: Option<String>,
    collection_ids: Option<Vec<String>>,
) -> Result<ImportReport, String> {
    let opts = collections::ImportOptions {
        source,
        skip_duplicates: skip_duplicates.unwrap_or(true),
    };
    let write = collections::GameWriteOptions {
        provider_id,
        classification,
        provider,
        collection_ids: collection_ids.unwrap_or_default(),
    };
    state.with(|conn| {
        collections::import_games_with_options(
            conn,
            collection_id.as_deref(),
            &games,
            &opts,
            &write,
        )
    })
}

// ------------------------------------------------------- online accounts

/// Link an online account to an existing player. An account is never a
/// player and never appears in the player list.
#[tauri::command]
pub fn db_online_account_create(
    state: DbHandle,
    input: OnlineAccountCreateInput,
) -> Result<OnlineAccount, String> {
    state.with(|conn| online_accounts::create(conn, &input))
}

/// Every online account, or the accounts of one player, each with its
/// synchronisation checkpoint.
#[tauri::command]
pub fn db_online_account_list(
    state: DbHandle,
    player_id: Option<String>,
) -> Result<Vec<OnlineAccountWithState>, String> {
    state.with(|conn| online_accounts::list(conn, player_id.as_deref()))
}

/// One account with its synchronisation checkpoint.
#[tauri::command]
pub fn db_online_account_get(
    state: DbHandle,
    id: String,
) -> Result<OnlineAccountWithState, String> {
    state.with(|conn| online_accounts::get_with_state(conn, &id))
}

/// Rename an account, attach its platform id, or enable/disable it.
#[tauri::command]
pub fn db_online_account_update(
    state: DbHandle,
    input: OnlineAccountUpdateInput,
) -> Result<OnlineAccount, String> {
    state.with(|conn| online_accounts::update(conn, &input))
}

/// The virtual library hierarchy, computed with SQL aggregates.
#[tauri::command]
pub fn db_library_tree(state: DbHandle) -> Result<LibraryTree, String> {
    state.with(library_tree::build)
}

/// Remove an online account with an explicit game-retention policy.
#[tauri::command]
pub fn db_online_account_delete(
    state: DbHandle,
    input: OnlineAccountDeleteInput,
) -> Result<(), String> {
    state.with(|conn| online_accounts::delete_with_mode(conn, &input))
}

/// The synchronisation checkpoint of one account.
#[tauri::command]
pub fn db_online_account_sync_state(
    state: DbHandle,
    account_id: String,
) -> Result<OnlineSyncState, String> {
    state.with(|conn| sync::state(conn, &account_id))
}

/// Patch the synchronisation checkpoint of one account.
#[tauri::command]
pub fn db_online_account_sync_state_update(
    state: DbHandle,
    input: OnlineSyncStateUpdateInput,
) -> Result<OnlineSyncState, String> {
    state.with(|conn| sync::update_state(conn, &input))
}

/// Store a batch of games fetched from an online platform. Duplicates are
/// rejected by the database (external id, then content hash); the account's
/// player is linked, the opponent never becomes one.
#[tauri::command]
pub fn db_online_games_import(
    state: DbHandle,
    input: OnlineGameImportInput,
) -> Result<OnlineImportReport, String> {
    state.with(|conn| sync::import_games(conn, &input))
}

/// Check a username against the platform and return its canonical identity.
/// This does not need an account row: the add form can validate a username
/// before creating anything.
#[tauri::command]
pub fn db_online_account_verify(
    _state: DbHandle,
    input: OnlineAccountVerifyInput,
) -> Result<OnlineAccountIdentity, String> {
    let platform = Platform::parse(&input.platform).map_err(|error| error.to_string())?;
    let http = ReqwestHttpClient::new()?;
    let identity = platform_sync::verify_account(&http, platform, &input.username)
        .map_err(|error| error.to_string())?;
    Ok(OnlineAccountIdentity {
        platform: identity.platform.as_str().to_string(),
        username: identity.username,
        platform_user_id: identity.platform_user_id,
    })
}

/// Fetch a small window of an account's games and return them in the import
/// shape, without storing anything. This is the milestone-4 end-to-end path:
/// validate the account, ask the adapter for games, convert them, show them.
///
/// Verifying also records the provider's stable id on the account when it was
/// missing (or changed), so later milestones can match renamed accounts by id
/// instead of by username.
#[tauri::command]
pub fn db_online_games_preview(
    state: DbHandle,
    input: OnlineGamesFetchInput,
) -> Result<OnlineGamesPreview, String> {
    let account = state.with(|conn| online_accounts::get(conn, &input.account_id))?;
    let platform = Platform::parse(&account.platform).map_err(|error| error.to_string())?;
    let window = GameWindow::new(input.since, input.until, input.max)
        .map_err(|error| error.to_string())?
        .newest_first();

    let http = ReqwestHttpClient::new()?;
    let identity = platform_sync::verify_account(&http, platform, &account.username)
        .map_err(|error| error.to_string())?;
    if account.platform_user_id.as_deref() != Some(identity.platform_user_id.as_str()) {
        let update = OnlineAccountUpdateInput {
            id: account.id.clone(),
            username: None,
            platform_user_id: Some(Some(identity.platform_user_id.clone())),
            enabled: None,
            initial_historical_limit: None,
        };
        state.with(|conn| online_accounts::update(conn, &update))?;
    }
    let games =
        platform_sync::fetch_games(&http, &identity, window).map_err(|error| error.to_string())?;

    Ok(OnlineGamesPreview {
        account_id: account.id,
        platform: platform.as_str().to_string(),
        username: identity.username,
        platform_user_id: Some(identity.platform_user_id),
        since: window.since,
        until: window.until,
        games,
    })
}

/// Minimum interval between non-terminal progress events. The retrieval
/// service already emits per batch (not per game); throttling the IPC/DOM
/// fan-out as well keeps a 100,000-game stream from turning into thousands of
/// webview messages. Terminal and stage-transition events are never delayed.
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

/// Batches sync progress before it reaches the webview.
struct ThrottledProgressEmitter<'a> {
    app: Option<&'a AppHandle>,
    account: &'a OnlineAccount,
    last_emit: Option<Instant>,
    last_stage: Option<String>,
}

impl<'a> ThrottledProgressEmitter<'a> {
    fn new(app: Option<&'a AppHandle>, account: &'a OnlineAccount) -> Self {
        Self {
            app,
            account,
            last_emit: None,
            last_stage: None,
        }
    }

    fn emit(&mut self, progress: &StreamProgress) {
        let phase = match progress.stage.as_str() {
            "completed" => "done",
            "failed" => "error",
            _ => "importing",
        };
        let stage = progress.stage.as_str();
        let terminal = progress.finished || phase != "importing";
        let stage_transition = matches!(
            stage,
            "started" | "downloading" | "receiving" | "connecting" | "completed" | "failed"
        ) && self.last_stage.as_deref() != Some(stage);
        let interval_elapsed = self
            .last_emit
            .map_or(true, |last| last.elapsed() >= PROGRESS_EMIT_INTERVAL);
        if !terminal && !stage_transition && !interval_elapsed {
            return;
        }

        let event = OnlineSyncProgressEvent {
            account_id: self.account.id.clone(),
            player_id: self.account.player_id.clone(),
            platform: self.account.platform.clone(),
            username: self.account.username.clone(),
            phase: phase.to_string(),
            stage: progress.stage.clone(),
            page: progress.page,
            pages: progress.page,
            fetched_games: progress.fetched_games,
            processed_games: progress.processed_games,
            imported_games: progress.imported_games,
            duplicate_games: progress.duplicate_games,
            failed_games: progress.failed_games,
            finished: progress.finished,
            resumed: progress.resumed,
            message: progress.message.clone(),
            metrics: progress.metrics.clone(),
        };
        if let Some(app) = self.app {
            let _ = app.emit(ONLINE_SYNC_EVENT, &event);
        }
        self.last_emit = Some(Instant::now());
        if matches!(
            stage,
            "started" | "downloading" | "receiving" | "connecting" | "completed" | "failed"
        ) {
            self.last_stage = Some(stage.to_string());
        }
    }
}

/// Synchronise one account: verify once, page through the platform from the
/// saved checkpoint, and store every page through the bulk importer.
///
/// The desktop command runs this on a dedicated thread, never on Tauri's main
/// loop or async runtime. A first run scans the whole history oldest-first; a
/// later run starts a small overlap before the newest stored game; an
/// interrupted run resumes from its cursor. The checkpoint is written after
/// every page, so a failure or restart loses at most the page in flight. The
/// database lock is never held during an HTTP request.
#[tauri::command]
pub async fn db_online_games_sync(
    app: AppHandle,
    state: DbHandle,
    input: OnlineGamesSyncInput,
) -> Result<OnlineGamesSyncReport, String> {
    // The legacy command keeps its report contract, but the work is now a
    // registered task: it has an id, is pollable from any view, and is guarded
    // against a duplicate run for the same account. The promise only waits for
    // the terminal status; closing a view does not cancel the task.
    let receipt = tasks::registry().start_account(Some(app), state, input)?;
    let status = tasks::registry()
        .wait_for_task(&receipt.task_id)
        .await
        .ok_or_else(|| format!("sync task {} disappeared", receipt.task_id))?;
    if status.status == "cancelled" {
        return Err(status
            .error
            .unwrap_or_else(|| "synchronisation cancelled".to_string()));
    }
    status.report.ok_or_else(|| {
        status
            .error
            .unwrap_or_else(|| "synchronisation failed".to_string())
    })
}

/// The blocking body of the account sync command. The browser bridge also
/// uses this directly on its own request thread, so it gets the same behaviour
/// without depending on a Tauri runtime.
pub fn sync_games_blocking(
    app: AppHandle,
    state: DbHandle,
    input: OnlineGamesSyncInput,
) -> Result<OnlineGamesSyncReport, String> {
    let cancel = cancel_registry().begin(&input.account_id);
    sync_games_blocking_with(Some(app), state, input, cancel, |_| {})
}

/// Ask a running synchronisation for this account to stop before its next
/// batch. Committed batches and their checkpoints are preserved. The task
/// manager knows whether this account belongs to a live task; legacy browser
/// runs fall back to the cancel registry token.
#[tauri::command]
pub fn db_online_sync_cancel(account_id: String) -> bool {
    tasks::registry().cancel_account(&account_id)
}

/// Start an account synchronisation without waiting for its report. The
/// returned id is the handle for polling, cancellation and progress events.
#[tauri::command]
pub fn db_online_sync_start_account(
    app: AppHandle,
    state: DbHandle,
    input: OnlineGamesSyncInput,
) -> Result<SyncTaskReceipt, String> {
    tasks::registry().start_account(Some(app), state, input)
}

/// Start an independent backfill of older games without waiting for its report.
#[tauri::command]
pub fn db_online_sync_start_backfill(
    app: AppHandle,
    state: DbHandle,
    input: OnlineBackfillInput,
) -> Result<SyncTaskReceipt, String> {
    tasks::registry().start_backfill(Some(app), state, input)
}

/// Start a player-level synchronisation without waiting for its report.
#[tauri::command]
pub fn db_online_sync_start_player(
    app: AppHandle,
    state: DbHandle,
    input: OnlinePlayerSyncInput,
) -> Result<SyncTaskReceipt, String> {
    tasks::registry().start_player(Some(app), state, input)
}

/// Poll one task from any page or component.
#[tauri::command]
pub fn db_online_sync_task_status(task_id: String) -> Option<SyncTaskStatus> {
    tasks::registry().status(&task_id)
}

/// Snapshot of every live and recently finished task.
#[tauri::command]
pub fn db_online_sync_task_list() -> Vec<SyncTaskStatus> {
    tasks::registry().list()
}

/// Explicitly cancel one task by id.
#[tauri::command]
pub fn db_online_sync_task_cancel(task_id: String) -> bool {
    tasks::registry().cancel_task(&task_id)
}

/// The account synchronisation shared by the single-account command and the
/// player-level run. The database lock is never held across an HTTP request.
fn sync_account(
    app: AppHandle,
    state: DbHandle,
    input: OnlineGamesSyncInput,
) -> Result<OnlineGamesSyncReport, String> {
    let account = state.with(|conn| online_accounts::get(conn, &input.account_id))?;
    let cancel = cancel_registry().begin(&account.id);
    sync_account_with(Some(app), state, input, account, cancel, |_| {})
}

/// Blocking body used by the task manager. It accepts an existing cancel token
/// so a task is cancellable from the moment it is accepted, and an observer so
/// the task state can record progress without depending on Tauri events.
pub fn sync_games_blocking_with<O>(
    app: Option<AppHandle>,
    state: DbHandle,
    input: OnlineGamesSyncInput,
    cancel: CancelToken,
    observe: O,
) -> Result<OnlineGamesSyncReport, String>
where
    O: FnMut(&StreamProgress),
{
    let account = state.with(|conn| online_accounts::get(conn, &input.account_id))?;
    sync_account_with(app, state, input, account, cancel, observe)
}

fn sync_account_with<O>(
    app: Option<AppHandle>,
    state: DbHandle,
    input: OnlineGamesSyncInput,
    account: OnlineAccount,
    cancel: CancelToken,
    mut observe: O,
) -> Result<OnlineGamesSyncReport, String>
where
    O: FnMut(&StreamProgress),
{
    let platform = Platform::parse(&account.platform).map_err(|error| error.to_string())?;
    let http = ReqwestHttpClient::new()?;

    // Validate the bounds once for both providers. Chess.com snaps them to
    // whole months, because an archive is indivisible; Lichess uses them as
    // second-precision bounds.
    GameWindow::new(input.since, input.until, Some(1)).map_err(|error| error.to_string())?;

    let checkpoint = state.with(|conn| sync::state(conn, &account.id))?;

    // Capture the run identity before `input` is moved into the store closure.
    let run_mode = input.mode().to_string();
    let backfill = run_mode == SYNC_MODE_BACKFILL;
    let run_backfill_limit = match input.backfill_limit {
        Some(limit) => Some(validate_backfill_limit(limit)?),
        None if backfill => return Err("a backfill needs a game limit".into()),
        None => None,
    };

    // Show "Syncing…" immediately, even before the first request returns.
    // Best-effort: a failed marker must not stop the actual synchronisation.
    let _ = state.with(|conn| platform_sync::importer::mark_running(conn, &account.id));

    let mut emitter = ThrottledProgressEmitter::new(app.as_ref(), &account);
    // The task observer sees every batch; only the webview fan-out is
    // throttled. This keeps pollable task state current without more events.
    let mut on_progress = |progress: &StreamProgress| {
        observe(progress);
        emitter.emit(progress);
    };

    let identity = match platform_sync::verify_account(&http, platform, &account.username) {
        Ok(identity) => identity,
        Err(error) => {
            let message = error.to_string();
            let _ = state
                .with(|conn| platform_sync::importer::record_failure(conn, &account.id, &message));
            on_progress(&StreamProgress {
                stage: "failed".into(),
                message: Some(message.clone()),
                ..StreamProgress::default()
            });
            cancel_registry().end(&account.id);
            return Err(message);
        }
    };

    let account_for_store = account.clone();
    let state_for_store = state.clone();
    let mut store = move |batch, page| {
        state_for_store.with(|conn| {
            platform_sync::importer::store_batch(
                conn,
                &account_for_store,
                input.collection_id.as_deref(),
                input.source.clone(),
                batch,
                page,
            )
        })
    };

    let outcome = match platform {
        Platform::Lichess => {
            let options =
                platform_sync::service::SyncOptions::new(input.max, input.since, input.until);
            let plan = if backfill {
                let limit = run_backfill_limit
                    .ok_or_else(|| "a backfill needs a game limit".to_string())?;
                platform_sync::service::plan_backfill(&checkpoint, options, limit)
            } else {
                let limit = validate_history_limit(account.initial_historical_limit)?;
                platform_sync::service::plan_normal(&checkpoint, options, limit)
            };
            let async_http = AsyncHttpClient::new()?;
            let mut progress = |progress: &StreamProgress| on_progress(progress);
            platform_sync::service::run_lichess_stream(
                &identity,
                &plan,
                &async_http,
                &cancel,
                &mut store,
                &mut progress,
            )
        }
        Platform::ChessCom => {
            let archive_options =
                platform_sync::service::ArchiveOptions::new(input.since, input.until);
            let plan = if backfill {
                let limit = run_backfill_limit
                    .ok_or_else(|| "a backfill needs a game limit".to_string())?;
                platform_sync::service::plan_archives_backfill(&checkpoint, archive_options, limit)
            } else {
                let limit = validate_history_limit(account.initial_historical_limit)?;
                platform_sync::service::plan_archives_normal(&checkpoint, archive_options, limit)
            };
            let client = ChessComClient::new(&http);
            let async_http = AsyncHttpClient::new()?;
            let account_for_cache = account.clone();
            let state_for_cache = state.clone();

            let mut list = || client.archives(&identity);
            // Cached validators are read on the caller thread before a worker
            // is scheduled; the async fetch never touches the database.
            let mut validators = move |month: ArchiveMonth| {
                state_for_cache
                    .with(|conn| {
                        sync::archive_validators(conn, &account_for_cache.id, &month.key())
                    })
                    .ok()
                    .flatten()
            };
            let identity_for_fetch = identity.clone();
            let fetch = move |month: ArchiveMonth,
                              validators: Option<crate::db::sync::ArchiveValidators>,
                              fetch_cancel: platform_sync::cancel::CancelToken|
                  -> platform_sync::service::ArchiveFuture {
                let http = async_http.clone();
                let identity = identity_for_fetch.clone();
                Box::pin(async move {
                    if fetch_cancel.is_cancelled() {
                        return Err(platform_sync::PlatformError::new(
                            platform_sync::PlatformErrorKind::Provider,
                            "synchronisation cancelled by the user",
                        ));
                    }
                    let request = platform_sync::chesscom::archive_request(
                        platform_sync::chesscom::BASE_URL,
                        &identity,
                        month,
                        validators.as_ref(),
                    )?;
                    let response = tokio::select! {
                        response = http.get_body(&request) => response.map_err(|message| {
                            platform_sync::PlatformError::new(
                                platform_sync::PlatformErrorKind::Network,
                                message,
                            )
                        })?,
                        _ = platform_sync::service::wait_for_cancel(&fetch_cancel) => {
                            return Err(platform_sync::PlatformError::new(
                                platform_sync::PlatformErrorKind::Provider,
                                "synchronisation cancelled by the user",
                            ));
                        }
                    };
                    platform_sync::chesscom::check_status(
                        response.status,
                        &response.headers,
                        &identity.username,
                    )?;
                    let fetched = platform_sync::chesscom::parse_archive_response(
                        response,
                        &identity,
                        month,
                        validators.as_ref(),
                    )?;
                    Ok(platform_sync::importer::FetchedBatch::archive(
                        identity,
                        fetched.games,
                        platform_sync::importer::FetchedArchive {
                            month: month.key(),
                            validators: fetched.validators,
                        },
                    ))
                })
            };
            let mut progress = |progress: &StreamProgress| on_progress(progress);
            let options = platform_sync::service::ArchiveQueueOptions {
                concurrency: archive_options.concurrency,
                ..platform_sync::service::ArchiveQueueOptions::default()
            };
            platform_sync::service::run_archive_queue(
                &identity,
                plan,
                options,
                &cancel,
                &mut list,
                &mut validators,
                fetch,
                &mut store,
                &mut progress,
            )
        }
    };

    match outcome {
        Ok(outcome) => {
            // Streaming already emitted the terminal event with metrics.
            if outcome.metrics.is_none() {
                on_progress(&StreamProgress {
                    stage: "completed".into(),
                    page: outcome.pages,
                    fetched_games: outcome.fetched_games,
                    imported_games: outcome.import.imported_games,
                    duplicate_games: outcome.import.duplicate_games,
                    failed_games: outcome.import.failed_games,
                    finished: true,
                    resumed: outcome.resumed,
                    ..StreamProgress::default()
                });
            }
            cancel_registry().end(&account.id);
            Ok(OnlineGamesSyncReport {
                account_id: account.id.clone(),
                platform: identity.platform.as_str().to_string(),
                username: identity.username.clone(),
                platform_user_id: identity.platform_user_id.clone(),
                fetched_games: outcome.fetched_games,
                pages: outcome.pages,
                resumed: outcome.resumed,
                mode: run_mode,
                backfill_limit: run_backfill_limit,
                import: outcome.import,
                sync: outcome.sync,
            })
        }
        Err(failure) => {
            let _ = state.with(|conn| {
                platform_sync::importer::record_failure(conn, &account.id, &failure.message)
            });
            if platform != Platform::Lichess {
                on_progress(&StreamProgress {
                    stage: "failed".into(),
                    page: failure.pages,
                    finished: false,
                    resumed: failure.resumed,
                    message: Some(failure.message.clone()),
                    ..StreamProgress::default()
                });
            }
            cancel_registry().end(&account.id);
            Err(failure.message)
        }
    }
}

/// Synchronise every enabled online account of one player, one after another.
///
/// Like the account command, the whole run is dispatched to a dedicated
/// thread; only the small result report crosses back to Tauri. This is the
/// "Update player" action: only the accounts linked to `player_id` are
/// selected (the query filters by player and `enabled = 1`), so updating John
/// can never touch Peter. Each account keeps its own checkpoint, progress
/// events and errors; one failing account does not stop the run, and the
/// report says what happened to each.
#[tauri::command]
pub async fn db_online_player_sync(
    app: AppHandle,
    state: DbHandle,
    input: OnlinePlayerSyncInput,
) -> Result<OnlinePlayerSyncReport, String> {
    let receipt = tasks::registry().start_player(Some(app), state, input)?;
    let status = tasks::registry()
        .wait_for_task(&receipt.task_id)
        .await
        .ok_or_else(|| format!("player sync task {} disappeared", receipt.task_id))?;
    if status.status == "cancelled" {
        return Err(status
            .error
            .unwrap_or_else(|| "synchronisation cancelled".to_string()));
    }
    status.player_report.ok_or_else(|| {
        status
            .error
            .unwrap_or_else(|| "synchronisation failed".to_string())
    })
}

/// Blocking body shared with the browser bridge.
pub fn sync_player_blocking(
    app: AppHandle,
    state: DbHandle,
    input: OnlinePlayerSyncInput,
) -> Result<OnlinePlayerSyncReport, String> {
    // A stale player id in the UI should be a clear error, not an empty run.
    state.with(|conn| players::get(conn, &input.player_id))?;
    let accounts =
        state.with(|conn| online_accounts::enabled_for_player(conn, &input.player_id))?;

    Ok(platform_sync::service::run_player(
        &input.player_id,
        accounts,
        |account| {
            sync_account(
                app.clone(),
                state.clone(),
                OnlineGamesSyncInput {
                    account_id: account.id.clone(),
                    since: None,
                    until: None,
                    max: None,
                    collection_id: None,
                    source: None,
                    mode: Some(SYNC_MODE_NORMAL.to_string()),
                    backfill_limit: None,
                },
            )
        },
    ))
}

// ------------------------------------------------------ engine profiles

#[tauri::command]
pub fn db_engine_profile_register(
    state: DbHandle,
    input: EngineProfileInput,
) -> Result<EngineProfile, String> {
    state.with(|conn| engine_profiles::register(conn, &input))
}

#[tauri::command]
pub fn db_engine_profile_list(state: DbHandle) -> Result<Vec<EngineProfile>, String> {
    state.with(engine_profiles::list)
}

#[tauri::command]
pub fn db_engine_profile_get(state: DbHandle, id: String) -> Result<EngineProfile, String> {
    state.with(|conn| engine_profiles::get(conn, &id))
}

#[tauri::command]
pub fn db_engine_profile_update_metadata(
    state: DbHandle,
    input: EngineProfileMetadataInput,
) -> Result<EngineProfile, String> {
    state.with(|conn| engine_profiles::update_metadata(conn, &input))
}

#[tauri::command]
pub fn db_engine_profile_check(state: DbHandle, id: String) -> Result<EngineProfile, String> {
    state.with(|conn| engine_profiles::check_availability(conn, &id))
}

#[tauri::command]
pub fn db_engine_profile_observe(
    state: DbHandle,
    id: String,
    observation: EngineObservation,
) -> Result<EngineProfile, String> {
    state.with(|conn| engine_profiles::observe(conn, &id, &observation))
}

// --------------------------------------------------- user-managed engines

#[tauri::command]
pub fn db_engine_list(state: DbHandle) -> Result<Vec<EngineConfig>, String> {
    state.with(engines::list)
}

#[tauri::command]
pub fn db_engine_get(state: DbHandle, id: String) -> Result<EngineConfig, String> {
    state.with(|conn| engines::get(conn, &id))
}

#[tauri::command]
pub fn db_engine_create(state: DbHandle, input: EngineConfigInput) -> Result<EngineConfig, String> {
    state.with(|conn| engines::create(conn, &input))
}

#[tauri::command]
pub fn db_engine_update(
    state: DbHandle,
    input: EngineConfigUpdate,
) -> Result<EngineConfig, String> {
    state.with(|conn| engines::update(conn, &input))
}

#[tauri::command]
pub fn db_engine_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| engines::delete(conn, &id))
}

#[tauri::command]
pub fn db_engine_check(state: DbHandle, id: String) -> Result<EngineConfig, String> {
    state.with(|conn| engines::check(conn, &id))
}

/// Saved per-engine UCI option values (explicit user preferences only;
/// absence of a row means "engine default").
#[tauri::command]
pub fn db_engine_options_get(
    state: DbHandle,
    id: String,
) -> Result<Vec<EngineOptionValue>, String> {
    state.with(|conn| engines::option_values(conn, &id))
}

#[tauri::command]
pub fn db_engine_options_set(
    state: DbHandle,
    input: EngineOptionValuesInput,
) -> Result<Vec<EngineOptionValue>, String> {
    state.with(|conn| engines::set_option_values(conn, &input))
}

#[tauri::command]
pub fn db_engine_options_reset(
    state: DbHandle,
    id: String,
) -> Result<Vec<EngineOptionValue>, String> {
    state.with(|conn| engines::reset_option_values(conn, &id))
}

// ------------------------------------------------------ analysis datasets

#[tauri::command]
pub fn db_analysis_dataset_create(
    state: DbHandle,
    input: AnalysisDatasetInput,
) -> Result<AnalysisDataset, String> {
    state.with(|conn| analysis_datasets::create(conn, &input))
}

#[tauri::command]
pub fn db_analysis_dataset_get(state: DbHandle, id: String) -> Result<AnalysisDataset, String> {
    state.with(|conn| analysis_datasets::get(conn, &id))
}

#[tauri::command]
pub fn db_analysis_dataset_list(
    state: DbHandle,
    game_id: String,
) -> Result<Vec<AnalysisDataset>, String> {
    state.with(|conn| analysis_datasets::list_for_game(conn, &game_id))
}

#[tauri::command]
pub fn db_analysis_dataset_list_for_profile(
    state: DbHandle,
    engine_profile_id: String,
) -> Result<Vec<AnalysisDataset>, String> {
    state.with(|conn| analysis_datasets::list_for_profile(conn, &engine_profile_id))
}

#[tauri::command]
pub fn db_analysis_dataset_incomplete(state: DbHandle) -> Result<Vec<AnalysisDataset>, String> {
    state.with(analysis_datasets::list_incomplete)
}

#[tauri::command]
pub fn db_analysis_dataset_update_status(
    state: DbHandle,
    input: AnalysisDatasetStatusInput,
) -> Result<AnalysisDataset, String> {
    state.with(|conn| analysis_datasets::update_status(conn, &input.id, input.status))
}

#[tauri::command]
pub fn db_analysis_dataset_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| analysis_datasets::delete(conn, &id))
}

// ------------------------------------------------- occurrence-based analyses

#[tauri::command]
pub fn db_game_analysis_save(
    state: DbHandle,
    input: GameAnalysisSaveInput,
) -> Result<GameAnalysisSaveResult, String> {
    state.with(|conn| occurrence_analyses::save_game_with_analyses(conn, &input))
}

#[tauri::command]
pub fn db_game_analyses_load(
    state: DbHandle,
    game_id: String,
) -> Result<GameAnalysesBundle, String> {
    state.with(|conn| occurrence_analyses::load_game_analyses(conn, &game_id))
}

#[tauri::command]
pub fn db_game_analysis_load(
    state: DbHandle,
    analysis_id: String,
) -> Result<SelectedGameAnalysis, String> {
    state.with(|conn| occurrence_analyses::load_selected_analysis(conn, &analysis_id))
}

#[tauri::command]
pub fn db_game_analysis_reusable_prefix(
    state: DbHandle,
    input: ReusablePrefixInput,
) -> Result<ReusableAnalysisPrefix, String> {
    state.with(|conn| occurrence_analyses::reusable_prefix(conn, &input))
}

// ------------------------------------------------------- player statistics
// Data foundation for chess analytics: per game in scope, the replayed
// mainline, the single automatically selected occurrence analysis (or an
// explicit profile's best) and its qualifying checkpoints. Metric
// calculation itself lives in TypeScript; see `db::statistics`.

#[tauri::command]
pub fn db_statistics_player_games(
    state: DbHandle,
    input: PlayerEvaluationGamesInput,
) -> Result<PlayerEvaluationGamesResult, String> {
    state.with(|conn| statistics::load_player_games(conn, &input))
}

// ----------------------------------------------------- position evaluations

#[tauri::command]
pub fn db_position_evaluation_save(
    state: DbHandle,
    input: EvaluationCheckpointInput,
) -> Result<EvaluationCheckpoint, String> {
    state.with(|conn| position_evaluations::save_checkpoint(conn, &input))
}

#[tauri::command]
pub fn db_position_evaluation_accept(
    state: DbHandle,
    id: String,
) -> Result<EvaluationCheckpoint, String> {
    state.with(|conn| position_evaluations::accept_checkpoint(conn, &id))
}

#[tauri::command]
pub fn db_position_evaluation_latest(
    state: DbHandle,
    analysis_id: String,
    position_key: String,
) -> Result<Option<EvaluationCheckpoint>, String> {
    state.with(|conn| position_evaluations::latest(conn, &analysis_id, &position_key))
}

#[tauri::command]
pub fn db_position_evaluation_accepted(
    state: DbHandle,
    analysis_id: String,
    position_key: String,
) -> Result<Option<EvaluationCheckpoint>, String> {
    state.with(|conn| position_evaluations::accepted(conn, &analysis_id, &position_key))
}

#[tauri::command]
pub fn db_position_evaluation_best(
    state: DbHandle,
    game_id: String,
    engine_profile_id: String,
    position_key: String,
) -> Result<Option<EvaluationCheckpoint>, String> {
    state.with(|conn| {
        position_evaluations::best_for_game(conn, &game_id, &engine_profile_id, &position_key)
    })
}

#[tauri::command]
pub fn db_position_evaluation_best_batch(
    state: DbHandle,
    game_id: String,
    engine_profile_id: String,
    position_keys: Vec<String>,
) -> Result<Vec<EvaluationCheckpoint>, String> {
    state.with(|conn| {
        position_evaluations::best_for_game_positions(
            conn,
            &game_id,
            &engine_profile_id,
            &position_keys,
        )
    })
}

#[tauri::command]
pub fn db_position_evaluation_history(
    state: DbHandle,
    analysis_id: String,
    position_key: String,
) -> Result<Vec<EvaluationCheckpoint>, String> {
    state.with(|conn| position_evaluations::history(conn, &analysis_id, &position_key))
}

#[tauri::command]
pub fn db_position_evaluation_missing(
    state: DbHandle,
    analysis_id: String,
    positions: Vec<PositionStub>,
) -> Result<Vec<PositionStub>, String> {
    state.with(|conn| position_evaluations::missing_positions(conn, &analysis_id, &positions))
}

#[tauri::command]
pub fn db_position_evaluation_summary(
    state: DbHandle,
    analysis_id: String,
    position_key: String,
) -> Result<PositionEvaluationSummary, String> {
    state.with(|conn| position_evaluations::summary(conn, &analysis_id, &position_key))
}

#[tauri::command]
pub fn db_position_evaluation_requiring_depth(
    state: DbHandle,
    analysis_id: String,
    target_depth: u32,
) -> Result<Vec<PositionEvaluationSummary>, String> {
    state.with(|conn| position_evaluations::requiring_depth(conn, &analysis_id, target_depth))
}

// ------------------------------------------------------------- positions

#[tauri::command]
pub fn db_position_create(
    state: DbHandle,
    fen: String,
    name: Option<String>,
    description: Option<String>,
    difficulty: Option<i64>,
    folder_id: Option<String>,
    tree_pgn: Option<String>,
) -> Result<Position, String> {
    state.with(|conn| {
        positions::create(
            conn,
            name.as_deref(),
            &fen,
            description.as_deref(),
            difficulty,
            folder_id.as_deref(),
            tree_pgn.as_deref(),
        )
    })
}

#[tauri::command]
pub fn db_position_query(
    state: DbHandle,
    input: PositionQueryInput,
) -> Result<PositionQueryResult, String> {
    state.with(|conn| positions::query(conn, &input))
}

#[tauri::command]
pub fn db_position_get(state: DbHandle, id: String) -> Result<Position, String> {
    state.with(|conn| positions::get(conn, &id))
}

#[tauri::command]
pub fn db_position_list(
    state: DbHandle,
    folder_id: Option<String>,
    tag_id: Option<String>,
    stm: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<Position>, String> {
    state.with(|conn| {
        positions::list(
            conn,
            folder_id.as_deref(),
            tag_id.as_deref(),
            stm.as_deref(),
            limit.unwrap_or(50),
            offset.unwrap_or(0),
        )
    })
}

#[tauri::command]
pub fn db_position_update(state: DbHandle, input: PositionUpdateInput) -> Result<Position, String> {
    state.with(|conn| positions::update(conn, &input))
}

#[tauri::command]
pub fn db_position_move(
    state: DbHandle,
    id: String,
    folder_id: Option<String>,
) -> Result<Position, String> {
    state.with(|conn| positions::move_to(conn, &id, folder_id.as_deref()))
}

#[tauri::command]
pub fn db_position_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| positions::delete(conn, &id))
}

// --------------------------------------------------------------- studies

#[tauri::command]
pub fn db_study_create(
    state: DbHandle,
    input: StudyCreateInput,
) -> Result<StudyWithPositions, String> {
    state.with(|conn| studies::create_with_position(conn, &input))
}

#[tauri::command]
pub fn db_study_query(state: DbHandle, input: StudyQueryInput) -> Result<Vec<Study>, String> {
    state.with(|conn| studies::query(conn, &input))
}

#[tauri::command]
pub fn db_study_get(state: DbHandle, id: String) -> Result<StudyWithPositions, String> {
    state.with(|conn| studies::get_with_positions(conn, &id))
}

#[tauri::command]
pub fn db_study_update(state: DbHandle, input: StudyUpdateInput) -> Result<Study, String> {
    state.with(|conn| studies::update(conn, &input))
}

#[tauri::command]
pub fn db_study_move(
    state: DbHandle,
    id: String,
    folder_id: Option<String>,
) -> Result<Study, String> {
    state.with(|conn| studies::move_to(conn, &id, folder_id.as_deref()))
}

#[tauri::command]
pub fn db_study_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| studies::delete(conn, &id))
}

#[tauri::command]
pub fn db_study_position_add(
    state: DbHandle,
    input: StudyPositionCreateInput,
) -> Result<StudyPosition, String> {
    state.with(|conn| studies::position_add(conn, &input))
}

#[tauri::command]
pub fn db_study_position_update(
    state: DbHandle,
    input: StudyPositionUpdateInput,
) -> Result<StudyPosition, String> {
    state.with(|conn| studies::position_update(conn, &input))
}

#[tauri::command]
pub fn db_study_position_remove(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| studies::position_remove(conn, &id))
}

#[tauri::command]
pub fn db_study_position_reorder(
    state: DbHandle,
    study_id: String,
    position_id: String,
    to_index: i64,
) -> Result<(), String> {
    state.with(|conn| studies::position_reorder(conn, &study_id, &position_id, to_index))
}

// ------------------------------------------------------------------ tags

#[tauri::command]
pub fn db_tag_create(state: DbHandle, name: String) -> Result<Tag, String> {
    state.with(|conn| tags::create(conn, &name))
}

#[tauri::command]
pub fn db_tag_list(state: DbHandle, query: Option<String>) -> Result<Vec<Tag>, String> {
    state.with(|conn| tags::list(conn, query.as_deref()))
}

#[tauri::command]
pub fn db_tag_list_with_counts(state: DbHandle) -> Result<Vec<TagWithCount>, String> {
    state.with(tags::list_with_counts)
}

#[tauri::command]
pub fn db_tag_rename(state: DbHandle, id: String, name: String) -> Result<Tag, String> {
    state.with(|conn| tags::rename(conn, &id, &name))
}

#[tauri::command]
pub fn db_tag_delete(state: DbHandle, id: String) -> Result<(), String> {
    state.with(|conn| tags::delete(conn, &id))
}

#[tauri::command]
pub fn db_tag_attach(
    state: DbHandle,
    tag_id: String,
    position_id: Option<String>,
    study_id: Option<String>,
) -> Result<(), String> {
    state.with(|conn| tags::attach(conn, &tag_id, position_id.as_deref(), study_id.as_deref()))
}

#[tauri::command]
pub fn db_tag_detach(
    state: DbHandle,
    tag_id: String,
    position_id: Option<String>,
    study_id: Option<String>,
) -> Result<(), String> {
    state.with(|conn| tags::detach(conn, &tag_id, position_id.as_deref(), study_id.as_deref()))
}

#[tauri::command]
pub fn db_tag_list_for(
    state: DbHandle,
    position_id: Option<String>,
    study_id: Option<String>,
) -> Result<Vec<Tag>, String> {
    state.with(|conn| tags::list_for(conn, position_id.as_deref(), study_id.as_deref()))
}

// ---------------------------------------------------------------- tests

#[cfg(test)]
pub(crate) fn open_test_db() -> Connection {
    let conn = Connection::open_in_memory().expect("in-memory db");
    conn.busy_timeout(Duration::from_secs(5))
        .expect("busy timeout");
    conn.execute_batch("PRAGMA foreign_keys = ON;")
        .expect("foreign keys");
    migrate::init_schema(&conn, Path::new(":memory:")).expect("schema");
    conn
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_path(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "knightmare-db-test-{}-{tag}.db",
            std::process::id()
        ))
    }

    fn cleanup(path: &Path) {
        for suffix in [
            "",
            "-wal",
            "-shm",
            ".backup-v1",
            ".backup-v2",
            ".backup-v3",
            ".backup-v4",
            ".backup-v5",
            ".backup-v6",
            ".backup-v7",
            ".backup-v8",
            ".backup-v9",
            ".backup-v10",
            ".backup-v11",
            ".backup-v12",
            ".backup-v13",
            ".backup-v14",
            ".backup-v15",
            ".backup-v16",
        ] {
            let mut os = path.as_os_str().to_owned();
            os.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(os));
        }
    }

    /// A v5 database (players, games, analysis tables) migrates to the
    /// online-account schema without losing anything: the old games keep
    /// working, their provenance stays empty, and the new tables and
    /// constraints behave.
    #[test]
    fn v5_database_migrates_to_online_accounts_without_losing_data() {
        let path = temp_path("v5-to-v6");
        cleanup(&path);
        let (player_id, game_id) = {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..5]).expect("v5");
            let player_id: String = conn
                .query_row(
                    "INSERT INTO players (name, name_norm, created_at, modified_at)
                 VALUES ('John', 'john', 1, 1) RETURNING id",
                    [],
                    |row| row.get(0),
                )
                .expect("player");
            let game_id: String = conn
                .query_row(
                    "INSERT INTO games (white_id, white_name, black_name, result, pgn,
                                created_at, modified_at)
                 VALUES (?1, 'John', 'Opponent', '1-0', '1. e4 e5 1-0', 1, 1) RETURNING id",
                    rusqlite::params![player_id],
                    |row| row.get(0),
                )
                .expect("game");
            (player_id, game_id)
        };
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v6");
            assert_eq!(
                migrate::current_version(&conn).expect("version") as usize,
                migrate::MIGRATIONS.len()
            );

            // The old game survives, with empty provenance.
            let game = collections::get_game(&conn, &game_id).expect("game survives");
            assert_eq!(game.pgn, "1. e4 e5 1-0");
            assert_eq!(game.white_name.as_deref(), Some("John"));
            assert!(game.source_platform.is_none());
            assert!(game.external_game_id.is_none());
            assert!(game.imported_via_account_id.is_none());

            // The player is still there and can carry an account.
            let account = online_accounts::create(
                &conn,
                &OnlineAccountCreateInput {
                    player_id: player_id.clone(),
                    platform: "lichess".into(),
                    username: "john123".into(),
                    platform_user_id: None,
                    initial_historical_limit: None,
                },
            )
            .expect("account");
            assert_eq!(account.player_id, player_id);

            // The unique index refuses the same online game twice.
            let insert = |external: &str| -> Result<String, String> {
                conn.query_row(
                    "INSERT INTO games (source_platform, external_game_id, pgn, created_at, modified_at)
                 VALUES ('lichess', ?1, '1. e4 e5 1-0', 1, 1) RETURNING id",
                    rusqlite::params![external],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())
            };
            insert("abc123").expect("first insert");
            assert!(
                insert("abc123").is_err(),
                "the same online game must not be stored twice"
            );
            insert("def456").expect("another game");
        }
        cleanup(&path);
    }

    #[test]
    fn v7_database_migrates_to_v8_without_replaying_checkpoints() {
        let path = temp_path("v7-to-v8");
        cleanup(&path);
        {
            // A real file, left at the previous release's schema with an
            // in-progress account and imported games. V8 must upgrade it in
            // place without touching any of those rows.
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..7]).expect("v7");
            conn.execute(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at)
                 VALUES ('p-v7', 'John', 'john', 1, 1)",
                [],
            )
            .expect("player");
            conn.execute(
                "INSERT INTO online_accounts
                   (id, player_id, platform, username, username_norm,
                    platform_user_id, enabled, created_at, modified_at)
                 VALUES ('acc-v7', 'p-v7', 'lichess', 'john123', 'john123',
                         'john123', 1, 1, 1)",
                [],
            )
            .expect("account");
            conn.execute(
                "INSERT INTO online_account_sync_state
                   (online_account_id, last_successful_sync, latest_game_timestamp,
                    provider_cursor, initial_import_complete, sync_status,
                    last_error, games_imported, updated_at)
                 VALUES ('acc-v7', 1700000000000, 1788000000, '2026-09', 1,
                         'complete', 'an old, already reported error', 37, 123)",
                [],
            )
            .expect("checkpoint");
            conn.execute(
                "INSERT INTO games
                   (id, white_id, white_name, black_name, result, pgn,
                    created_at, modified_at, source_platform, external_game_id,
                    imported_via_account_id)
                 VALUES ('g-v7', 'p-v7', 'John', 'Opponent', '1-0', '1. e4 e5 1-0',
                         1, 1, 'lichess', 'v7-game', 'acc-v7')",
                [],
            )
            .expect("game");
            conn.execute(
                "INSERT INTO online_archive_cache
                   (online_account_id, month, etag, last_modified, updated_at)
                 VALUES ('acc-v7', '2026-09', 'W/\"v7\"', 'yesterday', 1)",
                [],
            )
            .expect("archive validators");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v8");
            assert_eq!(
                migrate::current_version(&conn).expect("version") as usize,
                migrate::MIGRATIONS.len()
            );

            let account = online_accounts::get(&conn, "acc-v7").expect("account survives");
            assert_eq!(account.initial_historical_limit, 10_000);
            assert_eq!(account.platform_user_id.as_deref(), Some("john123"));

            let saved = sync::state(&conn, "acc-v7").expect("checkpoint survives");
            assert_eq!(saved.last_successful_sync, Some(1_700_000_000_000));
            assert_eq!(saved.latest_game_timestamp, Some(1_788_000_000));
            assert_eq!(saved.provider_cursor.as_deref(), Some("2026-09"));
            assert_eq!(saved.games_imported, 37);
            assert_eq!(saved.sync_status, "complete");
            assert_eq!(
                saved.last_error.as_deref(),
                Some("an old, already reported error")
            );
            assert!(saved.initial_import_complete);
            // The new checkpoints start empty: an upgraded account is not
            // silently told that its bounded import or backfill is finished.
            assert!(!saved.initial_limit_complete);
            assert_eq!(saved.initial_limit_progress, 0);
            assert_eq!(saved.oldest_game_timestamp, None);
            assert_eq!(saved.oldest_provider_cursor, None);
            assert!(!saved.oldest_backfill_complete);
            assert!(!saved.backfill_active);
            assert_eq!(saved.backfill_target, None);
            assert_eq!(saved.backfill_progress, 0);

            let game = collections::get_game(&conn, "g-v7").expect("game survives");
            assert_eq!(game.external_game_id.as_deref(), Some("v7-game"));
            assert_eq!(game.imported_via_account_id.as_deref(), Some("acc-v7"));
            let validators = sync::archive_validators(&conn, "acc-v7", "2026-09")
                .expect("validators")
                .expect("validators survive");
            assert_eq!(validators.etag.as_deref(), Some(r#"W/"v7""#));
        }
        let mut backup = path.as_os_str().to_owned();
        backup.push(".backup-v7");
        let backup = PathBuf::from(backup);
        assert!(backup.exists(), "V8 must back up the V7 file first");
        {
            let conn = Connection::open(&backup).expect("open backup");
            assert_eq!(migrate::current_version(&conn).expect("version"), 7);
            assert!(
                conn.prepare("SELECT initial_historical_limit FROM online_accounts LIMIT 1")
                    .is_err(),
                "the backup must retain the V7 schema"
            );
        }
        cleanup(&path);
    }

    #[test]
    fn v8_database_migrates_to_v9_without_changing_games_or_checkpoints() {
        let path = temp_path("v8-to-v9");
        cleanup(&path);
        let (ids, before_sync, provider_id) = {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..8]).expect("v8");
            conn.execute(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at)
                 VALUES ('p-v8', 'John', 'john', 1, 1)",
                [],
            )
            .expect("player");
            conn.execute(
                "INSERT INTO game_collections (id, name, created_at, modified_at)
                 VALUES ('c-v8', 'Classical', 1, 1)",
                [],
            )
            .expect("collection");
            conn.execute(
                "INSERT INTO online_accounts
                   (id, player_id, platform, username, username_norm,
                    platform_user_id, enabled, initial_historical_limit, created_at, modified_at)
                 VALUES ('acc-v8', 'p-v8', 'lichess', 'john123', 'john123',
                         'stable-john', 1, 10000, 1, 1)",
                [],
            )
            .expect("account");
            conn.execute(
                "INSERT INTO online_account_sync_state
                   (online_account_id, last_successful_sync, latest_game_timestamp,
                    provider_cursor, initial_import_complete, initial_limit_complete,
                    initial_limit_progress, oldest_game_timestamp, oldest_provider_cursor,
                    oldest_backfill_complete, backfill_active, backfill_target,
                    backfill_progress, sync_status, last_error, games_imported, updated_at)
                 VALUES ('acc-v8', 1700000000000, 1788000100, '2026-09', 0, 1, 4000,
                         1700000000, '2007-06', 0, 1, 5000, 1200,
                         'running', NULL, 4000, 123)",
                [],
            )
            .expect("checkpoint");
            // A manually added game, a PGN import and two online imports.
            conn.execute(
                "INSERT INTO games (id, white_id, white_name, black_name, result, pgn,
                                    created_at, modified_at)
                 VALUES ('g-manual', 'p-v8', 'John', 'Opponent', '1-0', '1. e4 1-0', 1, 1)",
                [],
            )
            .expect("manual game");
            conn.execute(
                "INSERT INTO games (id, white_name, black_name, result, pgn,
                                    source, imported_at, created_at, modified_at)
                 VALUES ('g-pgn', 'John', 'Opponent', '1-0', '1. d4 d5 1-0',
                         'Extern.pgn', 500, 1, 1)",
                [],
            )
            .expect("pgn game");
            conn.execute(
                "INSERT INTO games (id, white_id, white_name, black_name, result, pgn,
                                    source, source_platform, external_game_id,
                                    imported_via_account_id, imported_at,
                                    created_at, modified_at)
                 VALUES ('g-lichess', 'p-v8', 'John', 'Opponent', '1-0', '1. e4 e5 1-0',
                         'lichess:john123', 'lichess', 'lichess-game-1', 'acc-v8', 600, 1, 1)",
                [],
            )
            .expect("lichess game");
            conn.execute(
                "INSERT INTO games (id, white_name, black_name, result, pgn,
                                    source, source_platform, external_game_id,
                                    imported_at, created_at, modified_at)
                 VALUES ('g-chesscom', 'John', 'Opponent', '1-0', '1. c4 c5 1-0',
                         'chesscom:other', 'chesscom', 'chesscom-game-1', 700, 1, 1)",
                [],
            )
            .expect("chesscom game");

            let ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let sync = sync::state(&conn, "acc-v8").expect("state");
            let provider_id: String = conn
                .query_row(
                    "SELECT platform_user_id FROM online_accounts WHERE id = 'acc-v8'",
                    [],
                    |row| row.get(0),
                )
                .expect("provider id");
            (ids, sync, provider_id)
        };
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v9");
            assert_eq!(
                migrate::current_version(&conn).expect("version") as usize,
                migrate::MIGRATIONS.len()
            );

            let after_ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(after_ids, ids, "game ids and count are unchanged");
            assert_eq!(
                sync::state(&conn, "acc-v8").expect("state"),
                before_sync,
                "the checkpoint is unchanged"
            );
            let after_provider_id: String = conn
                .query_row(
                    "SELECT platform_user_id FROM online_accounts WHERE id = 'acc-v8'",
                    [],
                    |row| row.get(0),
                )
                .expect("provider id");
            assert_eq!(after_provider_id, provider_id);

            let sources = game_sources::list_for_game(&conn, "g-manual").expect("manual sources");
            assert_eq!(sources.len(), 1);
            assert_eq!(sources[0].source_kind, game_sources::SOURCE_INTERNAL);
            let sources = game_sources::list_for_game(&conn, "g-pgn").expect("pgn sources");
            assert_eq!(sources.len(), 1);
            assert_eq!(sources[0].source_kind, game_sources::SOURCE_PGN);
            assert_eq!(sources[0].source_label.as_deref(), Some("Extern.pgn"));

            let sources = game_sources::list_for_game(&conn, "g-lichess").expect("lichess sources");
            assert_eq!(sources.len(), 1);
            assert_eq!(sources[0].source_kind, game_sources::SOURCE_ONLINE);
            assert_eq!(sources[0].provider.as_deref(), Some("lichess"));
            assert_eq!(
                sources[0].provider_game_id.as_deref(),
                Some("lichess-game-1")
            );
            assert_eq!(sources[0].account_id.as_deref(), Some("acc-v8"));
            assert_eq!(
                sources[0].account_provider_id.as_deref(),
                Some("stable-john")
            );
            assert_eq!(sources[0].account_username.as_deref(), Some("john123"));

            let sources =
                game_sources::list_for_game(&conn, "g-chesscom").expect("chesscom sources");
            assert_eq!(sources.len(), 1);
            assert_eq!(sources[0].source_kind, game_sources::SOURCE_ONLINE);
            assert_eq!(sources[0].provider.as_deref(), Some("chesscom"));
            assert_eq!(
                sources[0].provider_game_id.as_deref(),
                Some("chesscom-game-1")
            );
            assert_eq!(sources[0].account_id, None, "no account row was invented");
            assert_eq!(sources[0].account_username.as_deref(), Some("other"));

            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
                .expect("source count");
            assert_eq!(count, 4, "one source per existing game");
            // A second migration pass is a no-op and must not duplicate rows.
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("re-migrate");
            let after: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
                .expect("source count");
            assert_eq!(after, count);
        }
        let mut backup = path.as_os_str().to_owned();
        backup.push(".backup-v8");
        let backup = PathBuf::from(backup);
        assert!(backup.exists(), "V9 must back up the V8 file first");
        cleanup(&path);
    }

    #[test]
    fn v9_database_migrates_to_v10_without_changing_games_or_accounts() {
        let path = temp_path("v9-to-v10");
        cleanup(&path);
        let (ids, before_sync, provider_id, source_count) = {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..9]).expect("v9");
            conn.execute(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at)
                 VALUES ('p-v9', 'John', 'john', 1, 1)",
                [],
            )
            .expect("player");
            conn.execute(
                "INSERT INTO game_collections (id, name, created_at, modified_at)
                 VALUES ('c-v9', 'Club games', 1, 1)",
                [],
            )
            .expect("collection");
            conn.execute(
                "INSERT INTO online_accounts
                   (id, player_id, platform, username, username_norm, platform_user_id,
                    enabled, initial_historical_limit, created_at, modified_at)
                 VALUES ('acc-v9', 'p-v9', 'lichess', 'john123', 'john123', 'stable-john',
                         1, 10000, 1, 1)",
                [],
            )
            .expect("account");
            conn.execute(
                "INSERT INTO online_account_sync_state
                   (online_account_id, latest_game_timestamp, provider_cursor,
                    initial_import_complete, sync_status, games_imported, updated_at)
                 VALUES ('acc-v9', 1788000100, '2026-09', 0, 'running', 12, 123)",
                [],
            )
            .expect("checkpoint");
            conn.execute(
                "INSERT INTO games
                   (id, collection_id, white_id, white_name, black_name, result, pgn,
                    created_at, modified_at)
                 VALUES ('g-local', 'c-v9', 'p-v9', 'John', 'Opponent', '1-0',
                         '1. e4 1-0', 1, 1)",
                [],
            )
            .expect("local game");
            conn.execute(
                "INSERT INTO games
                   (id, white_id, white_name, black_name, result, pgn, source,
                    source_platform, external_game_id, imported_via_account_id,
                    imported_at, created_at, modified_at)
                 VALUES ('g-online', 'p-v9', 'John', 'Opponent', '1-0', '1. d4 d5 1-0',
                         'lichess:john123', 'lichess', 'abc123', 'acc-v9', 500, 1, 1)",
                [],
            )
            .expect("online game");
            conn.execute(
                "INSERT INTO game_sources
                   (id, game_id, source_kind, provider, provider_game_id, account_id,
                    created_at, modified_at)
                 VALUES ('src-1', 'g-online', 'online', 'lichess', 'abc123', 'acc-v9', 1, 1)",
                [],
            )
            .expect("source row");
            let ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let sync = sync::state(&conn, "acc-v9").expect("sync");
            let provider_id: String = conn
                .query_row(
                    "SELECT platform_user_id FROM online_accounts WHERE id = 'acc-v9'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let source_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
                .unwrap();
            (ids, sync, provider_id, source_count)
        };
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v10");
            let after_ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(after_ids, ids, "game ids and count unchanged");
            assert_eq!(sync::state(&conn, "acc-v9").expect("sync"), before_sync);
            let after_provider: String = conn
                .query_row(
                    "SELECT platform_user_id FROM online_accounts WHERE id = 'acc-v9'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(after_provider, provider_id);
            let after_sources: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
                .unwrap();
            assert_eq!(after_sources, source_count, "no source rows duplicated");
            let local_class: String = conn
                .query_row(
                    "SELECT classification FROM games WHERE id = 'g-local'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            let online_class: String = conn
                .query_row(
                    "SELECT classification FROM games WHERE id = 'g-online'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(local_class, "otb");
            assert_eq!(online_class, "online");
            let memberships: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM game_collection_games WHERE game_id = 'g-local'
                       AND collection_id = 'c-v9'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(memberships, 1, "legacy membership backfilled once");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("re-migrate");
            let again: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_collection_games", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(
                again, 1,
                "re-running migration does not duplicate memberships"
            );
        }
        let mut backup = path.as_os_str().to_owned();
        backup.push(".backup-v9");
        assert!(
            PathBuf::from(backup).exists(),
            "V10 must back up the V9 file"
        );
        cleanup(&path);
    }

    #[test]
    fn v11_database_migrates_to_v12_with_explicit_provider_fallbacks() {
        let path = temp_path("v11-to-v12");
        cleanup(&path);
        let before = {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..11]).expect("v11");
            conn.execute(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at)
                 VALUES ('p-v11', 'John', 'john', 1, 1)",
                [],
            )
            .expect("player");
            conn.execute(
                "INSERT INTO game_collections (id, name, created_at, modified_at)
                 VALUES ('c-v11', 'Club games', 1, 1)",
                [],
            )
            .expect("collection");
            conn.execute(
                "INSERT INTO online_accounts
                   (id, player_id, platform, username, username_norm, platform_user_id,
                    enabled, initial_historical_limit, created_at, modified_at)
                  VALUES ('acc-lichess', 'p-v11', 'lichess', 'john', 'john', 'stable-john',
                          1, 10000, 1, 1),
                         ('acc-chesscom', 'p-v11', 'chesscom', 'john', 'john', '42',
                          1, 10000, 1, 1)",
                [],
            )
            .expect("accounts");
            conn.execute(
                "INSERT INTO online_account_sync_state
                   (online_account_id, latest_game_timestamp, provider_cursor,
                    initial_import_complete, sync_status, games_imported, updated_at)
                  VALUES ('acc-lichess', 1788000100, '2026-09', 1, 'idle', 4, 123)",
                [],
            )
            .expect("checkpoint");
            // Five legacy games: plain OTB, the two known platforms, an
            // ambiguous online game, and contradictory platform/classification.
            for (id, pgn, platform, classification) in [
                ("g-otb", "1. e4 1-0", None, "otb"),
                ("g-lichess", "1. d4 d5 1-0", Some("lichess"), "online"),
                ("g-chesscom", "1. c4 e5 1-0", Some("chesscom"), "online"),
                ("g-other", "1. Nf3 d5 1-0", None, "online"),
                ("g-contradictory", "1. e3 e5 1-0", Some("lichess"), "otb"),
            ] {
                conn.execute(
                    "INSERT INTO games
                       (id, white_name, black_name, result, pgn, source_platform,
                        classification, created_at, modified_at)
                     VALUES (?1, 'White', 'Black', '1-0', ?2, ?3, ?4, 1, 1)",
                    rusqlite::params![id, pgn, platform, classification],
                )
                .expect("game");
            }
            conn.execute(
                "INSERT INTO game_sources
                   (id, game_id, source_kind, provider, provider_game_id, account_id,
                    created_at, modified_at)
                  VALUES ('src-lichess', 'g-lichess', 'online', 'lichess', 'abc',
                          'acc-lichess', 1, 1)",
                [],
            )
            .expect("source row");
            conn.execute(
                "INSERT INTO game_collection_games (game_id, collection_id, added_at)
                 VALUES ('g-otb', 'c-v11', 1)",
                [],
            )
            .expect("membership");
            let ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let pgns: Vec<String> = conn
                .prepare("SELECT pgn FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            (ids, pgns)
        };
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v12");
            let version = migrate::current_version(&conn).expect("version");
            assert_eq!(version as usize, migrate::MIGRATIONS.len());

            let provider_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM providers", [], |row| row.get(0))
                .unwrap();
            assert_eq!(
                provider_count, 4,
                "three system providers plus one user fallback"
            );
            let system_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM providers WHERE is_system = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(
                system_count, 3,
                "exactly three fixed system providers remain"
            );
            let system_collection_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM system_collections", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(system_collection_count, 2, "two fixed system collections");

            let assignment = |id: &str| -> (String, String) {
                conn.query_row(
                    "SELECT provider_id, classification FROM games WHERE id = ?1",
                    rusqlite::params![id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
            };
            assert_eq!(
                assignment("g-otb"),
                (providers::PROVIDER_OTB.into(), "otb".into())
            );
            assert_eq!(
                assignment("g-lichess"),
                (providers::PROVIDER_LICHESS.into(), "online".into())
            );
            assert_eq!(
                assignment("g-chesscom"),
                (providers::PROVIDER_CHESSCOM.into(), "online".into())
            );
            let (other_provider, other_classification) = assignment("g-other");
            let other_is_system: i64 = conn
                .query_row(
                    "SELECT is_system FROM providers WHERE id = ?1",
                    rusqlite::params![&other_provider],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(other_classification, "online");
            assert_eq!(other_is_system, 0, "legacy fallback is now a user provider");
            assert_eq!(other_provider, providers::PROVIDER_OTHER_ONLINE);
            assert_ne!(other_provider, providers::PROVIDER_LICHESS);
            assert_ne!(other_provider, providers::PROVIDER_CHESSCOM);
            assert_eq!(
                assignment("g-contradictory"),
                (providers::PROVIDER_LICHESS.into(), "online".into()),
                "platform provenance wins and classification is repaired"
            );

            let after_ids: Vec<String> = conn
                .prepare("SELECT id FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            let after_pgns: Vec<String> = conn
                .prepare("SELECT pgn FROM games ORDER BY id")
                .unwrap()
                .query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(after_ids, before.0, "game ids are unchanged");
            assert_eq!(after_pgns, before.1, "PGN text is unchanged");
            let sources: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
                .unwrap();
            assert_eq!(sources, 1, "provenance rows are preserved");
            let memberships: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_collection_games", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(memberships, 1, "collection membership is preserved");
            let accounts: i64 = conn
                .query_row("SELECT COUNT(*) FROM online_accounts", [], |row| row.get(0))
                .unwrap();
            assert_eq!(accounts, 2, "linked accounts are preserved");
            let checkpoint: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM online_account_sync_state",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(checkpoint, 1, "sync checkpoints are preserved");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("re-migrate");
            let again: i64 = conn
                .query_row("SELECT COUNT(*) FROM providers", [], |row| row.get(0))
                .unwrap();
            assert_eq!(
                again, 4,
                "re-running the migration does not duplicate providers"
            );
        }
        cleanup(&path);
    }

    #[test]
    fn v12_database_migrates_to_v13_with_three_system_providers() {
        // Case 1: an existing user-created online provider receives the legacy
        // games; no extra fallback is created.
        let path = temp_path("v12-to-v13-existing");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..12]).expect("v12");
            conn.execute(
                "INSERT INTO providers (id, name, classification, is_system, created_at, updated_at)
                 VALUES ('provider-user-existing', 'Personal online', 'online', 0, 2, 2)",
                [],
            )
            .expect("user provider");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-other', '1. e4 1-0', 'provider-system-online-other', 'online', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v13");
            let system_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM providers WHERE is_system = 1",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(system_count, 3);
            assert!(
                conn.query_row(
                    "SELECT COUNT(*) FROM providers WHERE id = 'provider-system-online-other'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap()
                    == 0
            );
            let provider: String = conn
                .query_row(
                    "SELECT provider_id FROM games WHERE id = 'g-other'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(provider, "provider-user-existing");
            assert_eq!(
                conn.query_row(
                    "SELECT COUNT(*) FROM providers WHERE id = 'provider-user-other-online'",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
                0,
                "no redundant fallback provider"
            );
            let (otb_name, online_name): (String, String) = conn
                .query_row(
                    "SELECT
                       (SELECT name FROM system_collections WHERE classification = 'otb'),
                       (SELECT name FROM system_collections WHERE classification = 'online')",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(otb_name, "OTB");
            assert_eq!(online_name, "Online");
            let otb_provider: String = conn
                .query_row(
                    "SELECT name FROM providers WHERE id = 'provider-system-otb'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(otb_provider, "OTB games");
        }
        cleanup(&path);

        // Case 2: no user online provider exists, so a user-defined fallback
        // is created explicitly.
        let path = temp_path("v12-to-v13-fallback");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..12]).expect("v12");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-other', '1. e4 1-0', 'provider-system-online-other', 'online', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v13");
            let provider: String = conn
                .query_row(
                    "SELECT provider_id FROM games WHERE id = 'g-other'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(provider, providers::PROVIDER_OTHER_ONLINE);
            let is_system: i64 = conn
                .query_row(
                    "SELECT is_system FROM providers WHERE id = ?1",
                    rusqlite::params![provider],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(is_system, 0, "fallback is user-defined");
        }
        cleanup(&path);
    }

    #[test]
    fn v24_database_migrates_to_v25_without_losing_participant_links() {
        let path = temp_path("v24-to-v25");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..24]).expect("v24");
            conn.execute_batch(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at)
                   VALUES ('p1', 'Klaas de Vries', 'klaas de vries', 1, 1);
                 INSERT INTO player_identities
                   (id, player_id, identity_type, name, name_norm, created_at, modified_at)
                   VALUES ('id1', 'p1', 'alias', 'K. de Vries', 'k. de vries', 1, 1);
                 INSERT INTO games (id, pgn, provider_id, classification, result,
                                    white_id, white_name, black_name, content_hash,
                                    created_at, modified_at)
                   VALUES ('g1', '1. e4 e5 1-0', 'provider-system-otb', 'otb', '1-0',
                           'p1', 'K. de Vries', 'Bob', 'hash-1', 10, 10);
                 UPDATE game_participants
                    SET identity_id = 'id1'
                  WHERE game_id = 'g1' AND color = 'white';",
            )
            .expect("legacy data");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v25");
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                migrate::MIGRATIONS.len() as i64
            );

            let columns: Vec<String> = {
                let mut stmt = conn
                    .prepare("SELECT name FROM pragma_table_info('game_participants')")
                    .unwrap();
                stmt.query_map([], |row| row.get(0))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap()
            };
            assert!(!columns.iter().any(|column| column == "identity_id"));
            let identities: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                      WHERE type = 'table' AND name = 'player_identities'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(identities, 0, "the alias table is removed");

            let participant: (String, Option<String>, String) = conn
                .query_row(
                    "SELECT original_name, player_id, color FROM game_participants
                      WHERE game_id = 'g1' AND color = 'white'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(
                participant,
                ("K. de Vries".into(), Some("p1".into()), "white".into()),
                "the participant name and player link survive"
            );

            // Recreated triggers keep participant rows in step without identity_id.
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification,
                                    white_id, white_name, black_name, created_at, modified_at)
                 VALUES ('g2', '1. d4 *', 'provider-system-otb', 'otb',
                         'p1', 'Klaas de Vries', 'Carol', 20, 20)",
                [],
            )
            .unwrap();
            let created = conn
                .query_row(
                    "SELECT original_name, player_id FROM game_participants
                      WHERE game_id = 'g2' AND color = 'white'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
                )
                .unwrap();
            assert_eq!(created, ("Klaas de Vries".into(), Some("p1".into())));
            conn.execute(
                "UPDATE games SET white_name = 'K. de Vries' WHERE id = 'g2'",
                [],
            )
            .unwrap();
            let updated: String = conn
                .query_row(
                    "SELECT original_name FROM game_participants
                      WHERE game_id = 'g2' AND color = 'white'",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(updated, "K. de Vries");

            let violations: i64 = conn
                .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(violations, 0, "foreign keys hold after the migration");
        }
        cleanup(&path);
    }

    #[test]
    fn v25_database_migrates_to_v26_with_generated_move_count() {
        let path = temp_path("v25-to-v26");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..25]).expect("v25");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, ply_count,
                                    metadata_extracted_version, created_at, modified_at)
                 VALUES ('g-counted', '1. e4 e5 2. Nf3 *', 'provider-system-otb', 'otb', 3, 3, 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v26");
            // The generated column mirrors ply_count without any write.
            let (ply, moves): (Option<i64>, Option<i64>) = conn
                .query_row(
                    "SELECT ply_count, move_count FROM games WHERE id = 'g-counted'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!((ply, moves), (Some(3), Some(2)));
            conn.execute("UPDATE games SET ply_count = 10 WHERE id = 'g-counted'", [])
                .unwrap();
            let moves: Option<i64> = conn
                .query_row("SELECT move_count FROM games WHERE id = 'g-counted'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(moves, Some(5), "move_count always follows ply_count");
            assert!(conn
                .execute("UPDATE games SET move_count = 1 WHERE id = 'g-counted'", [])
                .is_err(), "generated columns are not writable");

            // A row at the previous extraction version is reprocessed by the
            // automatic pass; a stored valid ply survives an unparseable PGN.
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, ply_count,
                                    metadata_extracted_version, created_at, modified_at)
                 VALUES ('g-broken', 'not a pgn', 'provider-system-otb', 'otb', 99, 3, 1, 1)",
                [],
            )
            .unwrap();
            let report = super::game_metadata::backfill_metadata(&conn).expect("backfill");
            assert_eq!(report.processed, 2, "both rows were below the current version");
            assert_eq!(report.failed, 0);
            // g-broken keeps its ply but records the error; g-counted gains
            // the missing category. Both are stored changes.
            assert_eq!(report.updated, 2);
            let (ply, version): (Option<i64>, i64) = conn
                .query_row(
                    "SELECT ply_count, metadata_extracted_version FROM games WHERE id = 'g-broken'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(ply, Some(99), "a failed extraction never erases a stored count");
            assert_eq!(version, super::game_metadata::METADATA_EXTRACTED_VERSION);
            // Idempotent: nothing left to process.
            let again = super::game_metadata::backfill_metadata(&conn).expect("backfill again");
            assert_eq!(again.processed, 0);
        }
        cleanup(&path);
    }

    #[test]
    fn v23_database_migrates_to_v24_with_orientation() {
        let path = temp_path("v23-to-v24");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..23]).expect("v23");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-legacy', '1. e4 1-0', 'provider-system-otb', 'otb', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v24");
            let orientation: Option<String> = conn
                .query_row("SELECT orientation FROM games WHERE id = 'g-legacy'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(orientation, None, "legacy/imported games default to White in the UI");
            conn.execute("UPDATE games SET orientation = 'black' WHERE id = 'g-legacy'", [])
                .unwrap();
            assert!(conn
                .execute("UPDATE games SET orientation = 'sideways' WHERE id = 'g-legacy'", [])
                .is_err());
        }
        cleanup(&path);
    }

    #[test]
    fn v22_database_migrates_to_v23_with_time_categories() {
        let path = temp_path("v22-to-v23");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..22]).expect("v22");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, ply_count, \
                 metadata_extracted_version, time_control_raw, time_control_base_seconds, \
                 time_control_increment_seconds, created_at, modified_at) \
                 VALUES ('g-legacy', '[TimeControl \"300+3\"]\n\n1. e4 1-0', \
                 'provider-system-otb', 'otb', 1, 2, '300+3', 300, 3, 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v23");
            let (category, raw, base, version): (Option<String>, Option<String>, Option<i64>, i64) = conn
                .query_row(
                    "SELECT time_control_category, time_control_raw, time_control_base_seconds, metadata_extracted_version FROM games WHERE id = 'g-legacy'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap();
            assert_eq!(category, None, "legacy rows start unclassified");
            assert_eq!(raw.as_deref(), Some("300+3"), "Stage 4 data preserved");
            assert_eq!(base, Some(300));
            assert_eq!(version, 2);
            let report = super::game_metadata::backfill_metadata(&conn).expect("backfill");
            assert_eq!((report.processed, report.updated, report.failed), (1, 1, 0));
            let category: Option<String> = conn
                .query_row("SELECT time_control_category FROM games WHERE id = 'g-legacy'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(category.as_deref(), Some("blitz"));
        }
        cleanup(&path);
    }

    #[test]
    fn v21_database_migrates_to_v22_with_time_controls() {
        let path = temp_path("v21-to-v22");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..21]).expect("v21");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, ply_count, metadata_extracted_version, created_at, modified_at)
                 VALUES ('g-legacy', '[TimeControl \"300+3\"]\n\n1. e4 1-0', 'provider-system-otb', 'otb', 1, 1, 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v22");
            let (raw, base, version): (Option<String>, Option<i64>, i64) = conn
                .query_row(
                    "SELECT time_control_raw, time_control_base_seconds, metadata_extracted_version FROM games WHERE id = 'g-legacy'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(raw, None);
            assert_eq!(base, None);
            assert_eq!(version, 1, "v21-processed rows stay identifiable for v22 backfill");
            let report = super::game_metadata::backfill_metadata(&conn).expect("backfill");
            assert_eq!((report.processed, report.updated, report.failed), (1, 1, 0));
            let (raw, base, inc, version): (Option<String>, Option<i64>, Option<i64>, i64) = conn
                .query_row(
                    "SELECT time_control_raw, time_control_base_seconds, time_control_increment_seconds, metadata_extracted_version FROM games WHERE id = 'g-legacy'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
                .unwrap();
            assert_eq!(raw.as_deref(), Some("300+3"));
            assert_eq!(base, Some(300));
            assert_eq!(inc, Some(3));
            assert_eq!(
                version,
                super::game_metadata::METADATA_EXTRACTED_VERSION,
                "backfill stamps the current extractor version"
            );
        }
        cleanup(&path);
    }

    #[test]
    fn v20_database_migrates_to_v21_with_ply_tracking() {
        let path = temp_path("v20-to-v21");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..20]).expect("v20");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-legacy', '1. e4 1-0', 'provider-system-otb', 'otb', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v21");
            let (ply, version): (Option<i64>, i64) = conn
                .query_row(
                    "SELECT ply_count, metadata_extracted_version FROM games WHERE id = 'g-legacy'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(ply, None, "legacy rows start unextracted");
            assert_eq!(version, 0);
            // The Stage 2 backfill pass fills it idempotently.
            let report = super::game_metadata::backfill_ply_counts(&conn).expect("backfill");
            assert_eq!((report.processed, report.updated, report.failed), (1, 1, 0));
            let ply: Option<i64> = conn
                .query_row("SELECT ply_count FROM games WHERE id = 'g-legacy'", [], |row| row.get(0))
                .unwrap();
            assert_eq!(ply, Some(1));
            let again = super::game_metadata::backfill_ply_counts(&conn).expect("backfill again");
            assert_eq!(again.processed, 0);
        }
        cleanup(&path);
    }

    #[test]
    fn v13_database_migrates_to_v14_with_nullable_ratings_and_comments() {
        let path = temp_path("v13-to-v14");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..13]).expect("v13");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-legacy', '1. e4 1-0', 'provider-system-otb', 'otb', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v14");
            let (white_elo, black_elo, comments): (Option<i64>, Option<i64>, Option<String>) = conn
                .query_row(
                    "SELECT white_elo, black_elo, comments FROM games WHERE id = 'g-legacy'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
                )
                .unwrap();
            assert_eq!(white_elo, None, "existing games keep a missing rating");
            assert_eq!(black_elo, None);
            assert_eq!(comments, None);
            // The columns are writable and additive: the stored PGN is untouched.
            conn.execute(
                "UPDATE games SET white_elo = 2000, black_elo = 1990, comments = 'note'
                 WHERE id = 'g-legacy'",
                [],
            )
            .expect("write metadata");
            let pgn: String = conn
                .query_row("SELECT pgn FROM games WHERE id = 'g-legacy'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(pgn, "1. e4 1-0");
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                migrate::MIGRATIONS.len() as i64
            );
        }
        cleanup(&path);
    }

    #[test]
    fn v14_database_migrates_to_v15_with_the_engine_registry() {
        let path = temp_path("v14-to-v15");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..14]).expect("v14");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, created_at, modified_at)
                 VALUES ('g-legacy', '1. e4 1-0', 'provider-system-otb', 'otb', 1, 1)",
                [],
            )
            .expect("legacy game");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_app_migrations(&conn, &path).expect("latest");
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                migrate::MIGRATIONS.len() as i64
            );
            // v17 adds the opening half-move; legacy games simply have none.
            let opening_ply: Option<i64> = conn
                .query_row("SELECT opening_ply FROM games WHERE id = 'g-legacy'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(opening_ply, None);
            let count: i64 = conn
                .query_row("SELECT COUNT(*) FROM engines", [], |row| row.get(0))
                .unwrap();
            assert_eq!(count, 0, "the new registry starts empty");
            let pgn: String = conn
                .query_row("SELECT pgn FROM games WHERE id = 'g-legacy'", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(pgn, "1. e4 1-0", "existing library data is untouched");

            let insert = |id: &str| {
                conn.execute(
                    "INSERT INTO engines
                       (id, display_name, name_norm, executable_path, version_key, created_at, updated_at)
                     VALUES (?1, 'TestFish', 'testfish', '/opt/testfish', '19', 1, 1)",
                    rusqlite::params![id],
                )
            };
            insert("e1").expect("first engine");
            let duplicate = insert("e2").expect_err("name+version must be unique");
            assert!(
                duplicate.to_string().contains("UNIQUE constraint failed"),
                "{duplicate}"
            );
        }
        cleanup(&path);
    }

    #[test]
    fn v17_database_migrates_to_participants_without_losing_data() {
        let path = temp_path("v17-to-participants");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..17]).expect("v17");
            conn.execute_batch(
                "INSERT INTO players (id, name, name_norm, created_at, modified_at) VALUES
                   ('p1', 'Alice', 'alice', 1, 1),
                   ('p2', 'Bob', 'bob', 2, 2),
                   ('p3', 'Nobody', 'nobody', 3, 3);
                 INSERT INTO games (id, pgn, provider_id, classification, result,
                                    white_id, black_id, white_name, black_name,
                                    content_hash, created_at, modified_at)
                 VALUES
                   ('g1', '1. e4 e5 1-0', 'provider-system-otb', 'otb', '1-0',
                    'p1', 'p2', 'Alice', 'Bob', 'hash-1', 10, 10),
                   ('g2', '1. d4 *', 'provider-system-otb', 'otb', '*',
                    'p1', NULL, 'Alice', 'Somebody', NULL, 20, 20);
                 INSERT INTO online_accounts
                   (id, player_id, platform, username, username_norm, platform_user_id,
                    enabled, created_at, modified_at)
                 VALUES ('a1', 'p2', 'lichess', 'bob_online', 'bob_online', 'ext-1', 1, 4, 4);",
            )
            .expect("legacy data");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_app_migrations(&conn, &path).expect("latest");
            assert_eq!(
                conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))
                    .unwrap(),
                migrate::MIGRATIONS.len() as i64
            );

            // Every game has exactly its two sides, with the legacy names and ids.
            let mut stmt = conn
                .prepare(
                    "SELECT game_id, color, original_name, player_id
                       FROM game_participants ORDER BY game_id, color",
                )
                .unwrap();
            let rows: Vec<(String, String, String, Option<String>)> = stmt
                .query_map([], |row| {
                    Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
                })
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap();
            assert_eq!(
                rows,
                vec![
                    ("g1".into(), "black".into(), "Bob".into(), Some("p2".into())),
                    ("g1".into(), "white".into(), "Alice".into(), Some("p1".into())),
                    ("g2".into(), "black".into(), "Somebody".into(), None),
                    ("g2".into(), "white".into(), "Alice".into(), Some("p1".into())),
                ]
            );

            // Only players that appeared in a game become prunable.
            let flags: Vec<(String, i64)> = {
                let mut stmt = conn
                    .prepare("SELECT id, has_been_in_game FROM players ORDER BY id")
                    .unwrap();
                stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                    .unwrap()
                    .collect::<Result<_, _>>()
                    .unwrap()
            };
            assert_eq!(
                flags,
                vec![("p1".into(), 1), ("p2".into(), 1), ("p3".into(), 0)]
            );

            // Games, PGNs and hashes are untouched; accounts stay linked.
            let (pgn, hash): (String, Option<String>) = conn
                .query_row(
                    "SELECT pgn, content_hash FROM games WHERE id = 'g1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(pgn, "1. e4 e5 1-0");
            assert_eq!(hash.as_deref(), Some("hash-1"));
            let account: (String, String) = conn
                .query_row(
                    "SELECT player_id, username FROM online_accounts WHERE id = 'a1'",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(account, ("p2".into(), "bob_online".into()));

            let violations: i64 = conn
                .query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |row| {
                    row.get(0)
                })
                .unwrap();
            assert_eq!(violations, 0, "foreign keys hold after the migration");

            // Re-running the migration entry point changes nothing.
            migrate::run_app_migrations(&conn, &path).expect("again");
            let participants: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_participants", [], |row| row.get(0))
                .unwrap();
            assert_eq!(participants, 4);
        }
        cleanup(&path);
    }

    #[test]
    fn root_collection_creation_creates_a_provider_but_nested_does_not() {
        use std::sync::Arc;

        let dir = PathBuf::from(format!(
            "{}-dir",
            temp_path("root-collection-provider").display()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let handle = DbHandle::new(Arc::new(DbState::open(dir.clone())));

        let before = db_provider_list(handle.clone()).expect("providers");
        let collection = db_collection_create(
            handle.clone(),
            "Club games".into(),
            None,
            None,
            None,
            Some("otb".into()),
            None,
            None,
        )
        .expect("root collection");
        let after = db_provider_list(handle.clone()).expect("providers");
        assert_eq!(
            after.len(),
            before.len() + 1,
            "a root collection creates a provider"
        );
        let provider = after
            .iter()
            .find(|p| p.name == "Club games")
            .expect("new provider");
        assert_eq!(provider.classification, "otb");
        assert!(!provider.is_system);

        let scoped: Option<String> = handle
            .with(|conn| {
                conn.query_row(
                    "SELECT provider_id FROM game_collections WHERE id = ?1",
                    rusqlite::params![&collection.id],
                    |row| row.get(0),
                )
                .map_err(|e| e.to_string())
            })
            .expect("scope");
        assert_eq!(scoped.as_deref(), Some(provider.id.as_str()));

        // The two names are independent after creation.
        db_provider_rename(handle.clone(), provider.id.clone(), "Tal".into()).expect("rename");
        let stored = db_collection_get(handle.clone(), collection.id.clone()).expect("collection");
        assert_eq!(
            stored.name, "Club games",
            "renaming the provider leaves the collection name"
        );

        // A nested collection uses the provider scope but creates no provider.
        let nested_before = db_provider_list(handle.clone()).expect("providers").len();
        db_collection_create(
            handle.clone(),
            "Attacking games".into(),
            None,
            None,
            Some(collection.id),
            Some("otb".into()),
            None,
            Some(provider.id.clone()),
        )
        .expect("nested collection");
        assert_eq!(
            db_provider_list(handle).expect("providers").len(),
            nested_before,
            "nested collections do not create providers"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_root_collection_reuses_an_existing_same_named_provider() {
        use std::sync::Arc;

        let dir = PathBuf::from(format!(
            "{}-dir",
            temp_path("root-collection-reuse").display()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let handle = DbHandle::new(Arc::new(DbState::open(dir.clone())));
        db_provider_create(handle.clone(), "Club games".into(), "otb".into()).expect("provider");
        let before = db_provider_list(handle.clone()).expect("providers").len();
        db_collection_create(
            handle.clone(),
            "club games".into(),
            None,
            None,
            None,
            Some("otb".into()),
            None,
            None,
        )
        .expect("collection");
        assert_eq!(
            db_provider_list(handle).expect("providers").len(),
            before,
            "no duplicate provider is created"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Migrate a real database file. Point `KNIGHTMARE_MIGRATE_FIXTURE` at a
    /// COPY of the database to check — the file is migrated in place.
    #[test]
    #[ignore = "needs KNIGHTMARE_MIGRATE_FIXTURE"]
    fn migrates_an_external_database_fixture() {
        let path = std::env::var("KNIGHTMARE_MIGRATE_FIXTURE")
            .expect("set KNIGHTMARE_MIGRATE_FIXTURE to a database copy");
        let path = PathBuf::from(path);
        let conn = Connection::open(&path).expect("open");
        conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
        let before = migrate::current_version(&conn).expect("version");
        let version = migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("migrate");
        assert_eq!(version, migrate::MIGRATIONS.len() as u32);
        let games: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("games");
        let players: i64 = conn
            .query_row("SELECT COUNT(*) FROM players", [], |row| row.get(0))
            .expect("players");
        println!(
            "migrated {} from v{before} to v{version}: {games} games, {players} players",
            path.display()
        );
        assert!(games > 0, "the fixture should contain games");
    }

    #[test]
    fn fen_rejects_malformed_structures() {
        for bad in [
            "",
            "8/8/8/8/8/8/8 w - - 0 1",    // 7 ranks
            "8/8/8/8/8/8/8/9 w - - 0 1",  // rank overflow
            "8/8/8/8/8/8/8/7 w - - 0 1",  // rank underflow
            "8/8/8/8/8/8/8/8 x - - 0 1",  // bad stm
            "8/8/8/8/8/8/8/8 w Kx - 0 1", // bad castling
            "8/8/8/8/8/8/8/8 w KK - 0 1", // duplicate castling
            "8/8/8/8/8/8/8/8 w - e9 0 1", // bad ep square
            "8/8/8/8/8/8/8/8 w - - x 1",  // bad halfmove
            "8/8/8/8/8/8/8/8 w - - 0 0",  // fullmove 0
        ] {
            assert!(
                validate_fen_structure(bad).is_err(),
                "expected error for {bad:?}"
            );
        }
    }

    #[test]
    fn fen_accepts_tricky_but_valid_positions() {
        for good in [
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
            "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", // Kiwipete
            "8/8/8/8/8/5QK1/6k1/8 b - - 4 29",
            "4k3/8/8/8/8/8/8/4K2R w K - 0 1",
            "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8",
            "8/8/8/8/8/8/8/7P w - - 0 1",
        ] {
            validate_fen_structure(good).expect(good);
        }
    }

    #[test]
    fn init_is_idempotent_and_seeds_default_folders() {
        let conn = open_test_db();
        // A second init (what happens on every app open) must not duplicate.
        migrate::init_schema(&conn, Path::new(":memory:")).expect("second init");
        let folders = folders::list_with_counts(&conn).expect("list");
        assert_eq!(folders.len(), 5);
        let ids: Vec<&str> = folders.iter().map(|f| f.folder.id.as_str()).collect();
        assert!(ids.contains(&"default:games"));
        assert!(ids.contains(&"default:openings"));
        assert!(ids.contains(&"default:endgames"));
        assert!(ids.contains(&"default:positions"));
        assert!(ids.contains(&"default:puzzles"));
        assert!(folders
            .iter()
            .all(|f| f.position_count == 0 && f.subfolder_count == 0));
        let version = migrate::current_version(&conn).expect("version");
        assert_eq!(version as usize, migrate::MIGRATIONS.len());
    }

    #[test]
    fn fresh_file_database_opens_with_wal_and_defaults() {
        let dir = temp_path("fresh-dir");
        let _ = std::fs::remove_dir_all(&dir);
        let state = DbState::open(dir.clone());
        let info = state.info();
        assert!(info.error.is_none(), "open failed: {:?}", info.error);
        assert!(info.path.ends_with(DB_FILE));
        assert_eq!(info.schema_version as usize, migrate::MIGRATIONS.len());
        let count: i64 = state
            .with(|conn| {
                conn.query_row("SELECT COUNT(*) FROM folders", [], |row| row.get(0))
                    .map_err(|e| e.to_string())
            })
            .expect("count");
        assert_eq!(count, 5);
        let journal: String = state
            .with(|conn| {
                conn.query_row("PRAGMA journal_mode", [], |row| row.get(0))
                    .map_err(|e| e.to_string())
            })
            .expect("journal_mode");
        assert_eq!(journal, "wal");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The completion-critical persistence path: save a position (folder +
    /// tags + solution tree) in one process lifetime, drop the connection,
    /// reopen the same file (app restart), and find everything intact —
    /// including the folder/tag list filters the library view relies on.
    #[test]
    fn positions_and_tags_persist_across_reopen() {
        const FEN: &str = "8/8/8/8/8/5QK1/8/6k1 w - - 0 1";
        const TREE: &str =
      "[SetUp \"1\"]\n[FEN \"8/8/8/8/8/5QK1/8/6k1 w - - 0 1\"]\n\n{ mating net } 1. Qf6 Kg8 2. Kg6 *";
        let dir = temp_path("restart");
        let _ = std::fs::remove_dir_all(&dir);

        let (folder_id, position_id, tag_id) = {
            // first run: create everything the save workflow writes
            let state = DbState::open(dir.clone());
            assert!(
                state.info().error.is_none(),
                "first open: {:?}",
                state.info().error
            );
            state
                .with(|conn| {
                    let folder = folders::create(conn, "Studies", None, Some(10))?;
                    let position = positions::create(
                        conn,
                        Some("Saved line"),
                        FEN,
                        Some("with a full tree"),
                        Some(3),
                        Some(&folder.id),
                        Some(TREE),
                    )?;
                    let tag = tags::create(conn, "Fork")?;
                    tags::attach(conn, &tag.id, Some(&position.id), None)?;
                    Ok((folder.id, position.id, tag.id))
                })
                .expect("seed")
        }; // connection dropped here — the "restart"

        {
            // second run: reopen the same file and read it all back
            let state = DbState::open(dir.clone());
            assert!(
                state.info().error.is_none(),
                "second open: {:?}",
                state.info().error
            );
            state
                .with(|conn| {
                    let position = positions::get(conn, &position_id)?;
                    assert_eq!(position.name.as_deref(), Some("Saved line"));
                    assert_eq!(position.fen, FEN);
                    assert_eq!(position.description.as_deref(), Some("with a full tree"));
                    assert_eq!(position.difficulty, Some(3));
                    assert_eq!(position.folder_id.as_deref(), Some(folder_id.as_str()));
                    assert_eq!(position.tree_pgn.as_deref(), Some(TREE));

                    let linked = tags::list_for(conn, Some(&position_id), None)?;
                    assert_eq!(linked.len(), 1);
                    assert_eq!(linked[0].name, "Fork");
                    assert_eq!(linked[0].id, tag_id);

                    // the exact filters the library view queries with
                    let in_folder = positions::list(conn, Some(&folder_id), None, None, 50, 0)?;
                    assert_eq!(in_folder.len(), 1);
                    let by_tag = positions::list(conn, None, Some(&tag_id), None, 50, 0)?;
                    assert_eq!(by_tag.len(), 1);
                    let in_other_folder =
                        positions::list(conn, Some("default:games"), None, None, 50, 0)?;
                    assert!(in_other_folder.is_empty());

                    // a second save reuses the existing tag row (name_norm collision)
                    let again = tags::create(conn, "fork")?;
                    assert_eq!(again.id, tag_id);
                    Ok(())
                })
                .expect("reload");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn corrupt_file_surfaces_error_instead_of_panicking() {
        let dir = temp_path("corrupt-dir");
        let _ = std::fs::create_dir_all(&dir);
        let db_path = dir.join(DB_FILE);
        std::fs::write(&db_path, b"this is definitely not a sqlite database")
            .expect("write garbage");
        let state = DbState::open(dir.clone());
        let info = state.info();
        assert!(info.error.is_some(), "expected an init error");
        let result: Result<(), String> = state.with(|_| Ok(()));
        assert!(
            result.is_err(),
            "commands must fail when the db is unusable"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn v4_moves_hidden_default_positions_and_studies_to_other() {
        let path = temp_path("v4-hidden-defaults");
        cleanup(&path);
        {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..3]).expect("v3");
            migrate::seed_defaults(&conn).expect("seed");
            conn.execute(
                "INSERT INTO positions (id, name, fen, folder_id, created_at, modified_at)
                 VALUES ('p-hidden', 'Hidden', '8/8/8/8/8/5QK1/8/6k1 w - - 0 1',
                         'default:positions', 1, 1)",
                [],
            )
            .expect("position");
            conn.execute(
                "INSERT INTO studies (id, title, folder_id, created_at, modified_at)
                 VALUES ('s-hidden', 'Hidden study', 'default:puzzles', 1, 1)",
                [],
            )
            .expect("study");
        }
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v4");
            migrate::seed_defaults(&conn).expect("seed");
            let position_folder: Option<String> = conn
                .query_row(
                    "SELECT folder_id FROM positions WHERE id = 'p-hidden'",
                    [],
                    |row| row.get(0),
                )
                .expect("position");
            let study_folder: Option<String> = conn
                .query_row(
                    "SELECT folder_id FROM studies WHERE id = 's-hidden'",
                    [],
                    |row| row.get(0),
                )
                .expect("study");
            assert_eq!(position_folder, None);
            assert_eq!(study_folder, None);
            let puzzles: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM folders WHERE id = 'default:puzzles'",
                    [],
                    |row| row.get(0),
                )
                .expect("puzzles");
            assert_eq!(puzzles, 1);
        }
        cleanup(&path);
    }

    #[test]
    fn migration_backs_up_before_applying_new_versions() {
        let path = temp_path("backup");
        cleanup(&path);
        {
            // Simulate a database left behind by the previous release: only V1.
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..1]).expect("v1");
            migrate::seed_defaults(&conn).expect("seed");
            conn.execute(
                "UPDATE folders SET name = 'Renamed' WHERE id = 'default:games'",
                [],
            )
            .expect("rename");
        }
        let migrations_v2: Vec<&str> = migrate::MIGRATIONS
            .iter()
            .copied()
            .chain(["CREATE TABLE extra (id INTEGER);"])
            .collect();
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrations_v2).expect("upgrade");
            assert_eq!(
                migrate::current_version(&conn).expect("version") as usize,
                migrate::MIGRATIONS.len() + 1
            );
            conn.prepare("SELECT COUNT(*) FROM extra")
                .expect("extra table");
            // The pre-migration data survived the upgrade, including the new
            // additive games columns (all NULL on legacy rows).
            let name: String = conn
                .query_row(
                    "SELECT name FROM folders WHERE id = 'default:games'",
                    [],
                    |row| row.get(0),
                )
                .expect("row");
            assert_eq!(name, "Renamed");
            let (eco, imported_at): (Option<String>, Option<i64>) = conn
                .query_row(
                    "SELECT eco, imported_at FROM games WHERE pgn = '1. e4 *' LIMIT 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .ok()
                .unwrap_or((None, None));
            assert_eq!(eco, None);
            assert_eq!(imported_at, None);
        }
        // The backup copy exists and still has the old schema version.
        let mut backup = path.as_os_str().to_owned();
        backup.push(".backup-v1");
        let backup = PathBuf::from(backup);
        assert!(backup.exists(), "backup file missing");
        {
            let conn = Connection::open(&backup).expect("open backup");
            assert_eq!(migrate::current_version(&conn).expect("version"), 1);
            // Old schema: no import columns on the backed-up copy.
            let has_hash: bool = conn
                .prepare("SELECT content_hash FROM games LIMIT 1")
                .map(|_| true)
                .unwrap_or(false);
            assert!(!has_hash, "backup still has the pre-V2 games schema");
        }
        cleanup(&path);
    }

    #[test]
    fn newer_schema_version_is_rejected() {
        let path = temp_path("future");
        cleanup(&path);
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA user_version = 99;")
            .expect("set version");
        let err =
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect_err("must fail");
        assert!(err.contains("newer"), "unexpected error: {err}");
        cleanup(&path);
    }

    #[test]
    fn normalize_collapses_whitespace_and_case() {
        assert_eq!(normalize_name("  Magnus   Carlsen "), "magnus carlsen");
        assert_eq!(normalize_name("fork"), "fork");
    }
    fn analysis_profile(conn: &Connection, name: &str) -> EngineProfile {
        engine_profiles::register(
            conn,
            &EngineProfileInput {
                engine_id: name.into(),
                engine_name: name.into(),
                engine_version: Some("1".into()),
                engine_type: EngineType::Stockfish,
                executable_ref: format!("/tmp/{name}"),
                backend: None,
                network_identity: None,
                network_path: None,
                options: std::collections::BTreeMap::new(),
                metadata: None,
            },
        )
        .expect("profile")
    }

    fn analysis_game(conn: &Connection) -> String {
        collections::create_game(
            conn,
            None,
            &GameInput {
                white_id: None,
                black_id: None,
                white_name: Some("White".into()),
                black_name: Some("Black".into()),
                white_elo: None,
                black_elo: None,
                result: Some("1-0".into()),
                date: None,
                event: None,
                site: None,
                round: None,
                comments: None,
                pgn: "1. e4 e5 2. Nf3 *".into(),
            },
        )
        .expect("game")
        .id
    }

    /// A game written with the pre-V5 schema: only columns that exist in
    /// v4, so it can be inserted before the migration runs.
    fn legacy_v4_game(conn: &Connection) -> String {
        conn.query_row(
            "INSERT INTO games (white_name, black_name, result, pgn, created_at, modified_at)
             VALUES ('White', 'Black', '1-0', '1. e4 e5 2. Nf3 *', 1, 1) RETURNING id",
            [],
            |row| row.get(0),
        )
        .expect("legacy game")
    }

    #[test]
    fn v4_database_migrates_to_analysis_schema_without_losing_games() {
        let path = temp_path("v4-to-v5");
        cleanup(&path);
        let game_id = {
            let conn = Connection::open(&path).expect("open");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, &migrate::MIGRATIONS[..4]).expect("v4");
            legacy_v4_game(&conn)
        };
        {
            let conn = Connection::open(&path).expect("reopen");
            conn.busy_timeout(Duration::from_secs(5)).expect("timeout");
            conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
            migrate::run_migrations(&conn, &path, migrate::MIGRATIONS).expect("v5");
            assert_eq!(
                migrate::current_version(&conn).expect("version") as usize,
                migrate::MIGRATIONS.len()
            );
            let game = collections::get_game(&conn, &game_id).expect("legacy game survives");
            assert_eq!(game.pgn, "1. e4 e5 2. Nf3 *");
            let profile = analysis_profile(&conn, "stockfish-migrated");
            let dataset = analysis_datasets::create(
                &conn,
                &AnalysisDatasetInput {
                    game_id: game.id,
                    engine_profile_id: profile.id,
                    policy: AnalysisPolicy::quick(),
                    label: None,
                    force_new: false,
                },
            )
            .expect("new dataset");
            assert_eq!(dataset.status, AnalysisStatus::NotStarted);
        }
        cleanup(&path);
    }

    #[test]
    fn analysis_data_persists_across_reopen() {
        let dir = temp_path("analysis-restart");
        let _ = std::fs::remove_dir_all(&dir);
        let (dataset_id, checkpoint_id) = {
            let state = DbState::open(dir.clone());
            assert!(state.info().error.is_none(), "{:?}", state.info().error);
            state
                .with(|conn| {
                    let game = analysis_game(conn);
                    let profile = analysis_profile(conn, "stockfish-restart");
                    let dataset = analysis_datasets::create(
                        conn,
                        &AnalysisDatasetInput {
                            game_id: game,
                            engine_profile_id: profile.id,
                            policy: AnalysisPolicy::standard(),
                            label: Some("restart".into()),
                            force_new: false,
                        },
                    )?;
                    let checkpoint = position_evaluations::save_checkpoint(
                        conn,
                        &EvaluationCheckpointInput {
                            analysis_id: dataset.id.clone(),
                            position_key: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -"
                                .into(),
                            fen: "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1".into(),
                            cp: Some(24),
                            mate: None,
                            depth: 20,
                            sel_depth: Some(24),
                            nodes: Some(1000),
                            time_ms: Some(900),
                            multipv: Some(1),
                            pv: vec!["e2e4".into()],
                            search_completed: true,
                            accept: None,
                        },
                    )?;
                    Ok((dataset.id, checkpoint.id))
                })
                .expect("seed analysis")
        };
        {
            let state = DbState::open(dir.clone());
            assert!(state.info().error.is_none(), "{:?}", state.info().error);
            state
                .with(|conn| {
                    let dataset = analysis_datasets::get(conn, &dataset_id)?;
                    assert_eq!(dataset.policy.requested_depth, Some(20));
                    assert_eq!(dataset.status, AnalysisStatus::NotStarted);
                    let history = position_evaluations::history(
                        conn,
                        &dataset_id,
                        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -",
                    )?;
                    assert_eq!(history.len(), 1);
                    assert_eq!(history[0].id, checkpoint_id);
                    assert_eq!(history[0].cp, Some(24));
                    assert!(history[0].is_latest && history[0].is_accepted);
                    Ok(())
                })
                .expect("read analysis");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    // ------------------------------------------------------- storage tests

    fn storage_dir(tag: &str) -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};

        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "knightmare-storage-test-{}-{n}-{tag}",
            std::process::id()
        ))
    }

    fn seed_storage_db(dir: &Path, value: i64) {
        std::fs::create_dir_all(dir).expect("create test directory");
        let conn = Connection::open(dir.join(DB_FILE)).expect("open test database");
        conn.execute_batch("CREATE TABLE storage_probe (value INTEGER NOT NULL);")
            .expect("create probe table");
        conn.execute("INSERT INTO storage_probe (value) VALUES (?1)", [value])
            .expect("insert probe row");
    }

    fn read_storage_db(dir: &Path) -> i64 {
        let conn = Connection::open(dir.join(DB_FILE)).expect("open test database");
        conn.query_row("SELECT value FROM storage_probe", [], |row| row.get(0))
            .expect("read probe row")
    }

    #[test]
    fn legacy_database_is_imported_without_removing_the_original() {
        let legacy = storage_dir("legacy");
        let local = storage_dir("local");
        seed_storage_db(&legacy, 41);

        let outcome = migrate_legacy_database_from(&legacy, &local).expect("migration");
        assert!(matches!(outcome, LegacyMigration::Migrated { .. }));
        assert_eq!(read_storage_db(&local), 41);
        assert!(
            legacy.join(DB_FILE).is_file(),
            "legacy database was removed"
        );
        assert!(local.join(LEGACY_MIGRATION_MARKER).is_file());
        assert!(!local.join(MIGRATION_TEMP_FILE).exists());

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }

    #[test]
    fn migration_includes_committed_wal_content() {
        let legacy = storage_dir("legacy-wal");
        let local = storage_dir("local-wal");
        std::fs::create_dir_all(&legacy).expect("create legacy directory");
        let source = Connection::open(legacy.join(DB_FILE)).expect("open legacy database");
        source
            .execute_batch(
                "PRAGMA journal_mode = WAL;
                 CREATE TABLE storage_probe (value INTEGER NOT NULL);
                 INSERT INTO storage_probe (value) VALUES (55);",
            )
            .expect("seed WAL database");

        // Keep the source connection open: the committed row lives in the WAL
        // file rather than the main database at this point.
        let outcome = migrate_legacy_database_from(&legacy, &local).expect("migration");
        assert!(matches!(outcome, LegacyMigration::Migrated { .. }));
        assert_eq!(read_storage_db(&local), 55);
        drop(source);

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }

    #[test]
    fn existing_local_database_is_never_overwritten() {
        let legacy = storage_dir("legacy-existing");
        let local = storage_dir("local-existing");
        seed_storage_db(&legacy, 1);
        seed_storage_db(&local, 2);

        let outcome = migrate_legacy_database_from(&legacy, &local).expect("migration");
        assert!(matches!(outcome, LegacyMigration::TargetExists { .. }));
        assert_eq!(read_storage_db(&local), 2);
        assert_eq!(read_storage_db(&legacy), 1);

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }

    #[test]
    fn interrupted_migration_is_replaced_on_the_next_attempt() {
        let legacy = storage_dir("legacy-interrupted");
        let local = storage_dir("local-interrupted");
        seed_storage_db(&legacy, 7);
        std::fs::create_dir_all(&local).expect("create local directory");
        std::fs::write(local.join(MIGRATION_TEMP_FILE), b"partial copy")
            .expect("write stale temporary file");

        let outcome = migrate_legacy_database_from(&legacy, &local).expect("migration");
        assert!(matches!(outcome, LegacyMigration::Migrated { .. }));
        assert_eq!(read_storage_db(&local), 7);
        assert!(!local.join(MIGRATION_TEMP_FILE).exists());

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }

    #[test]
    fn same_directory_needs_no_migration() {
        let shared = storage_dir("shared");
        seed_storage_db(&shared, 3);

        let outcome = migrate_legacy_database_from(&shared, &shared).expect("migration");
        assert_eq!(outcome, LegacyMigration::NotNeeded);
        assert!(!shared.join(LEGACY_MIGRATION_MARKER).exists());
        assert_eq!(read_storage_db(&shared), 3);

        let _ = std::fs::remove_dir_all(&shared);
    }

    #[test]
    fn missing_legacy_database_needs_no_migration() {
        let legacy = storage_dir("legacy-missing");
        let local = storage_dir("local-missing");

        let outcome = migrate_legacy_database_from(&legacy, &local).expect("migration");
        assert_eq!(outcome, LegacyMigration::NotNeeded);
        assert!(!local.exists());

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }

    #[test]
    fn channel_databases_are_separate_and_persist_across_restarts() {
        let root = storage_dir("channels");
        let stable = root.join("com.github.benruub1.knightmare");
        let dev = root.join("com.github.benruub1.knightmare.dev");

        for (dir, value) in [(&stable, 10_i64), (&dev, 20_i64)] {
            let state = DbState::open(dir.clone());
            assert!(state.info().error.is_none(), "{:?}", state.info().error);
            assert_eq!(state.info().path, dir.join(DB_FILE).display().to_string());
            state
                .with(|conn| {
                    conn.execute_batch("CREATE TABLE channel_probe (value INTEGER NOT NULL);")
                        .map_err(|e| e.to_string())?;
                    conn.execute("INSERT INTO channel_probe (value) VALUES (?1)", [value])
                        .map_err(|e| e.to_string())?;
                    Ok(())
                })
                .expect("seed channel database");
        }

        for (dir, expected) in [(&stable, 10_i64), (&dev, 20_i64)] {
            let state = DbState::open(dir.clone());
            let value = state
                .with(|conn| {
                    conn.query_row("SELECT value FROM channel_probe", [], |row| {
                        row.get::<_, i64>(0)
                    })
                    .map_err(|e| e.to_string())
                })
                .expect("read channel database");
            assert_eq!(value, expected);
        }
        assert_ne!(stable.join(DB_FILE), dev.join(DB_FILE));

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn deleted_local_database_is_not_resurrected_from_the_marker() {
        let legacy = storage_dir("legacy-resurrect");
        let local = storage_dir("local-resurrect");
        seed_storage_db(&legacy, 9);
        migrate_legacy_database_from(&legacy, &local).expect("first migration");
        std::fs::remove_file(local.join(DB_FILE)).expect("delete local database");

        let outcome = migrate_legacy_database_from(&legacy, &local).expect("second migration");
        assert!(matches!(outcome, LegacyMigration::AlreadyImported { .. }));
        assert!(!local.join(DB_FILE).exists());

        let _ = std::fs::remove_dir_all(&legacy);
        let _ = std::fs::remove_dir_all(&local);
    }
}

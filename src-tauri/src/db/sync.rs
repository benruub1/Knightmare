// Synchronisation state and the bulk import of online games.
//
// Two jobs live here:
//
// 1. The per-account checkpoint (`online_account_sync_state`): where the last
//    run stopped, how far it got, and what went wrong. Every account has its
//    own history, so a player with three accounts syncs three times.
//
// 2. The import itself: a batch of games fetched from a platform is stored
//    with ONE pre-filter query for the whole batch and ONE prepared
//    statement, so importing 100,000 games costs a couple of queries per
//    batch instead of one per game.
//
// Duplicate prevention has two layers. The batch pre-filter answers "do we
// already know these external ids?" with a single indexed query; the insert
// then relies on the database to reject anything that slips through
// (`ON CONFLICT DO NOTHING` covers both the external-id index and the
// content-hash index, so a concurrent or manual import can never abort the
// batch). The same game reached through two players' accounts is therefore
// stored once.
//
// Player linking is deliberate: the account owner is linked to the player the
// account belongs to, and the opponent is never turned into a player. An
// unknown opponent keeps their name on the game (so the library can still
// search it) but gets no player row.

use rusqlite::{params, params_from_iter, Connection, OptionalExtension, ToSql};

use super::game_sources::{self, SOURCE_ONLINE};
use super::providers;
use super::types::{
    ImportFailure, OnlineAccount, OnlineGameImportInput, OnlineGameInput, OnlineImportReport,
    OnlineSyncState, OnlineSyncStateUpdateInput, PLATFORM_VALUES, RESULT_VALUES,
    SYNC_STATUS_VALUES,
};
use super::{collections, content_hash, now_ms, online_accounts};

const STATE_COLS: &str = "online_account_id, last_successful_sync, latest_game_timestamp,
  provider_cursor, initial_import_complete, initial_limit_complete, initial_limit_progress,
  oldest_game_timestamp, oldest_provider_cursor, oldest_backfill_complete, backfill_active,
  backfill_target, backfill_progress, sync_status, last_error, games_imported, updated_at";

/// Games per pre-filter query. SQLite's variable limit is high, but a small
/// batch keeps the statement cache warm and the query plan cheap.
const PREFILTER_CHUNK: usize = 500;

fn row_to_state(row: &rusqlite::Row<'_>) -> rusqlite::Result<OnlineSyncState> {
    Ok(OnlineSyncState {
        online_account_id: row.get(0)?,
        last_successful_sync: row.get(1)?,
        latest_game_timestamp: row.get(2)?,
        provider_cursor: row.get(3)?,
        initial_import_complete: row.get(4)?,
        initial_limit_complete: row.get(5)?,
        initial_limit_progress: row.get(6)?,
        oldest_game_timestamp: row.get(7)?,
        oldest_provider_cursor: row.get(8)?,
        oldest_backfill_complete: row.get(9)?,
        backfill_active: row.get(10)?,
        backfill_target: row.get(11)?,
        backfill_progress: row.get(12)?,
        sync_status: row.get(13)?,
        last_error: row.get(14)?,
        games_imported: row.get(15)?,
        updated_at: row.get(16)?,
    })
}

/// The checkpoint of one account. The row is created on demand, so an
/// account always has a usable state even if it predates the checkpoint.
pub fn state(conn: &Connection, account_id: &str) -> Result<OnlineSyncState, String> {
    let existing = conn
        .query_row(
            &format!(
                "SELECT {STATE_COLS} FROM online_account_sync_state WHERE online_account_id = ?1"
            ),
            params![account_id],
            row_to_state,
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(state) = existing {
        return Ok(state);
    }
    // The account must exist; a checkpoint without an account is meaningless.
    online_accounts::get(conn, account_id)?;
    let now = now_ms();
    conn.execute(
        "INSERT OR IGNORE INTO online_account_sync_state (online_account_id, updated_at)
         VALUES (?1, ?2)",
        params![account_id, now],
    )
    .map_err(|e| e.to_string())?;
    conn.query_row(
        &format!("SELECT {STATE_COLS} FROM online_account_sync_state WHERE online_account_id = ?1"),
        params![account_id],
        row_to_state,
    )
    .map_err(|e| e.to_string())
}

/// Patch a checkpoint. Absent fields stay unchanged; `lastError` and
/// `providerCursor` accept null to clear them.
pub fn update_state(
    conn: &Connection,
    input: &OnlineSyncStateUpdateInput,
) -> Result<OnlineSyncState, String> {
    let mut current = state(conn, &input.account_id)?;
    if let Some(value) = input.last_successful_sync {
        current.last_successful_sync = value;
    }
    if let Some(value) = input.latest_game_timestamp {
        current.latest_game_timestamp = value;
    }
    if let Some(value) = input.provider_cursor.clone() {
        current.provider_cursor = value;
    }
    if let Some(value) = input.initial_import_complete {
        current.initial_import_complete = value;
    }
    if let Some(value) = input.initial_limit_complete {
        current.initial_limit_complete = value;
    }
    if let Some(value) = input.initial_limit_progress {
        current.initial_limit_progress = value.max(0);
    }
    if let Some(value) = input.oldest_game_timestamp {
        current.oldest_game_timestamp = value;
    }
    if let Some(value) = input.oldest_provider_cursor.clone() {
        current.oldest_provider_cursor = value;
    }
    if let Some(value) = input.oldest_backfill_complete {
        current.oldest_backfill_complete = value;
    }
    if let Some(value) = input.backfill_active {
        current.backfill_active = value;
    }
    if let Some(value) = input.backfill_target {
        current.backfill_target = value;
    }
    if let Some(value) = input.backfill_progress {
        current.backfill_progress = value.max(0);
    }
    if let Some(value) = input.sync_status.clone() {
        if !SYNC_STATUS_VALUES.contains(&value.as_str()) {
            return Err(format!(
                "unknown sync status '{value}' (expected one of {})",
                SYNC_STATUS_VALUES.join(", ")
            ));
        }
        current.sync_status = value;
    }
    if let Some(value) = input.last_error.clone() {
        current.last_error = value;
    }
    if let Some(value) = input.games_imported {
        current.games_imported = value.max(0);
    }
    let modified = now_ms();
    conn.execute(
        "UPDATE online_account_sync_state
            SET last_successful_sync = ?1, latest_game_timestamp = ?2,
                provider_cursor = ?3, initial_import_complete = ?4,
                initial_limit_complete = ?5, initial_limit_progress = ?6,
                oldest_game_timestamp = ?7, oldest_provider_cursor = ?8,
                oldest_backfill_complete = ?9, backfill_active = ?10,
                backfill_target = ?11, backfill_progress = ?12,
                sync_status = ?13, last_error = ?14, games_imported = ?15,
                updated_at = ?16
          WHERE online_account_id = ?17",
        params![
            current.last_successful_sync,
            current.latest_game_timestamp,
            current.provider_cursor,
            current.initial_import_complete,
            current.initial_limit_complete,
            current.initial_limit_progress,
            current.oldest_game_timestamp,
            current.oldest_provider_cursor,
            current.oldest_backfill_complete,
            current.backfill_active,
            current.backfill_target,
            current.backfill_progress,
            current.sync_status,
            current.last_error,
            current.games_imported,
            modified,
            current.online_account_id
        ],
    )
    .map_err(|e| e.to_string())?;
    state(conn, &current.online_account_id)
}

/// Startup recovery for a process that died mid-sync. The worker threads are
/// gone, so a persisted `running` row can never become live again on its own.
/// Only the status is reset: cursors, counters and backfill progress are left
/// exactly as the last committed batch wrote them, so the next run resumes
/// instead of starting over (or losing data by "finishing" the old run).
pub fn recover_running(conn: &Connection) -> Result<usize, String> {
    conn.execute(
        "UPDATE online_account_sync_state
            SET sync_status = 'idle', updated_at = ?1
          WHERE sync_status = 'running'",
        params![now_ms()],
    )
    .map_err(|e| e.to_string())
}

/// Arm a backfill. A different target starts a fresh budget; the same target
/// resumes the committed progress of an interrupted backfill. Neither branch
/// touches the newest-game cursor, the provider cursor or imported-game rows.
pub fn prepare_backfill(
    conn: &Connection,
    account_id: &str,
    limit: i64,
) -> Result<OnlineSyncState, String> {
    let current = state(conn, account_id)?;
    if current.backfill_active && current.backfill_target == Some(limit) {
        return Ok(current);
    }
    update_state(
        conn,
        &OnlineSyncStateUpdateInput {
            account_id: account_id.to_string(),
            backfill_active: Some(true),
            backfill_target: Some(Some(limit)),
            backfill_progress: Some(0),
            ..OnlineSyncStateUpdateInput::default()
        },
    )
}

// ------------------------------------------------- archive validators (Chess.com)

/// The `ETag`/`Last-Modified` pair of one monthly archive. Storing them lets
/// the next incremental run send a conditional request and skip an unchanged
/// month with a `304 Not Modified`.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ArchiveValidators {
    pub etag: Option<String>,
    pub last_modified: Option<String>,
}

impl ArchiveValidators {
    pub fn is_empty(&self) -> bool {
        self.etag
            .as_deref()
            .map_or(true, |value| value.trim().is_empty())
            && self
                .last_modified
                .as_deref()
                .map_or(true, |value| value.trim().is_empty())
    }
}

/// The validators saved for one account's archive month, if any.
pub fn archive_validators(
    conn: &Connection,
    account_id: &str,
    month: &str,
) -> Result<Option<ArchiveValidators>, String> {
    conn.query_row(
        "SELECT etag, last_modified FROM online_archive_cache
          WHERE online_account_id = ?1 AND month = ?2",
        params![account_id, month],
        |row| {
            Ok(ArchiveValidators {
                etag: row.get(0)?,
                last_modified: row.get(1)?,
            })
        },
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Save (or clear, when both values are absent) the validators of an archive
/// that was just imported. This is a cache: the caller treats a failure as
/// best-effort and must never fail a stored page because of it.
pub fn store_archive_validators(
    conn: &Connection,
    account_id: &str,
    month: &str,
    validators: &ArchiveValidators,
) -> Result<(), String> {
    if validators.is_empty() {
        conn.execute(
            "DELETE FROM online_archive_cache
              WHERE online_account_id = ?1 AND month = ?2",
            params![account_id, month],
        )
        .map_err(|e| e.to_string())?;
        return Ok(());
    }
    conn.execute(
        "INSERT INTO online_archive_cache
             (online_account_id, month, etag, last_modified, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(online_account_id, month) DO UPDATE SET
             etag = excluded.etag,
             last_modified = excluded.last_modified,
             updated_at = excluded.updated_at",
        params![
            account_id,
            month,
            validators.etag,
            validators.last_modified,
            now_ms()
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Days-to-civil-date conversion (Howard Hinnant's algorithm) so a game
/// timestamp can be stored in the PGN date format (`YYYY.MM.DD`) without a
/// date library.
fn civil_date(epoch_seconds: i64) -> (i64, u32, u32) {
    let days = epoch_seconds.div_euclid(86_400);
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as i64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// A game normalised into the columns it is stored in. `index` is the
/// position of the game in the batch it came from, so failures are reported
/// against the caller's batch.
struct StoredGame {
    index: usize,
    external_game_id: String,
    owner_side: Option<String>,
    white_id: Option<String>,
    black_id: Option<String>,
    white_name: Option<String>,
    black_name: Option<String>,
    result: String,
    date: Option<String>,
    event: Option<String>,
    site: Option<String>,
    round: Option<String>,
    eco: Option<String>,
    opening: Option<String>,
    ply_count: Option<i64>,
    metadata_error: Option<String>,
    time_control_raw: Option<String>,
    time_control_json: Option<String>,
    time_control_base_seconds: Option<i64>,
    time_control_increment_seconds: Option<i64>,
    time_control_category: Option<String>,
    white_elo: Option<i64>,
    black_elo: Option<i64>,
    opening_ply: Option<i64>,
    comments: Option<String>,
    pgn: String,
    content_hash: String,
}

/// Normalise one fetched game. `owner_side` decides which side is linked to
/// the account's player; the other side keeps its name and gets no player.
fn normalize(
    index: usize,
    game: &OnlineGameInput,
    account: &OnlineAccount,
) -> Result<StoredGame, String> {
    let external_game_id = game.external_game_id.trim();
    if external_game_id.is_empty() {
        return Err("game has no external id".into());
    }
    if game.pgn.trim().is_empty() {
        return Err("game has no pgn".into());
    }
    // Header-derived fields come from the shared extraction, the same
    // values the previous per-header reads produced. (Ratings are parsed
    // by the extractor but not stored on this path yet — Stage 6.)
    let extracted = super::game_metadata::extract(&game.pgn);

    // The result comes from the PGN header; a missing header means an
    // unfinished game, a bogus one is a broken game.
    let result = extracted.result.clone().unwrap_or_else(|| "*".to_string());
    if !RESULT_VALUES.contains(&result.as_str()) {
        return Err(format!("invalid result '{result}'"));
    }

    // Stage 3 gate, same rules as every other path: the provider hint and
    // the PGN signals are combined by the shared detector. An error here
    // fails only this game (counted in the batch report, never imported)
    // and leaves the rest of the sync untouched.
    super::game_metadata::validate_supported_variant(&game.pgn, game.variant.as_deref())?;

    let date = extracted.date.clone().or_else(|| {
        game.played_at.map(|seconds| {
            let (year, month, day) = civil_date(seconds);
            format!("{year:04}.{month:02}.{day:02}")
        })
    });

    let white_name = game
        .white_name
        .clone()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| extracted.white_name.clone());
    let black_name = game
        .black_name
        .clone()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| extracted.black_name.clone());

    // The owner is the account's player; the opponent is never linked.
    let (white_id, black_id) = match game.owner_side.as_deref() {
        Some("white") => (Some(account.player_id.clone()), None),
        Some("black") => (None, Some(account.player_id.clone())),
        _ => (None, None),
    };

    Ok(StoredGame {
        index,
        external_game_id: external_game_id.to_string(),
        owner_side: game.owner_side.clone(),
        white_id,
        black_id,
        white_name,
        black_name,
        result,
        date,
        event: extracted.event.clone(),
        site: extracted.site.clone(),
        round: extracted.round.clone(),
        eco: extracted.eco.clone(),
        opening: extracted.opening.clone(),
        ply_count: extracted.ply_count,
        metadata_error: if extracted.errors.is_empty() {
            None
        } else {
            Some(extracted.errors.join("; "))
        },
        time_control_raw: extracted.time_control_raw.clone(),
        time_control_json: super::game_metadata::time_control_json(&extracted.time_control),
        time_control_base_seconds: extracted.time_control_base_seconds,
        time_control_increment_seconds: extracted.time_control_increment_seconds,
        time_control_category: extracted.time_control_category.clone(),
        white_elo: extracted.white_elo,
        black_elo: extracted.black_elo,
        opening_ply: extracted.opening_ply,
        comments: extracted.comments.clone(),
        pgn: game.pgn.clone(),
        content_hash: content_hash(&game.pgn),
    })
}

/// The external ids of this batch that the library already knows.
fn known_external_ids(
    conn: &Connection,
    platform: &str,
    ids: &[String],
) -> Result<Vec<String>, String> {
    let mut known = Vec::new();
    for chunk in ids.chunks(PREFILTER_CHUNK) {
        let placeholders = vec!["?"; chunk.len()].join(", ");
        let sql = format!(
            "SELECT external_game_id FROM games
             WHERE source_platform = ?1 AND external_game_id IN ({placeholders})"
        );
        let mut params: Vec<Box<dyn ToSql>> = Vec::with_capacity(chunk.len() + 1);
        params.push(Box::new(platform.to_string()));
        for id in chunk {
            params.push(Box::new(id.clone()));
        }
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let mut rows = stmt
            .query_map(params_from_iter(params), |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        while let Some(row) = rows.next() {
            known.push(row.map_err(|e| e.to_string())?);
        }
    }
    Ok(known)
}

/// Link the importing account's player to a game that is already stored.
///
/// This is how a game between two existing players ends up associated with
/// both: John's account imports it first (linking John's side), then Peter's
/// account sees the duplicate and fills the other side. Only a NULL link is
/// ever filled — an existing association is never overwritten, and no player
/// row is created. Games stored by hand have no external id, so they are
/// never matched here.
fn link_duplicate_owner(
    conn: &Connection,
    platform: &str,
    external_game_id: &str,
    owner_side: Option<&str>,
    player_id: &str,
) -> Result<(), String> {
    let column = match owner_side {
        Some("white") => "white_id",
        Some("black") => "black_id",
        _ => return Ok(()),
    };
    conn.execute(
        &format!(
            "UPDATE games SET {column} = ?1
              WHERE source_platform = ?2 AND external_game_id = ?3 AND {column} IS NULL"
        ),
        params![player_id, platform, external_game_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Record the provenance of an online game in the same savepoint as the game
/// insert or duplicate association.
fn record_online_source(
    conn: &Connection,
    account: &OnlineAccount,
    game_id: &str,
    external_game_id: &str,
    source_label: &str,
) -> Result<(), String> {
    game_sources::insert(
        conn,
        &game_sources::GameSourceInput {
            game_id: game_id.to_string(),
            source_kind: SOURCE_ONLINE.to_string(),
            provider: Some(account.platform.clone()),
            provider_game_id: Some(external_game_id.to_string()),
            account_id: Some(account.id.clone()),
            account_provider_id: account.platform_user_id.clone(),
            account_username: Some(account.username.clone()),
            source_label: Some(source_label.to_string()),
        },
    )
    .map(|_| ())
}

/// Find the game hidden behind an insert conflict. The provider id is the
/// primary identity; the PGN hash covers a game first added by hand.
fn existing_online_game(
    conn: &Connection,
    account: &OnlineAccount,
    game: &StoredGame,
) -> Result<Option<String>, String> {
    let by_provider: Option<String> = conn
        .query_row(
            "SELECT id FROM games
              WHERE source_platform = ?1 AND external_game_id = ?2",
            params![account.platform, game.external_game_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if by_provider.is_some() {
        return Ok(by_provider);
    }
    conn.query_row(
        "SELECT id FROM games WHERE content_hash = ?1",
        params![game.content_hash],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Maximum games in one SQLite transaction. A Chess.com month can contain
/// thousands of games; committing it in bounded chunks keeps the write lock,
/// WAL growth and rollback cost predictable without changing the caller's
/// checkpoint contract (the checkpoint is still written only after every
/// chunk of a batch succeeded).
pub const IMPORT_TRANSACTION_CHUNK: usize = 500;

/// Reports are diagnostics, not a second copy of the library. Keeping every
/// inserted id and error message made memory grow linearly with a 100,000-game
/// history even though the UI only shows totals.
pub const MAX_REPORT_IMPORTED_IDS: usize = 100;
pub const MAX_REPORT_ERRORS: usize = 100;

/// Fold one import result into the run totals without letting diagnostic
/// vectors grow without bound. Counts stay exact; only the sample of ids and
/// errors is capped. `index_offset` shifts per-batch error indices into the
/// caller's batch space.
pub fn merge_import_report(
    total: &mut OnlineImportReport,
    page: &OnlineImportReport,
    index_offset: usize,
) {
    total.imported_games += page.imported_games;
    total.duplicate_games += page.duplicate_games;
    total.failed_games += page.failed_games;

    let id_room = MAX_REPORT_IMPORTED_IDS.saturating_sub(total.imported_ids.len());
    total
        .imported_ids
        .extend(page.imported_ids.iter().take(id_room).cloned());

    let error_room = MAX_REPORT_ERRORS.saturating_sub(total.errors.len());
    total.errors.extend(
        page.errors
            .iter()
            .take(error_room)
            .map(|failure| ImportFailure {
                index: index_offset + failure.index,
                error: failure.error.clone(),
            }),
    );
}

/// Store a batch of online games.
///
/// The batch is split into bounded transactions; each game gets a savepoint,
/// so one bad game is reported and skipped instead of aborting the rest.
pub fn import_games(
    conn: &Connection,
    input: &OnlineGameImportInput,
) -> Result<OnlineImportReport, String> {
    let account = online_accounts::get(conn, &input.account_id)?;
    if !PLATFORM_VALUES.contains(&account.platform.as_str()) {
        return Err(format!("unknown platform '{}'", account.platform));
    }
    if let Some(collection_id) = &input.collection_id {
        collections::get_collection(conn, collection_id)?;
    }

    let mut total = OnlineImportReport {
        total_games: input.games.len(),
        ..Default::default()
    };
    for (chunk, games) in input.games.chunks(IMPORT_TRANSACTION_CHUNK).enumerate() {
        let page = import_games_chunk(
            conn,
            &account,
            input,
            games,
            chunk * IMPORT_TRANSACTION_CHUNK,
        )?;
        // `import_games_chunk` already uses global indices.
        merge_import_report(&mut total, &page, 0);
    }
    Ok(total)
}

/// One bounded transaction from a larger caller batch.
fn import_games_chunk(
    conn: &Connection,
    account: &OnlineAccount,
    input: &OnlineGameImportInput,
    games: &[OnlineGameInput],
    index_offset: usize,
) -> Result<OnlineImportReport, String> {
    let mut report = OnlineImportReport {
        total_games: games.len(),
        ..Default::default()
    };

    // Normalise first: a game that cannot be normalised is reported and
    // never reaches the database.
    let mut pending: Vec<StoredGame> = Vec::with_capacity(games.len());
    for (index, game) in games.iter().enumerate() {
        match normalize(index_offset + index, game, account) {
            Ok(stored) => pending.push(stored),
            Err(error) => {
                report.failed_games += 1;
                report.errors.push(ImportFailure {
                    index: index_offset + index,
                    error,
                });
            }
        }
    }

    let source = input
        .source
        .clone()
        .unwrap_or_else(|| format!("{}:{}", account.platform, account.username));
    let imported_at = now_ms();

    // The statement is prepared on the connection (not the transaction) so
    // the per-game savepoints can be taken while it stays alive.
    let mut stmt = conn
        .prepare(
            "INSERT INTO games (collection_id, white_id, black_id, white_name, black_name,
                                result, date, event, site, round, eco, opening, pgn,
                                content_hash, imported_at, source, source_platform,
                                external_game_id, imported_via_account_id,
                                created_at, modified_at, classification, provider_id,
                                ply_count, metadata_extracted_version,
                                metadata_extraction_error, time_control_raw,
                                time_control_json, time_control_base_seconds,
                                time_control_increment_seconds, time_control_category,
                                white_elo, black_elo, opening_ply, comments)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                     ?17, ?18, ?19, ?20, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30,
                     ?31, ?32, ?33, ?34)
             ON CONFLICT DO NOTHING
             RETURNING id",
        )
        .map_err(|e| e.to_string())?;

    let mut tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start transaction: {e}"))?;

    // One indexed query for the whole chunk: which of these games do we
    // already know? Known games still gain a source row for THIS account.
    let ids: Vec<String> = pending
        .iter()
        .map(|game| game.external_game_id.clone())
        .collect();
    let known = known_external_ids(&tx, &account.platform, &ids)?;
    let known: std::collections::HashSet<&String> = known.iter().collect();
    let mut fresh: Vec<StoredGame> = Vec::with_capacity(pending.len());
    for game in pending {
        if known.contains(&game.external_game_id) {
            let mut savepoint = tx
                .savepoint()
                .map_err(|e| format!("cannot start duplicate savepoint: {e}"))?;
            let result = (|| -> Result<(), String> {
                link_duplicate_owner(
                    &savepoint,
                    &account.platform,
                    &game.external_game_id,
                    game.owner_side.as_deref(),
                    &account.player_id,
                )?;
                if let Some(existing) = existing_online_game(&savepoint, account, &game)? {
                    record_online_source(
                        &savepoint,
                        account,
                        &existing,
                        &game.external_game_id,
                        &source,
                    )?;
                }
                Ok(())
            })();
            match result {
                Ok(()) => {
                    savepoint
                        .commit()
                        .map_err(|e| format!("cannot commit duplicate source: {e}"))?;
                    report.duplicate_games += 1;
                }
                Err(error) => {
                    savepoint.rollback().ok();
                    report.failed_games += 1;
                    report.errors.push(ImportFailure {
                        index: game.index,
                        error,
                    });
                }
            }
        } else {
            fresh.push(game);
        }
    }

    for game in fresh.iter() {
        let mut savepoint = tx
            .savepoint()
            .map_err(|e| format!("cannot start savepoint: {e}"))?;
        let inserted = stmt.query_row(
            params![
                input.collection_id,
                game.white_id,
                game.black_id,
                game.white_name,
                game.black_name,
                game.result,
                game.date,
                game.event,
                game.site,
                game.round,
                game.eco,
                game.opening,
                game.pgn,
                game.content_hash,
                imported_at,
                source,
                account.platform,
                game.external_game_id,
                account.id,
                imported_at,
                "online",
                providers::resolve_provider_for_platform(conn, "online", Some(&account.platform))?,
                game.ply_count,
                super::game_metadata::METADATA_EXTRACTED_VERSION,
                game.metadata_error,
                game.time_control_raw,
                game.time_control_json,
                game.time_control_base_seconds,
                game.time_control_increment_seconds,
                game.time_control_category,
                game.white_elo,
                game.black_elo,
                game.opening_ply,
                game.comments
            ],
            |row| row.get::<_, String>(0),
        );
        match inserted {
            Ok(id) => {
                // The game and its source association commit together. A
                // source failure rolls the new game back as well.
                if let Err(error) =
                    record_online_source(&savepoint, &account, &id, &game.external_game_id, &source)
                {
                    savepoint.rollback().ok();
                    report.failed_games += 1;
                    report.errors.push(ImportFailure {
                        index: game.index,
                        error,
                    });
                    continue;
                }
                savepoint
                    .commit()
                    .map_err(|e| format!("cannot commit game: {e}"))?;
                report.imported_games += 1;
                report.imported_ids.push(id);
            }
            // The unique index rejected the insert: the game is already known
            // (same external id, or the same PGN imported by hand). The source
            // association is still recorded for THIS account in the same
            // savepoint, so replayed imports never lose provenance.
            Err(rusqlite::Error::QueryReturnedNoRows) => {
                match existing_online_game(&savepoint, &account, &game) {
                    Ok(Some(id)) => {
                        if let Err(error) = record_online_source(
                            &savepoint,
                            &account,
                            &id,
                            &game.external_game_id,
                            &source,
                        ) {
                            savepoint.rollback().ok();
                            report.failed_games += 1;
                            report.errors.push(ImportFailure {
                                index: game.index,
                                error,
                            });
                            continue;
                        }
                        savepoint
                            .commit()
                            .map_err(|e| format!("cannot commit game: {e}"))?;
                        report.duplicate_games += 1;
                    }
                    Ok(None) => {
                        savepoint.rollback().ok();
                        report.failed_games += 1;
                        report.errors.push(ImportFailure {
                            index: game.index,
                            error: "duplicate game could not be identified".into(),
                        });
                    }
                    Err(error) => {
                        savepoint.rollback().ok();
                        report.failed_games += 1;
                        report.errors.push(ImportFailure {
                            index: game.index,
                            error,
                        });
                    }
                }
            }
            Err(error) => {
                savepoint.rollback().ok();
                report.failed_games += 1;
                report.errors.push(ImportFailure {
                    index: game.index,
                    error: error.to_string(),
                });
            }
        }
    }
    drop(stmt);
    tx.commit()
        .map_err(|e| format!("cannot commit import batch: {e}"))?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        collections, game_sources, open_test_db, players,
        types::{GameInput, OnlineAccountCreateInput},
    };

    fn setup() -> (Connection, String, OnlineAccount) {
        let conn = open_test_db();
        let player_id = players::create(&conn, "John", None).expect("player").id;
        let account = online_accounts::create(
            &conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: "lichess".into(),
                username: "john123".into(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
        .expect("account");
        (conn, account.player_id.clone(), account)
    }

    fn account_for(
        conn: &Connection,
        platform: &str,
        username: &str,
        player_name: &str,
    ) -> OnlineAccount {
        let player_id = players::create(conn, player_name, None).expect("player").id;
        online_accounts::create(
            conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: platform.to_string(),
                username: username.to_string(),
                platform_user_id: Some(format!("stable-{username}")),
                initial_historical_limit: None,
            },
        )
        .expect("account")
    }

    fn game(external_id: &str, owner_side: Option<&str>) -> OnlineGameInput {
        OnlineGameInput {
            external_game_id: external_id.to_string(),
            pgn: format!(
                "[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/{external_id}\"]\n\
                 [Date \"2026.09.02\"]\n[White \"john123\"]\n[Black \"opponent\"]\n\
                 [Result \"1-0\"]\n\n1. e4 e5 2. Nf3 1-0"
            ),
            white_name: Some("john123".into()),
            black_name: Some("opponent".into()),
            owner_side: owner_side.map(str::to_string),
            played_at: Some(1_788_000_000),
            variant: None,
        }
    }

    fn import(
        conn: &Connection,
        account: &OnlineAccount,
        games: Vec<OnlineGameInput>,
    ) -> OnlineImportReport {
        import_games(
            conn,
            &OnlineGameImportInput {
                account_id: account.id.clone(),
                games,
                collection_id: None,
                source: None,
            },
        )
        .expect("import")
    }

    #[test]
    fn equivalent_games_get_identical_metadata_on_every_path() {
        // Every derived/stored metadata field Stage 6 standardises, read
        // back through the full-game DTO.
        #[derive(Debug, PartialEq)]
        struct Snapshot {
            ply_count: Option<i64>,
            move_count: Option<i64>,
            eco: Option<String>,
            opening: Option<String>,
            opening_ply: Option<i64>,
            white_elo: Option<i64>,
            black_elo: Option<i64>,
            time_control_raw: Option<String>,
            time_control: Vec<crate::db::types::TimeControlStage>,
            time_control_base_seconds: Option<i64>,
            time_control_increment_seconds: Option<i64>,
            time_control_category: Option<String>,
            metadata_extraction_error: Option<String>,
            metadata_extracted_version: i64,
        }
        fn snapshot(game: &crate::db::types::Game) -> Snapshot {
            Snapshot {
                ply_count: game.ply_count,
                move_count: game.move_count,
                eco: game.eco.clone(),
                opening: game.opening.clone(),
                opening_ply: game.opening_ply,
                white_elo: game.white_elo,
                black_elo: game.black_elo,
                time_control_raw: game.time_control_raw.clone(),
                time_control: game.time_control.clone(),
                time_control_base_seconds: game.time_control_base_seconds,
                time_control_increment_seconds: game.time_control_increment_seconds,
                time_control_category: game.time_control_category.clone(),
                metadata_extraction_error: game.metadata_extraction_error.clone(),
                metadata_extracted_version: game.metadata_extracted_version,
            }
        }
        let cases: Vec<(&str, String)> = vec![
            (
                "standard",
                "[Event \"Test\"]\n[Site \"Arena\"]\n[Date \"2026.01.01\"]\n[Round \"2\"]\n[White \"john123\"]\n[Black \"opponent\"]\n[WhiteElo \"2450\"]\n[BlackElo \"?\"]\n[ECO \"C50\"]\n[Opening \"Italian Game\"]\n[OpeningPly \"6\"]\n[TimeControl \"300+3\"]\n[Result \"1-0\"]\n\n1. e4 e5 2. Nf3 1-0".into(),
            ),
            (
                "custom-fen",
                "[SetUp \"1\"]\n[FEN \"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2\"]\n[White \"john123\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\n2. Nf3 Nc6 1-0".into(),
            ),
            (
                "missing-tc",
                "[White \"john123\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0".into(),
            ),
            (
                "unknown-tc",
                "[White \"john123\"]\n[Black \"opponent\"]\n[TimeControl \"?\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0".into(),
            ),
            (
                "untimed",
                "[White \"john123\"]\n[Black \"opponent\"]\n[TimeControl \"-\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0".into(),
            ),
            (
                "malformed-tc",
                "[White \"john123\"]\n[Black \"opponent\"]\n[TimeControl \"soon\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0".into(),
            ),
            (
                "comments-variations",
                "[White \"john123\"]\n[Black \"opponent\"]\n[TimeControl \"600\"]\n[Result \"1-0\"]\n\n1. e4 {note} e5 $1 (1... c5 2. Nf3) 2. Nf3 Nc6 1-0".into(),
            ),
        ];
        for (label, pgn) in &cases {
            let input = |pgn: &str| crate::db::types::GameInput {
                white_id: None,
                black_id: None,
                white_name: None,
                black_name: None,
                white_elo: None,
                black_elo: None,
                result: None,
                date: None,
                event: None,
                site: None,
                round: None,
                comments: None,
                pgn: pgn.to_string(),
            };
            // Each path gets its own database: identical PGNs would
            // legitimately dedupe against each other on a shared one.
            let manual_conn = open_test_db();
            let manual = collections::create_game(&manual_conn, None, &input(pgn)).unwrap();

            let import_conn = open_test_db();
            let report = collections::import_games(
                &import_conn,
                None,
                &[input(pgn)],
                &collections::ImportOptions {
                    source: Some("parity.pgn".into()),
                    skip_duplicates: true,
                },
            )
            .unwrap();
            assert_eq!(
                report.imported_games, 1,
                "{label}: import failed: {:?}",
                report.errors
            );
            let imported = collections::get_game(&import_conn, &report.imported_ids[0]).unwrap();

            let online_input = |id: &str| OnlineGameInput {
                external_game_id: id.into(),
                pgn: pgn.clone(),
                white_name: Some("john123".into()),
                black_name: Some("opponent".into()),
                owner_side: Some("white".into()),
                played_at: Some(1_788_000_000),
                variant: None,
            };
            let lichess_conn = open_test_db();
            let lichess = account_for(&lichess_conn, "lichess", "john123", "John");
            let r1 = import(&lichess_conn, &lichess, vec![online_input("parity-lichess")]);
            assert_eq!(
                r1.imported_games, 1,
                "{label}: lichess import failed: {:?}",
                r1.errors
            );
            let lichess_game =
                collections::get_game(&lichess_conn, &r1.imported_ids[0]).unwrap();

            let chesscom_conn = open_test_db();
            let chesscom = account_for(&chesscom_conn, "chesscom", "johnsmith", "John Chess");
            let r2 = import(&chesscom_conn, &chesscom, vec![online_input("parity-chesscom")]);
            assert_eq!(
                r2.imported_games, 1,
                "{label}: chesscom import failed: {:?}",
                r2.errors
            );
            let chesscom_game =
                collections::get_game(&chesscom_conn, &r2.imported_ids[0]).unwrap();

            let expected = snapshot(&manual);
            assert_eq!(snapshot(&imported), expected, "{label}: PGN import vs manual");
            assert_eq!(snapshot(&lichess_game), expected, "{label}: Lichess vs manual");
            assert_eq!(snapshot(&chesscom_game), expected, "{label}: Chess.com vs manual");
        }
    }

    #[test]
    fn reimporting_a_game_never_resets_its_metadata() {
        let (conn, _, account) = setup();
        let first = import(&conn, &account, vec![game("reimport-1", Some("white"))]);
        let before = collections::get_game(&conn, &first.imported_ids[0]).unwrap();
        // Online reimport of the same external game: duplicate, untouched.
        let second = import(&conn, &account, vec![game("reimport-1", Some("white"))]);
        assert_eq!(second.duplicate_games, 1);
        let after = collections::get_game(&conn, &before.id).unwrap();
        assert_eq!(after.ply_count, before.ply_count);
        assert_eq!(after.time_control_raw, before.time_control_raw);
        assert_eq!(after.time_control_category, before.time_control_category);
        assert_eq!(after.metadata_extraction_error, before.metadata_extraction_error);
        // PGN reimport of the identical file content: duplicate, untouched.
        let pgn_input = crate::db::types::GameInput {
            white_id: None,
            black_id: None,
            white_name: None,
            black_name: None,
            white_elo: None,
            black_elo: None,
            result: None,
            date: None,
            event: None,
            site: None,
            round: None,
            comments: None,
            pgn: before.pgn.clone(),
        };
        let report = collections::import_games(
            &conn,
            None,
            &[pgn_input],
            &collections::ImportOptions {
                source: Some("again.pgn".into()),
                skip_duplicates: true,
            },
        )
        .unwrap();
        assert_eq!(report.duplicate_games, 1);
        let after_pgn = collections::get_game(&conn, &before.id).unwrap();
        assert_eq!(after_pgn.ply_count, before.ply_count);
        assert_eq!(after_pgn.white_elo, before.white_elo);
        assert_eq!(after_pgn.time_control_category, before.time_control_category);
    }

    #[test]
    fn lichess_and_chesscom_imports_store_identical_time_control_metadata() {
        let conn = open_test_db();
        let tc_pgn = |moves: &str| {
            format!("[Event \"Rated Blitz game\"]\n[Date \"2026.09.02\"]\n[TimeControl \"180+2\"]\n[White \"john123\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\n{moves} 1-0")
        };
        let make = |id: &str, pgn: String| OnlineGameInput {
            external_game_id: id.into(),
            pgn,
            white_name: Some("john123".into()),
            black_name: Some("opponent".into()),
            owner_side: Some("white".into()),
            played_at: Some(1_788_000_000),
            variant: None,
        };
        let lichess = account_for(&conn, "lichess", "john123", "John");
        let chesscom = account_for(&conn, "chesscom", "johnsmith", "John Chess");
        let r1 = import(
            &conn,
            &lichess,
            vec![make("tc-lichess", tc_pgn("1. e4 e5"))],
        );
        let r2 = import(
            &conn,
            &chesscom,
            vec![make("tc-chesscom", tc_pgn("1. d4 d5"))],
        );
        for report in [&r1, &r2] {
            let stored = collections::get_game(&conn, &report.imported_ids[0]).unwrap();
            assert_eq!(stored.time_control_raw.as_deref(), Some("180+2"));
            assert_eq!(stored.time_control_base_seconds, Some(180));
            assert_eq!(stored.time_control_increment_seconds, Some(2));
            assert_eq!(
                stored.time_control,
                vec![crate::db::types::TimeControlStage {
                    moves: None,
                    base_seconds: 180,
                    increment_seconds: 2,
                }]
            );
            assert_eq!(stored.metadata_extracted_version, 5);
            assert_eq!(stored.time_control_category.as_deref(), Some("blitz"));
        }
    }

    #[test]
    fn online_imports_store_game_level_comments() {
        let (conn, _, account) = setup();
        let mut root = game("comment-root", Some("white"));
        root.pgn = root.pgn.replacen("\n\n", "\n\n{ online idea } ", 1);
        let mut header = game("comment-header", Some("white"));
        header.pgn = format!("[comments \"header idea\"]\n{}", header.pgn);
        let report = import(&conn, &account, vec![root, header]);
        assert_eq!(report.imported_games, 2);
        let root_stored = collections::get_game(&conn, &report.imported_ids[0]).unwrap();
        let header_stored = collections::get_game(&conn, &report.imported_ids[1]).unwrap();
        assert_eq!(root_stored.comments.as_deref(), Some("online idea"));
        assert_eq!(header_stored.comments.as_deref(), Some("header idea"));
    }

    #[test]
    fn unsupported_online_variants_fail_per_game_without_importing() {
        let (conn, _, account) = setup();
        // Variant declared in the provider PGN.
        let mut atomic = game("atomic-1", Some("white"));
        atomic.pgn = atomic.pgn.replace("[Result", "[Variant \"Atomic\"]\n[Result");
        let report = import(&conn, &account, vec![atomic]);
        assert_eq!(report.imported_games, 0);
        assert_eq!(report.failed_games, 1);
        assert!(report.errors[0].error.contains("Atomic"), "{}", report.errors[0].error);
        // Variant reported only by the provider hint.
        let mut hinted = game("hint-960", Some("white"));
        hinted.variant = Some("chess960".into());
        let report = import(&conn, &account, vec![hinted]);
        assert_eq!(report.imported_games, 0);
        assert_eq!(report.failed_games, 1);
        assert!(report.errors[0].error.contains("Chess960"), "{}", report.errors[0].error);
        // Neither game reached the library; a standard game in a mixed
        // batch still imports normally.
        let mixed = import(
            &conn,
            &account,
            vec![
                game("std-1", Some("white")),
                {
                    let mut g = game("std-2", Some("white"));
                    g.variant = Some("standard".into());
                    g
                },
            ],
        );
        assert_eq!(mixed.imported_games, 2);
        assert_eq!(mixed.failed_games, 0);
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2);
    }

    #[test]
    fn an_online_import_populates_ply_metadata() {
        let (conn, _, account) = setup();
        // Fixture PGN mainline: 1. e4 e5 2. Nf3 = 3 ply.
        let report = import(&conn, &account, vec![game("ply-1", Some("white"))]);
        let stored = collections::get_game(&conn, &report.imported_ids[0]).unwrap();
        assert_eq!(stored.ply_count, Some(3));
        assert_eq!(stored.move_count, Some(2));
        assert_eq!(stored.metadata_extracted_version, 5);
        assert_eq!(stored.metadata_extraction_error, None);
    }

    #[test]
    fn imported_games_are_stored_with_their_provenance() {
        let (conn, player_id, account) = setup();
        let report = import(&conn, &account, vec![game("abc123", Some("white"))]);
        assert_eq!(report.imported_games, 1);
        assert_eq!(report.duplicate_games, 0);
        assert_eq!(report.failed_games, 0);
        assert_eq!(report.imported_ids.len(), 1);

        let games = collections::list_games(&conn, None, 10, 0).unwrap();
        assert_eq!(games.len(), 1);
        let stored = &games[0];
        assert_eq!(stored.provider_id, providers::PROVIDER_LICHESS);
        assert_eq!(stored.classification, "online");
        assert_eq!(stored.source_platform.as_deref(), Some("lichess"));
        assert_eq!(stored.external_game_id.as_deref(), Some("abc123"));
        assert_eq!(
            stored.imported_via_account_id.as_deref(),
            Some(account.id.as_str())
        );
        assert_eq!(stored.source.as_deref(), Some("lichess:john123"));
        assert!(stored.imported_at.is_some());
        assert!(stored.content_hash.is_some());
        assert_eq!(stored.white_id.as_deref(), Some(player_id.as_str()));
        assert_eq!(stored.white_name.as_deref(), Some("john123"));
        assert_eq!(stored.date.as_deref(), Some("2026.09.02"));
        assert_eq!(stored.eco, None);
    }

    #[test]
    fn renaming_system_providers_does_not_change_sync_destinations() {
        let conn = open_test_db();
        providers::rename(&conn, providers::PROVIDER_LICHESS, "My Lichess").unwrap();
        providers::rename(&conn, providers::PROVIDER_CHESSCOM, "My Chess.com").unwrap();

        let lichess = account_for(&conn, "lichess", "john123", "John");
        let chesscom = account_for(&conn, "chesscom", "peter456", "Peter");
        import(&conn, &lichess, vec![game("lichess-1", Some("white"))]);
        import(&conn, &chesscom, vec![game("chesscom-1", Some("white"))]);

        let stored = collections::list_games(&conn, None, 10, 0).unwrap();
        let lichess_game = stored
            .iter()
            .find(|g| g.external_game_id.as_deref() == Some("lichess-1"))
            .unwrap();
        let chesscom_game = stored
            .iter()
            .find(|g| g.external_game_id.as_deref() == Some("chesscom-1"))
            .unwrap();
        assert_eq!(lichess_game.provider_id, providers::PROVIDER_LICHESS);
        assert_eq!(chesscom_game.provider_id, providers::PROVIDER_CHESSCOM);
        assert_eq!(lichess_game.source_platform.as_deref(), Some("lichess"));
        assert_eq!(chesscom_game.source_platform.as_deref(), Some("chesscom"));
    }

    #[test]
    fn an_online_import_creates_a_complete_source_association() {
        let conn = open_test_db();
        let account = account_for(&conn, "lichess", "john123", "John");
        let report = import(&conn, &account, vec![game("abc123", Some("white"))]);
        let game_id = &report.imported_ids[0];

        let sources = game_sources::list_for_game(&conn, game_id).unwrap();
        assert_eq!(sources.len(), 1);
        let source = &sources[0];
        assert_eq!(source.game_id, *game_id);
        assert_eq!(source.source_kind, game_sources::SOURCE_ONLINE);
        assert_eq!(source.provider.as_deref(), Some("lichess"));
        assert_eq!(source.provider_game_id.as_deref(), Some("abc123"));
        assert_eq!(source.account_id.as_deref(), Some(account.id.as_str()));
        assert_eq!(
            source.account_provider_id.as_deref(),
            Some("stable-john123")
        );
        assert_eq!(source.account_username.as_deref(), Some("john123"));
        assert_eq!(source.source_label.as_deref(), Some("lichess:john123"));
    }

    #[test]
    fn a_second_account_importing_the_same_game_adds_a_second_source() {
        let conn = open_test_db();
        let first = account_for(&conn, "lichess", "john123", "John");
        let second = account_for(&conn, "lichess", "peter456", "Peter");

        assert_eq!(
            import(&conn, &first, vec![game("shared-1", Some("white"))]).imported_games,
            1
        );
        let duplicate = import(&conn, &second, vec![game("shared-1", Some("black"))]);
        assert_eq!(duplicate.imported_games, 0);
        assert_eq!(duplicate.duplicate_games, 1);
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            1
        );

        let game_id: String = conn
            .query_row("SELECT id FROM games", [], |row| row.get(0))
            .unwrap();
        let sources = game_sources::list_for_game(&conn, &game_id).unwrap();
        assert_eq!(sources.len(), 2, "both accounts keep their own provenance");
        let accounts: Vec<&str> = sources
            .iter()
            .map(|source| source.account_id.as_deref().unwrap_or_default())
            .collect();
        assert!(accounts.contains(&first.id.as_str()));
        assert!(accounts.contains(&second.id.as_str()));
        assert!(sources
            .iter()
            .all(|source| source.provider_game_id.as_deref() == Some("shared-1")));
        let stored = collections::list_games(&conn, None, 10, 0)
            .unwrap()
            .remove(0);
        assert_eq!(
            stored.provider_id,
            providers::PROVIDER_LICHESS,
            "both accounts contribute to the same fixed provider"
        );
    }

    #[test]
    fn a_repeated_online_import_does_not_duplicate_source_rows() {
        let conn = open_test_db();
        let account = account_for(&conn, "lichess", "john123", "John");
        import(&conn, &account, vec![game("same-1", Some("white"))]);
        let second = import(&conn, &account, vec![game("same-1", Some("white"))]);
        assert_eq!(second.duplicate_games, 1);

        let game_id: String = conn
            .query_row("SELECT id FROM games", [], |row| row.get(0))
            .unwrap();
        assert_eq!(
            game_sources::list_for_game(&conn, &game_id).unwrap().len(),
            1
        );
    }

    #[test]
    fn a_failed_source_insert_rolls_back_the_online_game() {
        let conn = open_test_db();
        let account = account_for(&conn, "lichess", "john123", "John");
        conn.execute(
            "CREATE TRIGGER fail_source BEFORE INSERT ON game_sources
             BEGIN SELECT RAISE(ABORT, 'source failure'); END",
            [],
        )
        .unwrap();

        let report = import(&conn, &account, vec![game("rollback-1", Some("white"))]);
        assert_eq!(report.imported_games, 0);
        assert_eq!(report.failed_games, 1);
        assert!(report.errors[0].error.contains("source failure"));
        let games: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .unwrap();
        let sources: i64 = conn
            .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
            .unwrap();
        assert_eq!(games, 0, "the game rolls back with its source");
        assert_eq!(sources, 0);
    }

    #[test]
    fn different_providers_keep_distinct_game_identities() {
        let conn = open_test_db();
        let lichess = account_for(&conn, "lichess", "john123", "John");
        let chesscom = account_for(&conn, "chesscom", "johnsmith", "John Chess");

        let mut chesscom_game = game("same-id", Some("white"));
        chesscom_game.pgn = chesscom_game.pgn.replace("1. e4 e5", "1. d4 d5");
        import(&conn, &lichess, vec![game("same-id", Some("white"))]);
        import(&conn, &chesscom, vec![chesscom_game]);

        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            2
        );
        let providers: Vec<String> = conn
            .prepare("SELECT provider FROM game_sources ORDER BY provider")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            providers,
            vec!["chesscom".to_string(), "lichess".to_string()]
        );
    }

    #[test]
    fn the_opponent_never_becomes_a_player() {
        let (conn, _, account) = setup();
        let before: i64 = conn
            .query_row("SELECT COUNT(*) FROM players", [], |row| row.get(0))
            .unwrap();
        import(&conn, &account, vec![game("abc123", Some("white"))]);
        let after: i64 = conn
            .query_row("SELECT COUNT(*) FROM players", [], |row| row.get(0))
            .unwrap();
        assert_eq!(before, after, "an import must not create players");

        let stored = &collections::list_games(&conn, None, 10, 0).unwrap()[0];
        assert!(stored.black_id.is_none(), "the opponent must not be linked");
        assert_eq!(stored.black_name.as_deref(), Some("opponent"));
    }

    #[test]
    fn the_same_game_is_stored_once() {
        let (conn, _, account) = setup();
        let first = import(&conn, &account, vec![game("abc123", Some("white"))]);
        assert_eq!(first.imported_games, 1);

        let second = import(&conn, &account, vec![game("abc123", Some("white"))]);
        assert_eq!(second.imported_games, 0);
        assert_eq!(second.duplicate_games, 1);
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            1
        );
    }

    #[test]
    fn the_same_game_through_two_players_is_stored_once_and_links_both() {
        let (conn, john_id, account) = setup();
        let peter_id = players::create(&conn, "Peter", None).expect("player").id;
        let other = online_accounts::create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: peter_id.clone(),
                platform: "lichess".into(),
                username: "peter".into(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
        .expect("account");

        let first = import(&conn, &account, vec![game("abc123", Some("white"))]);
        assert_eq!(first.imported_games, 1);

        // Peter's account sees the same game from the other side: the row is
        // not duplicated, but Peter is linked where he played.
        let second = import(&conn, &other, vec![game("abc123", Some("black"))]);
        assert_eq!(second.imported_games, 0);
        assert_eq!(second.duplicate_games, 1);
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            1
        );

        let stored = collections::get_game(&conn, &first.imported_ids[0]).unwrap();
        assert_eq!(stored.white_id.as_deref(), Some(john_id.as_str()));
        assert_eq!(stored.black_id.as_deref(), Some(peter_id.as_str()));
    }

    #[test]
    fn a_duplicate_never_overwrites_an_existing_player_link() {
        let (conn, john_id, account) = setup();
        let peter_id = players::create(&conn, "Peter", None).expect("player").id;
        let other = online_accounts::create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: peter_id,
                platform: "lichess".into(),
                username: "peter".into(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
        .expect("account");

        let first = import(&conn, &account, vec![game("abc123", Some("white"))]);
        // Peter's account claims the white side too; John already owns it.
        let second = import(&conn, &other, vec![game("abc123", Some("white"))]);
        assert_eq!(second.duplicate_games, 1);

        let stored = collections::get_game(&conn, &first.imported_ids[0]).unwrap();
        assert_eq!(stored.white_id.as_deref(), Some(john_id.as_str()));
        assert!(stored.black_id.is_none());
    }

    #[test]
    fn a_batch_mixes_new_games_duplicates_and_failures() {
        let (conn, _, account) = setup();
        import(&conn, &account, vec![game("abc123", Some("white"))]);

        let mut broken = game("", Some("white"));
        broken.pgn = "1. e4".into();
        let report = import(
            &conn,
            &account,
            vec![
                game("abc123", Some("white")),
                game("def456", Some("black")),
                broken,
            ],
        );
        assert_eq!(report.total_games, 3);
        assert_eq!(report.imported_games, 1);
        assert_eq!(report.duplicate_games, 1);
        assert_eq!(report.failed_games, 1);
        assert_eq!(report.errors.len(), 1);
        assert_eq!(
            report.errors[0].index, 2,
            "the failure names its batch slot"
        );
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            2
        );
    }

    #[test]
    fn the_owner_side_decides_which_colour_is_linked() {
        let (conn, player_id, account) = setup();
        import(&conn, &account, vec![game("abc123", Some("black"))]);
        let stored = &collections::list_games(&conn, None, 10, 0).unwrap()[0];
        assert_eq!(stored.black_id.as_deref(), Some(player_id.as_str()));
        assert!(stored.white_id.is_none());
    }

    #[test]
    fn a_game_without_an_owner_side_is_stored_without_a_player_link() {
        let (conn, _, account) = setup();
        import(&conn, &account, vec![game("abc123", None)]);
        let stored = &collections::list_games(&conn, None, 10, 0).unwrap()[0];
        assert!(stored.white_id.is_none());
        assert!(stored.black_id.is_none());
        assert_eq!(stored.white_name.as_deref(), Some("john123"));
    }

    #[test]
    fn a_manually_added_game_is_never_touched_by_an_import() {
        let (conn, player_id, account) = setup();
        let manual = collections::create_game(
            &conn,
            None,
            &GameInput {
                white_id: Some(player_id),
                black_id: None,
                white_name: Some("John".into()),
                black_name: Some("Someone".into()),
                white_elo: None,
                black_elo: None,
                result: Some("1-0".into()),
                date: None,
                event: None,
                site: None,
                round: None,
                comments: None,
                pgn: "[White \"John\"]\n[Black \"Someone\"]\n[Result \"1-0\"]\n\n1. d4 d5 1-0"
                    .into(),
            },
        )
        .unwrap();

        let report = import(&conn, &account, vec![game("abc123", Some("white"))]);
        assert_eq!(report.imported_games, 1);

        let stored = collections::get_game(&conn, &manual.id).unwrap();
        assert!(stored.source_platform.is_none());
        assert!(stored.external_game_id.is_none());
        assert!(stored.imported_via_account_id.is_none());
        assert!(stored.imported_at.is_none());
        assert!(stored.content_hash.is_none());
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            2
        );
    }

    #[test]
    fn archive_validators_round_trip_and_clear() {
        let (conn, _, account) = setup();
        assert_eq!(
            archive_validators(&conn, &account.id, "2026-09").unwrap(),
            None
        );

        let validators = ArchiveValidators {
            etag: Some(r#"W/"abc""#.into()),
            last_modified: Some("Tue, 15 Nov 2026 13:42:40 GMT".into()),
        };
        store_archive_validators(&conn, &account.id, "2026-09", &validators).unwrap();
        assert_eq!(
            archive_validators(&conn, &account.id, "2026-09").unwrap(),
            Some(validators)
        );

        let updated = ArchiveValidators {
            etag: Some(r#"W/"def""#.into()),
            last_modified: None,
        };
        store_archive_validators(&conn, &account.id, "2026-09", &updated).unwrap();
        assert_eq!(
            archive_validators(&conn, &account.id, "2026-09").unwrap(),
            Some(updated)
        );

        store_archive_validators(&conn, &account.id, "2026-09", &ArchiveValidators::default())
            .unwrap();
        assert_eq!(
            archive_validators(&conn, &account.id, "2026-09").unwrap(),
            None
        );
    }

    #[test]
    fn a_checkpoint_is_created_and_patched() {
        let (conn, _, account) = setup();
        let initial = state(&conn, &account.id).unwrap();
        assert_eq!(initial.sync_status, "idle");
        assert!(!initial.initial_import_complete);

        let updated = update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: Some(Some(1_700_000_000_000)),
                latest_game_timestamp: Some(Some(1_788_000_000)),
                provider_cursor: Some(Some("2026/09".into())),
                initial_import_complete: Some(true),
                sync_status: Some("complete".into()),
                last_error: Some(None),
                games_imported: Some(42),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();
        assert_eq!(updated.sync_status, "complete");
        assert_eq!(updated.games_imported, 42);
        assert_eq!(updated.provider_cursor.as_deref(), Some("2026/09"));
        assert!(updated.initial_import_complete);
        assert!(updated.last_error.is_none());

        let error = update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: None,
                latest_game_timestamp: None,
                provider_cursor: None,
                initial_import_complete: None,
                sync_status: Some("bogus".into()),
                last_error: None,
                games_imported: None,
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap_err();
        assert!(
            error.contains("unknown sync status"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn backfill_preparation_resumes_or_restarts_only_its_own_budget() {
        let (conn, _, account) = setup();
        let normal = update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: Some(Some(1_700_000_000_000)),
                latest_game_timestamp: Some(Some(1_788_000_100)),
                provider_cursor: Some(Some("1788000100".into())),
                initial_import_complete: Some(true),
                initial_limit_complete: Some(true),
                initial_limit_progress: Some(4_000),
                sync_status: Some("complete".into()),
                games_imported: Some(4_000),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();

        let armed = prepare_backfill(&conn, &account.id, 5_000).unwrap();
        assert!(armed.backfill_active);
        assert_eq!(armed.backfill_target, Some(5_000));
        assert_eq!(armed.backfill_progress, 0);
        assert_eq!(armed.provider_cursor, normal.provider_cursor);
        assert_eq!(armed.initial_limit_progress, normal.initial_limit_progress);

        let committed = update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                backfill_progress: Some(1_500),
                oldest_game_timestamp: Some(Some(1_700_000_000)),
                oldest_provider_cursor: Some(Some("2007-06".into())),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();
        let resumed = prepare_backfill(&conn, &account.id, 5_000).unwrap();
        assert_eq!(resumed, committed, "the same target resumes its budget");
        assert_eq!(resumed.backfill_progress, 1_500);

        let restarted = prepare_backfill(&conn, &account.id, 1_000).unwrap();
        assert_eq!(restarted.backfill_target, Some(1_000));
        assert_eq!(restarted.backfill_progress, 0, "a new target starts fresh");
        assert_eq!(restarted.provider_cursor, normal.provider_cursor);
        assert_eq!(
            restarted.initial_limit_progress,
            normal.initial_limit_progress
        );
        assert_eq!(
            restarted.oldest_provider_cursor.as_deref(),
            Some("2007-06"),
            "resuming a different budget must not rewind the history boundary"
        );
    }

    #[test]
    fn startup_recovery_only_clears_the_running_status() {
        let (conn, _, account) = setup();
        let interrupted = update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: Some(Some(1_700_000_000_000)),
                latest_game_timestamp: Some(Some(1_788_000_100)),
                provider_cursor: Some(Some("1788000100".into())),
                initial_import_complete: Some(true),
                initial_limit_complete: Some(true),
                initial_limit_progress: Some(4_000),
                oldest_game_timestamp: Some(Some(1_700_000_000)),
                oldest_provider_cursor: Some(Some("2007-06".into())),
                oldest_backfill_complete: Some(false),
                backfill_active: Some(true),
                backfill_target: Some(Some(5_000)),
                backfill_progress: Some(1_500),
                sync_status: Some("running".into()),
                last_error: Some(None),
                games_imported: Some(4_000),
            },
        )
        .unwrap();

        assert_eq!(recover_running(&conn).unwrap(), 1);
        let recovered = state(&conn, &account.id).unwrap();
        assert_eq!(recovered.sync_status, "idle");
        assert_eq!(
            recovered.last_successful_sync,
            interrupted.last_successful_sync
        );
        assert_eq!(
            recovered.latest_game_timestamp,
            interrupted.latest_game_timestamp
        );
        assert_eq!(recovered.provider_cursor, interrupted.provider_cursor);
        assert_eq!(
            recovered.initial_limit_complete,
            interrupted.initial_limit_complete
        );
        assert_eq!(
            recovered.initial_limit_progress,
            interrupted.initial_limit_progress
        );
        assert_eq!(
            recovered.oldest_game_timestamp,
            interrupted.oldest_game_timestamp
        );
        assert_eq!(
            recovered.oldest_provider_cursor,
            interrupted.oldest_provider_cursor
        );
        assert!(recovered.backfill_active);
        assert_eq!(recovered.backfill_target, interrupted.backfill_target);
        assert_eq!(recovered.backfill_progress, interrupted.backfill_progress);
        assert_eq!(recovered.games_imported, interrupted.games_imported);
        assert!(recovered.updated_at >= interrupted.updated_at);
    }

    #[test]
    fn a_large_import_commits_in_chunks_and_caps_diagnostic_vectors() {
        let (conn, _, account) = setup();
        let games: Vec<OnlineGameInput> = (0..1_200)
            .map(|index| game(&format!("game{index:05}"), Some("white")))
            .collect();
        let report = import(&conn, &account, games);

        assert_eq!(report.total_games, 1_200);
        assert_eq!(report.imported_games, 1_200);
        assert_eq!(report.duplicate_games, 0);
        assert_eq!(report.failed_games, 0);
        assert_eq!(report.imported_ids.len(), MAX_REPORT_IMPORTED_IDS);
        let stored: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("count");
        assert_eq!(stored, 1_200);
    }

    #[test]
    fn import_errors_are_capped_without_losing_counts_or_indices() {
        let (conn, _, account) = setup();
        let mut games = vec![game("valid", Some("white"))];
        games.extend((0..150).map(|index| {
            let mut broken = game(&format!("broken{index}"), Some("white"));
            broken.pgn = String::new();
            broken
        }));
        let report = import(&conn, &account, games);

        assert_eq!(report.total_games, 151);
        assert_eq!(report.imported_games, 1);
        assert_eq!(report.failed_games, 150);
        assert_eq!(report.errors.len(), MAX_REPORT_ERRORS);
        assert_eq!(report.errors[0].index, 1);
        assert_eq!(report.errors[99].index, 100);
    }
}

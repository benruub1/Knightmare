// The bridge between a platform adapter and the game library.
//
// This module is the UI-independent import pipeline. Whether an import is
// started from an account row, a player-level "update" action, or a scheduled
// task, it goes through the same steps:
//
//   1. `fetch_page` — ask the platform for one bounded page. It performs
//      network I/O and never touches the database.
//   2. `store_batch` — write the page through the existing bulk importer and
//      advance the account's checkpoint. It only touches the database.
//
// Keeping the network step outside the database lock matters: `DbState`
// serialises every command behind one connection, and a slow platform request
// must not freeze the library UI. The orchestration loop lives in
// `sync::service`; it calls a fetch closure, then a store closure, for every
// page. That keeps the incremental logic independent of Tauri, of the UI and
// of the concrete platform adapter.
//
// Duplicate prevention, player linking and the "never create the opponent"
// rule live in `db::sync::import_games`. This module only stores a page and
// records where the run has got to.

use rusqlite::Connection;

use crate::db::online_accounts;
use crate::db::sync as library_sync;
use crate::db::{
    now_ms, OnlineAccount, OnlineAccountUpdateInput, OnlineGameImportInput, OnlineImportReport,
    OnlineSyncState, OnlineSyncStateUpdateInput,
};

use super::http::HttpClient;
use super::{fetch_games, verify_account, AccountIdentity, GameWindow, Platform, PlatformError};

/// The archive identity of a fetched Chess.com page. It is `None` for
/// timestamp-based providers (Lichess), where a page is a time window rather
/// than a month.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FetchedArchive {
    /// `YYYY-MM`, the same format used by the checkpoint cursor.
    pub month: String,
    /// Validators to save for a later conditional request.
    pub validators: crate::db::sync::ArchiveValidators,
}

/// One fetched page, ready to be stored. `identity` is the platform's
/// canonical answer, so the account can be kept in sync with a rename.
#[derive(Clone, Debug)]
pub struct FetchedBatch {
    pub identity: AccountIdentity,
    pub games: Vec<crate::db::OnlineGameInput>,
    /// Present only when the page came from a Chess.com monthly archive.
    pub archive: Option<FetchedArchive>,
}

impl FetchedBatch {
    pub fn new(identity: AccountIdentity, games: Vec<crate::db::OnlineGameInput>) -> Self {
        Self {
            identity,
            games,
            archive: None,
        }
    }

    pub fn archive(
        identity: AccountIdentity,
        games: Vec<crate::db::OnlineGameInput>,
        archive: FetchedArchive,
    ) -> Self {
        Self {
            identity,
            games,
            archive: Some(archive),
        }
    }
}

/// Which checkpoint family a batch advances. The two families are independent:
/// normal sync owns the newest-game cursor, backfill owns the oldest-game one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CheckpointMode {
    #[default]
    Normal,
    Backfill,
}

/// Direction of the provider walk that produced a batch. Newest-first is used
/// by the bounded initial import and by backfill; oldest-first is the legacy
/// full-history / incremental path.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CheckpointDirection {
    #[default]
    OldestFirst,
    NewestFirst,
}

/// Where a page leaves the synchronisation. The checkpoint is written in the
/// same call that stores the games, so an interrupted run resumes from the
/// last committed page instead of starting over.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PageCheckpoint {
    /// The provider cursor for the next page: decimal epoch seconds for
    /// Lichess, `YYYY-MM` for Chess.com. `None` when the scan is done.
    pub next_cursor: Option<String>,
    /// Newest `played_at` in this page, used for the incremental cursor.
    pub newest_played_at: Option<i64>,
    /// Oldest `played_at` in this page; the backfill boundary.
    pub oldest_played_at: Option<i64>,
    /// Games actually handed to the importer from this batch. Progress counters
    /// move by this number only after the importer commits.
    pub scanned_games: usize,
    /// The provider reached the real end of the requested history. False when
    /// a configured game limit stopped the run early.
    pub history_complete: bool,
    /// Which independent checkpoint this batch belongs to.
    pub mode: CheckpointMode,
    pub direction: CheckpointDirection,
    /// Nothing newer/older is left in the window / no archive remains.
    pub finished: bool,
}

/// The result of storing one page: what the importer did, and the checkpoint
/// after the update.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredPage {
    pub import: OnlineImportReport,
    pub sync: OnlineSyncState,
}

/// Verify the account once and fetch one page. No database access happens
/// here.
pub fn fetch_page(
    http: &dyn HttpClient,
    identity: &AccountIdentity,
    window: GameWindow,
) -> Result<FetchedBatch, PlatformError> {
    let games = fetch_games(http, identity, window)?;
    Ok(FetchedBatch::new(identity.clone(), games))
}

/// Verify the account and fetch one page. Useful for one-shot callers; a
/// synchronisation verifies once and then calls `fetch_page` for every page.
#[allow(dead_code)] // the synchroniser uses verify_account + fetch_page; tests use this
pub fn fetch_batch(
    http: &dyn HttpClient,
    platform: Platform,
    username: &str,
    window: GameWindow,
) -> Result<FetchedBatch, PlatformError> {
    let identity = verify_account(http, platform, username)?;
    fetch_page(http, &identity, window)
}

/// Store a fetched page and advance the account checkpoint.
///
/// The checkpoint is only advanced after the importer commits. A failed
/// import therefore leaves the previous cursor and counters intact, so the
/// next run retries the same page instead of skipping games. Games and the
/// checkpoint are two writes, not one transaction: if the process dies
/// between them the page is re-fetched, and the database's external-id index
/// turns the re-delivery into duplicates.
pub fn store_batch(
    conn: &Connection,
    account: &OnlineAccount,
    collection_id: Option<&str>,
    source: Option<String>,
    batch: FetchedBatch,
    checkpoint: PageCheckpoint,
) -> Result<StoredPage, String> {
    let FetchedBatch {
        identity,
        games,
        archive,
    } = batch;

    // Keep the stable provider id current; a rename or a first import fills
    // it in. The username the user typed is deliberately left alone.
    if account.platform_user_id.as_deref() != Some(identity.platform_user_id.as_str()) {
        online_accounts::update(
            conn,
            &OnlineAccountUpdateInput {
                id: account.id.clone(),
                username: None,
                platform_user_id: Some(Some(identity.platform_user_id.clone())),
                enabled: None,
                initial_historical_limit: None,
            },
        )?;
    }

    let report = library_sync::import_games(
        conn,
        &OnlineGameImportInput {
            account_id: account.id.clone(),
            games,
            collection_id: collection_id.map(str::to_string),
            source,
        },
    )?;

    let before = library_sync::state(conn, &account.id)?;
    let latest = match (before.latest_game_timestamp, checkpoint.newest_played_at) {
        (Some(stored), Some(seen)) => Some(stored.max(seen)),
        (stored, seen) => stored.or(seen),
    };
    let oldest = match (before.oldest_game_timestamp, checkpoint.oldest_played_at) {
        (Some(stored), Some(seen)) => Some(stored.min(seen)),
        (stored, seen) => stored.or(seen),
    };

    // While the scan is still running the cursor moves forward and the
    // account is marked `running`. On the last page the cursor is cleared and
    // the run is recorded as `complete` or `partial`. A configured game limit
    // stops the run but is NOT the end of the history: `history_complete`
    // distinguishes the two so `initial_import_complete` keeps its original
    // meaning.
    let normal = checkpoint.mode == CheckpointMode::Normal;
    let finished = checkpoint.finished;
    let next_cursor = if checkpoint.history_complete || (normal && finished) {
        None
    } else {
        checkpoint.next_cursor.clone()
    };
    let status = if !finished {
        "running"
    } else if report.failed_games > 0 {
        "partial"
    } else {
        "complete"
    };

    let scanned = checkpoint.scanned_games as i64;
    let sync = library_sync::update_state(
        conn,
        &OnlineSyncStateUpdateInput {
            account_id: account.id.clone(),
            last_successful_sync: if finished { Some(Some(now_ms())) } else { None },
            latest_game_timestamp: Some(latest),
            // Only the normal cursor is touched by a normal run; backfill keeps
            // its own provider cursor in `oldest_provider_cursor`.
            provider_cursor: normal.then(|| next_cursor.clone()),
            initial_import_complete: normal
                .then(|| checkpoint.history_complete || before.initial_import_complete),
            initial_limit_complete: normal.then(|| finished || before.initial_limit_complete),
            initial_limit_progress: (normal && !before.initial_limit_complete)
                .then(|| before.initial_limit_progress + scanned),
            oldest_game_timestamp: Some(oldest),
            oldest_provider_cursor: (!normal).then(|| next_cursor),
            oldest_backfill_complete: (!normal && checkpoint.history_complete).then_some(true),
            backfill_active: (!normal && finished).then_some(false),
            backfill_progress: (!normal).then(|| before.backfill_progress + scanned),
            sync_status: Some(status.to_string()),
            last_error: Some(None),
            games_imported: Some(before.games_imported + report.imported_games as i64),
            ..OnlineSyncStateUpdateInput::default()
        },
    )?;

    // Archive validators are a cache for the next incremental run. A failure
    // here must never turn a stored page into an error, so it is best-effort.
    if let Some(archive) = archive {
        let _ = library_sync::store_archive_validators(
            conn,
            &account.id,
            &archive.month,
            &archive.validators,
        );
    }

    Ok(StoredPage {
        import: report,
        sync,
    })
}

/// Mark an account as running before the first network call, so the UI can
/// show "Syncing…" immediately. Best-effort by design: a failure to write the
/// marker must not stop the actual synchronisation.
pub fn mark_running(conn: &Connection, account_id: &str) -> Result<OnlineSyncState, String> {
    library_sync::update_state(
        conn,
        &OnlineSyncStateUpdateInput {
            account_id: account_id.to_string(),
            last_successful_sync: None,
            latest_game_timestamp: None,
            provider_cursor: None,
            initial_import_complete: None,
            sync_status: Some("running".into()),
            last_error: Some(None),
            games_imported: None,
            ..OnlineSyncStateUpdateInput::default()
        },
    )
}

/// Record a failed run so the UI can explain what happened. The cursor and
/// counters are left untouched, which is what makes a retry resume rather
/// than restart. Best-effort: the original error is what the caller must
/// return, so a failure to write the checkpoint never masks it.
pub fn record_failure(
    conn: &Connection,
    account_id: &str,
    message: &str,
) -> Result<OnlineSyncState, String> {
    library_sync::update_state(
        conn,
        &OnlineSyncStateUpdateInput {
            account_id: account_id.to_string(),
            last_successful_sync: None,
            latest_game_timestamp: None,
            provider_cursor: None,
            initial_import_complete: None,
            sync_status: Some("error".into()),
            last_error: Some(Some(message.to_string())),
            games_imported: None,
            ..OnlineSyncStateUpdateInput::default()
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, OnlineAccountCreateInput, OnlineGameInput};
    use crate::sync::http::tests::FakeHttp;
    use crate::sync::http::HttpResponse;
    use crate::sync::PlatformErrorKind;

    const USER_JSON: &str = r#"{"id":"john123","username":"John123","closed":false}"#;

    fn ndjson() -> String {
        concat!(
            r#"{"id":"abcd1234","status":"mate","createdAt":1788000123456,"pgn":"[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/abcd1234\"]\n[Date \"2026.09.02\"]\n[White \"John123\"]\n[Black \"Opponent\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0","players":{"white":{"user":{"id":"john123","name":"John123"}},"black":{"user":{"id":"opponent","name":"Opponent"}}}}"#,
            "\n",
            r#"{"id":"efgh5678","status":"resign","createdAt":1788000000000,"pgn":"[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/efgh5678\"]\n[Date \"2026.09.03\"]\n[White \"Opponent\"]\n[Black \"John123\"]\n[Result \"0-1\"]\n\n1. d4 d5 0-1","players":{"white":{"user":{"id":"opponent","name":"Opponent"}},"black":{"user":{"id":"john123","name":"John123"}}}}"#,
        )
        .to_string()
    }

    fn json_response(body: &str) -> HttpResponse {
        HttpResponse {
            status: 200,
            body: body.into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
        }
    }

    fn setup() -> (Connection, OnlineAccount) {
        setup_platform("lichess", "john123")
    }

    fn setup_platform(platform: &str, username: &str) -> (Connection, OnlineAccount) {
        let conn = open_test_db();
        let player_id: String = conn
            .query_row(
                "INSERT INTO players (name, name_norm, created_at, modified_at)
                 VALUES ('John', 'john', 1, 1) RETURNING id",
                [],
                |row| row.get(0),
            )
            .expect("player");
        let account = online_accounts::create(
            &conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: platform.into(),
                username: username.into(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
        .expect("account");
        (conn, account)
    }

    fn http_with_batch() -> FakeHttp {
        FakeHttp::with_responses(vec![json_response(USER_JSON), json_response(&ndjson())])
    }

    fn fetch(http: &FakeHttp) -> FetchedBatch {
        fetch_batch(
            http,
            Platform::Lichess,
            "john123",
            GameWindow::new(None, None, Some(20)).unwrap(),
        )
        .expect("fetch")
    }

    fn finished_page(newest: Option<i64>) -> PageCheckpoint {
        PageCheckpoint {
            next_cursor: None,
            newest_played_at: newest,
            finished: true,
            history_complete: true,
            ..PageCheckpoint::default()
        }
    }

    fn count_games(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("count")
    }

    #[test]
    fn a_partial_page_keeps_the_cursor_and_running_status() {
        let (conn, account) = setup();
        let http = http_with_batch();
        let stored = store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http),
            PageCheckpoint {
                next_cursor: Some("1788000123".into()),
                newest_played_at: Some(1_788_000_123),
                finished: false,
                ..PageCheckpoint::default()
            },
        )
        .unwrap();

        assert_eq!(stored.sync.sync_status, "running");
        assert_eq!(stored.sync.provider_cursor.as_deref(), Some("1788000123"));
        assert!(!stored.sync.initial_import_complete);
        assert!(stored.sync.last_successful_sync.is_none());

        // The final page clears the cursor and records success.
        let done = store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            finished_page(Some(1_788_000_500)),
        )
        .unwrap();
        assert_eq!(done.sync.sync_status, "complete");
        assert_eq!(done.sync.provider_cursor, None);
        assert!(done.sync.initial_import_complete);
        assert!(done.sync.last_successful_sync.is_some());
        assert_eq!(done.sync.latest_game_timestamp, Some(1_788_000_500));
        assert_eq!(done.sync.games_imported, 2);
    }

    #[test]
    fn importing_the_same_page_again_stores_nothing_new() {
        let (conn, account) = setup();
        store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            finished_page(Some(1_788_000_123)),
        )
        .unwrap();

        let second = store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            finished_page(Some(1_788_000_123)),
        )
        .unwrap();
        assert_eq!(second.import.imported_games, 0);
        assert_eq!(second.import.duplicate_games, 2);
        assert_eq!(count_games(&conn), 2);
        // Counters do not double-count, and a second successful run is still
        // recorded.
        assert_eq!(second.sync.games_imported, 2);
        assert_eq!(second.sync.sync_status, "complete");
    }

    #[test]
    fn normal_and_backfill_batches_advance_independent_checkpoints() {
        let (conn, account) = setup();
        library_sync::update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: Some(Some(1_700_000_000_000)),
                latest_game_timestamp: Some(Some(1_788_000_300)),
                provider_cursor: Some(Some("1788000400".into())),
                initial_import_complete: Some(false),
                initial_limit_complete: Some(false),
                initial_limit_progress: Some(100),
                sync_status: Some("idle".into()),
                games_imported: Some(100),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();
        library_sync::prepare_backfill(&conn, &account.id, 5_000).unwrap();

        let backfill = store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            PageCheckpoint {
                next_cursor: Some("1787999999".into()),
                newest_played_at: Some(1_788_000_123),
                oldest_played_at: Some(1_788_000_000),
                scanned_games: 2,
                history_complete: false,
                mode: CheckpointMode::Backfill,
                direction: CheckpointDirection::NewestFirst,
                finished: false,
            },
        )
        .unwrap();

        assert_eq!(
            backfill.sync.provider_cursor.as_deref(),
            Some("1788000400"),
            "backfill cannot move the newest-game cursor"
        );
        assert_eq!(backfill.sync.initial_limit_progress, 100);
        assert!(!backfill.sync.initial_limit_complete);
        assert_eq!(backfill.sync.oldest_game_timestamp, Some(1_788_000_000));
        assert_eq!(
            backfill.sync.oldest_provider_cursor.as_deref(),
            Some("1787999999")
        );
        assert!(backfill.sync.backfill_active);
        assert_eq!(backfill.sync.backfill_target, Some(5_000));
        assert_eq!(backfill.sync.backfill_progress, 2);

        let normal = store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            PageCheckpoint {
                next_cursor: Some("1788000500".into()),
                newest_played_at: Some(1_788_000_500),
                oldest_played_at: Some(1_788_000_000),
                scanned_games: 2,
                history_complete: false,
                mode: CheckpointMode::Normal,
                direction: CheckpointDirection::NewestFirst,
                finished: false,
            },
        )
        .unwrap();

        assert_eq!(normal.sync.provider_cursor.as_deref(), Some("1788000500"));
        assert_eq!(normal.sync.initial_limit_progress, 102);
        assert_eq!(
            normal.sync.oldest_game_timestamp, backfill.sync.oldest_game_timestamp,
            "normal sync cannot move the oldest-game boundary"
        );
        assert_eq!(
            normal.sync.oldest_provider_cursor,
            backfill.sync.oldest_provider_cursor
        );
        assert_eq!(normal.sync.backfill_progress, 2);
    }

    #[test]
    fn a_failed_store_does_not_advance_the_checkpoint() {
        let (conn, account) = setup();
        let before = library_sync::update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                latest_game_timestamp: Some(Some(1_788_000_123)),
                provider_cursor: Some(Some("1788000123".into())),
                initial_limit_progress: Some(42),
                backfill_progress: Some(7),
                sync_status: Some("running".into()),
                games_imported: Some(42),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();

        let error = store_batch(
            &conn,
            &account,
            Some("collection-that-does-not-exist"),
            None,
            fetch(&http_with_batch()),
            PageCheckpoint {
                next_cursor: Some("9999999999".into()),
                scanned_games: 99,
                mode: CheckpointMode::Backfill,
                direction: CheckpointDirection::NewestFirst,
                ..PageCheckpoint::default()
            },
        )
        .expect_err("the importer must reject the unknown collection");
        assert!(error.contains("collection"), "unexpected error: {error}");
        assert_eq!(library_sync::state(&conn, &account.id).unwrap(), before);
        assert_eq!(count_games(&conn), 0);
        let sources: i64 = conn
            .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
            .unwrap();
        assert_eq!(sources, 0, "a failed store leaves no orphan source rows");
    }

    #[test]
    fn a_failed_fetch_marks_the_account_as_errored() {
        let (conn, account) = setup();
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 404,
            ..Default::default()
        }]);
        let error = fetch_batch(
            &http,
            Platform::Lichess,
            "john123",
            GameWindow::new(None, None, None).unwrap(),
        )
        .unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::NotFound);

        let state = record_failure(&conn, &account.id, &error.to_string()).unwrap();
        assert_eq!(state.sync_status, "error");
        assert!(state.last_error.unwrap().contains("no account named"));
        assert!(state.last_successful_sync.is_none());
        assert_eq!(count_games(&conn), 0);
    }

    #[test]
    fn marking_running_keeps_the_saved_cursor() {
        let (conn, account) = setup();
        store_batch(
            &conn,
            &account,
            None,
            None,
            fetch(&http_with_batch()),
            PageCheckpoint {
                next_cursor: Some("1788000123".into()),
                newest_played_at: Some(1_788_000_123),
                finished: false,
                ..PageCheckpoint::default()
            },
        )
        .unwrap();

        let running = mark_running(&conn, &account.id).unwrap();
        assert_eq!(running.sync_status, "running");
        assert_eq!(running.provider_cursor.as_deref(), Some("1788000123"));
        assert_eq!(running.games_imported, 2);
        assert!(running.last_error.is_none());
    }

    #[test]
    fn a_chesscom_archive_is_stored_with_its_month_cursor_and_validators() {
        let (conn, account) = setup_platform("chesscom", "erik");
        let identity = AccountIdentity {
            platform: Platform::ChessCom,
            username: "erik".into(),
            platform_user_id: "41".into(),
        };
        let batch = FetchedBatch::archive(
            identity,
            vec![OnlineGameInput {
                external_game_id: "daily/42".into(),
                pgn: "[Event \"Let's Play!\"]\n[Site \"Chess.com\"]\n\
                      [Link \"https://www.chess.com/game/daily/42\"]\n[Date \"2007.07.09\"]\n\
                      [White \"erik\"]\n[Black \"vernon\"]\n[Result \"1-0\"]\n\n1. e4 1-0"
                    .into(),
                white_name: Some("erik".into()),
                black_name: Some("vernon".into()),
                owner_side: Some("white".into()),
                played_at: Some(1_183_957_872),
                variant: None,
            }],
            FetchedArchive {
                month: "2007-07".into(),
                validators: crate::db::sync::ArchiveValidators {
                    etag: Some(r#"W/"abc""#.into()),
                    last_modified: Some("Sun, 15 Nov 2026 13:42:40 GMT".into()),
                },
            },
        );
        let stored = store_batch(
            &conn,
            &account,
            None,
            None,
            batch,
            PageCheckpoint {
                next_cursor: Some("2007-08".into()),
                newest_played_at: Some(1_183_957_872),
                finished: false,
                ..PageCheckpoint::default()
            },
        )
        .unwrap();

        assert_eq!(stored.import.imported_games, 1);
        assert_eq!(stored.sync.sync_status, "running");
        assert_eq!(stored.sync.provider_cursor.as_deref(), Some("2007-08"));
        assert_eq!(stored.sync.latest_game_timestamp, Some(1_183_957_872));
        assert_eq!(count_games(&conn), 1);

        // The stable Chess.com id is kept on the account.
        let saved = online_accounts::get(&conn, &account.id).unwrap();
        assert_eq!(saved.platform_user_id.as_deref(), Some("41"));

        // The archive's conditional-request validators are ready for the next
        // incremental run.
        let validators = crate::db::sync::archive_validators(&conn, &account.id, "2007-07")
            .unwrap()
            .expect("validators");
        assert_eq!(validators.etag.as_deref(), Some(r#"W/"abc""#));
        assert_eq!(
            validators.last_modified.as_deref(),
            Some("Sun, 15 Nov 2026 13:42:40 GMT")
        );

        let (platform, external): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT source_platform, external_game_id FROM games",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(platform.as_deref(), Some("chesscom"));
        assert_eq!(external.as_deref(), Some("daily/42"));
    }
}

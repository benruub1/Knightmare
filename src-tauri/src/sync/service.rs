// Incremental, resumable synchronisation.
//
// Two provider-shaped retrieval paths share one import/checkpoint contract:
//
//   * Lichess streams one unbounded PGN export. `run_lichess_stream` buffers
//     incomplete games, parses complete ones immediately, and sends fixed-size
//     batches to this thread for `importer::store_batch`.
//   * Chess.com exposes indivisible monthly archives. `run_archive_queue`
//     downloads a bounded number of months concurrently, but commits them in
//     archive order so the month cursor stays a safe resume boundary.
//
// `plan`/`plan_archives` decide where a run starts: the saved cursor of an
// interrupted import, a small overlap before the newest stored game, an
// explicit bound, or the beginning of the account's history. The checkpoint is
// written by `importer::store_batch` after every committed batch, so a failure
// (network, rate limit, cancellation, app restart) loses at most the batch in
// flight. The next run resumes from the saved cursor instead of starting the
// history again.
//
// Nothing here knows about Tauri or the UI. Network work runs on the dedicated
// retrieval runtime; database work stays on the caller thread. The tests inject
// fake events/fetches to drive thousands of games through the real database
// without a network, and the two ignored live benchmarks emit `SyncMetrics`.

use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use tokio::sync::{mpsc, Mutex};

use crate::db::sync::{merge_import_report, ArchiveValidators};
use crate::db::{
    OnlineAccount, OnlineGamesSyncReport, OnlineImportReport, OnlinePlayerSyncOutcome,
    OnlinePlayerSyncReport, OnlineSyncState, SyncMetrics,
};
use crate::sync::cancel::CancelToken;
use crate::sync::chesscom::ArchiveMonth;
use crate::sync::http::{retrieval_runtime, AsyncHttpClient, HttpRequest, StreamResponse};
use crate::sync::importer::{
    CheckpointDirection, CheckpointMode, FetchedBatch, PageCheckpoint, StoredPage,
};
use crate::sync::lichess::{self, LichessExport};
use crate::sync::stream::{self, StreamEvent};
use crate::sync::{AccountIdentity, GameWindow, PlatformError, PlatformErrorKind};

/// Default page size. 500 games is a small API response and keeps a
/// 5,000-game history at roughly a dozen checkpoints.
pub const DEFAULT_PAGE_SIZE: u32 = 500;

/// How far before the newest stored game an incremental run starts. The
/// platform's `since` is second-granular and clocks drift, so a couple of days
/// are re-requested on purpose; the database absorbs the duplicates.
pub const DEFAULT_OVERLAP_SECONDS: i64 = 2 * 24 * 60 * 60;

/// Safety valve against a provider that never returns a short page. The
/// cursor saved after the last page makes the next run continue exactly
/// there, so hitting this limit is not data loss.
pub const DEFAULT_MAX_PAGES: u32 = 10_000;

/// Everything a synchronisation run needs to know before its first request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SyncOptions {
    /// Games requested per page, clamped to [`GameWindow::HARD_MAX`].
    pub page_size: u32,
    /// Re-request this many seconds before the newest stored game.
    pub overlap_seconds: i64,
    /// Stop after this many pages in one run (the cursor keeps the place).
    pub max_pages: u32,
    /// Explicit lower bound (epoch seconds); overrides the checkpoint.
    pub since: Option<i64>,
    /// Explicit upper bound (epoch seconds).
    pub until: Option<i64>,
    /// Provider-side cap for bounded test runs. `None` imports the full
    /// history; production never sets an artificial limit.
    pub max_games: Option<u32>,
}

impl Default for SyncOptions {
    fn default() -> Self {
        Self {
            page_size: DEFAULT_PAGE_SIZE,
            overlap_seconds: DEFAULT_OVERLAP_SECONDS,
            max_pages: DEFAULT_MAX_PAGES,
            since: None,
            until: None,
            max_games: None,
        }
    }
}

impl SyncOptions {
    pub fn new(page_size: Option<u32>, since: Option<i64>, until: Option<i64>) -> Self {
        let mut options = Self {
            since,
            until,
            ..Self::default()
        };
        if let Some(size) = page_size {
            options.page_size = size.clamp(1, GameWindow::HARD_MAX);
        }
        options
    }
}

/// The concrete window sequence for one run.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SyncPlan {
    /// First `since` to request. `None` means "from the oldest game".
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub page_size: u32,
    pub max_pages: u32,
    /// Provider-side cap, used only by bounded tests.
    pub max_games: Option<u32>,
    /// Remaining games allowed by the configured initial/backfill limit.
    pub budget: Option<u32>,
    /// Which checkpoint family this run advances.
    pub mode: CheckpointMode,
    /// Provider walk direction. Newest-first is used by bounded imports and
    /// backfill; oldest-first is the legacy full-history / incremental path.
    pub direction: CheckpointDirection,
    /// True when this run continues an interrupted history import.
    pub resumed: bool,
    /// True while the account's initial (full) history is incomplete.
    pub initial_import: bool,
}

/// Decide where a run starts.
///
/// Priority: an explicit `since` from the caller, then the saved cursor of an
/// interrupted run, then an incremental overlap, then the full history. A
/// cursor that is not a decimal epoch second is ignored: the column is shared
/// with future providers (Chess.com month cursors), and a stale value must
/// never make a run start in the wrong place silently.
pub fn plan(state: &OnlineSyncState, options: SyncOptions) -> SyncPlan {
    let cursor = state.provider_cursor.as_deref().and_then(parse_cursor);
    let resumed = options.since.is_none() && cursor.is_some();

    let since = if let Some(explicit) = options.since {
        Some(explicit)
    } else if let Some(cursor) = cursor {
        Some(cursor)
    } else if state.initial_import_complete {
        incremental_since(state, options.overlap_seconds)
    } else {
        None
    };

    SyncPlan {
        since,
        until: options.until,
        page_size: options.page_size.clamp(1, GameWindow::HARD_MAX),
        max_pages: options.max_pages.max(1),
        max_games: options.max_games,
        budget: None,
        mode: CheckpointMode::Normal,
        direction: CheckpointDirection::OldestFirst,
        resumed,
        initial_import: !state.initial_import_complete,
    }
}

/// Remaining games in a configured budget. `limit < 0` means "all remaining".
fn remaining_budget(limit: i64, progress: i64) -> Option<u32> {
    if limit < 0 {
        None
    } else {
        Some((limit - progress.max(0)).max(1).min(u32::MAX as i64) as u32)
    }
}

/// Trim a batch to the remaining budget and report whether that exhausted it.
/// The service computes checkpoints from the trimmed batch, so a limit never
/// leaves a cursor past games the importer did not actually store.
fn take_budget(batch: &mut FetchedBatch, budget: &mut Option<u32>) -> bool {
    take_budget_from_games(&mut batch.games, budget)
}

fn take_budget_from_games<T>(games: &mut Vec<T>, budget: &mut Option<u32>) -> bool {
    let Some(remaining) = budget.as_mut() else {
        return false;
    };
    let allowed = *remaining as usize;
    if games.len() > allowed {
        games.truncate(allowed);
    }
    *remaining -= games.len() as u32;
    *remaining == 0
}

/// Plan a normal run. A first run with a configured limit walks NEWEST-first so
/// the limit selects the most recent games; the oldest game it commits becomes
/// the boundary for a later “Import older games” backfill. Once that limit is
/// complete, normal sync reverts to the incremental overlap of the legacy
/// planner. Explicit caller bounds still take precedence.
pub fn plan_normal(state: &OnlineSyncState, options: SyncOptions, limit: i64) -> SyncPlan {
    let legacy = plan(state, options);
    if options.since.is_some() || options.until.is_some() || state.initial_limit_complete {
        return SyncPlan {
            mode: CheckpointMode::Normal,
            ..legacy
        };
    }

    let cursor = state.provider_cursor.as_deref().and_then(parse_cursor);
    SyncPlan {
        since: None,
        until: cursor,
        budget: remaining_budget(limit, state.initial_limit_progress),
        mode: CheckpointMode::Normal,
        direction: CheckpointDirection::NewestFirst,
        resumed: cursor.is_some() || state.initial_limit_progress > 0,
        initial_import: true,
        ..legacy
    }
}

/// Plan a backfill of older games. Its cursor and progress are independent of
/// the newest-game checkpoint, so it can be resumed or repeated with a larger
/// target without disturbing normal sync.
pub fn plan_backfill(state: &OnlineSyncState, options: SyncOptions, target: i64) -> SyncPlan {
    let until = state
        .oldest_provider_cursor
        .as_deref()
        .and_then(parse_cursor)
        .or(state.oldest_game_timestamp);
    SyncPlan {
        since: options.since,
        until: options.until.or(until),
        budget: remaining_budget(target, state.backfill_progress),
        mode: CheckpointMode::Backfill,
        direction: CheckpointDirection::NewestFirst,
        resumed: state.backfill_active
            && (state.backfill_progress > 0 || state.oldest_provider_cursor.is_some()),
        initial_import: false,
        ..plan(state, options)
    }
}

/// A saved cursor is the next epoch second as a decimal string.
fn parse_cursor(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    trimmed.parse::<i64>().ok().filter(|value| *value >= 0)
}

/// Incremental runs re-request a small overlap before the newest game. When
/// no game timestamp is known, the last successful sync time is the fallback.
fn incremental_since(state: &OnlineSyncState, overlap: i64) -> Option<i64> {
    let base = state
        .latest_game_timestamp
        .or_else(|| state.last_successful_sync.map(|ms| ms.div_euclid(1_000)));
    base.map(|seconds| (seconds - overlap).max(0))
}

// ---------------------------------------------------- archive-based providers

/// Default ceiling for one Chess.com run, in months. The real bound is the
/// provider's archive list; this only stops a broken list from looping.
pub const DEFAULT_MAX_MONTHS: u32 = 10_000;

/// How many monthly archives may be in flight at once. Enough to overlap
/// network latency without hammering Chess.com or holding many months in
/// memory; one year of history is about three batches.
pub const DEFAULT_ARCHIVE_CONCURRENCY: usize = 3;

/// Options for an archive-based run. Chess.com has no timestamp query, so
/// explicit bounds are snapped outwards to whole months: a month is the
/// smallest unit the provider can return, and the checkpoint must represent a
/// whole month.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArchiveOptions {
    pub max_months: u32,
    pub overlap_seconds: i64,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub concurrency: usize,
}

impl Default for ArchiveOptions {
    fn default() -> Self {
        Self {
            max_months: DEFAULT_MAX_MONTHS,
            overlap_seconds: DEFAULT_OVERLAP_SECONDS,
            since: None,
            until: None,
            concurrency: DEFAULT_ARCHIVE_CONCURRENCY,
        }
    }
}

impl ArchiveOptions {
    pub fn new(since: Option<i64>, until: Option<i64>) -> Self {
        Self {
            since,
            until,
            ..Self::default()
        }
    }
}

/// Where an archive run starts and where it must stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArchivePlan {
    /// First month to process; `None` means the oldest archive.
    pub start: Option<ArchiveMonth>,
    /// Last month to process (inclusive), if the caller bounded the run.
    pub until: Option<ArchiveMonth>,
    /// Exclusive upper bound for a newest-first walk. A backfill uses this to
    /// stay strictly older than the imported history.
    pub boundary: Option<ArchiveMonth>,
    pub max_months: u32,
    pub budget: Option<u32>,
    pub mode: CheckpointMode,
    pub direction: CheckpointDirection,
    pub resumed: bool,
    pub initial_import: bool,
}

/// Decide where an archive run starts.
///
/// Priority mirrors the timestamp planner: an explicit `since`, then a saved
/// month cursor, then an overlap month before the newest stored game, then the
/// full history. A cursor that is not `YYYY-MM` is ignored, so a Lichess
/// cursor can never move a Chess.com run (or the reverse) somewhere arbitrary.
pub fn plan_archives(state: &OnlineSyncState, options: ArchiveOptions) -> ArchivePlan {
    let cursor = state
        .provider_cursor
        .as_deref()
        .and_then(ArchiveMonth::parse);
    let resumed = options.since.is_none() && cursor.is_some();

    let start = if let Some(since) = options.since {
        Some(ArchiveMonth::from_epoch(since))
    } else if let Some(cursor) = cursor {
        Some(cursor)
    } else if state.initial_import_complete {
        incremental_archive(state, options.overlap_seconds)
    } else {
        None
    };

    ArchivePlan {
        start,
        until: options.until.map(ArchiveMonth::from_epoch),
        boundary: None,
        max_months: options.max_months.max(1),
        budget: None,
        mode: CheckpointMode::Normal,
        direction: CheckpointDirection::OldestFirst,
        resumed,
        initial_import: !state.initial_import_complete,
    }
}

/// Plan a Chess.com normal run. As with Lichess, a bounded first run walks the
/// newest months first; its oldest committed month is where a later backfill
/// starts.
pub fn plan_archives_normal(
    state: &OnlineSyncState,
    options: ArchiveOptions,
    limit: i64,
) -> ArchivePlan {
    let legacy = plan_archives(state, options);
    if options.since.is_some() || options.until.is_some() || state.initial_limit_complete {
        return ArchivePlan {
            mode: CheckpointMode::Normal,
            ..legacy
        };
    }

    let cursor = state
        .provider_cursor
        .as_deref()
        .and_then(ArchiveMonth::parse);
    ArchivePlan {
        start: None,
        until: None,
        boundary: cursor,
        budget: remaining_budget(limit, state.initial_limit_progress),
        mode: CheckpointMode::Normal,
        direction: CheckpointDirection::NewestFirst,
        resumed: cursor.is_some() || state.initial_limit_progress > 0,
        initial_import: true,
        ..legacy
    }
}

/// Plan a Chess.com backfill. `oldest_provider_cursor` is an exclusive month
/// boundary saved by the previous backfill batch; when absent, the month of the
/// oldest imported game is included so games older than it in that same month
/// are not skipped.
pub fn plan_archives_backfill(
    state: &OnlineSyncState,
    options: ArchiveOptions,
    target: i64,
) -> ArchivePlan {
    let boundary = state
        .oldest_provider_cursor
        .as_deref()
        .and_then(ArchiveMonth::parse)
        .or_else(|| {
            state
                .oldest_game_timestamp
                .map(|seconds| ArchiveMonth::from_epoch(seconds).next())
        });
    ArchivePlan {
        start: None,
        until: None,
        boundary,
        budget: remaining_budget(target, state.backfill_progress),
        mode: CheckpointMode::Backfill,
        direction: CheckpointDirection::NewestFirst,
        resumed: state.backfill_active
            && (state.backfill_progress > 0 || state.oldest_provider_cursor.is_some()),
        initial_import: false,
        ..plan_archives(state, options)
    }
}

/// An incremental run re-fetches the month containing `newest - overlap`.
/// Because archives are monthly, that is usually the newest month and
/// sometimes the one before it; the unique index absorbs the repeats.
fn incremental_archive(state: &OnlineSyncState, overlap: i64) -> Option<ArchiveMonth> {
    let base = state
        .latest_game_timestamp
        .or_else(|| state.last_successful_sync.map(|ms| ms.div_euclid(1_000)));
    base.map(|seconds| ArchiveMonth::from_epoch((seconds - overlap).max(0)))
}

/// Run a planned archive synchronisation.
///
/// `list` returns the provider's months (oldest first); `fetch` downloads one
/// month; `store` writes it and advances the cursor; `progress` is called
/// after every stored month. A month is indivisible: switching providers
/// mid-month would lose games, so the cursor is the next month in the list,
/// not an epoch second. `fetch` may return an empty batch for a `304 Not
/// Modified`, which still advances the cursor and finishes a run cleanly.
#[allow(dead_code)] // kept for the buffered archive contract tests
pub fn run_archives<L, F, S, P>(
    identity: AccountIdentity,
    plan: ArchivePlan,
    mut list: L,
    mut fetch: F,
    mut store: S,
    mut progress: P,
) -> Result<SyncOutcome, SyncFailure>
where
    L: FnMut() -> Result<Vec<ArchiveMonth>, PlatformError>,
    F: FnMut(ArchiveMonth) -> Result<FetchedBatch, PlatformError>,
    S: FnMut(FetchedBatch, PageCheckpoint) -> Result<StoredPage, String>,
    P: FnMut(&SyncProgress),
{
    let failure = |kind: SyncFailureKind, message: String, pages: u32| SyncFailure {
        kind,
        message,
        pages,
        resumed: plan.resumed,
    };

    let archives = list().map_err(|error| failure(SyncFailureKind::Fetch, error.to_string(), 0))?;
    let selected: Vec<ArchiveMonth> = archives
        .into_iter()
        .filter(|month| plan.start.map_or(true, |start| *month >= start))
        .filter(|month| plan.until.map_or(true, |until| *month <= until))
        .collect();

    // No archive in the requested range (a new account, or everything has
    // already been imported). Still write a completed checkpoint so the
    // account leaves `running`/`idle` rather than looking interrupted.
    if selected.is_empty() {
        let checkpoint = PageCheckpoint {
            next_cursor: None,
            newest_played_at: None,
            finished: true,
            history_complete: true,
            mode: plan.mode,
            direction: plan.direction,
            ..PageCheckpoint::default()
        };
        let stored = store(FetchedBatch::new(identity, Vec::new()), checkpoint)
            .map_err(|message| failure(SyncFailureKind::Store, message, 0))?;
        progress(&SyncProgress {
            page: 1,
            page_games: 0,
            fetched_games: 0,
            imported_games: stored.import.imported_games,
            duplicate_games: stored.import.duplicate_games,
            failed_games: stored.import.failed_games,
            since: None,
            finished: true,
        });
        return Ok(SyncOutcome {
            pages: 1,
            fetched_games: 0,
            import: stored.import,
            sync: stored.sync,
            resumed: plan.resumed,
            metrics: None,
        });
    }

    let mut months = selected.into_iter().peekable();
    let mut pages = 0u32;
    let mut fetched_games = 0usize;
    let mut import = OnlineImportReport::default();

    while let Some(month) = months.next() {
        if pages >= plan.max_months {
            return Err(failure(
                SyncFailureKind::PageLimit,
                format!(
                    "sync paused after {pages} month{}; run it again to continue from the saved cursor",
                    if pages == 1 { "" } else { "s" }
                ),
                pages,
            ));
        }

        let batch = fetch(month)
            .map_err(|error| failure(SyncFailureKind::Fetch, error.to_string(), pages))?;
        let page_games = batch.games.len();
        let newest = batch.games.iter().filter_map(|game| game.played_at).max();
        let next = months.peek().copied();
        let finished = next.is_none();
        let checkpoint = PageCheckpoint {
            next_cursor: next.map(ArchiveMonth::key),
            newest_played_at: newest,
            oldest_played_at: batch.games.iter().filter_map(|game| game.played_at).min(),
            scanned_games: page_games,
            history_complete: finished,
            mode: plan.mode,
            direction: plan.direction,
            finished,
        };

        let stored = store(batch, checkpoint)
            .map_err(|message| failure(SyncFailureKind::Store, message, pages))?;
        pages += 1;
        fetched_games += page_games;
        merge_import(&mut import, &stored.import);

        progress(&SyncProgress {
            page: pages,
            page_games,
            fetched_games,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            since: Some(month.start_epoch()),
            finished,
        });

        if finished {
            return Ok(SyncOutcome {
                pages,
                fetched_games,
                import,
                sync: stored.sync,
                resumed: plan.resumed,
                metrics: None,
            });
        }
    }

    unreachable!("a non-empty archive list returns from its last month")
}

// --------------------------------------------------- queued archive retrieval

pub type ArchiveFuture = Pin<Box<dyn Future<Output = Result<FetchedBatch, PlatformError>> + Send>>;

/// One archive result delivered by a worker. Results may arrive out of order;
/// `index` lets the caller commit them in archive order.
struct ArchiveQueueItem {
    index: usize,
    batch: FetchedBatch,
    duration_ms: u64,
    first_game_ms: Option<u64>,
}

/// Bounds for the archive request queue. The interval keeps the async workers
/// as polite as the original blocking client's quarter-second delay.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ArchiveQueueOptions {
    pub concurrency: usize,
    pub request_interval: Duration,
}

impl Default for ArchiveQueueOptions {
    fn default() -> Self {
        Self {
            concurrency: DEFAULT_ARCHIVE_CONCURRENCY,
            request_interval: Duration::from_millis(250),
        }
    }
}

/// Run monthly archives through a bounded request queue.
///
/// Downloads happen concurrently on the retrieval runtime, but each completed
/// archive is stored on the caller thread in archive order. That order is what
/// makes `provider_cursor` a resumable month boundary: a later month is never
/// committed before an earlier one. A failed or cancelled run keeps the
/// checkpoints of the months already committed.
#[allow(clippy::too_many_arguments)]
pub fn run_archive_queue<L, V, F, S, P>(
    identity: &AccountIdentity,
    plan: ArchivePlan,
    options: ArchiveQueueOptions,
    cancel: &CancelToken,
    mut list: L,
    mut validators: V,
    fetch: F,
    mut store: S,
    mut progress: P,
) -> Result<SyncOutcome, SyncFailure>
where
    L: FnMut() -> Result<Vec<ArchiveMonth>, PlatformError>,
    V: FnMut(ArchiveMonth) -> Option<ArchiveValidators>,
    F: Fn(ArchiveMonth, Option<ArchiveValidators>, CancelToken) -> ArchiveFuture
        + Clone
        + Send
        + Sync
        + 'static,
    S: FnMut(FetchedBatch, PageCheckpoint) -> Result<StoredPage, String>,
    P: FnMut(&StreamProgress),
{
    let failure = |kind, message, pages| stream_failure(kind, message, pages, plan.resumed);
    let started = Instant::now();
    progress(&StreamProgress {
        stage: "started".into(),
        resumed: plan.resumed,
        ..StreamProgress::default()
    });
    if cancel.is_cancelled() {
        return Err(failure(
            SyncFailureKind::Cancelled,
            "synchronisation cancelled by the user".into(),
            0,
        ));
    }

    let mut metrics = SyncMetrics::default();
    let archives = list().map_err(|error| failure(SyncFailureKind::Fetch, error.to_string(), 0))?;
    metrics.requests = 1;
    let mut selected: Vec<ArchiveMonth> = if plan.direction == CheckpointDirection::NewestFirst {
        let mut months: Vec<ArchiveMonth> = archives
            .into_iter()
            .filter(|month| plan.boundary.map_or(true, |boundary| *month < boundary))
            .filter(|month| plan.until.map_or(true, |until| *month <= until))
            .collect();
        months.sort_unstable_by(|left, right| right.cmp(left));
        months
    } else {
        archives
            .into_iter()
            .filter(|month| plan.start.map_or(true, |start| *month >= start))
            .filter(|month| plan.until.map_or(true, |until| *month <= until))
            .collect()
    };
    if plan.direction == CheckpointDirection::OldestFirst {
        selected.sort_unstable();
    }
    let bounded: Vec<ArchiveMonth> = selected
        .iter()
        .copied()
        .take(plan.max_months as usize)
        .collect();
    let truncated = bounded.len() < selected.len();
    let total = bounded.len();

    if total == 0 {
        let stored = store(
            FetchedBatch::new(identity.clone(), Vec::new()),
            PageCheckpoint {
                next_cursor: None,
                newest_played_at: None,
                finished: true,
                history_complete: true,
                mode: plan.mode,
                direction: plan.direction,
                ..PageCheckpoint::default()
            },
        )
        .map_err(|message| failure(SyncFailureKind::Store, message, 0))?;
        metrics.total_ms = started.elapsed().as_millis() as u64;
        metrics.insert_ms = metrics.total_ms;
        progress(&StreamProgress {
            stage: "completed".into(),
            page: 1,
            finished: true,
            resumed: plan.resumed,
            metrics: Some(metrics.clone()),
            ..StreamProgress::default()
        });
        return Ok(SyncOutcome {
            pages: 1,
            fetched_games: 0,
            import: stored.import,
            sync: stored.sync,
            resumed: plan.resumed,
            metrics: Some(metrics),
        });
    }

    let validator_map: HashMap<ArchiveMonth, Option<ArchiveValidators>> = bounded
        .iter()
        .copied()
        .map(|month| (month, validators(month)))
        .collect();
    let concurrency = options.concurrency.max(1);
    metrics.requests += total;
    progress(&StreamProgress {
        stage: "downloading".into(),
        resumed: plan.resumed,
        ..StreamProgress::default()
    });

    let (tx, mut rx) = mpsc::channel(concurrency * 2);
    let fetch_for_task = fetch.clone();
    let cancel_for_task = cancel.clone();
    let months_for_task = bounded.clone();
    let gate = Arc::new(Mutex::new(
        Instant::now()
            .checked_sub(options.request_interval)
            .unwrap_or_else(Instant::now),
    ));

    retrieval_runtime().spawn(async move {
        let workers = futures_util::stream::iter(months_for_task.into_iter().enumerate())
            .map(|(index, month)| {
                let fetch = fetch_for_task.clone();
                let cancel = cancel_for_task.clone();
                let validators = validator_map.get(&month).cloned().flatten();
                let gate = gate.clone();
                async move {
                    if cancel.is_cancelled() {
                        return Err(stream::cancelled());
                    }
                    {
                        let mut last = gate.lock().await;
                        let wait = options.request_interval.saturating_sub(last.elapsed());
                        if !wait.is_zero() {
                            tokio::time::sleep(wait).await;
                        }
                        *last = Instant::now();
                    }
                    let fetch_started = Instant::now();
                    let batch = fetch(month, validators, cancel).await?;
                    Ok::<ArchiveQueueItem, PlatformError>(ArchiveQueueItem {
                        index,
                        duration_ms: fetch_started.elapsed().as_millis() as u64,
                        first_game_ms: (!batch.games.is_empty())
                            .then(|| started.elapsed().as_millis() as u64),
                        batch,
                    })
                }
            })
            .buffer_unordered(concurrency);
        futures_util::pin_mut!(workers);
        while let Some(result) = workers.next().await {
            if tx.send(result).await.is_err() {
                break;
            }
        }
    });

    let mut pending: HashMap<usize, ArchiveQueueItem> = HashMap::new();
    let mut next = 0usize;
    let mut pages = 0u32;
    let mut fetched = 0usize;
    let mut processed = 0usize;
    let mut arrived = 0usize;
    let mut import = OnlineImportReport::default();
    let mut sync = None;
    let mut budget = plan.budget;
    let mut budget_done = false;

    while next < total {
        let Some(result) = rx.blocking_recv() else {
            cancel.cancel();
            let message = "the archive queue stopped before every month was delivered".to_string();
            metrics.total_ms = started.elapsed().as_millis() as u64;
            progress(&StreamProgress {
                stage: "failed".into(),
                page: pages,
                fetched_games: fetched,
                processed_games: processed,
                imported_games: import.imported_games,
                duplicate_games: import.duplicate_games,
                failed_games: import.failed_games,
                resumed: plan.resumed,
                metrics: Some(metrics.clone()),
                message: Some(message.clone()),
                ..StreamProgress::default()
            });
            return Err(failure(SyncFailureKind::Fetch, message, pages));
        };
        let item = match result {
            Ok(item) => item,
            Err(error) => {
                cancel.cancel();
                let message = error.to_string();
                let kind = if message.contains("cancelled") {
                    SyncFailureKind::Cancelled
                } else {
                    SyncFailureKind::Fetch
                };
                metrics.total_ms = started.elapsed().as_millis() as u64;
                progress(&StreamProgress {
                    stage: "failed".into(),
                    page: pages,
                    fetched_games: fetched,
                    processed_games: processed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    resumed: plan.resumed,
                    metrics: Some(metrics.clone()),
                    message: Some(message.clone()),
                    ..StreamProgress::default()
                });
                return Err(failure(kind, message, pages));
            }
        };

        arrived += item.batch.games.len();
        metrics.download_ms += item.duration_ms;
        metrics.first_game_ms = item.first_game_ms.or(metrics.first_game_ms);
        progress(&StreamProgress {
            stage: "receiving".into(),
            page: pages + 1,
            fetched_games: arrived,
            processed_games: arrived,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            resumed: plan.resumed,
            ..StreamProgress::default()
        });
        pending.insert(item.index, item);

        while let Some(mut item) = pending.remove(&next) {
            if cancel.is_cancelled() {
                let message = "synchronisation cancelled by the user".to_string();
                metrics.total_ms = started.elapsed().as_millis() as u64;
                progress(&StreamProgress {
                    stage: "failed".into(),
                    page: pages,
                    fetched_games: fetched,
                    processed_games: processed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    resumed: plan.resumed,
                    metrics: Some(metrics.clone()),
                    message: Some(message.clone()),
                    ..StreamProgress::default()
                });
                return Err(failure(SyncFailureKind::Cancelled, message, pages));
            }

            let exhausted = take_budget(&mut item.batch, &mut budget);
            let page_games = item.batch.games.len();
            let newest = item
                .batch
                .games
                .iter()
                .filter_map(|game| game.played_at)
                .max();
            let oldest = item
                .batch
                .games
                .iter()
                .filter_map(|game| game.played_at)
                .min();
            let last = next + 1 == total;
            let finished = exhausted || (last && !truncated);
            let history_complete = last && !truncated && !exhausted;
            // A budget can stop in the middle of a month. A backfill resumes
            // that same month (duplicates are absorbed); normal sync clears its
            // cursor and switches to the newest-game overlap next time.
            let next_cursor = if history_complete {
                None
            } else if exhausted
                && plan.mode == CheckpointMode::Backfill
                && plan.direction == CheckpointDirection::NewestFirst
            {
                bounded.get(next).copied().map(ArchiveMonth::key)
            } else {
                bounded.get(next + 1).copied().map(ArchiveMonth::key)
            };
            let checkpoint = PageCheckpoint {
                next_cursor,
                newest_played_at: newest,
                oldest_played_at: oldest,
                scanned_games: page_games,
                history_complete,
                mode: plan.mode,
                direction: plan.direction,
                finished,
            };
            progress(&StreamProgress {
                stage: "saving_batch".into(),
                page: pages + 1,
                fetched_games: arrived,
                processed_games: arrived,
                imported_games: import.imported_games,
                duplicate_games: import.duplicate_games,
                failed_games: import.failed_games,
                finished,
                resumed: plan.resumed,
                ..StreamProgress::default()
            });

            let insert_started = Instant::now();
            let stored = store(item.batch, checkpoint).map_err(|message| {
                cancel.cancel();
                failure(SyncFailureKind::Store, message, pages)
            })?;
            metrics.insert_ms += insert_started.elapsed().as_millis() as u64;
            pages += 1;
            fetched += page_games;
            processed += page_games;
            merge_import(&mut import, &stored.import);
            sync = Some(stored.sync);
            progress(&StreamProgress {
                stage: "batch_completed".into(),
                page: pages,
                fetched_games: fetched,
                processed_games: processed,
                imported_games: import.imported_games,
                duplicate_games: import.duplicate_games,
                failed_games: import.failed_games,
                finished,
                resumed: plan.resumed,
                ..StreamProgress::default()
            });
            next += 1;
            if exhausted {
                budget_done = true;
                break;
            }
        }
        if budget_done {
            break;
        }
    }

    if budget_done {
        let sync = sync.ok_or_else(|| {
            failure(
                SyncFailureKind::Store,
                "no checkpoint was stored".into(),
                pages,
            )
        })?;
        metrics.total_ms = started.elapsed().as_millis() as u64;
        progress(&StreamProgress {
            stage: "completed".into(),
            page: pages,
            fetched_games: fetched,
            processed_games: processed,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            finished: true,
            resumed: plan.resumed,
            metrics: Some(metrics.clone()),
            ..StreamProgress::default()
        });
        return Ok(SyncOutcome {
            pages,
            fetched_games: fetched,
            import,
            sync,
            resumed: plan.resumed,
            metrics: Some(metrics),
        });
    }

    if truncated {
        let message = format!(
            "sync paused after {pages} month{}; run it again to continue from the saved cursor",
            if pages == 1 { "" } else { "s" }
        );
        metrics.total_ms = started.elapsed().as_millis() as u64;
        progress(&StreamProgress {
            stage: "failed".into(),
            page: pages,
            fetched_games: fetched,
            processed_games: processed,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            resumed: plan.resumed,
            metrics: Some(metrics.clone()),
            message: Some(message.clone()),
            ..StreamProgress::default()
        });
        return Err(failure(SyncFailureKind::PageLimit, message, pages));
    }

    let sync = sync.ok_or_else(|| {
        failure(
            SyncFailureKind::Store,
            "no checkpoint was stored".into(),
            pages,
        )
    })?;
    metrics.total_ms = started.elapsed().as_millis() as u64;
    progress(&StreamProgress {
        stage: "completed".into(),
        page: pages,
        fetched_games: fetched,
        processed_games: processed,
        imported_games: import.imported_games,
        duplicate_games: import.duplicate_games,
        failed_games: import.failed_games,
        finished: true,
        resumed: plan.resumed,
        metrics: Some(metrics.clone()),
        ..StreamProgress::default()
    });
    Ok(SyncOutcome {
        pages,
        fetched_games: fetched,
        import,
        sync,
        resumed: plan.resumed,
        metrics: Some(metrics),
    })
}

// ----------------------------------------------------- Lichess NDJSON streaming

/// Progress for the streaming path. The old `SyncProgress` describes a page;
/// a stream has smaller, more frequent milestones and also carries timings.
#[derive(Clone, Debug, Default)]
pub struct StreamProgress {
    pub stage: String,
    pub page: u32,
    pub fetched_games: usize,
    pub processed_games: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    pub finished: bool,
    pub resumed: bool,
    pub message: Option<String>,
    pub metrics: Option<SyncMetrics>,
}

fn stream_failure(
    kind: SyncFailureKind,
    message: String,
    pages: u32,
    resumed: bool,
) -> SyncFailure {
    SyncFailure {
        kind,
        message,
        pages,
        resumed,
    }
}

/// The export is deliberately unbounded in production. `since` is the safe
/// checkpoint from the last committed batch; Lichess expects milliseconds and
/// receives the conversion in `LichessExport::url`.
fn lichess_export(plan: &SyncPlan) -> LichessExport {
    let max = match (plan.max_games, plan.budget) {
        (Some(test_cap), Some(budget)) => Some(test_cap.min(budget)),
        (Some(cap), None) | (None, Some(cap)) => Some(cap),
        (None, None) => None,
    };
    LichessExport {
        since: plan.since,
        until: plan.until,
        max,
        oldest_first: plan.direction == CheckpointDirection::OldestFirst,
        rated: None,
        variant: None,
        opening: None,
    }
}

/// Poll the account token while a connection is being established. This makes
/// cancellation effective even if the provider accepts the TCP connection but
/// never sends a response.
pub(crate) async fn wait_for_cancel(cancel: &CancelToken) {
    loop {
        if cancel.is_cancelled() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

async fn get_export_response(
    http: &AsyncHttpClient,
    request: &HttpRequest,
    cancel: &CancelToken,
) -> Result<StreamResponse, PlatformError> {
    if cancel.is_cancelled() {
        return Err(stream::cancelled());
    }
    tokio::select! {
        response = http.get_stream(request) => {
            response.map_err(|message| PlatformError::new(PlatformErrorKind::Network, message))
        }
        _ = wait_for_cancel(cancel) => Err(stream::cancelled()),
    }
}

/// A committed batch ends at a game timestamp, not at a game count. The next
/// run asks from that same second (inclusive) so games sharing the boundary
/// second are delivered again; the unique index turns them into duplicates
/// instead of gaps. Oldest-first walks move `since` forward; newest-first walks
/// move `until` backwards.
fn stream_cursor(
    base: Option<i64>,
    newest: Option<i64>,
    oldest: Option<i64>,
    direction: CheckpointDirection,
) -> Option<String> {
    match direction {
        CheckpointDirection::OldestFirst => match newest {
            Some(value) if base.map_or(true, |base| value >= base) => Some(value.to_string()),
            _ => base.map(|base| base.to_string()),
        },
        CheckpointDirection::NewestFirst => match oldest {
            Some(value) if base.map_or(true, |base| value <= base) => Some(value.to_string()),
            _ => base.map(|base| base.to_string()),
        },
    }
}

/// Drive the caller-side half of a stream. `events` is a closure so tests can
/// feed a canned sequence; production reads messages from the retrieval
/// runtime. Games are stored on this (caller) thread, never on the runtime.
fn drive_stream_events<E, S, P>(
    mut events: E,
    identity: &AccountIdentity,
    plan: &SyncPlan,
    started: Instant,
    cancel: &CancelToken,
    mut store: S,
    mut progress: P,
) -> Result<SyncOutcome, SyncFailure>
where
    E: FnMut() -> Option<StreamEvent>,
    S: FnMut(FetchedBatch, PageCheckpoint) -> Result<StoredPage, String>,
    P: FnMut(&StreamProgress),
{
    let failure = |kind, message, pages| stream_failure(kind, message, pages, plan.resumed);
    let mut pages = 0u32;
    let mut fetched = 0usize;
    let mut processed = 0usize;
    let mut import = OnlineImportReport::default();
    let mut sync = None;
    let mut metrics = SyncMetrics {
        requests: 1,
        ..SyncMetrics::default()
    };
    let mut ended = false;
    let mut budget = plan.budget;
    let mut budget_done = false;
    let mut last_committed_id: Option<String> = None;

    while let Some(event) = events() {
        match event {
            StreamEvent::Connected { connect_ms } => {
                metrics.connect_ms = connect_ms;
                progress(&StreamProgress {
                    stage: "downloading".into(),
                    page: pages + 1,
                    fetched_games: fetched,
                    processed_games: processed,
                    finished: false,
                    resumed: plan.resumed,
                    ..StreamProgress::default()
                });
            }
            StreamEvent::Receiving {
                stats,
                buffered_bytes,
                first_game_ms,
            } => {
                metrics.first_game_ms = first_game_ms.or(metrics.first_game_ms);
                metrics.peak_buffer_bytes = metrics.peak_buffer_bytes.max(buffered_bytes);
                progress(&StreamProgress {
                    stage: "receiving".into(),
                    page: pages + 1,
                    fetched_games: stats.received,
                    processed_games: stats.parsed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    finished: false,
                    resumed: plan.resumed,
                    ..StreamProgress::default()
                });
            }
            StreamEvent::Batch {
                mut games,
                finished,
                newest,
                stats,
                buffered_bytes,
                first_game_ms,
                parse_ms,
            } => {
                metrics.first_game_ms = first_game_ms.or(metrics.first_game_ms);
                metrics.peak_buffer_bytes = metrics.peak_buffer_bytes.max(buffered_bytes);
                metrics.parse_ms = parse_ms;
                let exhausted = take_budget_from_games(&mut games, &mut budget);
                let oldest = games.iter().filter_map(|game| game.played_at).min();
                let batch_done = exhausted || finished;
                let history_complete = finished && !exhausted;
                progress(&StreamProgress {
                    stage: "saving_batch".into(),
                    page: pages + 1,
                    fetched_games: stats.received,
                    processed_games: stats.parsed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    finished: batch_done,
                    resumed: plan.resumed,
                    ..StreamProgress::default()
                });

                let next_cursor = if history_complete {
                    None
                } else if plan.mode == CheckpointMode::Backfill {
                    // Keep the boundary for the next backfill, even when a
                    // budget stopped mid-stream; games at that second repeat
                    // harmlessly and the unique index absorbs them.
                    stream_cursor(plan.until, newest, oldest, plan.direction)
                } else if exhausted {
                    None
                } else {
                    stream_cursor(plan.since, newest, oldest, plan.direction)
                };
                let checkpoint = PageCheckpoint {
                    next_cursor,
                    newest_played_at: newest,
                    oldest_played_at: oldest,
                    scanned_games: games.len(),
                    history_complete,
                    mode: plan.mode,
                    direction: plan.direction,
                    finished: batch_done,
                };
                let candidate_id = games.last().map(|game| game.external_game_id.clone());
                let insert_started = Instant::now();
                let stored = store(FetchedBatch::new(identity.clone(), games), checkpoint)
                    .map_err(|message| {
                        cancel.cancel();
                        failure(SyncFailureKind::Store, message, pages)
                    })?;
                if stored.import.imported_games > 0 {
                    last_committed_id = candidate_id;
                }
                metrics.insert_ms += insert_started.elapsed().as_millis() as u64;
                pages += 1;
                fetched = stats.received;
                processed = stats.parsed;
                merge_import(&mut import, &stored.import);
                sync = Some(stored.sync);

                progress(&StreamProgress {
                    stage: "batch_completed".into(),
                    page: pages,
                    fetched_games: fetched,
                    processed_games: processed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    finished: batch_done,
                    resumed: plan.resumed,
                    ..StreamProgress::default()
                });
                if exhausted {
                    budget_done = true;
                    cancel.cancel();
                    break;
                }
            }
            StreamEvent::Failed(error) => {
                cancel.cancel();
                metrics.total_ms = started.elapsed().as_millis() as u64;
                let mut message = error.to_string();
                if let Some(id) = &last_committed_id {
                    message.push_str(&format!("; last committed game={id}"));
                }
                let kind = if message.contains("cancelled") {
                    SyncFailureKind::Cancelled
                } else {
                    SyncFailureKind::Fetch
                };
                progress(&StreamProgress {
                    stage: "failed".into(),
                    page: pages,
                    fetched_games: fetched,
                    processed_games: processed,
                    imported_games: import.imported_games,
                    duplicate_games: import.duplicate_games,
                    failed_games: import.failed_games,
                    finished: false,
                    resumed: plan.resumed,
                    message: Some(message.clone()),
                    metrics: Some(metrics.clone()),
                });
                return Err(failure(kind, message, pages));
            }
            StreamEvent::Ended {
                stats,
                parse_ms,
                buffered_bytes,
                download_ms,
            } => {
                metrics.download_ms = download_ms;
                metrics.parse_ms = parse_ms;
                metrics.peak_buffer_bytes = metrics.peak_buffer_bytes.max(buffered_bytes);
                fetched = stats.received;
                processed = stats.parsed;
                ended = true;
                break;
            }
        }
    }

    if budget_done {
        let sync = sync.ok_or_else(|| {
            failure(
                SyncFailureKind::Store,
                "the stream ended without a checkpoint".into(),
                pages,
            )
        })?;
        metrics.total_ms = started.elapsed().as_millis() as u64;
        progress(&StreamProgress {
            stage: "completed".into(),
            page: pages,
            fetched_games: fetched,
            processed_games: processed,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            finished: true,
            resumed: plan.resumed,
            metrics: Some(metrics.clone()),
            ..StreamProgress::default()
        });
        return Ok(SyncOutcome {
            pages,
            fetched_games: fetched,
            import,
            sync,
            resumed: plan.resumed,
            metrics: Some(metrics),
        });
    }

    if !ended {
        cancel.cancel();
        let message = if cancel.is_cancelled() {
            "synchronisation cancelled by the user".to_string()
        } else {
            "the provider closed the stream without a final batch".to_string()
        };
        let kind = if cancel.is_cancelled() {
            SyncFailureKind::Cancelled
        } else {
            SyncFailureKind::Fetch
        };
        metrics.total_ms = started.elapsed().as_millis() as u64;
        progress(&StreamProgress {
            stage: "failed".into(),
            page: pages,
            fetched_games: fetched,
            processed_games: processed,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            finished: false,
            resumed: plan.resumed,
            message: Some(message.clone()),
            metrics: Some(metrics.clone()),
        });
        return Err(failure(kind, message, pages));
    }

    let sync = sync.ok_or_else(|| {
        failure(
            SyncFailureKind::Store,
            "the stream ended without a checkpoint".into(),
            pages,
        )
    })?;
    metrics.total_ms = started.elapsed().as_millis() as u64;
    progress(&StreamProgress {
        stage: "completed".into(),
        page: pages,
        fetched_games: fetched,
        processed_games: processed,
        imported_games: import.imported_games,
        duplicate_games: import.duplicate_games,
        finished: true,
        resumed: plan.resumed,
        metrics: Some(metrics.clone()),
        ..StreamProgress::default()
    });
    Ok(SyncOutcome {
        pages,
        fetched_games: fetched,
        import,
        sync,
        resumed: plan.resumed,
        metrics: Some(metrics),
    })
}

/// Run a full Lichess NDJSON export as an incremental stream (one PGN game
/// per JSON line).
///
/// The HTTP work runs on the module-owned retrieval runtime; each completed
/// batch is sent back here and stored through the shared importer. A cancelled
/// or interrupted run keeps the checkpoints of earlier batches, so the next
/// run resumes at the last committed timestamp.
pub fn run_lichess_stream<S, P>(
    identity: &AccountIdentity,
    plan: &SyncPlan,
    http: &AsyncHttpClient,
    cancel: &CancelToken,
    store: S,
    mut progress: P,
) -> Result<SyncOutcome, SyncFailure>
where
    S: FnMut(FetchedBatch, PageCheckpoint) -> Result<StoredPage, String>,
    P: FnMut(&StreamProgress),
{
    let started = Instant::now();
    progress(&StreamProgress {
        stage: "started".into(),
        resumed: plan.resumed,
        ..StreamProgress::default()
    });

    let export = lichess_export(plan);
    let url = match export.url(lichess::BASE_URL, identity) {
        Ok(url) => url,
        Err(error) => {
            let message = error.to_string();
            progress(&StreamProgress {
                stage: "failed".into(),
                resumed: plan.resumed,
                message: Some(message.clone()),
                ..StreamProgress::default()
            });
            return Err(stream_failure(
                SyncFailureKind::Fetch,
                message,
                0,
                plan.resumed,
            ));
        }
    };
    let request = HttpRequest::get(url).header("Accept", lichess::LICHESS_EXPORT_ACCEPT);

    let (tx, mut rx) = mpsc::channel(4);
    let http = http.clone();
    let identity_for_task = identity.clone();
    let cancel_task = cancel.clone();
    let batch_size = plan.page_size as usize;

    retrieval_runtime().spawn(async move {
        let connect_started = Instant::now();
        let result = async {
            let response = get_export_response(&http, &request, &cancel_task).await?;
            lichess::check_status(
                response.status,
                &response.headers,
                &identity_for_task.username,
            )?;
            tx.send(StreamEvent::Connected {
                connect_ms: connect_started.elapsed().as_millis() as u64,
            })
            .await
            .map_err(|_| stream::cancelled())?;
            stream::consume_lichess_ndjson_stream_channel(
                response.body,
                &identity_for_task,
                batch_size,
                &cancel_task,
                started,
                tx.clone(),
            )
            .await?;
            Ok::<(), PlatformError>(())
        }
        .await;
        if let Err(error) = result {
            let _ = tx.send(StreamEvent::Failed(error)).await;
        }
    });

    drive_stream_events(
        || rx.blocking_recv(),
        &identity,
        plan,
        started,
        cancel,
        store,
        progress,
    )
}

/// What one stored page did, for the progress event. The streaming and queue
/// paths report `StreamProgress`; this remains for the buffered page contract.
#[allow(dead_code)]
#[derive(Clone, Debug, PartialEq)]
pub struct SyncProgress {
    /// 1-based page number within this run.
    pub page: u32,
    /// Games returned by the platform for this page.
    pub page_games: usize,
    /// Totals for the whole run so far.
    pub fetched_games: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    /// The `since` the page was requested with (`None` = from the oldest).
    pub since: Option<i64>,
    /// This page ended the scan.
    pub finished: bool,
}

/// The complete result of a successful run.
#[derive(Clone, Debug, PartialEq)]
pub struct SyncOutcome {
    pub pages: u32,
    pub fetched_games: usize,
    pub import: OnlineImportReport,
    pub sync: OnlineSyncState,
    /// True when the run continued an interrupted history import.
    pub resumed: bool,
    /// Retrieval measurements for streaming runs; `None` for the legacy page
    /// and archive paths that predate instrumentation.
    pub metrics: Option<SyncMetrics>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncFailureKind {
    Fetch,
    Store,
    PageLimit,
    Cancelled,
}

/// A run stopped early. The checkpoint saved by the previous page is intact,
/// so a retry continues there.
#[derive(Clone, Debug, PartialEq)]
pub struct SyncFailure {
    pub kind: SyncFailureKind,
    pub message: String,
    /// Pages successfully stored before the failure.
    pub pages: u32,
    pub resumed: bool,
}

impl fmt::Display for SyncFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for SyncFailure {}

/// Run a planned synchronisation.
///
/// `fetch` performs network I/O and must not touch the database; `store`
/// writes one page and advances the checkpoint; `progress` is called after
/// every stored page. The loop stops when a page returns fewer games than
/// requested, which means the platform has nothing newer in the window.
///
/// `since` is inclusive (the platforms' semantics), so every page after the
/// first normally repeats its boundary game. The unique index turns that
/// repeat into a duplicate, which is cheaper than skipping same-second games.
/// If the newest timestamp cannot move the cursor forward, the cursor advances
/// by one second; a full page of games that share one timestamp can therefore
/// lose the games past the page boundary, and there is no way around that
/// without a provider-side cursor.
#[allow(dead_code)] // retained for the bounded-page contract tests
pub fn run<F, S, P>(
    plan: SyncPlan,
    mut fetch: F,
    mut store: S,
    mut progress: P,
) -> Result<SyncOutcome, SyncFailure>
where
    F: FnMut(GameWindow) -> Result<FetchedBatch, PlatformError>,
    S: FnMut(FetchedBatch, PageCheckpoint) -> Result<StoredPage, String>,
    P: FnMut(&SyncProgress),
{
    let mut since = plan.since;
    let mut pages = 0u32;
    let mut fetched_games = 0usize;
    let mut import = OnlineImportReport::default();

    loop {
        if pages >= plan.max_pages {
            return Err(SyncFailure {
                kind: SyncFailureKind::PageLimit,
                message: format!(
                    "sync paused after {pages} pages; run it again to continue from the saved cursor"
                ),
                pages,
                resumed: plan.resumed,
            });
        }

        let window = GameWindow::new(since, plan.until, Some(plan.page_size))
            .map_err(|error| SyncFailure {
                kind: SyncFailureKind::Fetch,
                message: error.to_string(),
                pages,
                resumed: plan.resumed,
            })?
            .oldest_first();

        let batch = fetch(window).map_err(|error| SyncFailure {
            kind: SyncFailureKind::Fetch,
            message: error.to_string(),
            pages,
            resumed: plan.resumed,
        })?;

        let page_games = batch.games.len();
        let newest = batch.games.iter().filter_map(|game| game.played_at).max();
        let short_page = page_games < plan.page_size as usize;
        let next_since = if short_page {
            None
        } else {
            next_cursor(since, newest)
        };
        // A full page without any timestamps cannot be paged forward. Ending
        // the scan is the only safe choice; the platform adapters always
        // provide `playedAt`, so this is defensive.
        let finished = short_page || next_since.is_none();

        let checkpoint = PageCheckpoint {
            next_cursor: next_since.map(|value| value.to_string()),
            newest_played_at: newest,
            finished,
            history_complete: finished,
            mode: plan.mode,
            direction: plan.direction,
            ..PageCheckpoint::default()
        };
        let stored = store(batch, checkpoint).map_err(|message| SyncFailure {
            kind: SyncFailureKind::Store,
            message,
            pages,
            resumed: plan.resumed,
        })?;

        pages += 1;
        fetched_games += page_games;
        merge_import(&mut import, &stored.import);

        progress(&SyncProgress {
            page: pages,
            page_games,
            fetched_games,
            imported_games: import.imported_games,
            duplicate_games: import.duplicate_games,
            failed_games: import.failed_games,
            since,
            finished,
        });

        if finished {
            return Ok(SyncOutcome {
                pages,
                fetched_games,
                import,
                sync: stored.sync,
                resumed: plan.resumed,
                metrics: None,
            });
        }
        since = next_since;
    }
}

/// The next inclusive `since`. Normally the newest timestamp in the page; if
/// that would repeat the same window (same-second games), advance by one
/// second so the loop always makes progress.
#[allow(dead_code)] // retained for the bounded-page contract tests
fn next_cursor(current: Option<i64>, newest: Option<i64>) -> Option<i64> {
    match (current, newest) {
        (_, Some(newest)) => Some(match current {
            Some(current) if newest <= current => current + 1,
            _ => newest,
        }),
        (Some(current), None) => Some(current + 1),
        (None, None) => None,
    }
}

/// Fold one page's report into the run totals. Error indices are shifted so
/// they keep pointing at the game's position in the whole run.
fn merge_import(total: &mut OnlineImportReport, page: &OnlineImportReport) {
    let offset = total.total_games;
    total.total_games += page.total_games;
    merge_import_report(total, page, offset);
}

// --------------------------------------------------- per-player orchestration

/// Synchronise a player's accounts one after another.
///
/// The caller decides which accounts are eligible (the database query
/// `online_accounts::enabled_for_player` returns only that player's enabled
/// accounts). This loop keeps the policy independent of the database and of
/// the UI: it visits the given accounts in order, records each outcome, and
/// **continues after a failure** so one broken account cannot block the
/// others. It never looks at any other player's accounts.
///
/// `sync` runs the platform synchronisation for one account; it may perform
/// network I/O and must not be called while a database lock is held. A
/// failing account is already recorded in its own checkpoint by `sync`; the
/// error text is copied into the outcome for the report.
pub fn run_player<F>(
    player_id: &str,
    accounts: Vec<OnlineAccount>,
    mut sync: F,
) -> OnlinePlayerSyncReport
where
    F: FnMut(&OnlineAccount) -> Result<OnlineGamesSyncReport, String>,
{
    let mut outcomes = Vec::with_capacity(accounts.len());
    for account in accounts {
        let outcome = match sync(&account) {
            Ok(report) => OnlinePlayerSyncOutcome {
                account_id: account.id,
                platform: account.platform,
                username: account.username,
                report: Some(report),
                error: None,
            },
            Err(error) => OnlinePlayerSyncOutcome {
                account_id: account.id,
                platform: account.platform,
                username: account.username,
                report: None,
                error: Some(error),
            },
        };
        outcomes.push(outcome);
    }
    OnlinePlayerSyncReport {
        player_id: player_id.to_string(),
        accounts: outcomes,
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::rc::Rc;

    use rusqlite::Connection;

    use super::*;
    use crate::db::sync::{self as library_sync, ArchiveValidators};
    use crate::db::{open_test_db, OnlineAccount, OnlineAccountCreateInput, OnlineGameInput};
    use crate::sync::importer;
    use crate::sync::stream::StreamStats;
    use crate::sync::{AccountIdentity, Platform, PlatformErrorKind};

    fn identity() -> AccountIdentity {
        AccountIdentity {
            platform: Platform::Lichess,
            username: "John123".into(),
            platform_user_id: "john123".into(),
        }
    }

    fn setup() -> (Connection, OnlineAccount) {
        let conn = open_test_db();
        let player_id: String = conn
            .query_row(
                "INSERT INTO players (name, name_norm, created_at, modified_at)
                 VALUES ('John', 'john', 1, 1) RETURNING id",
                [],
                |row| row.get(0),
            )
            .expect("player");
        let account = crate::db::online_accounts::create(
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
        (conn, account)
    }

    fn games(count: usize, start: i64) -> Vec<OnlineGameInput> {
        games_named(count, start, "game")
    }

    fn games_named(count: usize, start: i64, prefix: &str) -> Vec<OnlineGameInput> {
        (0..count)
            .map(|index| OnlineGameInput {
                external_game_id: format!("{prefix}{index:05}"),
                pgn: format!(
                    "[Event \"Test game\"]\n[Site \"https://lichess.org/{prefix}{index:05}\"]\n\
                     [Date \"2026.09.02\"]\n[White \"John123\"]\n[Black \"Opponent\"]\n\
                     [Result \"1-0\"]\n\n1. e4 e5 1-0"
                ),
                white_name: Some("John123".into()),
                black_name: Some("Opponent".into()),
                owner_side: Some("white".into()),
                played_at: Some(start + index as i64),
                variant: None,
            })
            .collect()
    }

    /// A tiny platform: games are returned oldest-first from an inclusive
    /// `since`, capped at the requested page size.
    fn fetch_window(history: &[OnlineGameInput], window: GameWindow) -> FetchedBatch {
        let since = window.since.unwrap_or(i64::MIN);
        let until = window.until.unwrap_or(i64::MAX);
        let mut selected: Vec<OnlineGameInput> = history
            .iter()
            .filter(|game| match game.played_at {
                Some(played) => played >= since && played <= until,
                // A game without a timestamp can only be part of an
                // unbounded request; it cannot be paged through by time.
                None => window.since.is_none() && window.until.is_none(),
            })
            .cloned()
            .collect();
        selected.sort_by_key(|game| game.played_at);
        selected.truncate(window.max as usize);
        FetchedBatch::new(identity(), selected)
    }

    struct RunResult {
        outcome: Result<SyncOutcome, SyncFailure>,
        windows: Vec<GameWindow>,
        progress: Vec<SyncProgress>,
    }

    /// Plan and run, using the real importer. `fail_on_page` injects a
    /// platform error before the page is fetched.
    fn execute(
        conn: &Connection,
        account: &OnlineAccount,
        history: &[OnlineGameInput],
        options: SyncOptions,
        fail_on_page: Option<u32>,
    ) -> RunResult {
        let state = library_sync::state(conn, &account.id).expect("state");
        let sync_plan = plan(&state, options);

        let windows = Rc::new(RefCell::new(Vec::new()));
        let progress = Rc::new(RefCell::new(Vec::new()));
        let page = Cell::new(0u32);

        let mut fetch = |window: GameWindow| {
            let number = page.get() + 1;
            page.set(number);
            windows.borrow_mut().push(window);
            if fail_on_page == Some(number) {
                return Err(PlatformError::new(
                    PlatformErrorKind::Network,
                    "the platform connection dropped",
                ));
            }
            Ok(fetch_window(history, window))
        };
        let mut store =
            |batch, checkpoint| importer::store_batch(conn, account, None, None, batch, checkpoint);
        let mut report = |event: &SyncProgress| progress.borrow_mut().push(event.clone());

        let outcome = run(sync_plan, &mut fetch, &mut store, &mut report);
        let windows = windows.borrow().clone();
        let progress = progress.borrow().clone();
        RunResult {
            outcome,
            windows,
            progress,
        }
    }

    fn count_games(conn: &Connection) -> i64 {
        conn.query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("count")
    }

    fn state(conn: &Connection, account: &OnlineAccount) -> OnlineSyncState {
        library_sync::state(conn, &account.id).expect("state")
    }

    #[test]
    fn a_first_sync_pages_through_the_whole_history() {
        let (conn, account) = setup();
        let history = games(5, 100);
        let options = SyncOptions::new(Some(2), None, None);
        let result = execute(&conn, &account, &history, options, None);
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 5);
        assert_eq!(outcome.fetched_games, 9, "boundary games repeat");
        assert_eq!(outcome.import.imported_games, 5);
        assert_eq!(outcome.import.duplicate_games, 4);
        assert_eq!(count_games(&conn), 5);
        assert_eq!(result.windows[0].since, None);
        assert!(result
            .windows
            .iter()
            .all(|window| window.sort == crate::sync::GameSort::OldestFirst));
        assert_eq!(result.progress.len(), 5);
        assert!(result.progress.last().expect("last").finished);

        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.provider_cursor, None);
        assert_eq!(saved.games_imported, 5);
        assert!(saved.last_successful_sync.is_some());
    }

    #[test]
    fn a_second_sync_only_reaches_back_the_overlap_window() {
        let (conn, account) = setup();
        let base = 1_788_000_000;
        let first = games(5, base);
        execute(
            &conn,
            &account,
            &first,
            SyncOptions::new(Some(10), None, None),
            None,
        )
        .outcome
        .expect("first sync");
        assert_eq!(state(&conn, &account).latest_game_timestamp, Some(base + 4));

        // Two newer games arrived; the run must start a little before the
        // newest stored one, not at the beginning of the history.
        let mut history = first.clone();
        history.extend(games_named(2, base + 10, "new"));
        let options = SyncOptions {
            overlap_seconds: 3,
            ..SyncOptions::new(Some(10), None, None)
        };
        let result = execute(&conn, &account, &history, options, None);
        let outcome = result.outcome.expect("second sync");

        assert_eq!(result.windows[0].since, Some(base + 1));
        assert_eq!(outcome.import.imported_games, 2);
        assert_eq!(
            outcome.import.duplicate_games, 4,
            "the overlap is re-requested"
        );
        assert_eq!(outcome.pages, 1, "the incremental window fits in one page");
        assert_eq!(count_games(&conn), 7);
        assert_eq!(state(&conn, &account).games_imported, 7);
    }

    #[test]
    fn an_interrupted_sync_resumes_from_its_saved_cursor() {
        let (conn, account) = setup();
        let history = games(10, 100);
        let options = SyncOptions::new(Some(3), None, None);

        let first = execute(&conn, &account, &history, options, Some(2));
        assert_eq!(first.outcome.unwrap_err().kind, SyncFailureKind::Fetch);
        let saved = state(&conn, &account);
        assert_eq!(saved.provider_cursor.as_deref(), Some("102"));
        assert_eq!(saved.sync_status, "running");
        assert_eq!(count_games(&conn), 3);
        assert_eq!(first.progress.len(), 1);

        let resumed = execute(&conn, &account, &history, options, None);
        let outcome = resumed.outcome.expect("resumed sync");
        assert!(outcome.resumed);
        assert_eq!(resumed.windows[0].since, Some(102));
        assert_eq!(count_games(&conn), 10);
        assert_eq!(outcome.import.imported_games, 7);

        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.provider_cursor, None);
        assert_eq!(saved.games_imported, 10);
    }

    #[test]
    fn an_empty_account_finishes_after_one_request() {
        let (conn, account) = setup();
        let result = execute(
            &conn,
            &account,
            &[],
            SyncOptions::new(Some(50), None, None),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 1);
        assert_eq!(outcome.fetched_games, 0);
        assert_eq!(outcome.import.total_games, 0);
        assert_eq!(result.windows.len(), 1);
        assert_eq!(result.progress.len(), 1);
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.games_imported, 0);
    }

    #[test]
    fn an_exact_full_page_costs_one_extra_request() {
        let (conn, account) = setup();
        let history = games(4, 100);
        let result = execute(
            &conn,
            &account,
            &history,
            SyncOptions::new(Some(4), None, None),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 2, "the full page is followed by a short one");
        assert_eq!(result.windows.len(), 2);
        assert_eq!(outcome.import.imported_games, 4);
        assert_eq!(count_games(&conn), 4);
    }

    #[test]
    fn a_five_thousand_game_account_syncs_in_bounded_pages() {
        let (conn, account) = setup();
        let history = games(5_000, 1_788_000_000);
        let result = execute(
            &conn,
            &account,
            &history,
            SyncOptions::new(Some(500), None, None),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(count_games(&conn), 5_000);
        assert_eq!(outcome.import.imported_games, 5_000);
        assert_eq!(outcome.pages, 11);
        assert_eq!(result.windows.len(), 11);
        assert!(
            result.windows.iter().all(|window| window.max == 500),
            "every request is bounded"
        );
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert_eq!(saved.games_imported, 5_000);
    }

    #[test]
    fn a_page_limit_stops_the_run_without_losing_the_cursor() {
        let (conn, account) = setup();
        let history = games(6, 100);
        let options = SyncOptions {
            max_pages: 1,
            ..SyncOptions::new(Some(2), None, None)
        };
        let result = execute(&conn, &account, &history, options, None);
        let failure = result.outcome.unwrap_err();
        assert_eq!(failure.kind, SyncFailureKind::PageLimit);
        assert_eq!(failure.pages, 1);
        assert_eq!(
            state(&conn, &account).provider_cursor.as_deref(),
            Some("101")
        );
        assert_eq!(count_games(&conn), 2);
    }

    #[test]
    fn same_second_games_advance_the_cursor_instead_of_looping() {
        let (conn, account) = setup();
        let mut history = games(5, 100);
        for game in &mut history {
            game.played_at = Some(100);
        }
        let result = execute(
            &conn,
            &account,
            &history,
            SyncOptions::new(Some(2), None, None),
            None,
        );
        let outcome = result.outcome.expect("sync");

        // Page 1 (since None) and page 2 (since 100) repeat the boundary;
        // the second one bumps the cursor to 101, and the next page is empty.
        assert_eq!(result.windows.len(), 3);
        assert_eq!(result.windows[1].since, Some(100));
        assert_eq!(result.windows[2].since, Some(101));
        assert_eq!(outcome.pages, 3);
        assert_eq!(count_games(&conn), 2);
    }

    #[test]
    fn a_second_run_uses_the_last_successful_sync_when_no_game_timestamp_exists() {
        let (conn, account) = setup();
        let now = 1_788_000_000_000;
        library_sync::update_state(
            &conn,
            &crate::db::OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: Some(Some(now)),
                latest_game_timestamp: Some(None),
                provider_cursor: Some(None),
                initial_import_complete: Some(true),
                sync_status: Some("complete".into()),
                last_error: Some(None),
                games_imported: None,
                ..crate::db::OnlineSyncStateUpdateInput::default()
            },
        )
        .expect("state");

        let state = state(&conn, &account);
        let planned = plan(
            &state,
            SyncOptions {
                overlap_seconds: 60,
                ..SyncOptions::default()
            },
        );
        assert_eq!(planned.since, Some(now.div_euclid(1_000) - 60));
        assert!(!planned.resumed);
        assert!(!planned.initial_import);
    }

    #[test]
    fn an_explicit_since_overrides_the_checkpoint() {
        let mut state = empty_state();
        state.initial_import_complete = true;
        state.latest_game_timestamp = Some(5_000);
        state.provider_cursor = Some("6000".into());

        let planned = plan(
            &state,
            SyncOptions::new(Some(100), Some(1_000), Some(2_000)),
        );
        assert_eq!(planned.since, Some(1_000));
        assert_eq!(planned.until, Some(2_000));
        assert!(!planned.resumed);
    }

    #[test]
    fn only_a_decimal_cursor_resumes_a_run() {
        let mut state = empty_state();
        state.provider_cursor = Some("1788000123".into());
        let planned = plan(&state, SyncOptions::default());
        assert_eq!(planned.since, Some(1_788_000_123));
        assert!(planned.resumed);

        state.provider_cursor = Some(" 42 ".into());
        let planned = plan(&state, SyncOptions::default());
        assert_eq!(planned.since, Some(42));
        assert!(planned.resumed);

        for ignored in ["2026/09", "", "abc", "-5"] {
            state.provider_cursor = Some(ignored.into());
            let planned = plan(&state, SyncOptions::default());
            assert_eq!(planned.since, None, "{ignored:?} must be ignored");
            assert!(!planned.resumed, "{ignored:?} must not count as a resume");
            assert!(planned.initial_import);
        }

        state.provider_cursor = None;
        let planned = plan(&state, SyncOptions::default());
        assert_eq!(planned.since, None);
        assert!(!planned.resumed);
    }

    #[test]
    fn options_are_clamped() {
        let state = empty_state();
        let planned = plan(&state, SyncOptions::new(Some(0), None, None));
        assert_eq!(planned.page_size, 1);
        let planned = plan(&state, SyncOptions::new(Some(100_000), None, None));
        assert_eq!(planned.page_size, GameWindow::HARD_MAX);
        let planned = plan(
            &state,
            SyncOptions {
                max_pages: 0,
                ..SyncOptions::new(None, None, None)
            },
        );
        assert_eq!(planned.max_pages, 1);
        assert_eq!(planned.page_size, DEFAULT_PAGE_SIZE);
    }

    #[test]
    fn a_full_page_without_timestamps_ends_instead_of_looping() {
        let mut history = games(2, 100);
        for game in &mut history {
            game.played_at = None;
        }
        let (conn, account) = setup();
        let result = execute(
            &conn,
            &account,
            &history,
            SyncOptions::new(Some(2), None, None),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(result.windows.len(), 1);
        assert_eq!(outcome.pages, 1);
        assert_eq!(outcome.import.imported_games, 2);
    }

    #[test]
    fn a_failed_page_reports_the_pages_that_were_stored() {
        let (conn, account) = setup();
        let history = games(10, 100);
        let result = execute(
            &conn,
            &account,
            &history,
            SyncOptions::new(Some(3), None, None),
            Some(3),
        );
        let failure = result.outcome.unwrap_err();
        assert_eq!(failure.kind, SyncFailureKind::Fetch);
        assert_eq!(failure.pages, 2);
        assert_eq!(failure.message, "the platform connection dropped");
        assert_eq!(result.progress.len(), 2);
        assert_eq!(
            state(&conn, &account).provider_cursor.as_deref(),
            Some("104")
        );
    }

    // ------------------------------------------------------ Chess.com archives

    fn chesscom_identity() -> AccountIdentity {
        AccountIdentity {
            platform: Platform::ChessCom,
            username: "Erik".into(),
            platform_user_id: "41".into(),
        }
    }

    fn setup_chesscom() -> (Connection, OnlineAccount) {
        let conn = open_test_db();
        let player_id: String = conn
            .query_row(
                "INSERT INTO players (name, name_norm, created_at, modified_at)
                 VALUES ('Erik', 'erik', 1, 1) RETURNING id",
                [],
                |row| row.get(0),
            )
            .expect("player");
        let account = crate::db::online_accounts::create(
            &conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: "chesscom".into(),
                username: "erik".into(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
        .expect("account");
        (conn, account)
    }

    fn archive_months(count: u32) -> Vec<ArchiveMonth> {
        (1..=count)
            .map(|month| ArchiveMonth::new(2026, month).unwrap())
            .collect()
    }

    fn chesscom_games(months: &[ArchiveMonth], per_month: usize) -> Vec<OnlineGameInput> {
        months
            .iter()
            .flat_map(|month| {
                (0..per_month).map(move |index| OnlineGameInput {
                    external_game_id: format!("{}-{index:04}", month.key()),
                    pgn: format!(
                        "[Event \"Live Chess\"]\n[Site \"Chess.com\"]\n\
                         [Link \"https://www.chess.com/game/live/{}{index:04}\"]\n\
                         [Date \"2026.{:02}.01\"]\n[White \"erik\"]\n[Black \"opponent\"]\n\
                         [Result \"1-0\"]\n\n1. e4 e5 1-0",
                        month.year, month.month
                    ),
                    white_name: Some("erik".into()),
                    black_name: Some("opponent".into()),
                    owner_side: Some("white".into()),
                    played_at: Some(month.start_epoch() + index as i64 * 60),
                    variant: None,
                })
            })
            .collect()
    }

    struct ArchiveRunResult {
        outcome: Result<SyncOutcome, SyncFailure>,
        months: Vec<ArchiveMonth>,
        progress: Vec<SyncProgress>,
    }

    fn execute_archives(
        conn: &Connection,
        account: &OnlineAccount,
        archives: &[ArchiveMonth],
        history: &[OnlineGameInput],
        options: ArchiveOptions,
        fail_on_page: Option<u32>,
    ) -> ArchiveRunResult {
        let state = library_sync::state(conn, &account.id).expect("state");
        let plan = plan_archives(&state, options);
        let identity = chesscom_identity();
        let run_identity = identity.clone();
        let seen = Rc::new(RefCell::new(Vec::new()));
        let progress = Rc::new(RefCell::new(Vec::new()));
        let page = Cell::new(0u32);

        let archives = archives.to_vec();
        let mut list = || Ok(archives.clone());
        let mut fetch = |month: ArchiveMonth| {
            let number = page.get() + 1;
            page.set(number);
            seen.borrow_mut().push(month);
            if fail_on_page == Some(number) {
                return Err(PlatformError::new(
                    PlatformErrorKind::Network,
                    "the platform connection dropped",
                ));
            }
            let games = history
                .iter()
                .filter(|game| {
                    game.played_at
                        .is_some_and(|played| ArchiveMonth::from_epoch(played) == month)
                })
                .cloned()
                .collect();
            Ok(FetchedBatch::new(identity.clone(), games))
        };
        let mut store =
            |batch, checkpoint| importer::store_batch(conn, account, None, None, batch, checkpoint);
        let mut report = |event: &SyncProgress| progress.borrow_mut().push(event.clone());

        let outcome = run_archives(
            run_identity,
            plan,
            &mut list,
            &mut fetch,
            &mut store,
            &mut report,
        );
        let months = seen.borrow().clone();
        let progress = progress.borrow().clone();
        ArchiveRunResult {
            outcome,
            months,
            progress,
        }
    }

    #[test]
    fn a_first_chesscom_sync_pages_through_every_archive() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(3);
        let history = chesscom_games(&archives, 2);
        let result = execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 3);
        assert_eq!(outcome.fetched_games, 6);
        assert_eq!(outcome.import.imported_games, 6);
        assert_eq!(count_games(&conn), 6);
        assert_eq!(result.months, archives, "archives are processed in order");
        assert_eq!(result.progress.len(), 3);
        assert!(result.progress.last().expect("last").finished);

        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.provider_cursor, None);
        assert_eq!(saved.games_imported, 6);
        assert!(saved.last_successful_sync.is_some());
    }

    #[test]
    fn a_chesscom_run_resumes_from_the_month_cursor() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(4);
        let history = chesscom_games(&archives, 2);

        let first = execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            Some(2),
        );
        assert_eq!(first.outcome.unwrap_err().kind, SyncFailureKind::Fetch);
        let saved = state(&conn, &account);
        assert_eq!(
            saved.provider_cursor.as_deref(),
            Some("2026-02"),
            "the cursor is the next month, not a timestamp"
        );
        assert_eq!(saved.sync_status, "running");
        assert_eq!(count_games(&conn), 2);

        let resumed = execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            None,
        );
        let outcome = resumed.outcome.expect("resumed sync");
        assert!(outcome.resumed);
        assert_eq!(resumed.months[0], ArchiveMonth::new(2026, 2).unwrap());
        assert_eq!(outcome.import.imported_games, 6);
        assert_eq!(count_games(&conn), 8);

        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert_eq!(saved.provider_cursor, None);
        assert_eq!(saved.games_imported, 8);
    }

    #[test]
    fn a_second_chesscom_sync_starts_at_the_overlap_month() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(3);
        let history = chesscom_games(&archives, 2);
        execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            None,
        )
        .outcome
        .expect("first sync");

        let mut history = history;
        let newest = ArchiveMonth::new(2026, 3).unwrap();
        history.push(OnlineGameInput {
            external_game_id: "2026-03-new".into(),
            pgn: "[Event \"Live Chess\"]\n[Site \"Chess.com\"]\n[White \"erik\"]\n\
                  [Black \"opponent\"]\n[Result \"1/2-1/2\"]\n\n1. e4 e5 1/2-1/2"
                .into(),
            white_name: Some("erik".into()),
            black_name: Some("opponent".into()),
            owner_side: Some("white".into()),
            played_at: Some(newest.start_epoch() + 3_600),
            variant: None,
        });

        let options = ArchiveOptions {
            overlap_seconds: 0,
            ..ArchiveOptions::default()
        };
        let result = execute_archives(&conn, &account, &archives, &history, options, None);
        let outcome = result.outcome.expect("second sync");

        assert_eq!(
            result.months,
            vec![newest],
            "only the newest month is re-read"
        );
        assert_eq!(outcome.import.imported_games, 1);
        assert_eq!(outcome.import.duplicate_games, 2);
        assert_eq!(outcome.pages, 1);
        assert_eq!(count_games(&conn), 7);
    }

    #[test]
    fn a_chesscom_month_limit_keeps_the_cursor() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(4);
        let history = chesscom_games(&archives, 2);
        let options = ArchiveOptions {
            max_months: 1,
            ..ArchiveOptions::default()
        };
        let result = execute_archives(&conn, &account, &archives, &history, options, None);
        let failure = result.outcome.unwrap_err();

        assert_eq!(failure.kind, SyncFailureKind::PageLimit);
        assert_eq!(failure.pages, 1);
        assert!(failure.message.contains("1 month"));
        assert_eq!(
            state(&conn, &account).provider_cursor.as_deref(),
            Some("2026-02")
        );
        assert_eq!(count_games(&conn), 2);
    }

    #[test]
    fn an_empty_chesscom_account_finishes_after_one_checkpoint() {
        let (conn, account) = setup_chesscom();
        let result = execute_archives(&conn, &account, &[], &[], ArchiveOptions::default(), None);
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 1);
        assert_eq!(outcome.fetched_games, 0);
        assert!(result.months.is_empty(), "no archive was requested");
        assert_eq!(result.progress.len(), 1);
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.games_imported, 0);
        assert!(saved.last_successful_sync.is_some());
    }

    #[test]
    fn a_chesscom_month_with_no_games_still_advances() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(3);
        // Page two is empty, like a `304 Not Modified` overlap month.
        let history = [
            chesscom_games(&archives[..1], 1),
            chesscom_games(&archives[2..], 1),
        ]
        .concat();
        let result = execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(outcome.pages, 3);
        assert_eq!(outcome.fetched_games, 2);
        assert_eq!(result.progress[1].page_games, 0);
        assert_eq!(count_games(&conn), 2);
        assert_eq!(state(&conn, &account).sync_status, "complete");
    }

    #[test]
    fn a_cursor_is_only_read_by_the_planner_that_understands_it() {
        let mut state = empty_state();
        state.provider_cursor = Some("2026-09".into());
        let timestamp_plan = plan(&state, SyncOptions::default());
        assert_eq!(timestamp_plan.since, None);
        assert!(!timestamp_plan.resumed);

        state.provider_cursor = Some("1788000123".into());
        let archive_plan = plan_archives(&state, ArchiveOptions::default());
        assert_eq!(archive_plan.start, None);
        assert!(!archive_plan.resumed);

        state.provider_cursor = Some("2026-09".into());
        let archive_plan = plan_archives(&state, ArchiveOptions::default());
        assert_eq!(
            archive_plan.start,
            Some(ArchiveMonth::new(2026, 9).unwrap())
        );
        assert!(archive_plan.resumed);
    }

    #[test]
    fn an_explicit_chesscom_range_is_snapped_to_months() {
        let state = empty_state();
        let since = ArchiveMonth::new(2026, 2).unwrap().start_epoch() + 10;
        let until = ArchiveMonth::new(2026, 4).unwrap().start_epoch() + 10;
        let planned = plan_archives(&state, ArchiveOptions::new(Some(since), Some(until)));
        assert_eq!(planned.start, Some(ArchiveMonth::new(2026, 2).unwrap()));
        assert_eq!(planned.until, Some(ArchiveMonth::new(2026, 4).unwrap()));
        assert!(!planned.resumed);
    }

    #[test]
    fn a_five_thousand_game_chesscom_account_syncs_in_months() {
        let (conn, account) = setup_chesscom();
        let archives = archive_months(10);
        let history = chesscom_games(&archives, 500);
        let result = execute_archives(
            &conn,
            &account,
            &archives,
            &history,
            ArchiveOptions::default(),
            None,
        );
        let outcome = result.outcome.expect("sync");

        assert_eq!(count_games(&conn), 5_000);
        assert_eq!(outcome.import.imported_games, 5_000);
        assert_eq!(outcome.pages, 10);
        assert_eq!(result.months.len(), 10);
        assert_eq!(state(&conn, &account).games_imported, 5_000);
    }

    // The import path is exercised through the real database above; this
    // helper exists only for the tests that need an empty checkpoint.
    fn empty_state() -> OnlineSyncState {
        OnlineSyncState {
            online_account_id: "acc-1".into(),
            last_successful_sync: None,
            latest_game_timestamp: None,
            provider_cursor: None,
            initial_import_complete: false,
            initial_limit_complete: false,
            initial_limit_progress: 0,
            oldest_game_timestamp: None,
            oldest_provider_cursor: None,
            oldest_backfill_complete: false,
            backfill_active: false,
            backfill_target: None,
            backfill_progress: 0,
            sync_status: "idle".into(),
            last_error: None,
            games_imported: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn a_bounded_lichess_first_run_walks_newest_first_with_its_own_budget() {
        let mut state = empty_state();
        state.provider_cursor = Some("1788000123".into());
        state.initial_limit_progress = 2_500;

        let plan = plan_normal(&state, SyncOptions::default(), 10_000);
        assert_eq!(plan.mode, CheckpointMode::Normal);
        assert_eq!(plan.direction, CheckpointDirection::NewestFirst);
        assert_eq!(plan.since, None);
        assert_eq!(plan.until, Some(1_788_000_123));
        assert_eq!(plan.budget, Some(7_500));
        assert!(plan.resumed);
        assert!(plan.initial_import);

        let all = plan_normal(&state, SyncOptions::default(), -1);
        assert_eq!(all.budget, None, "-1 keeps the whole history unbounded");

        state.initial_limit_complete = true;
        let incremental = plan_normal(&state, SyncOptions::default(), 10_000);
        assert_eq!(
            incremental.direction,
            CheckpointDirection::OldestFirst,
            "a completed initial limit returns to incremental sync"
        );
        assert_eq!(incremental.budget, None);
    }

    #[test]
    fn a_lichess_backfill_uses_only_the_oldest_checkpoint() {
        let mut state = empty_state();
        state.provider_cursor = Some("1788000123".into());
        state.oldest_game_timestamp = Some(1_700_000_000);
        state.oldest_provider_cursor = Some("1786999999".into());
        state.backfill_active = true;
        state.backfill_progress = 1_500;

        let plan = plan_backfill(&state, SyncOptions::default(), 5_000);
        assert_eq!(plan.mode, CheckpointMode::Backfill);
        assert_eq!(plan.direction, CheckpointDirection::NewestFirst);
        assert_eq!(plan.since, None);
        assert_eq!(plan.until, Some(1_786_999_999));
        assert_eq!(plan.budget, Some(3_500));
        assert!(plan.resumed);
        assert!(!plan.initial_import);
    }

    #[test]
    fn chesscom_normal_and_backfill_plans_use_month_boundaries() {
        let mut state = empty_state();
        state.provider_cursor = Some("2026-09".into());
        state.initial_limit_progress = 2_000;

        let normal = plan_archives_normal(&state, ArchiveOptions::default(), 10_000);
        assert_eq!(normal.mode, CheckpointMode::Normal);
        assert_eq!(normal.direction, CheckpointDirection::NewestFirst);
        assert_eq!(normal.start, None);
        assert_eq!(normal.boundary, Some(ArchiveMonth::new(2026, 9).unwrap()));
        assert_eq!(normal.budget, Some(8_000));
        assert!(normal.resumed);

        state.oldest_game_timestamp = Some(1_183_957_872);
        state.oldest_provider_cursor = Some("2007-06".into());
        state.backfill_active = true;
        state.backfill_progress = 500;

        let backfill = plan_archives_backfill(&state, ArchiveOptions::default(), 5_000);
        assert_eq!(backfill.mode, CheckpointMode::Backfill);
        assert_eq!(backfill.direction, CheckpointDirection::NewestFirst);
        assert_eq!(backfill.boundary, Some(ArchiveMonth::new(2007, 6).unwrap()));
        assert_eq!(backfill.budget, Some(4_500));
        assert!(backfill.resumed);
        assert!(!backfill.initial_import);

        let all = plan_archives_backfill(&state, ArchiveOptions::default(), -1);
        assert_eq!(all.budget, None);
    }

    // -------------------------------------------------- per-player runs

    fn player_account(id: &str, platform: &str, username: &str) -> OnlineAccount {
        OnlineAccount {
            id: id.into(),
            player_id: "player-1".into(),
            platform: platform.into(),
            username: username.into(),
            username_norm: username.to_lowercase(),
            platform_user_id: None,
            enabled: true,
            initial_historical_limit: crate::db::DEFAULT_INITIAL_HISTORICAL_LIMIT,
            created_at: 1,
            modified_at: 1,
        }
    }

    fn one_page_report(account: &OnlineAccount) -> OnlineGamesSyncReport {
        OnlineGamesSyncReport {
            account_id: account.id.clone(),
            platform: account.platform.clone(),
            username: account.username.clone(),
            platform_user_id: account.username.clone(),
            fetched_games: 3,
            pages: 1,
            resumed: false,
            mode: crate::db::SYNC_MODE_NORMAL.to_string(),
            backfill_limit: None,
            import: OnlineImportReport {
                total_games: 3,
                imported_games: 2,
                duplicate_games: 1,
                ..OnlineImportReport::default()
            },
            sync: OnlineSyncState {
                online_account_id: account.id.clone(),
                ..empty_state()
            },
        }
    }

    #[test]
    fn a_player_run_visits_its_accounts_in_order() {
        let accounts = vec![
            player_account("acc-1", "lichess", "john123"),
            player_account("acc-2", "chesscom", "johnsmith"),
        ];
        let seen = Rc::new(RefCell::new(Vec::new()));
        let seen_by_sync = seen.clone();

        let report = run_player("player-1", accounts, |account| {
            seen_by_sync.borrow_mut().push(account.id.clone());
            Ok(one_page_report(account))
        });

        assert_eq!(*seen.borrow(), vec!["acc-1", "acc-2"]);
        assert_eq!(report.player_id, "player-1");
        assert_eq!(report.accounts.len(), 2);
        assert_eq!(report.accounts[0].account_id, "acc-1");
        assert_eq!(report.accounts[0].platform, "lichess");
        assert_eq!(report.accounts[1].username, "johnsmith");
        for outcome in &report.accounts {
            assert!(outcome.error.is_none());
            let run = outcome.report.as_ref().expect("report");
            assert_eq!(run.import.imported_games, 2);
            assert_eq!(run.sync.online_account_id, outcome.account_id);
        }
    }

    #[test]
    fn a_player_run_continues_after_a_failed_account() {
        let accounts = vec![
            player_account("acc-1", "lichess", "john123"),
            player_account("acc-2", "chesscom", "johnsmith"),
        ];

        let report = run_player("player-1", accounts, |account| {
            if account.id == "acc-1" {
                Err("the platform connection dropped".into())
            } else {
                Ok(one_page_report(account))
            }
        });

        assert_eq!(report.accounts.len(), 2);
        assert_eq!(
            report.accounts[0].error.as_deref(),
            Some("the platform connection dropped")
        );
        assert!(report.accounts[0].report.is_none());
        assert!(report.accounts[1].error.is_none());
        assert!(report.accounts[1].report.is_some());
    }

    #[test]
    fn a_player_without_enabled_accounts_is_a_clean_no_op() {
        let called = Cell::new(false);
        let report = run_player("player-1", Vec::new(), |_| {
            called.set(true);
            Err("must not run".into())
        });

        assert_eq!(report.player_id, "player-1");
        assert!(report.accounts.is_empty());
        assert!(!called.get());
    }

    // ------------------------------------------------------ Lichess streaming

    fn stream_events(groups: &[Vec<OnlineGameInput>]) -> VecDeque<StreamEvent> {
        let mut events = VecDeque::new();
        let mut received = 0usize;
        let mut parsed = 0usize;
        for group in groups {
            received += group.len();
            parsed += group.len();
            events.push_back(StreamEvent::Batch {
                games: group.clone(),
                finished: false,
                newest: group.iter().filter_map(|game| game.played_at).max(),
                stats: StreamStats {
                    received,
                    parsed,
                    rejected: 0,
                    ..StreamStats::default()
                },
                buffered_bytes: 128,
                first_game_ms: (received == group.len()).then_some(7),
                parse_ms: (events.len() + 1) as u64 * 2,
            });
        }
        events.push_back(StreamEvent::Batch {
            games: Vec::new(),
            finished: true,
            newest: None,
            stats: StreamStats {
                received,
                parsed,
                rejected: 0,
                ..StreamStats::default()
            },
            buffered_bytes: 128,
            first_game_ms: None,
            parse_ms: (events.len() + 1) as u64 * 2,
        });
        events.push_back(StreamEvent::Ended {
            stats: StreamStats {
                received,
                parsed,
                rejected: 0,
                ..StreamStats::default()
            },
            parse_ms: (events.len() + 1) as u64 * 2,
            buffered_bytes: 256,
            download_ms: (events.len() + 1) as u64 * 3,
        });
        events
    }

    struct StreamRunResult {
        outcome: Result<SyncOutcome, SyncFailure>,
        progress: Vec<StreamProgress>,
    }

    fn execute_stream(
        conn: &Connection,
        account: &OnlineAccount,
        identity: &AccountIdentity,
        events: VecDeque<StreamEvent>,
        cancel: &CancelToken,
    ) -> StreamRunResult {
        let state = library_sync::state(conn, &account.id).expect("state");
        let sync_plan = plan(&state, SyncOptions::default());
        execute_stream_with_plan(conn, account, identity, sync_plan, events, cancel)
    }

    fn execute_stream_with_plan(
        conn: &Connection,
        account: &OnlineAccount,
        identity: &AccountIdentity,
        sync_plan: SyncPlan,
        mut events: VecDeque<StreamEvent>,
        cancel: &CancelToken,
    ) -> StreamRunResult {
        let progress = Rc::new(RefCell::new(Vec::new()));
        let mut report = |event: &StreamProgress| progress.borrow_mut().push(event.clone());
        let mut store =
            |batch, checkpoint| importer::store_batch(conn, account, None, None, batch, checkpoint);
        let outcome = drive_stream_events(
            || events.pop_front(),
            identity,
            &sync_plan,
            Instant::now(),
            cancel,
            &mut store,
            &mut report,
        );
        let progress = progress.borrow().clone();
        StreamRunResult { outcome, progress }
    }

    fn groups_of(history: Vec<OnlineGameInput>, size: usize) -> Vec<Vec<OnlineGameInput>> {
        history.chunks(size).map(|chunk| chunk.to_vec()).collect()
    }

    #[test]
    fn a_stream_commits_batches_and_closes_the_checkpoint() {
        let (conn, account) = setup();
        let groups = groups_of(games(20, 100), 5);
        let result = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        );
        let outcome = result.outcome.expect("stream");

        assert_eq!(count_games(&conn), 20);
        assert_eq!(outcome.import.imported_games, 20);
        assert_eq!(
            outcome.pages,
            groups.len() as u32 + 1,
            "final checkpoint batch"
        );
        let metrics = outcome.metrics.expect("metrics");
        assert_eq!(metrics.requests, 1);
        assert_eq!(metrics.first_game_ms, Some(7));
        assert!(metrics.peak_buffer_bytes >= 128);
        assert!(metrics.total_ms >= metrics.insert_ms);

        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert!(saved.initial_import_complete);
        assert_eq!(saved.provider_cursor, None);
        assert_eq!(saved.games_imported, 20);
        let stages: Vec<&str> = result
            .progress
            .iter()
            .map(|event| event.stage.as_str())
            .collect();
        assert!(stages.contains(&"saving_batch"));
        assert!(stages.contains(&"batch_completed"));
        assert!(stages.last() == Some(&"completed"));
    }

    #[test]
    fn bounded_lichess_import_and_backfill_keep_separate_progress() {
        let (conn, account) = setup();
        let newest_first: Vec<OnlineGameInput> =
            games(10, 1_700_000_000).into_iter().rev().collect();
        let normal_plan = plan_normal(&state(&conn, &account), SyncOptions::default(), 4);
        let first = execute_stream_with_plan(
            &conn,
            &account,
            &identity(),
            normal_plan,
            stream_events(&groups_of(newest_first, 5)),
            &CancelToken::new(),
        );
        let outcome = first.outcome.expect("bounded stream");
        assert_eq!(outcome.import.imported_games, 4);

        let after_normal = state(&conn, &account);
        assert_eq!(after_normal.initial_limit_progress, 4);
        assert!(after_normal.initial_limit_complete);
        assert!(
            !after_normal.initial_import_complete,
            "a game budget is not the end of the history"
        );
        assert_eq!(after_normal.oldest_game_timestamp, Some(1_700_000_006));

        library_sync::prepare_backfill(&conn, &account.id, 2).expect("arm backfill");
        let backfill_state = library_sync::state(&conn, &account.id).expect("state");
        let backfill_plan = plan_backfill(&backfill_state, SyncOptions::default(), 2);
        let older: Vec<OnlineGameInput> = games(6, 1_700_000_000).into_iter().rev().collect();
        let second = execute_stream_with_plan(
            &conn,
            &account,
            &identity(),
            backfill_plan,
            stream_events(&groups_of(older, 3)),
            &CancelToken::new(),
        );
        assert_eq!(second.outcome.expect("backfill").import.imported_games, 2);

        let after_backfill = state(&conn, &account);
        assert_eq!(after_backfill.backfill_progress, 2);
        assert!(!after_backfill.backfill_active);
        assert_eq!(after_backfill.oldest_game_timestamp, Some(1_700_000_004));
        assert_eq!(after_backfill.initial_limit_progress, 4);
        assert!(after_backfill.initial_limit_complete);
        assert_eq!(count_games(&conn), 6);
    }

    #[test]
    fn a_stream_failure_reports_the_last_committed_game_and_keeps_its_checkpoint() {
        let (conn, account) = setup();
        let batch_games = games(2, 100);
        let mut events = VecDeque::new();
        events.push_back(StreamEvent::Connected { connect_ms: 1 });
        events.push_back(StreamEvent::Batch {
            games: batch_games.clone(),
            finished: false,
            newest: Some(101),
            stats: StreamStats {
                received: 2,
                parsed: 2,
                ..StreamStats::default()
            },
            buffered_bytes: 0,
            first_game_ms: Some(1),
            parse_ms: 0,
        });
        events.push_back(StreamEvent::Failed(PlatformError::new(
            PlatformErrorKind::Network,
            "response body failed [timeout=true]",
        )));

        let failure = execute_stream(&conn, &account, &identity(), events, &CancelToken::new())
            .outcome
            .expect_err("the body failure must be returned");
        assert_eq!(failure.kind, SyncFailureKind::Fetch);
        assert!(
            failure.message.contains("last committed game=game00001"),
            "{}",
            failure.message
        );

        let saved = state(&conn, &account);
        assert_eq!(saved.provider_cursor.as_deref(), Some("101"));
        assert_eq!(saved.games_imported, 2);
        assert_eq!(count_games(&conn), 2);
        assert!(!saved.initial_import_complete);
    }

    #[test]
    fn http_error_statuses_are_distinguished_from_body_failures() {
        let rate_limited =
            lichess::check_status(429, &[("Retry-After".into(), "12".into())], "john")
                .expect_err("429");
        assert_eq!(rate_limited.kind, PlatformErrorKind::RateLimited);
        assert!(rate_limited.message.contains("12 seconds"));

        let unavailable = lichess::check_status(503, &[], "john").expect_err("503");
        assert_eq!(unavailable.kind, PlatformErrorKind::Provider);
        assert!(unavailable.message.contains("HTTP 503"));
    }

    #[test]
    fn a_five_hundred_game_stream_commits_one_bounded_batch() {
        let (conn, account) = setup();
        let groups = groups_of(games(500, 1_700_000_000), 500);
        let result = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        );
        let outcome = result.outcome.expect("stream");

        assert_eq!(groups.len(), 1);
        assert_eq!(outcome.pages, 2, "one game batch plus the final checkpoint");
        assert_eq!(outcome.import.imported_games, 500);
        assert_eq!(count_games(&conn), 500);
        assert_eq!(outcome.metrics.expect("metrics").requests, 1);
    }

    #[test]
    fn an_interrupted_stream_keeps_committed_batches_and_resumes() {
        let (conn, account) = setup();
        let groups = groups_of(games(20, 100), 5);
        let mut first = stream_events(&groups[..2]);
        // Drop the empty final batch and clean-end message, leaving the two
        // committed batches, then simulate a dropped connection.
        first.pop_back();
        first.pop_back();
        first.push_back(StreamEvent::Failed(PlatformError::new(
            PlatformErrorKind::Network,
            "the stream connection dropped",
        )));
        let failed = execute_stream(&conn, &account, &identity(), first, &CancelToken::new())
            .outcome
            .expect_err("the interrupted run must fail");
        assert_eq!(failed.kind, SyncFailureKind::Fetch);

        assert_eq!(count_games(&conn), 10);
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "running");
        assert!(!saved.initial_import_complete);
        assert_eq!(saved.provider_cursor.as_deref(), Some("109"));

        let second = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups[2..]),
            &CancelToken::new(),
        )
        .outcome
        .expect("resume");
        assert_eq!(second.import.imported_games, 10);
        assert_eq!(count_games(&conn), 20);
        assert!(state(&conn, &account).initial_import_complete);
    }

    #[test]
    fn replaying_a_stream_relies_on_duplicate_prevention() {
        let (conn, account) = setup();
        let groups = groups_of(games(20, 100), 5);
        let first = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        )
        .outcome
        .expect("first run");
        let second = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        )
        .outcome
        .expect("replay");

        assert_eq!(first.import.imported_games, 20);
        assert_eq!(second.import.duplicate_games, 20);
        assert_eq!(count_games(&conn), 20);
    }

    #[test]
    fn a_five_thousand_game_stream_uses_bounded_batches() {
        let (conn, account) = setup();
        let groups = groups_of(games(5_000, 1_700_000_000), 500);
        let result = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        );
        let outcome = result.outcome.expect("stream");

        assert_eq!(groups.len(), 10);
        assert_eq!(outcome.pages, 11);
        assert_eq!(outcome.import.imported_games, 5_000);
        assert_eq!(count_games(&conn), 5_000);
        assert_eq!(
            result
                .progress
                .iter()
                .filter(|event| event.stage == "saving_batch")
                .count(),
            11
        );
    }

    /// Offline stability diagnostics for the two history sizes that previously
    /// made the desktop window unresponsive. The counters are printed so a
    /// failing run says how far it got and in which stage.
    #[test]
    fn thousand_and_ten_thousand_game_streams_report_bounded_progress() {
        for count in [1_000usize, 10_000] {
            let (conn, account) = setup();
            let groups = groups_of(games(count, 1_700_000_000), 500);
            let started = Instant::now();
            let result = execute_stream(
                &conn,
                &account,
                &identity(),
                stream_events(&groups),
                &CancelToken::new(),
            );
            let elapsed = started.elapsed();
            let outcome = result.outcome.expect("stream");
            let last_stage = result
                .progress
                .last()
                .map(|event| event.stage.as_str())
                .unwrap_or("none");

            eprintln!(
                "[stress] {count} games: received={} parse_ms={} inserted={} stage={last_stage} events={} batches={} elapsed={elapsed:?}",
                outcome.fetched_games,
                outcome
                    .metrics
                    .as_ref()
                    .map(|metrics| metrics.parse_ms)
                    .unwrap_or(0),
                outcome.import.imported_games,
                result.progress.len(),
                groups.len()
            );
            assert_eq!(outcome.fetched_games, count);
            assert_eq!(outcome.import.imported_games, count);
            assert_eq!(count_games(&conn), count as i64);
            assert_eq!(last_stage, "completed");
            // Two events per batch plus stage/terminal events: never one per game.
            assert!(result.progress.len() <= groups.len() * 3 + 4);
            assert!(outcome.import.imported_ids.len() <= library_sync::MAX_REPORT_IMPORTED_IDS);
        }
    }

    /// The full 100,000-game shape from the stability report. Kept ignored in
    /// the normal suite because it deliberately allocates a large history, but
    /// it is runnable offline with `--ignored --nocapture`.
    #[test]
    #[ignore = "large offline stability stress test"]
    fn hundred_thousand_game_stream_reports_bounded_diagnostics() {
        let (conn, account) = setup();
        let groups = groups_of(games(100_000, 1_700_000_000), 500);
        let started = Instant::now();
        let result = execute_stream(
            &conn,
            &account,
            &identity(),
            stream_events(&groups),
            &CancelToken::new(),
        );
        let elapsed = started.elapsed();
        let outcome = result.outcome.expect("stream");
        let last_stage = result
            .progress
            .last()
            .map(|event| event.stage.as_str())
            .unwrap_or("none");

        eprintln!(
            "[stress] 100000 games: received={} parse_ms={} inserted={} duplicates={} failed={} stage={last_stage} events={} batches={} report_ids={} elapsed={elapsed:?}",
            outcome.fetched_games,
            outcome
                .metrics
                .as_ref()
                .map(|metrics| metrics.parse_ms)
                .unwrap_or(0),
            outcome.import.imported_games,
            outcome.import.duplicate_games,
            outcome.import.failed_games,
            result.progress.len(),
            groups.len(),
            outcome.import.imported_ids.len()
        );
        assert_eq!(outcome.fetched_games, 100_000);
        assert_eq!(outcome.import.imported_games, 100_000);
        assert_eq!(count_games(&conn), 100_000);
        assert_eq!(last_stage, "completed");
        assert!(result.progress.len() <= groups.len() * 3 + 4);
        assert!(outcome.import.imported_ids.len() <= library_sync::MAX_REPORT_IMPORTED_IDS);
    }

    // ----------------------------------------------------- Chess.com queue

    fn queue_fetch(
        games: Arc<HashMap<String, Vec<OnlineGameInput>>>,
        stagger: bool,
        saw_validators: Option<Arc<std::sync::atomic::AtomicBool>>,
    ) -> impl Fn(ArchiveMonth, Option<ArchiveValidators>, CancelToken) -> ArchiveFuture
           + Clone
           + Send
           + Sync
           + 'static {
        move |month, validators, cancel| {
            let games = games.clone();
            let saw_validators = saw_validators.clone();
            Box::pin(async move {
                if cancel.is_cancelled() {
                    return Err(PlatformError::new(
                        PlatformErrorKind::Provider,
                        "synchronisation cancelled by the user",
                    ));
                }
                if let Some(flag) = saw_validators {
                    if validators.is_some() {
                        flag.store(true, std::sync::atomic::Ordering::SeqCst);
                    }
                }
                if stagger {
                    // Force later months to finish first: commits must still
                    // happen in archive order.
                    tokio::time::sleep(Duration::from_millis((8 - month.month.min(8)) as u64 * 4))
                        .await;
                }
                Ok(FetchedBatch::archive(
                    chesscom_identity(),
                    games.get(&month.key()).cloned().unwrap_or_default(),
                    importer::FetchedArchive {
                        month: month.key(),
                        validators: ArchiveValidators {
                            etag: Some(format!("\"{}\"", month.key())),
                            last_modified: None,
                        },
                    },
                ))
            })
        }
    }

    fn games_by_month(
        months: &[ArchiveMonth],
        per_month: usize,
    ) -> Arc<HashMap<String, Vec<OnlineGameInput>>> {
        Arc::new(chesscom_games(months, per_month).into_iter().fold(
            HashMap::new(),
            |mut map, game| {
                let month = game
                    .played_at
                    .map(|played| ArchiveMonth::from_epoch(played).key())
                    .unwrap_or_default();
                map.entry(month).or_default().push(game);
                map
            },
        ))
    }

    fn execute_archive_queue(
        conn: &Connection,
        account: &OnlineAccount,
        months: Vec<ArchiveMonth>,
        games: Arc<HashMap<String, Vec<OnlineGameInput>>>,
        options: ArchiveQueueOptions,
        cancel: &CancelToken,
        saw_validators: Option<Arc<std::sync::atomic::AtomicBool>>,
        on_progress: impl FnMut(&StreamProgress),
    ) -> (Result<SyncOutcome, SyncFailure>, Vec<StreamProgress>) {
        let state = library_sync::state(conn, &account.id).expect("state");
        let sync_plan = plan_archives(&state, ArchiveOptions::default());
        execute_archive_queue_with_plan(
            conn,
            account,
            months,
            games,
            sync_plan,
            options,
            cancel,
            saw_validators,
            on_progress,
        )
    }

    fn execute_archive_queue_with_plan(
        conn: &Connection,
        account: &OnlineAccount,
        months: Vec<ArchiveMonth>,
        games: Arc<HashMap<String, Vec<OnlineGameInput>>>,
        sync_plan: ArchivePlan,
        options: ArchiveQueueOptions,
        cancel: &CancelToken,
        saw_validators: Option<Arc<std::sync::atomic::AtomicBool>>,
        mut on_progress: impl FnMut(&StreamProgress),
    ) -> (Result<SyncOutcome, SyncFailure>, Vec<StreamProgress>) {
        let progress = Rc::new(RefCell::new(Vec::new()));
        let mut report = |event: &StreamProgress| {
            on_progress(event);
            progress.borrow_mut().push(event.clone());
        };
        let mut store =
            |batch, checkpoint| importer::store_batch(conn, account, None, None, batch, checkpoint);
        let outcome = run_archive_queue(
            &chesscom_identity(),
            sync_plan,
            options,
            cancel,
            || Ok(months.clone()),
            |month| {
                library_sync::archive_validators(conn, &account.id, &month.key())
                    .ok()
                    .flatten()
            },
            queue_fetch(games, true, saw_validators),
            &mut store,
            &mut report,
        );
        let progress = progress.borrow().clone();
        (outcome, progress)
    }

    #[test]
    fn a_bounded_archive_queue_commits_months_in_order() {
        let (conn, account) = setup_chesscom();
        let months = archive_months(6);
        let games = games_by_month(&months, 2);
        let options = ArchiveQueueOptions {
            concurrency: 3,
            request_interval: Duration::ZERO,
        };
        let (result, progress) = execute_archive_queue(
            &conn,
            &account,
            months,
            games,
            options,
            &CancelToken::new(),
            None,
            |_| {},
        );
        let outcome = result.expect("queue");

        assert_eq!(outcome.pages, 6);
        assert_eq!(outcome.import.imported_games, 12);
        assert_eq!(count_games(&conn), 12);
        assert_eq!(outcome.metrics.expect("metrics").requests, 7);
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "complete");
        assert_eq!(saved.provider_cursor, None);
        assert!(progress.iter().any(|event| event.stage == "receiving"));
        assert_eq!(
            progress
                .iter()
                .filter(|event| event.stage == "batch_completed")
                .count(),
            6
        );
    }

    #[test]
    fn bounded_chesscom_import_and_backfill_keep_separate_month_boundaries() {
        let (conn, account) = setup_chesscom();
        let months = archive_months(6);
        let games = games_by_month(&months, 2);
        let options = ArchiveQueueOptions {
            concurrency: 3,
            request_interval: Duration::ZERO,
        };

        let normal_plan =
            plan_archives_normal(&state(&conn, &account), ArchiveOptions::default(), 4);
        let (first, _) = execute_archive_queue_with_plan(
            &conn,
            &account,
            months.clone(),
            games.clone(),
            normal_plan,
            options,
            &CancelToken::new(),
            None,
            |_| {},
        );
        let first = first.expect("bounded queue");
        assert_eq!(first.import.imported_games, 4);

        let may = ArchiveMonth::new(2026, 5).unwrap();
        let after_normal = state(&conn, &account);
        assert_eq!(after_normal.initial_limit_progress, 4);
        assert!(after_normal.initial_limit_complete);
        assert!(!after_normal.initial_import_complete);
        assert_eq!(after_normal.oldest_game_timestamp, Some(may.start_epoch()));
        assert_eq!(after_normal.oldest_provider_cursor, None);

        // The first two scanned months repeat the normal run's newest month;
        // the next two are genuinely older games.
        library_sync::prepare_backfill(&conn, &account.id, 4).expect("arm backfill");
        let backfill_state = library_sync::state(&conn, &account.id).expect("state");
        let backfill_plan = plan_archives_backfill(&backfill_state, ArchiveOptions::default(), 4);
        let (second, _) = execute_archive_queue_with_plan(
            &conn,
            &account,
            months,
            games,
            backfill_plan,
            options,
            &CancelToken::new(),
            None,
            |_| {},
        );
        let second = second.expect("backfill");
        assert_eq!(second.import.imported_games, 2, "two older games are new");
        assert_eq!(
            second.import.duplicate_games, 2,
            "the overlap month repeats"
        );

        let april = ArchiveMonth::new(2026, 4).unwrap();
        let after_backfill = state(&conn, &account);
        assert_eq!(after_backfill.backfill_progress, 4);
        assert!(!after_backfill.backfill_active);
        assert_eq!(
            after_backfill.oldest_provider_cursor.as_deref(),
            Some("2026-04"),
            "a budget that stops inside a month keeps that month for resume"
        );
        assert_eq!(
            after_backfill.oldest_game_timestamp,
            Some(april.start_epoch())
        );
        assert_eq!(after_backfill.initial_limit_progress, 4);
        assert_eq!(count_games(&conn), 6);
    }

    #[test]
    fn an_updated_archive_uses_cached_validators_without_duplicates() {
        let (conn, account) = setup_chesscom();
        let months = archive_months(2);
        let options = ArchiveQueueOptions {
            concurrency: 2,
            request_interval: Duration::ZERO,
        };
        let first = execute_archive_queue(
            &conn,
            &account,
            months.clone(),
            games_by_month(&months, 2),
            options,
            &CancelToken::new(),
            None,
            |_| {},
        )
        .0
        .expect("first run");
        assert_eq!(first.import.imported_games, 4);

        let initial_games = games_by_month(&months, 2);
        let extra = chesscom_games(&months[1..], 1)
            .into_iter()
            .find(|game| game.external_game_id.ends_with("0000"))
            .expect("extra game");
        let mut updated_games = (*initial_games).clone();
        updated_games
            .entry(months[1].key())
            .or_default()
            .push(OnlineGameInput {
                external_game_id: "2026-02-updated".into(),
                pgn: extra.pgn.replace("1. e4 e5", "1. d4 d5"),
                ..extra
            });
        let saw_validators = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let second = execute_archive_queue(
            &conn,
            &account,
            months,
            Arc::new(updated_games),
            options,
            &CancelToken::new(),
            Some(saw_validators.clone()),
            |_| {},
        )
        .0
        .expect("second run");

        assert!(saw_validators.load(std::sync::atomic::Ordering::SeqCst));
        assert_eq!(second.import.imported_games, 1);
        assert_eq!(second.import.duplicate_games, 4);
        assert_eq!(count_games(&conn), 5);
    }

    #[test]
    fn a_cancelled_archive_queue_keeps_the_months_already_committed() {
        let (conn, account) = setup_chesscom();
        let months = archive_months(6);
        let cancel = CancelToken::new();
        let cancel_for_progress = cancel.clone();
        let options = ArchiveQueueOptions {
            concurrency: 3,
            request_interval: Duration::ZERO,
        };
        let (result, _) = execute_archive_queue(
            &conn,
            &account,
            months,
            games_by_month(&archive_months(6), 2),
            options,
            &cancel,
            None,
            |event| {
                if event.stage == "batch_completed" {
                    cancel_for_progress.cancel();
                }
            },
        );
        let failure = result.expect_err("cancelled");

        assert_eq!(failure.kind, SyncFailureKind::Cancelled);
        assert_eq!(count_games(&conn), 2, "only the committed month is kept");
        let saved = state(&conn, &account);
        assert_eq!(saved.sync_status, "running");
        assert_eq!(saved.provider_cursor.as_deref(), Some("2026-02"));
    }

    // ------------------------------------------------------ live benchmarks

    #[test]
    #[ignore = "hits the live Lichess API; run manually with --ignored"]
    fn live_bounded_lichess_stream_reports_metrics() {
        let blocking = crate::sync::http::ReqwestHttpClient::new().expect("blocking client");
        let live_identity =
            crate::sync::verify_account(&blocking, Platform::Lichess, "DrNykterstein")
                .expect("live account");
        let (conn, account) = setup();
        let state = library_sync::state(&conn, &account.id).expect("state");
        let plan = plan(
            &state,
            SyncOptions {
                page_size: 5,
                max_games: Some(20),
                ..SyncOptions::default()
            },
        );
        let http = AsyncHttpClient::new().expect("async client");
        let mut terminal = None;
        let mut progress = |event: &StreamProgress| {
            if event.metrics.is_some() {
                terminal = Some(event.clone());
            }
        };
        let mut store = |batch, checkpoint| {
            importer::store_batch(&conn, &account, None, None, batch, checkpoint)
        };

        let outcome = run_lichess_stream(
            &live_identity,
            &plan,
            &http,
            &CancelToken::new(),
            &mut store,
            &mut progress,
        )
        .expect("live stream");

        let metrics = outcome.metrics.expect("metrics");
        eprintln!(
            "LIVE LICHESS games={} parsed={} batches={} metrics={metrics:?}",
            outcome.fetched_games, outcome.import.imported_games, outcome.pages
        );
        assert!(outcome.import.imported_games >= 1);
        assert_eq!(metrics.requests, 1);
        assert!(metrics.connect_ms > 0);
        assert!(metrics.first_game_ms.is_some());
        assert!(metrics.download_ms > 0);
        assert!(terminal.is_some(), "the terminal event must carry metrics");
    }

    #[test]
    #[ignore = "hits the live Chess.com API; run manually with --ignored"]
    fn live_bounded_chesscom_queue_reports_metrics() {
        use crate::sync::chesscom::{self, ChessComClient};

        let blocking = crate::sync::http::ReqwestHttpClient::new().expect("blocking client");
        let client = ChessComClient::new(&blocking);
        let identity = crate::sync::verify_account(&blocking, Platform::ChessCom, "erik")
            .expect("live account");
        let mut archives = client.archives(&identity).expect("archive list");
        assert!(
            !archives.is_empty(),
            "the live account has monthly archives"
        );
        let months = vec![archives.remove(0)];

        let (conn, account) = setup_chesscom();
        let state = library_sync::state(&conn, &account.id).expect("state");
        let plan = plan_archives(&state, ArchiveOptions::default());
        let http = AsyncHttpClient::new().expect("async client");
        let identity_for_fetch = identity.clone();
        let fetch = move |month: ArchiveMonth,
                          validators: Option<ArchiveValidators>,
                          fetch_cancel: CancelToken|
              -> ArchiveFuture {
            let http = http.clone();
            let identity = identity_for_fetch.clone();
            Box::pin(async move {
                if fetch_cancel.is_cancelled() {
                    return Err(PlatformError::new(
                        PlatformErrorKind::Provider,
                        "synchronisation cancelled by the user",
                    ));
                }
                let request = chesscom::archive_request(
                    chesscom::BASE_URL,
                    &identity,
                    month,
                    validators.as_ref(),
                )?;
                let response = tokio::select! {
                    response = http.get_body(&request) => response.map_err(|message| {
                        PlatformError::new(PlatformErrorKind::Network, message)
                    })?,
                    _ = wait_for_cancel(&fetch_cancel) => {
                        return Err(PlatformError::new(
                            PlatformErrorKind::Provider,
                            "synchronisation cancelled by the user",
                        ));
                    }
                };
                chesscom::check_status(response.status, &response.headers, &identity.username)?;
                let fetched = chesscom::parse_archive_response(
                    response,
                    &identity,
                    month,
                    validators.as_ref(),
                )?;
                Ok(FetchedBatch::archive(
                    identity,
                    fetched.games,
                    importer::FetchedArchive {
                        month: month.key(),
                        validators: fetched.validators,
                    },
                ))
            })
        };
        let mut store = |batch, checkpoint| {
            importer::store_batch(&conn, &account, None, None, batch, checkpoint)
        };
        let mut terminal = None;
        let mut progress = |event: &StreamProgress| {
            if event.metrics.is_some() {
                terminal = Some(event.clone());
            }
        };

        let outcome = run_archive_queue(
            &identity,
            plan,
            ArchiveQueueOptions {
                concurrency: 1,
                ..ArchiveQueueOptions::default()
            },
            &CancelToken::new(),
            || Ok(months.clone()),
            |_| None,
            fetch,
            &mut store,
            &mut progress,
        )
        .expect("live archive queue");

        let metrics = outcome.metrics.expect("metrics");
        eprintln!(
            "LIVE CHESSCOM games={} parsed={} archives={} metrics={metrics:?}",
            outcome.fetched_games, outcome.import.imported_games, outcome.pages
        );
        assert!(outcome.import.imported_games >= 1);
        assert_eq!(metrics.requests, 2, "archive list plus one monthly archive");
        assert!(metrics.first_game_ms.is_some());
        assert!(metrics.download_ms > 0);
        assert!(terminal.is_some(), "the terminal event must carry metrics");
    }
}

// Application-wide background synchronisation tasks.
//
// A sync is no longer owned by the view that started it. Every run is a task
// with a unique id, a pollable lifecycle and a cancel token. The account index
// is the duplicate-prevention authority: at most one live task may touch an
// account, whether it was started directly or through a player-level run.
//
// Task state is kept after completion so a progress panel opened on another
// page (or after a navigation) can still show the last outcome. Task progress
// is updated on every retrieval batch; webview events are throttled. Closing a
// UI panel only drops its event subscription — it never cancels a task.
//
// The manager is independent of Tauri's runtimes: workers are named OS threads,
// and the database lock is only taken in short batches by the shared sync body.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;

use crate::db::{
    now_ms, online_accounts, players, validate_backfill_limit, OnlineAccount, OnlineBackfillInput,
    OnlineGamesSyncInput, OnlineGamesSyncReport, OnlinePlayerSyncInput, OnlinePlayerSyncOutcome,
    OnlinePlayerSyncReport, SyncTaskProgress, SyncTaskReceipt, SyncTaskStatus, SYNC_MODE_BACKFILL,
};
use crate::handle::DbHandle;
use crate::sync::cancel::{registry as cancel_registry, CancelToken};
use crate::sync::service::StreamProgress;

/// Event emitted whenever a task changes in a way the global UI should show.
pub const ONLINE_SYNC_TASK_EVENT: &str = "online://sync-task";

const MAX_FINISHED_TASKS: usize = 50;
const TASK_EVENT_INTERVAL: Duration = Duration::from_millis(200);
const CANCEL_MESSAGE: &str = "synchronisation cancelled by the user";

/// Terminal task states. Intermediate states are waiting/connecting/
/// downloading/processing/saving.
fn terminal(status: &str) -> bool {
    matches!(status, "completed" | "failed" | "cancelled")
}

/// Translate a retrieval stage into the compact statuses shown in the UI.
fn display_stage(raw: &str) -> &'static str {
    match raw {
        "" | "waiting" => "waiting",
        "started" => "connecting",
        "downloading" | "receiving" => "downloading",
        "saving_batch" => "saving",
        "batch_completed" => "processing",
        "completed" => "completed",
        "failed" => "failed",
        _ => "processing",
    }
}

struct TaskStateInner {
    status: SyncTaskStatus,
    /// None in unit tests and embedded hosts; commands always pass a handle.
    app: Option<AppHandle>,
    cancel: CancelToken,
    last_event_at: Option<Instant>,
    waiters: Vec<oneshot::Sender<SyncTaskStatus>>,
}

struct TaskRecord {
    state: Arc<Mutex<TaskStateInner>>,
    handle: Mutex<Option<JoinHandle<()>>>,
}

/// Shared registry. The mutex is only held for short map/state updates; network
/// work, parsing and database writes never run under it.
pub struct SyncTaskManager {
    tasks: Mutex<HashMap<String, TaskRecord>>,
    /// Account id -> live account task id. This is the duplicate guard.
    account_tasks: Mutex<HashMap<String, String>>,
    next_id: AtomicU64,
}

impl SyncTaskManager {
    pub fn new() -> Self {
        Self {
            tasks: Mutex::new(HashMap::new()),
            account_tasks: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
        }
    }

    fn task_id(&self, prefix: &str) -> String {
        let sequence = self.next_id.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}-{sequence}-{}", now_ms())
    }

    /// Reject a second live task for the same account before registering any
    /// token or spawning a worker.
    fn ensure_account_free(&self, account_id: &str) -> Result<(), String> {
        let active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(existing) = active.get(account_id) {
            return Err(format!(
                "a synchronisation is already running for this account (task {existing})"
            ));
        }
        Ok(())
    }

    fn new_task_state(
        task_id: String,
        kind: &str,
        account_id: Option<String>,
        player_id: Option<String>,
        mode: &str,
        child_task_ids: Vec<String>,
        app: Option<AppHandle>,
        cancel: CancelToken,
    ) -> Arc<Mutex<TaskStateInner>> {
        let mut progress = SyncTaskProgress::default();
        progress.stage = "waiting".into();
        let status = SyncTaskStatus {
            task_id,
            kind: kind.to_string(),
            account_id,
            player_id,
            mode: mode.to_string(),
            status: "waiting".into(),
            progress,
            created_at: now_ms(),
            started_at: None,
            finished_at: None,
            error: None,
            report: None,
            player_report: None,
            child_task_ids,
        };
        Arc::new(Mutex::new(TaskStateInner {
            status,
            app,
            cancel,
            last_event_at: None,
            waiters: Vec::new(),
        }))
    }

    /// Accept an independent "Import older games" backfill. Preparing the
    /// checkpoint before registration means an interrupted backfill resumes the
    /// same target, while a different target starts a fresh budget. The normal
    /// duplicate guard still applies: normal sync and backfill can never run
    /// for one account at the same time.
    pub fn start_backfill(
        self: &Arc<Self>,
        app: Option<AppHandle>,
        state: DbHandle,
        input: OnlineBackfillInput,
    ) -> Result<SyncTaskReceipt, String> {
        let limit = validate_backfill_limit(input.limit)?;
        // Check first: a request that is rejected because the account is busy
        // must not change its backfill target or reset committed progress.
        self.ensure_account_free(&input.account_id)?;
        state.with(|conn| crate::db::sync::prepare_backfill(conn, &input.account_id, limit))?;
        self.start_account(
            app,
            state,
            OnlineGamesSyncInput {
                account_id: input.account_id,
                since: None,
                until: None,
                max: None,
                collection_id: None,
                source: None,
                mode: Some(SYNC_MODE_BACKFILL.to_string()),
                backfill_limit: Some(limit),
            },
        )
    }

    /// Accept one account sync. Returns an explicit error if that account is
    /// already being synchronised, so duplicates are never silently stacked.
    pub fn start_account(
        self: &Arc<Self>,
        app: Option<AppHandle>,
        state: DbHandle,
        input: OnlineGamesSyncInput,
    ) -> Result<SyncTaskReceipt, String> {
        self.ensure_account_free(&input.account_id)?;

        let (task_id, cancel) = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let mut active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
            // Re-check under both locks so two concurrent callers cannot both
            // pass the fast guard above.
            if let Some(existing) = active.get(&input.account_id) {
                return Err(format!(
                    "a synchronisation is already running for this account (task {existing})"
                ));
            }
            let task_id = self.task_id("account");
            let cancel = cancel_registry().begin(&input.account_id);
            let task_state = Self::new_task_state(
                task_id.clone(),
                "account",
                Some(input.account_id.clone()),
                None,
                input.mode(),
                Vec::new(),
                app.clone(),
                cancel.clone(),
            );
            tasks.insert(
                task_id.clone(),
                TaskRecord {
                    state: Arc::clone(&task_state),
                    handle: Mutex::new(None),
                },
            );
            active.insert(input.account_id.clone(), task_id.clone());
            self.prune_locked(&mut tasks, &mut active);
            (task_id, cancel)
        };

        let manager = Arc::clone(self);
        let worker_app = app.clone();
        let worker_input = input.clone();
        let worker_state = state.clone();
        let worker_task_id = task_id.clone();
        let handle = thread::Builder::new()
            .name(format!("knightmare-sync-{task_id}"))
            .spawn(move || {
                manager.set_started(&worker_task_id);
                let result = crate::db::sync_games_blocking_with(
                    worker_app,
                    worker_state,
                    worker_input,
                    cancel.clone(),
                    |progress| manager.update_from_progress(&worker_task_id, progress),
                );
                manager.finish_account(&worker_task_id, result, cancel.is_cancelled());
            })
            .map_err(|error| {
                self.release_account(&input.account_id, &task_id);
                format!("cannot start synchronisation task: {error}")
            })?;

        if let Some(record) = self
            .tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&task_id)
        {
            *record.handle.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        }
        self.emit_status(&task_id);

        let mode = input.mode().to_string();
        Ok(SyncTaskReceipt {
            task_id,
            kind: "account".into(),
            account_id: Some(input.account_id),
            player_id: None,
            mode,
        })
    }

    /// Accept one player-level run. It creates one aggregate task plus one
    /// child account task for each enabled account. Accounts are visited
    /// sequentially here: bounded concurrency is deliberate.
    pub fn start_player(
        self: &Arc<Self>,
        app: Option<AppHandle>,
        state: DbHandle,
        input: OnlinePlayerSyncInput,
    ) -> Result<SyncTaskReceipt, String> {
        let player_id = input.player_id.clone();
        let accounts = state.with(|conn| {
            players::get(conn, &player_id)?;
            online_accounts::enabled_for_player(conn, &player_id)
        })?;

        // Fail the whole request if even one of this player's accounts is
        // already busy. A partially started player run would make the result
        // ambiguous and could race on the same checkpoint.
        for account in &accounts {
            self.ensure_account_free(&account.id)?;
        }

        let (task_id, children, player_cancel) = {
            let mut tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let mut active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
            let conflicts: Vec<&str> = accounts
                .iter()
                .filter_map(|account| {
                    active
                        .contains_key(&account.id)
                        .then_some(account.username.as_str())
                })
                .collect();
            if !conflicts.is_empty() {
                return Err(format!(
                    "a synchronisation is already running for: {}",
                    conflicts.join(", ")
                ));
            }

            let task_id = self.task_id("player");
            let player_cancel = cancel_registry().begin(&format!("player:{player_id}"));
            let mut children = Vec::new();
            for account in &accounts {
                let child_id = self.task_id("account");
                let cancel = cancel_registry().begin(&account.id);
                let child_state = Self::new_task_state(
                    child_id.clone(),
                    "account",
                    Some(account.id.clone()),
                    Some(player_id.clone()),
                    crate::db::SYNC_MODE_NORMAL,
                    Vec::new(),
                    app.clone(),
                    cancel.clone(),
                );
                tasks.insert(
                    child_id.clone(),
                    TaskRecord {
                        state: child_state,
                        handle: Mutex::new(None),
                    },
                );
                active.insert(account.id.clone(), child_id.clone());
                children.push((account.clone(), child_id, cancel));
            }

            let child_ids: Vec<String> = children.iter().map(|item| item.1.clone()).collect();
            let task_state = Self::new_task_state(
                task_id.clone(),
                "player",
                None,
                Some(player_id.clone()),
                crate::db::SYNC_MODE_NORMAL,
                child_ids,
                app.clone(),
                player_cancel.clone(),
            );
            tasks.insert(
                task_id.clone(),
                TaskRecord {
                    state: task_state,
                    handle: Mutex::new(None),
                },
            );
            self.prune_locked(&mut tasks, &mut active);
            (task_id, children, player_cancel)
        };

        let child_count = children.len();
        if child_count == 0 {
            // Nothing to spawn: finish exactly once and return the receipt.
            self.set_started(&task_id);
            self.finish_player(
                &task_id,
                Ok(OnlinePlayerSyncReport {
                    player_id: player_id.clone(),
                    accounts: Vec::new(),
                }),
                false,
                0,
            );
            return Ok(SyncTaskReceipt {
                task_id,
                kind: "player".into(),
                account_id: None,
                player_id: Some(player_id),
                mode: crate::db::SYNC_MODE_NORMAL.to_string(),
            });
        }

        let manager = Arc::clone(self);
        let worker_app = app.clone();
        let worker_state = state.clone();
        let worker_player_id = player_id.clone();
        let worker_task_id = task_id.clone();
        let handle = thread::Builder::new()
            .name(format!("knightmare-sync-{task_id}"))
            .spawn(move || {
                manager.set_started(&worker_task_id);
                let mut outcomes = Vec::new();
                let mut total_imported = 0usize;

                for (account, child_id, child_cancel) in children {
                    let cancelled = player_cancel.is_cancelled();
                    if cancelled {
                        manager.mark_cancelled(&child_id, Some(CANCEL_MESSAGE.into()));
                        outcomes.push(Self::cancelled_outcome(&account));
                        continue;
                    }

                    manager.set_started(&child_id);
                    let result = crate::db::sync_games_blocking_with(
                        worker_app.clone(),
                        worker_state.clone(),
                        OnlineGamesSyncInput {
                            account_id: account.id.clone(),
                            since: None,
                            until: None,
                            max: None,
                            collection_id: None,
                            source: None,
                            mode: Some(crate::db::SYNC_MODE_NORMAL.to_string()),
                            backfill_limit: None,
                        },
                        child_cancel.clone(),
                        |progress| manager.update_from_progress(&child_id, progress),
                    );
                    let child_cancelled = child_cancel.is_cancelled();
                    match result {
                        Ok(report) => {
                            total_imported += report.import.imported_games;
                            outcomes.push(OnlinePlayerSyncOutcome {
                                account_id: account.id.clone(),
                                platform: account.platform.clone(),
                                username: account.username.clone(),
                                report: Some(report.clone()),
                                error: None,
                            });
                            manager.finish_account(&child_id, Ok(report), child_cancelled);
                        }
                        Err(error) => {
                            outcomes.push(OnlinePlayerSyncOutcome {
                                account_id: account.id.clone(),
                                platform: account.platform.clone(),
                                username: account.username.clone(),
                                report: None,
                                error: Some(error.clone()),
                            });
                            manager.finish_account(&child_id, Err(error), child_cancelled);
                        }
                    }
                    manager.set_player_total(&worker_task_id, total_imported);
                }

                manager.finish_player(
                    &worker_task_id,
                    Ok(OnlinePlayerSyncReport {
                        player_id: worker_player_id,
                        accounts: outcomes,
                    }),
                    player_cancel.is_cancelled(),
                    total_imported,
                );
            })
            .map_err(|error| {
                self.release_all(&task_id);
                format!("cannot start player synchronisation task: {error}")
            })?;

        if let Some(record) = self
            .tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(&task_id)
        {
            *record.handle.lock().unwrap_or_else(|p| p.into_inner()) = Some(handle);
        }
        self.emit_status(&task_id);

        Ok(SyncTaskReceipt {
            task_id,
            kind: "player".into(),
            account_id: None,
            player_id: Some(player_id),
            mode: crate::db::SYNC_MODE_NORMAL.to_string(),
        })
    }

    fn cancelled_outcome(account: &OnlineAccount) -> OnlinePlayerSyncOutcome {
        OnlinePlayerSyncOutcome {
            account_id: account.id.clone(),
            platform: account.platform.clone(),
            username: account.username.clone(),
            report: None,
            error: Some(CANCEL_MESSAGE.into()),
        }
    }

    pub fn status(&self, task_id: &str) -> Option<SyncTaskStatus> {
        self.tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(task_id)
            .map(|record| {
                record
                    .state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .status
                    .clone()
            })
    }

    /// Snapshot of all live and recently finished tasks, newest first.
    pub fn list(&self) -> Vec<SyncTaskStatus> {
        let mut items: Vec<SyncTaskStatus> = self
            .tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .values()
            .map(|record| {
                record
                    .state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .status
                    .clone()
            })
            .collect();
        // Newest first, with a stable id tie-break for tasks created in the
        // same millisecond. HashMap iteration order must never leak into the
        // UI list.
        items.sort_by(|left, right| {
            right
                .created_at
                .cmp(&left.created_at)
                .then_with(|| left.task_id.cmp(&right.task_id))
        });
        items
    }

    /// Ask a live account task (or every child of a player task) to stop.
    pub fn cancel_account(&self, account_id: &str) -> bool {
        let task_id = self
            .account_tasks
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .get(account_id)
            .cloned();
        if let Some(task_id) = task_id {
            self.cancel_task(&task_id)
        } else {
            // Legacy browser runs still register their token directly.
            cancel_registry().cancel(account_id)
        }
    }

    pub fn cancel_task(&self, task_id: &str) -> bool {
        let (is_player, children) = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return false;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            self.mark_state_cancelled(&mut state, Some(CANCEL_MESSAGE.into()));
            (
                state.status.kind == "player",
                state.status.child_task_ids.clone(),
            )
        };

        if is_player {
            for child in children {
                let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
                if let Some(record) = tasks.get(&child) {
                    let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
                    self.mark_state_cancelled(&mut state, Some(CANCEL_MESSAGE.into()));
                    let snapshot = state.status.clone();
                    drop(state);
                    drop(tasks);
                    self.notify_waiters(&child, &snapshot);
                    self.emit_snapshot(&snapshot);
                }
            }
        }

        let snapshot = self
            .status(task_id)
            .expect("the task was just marked cancelled");
        self.notify_waiters(task_id, &snapshot);
        self.emit_snapshot(&snapshot);
        true
    }

    /// Cancel every live task, used when the application is closing.
    pub fn cancel_all(&self, reason: &str) -> usize {
        let mut snapshots = Vec::new();
        {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            for record in tasks.values() {
                let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
                if terminal(&state.status.status) {
                    continue;
                }
                self.mark_state_cancelled(&mut state, Some(reason.to_string()));
                snapshots.push((state.status.task_id.clone(), state.status.clone()));
            }
        }
        let count = snapshots.len();
        for (task_id, snapshot) in snapshots {
            self.notify_waiters(&task_id, &snapshot);
            self.emit_snapshot(&snapshot);
        }
        let _ = cancel_registry().cancel_all();
        count
    }

    /// Give cancelled workers a short, bounded chance to finish their current
    /// small batch before the process exits. Handles are then dropped, which
    /// detaches any thread that ignored cancellation.
    pub fn wait_for_idle(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        loop {
            let active = self.list().iter().any(|status| !terminal(&status.status));
            if !active || Instant::now() >= deadline {
                return;
            }
            thread::sleep(Duration::from_millis(20));
        }
    }

    /// Resolve when a task reaches a terminal state. Legacy report-returning
    /// commands use this; progress UI should use `status`/`list`/events.
    pub fn wait_for_task(
        &self,
        task_id: &str,
    ) -> Pin<Box<dyn Future<Output = Option<SyncTaskStatus>> + Send>> {
        let (sender, receiver) = oneshot::channel();
        {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return Box::pin(async { None });
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            if terminal(&state.status.status) {
                let _ = sender.send(state.status.clone());
            } else {
                state.waiters.push(sender);
            }
        }
        Box::pin(async move { receiver.await.ok() })
    }

    fn set_started(&self, task_id: &str) {
        let snapshot = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            if terminal(&state.status.status) {
                return;
            }
            if state.status.started_at.is_none() {
                state.status.started_at = Some(now_ms());
            }
            if state.status.status == "waiting" {
                state.status.status = "connecting".into();
                state.status.progress.stage = "connecting".into();
            }
            state.status.clone()
        };
        self.emit_snapshot(&snapshot);
    }

    fn update_from_progress(&self, task_id: &str, progress: &StreamProgress) {
        let (snapshot, emit) = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            if terminal(&state.status.status) {
                return;
            }
            let raw = progress.stage.clone();
            let stage = display_stage(&raw).to_string();
            let stage_changed = state.status.progress.stage != stage;
            let is_player = state.status.kind == "player";
            state.status.progress = SyncTaskProgress {
                stage: stage.clone(),
                raw_stage: Some(raw),
                pages: progress.page,
                fetched_games: progress.fetched_games,
                processed_games: progress.processed_games,
                // Player totals are summed from child reports, never copied
                // from one child's stream.
                imported_games: if is_player {
                    state.status.progress.imported_games
                } else {
                    progress.imported_games
                },
                duplicate_games: if is_player {
                    state.status.progress.duplicate_games
                } else {
                    progress.duplicate_games
                },
                failed_games: if is_player {
                    state.status.progress.failed_games
                } else {
                    progress.failed_games
                },
                message: progress.message.clone(),
            };
            if stage != "completed" && stage != "failed" {
                state.status.status = stage.clone();
            }
            let interval_elapsed = state
                .last_event_at
                .map_or(true, |at| at.elapsed() >= TASK_EVENT_INTERVAL);
            let should_emit = stage_changed || interval_elapsed;
            if should_emit {
                state.last_event_at = Some(Instant::now());
            }
            (state.status.clone(), should_emit)
        };
        if emit {
            self.emit_snapshot(&snapshot);
        }
    }

    fn set_player_total(&self, task_id: &str, imported: usize) {
        let snapshot = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            if state.status.kind != "player" || terminal(&state.status.status) {
                return;
            }
            state.status.progress.imported_games = imported;
            if state.status.status == "connecting" {
                state.status.status = "processing".into();
                state.status.progress.stage = "processing".into();
            }
            state.status.clone()
        };
        self.emit_snapshot(&snapshot);
    }

    fn mark_state_cancelled(&self, state: &mut TaskStateInner, message: Option<String>) {
        if terminal(&state.status.status) {
            return;
        }
        state.cancel.cancel();
        state.status.status = "cancelled".into();
        state.status.progress.stage = "cancelled".into();
        state.status.progress.message = message.clone();
        if state.status.error.is_none() {
            state.status.error = message;
        }
        if state.status.finished_at.is_none() {
            state.status.finished_at = Some(now_ms());
        }
        self.detach_account_locked(&state.status);
    }

    fn mark_cancelled(&self, task_id: &str, message: Option<String>) {
        let snapshot = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            self.mark_state_cancelled(&mut state, message);
            state.status.clone()
        };
        self.notify_waiters(task_id, &snapshot);
        self.emit_snapshot(&snapshot);
    }

    fn finish_account(
        &self,
        task_id: &str,
        result: Result<OnlineGamesSyncReport, String>,
        token_cancelled: bool,
    ) {
        let snapshot = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            let cancelled = state.status.status == "cancelled" || token_cancelled;
            state.status.status = match (&result, cancelled) {
                (Ok(_), false) => "completed".into(),
                (_, true) => "cancelled".into(),
                (Err(_), false) => "failed".into(),
            };
            if state.status.finished_at.is_none() {
                state.status.finished_at = Some(now_ms());
            }
            state.status.progress.stage = state.status.status.clone();
            match result {
                Ok(report) => {
                    state.status.progress.imported_games = report.import.imported_games;
                    state.status.progress.duplicate_games = report.import.duplicate_games;
                    state.status.progress.failed_games = report.import.failed_games;
                    state.status.error = None;
                    state.status.report = Some(report);
                }
                Err(error) => {
                    if cancelled {
                        state.status.progress.message = Some(CANCEL_MESSAGE.into());
                    }
                    state.status.error = Some(error);
                }
            }
            self.detach_account_locked(&state.status);
            state.status.clone()
        };
        self.notify_waiters(task_id, &snapshot);
        self.emit_snapshot(&snapshot);
        self.prune();
    }

    fn finish_player(
        &self,
        task_id: &str,
        result: Result<OnlinePlayerSyncReport, String>,
        cancelled: bool,
        total_imported: usize,
    ) {
        let snapshot = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(task_id) else {
                return;
            };
            let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            let was_cancelled = state.status.status == "cancelled";
            state.status.status = if cancelled || was_cancelled {
                "cancelled".into()
            } else {
                "completed".into()
            };
            state.status.progress.stage = state.status.status.clone();
            state.status.progress.imported_games = total_imported;
            state.status.finished_at = Some(now_ms());
            match result {
                Ok(report) => {
                    state.status.error = None;
                    state.status.player_report = Some(report);
                }
                Err(error) => state.status.error = Some(error),
            }
            state.status.clone()
        };
        self.notify_waiters(task_id, &snapshot);
        self.emit_snapshot(&snapshot);
        self.prune();
    }

    /// Remove the account index entry once its task is terminal. The task
    /// record itself stays in `tasks` for polling.
    fn detach_account_locked(&self, status: &SyncTaskStatus) {
        let Some(account_id) = status.account_id.as_deref() else {
            return;
        };
        let mut active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
        if active.get(account_id).map(String::as_str) == Some(status.task_id.as_str()) {
            // End the old token before releasing the index entry: a new run
            // cannot register a replacement while this lock is held.
            cancel_registry().end(account_id);
            active.remove(account_id);
        }
    }

    fn release_account(&self, account_id: &str, task_id: &str) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
        let mut active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
        if active.get(account_id).map(String::as_str) == Some(task_id) {
            cancel_registry().end(account_id);
            active.remove(account_id);
        }
        tasks.remove(task_id);
    }

    fn release_all(&self, player_task_id: &str) {
        let children = self
            .status(player_task_id)
            .map(|status| status.child_task_ids)
            .unwrap_or_default();
        self.release_account("", player_task_id);
        for child in children {
            if let Some(status) = self.status(&child) {
                if let Some(account_id) = status.account_id.as_deref() {
                    self.release_account(account_id, &child);
                }
            }
        }
    }

    fn prune(&self) {
        let mut tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
        let mut active = self.account_tasks.lock().unwrap_or_else(|p| p.into_inner());
        self.prune_locked(&mut tasks, &mut active);
    }

    fn prune_locked(
        &self,
        tasks: &mut HashMap<String, TaskRecord>,
        _active: &mut HashMap<String, String>,
    ) {
        let mut finished: Vec<(i64, String)> = tasks
            .iter()
            .filter_map(|(id, record)| {
                let state = record.state.lock().unwrap_or_else(|p| p.into_inner());
                terminal(&state.status.status).then(|| (state.status.created_at, id.clone()))
            })
            .collect();
        if finished.len() <= MAX_FINISHED_TASKS {
            return;
        }
        finished.sort_by_key(|item| item.0);
        let excess = finished.len() - MAX_FINISHED_TASKS;
        for (_, id) in finished.into_iter().take(excess) {
            tasks.remove(&id);
        }
    }

    fn emit_status(&self, task_id: &str) {
        if let Some(status) = self.status(task_id) {
            self.emit_snapshot(&status);
        }
    }

    fn emit_snapshot(&self, status: &SyncTaskStatus) {
        let app = {
            let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
            let Some(record) = tasks.get(&status.task_id) else {
                return;
            };
            let state = record.state.lock().unwrap_or_else(|p| p.into_inner());
            state.app.clone()
        };
        if let Some(app) = app {
            let _ = app.emit(ONLINE_SYNC_TASK_EVENT, status);
        }
    }

    fn notify_waiters(&self, task_id: &str, status: &SyncTaskStatus) {
        let tasks = self.tasks.lock().unwrap_or_else(|p| p.into_inner());
        let Some(record) = tasks.get(task_id) else {
            return;
        };
        let mut state = record.state.lock().unwrap_or_else(|p| p.into_inner());
        for waiter in state.waiters.drain(..) {
            let _ = waiter.send(status.clone());
        }
    }
}

impl Default for SyncTaskManager {
    fn default() -> Self {
        Self::new()
    }
}

pub fn registry() -> &'static Arc<SyncTaskManager> {
    static REGISTRY: OnceLock<Arc<SyncTaskManager>> = OnceLock::new();
    REGISTRY.get_or_init(|| Arc::new(SyncTaskManager::new()))
}

/// Small helper used by tests and by startup recovery assertions.
#[allow(dead_code)] // used by tests and by startup recovery checks
pub fn is_terminal_status(status: &str) -> bool {
    terminal(status)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, OnlineAccountCreateInput};

    fn insert_task(
        manager: &SyncTaskManager,
        id: &str,
        kind: &str,
        account_id: Option<&str>,
        player_id: Option<&str>,
        status: &str,
    ) {
        let mut progress = SyncTaskProgress::default();
        progress.stage = status.into();
        let task_status = SyncTaskStatus {
            task_id: id.into(),
            kind: kind.into(),
            account_id: account_id.map(str::to_string),
            player_id: player_id.map(str::to_string),
            mode: crate::db::SYNC_MODE_NORMAL.to_string(),
            status: status.into(),
            progress,
            created_at: now_ms(),
            started_at: None,
            finished_at: None,
            error: None,
            report: None,
            player_report: None,
            child_task_ids: Vec::new(),
        };
        let state = Arc::new(Mutex::new(TaskStateInner {
            status: task_status,
            app: None,
            cancel: CancelToken::new(),
            last_event_at: None,
            waiters: Vec::new(),
        }));
        manager.tasks.lock().unwrap().insert(
            id.into(),
            TaskRecord {
                state,
                handle: Mutex::new(None),
            },
        );
        if let Some(account_id) = account_id {
            manager
                .account_tasks
                .lock()
                .unwrap()
                .insert(account_id.into(), id.into());
        }
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("test runtime")
    }

    #[test]
    fn display_stages_are_the_ui_vocabulary() {
        assert_eq!(display_stage(""), "waiting");
        assert_eq!(display_stage("started"), "connecting");
        assert_eq!(display_stage("receiving"), "downloading");
        assert_eq!(display_stage("saving_batch"), "saving");
        assert_eq!(display_stage("batch_completed"), "processing");
        assert_eq!(display_stage("completed"), "completed");
        assert_eq!(display_stage("failed"), "failed");
    }

    #[test]
    fn terminal_states_are_explicit() {
        assert!(is_terminal_status("completed"));
        assert!(is_terminal_status("failed"));
        assert!(is_terminal_status("cancelled"));
        assert!(!is_terminal_status("saving"));
    }

    #[test]
    fn task_ids_are_unique() {
        let manager = SyncTaskManager::new();
        let first = manager.task_id("account");
        let second = manager.task_id("account");
        assert_ne!(first, second);
        assert!(first.starts_with("account-"));
    }

    #[test]
    fn a_live_account_blocks_a_second_task() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "account-1",
            "account",
            Some("acc-1"),
            None,
            "downloading",
        );
        let error = manager.ensure_account_free("acc-1").unwrap_err();
        assert!(error.contains("already running"));
    }

    #[test]
    fn the_duplicate_guard_does_not_depend_on_sync_mode() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "backfill-1",
            "account",
            Some("acc-1"),
            None,
            "downloading",
        );
        {
            let tasks = manager.tasks.lock().unwrap();
            let mut state = tasks.get("backfill-1").unwrap().state.lock().unwrap();
            state.status.mode = crate::db::SYNC_MODE_BACKFILL.to_string();
        }
        let error = manager.ensure_account_free("acc-1").unwrap_err();
        assert!(error.contains("already running"));
        assert_eq!(
            manager.status("backfill-1").unwrap().mode,
            crate::db::SYNC_MODE_BACKFILL
        );

        assert!(
            manager.cancel_account("acc-1"),
            "backfill is cancellable by account"
        );
        assert_eq!(manager.status("backfill-1").unwrap().status, "cancelled");
        assert!(manager.account_tasks.lock().unwrap().is_empty());

        insert_task(
            &manager,
            "account-2",
            "account",
            Some("acc-1"),
            None,
            "downloading",
        );
        assert!(
            manager.ensure_account_free("acc-1").is_err(),
            "a live normal task blocks a later backfill just as surely"
        );
    }

    #[test]
    fn a_rejected_backfill_does_not_rewrite_its_checkpoint() {
        let dir = std::env::temp_dir().join(format!(
            "knightmare-task-backfill-{}.db",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let state = DbHandle::new(Arc::new(crate::db::DbState::open(dir.clone())));
        let account_id = state
            .with(|conn| {
                let player_id = players::create(conn, "John", None)?.id;
                let account = online_accounts::create(
                    conn,
                    &OnlineAccountCreateInput {
                        player_id,
                        platform: "lichess".into(),
                        username: "john123".into(),
                        platform_user_id: None,
                        initial_historical_limit: None,
                    },
                )?;
                Ok(account.id)
            })
            .expect("create account");
        let before = state
            .with(|conn| {
                crate::db::sync::update_state(
                    conn,
                    &crate::db::OnlineSyncStateUpdateInput {
                        account_id: account_id.clone(),
                        provider_cursor: Some(Some("1788000100".into())),
                        initial_limit_progress: Some(4_000),
                        backfill_active: Some(true),
                        backfill_target: Some(Some(1_000)),
                        backfill_progress: Some(500),
                        ..crate::db::OnlineSyncStateUpdateInput::default()
                    },
                )
            })
            .expect("checkpoint");

        let manager = Arc::new(SyncTaskManager::new());
        insert_task(
            &manager,
            "account-1",
            "account",
            Some(account_id.as_str()),
            None,
            "downloading",
        );
        let error = manager
            .start_backfill(
                None,
                state.clone(),
                OnlineBackfillInput {
                    account_id: account_id.clone(),
                    limit: 5_000,
                },
            )
            .expect_err("the busy account must reject the backfill");
        assert!(
            error.contains("already running"),
            "unexpected error: {error}"
        );
        let after = state
            .with(|conn| crate::db::sync::state(conn, &account_id))
            .expect("state");
        assert_eq!(after, before, "a rejected request changes nothing");
        assert_eq!(manager.list().len(), 1, "no task was registered");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn status_and_list_are_pollable_without_a_view() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "account-1",
            "account",
            Some("acc-1"),
            None,
            "downloading",
        );
        insert_task(
            &manager,
            "account-2",
            "account",
            Some("acc-2"),
            None,
            "completed",
        );

        let status = manager.status("account-1").expect("task");
        assert_eq!(status.status, "downloading");
        assert_eq!(status.progress.stage, "downloading");
        let list = manager.list();
        assert_eq!(list.len(), 2);
        let ids: Vec<&str> = list.iter().map(|task| task.task_id.as_str()).collect();
        assert!(ids.contains(&"account-1"));
        assert!(ids.contains(&"account-2"));
    }

    #[test]
    fn cancelling_a_task_is_explicit_and_notifies_waiters() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "account-1",
            "account",
            Some("acc-1"),
            None,
            "saving",
        );
        let waiter = manager.wait_for_task("account-1");

        assert!(manager.cancel_task("account-1"));
        let status = runtime().block_on(waiter).expect("waiter");
        assert_eq!(status.status, "cancelled");
        assert_eq!(status.progress.stage, "cancelled");
        assert!(status.error.unwrap().contains("cancelled"));
        assert!(manager.account_tasks.lock().unwrap().is_empty());
    }

    #[test]
    fn a_player_task_keeps_children_and_aggregates_imported_totals() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "child-1",
            "account",
            Some("acc-1"),
            Some("p1"),
            "waiting",
        );
        insert_task(
            &manager,
            "child-2",
            "account",
            Some("acc-2"),
            Some("p1"),
            "completed",
        );
        insert_task(&manager, "player-1", "player", None, Some("p1"), "waiting");
        {
            let tasks = manager.tasks.lock().unwrap();
            let mut state = tasks.get("player-1").unwrap().state.lock().unwrap();
            state.status.child_task_ids = vec!["child-1".into(), "child-2".into()];
        }

        manager.set_started("player-1");
        manager.set_started("child-1");
        manager.update_from_progress(
            "child-1",
            &StreamProgress {
                stage: "saving_batch".into(),
                page: 3,
                fetched_games: 60,
                processed_games: 60,
                imported_games: 7,
                ..Default::default()
            },
        );
        manager.set_player_total("player-1", 9);
        let player = manager.status("player-1").expect("player task");
        assert_eq!(player.status, "processing");
        assert_eq!(player.progress.imported_games, 9);
        assert_eq!(player.child_task_ids, vec!["child-1", "child-2"]);
        let child = manager.status("child-1").expect("child task");
        assert_eq!(child.progress.stage, "saving");
        assert_eq!(child.progress.processed_games, 60);
    }

    #[test]
    fn cancel_all_marks_every_live_task_terminal() {
        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "account-1",
            "account",
            Some("acc-1"),
            None,
            "downloading",
        );
        insert_task(&manager, "player-1", "player", None, Some("p1"), "waiting");
        let cancelled = manager.cancel_all("application is closing");
        assert_eq!(cancelled, 2);
        assert!(manager.list().iter().all(|task| terminal(&task.status)));
        manager.wait_for_idle(Duration::from_millis(1));
        assert!(manager.list().iter().all(|task| terminal(&task.status)));
    }

    #[test]
    fn cancelling_a_task_does_not_rewrite_a_committed_checkpoint() {
        let conn = open_test_db();
        let player_id = crate::db::players::create(&conn, "John", None)
            .expect("player")
            .id;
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
        let checkpoint = crate::db::sync::update_state(
            &conn,
            &crate::db::OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                last_successful_sync: None,
                latest_game_timestamp: Some(Some(1_700_000_000)),
                provider_cursor: Some(Some("committed".into())),
                initial_import_complete: None,
                sync_status: Some("running".into()),
                last_error: None,
                games_imported: Some(42),
                ..crate::db::OnlineSyncStateUpdateInput::default()
            },
        )
        .expect("checkpoint");

        let manager = SyncTaskManager::new();
        insert_task(
            &manager,
            "account-1",
            "account",
            Some(account.id.as_str()),
            None,
            "saving",
        );
        assert!(manager.cancel_task("account-1"));
        let after = crate::db::sync::state(&conn, &account.id).expect("state");
        assert_eq!(after.provider_cursor, checkpoint.provider_cursor);
        assert_eq!(
            after.latest_game_timestamp,
            checkpoint.latest_game_timestamp
        );
        assert_eq!(after.games_imported, checkpoint.games_imported);
    }
}

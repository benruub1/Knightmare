// Local Stockfish (UCI) process manager.
//
// One long-lived child process owns the engine; the frontend drives it through
// the three commands below and receives every engine line as a throttled
// `engine://update` event tagged with a generation number. The generation is
// the single stale-result authority: the frontend bumps it on every position
// change / stop / quit, and any event whose gen is no longer current must be
// dropped (the frontend also drops, belt and braces).

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};

use crate::handle::EngineHandle;

pub const ENGINE_EVENT: &str = "engine://update";

/// Throttle for `info` batches, matching lila's 125 ms emit throttle.
const EMIT_INTERVAL: Duration = Duration::from_millis(125);
/// How long a stop/new-search waits for the engine's `bestmove` before proceeding.
const STOP_WAIT: Duration = Duration::from_millis(500);
/// How long `quit` waits for a clean exit before killing.
const QUIT_WAIT: Duration = Duration::from_millis(1000);

/// Stockfish binaries, relative to the repository root, for the host
/// platform. The upstream release assets are named
/// `stockfish-<platform>-<arch>`; the Windows build carries an `.exe`
/// suffix. `scripts/fetch-stockfish.mjs` downloads the matching asset into
/// `engine/stockfish/`.
fn engine_bin_candidates() -> &'static [&'static str] {
    #[cfg(target_os = "windows")]
    const CANDIDATES: &[&str] = &[
        "engine/stockfish/stockfish-windows-x86-64-universal.exe",
        "engine/stockfish/stockfish-windows-x86-64-avx2.exe",
    ];
    #[cfg(target_os = "macos")]
    const CANDIDATES: &[&str] = &["engine/stockfish/stockfish-macos-universal"];
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    const CANDIDATES: &[&str] = &["engine/stockfish/stockfish-linux-x86-64-universal"];
    CANDIDATES
}

/// UCI score, side-to-move perspective as the engine reports it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Score {
    Cp { cp: i32 },
    Mate { mate: i32 },
}

/// Payload of `engine://update`. Frontend matches on `kind`.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum EngineEvent {
    #[serde(rename_all = "camelCase")]
    Status { gen: u64, status: String },
    #[serde(rename_all = "camelCase")]
    Info {
        gen: u64,
        depth: u32,
        multipv: u32,
        score: Score,
        nodes: u64,
        millis: u64,
        pv: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    Bestmove {
        gen: u64,
        bestmove: Option<String>,
        ponder: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Error { gen: u64, message: String },
}

#[derive(Debug, PartialEq)]
pub struct InfoLine {
    pub depth: u32,
    pub multipv: u32,
    pub score: Score,
    pub nodes: u64,
    pub millis: u64,
    pub pv: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum ParsedLine {
    UciOk,
    ReadyOk,
    Id {
        kind: String,
        value: String,
    },
    Info(InfoLine),
    InfoString(String),
    Bestmove {
        bestmove: Option<String>,
        ponder: Option<String>,
    },
}

/// Parse one stdout line. Returns None for anything uninteresting
/// (option dumps, info lines without a score, unknown noise).
pub fn parse_line(line: &str) -> Option<ParsedLine> {
    let line = line.trim_end();
    if line == "uciok" {
        return Some(ParsedLine::UciOk);
    }
    if line == "readyok" {
        return Some(ParsedLine::ReadyOk);
    }
    if let Some(rest) = line.strip_prefix("id ") {
        if let Some((kind, value)) = rest.split_once(' ') {
            if !value.trim().is_empty() {
                return Some(ParsedLine::Id {
                    kind: kind.to_string(),
                    value: value.trim().to_string(),
                });
            }
        }
    }
    if let Some(rest) = line.strip_prefix("info string ") {
        return Some(ParsedLine::InfoString(rest.to_string()));
    }
    if let Some(rest) = line.strip_prefix("info ") {
        return parse_info(rest);
    }
    if let Some(rest) = line.strip_prefix("bestmove ") {
        let mut tokens = rest.split_whitespace();
        let first = tokens.next().unwrap_or("");
        let bestmove = if first == "(none)" {
            None
        } else {
            Some(first.to_string())
        };
        let ponder = if tokens.next() == Some("ponder") {
            tokens.next().map(|s| s.to_string())
        } else {
            None
        };
        return Some(ParsedLine::Bestmove { bestmove, ponder });
    }
    None
}

fn parse_info(rest: &str) -> Option<ParsedLine> {
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    let mut depth = None;
    let mut multipv = 1u32;
    let mut nodes = 0u64;
    let mut millis = 0u64;
    let mut score = None;
    let mut pv: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "depth" if i + 1 < tokens.len() => {
                depth = tokens[i + 1].parse().ok();
                i += 2;
            }
            "multipv" if i + 1 < tokens.len() => {
                multipv = tokens[i + 1].parse().unwrap_or(1);
                i += 2;
            }
            "nodes" if i + 1 < tokens.len() => {
                nodes = tokens[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "time" if i + 1 < tokens.len() => {
                millis = tokens[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "score" if i + 2 < tokens.len() => {
                let kind = tokens[i + 1];
                let value: i32 = tokens[i + 2].parse().ok()?;
                score = match kind {
                    "cp" => Some(Score::Cp { cp: value }),
                    "mate" => Some(Score::Mate { mate: value }),
                    _ => None,
                };
                i += 3;
                // skip an optional lowerbound/upperbound token
                if i < tokens.len() && (tokens[i] == "lowerbound" || tokens[i] == "upperbound") {
                    i += 1;
                }
            }
            "pv" => {
                pv = tokens[i + 1..].iter().map(|s| s.to_string()).collect();
                break;
            }
            _ => i += 1,
        }
    }
    Some(ParsedLine::Info(InfoLine {
        depth: depth?,
        multipv,
        score: score?,
        nodes,
        millis,
        pv,
    }))
}

/// Locate the Stockfish binary.
///
/// Search order:
/// 1. `KNIGHTMARE_STOCKFISH` — explicit override, always wins.
/// 2. Next to the running executable (packaged layout) and in Tauri's
///    resource directory beside it.
/// 3. The repository checkout the binary was built from (dev layout).
///
/// The first candidate that exists wins; when nothing exists the first
/// candidate's path is returned anyway so the spawn error names a real
/// location instead of an empty path.
#[allow(dead_code)]
pub fn resolve_engine_path() -> PathBuf {
    resolve_engine_path_from(None)
}

/// Same as [`resolve_engine_path`], but also consults the running bundle's
/// resource directory (only reachable with an app handle).
pub fn resolve_engine_path_from(app: Option<&AppHandle>) -> PathBuf {
    if let Ok(p) = std::env::var("KNIGHTMARE_STOCKFISH") {
        if !p.trim().is_empty() {
            return PathBuf::from(p);
        }
    }
    let repo_root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
    let mut fallback: Option<PathBuf> = None;
    for rel in engine_bin_candidates() {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                // Packaged layout: the bundle copies the engine next to the
                // executable, and/or under the `resources` subdirectory.
                let beside = dir.join(rel);
                if beside.exists() {
                    return beside;
                }
                let in_resources = dir.join("resources").join(rel);
                if in_resources.exists() {
                    return in_resources;
                }
            }
        }
        if let Some(app) = app {
            if let Ok(dir) = app.path().resource_dir() {
                let in_resources = dir.join(rel);
                if in_resources.exists() {
                    return in_resources;
                }
            }
        }
        // Dev layout: the checkout this binary was compiled in.
        let in_repo = repo_root.join(rel);
        if in_repo.exists() {
            return in_repo;
        }
        if fallback.is_none() {
            fallback = Some(in_repo);
        }
    }
    fallback.unwrap_or_else(|| repo_root.join("engine").join("stockfish").join("stockfish"))
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineRuntimeIdentity {
    pub path: String,
    pub name: Option<String>,
    pub author: Option<String>,
    pub path_matches: bool,
}

#[derive(Clone, Debug, Default)]
struct IdentityState {
    name: Option<String>,
    author: Option<String>,
}

struct Inner {
    child: Option<Child>,
    stdin: Option<ChildStdin>,
    new_game_sent: bool,
}

impl Drop for Inner {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

pub struct EngineShared {
    inner: Mutex<Inner>,
    gen: AtomicU64,
    searching: AtomicBool,
    search_ended: Mutex<bool>,
    search_ended_cv: Condvar,
    emit_lock: Mutex<()>,
    identity: Mutex<IdentityState>,
    identity_ready: Mutex<bool>,
    identity_cv: Condvar,
    /// Bumped on every respawn so a previous child's reader can tell that its
    /// EOF must not touch the newer process.
    spawn_epoch: AtomicU64,
}

impl EngineShared {
    fn write(&self, cmd: &str) -> Result<(), String> {
        let mut inner = self.inner.lock().unwrap();
        let stdin = inner.stdin.as_mut().ok_or("engine is not running")?;
        writeln!(stdin, "{cmd}").map_err(|e| format!("engine write failed: {e}"))?;
        stdin
            .flush()
            .map_err(|e| format!("engine write failed: {e}"))?;
        // Env-gated E2E instrumentation: when KNIGHTMARE_ENGINE_LOG points at a
        // path, every UCI command is appended there so tests can prove that
        // setoption/go actually reached the engine.
        if let Ok(log_path) = std::env::var("KNIGHTMARE_ENGINE_LOG") {
            if !log_path.is_empty() {
                if let Ok(mut f) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&log_path)
                {
                    let _ = writeln!(f, "{cmd}");
                }
            }
        }
        Ok(())
    }

    fn wait_identity(&self, timeout: Duration) -> Result<(), String> {
        let mut ready = self.identity_ready.lock().unwrap();
        let deadline = Instant::now() + timeout;
        while !*ready {
            let now = Instant::now();
            if now >= deadline {
                return Err("engine did not report its UCI identity in time".into());
            }
            let (guard, result) = self
                .identity_cv
                .wait_timeout(ready, deadline - now)
                .map_err(|_| "engine identity lock poisoned".to_string())?;
            ready = guard;
            if result.timed_out() && !*ready {
                return Err("engine did not report its UCI identity in time".into());
            }
        }
        Ok(())
    }

    fn ensure_spawned(app: &AppHandle, shared: &Arc<EngineShared>) -> Result<(), String> {
        {
            let mut inner = shared.inner.lock().unwrap();
            // `child.is_some()` is not enough: a crashed engine sits here until its
            // reader reaps it, and we must not write to that corpse.
            let exited = match inner.child.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                None => false,
            };
            if inner.child.is_some() && !exited {
                return Ok(()); // running (or status unknown — don't disturb it)
            }
            inner.child = None;
            inner.stdin = None;
        }
        let path = resolve_engine_path_from(Some(app));
        let mut child = Command::new(&path)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .map_err(|e| {
        format!(
          "failed to spawn Stockfish at {} ({e}); set the exec bit (`chmod +x`) or point KNIGHTMARE_STOCKFISH at the binary",
          path.display()
        )
      })?;
        let stdout = child.stdout.take().expect("piped stdout");
        let stdin = child.stdin.take().expect("piped stdin");
        let mut stderr = child.stderr.take().expect("piped stderr");
        // Drain diagnostics so the pipe never blocks the engine.
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        });
        let epoch = {
            let mut inner = shared.inner.lock().unwrap();
            inner.child = Some(child);
            inner.stdin = Some(stdin);
            inner.new_game_sent = false;
            *shared.identity.lock().unwrap() = IdentityState::default();
            *shared.identity_ready.lock().unwrap() = false;
            shared.spawn_epoch.fetch_add(1, Ordering::SeqCst) + 1
        };
        let reader_shared = Arc::clone(shared);
        let reader_app = app.clone();
        std::thread::spawn(move || reader_loop(reader_app, reader_shared, stdout, epoch));
        shared.write("uci")?;
        let gen = shared.gen.load(Ordering::SeqCst);
        let _ = app.emit(
            ENGINE_EVENT,
            &EngineEvent::Status {
                gen,
                status: "starting".into(),
            },
        );
        Ok(())
    }

    fn wait_search_end(&self) {
        let (lock, cv) = (&self.search_ended, &self.search_ended_cv);
        let mut ended = lock.lock().unwrap();
        let deadline = Instant::now() + STOP_WAIT;
        while !*ended {
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let (guard, result) = cv.wait_timeout(ended, deadline - now).unwrap();
            ended = guard;
            if result.timed_out() && !*ended {
                break;
            }
        }
        *ended = false; // reset for the next wait
        self.searching.store(false, Ordering::SeqCst);
    }

    fn stop_search(&self) {
        if self.searching.swap(false, Ordering::SeqCst) {
            let _ = self.write("stop");
            self.wait_search_end();
        }
    }

    pub fn quit_now(&self) {
        self.stop_search();
        let _ = self.write("quit");
        let deadline = Instant::now() + QUIT_WAIT;
        let mut inner = self.inner.lock().unwrap();
        if let Some(mut child) = inner.child.take() {
            inner.stdin = None;
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) if Instant::now() < deadline => {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    _ => {
                        let _ = child.kill();
                        let _ = child.wait();
                        break;
                    }
                }
            }
        }
    }
}

fn reader_loop(app: AppHandle, shared: Arc<EngineShared>, stdout: ChildStdout, epoch: u64) {
    let reader = BufReader::new(stdout);
    let mut last_emit = Instant::now()
        .checked_sub(EMIT_INTERVAL)
        .unwrap_or_else(Instant::now);
    // Info lines accrued inside the current throttle window, flushed as one
    // batch. This must be a Vec, not an Option: Stockfish emits its MultiPV
    // lines in quick succession, and dropping all-but-the-last of each window
    // made secondary lines (and whole PV indices) vanish from the UI.
    let pending: Arc<Mutex<Vec<EngineEvent>>> = Arc::new(Mutex::new(Vec::new()));
    let flusher_running = Arc::new(AtomicBool::new(false));

    for line in reader.lines() {
        let Ok(line) = line else { break };
        match parse_line(&line) {
            Some(ParsedLine::UciOk) => {
                *shared.identity_ready.lock().unwrap() = true;
                shared.identity_cv.notify_all();
                let gen = shared.gen.load(Ordering::SeqCst);
                let _ = app.emit(
                    ENGINE_EVENT,
                    &EngineEvent::Status {
                        gen,
                        status: "ready".into(),
                    },
                );
            }
            Some(ParsedLine::Id { kind, value }) => {
                let mut identity = shared.identity.lock().unwrap();
                match kind.as_str() {
                    "name" => identity.name = Some(value),
                    "author" => identity.author = Some(value),
                    _ => {}
                }
            }
            Some(ParsedLine::Bestmove { bestmove, ponder }) => {
                {
                    let (lock, cv) = (&shared.search_ended, &shared.search_ended_cv);
                    *lock.lock().unwrap() = true;
                    cv.notify_all();
                }
                shared.searching.store(false, Ordering::SeqCst);
                // Flush throttled evals (in arrival order) before announcing the end
                // of the search, so the final MultiPV batch is never lost.
                {
                    let batch: Vec<EngineEvent> = std::mem::take(&mut *pending.lock().unwrap());
                    for ev in batch {
                        let _ = app.emit(ENGINE_EVENT, &ev);
                    }
                }
                last_emit = Instant::now();
                let gen = shared.gen.load(Ordering::SeqCst);
                let _ = app.emit(
                    ENGINE_EVENT,
                    &EngineEvent::Bestmove {
                        gen,
                        bestmove,
                        ponder,
                    },
                );
            }
            Some(ParsedLine::Info(info)) => {
                let gen = shared.gen.load(Ordering::SeqCst);
                let ev = EngineEvent::Info {
                    gen,
                    depth: info.depth,
                    multipv: info.multipv,
                    score: info.score,
                    nodes: info.nodes,
                    millis: info.millis,
                    pv: info.pv,
                };
                let _guard = shared.emit_lock.lock().unwrap();
                let elapsed = last_emit.elapsed();
                if elapsed >= EMIT_INTERVAL {
                    let _ = app.emit(ENGINE_EVENT, &ev);
                    last_emit = Instant::now();
                    pending.lock().unwrap().clear();
                } else {
                    // Accumulate the whole window; a flusher wakes after the remainder
                    // and emits every line, so no MultiPV index is ever dropped.
                    pending.lock().unwrap().push(ev);
                    if !flusher_running.swap(true, Ordering::SeqCst) {
                        let flush_app = app.clone();
                        let flush_shared = Arc::clone(&shared);
                        let flush_pending = Arc::clone(&pending);
                        let flush_running = Arc::clone(&flusher_running);
                        std::thread::spawn(move || {
                            std::thread::sleep(EMIT_INTERVAL);
                            let _guard = flush_shared.emit_lock.lock().unwrap();
                            let batch: Vec<EngineEvent> =
                                std::mem::take(&mut *flush_pending.lock().unwrap());
                            for ev in batch {
                                let _ = flush_app.emit(ENGINE_EVENT, &ev);
                            }
                            flush_running.store(false, Ordering::SeqCst);
                        });
                    }
                }
            }
            Some(ParsedLine::InfoString(text)) => {
                if text.to_lowercase().contains("error") {
                    let gen = shared.gen.load(Ordering::SeqCst);
                    let _ = app.emit(ENGINE_EVENT, &EngineEvent::Error { gen, message: text });
                }
            }
            _ => {}
        }
    }

    // EOF: the process is gone. Reap it and report failure only if we still
    // believed it alive (a deliberate quit takes the child first, so this is a
    // no-op) — and only if no respawn has replaced our child in the meantime.
    let died = {
        let mut inner = shared.inner.lock().unwrap();
        if shared.spawn_epoch.load(Ordering::SeqCst) != epoch {
            false
        } else {
            let died = inner.child.is_some();
            if let Some(mut child) = inner.child.take() {
                inner.stdin = None;
                let _ = child.wait();
            }
            died
        }
    };
    if died {
        let gen = shared.gen.load(Ordering::SeqCst);
        let _ = app.emit(
            ENGINE_EVENT,
            &EngineEvent::Error {
                gen,
                message: "engine process exited unexpectedly".into(),
            },
        );
        let _ = app.emit(
            ENGINE_EVENT,
            &EngineEvent::Status {
                gen,
                status: "failed".into(),
            },
        );
    }
}

#[derive(Default)]
pub struct EngineState {
    pub shared: Mutex<Option<Arc<EngineShared>>>,
}

impl EngineState {
    fn get_or_create(&self, app: &AppHandle) -> Result<Arc<EngineShared>, String> {
        let mut slot = self.shared.lock().unwrap();
        if let Some(existing) = slot.as_ref() {
            // The slot outlives the process: a page-teardown quit (or a crash the
            // reader reaped) leaves it child-less. Every caller wants a live engine,
            // so re-ensure while still holding the slot — which serializes us
            // against a concurrent `quit_now`.
            let shared = Arc::clone(existing);
            EngineShared::ensure_spawned(app, &shared)?;
            return Ok(shared);
        }
        let shared = Arc::new(EngineShared {
            inner: Mutex::new(Inner {
                child: None,
                stdin: None,
                new_game_sent: false,
            }),
            gen: AtomicU64::new(0),
            searching: AtomicBool::new(false),
            search_ended: Mutex::new(false),
            search_ended_cv: Condvar::new(),
            emit_lock: Mutex::new(()),
            identity: Mutex::new(IdentityState::default()),
            identity_ready: Mutex::new(false),
            identity_cv: Condvar::new(),
            spawn_epoch: AtomicU64::new(0),
        });
        EngineShared::ensure_spawned(app, &shared)?;
        *slot = Some(Arc::clone(&shared));
        Ok(shared)
    }

    pub fn quit_now(&self) {
        let slot = self.shared.lock().unwrap();
        if let Some(shared) = slot.as_ref() {
            shared.quit_now();
        }
    }
}

/// MultiPV is a Stockfish option with minimum 1; a presentation count of 0
/// means "render nothing", not "compute nothing" (the eval gauge still needs
/// at least one line). The frontend already sends max(lines, arrows, 1), but
/// the backend clamps too — it is the last gate before the engine.
pub fn effective_multipv(requested: u32) -> u32 {
    requested.clamp(1, 5)
}

/// `go movetime N` for a positive limit, plain `go` (infinite) otherwise —
/// `None` from the frontend (`movetimeMs: null` when the user picked
/// Infinite) and `Some(0)` both map to infinite.
pub fn go_command(movetime_ms: Option<u64>) -> String {
    match movetime_ms {
        Some(ms) if ms > 0 => format!("go movetime {ms}"),
        _ => "go".to_string(),
    }
}

/// `go` limits for batch analysis. Depth takes precedence over nodes, which
/// takes precedence over movetime, matching the Milestone 4 policy acceptance
/// order. A non-positive limit is ignored.
pub fn go_command_limits(
    movetime_ms: Option<u64>,
    depth: Option<u32>,
    nodes: Option<u64>,
) -> String {
    if let Some(depth) = depth.filter(|depth| *depth > 0) {
        return format!("go depth {depth}");
    }
    if let Some(nodes) = nodes.filter(|nodes| *nodes > 0) {
        return format!("go nodes {nodes}");
    }
    go_command(movetime_ms)
}

/// Threads is bounded to the UI's slider range (the slider itself tops out
/// at the machine's logical processor count).
pub fn effective_threads(requested: u32) -> u32 {
    requested.clamp(1, 1024)
}

/// Hash is bounded to the UI's power-of-two interval range (MB). The
/// RAM-based safe cap is a frontend slider policy; this is the hard floor
/// and ceiling at the engine boundary.
pub fn effective_hash(requested: u32) -> u32 {
    requested.clamp(16, 2048)
}

#[derive(Clone, Serialize)]
pub struct SystemInfo {
    /// Logical processors (hyperthreads included) — what Stockfish wants.
    pub logical_cpus: usize,
    /// Total system RAM in MB, from /proc/meminfo (WSL reports the VM's
    /// allocation, which is the right number for a cap inside WSL).
    pub total_ram_mb: u64,
}

/// Total RAM in MB from /proc/meminfo; None when unreadable/unparsable
/// (non-Linux). Callers fall back to a permissive default.
pub fn read_total_ram_mb() -> Option<u64> {
    let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = meminfo.lines().find(|l| l.starts_with("MemTotal:"))?;
    let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb / 1024)
}

/// Hardware facts for the settings sliders (threads max, hash safe cap).
#[tauri::command]
pub fn system_info() -> SystemInfo {
    SystemInfo {
        logical_cpus: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2),
        total_ram_mb: read_total_ram_mb().unwrap_or(8192),
    }
}

/// Analyse `fen`. Lazily spawns the engine, applies options, and starts a
/// `movetime` (or infinite, when `movetime_ms` is None) search.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn engine_analyse(
    app: AppHandle,
    state: EngineHandle,
    gen: u64,
    fen: String,
    multipv: u32,
    movetime_ms: Option<u64>,
    depth: Option<u32>,
    nodes: Option<u64>,
    threads: u32,
    hash_mb: u32,
) -> Result<(), String> {
    let shared = state.get_or_create(&app)?;
    let start = |shared: &Arc<EngineShared>| -> Result<(), String> {
        // Stop the old search while its lines still carry the old gen: storing
        // the new gen first would let the dying search's final info/bestmove
        // lines leak into the new search's stream (wrong scores / premature
        // ready). The frontend has already bumped its own gen, so anything
        // emitted during the stop wait is dropped as stale.
        shared.stop_search();
        shared.gen.store(gen, Ordering::SeqCst);
        let multipv = effective_multipv(multipv);
        let threads = effective_threads(threads);
        let hash_mb = effective_hash(hash_mb);
        shared.write(&format!("setoption name Threads value {threads}"))?;
        shared.write(&format!("setoption name Hash value {hash_mb}"))?;
        shared.write(&format!("setoption name MultiPV value {multipv}"))?;
        let need_new_game = !shared.inner.lock().unwrap().new_game_sent;
        if need_new_game {
            shared.write("ucinewgame")?;
            shared.inner.lock().unwrap().new_game_sent = true;
        }
        shared.write(&format!("position fen {fen}"))?;
        shared.write(&go_command_limits(movetime_ms, depth, nodes))?;
        shared.searching.store(true, Ordering::SeqCst);
        {
            let (lock, _cv) = (&shared.search_ended, &shared.search_ended_cv);
            *lock.lock().unwrap() = false;
        }
        Ok(())
    };
    match start(&shared) {
        Ok(()) => Ok(()),
        Err(e) if e.contains("engine is not running") => {
            // A page-teardown quit landed between our spawn check and the first
            // write; re-acquire through get_or_create (respawn) and try once more.
            let shared = state.get_or_create(&app)?;
            start(&shared)
        }
        Err(e) => Err(e),
    }
}

/// Stop any running search (no-op when idle).
#[tauri::command]
pub fn engine_stop(state: EngineHandle, gen: u64) -> Result<(), String> {
    let slot = state.shared.lock().unwrap();
    let Some(shared) = slot.as_ref() else {
        return Ok(());
    };
    // Same ordering as engine_analyse: finish the stop under the old gen so
    // the search's dying lines are dropped as stale, then publish the new gen.
    shared.stop_search();
    shared.gen.store(gen, Ordering::SeqCst);
    Ok(())
}

/// Graceful shutdown; a later analyse respawns the engine.
#[tauri::command]
pub fn engine_quit(state: EngineHandle) -> Result<(), String> {
    state.quit_now();
    Ok(())
}

/// Facts reported by the currently configured UCI engine. The engine process
/// is shared with live analysis; this command only waits for the existing
/// `uci` handshake and never starts a replacement engine.
#[tauri::command]
pub fn engine_identity(
    app: AppHandle,
    state: EngineHandle,
    expected_path: Option<String>,
) -> Result<EngineRuntimeIdentity, String> {
    let shared = state.get_or_create(&app)?;
    shared.wait_identity(Duration::from_secs(3))?;
    let path = resolve_engine_path_from(Some(&app));
    let path_matches = match expected_path.as_deref() {
        Some(expected) if !expected.trim().is_empty() => paths_match(Path::new(expected), &path),
        _ => true,
    };
    let identity = shared.identity.lock().unwrap().clone();
    Ok(EngineRuntimeIdentity {
        path: path.display().to_string(),
        name: identity.name,
        author: identity.author,
        path_matches,
    })
}

fn paths_match(a: &Path, b: &Path) -> bool {
    match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_verified_info_lines() {
        let line = "info depth 10 seldepth 19 multipv 1 score cp 22 nodes 36561 nps 1218700 hashfull 10 tbhits 0 time 30 pv g1f3 b8c6 b1c3 g8f6 f1b5 f8b4 c3d5 f6d5 e4d5 c6d4 f3d4 e5d4 e1g1";
        assert_eq!(
            parse_line(line),
            Some(ParsedLine::Info(InfoLine {
                depth: 10,
                multipv: 1,
                score: Score::Cp { cp: 22 },
                nodes: 36561,
                millis: 30,
                pv: "g1f3 b8c6 b1c3 g8f6 f1b5 f8b4 c3d5 f6d5 e4d5 c6d4 f3d4 e5d4 e1g1"
                    .split_whitespace()
                    .map(String::from)
                    .collect(),
            }))
        );
    }

    #[test]
    fn parses_negative_mate_and_bounds() {
        let line = "info depth 7 multipv 2 score mate -3 upperbound nodes 9671 time 7 pv e2e4 e7e5";
        assert_eq!(
            parse_line(line),
            Some(ParsedLine::Info(InfoLine {
                depth: 7,
                multipv: 2,
                score: Score::Mate { mate: -3 },
                nodes: 9671,
                millis: 7,
                pv: vec!["e2e4".into(), "e7e5".into()],
            }))
        );
    }

    #[test]
    fn skips_scoreless_info_and_defaults_multipv() {
        // currmove lines carry no score and must be dropped entirely
        assert_eq!(
            parse_line("info depth 5 seldepth 8 currmove e2e4 currmovenumber 1"),
            None
        );
        assert_eq!(
            parse_line("info depth 4 score cp 13 nodes 100 time 1 pv e2e4"),
            Some(ParsedLine::Info(InfoLine {
                depth: 4,
                multipv: 1,
                score: Score::Cp { cp: 13 },
                nodes: 100,
                millis: 1,
                pv: vec!["e2e4".into()],
            }))
        );
    }

    #[test]
    fn parses_bestmove_with_and_without_ponder_and_none() {
        assert_eq!(
            parse_line("bestmove g1f3 ponder b8c6"),
            Some(ParsedLine::Bestmove {
                bestmove: Some("g1f3".into()),
                ponder: Some("b8c6".into()),
            })
        );
        assert_eq!(
            parse_line("bestmove (none)"),
            Some(ParsedLine::Bestmove {
                bestmove: None,
                ponder: None,
            })
        );
    }

    #[test]
    fn recognizes_handshake_and_info_string() {
        assert_eq!(parse_line("uciok"), Some(ParsedLine::UciOk));
        assert_eq!(parse_line("readyok"), Some(ParsedLine::ReadyOk));
        assert_eq!(
            parse_line("info string Available processors: 0-15"),
            Some(ParsedLine::InfoString("Available processors: 0-15".into()))
        );
        assert_eq!(
            parse_line("id name Stockfish 19"),
            Some(ParsedLine::Id {
                kind: "name".into(),
                value: "Stockfish 19".into(),
            })
        );
        assert_eq!(
            parse_line("id author the Stockfish developers"),
            Some(ParsedLine::Id {
                kind: "author".into(),
                value: "the Stockfish developers".into(),
            })
        );
    }

    #[test]
    fn resolves_dev_path() {
        let path = resolve_engine_path();
        let text = path.to_string_lossy().to_string();
        assert!(
            text.contains("stockfish"),
            "unexpected engine path: {path:?}"
        );
        #[cfg(target_os = "windows")]
        assert!(
            text.ends_with(".exe"),
            "windows engine path must be an executable: {path:?}"
        );
    }

    #[test]
    fn effective_multipv_clamps_to_1_to_5() {
        assert_eq!(effective_multipv(0), 1);
        assert_eq!(effective_multipv(3), 3);
        assert_eq!(effective_multipv(99), 5);
    }

    #[test]
    fn go_command_maps_movetime_to_correct_go() {
        assert_eq!(go_command(None), "go");
        assert_eq!(go_command(Some(0)), "go");
        assert_eq!(go_command(Some(2000)), "go movetime 2000");
    }

    #[test]
    fn go_command_limits_prefer_depth_then_nodes_then_movetime() {
        assert_eq!(go_command_limits(None, None, None), "go");
        assert_eq!(
            go_command_limits(Some(2000), None, None),
            "go movetime 2000"
        );
        assert_eq!(go_command_limits(Some(2000), Some(20), None), "go depth 20");
        assert_eq!(
            go_command_limits(None, None, Some(500000)),
            "go nodes 500000"
        );
        assert_eq!(
            go_command_limits(Some(2000), Some(0), None),
            "go movetime 2000"
        );
    }

    #[test]
    fn effective_threads_and_hash_clamp_to_ui_ranges() {
        assert_eq!(effective_threads(0), 1);
        assert_eq!(effective_threads(16), 16);
        assert_eq!(effective_threads(4096), 1024);
        assert_eq!(effective_hash(4), 16);
        assert_eq!(effective_hash(256), 256);
        assert_eq!(effective_hash(4096), 2048);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn system_info_reports_real_hardware() {
        let info = system_info();
        assert!(
            info.logical_cpus >= 1,
            "logical_cpus: {}",
            info.logical_cpus
        );
        assert!(
            info.total_ram_mb >= 16,
            "total_ram_mb: {}",
            info.total_ram_mb
        );
    }
}

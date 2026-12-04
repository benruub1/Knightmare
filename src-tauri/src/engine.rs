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
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::handle::EngineHandle;

pub const ENGINE_EVENT: &str = "engine://update";

/// Throttle for `info` batches, matching lila's 125 ms emit throttle.
const EMIT_INTERVAL: Duration = Duration::from_millis(125);
/// How long a stop/new-search waits for the engine's `bestmove` before proceeding.
const STOP_WAIT: Duration = Duration::from_millis(500);
/// How long `quit` waits for a clean exit before killing.
const QUIT_WAIT: Duration = Duration::from_millis(1000);
/// How long a hard restart gives a wedged process to exit after its stdin is
/// closed, before sending SIGKILL. A healthy engine exits almost immediately;
/// a hung one must not hold the UI hostage.
const RESTART_WAIT: Duration = Duration::from_millis(400);
/// How long a standalone identification probe waits for `uciok` before it
/// gives up. An engine that cannot complete the handshake is reported as an
/// error; it is never left running.
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
/// How long the probe lets a cooperative engine exit after `quit` before it
/// sends a hard kill.
const PROBE_EXIT_WAIT: Duration = Duration::from_millis(500);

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
        /// The exact position the search that emitted this line was sent.
        #[serde(skip_serializing_if = "Option::is_none")]
        fen: Option<String>,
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
        #[serde(skip_serializing_if = "Option::is_none")]
        fen: Option<String>,
        bestmove: Option<String>,
        ponder: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        gen: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        fen: Option<String>,
        message: String,
    },
}

/// Identity of the search that produced an output line. Events are stamped
/// from this token, never from the generation that happens to be current when
/// the line is read — otherwise a dying search's buffered output is relabelled
/// as belonging to the new position.
#[derive(Clone, Debug)]
struct SearchToken {
    gen: u64,
    fen: String,
    epoch: u64,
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

/// Locate the configured UCI engine executable.
///
/// Search order:
/// 1. `KNIGHTMARE_STOCKFISH` — explicit override, always wins.
/// 2. Next to the running executable (legacy bundled layout) and in Tauri's
///    resource directory beside it.
/// 3. The repository checkout the binary was built from (debug builds only;
///    release binaries must not embed the build machine's paths).
///
/// No engine is shipped with the installer. When nothing is configured the
/// first candidate's path is returned anyway so the spawn error names a real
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
    #[cfg_attr(not(debug_assertions), allow(unused_mut))]
    let mut fallback: Option<PathBuf> = None;
    for rel in engine_bin_candidates() {
        if let Ok(exe) = std::env::current_exe() {
            if let Some(dir) = exe.parent() {
                // Packaged layout: the engine may sit next to the executable,
                // and/or under the `resources` subdirectory.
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
        // Dev layout: the checkout this binary was compiled in. Never compile
        // this absolute path into a release binary.
        #[cfg(debug_assertions)]
        {
            let in_repo = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                .join("..")
                .join(rel);
            if in_repo.exists() {
                return in_repo;
            }
            if fallback.is_none() {
                fallback = Some(in_repo);
            }
        }
    }
    // Release builds ship no engine. Fall back to a plain name so the OS can
    // resolve a user-supplied `stockfish` on PATH; otherwise the spawn error
    // below explains that no engine is configured.
    fallback.unwrap_or_else(|| PathBuf::from("stockfish"))
}

/// Identification reported by a standalone UCI probe.
///
/// `version` is extracted from the trailing version-like token of `id name`
/// (for example `Stockfish 19`, `Lc0 v0.31.1`, `Komodo Dragon 3.3`). When the
/// name carries no such token the version is `None`; callers must represent
/// that as explicitly unknown rather than inventing a number.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProbe {
    pub name: Option<String>,
    pub version: Option<String>,
    pub author: Option<String>,
}

/// An example of a complete absolute executable path for this platform.
///
/// The picker returns paths in the host platform's native form. These examples
/// make the error messages concrete without ever rewriting a user's input.
pub(crate) fn absolute_path_example() -> &'static str {
    if cfg!(windows) {
        r"C:\Engines\Stockfish\stockfish.exe"
    } else if cfg!(target_os = "macos") {
        "/Users/user/engines/stockfish/stockfish"
    } else {
        "/home/user/engines/stockfish/stockfish"
    }
}

/// Does this look like a Windows absolute path (drive letter or UNC)?
///
/// Only used to explain an error on a non-Windows host; it never changes the
/// path or makes a foreign path valid.
fn looks_like_windows_absolute(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    let drive = bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    drive || raw.starts_with(r"\\")
}

/// Explain why a path is not a complete absolute path on this host.
pub(crate) fn absolute_path_error(raw: &str) -> String {
    if !cfg!(windows) && looks_like_windows_absolute(raw) {
        format!(
            "'{raw}' looks like a Windows path, but this build runs on {}. Enter the complete path as seen by this system, for example {}.",
            std::env::consts::OS,
            absolute_path_example()
        )
    } else {
        format!(
            "engine executable path must be a complete absolute path. Enter the full path as seen by this system, for example {}. Received '{raw}'.",
            absolute_path_example()
        )
    }
}

/// Validate an engine executable path before it is spawned.
///
/// The path is treated as untrusted input: it must be absolute, free of
/// control characters, an existing regular file, and executable on Unix.
/// Nothing here builds a shell command; the path is passed directly as the
/// process program argument. The text is used exactly as given: path
/// separators are never rewritten.
pub fn validate_engine_path(raw: &str) -> Result<PathBuf, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("engine executable path is required".into());
    }
    if trimmed.chars().any(char::is_control) {
        return Err("engine executable path must not contain control characters".into());
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(absolute_path_error(trimmed));
    }
    let metadata = std::fs::metadata(&path)
        .map_err(|_| format!("engine executable not found: {}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!("engine path is not a file: {}", path.display()));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return Err(format!("engine file is not executable: {}", path.display()));
        }
    }
    Ok(path)
}

/// Extract a version from a UCI `id name` value.
///
/// Only a trailing token made solely of digits and dots is considered a
/// version. A single leading `v`/`V` before a digit is accepted (`v0.31.1`).
/// This deliberately avoids treating digits embedded in a name (`Lc0`) as a
/// version.
pub fn detect_version(name: &str) -> Option<String> {
    for raw in name.split_whitespace().rev() {
        let token = raw
            .trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '.' && c != 'v' && c != 'V');
        let candidate = match token.strip_prefix(['v', 'V']) {
            Some(rest) if rest.chars().next().is_some_and(|c| c.is_ascii_digit()) => rest,
            _ => token,
        };
        if candidate.is_empty()
            || candidate.starts_with('.')
            || candidate.ends_with('.')
            || candidate.contains("..")
            || !candidate.chars().any(|c| c.is_ascii_digit())
            || !candidate.chars().all(|c| c.is_ascii_digit() || c == '.')
        {
            continue;
        }
        return Some(candidate.to_string());
    }
    None
}

/// Start a short-lived process, complete the UCI handshake, and report the
/// identity lines. The process is always stopped before returning: a timeout
/// or malformed engine cannot leave an orphan behind.
pub fn probe_engine(raw_path: &str) -> Result<EngineProbe, String> {
    probe_engine_with_timeout(raw_path, PROBE_TIMEOUT)
}

fn probe_engine_with_timeout(raw_path: &str, timeout: Duration) -> Result<EngineProbe, String> {
    let path = validate_engine_path(raw_path)?;
    let mut child = Command::new(&path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|error| format!("failed to start engine at {} ({error})", path.display()))?;
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("engine stdout is unavailable".into());
        }
    };
    let mut stdin = match child.stdin.take() {
        Some(stdin) => stdin,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("engine stdin is unavailable".into());
        }
    };

    // A process that exits immediately can make even the first write fail.
    // That is a handshake failure, not a reason to leave cleanup behind.
    let write_error = writeln!(stdin, "uci").and_then(|_| stdin.flush()).err();

    let (tx, rx) = mpsc::channel::<String>();
    let reader = std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if tx.send(line).is_err() {
                break;
            }
        }
    });

    let deadline = Instant::now() + timeout;
    let mut probe = EngineProbe::default();
    let mut saw_uciok = false;
    if write_error.is_none() {
        loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                break;
            }
            match rx.recv_timeout(remaining) {
                Ok(line) => match parse_line(&line) {
                    Some(ParsedLine::Id { kind, value }) => match kind.as_str() {
                        "name" => {
                            probe.version = detect_version(&value);
                            probe.name = Some(value);
                        }
                        "author" => probe.author = Some(value),
                        _ => {}
                    },
                    Some(ParsedLine::UciOk) => {
                        saw_uciok = true;
                        break;
                    }
                    _ => {}
                },
                Err(_) => break,
            }
        }
    }

    // Always stop the probe process, whether the handshake succeeded, timed
    // out, or the reader hit an error. `quit` is the graceful path; a bounded
    // wait plus `kill` guarantees no orphan survives a wedged engine.
    let _ = writeln!(stdin, "quit");
    let _ = stdin.flush();
    drop(stdin);
    let exit_deadline = Instant::now() + PROBE_EXIT_WAIT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < exit_deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break;
            }
        }
    }
    // The reader owns stdout; after the process exits it reaches EOF. Detach
    // rather than joining so a misbehaving engine that leaked the pipe cannot
    // block the caller indefinitely.
    drop(reader);

    if !saw_uciok {
        return match write_error {
            Some(error) => Err(format!(
                "engine at {} did not complete the UCI handshake (write failed: {error})",
                path.display()
            )),
            None => Err(format!(
                "engine at {} did not complete the UCI handshake",
                path.display()
            )),
        };
    }
    Ok(probe)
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
    /// Serializes whole analyse/stop/quit sequences so two IPC calls can never
    /// interleave their UCI writes.
    command_lock: Mutex<()>,
    /// The authoritative search whose output is currently being emitted.
    active: Mutex<Option<SearchToken>>,
    identity: Mutex<IdentityState>,
    identity_ready: Mutex<bool>,
    identity_cv: Condvar,
    /// `uciok` is only half the handshake; `isready`/`readyok` completes it.
    handshake_ready: Mutex<bool>,
    handshake_cv: Condvar,
    /// Bumped on every respawn so a previous child's reader can tell that its
    /// EOF must not touch the newer process.
    spawn_epoch: AtomicU64,
    /// Selected configured-engine executable. `None` keeps the legacy
    /// `KNIGHTMARE_STOCKFISH` / bundled lookup order intact.
    selected_path: Mutex<Option<PathBuf>>,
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

    /// Wait for the full `uci` → `uciok` → `isready` → `readyok` handshake.
    /// The search commands must never reach a half-initialised process.
    fn wait_ready(&self, timeout: Duration) -> Result<(), String> {
        let mut ready = self.handshake_ready.lock().unwrap();
        let deadline = Instant::now() + timeout;
        while !*ready {
            let now = Instant::now();
            if now >= deadline {
                return Err("engine did not become ready in time".into());
            }
            let (guard, result) = self
                .handshake_cv
                .wait_timeout(ready, deadline - now)
                .map_err(|_| "engine readiness lock poisoned".to_string())?;
            ready = guard;
            if result.timed_out() && !*ready {
                return Err("engine did not become ready in time".into());
            }
        }
        Ok(())
    }

    fn active_token(&self) -> Option<SearchToken> {
        self.active.lock().unwrap().clone()
    }

    /// Reject malformed FENs before they can inject extra UCI commands.
    fn validate_fen(fen: &str) -> Result<(), String> {
        if fen.is_empty() || fen.chars().any(|c| c.is_control()) {
            return Err("invalid FEN sent to the engine".into());
        }
        let fields: Vec<&str> = fen.split_whitespace().collect();
        if !(2..=6).contains(&fields.len()) || !fields[0].contains('/') {
            return Err("invalid FEN sent to the engine".into());
        }
        Ok(())
    }

    /// Cheap, env-gated diagnostic trace. Off by default so normal searches
    /// do not pay for string formatting or disk I/O.
    fn debug(message: &str) {
        if let Ok(path) = std::env::var("KNIGHTMARE_ENGINE_LOG") {
            if !path.is_empty() {
                if let Ok(mut file) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(&path)
                {
                    let _ = writeln!(file, "# {message}");
                }
            }
        }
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
        let selected = shared.selected_path.lock().unwrap().clone();
        let path = selected.unwrap_or_else(|| resolve_engine_path_from(Some(app)));
        let mut child = Command::new(&path)
      .stdin(Stdio::piped())
      .stdout(Stdio::piped())
      .stderr(Stdio::piped())
      .spawn()
      .map_err(|e| match e.kind() {
          std::io::ErrorKind::NotFound => format!(
              "no chess engine is configured (no executable at {}); set KNIGHTMARE_STOCKFISH to a UCI engine executable",
              path.display()
          ),
          _ => format!(
              "failed to start the chess engine at {} ({e}); check that the file exists and is executable",
              path.display()
          ),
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
            *shared.handshake_ready.lock().unwrap() = false;
            *shared.active.lock().unwrap() = None;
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
        // The flag is reset explicitly when the *next* search starts. Leaving
        // it set here would let a late `bestmove` from the old search satisfy
        // the new search's wait.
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

    /// Hard-stop the child regardless of whether it is responding.
    ///
    /// Bumping the spawn epoch before taking the handles makes the old
    /// reader's EOF a no-op: it must not report a failure, and it must never
    /// reap the replacement process. Closing stdin is the graceful path; a
    /// bounded wait followed by `kill` covers a wedged engine.
    fn shutdown_process(&self, grace: Duration) {
        self.spawn_epoch.fetch_add(1, Ordering::SeqCst);
        self.searching.store(false, Ordering::SeqCst);
        // A later search resets this flag before `go`; setting it now stops a
        // concurrent `stop_search` from waiting for a bestmove that will never
        // come from the dying process.
        *self.search_ended.lock().unwrap() = true;
        *self.active.lock().unwrap() = None;
        let (child, stdin) = {
            let mut inner = self.inner.lock().unwrap();
            inner.new_game_sent = false;
            (inner.child.take(), inner.stdin.take())
        };
        // Dropping the pipe closes stdin; Stockfish's input thread sees EOF and
        // exits. The explicit handles are already detached from the shared
        // state, so no other command can write into the dying process.
        drop(stdin);
        let Some(mut child) = child else { return };
        let deadline = Instant::now() + grace;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            }
        }
    }

    /// Send options, the position and `go` for a search that will be tagged
    /// with `gen`. The caller must hold `command_lock`, must have completed the
    /// UCI handshake, and must have verified `gen >= self.gen`.
    #[allow(clippy::too_many_arguments)]
    fn start_search(
        &self,
        gen: u64,
        fen: &str,
        multipv: u32,
        movetime_ms: Option<u64>,
        depth: Option<u32>,
        nodes: Option<u64>,
        threads: u32,
        hash_mb: u32,
    ) -> Result<(), String> {
        // Finish the previous search under its own token first. wait_search_end
        // only returns after its bestmove has been read and emitted, so no old
        // line can be mislabelled with the new search's identity.
        self.stop_search();
        self.gen.store(gen, Ordering::SeqCst);
        let epoch = self.spawn_epoch.load(Ordering::SeqCst);
        EngineShared::debug(&format!(">> analyse gen={gen} fen={fen} epoch={epoch}"));

        let multipv = effective_multipv(multipv);
        let threads = effective_threads(threads);
        let hash_mb = effective_hash(hash_mb);
        self.write(&format!("setoption name Threads value {threads}"))?;
        self.write(&format!("setoption name Hash value {hash_mb}"))?;
        self.write(&format!("setoption name MultiPV value {multipv}"))?;
        let need_new_game = !self.inner.lock().unwrap().new_game_sent;
        if need_new_game {
            // Clear before writing: a fast `readyok` must not be overwritten.
            {
                let mut ready = self.handshake_ready.lock().unwrap();
                *ready = false;
            }
            self.write("ucinewgame")?;
            self.write("isready")?;
            // ucinewgame is a position reset; wait for the explicit sync before
            // the new position goes out.
            self.wait_ready(Duration::from_secs(5))?;
            self.inner.lock().unwrap().new_game_sent = true;
        }
        self.write(&format!("position fen {fen}"))?;

        // Install the token and reset the end flag BEFORE `go`: a fast
        // bestmove must not be overwritten by these writes.
        *self.active.lock().unwrap() = Some(SearchToken {
            gen,
            fen: fen.to_string(),
            epoch,
        });
        *self.search_ended.lock().unwrap() = false;
        self.searching.store(true, Ordering::SeqCst);
        self.write(&go_command_limits(movetime_ms, depth, nodes))?;
        Ok(())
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
        // A replaced process must not keep feeding events to the UI. Once a
        // restart bumps the epoch, everything this reader has left is stale,
        // even if the pipe still has buffered lines; stop reading it.
        if shared.spawn_epoch.load(Ordering::SeqCst) != epoch {
            EngineShared::debug("<< reader superseded by a restart; dropping remaining output");
            break;
        }
        let Ok(line) = line else { break };
        match parse_line(&line) {
            Some(ParsedLine::UciOk) => {
                let mut identity_ready = shared.identity_ready.lock().unwrap();
                let first = !*identity_ready;
                *identity_ready = true;
                shared.identity_cv.notify_all();
                drop(identity_ready);
                if first {
                    EngineShared::debug("<< uciok -> isready");
                    let _ = shared.write("isready");
                }
            }
            Some(ParsedLine::ReadyOk) => {
                EngineShared::debug("<< readyok");
                *shared.handshake_ready.lock().unwrap() = true;
                shared.handshake_cv.notify_all();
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
                let token = shared.active_token();
                let gen = token
                    .as_ref()
                    .map(|t| t.gen)
                    .unwrap_or_else(|| shared.gen.load(Ordering::SeqCst));
                EngineShared::debug(&format!(
                    "<< bestmove gen={gen} move={:?} epoch={:?}",
                    bestmove,
                    token.as_ref().map(|t| t.epoch)
                ));
                *shared.active.lock().unwrap() = None;
                let _ = app.emit(
                    ENGINE_EVENT,
                    &EngineEvent::Bestmove {
                        gen,
                        fen: token.map(|t| t.fen),
                        bestmove,
                        ponder,
                    },
                );
            }
            Some(ParsedLine::Info(info)) => {
                let token = shared.active_token();
                let gen = token
                    .as_ref()
                    .map(|t| t.gen)
                    .unwrap_or_else(|| shared.gen.load(Ordering::SeqCst));
                let ev = EngineEvent::Info {
                    gen,
                    fen: token.map(|t| t.fen),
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
                        let flush_epoch = epoch;
                        std::thread::spawn(move || {
                            std::thread::sleep(EMIT_INTERVAL);
                            let _guard = flush_shared.emit_lock.lock().unwrap();
                            // The process that produced these lines may have been
                            // replaced while the flusher slept. Never emit its
                            // output under the new process's identity.
                            if flush_shared.spawn_epoch.load(Ordering::SeqCst) != flush_epoch {
                                flush_pending.lock().unwrap().clear();
                                flush_running.store(false, Ordering::SeqCst);
                                return;
                            }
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
                    let token = shared.active_token();
                    let gen = token
                        .as_ref()
                        .map(|t| t.gen)
                        .unwrap_or_else(|| shared.gen.load(Ordering::SeqCst));
                    EngineShared::debug(&format!("<< error gen={gen}: {text}"));
                    let _ = app.emit(
                        ENGINE_EVENT,
                        &EngineEvent::Error {
                            gen,
                            fen: token.map(|t| t.fen),
                            message: text,
                        },
                    );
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
        let token = shared.active_token();
        let gen = token
            .as_ref()
            .map(|t| t.gen)
            .unwrap_or_else(|| shared.gen.load(Ordering::SeqCst));
        EngineShared::debug(&format!("engine process exited, gen={gen}, epoch={epoch}"));
        let _ = app.emit(
            ENGINE_EVENT,
            &EngineEvent::Error {
                gen,
                fen: token.map(|t| t.fen),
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
    /// The user-selected configured engine, if any. Static (built-in)
    /// selections clear this so the environment/bundled lookup still applies.
    selected_path: Mutex<Option<PathBuf>>,
}

impl EngineState {
    fn get_or_create(&self, app: &AppHandle) -> Result<Arc<EngineShared>, String> {
        let mut slot = self.shared.lock().unwrap();
        let selected = self.selected_path.lock().unwrap().clone();
        if let Some(existing) = slot.as_ref() {
            // The slot outlives the process: a page-teardown quit (or a crash the
            // reader reaped) leaves it child-less. Every caller wants a live engine,
            // so re-ensure while still holding the slot — which serializes us
            // against a concurrent `quit_now`.
            let shared = Arc::clone(existing);
            *shared.selected_path.lock().unwrap() = selected;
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
            command_lock: Mutex::new(()),
            active: Mutex::new(None),
            identity: Mutex::new(IdentityState::default()),
            identity_ready: Mutex::new(false),
            identity_cv: Condvar::new(),
            handshake_ready: Mutex::new(false),
            handshake_cv: Condvar::new(),
            spawn_epoch: AtomicU64::new(0),
            selected_path: Mutex::new(selected),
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

    /// Switch the configured engine path. Any running process is shut down so
    /// the next search cannot silently keep using the previous executable.
    pub fn set_selected_path(&self, path: Option<PathBuf>) {
        let slot = self.shared.lock().unwrap();
        *self.selected_path.lock().unwrap() = path.clone();
        if let Some(shared) = slot.as_ref() {
            *shared.selected_path.lock().unwrap() = path;
            shared.shutdown_process(RESTART_WAIT);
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
    EngineShared::validate_fen(&fen)?;
    let shared = state.get_or_create(&app)?;
    let _command = shared.command_lock.lock().unwrap();
    // Only genuinely stale commands are rejected. Equal generations are valid
    // because a batch analysis reuses one generation for every position it
    // searches; `beginExternalSearch` now allocates that generation at the top
    // of the sequence so it can never be behind live analysis.
    let latest = shared.gen.load(Ordering::SeqCst);
    if gen < latest {
        EngineShared::debug(&format!(
            "<< reject stale analyse gen={gen} latest={latest}"
        ));
        return Err(format!(
            "stale engine command: analyse gen={gen} is older than {latest}"
        ));
    }
    // A full UCI handshake must finish before any setoption/position/go.
    shared
        .wait_ready(Duration::from_secs(5))
        .map_err(|error| format!("analyse stage=handshake: {error}"))?;

    let search = |shared: &Arc<EngineShared>| -> Result<(), String> {
        shared.start_search(
            gen,
            &fen,
            multipv,
            movetime_ms,
            depth,
            nodes,
            threads,
            hash_mb,
        )
    };
    match search(&shared) {
        Ok(()) => Ok(()),
        Err(error) if error.contains("engine is not running") => {
            // The child disappeared between the readiness check and the first
            // write. Replace it completely instead of writing into a corpse.
            restart_engine(&app, &shared)?;
            search(&shared).map_err(|error| format!("analyse stage=search: {error}"))
        }
        Err(error) => Err(format!("analyse stage=search: {error}")),
    }
}

/// Stop any running search (no-op when idle). A stop whose generation is
/// already behind the newest search must not kill that newer search.
#[tauri::command]
pub fn engine_stop(state: EngineHandle, gen: u64) -> Result<(), String> {
    let slot = state.shared.lock().unwrap();
    let Some(shared) = slot.as_ref() else {
        return Ok(());
    };
    let _command = shared.command_lock.lock().unwrap();
    let previous = shared.gen.load(Ordering::SeqCst);
    if gen < previous {
        EngineShared::debug(&format!("<< ignore stale stop gen={gen} latest={previous}"));
        return Ok(());
    }
    // Finish the old search before publishing a newer generation. Its lines
    // stay tagged with the old search token while it winds down.
    shared.stop_search();
    shared.gen.store(gen, Ordering::SeqCst);
    EngineShared::debug(&format!(">> stop gen={gen} (current={previous})"));
    Ok(())
}

/// Fully replace the engine process, then start a search on the same position.
///
/// This is the recovery primitive the frontend needs: `stop` only asks the
/// current process to finish, which cannot help when the process itself is
/// wedged. Restart closes the old streams, force-kills if necessary, spawns a
/// fresh child, completes the UCI handshake, re-applies the search options and
/// only then sends `position` + `go`. Every failure is tagged with the stage
/// that failed so the original error is preserved.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub fn engine_restart(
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
    EngineShared::validate_fen(&fen)?;
    let shared = state.get_or_create(&app)?;
    let _command = shared.command_lock.lock().unwrap();
    let latest = shared.gen.load(Ordering::SeqCst);
    if gen < latest {
        EngineShared::debug(&format!(
            "<< reject stale restart gen={gen} latest={latest}"
        ));
        return Err(format!(
            "stale engine command: restart gen={gen} is older than {latest}"
        ));
    }
    shared.gen.store(gen, Ordering::SeqCst);
    restart_engine(&app, &shared)?;
    shared
        .start_search(
            gen,
            &fen,
            multipv,
            movetime_ms,
            depth,
            nodes,
            threads,
            hash_mb,
        )
        .map_err(|error| format!("restart stage=search: {error}"))
}

/// Tear the child down and bring a fresh one up. The caller must hold
/// `command_lock`; this function deliberately does no generation handling so
/// the command entry points own that policy.
fn restart_engine(app: &AppHandle, shared: &Arc<EngineShared>) -> Result<(), String> {
    EngineShared::debug(">> restart: shutting down old process");
    shared.shutdown_process(RESTART_WAIT);
    EngineShared::debug(">> restart: spawning fresh process");
    EngineShared::ensure_spawned(app, shared)
        .map_err(|error| format!("restart stage=spawn: {error}"))?;
    shared
        .wait_ready(Duration::from_secs(5))
        .map_err(|error| format!("restart stage=handshake: {error}"))
}

/// Graceful shutdown; a later analyse respawns the engine.
#[tauri::command]
pub fn engine_quit(state: EngineHandle) -> Result<(), String> {
    state.quit_now();
    Ok(())
}

/// Select a configured engine executable for subsequent searches. Passing
/// `None` clears the selection and restores the environment/bundled lookup.
/// A path is validated before it is stored; the running process is shut down
/// so the next search respawns against the new executable.
#[tauri::command]
pub fn engine_select_path(state: EngineHandle, path: Option<String>) -> Result<(), String> {
    let selected = match path {
        Some(raw) if !raw.trim().is_empty() => Some(validate_engine_path(&raw)?),
        _ => None,
    };
    state.set_selected_path(selected);
    Ok(())
}

/// Open the native executable picker and return the selected path unchanged.
///
/// This is shared by the Tauri command and the browser bridge. The dialog
/// plugin's blocking API hops to the main thread and waits, so it must be
/// called from a worker thread (the async command runtime or a web connection
/// thread), never from the Tauri main thread.
pub fn browse_engine_executable(app: &AppHandle) -> Result<Option<String>, String> {
    let dialog = app
        .dialog()
        .file()
        .set_title("Select a UCI engine executable");
    // Windows executables carry extensions; Linux and macOS engines usually
    // have none, so filtering there would hide the files users need to pick.
    #[cfg(windows)]
    let dialog = dialog
        .add_filter("Executables", &["exe", "com", "bat", "cmd"])
        .add_filter("All files", &["*"]);
    let Some(file) = dialog.blocking_pick_file() else {
        return Ok(None);
    };
    let path = file
        .into_path()
        .map_err(|error| format!("could not read the selected file path: {error}"))?;
    let text = path
        .to_str()
        .ok_or_else(|| "the selected path is not valid UTF-8".to_string())?;
    Ok(Some(text.to_string()))
}

/// Open the system file picker for a UCI engine executable.
///
/// Both the desktop IPC transport and the browser HTTP bridge call this, so
/// Browse behaves the same in either front end. `None` means the user
/// cancelled; an error means the picker could not be opened.
#[tauri::command]
pub async fn engine_browse(app: AppHandle) -> Result<Option<String>, String> {
    browse_engine_executable(&app)
}

/// Probe an executable without touching the shared analysis process. This is
/// the explicit Test action: it validates the path, performs the UCI
/// handshake, and reports the engine's own identification.
#[tauri::command]
pub fn engine_probe(path: String) -> Result<EngineProbe, String> {
    probe_engine(&path)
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
    let selected = shared.selected_path.lock().unwrap().clone();
    let path = selected.unwrap_or_else(|| resolve_engine_path_from(Some(&app)));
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
    fn detects_trailing_version_tokens_without_inventing_one() {
        assert_eq!(detect_version("Stockfish 19"), Some("19".into()));
        assert_eq!(detect_version("Stockfish 16.1"), Some("16.1".into()));
        assert_eq!(detect_version("Lc0 v0.31.1"), Some("0.31.1".into()));
        assert_eq!(detect_version("Komodo Dragon 3.3"), Some("3.3".into()));
        assert_eq!(detect_version("Stockfish dev"), None);
        assert_eq!(detect_version("Lc0"), None);
        assert_eq!(detect_version("Engine vNext"), None);
    }

    #[cfg(unix)]
    #[test]
    fn validates_absolute_existing_executable_paths() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "knightmare-engine-probe-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, "not executable").unwrap();
        let missing = dir.join("missing-engine");

        assert!(validate_engine_path("relative/engine")
            .unwrap_err()
            .contains("absolute"));
        assert!(validate_engine_path(&missing.display().to_string())
            .unwrap_err()
            .contains("not found"));
        assert!(validate_engine_path(&plain.display().to_string())
            .unwrap_err()
            .contains("not executable"));
        assert!(validate_engine_path(&dir.display().to_string())
            .unwrap_err()
            .contains("not a file"));

        let executable = dir.join("engine");
        std::fs::write(&executable, "#!/bin/sh\nexit 0\n").unwrap();
        std::fs::set_permissions(&executable, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            validate_engine_path(&executable.display().to_string()).unwrap(),
            executable
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relative_path_errors_name_a_complete_absolute_example() {
        let error = validate_engine_path("stockfish").unwrap_err();
        assert!(
            error.contains("complete absolute path"),
            "unexpected error: {error}"
        );
        assert!(
            error.contains(absolute_path_example()),
            "unexpected error: {error}"
        );
        assert!(error.contains("stockfish"), "unexpected error: {error}");
    }

    #[cfg(not(windows))]
    #[test]
    fn windows_paths_are_explained_on_other_hosts() {
        let raw = r"C:\Engines\Stockfish\stockfish.exe";
        let error = validate_engine_path(raw).unwrap_err();
        assert!(error.contains("Windows path"), "unexpected error: {error}");
        assert!(
            error.contains(std::env::consts::OS),
            "unexpected error: {error}"
        );
        assert!(
            error.contains(absolute_path_example()),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn recognises_windows_absolute_path_forms() {
        assert!(looks_like_windows_absolute(
            r"C:\Engines\Stockfish\stockfish.exe"
        ));
        assert!(looks_like_windows_absolute(
            r"D:/Engines/Stockfish/stockfish.exe"
        ));
        assert!(looks_like_windows_absolute(r"\\server\share\stockfish.exe"));
        assert!(!looks_like_windows_absolute("stockfish.exe"));
        assert!(!looks_like_windows_absolute(
            "/home/user/engines/stockfish/stockfish"
        ));
        assert!(!looks_like_windows_absolute(r"C:stockfish.exe"));
    }

    #[cfg(unix)]
    #[test]
    fn probe_reads_identification_and_cleans_up() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "knightmare-engine-probe-id-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let engine = dir.join("engine");
        std::fs::write(
            &engine,
            "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    uci) echo 'id name TestFish 2.4'; echo 'id author Test Author'; echo uciok ;;\n    quit) exit 0 ;;\n  esac\ndone\n",
        )
        .unwrap();
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o755)).unwrap();

        let probe = probe_engine(&engine.display().to_string()).unwrap();
        assert_eq!(probe.name.as_deref(), Some("TestFish 2.4"));
        assert_eq!(probe.version.as_deref(), Some("2.4"));
        assert_eq!(probe.author.as_deref(), Some("Test Author"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn probe_reports_a_process_that_cannot_handshake() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "knightmare-engine-probe-fail-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let engine = dir.join("engine");
        std::fs::write(&engine, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o755)).unwrap();

        let error = probe_engine(&engine.display().to_string()).unwrap_err();
        assert!(error.contains("UCI handshake"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn probe_times_out_and_stops_an_unresponsive_engine() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "knightmare-engine-probe-timeout-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let engine = dir.join("engine");
        std::fs::write(
            &engine,
            "#!/bin/sh\nwhile IFS= read -r line; do\n  case \"$line\" in\n    uci) sleep 5 ;;\n    quit) exit 0 ;;\n  esac\ndone\n",
        )
        .unwrap();
        std::fs::set_permissions(&engine, std::fs::Permissions::from_mode(0o755)).unwrap();

        let started = Instant::now();
        let error =
            probe_engine_with_timeout(&engine.display().to_string(), Duration::from_millis(100))
                .unwrap_err();
        assert!(error.contains("UCI handshake"), "{error}");
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "the probe must not wait for the engine's own sleep"
        );
        let _ = std::fs::remove_dir_all(&dir);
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

// Local Stockfish (UCI) process manager.
//
// One long-lived child process owns the engine; the frontend drives it through
// the three commands below and receives every engine line as a throttled
// `engine://update` event tagged with a generation number. The generation is
// the single stale-result authority: the frontend bumps it on every position
// change / stop / quit, and any event whose gen is no longer current must be
// dropped (the frontend also drops, belt and braces).

pub mod configuration;
pub mod uci;

use std::collections::{BTreeMap, VecDeque};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_dialog::DialogExt;

use crate::engine::configuration::apply::{
    changed_restart_options, validate_actions, validate_values, ConfigureOptionsInput,
    ConfigureOptionsResult, RejectedOption,
};
use crate::engine::configuration::discovery::{DiscoveredOptions, EngineOptionsSnapshot};
use crate::engine::configuration::models::{UciOption, UciOptionKind};
use crate::engine::uci::commands::{go_command_limits, setoption, setoption_button};
use crate::engine::uci::parser::{parse_line, ParsedLine, Score};
use crate::handle::{DbHandle, EngineHandle};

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
/// gives up. A cold first launch of a large universal engine can be slowed
/// down substantially by antivirus scanning, so the bound is generous; an
/// engine that exits early is detected immediately instead of waiting it out.
const PROBE_TIMEOUT: Duration = Duration::from_secs(15);
/// How long the probe lets a cooperative engine exit after `quit` before it
/// sends a hard kill.
const PROBE_EXIT_WAIT: Duration = Duration::from_millis(500);
/// How long the initial `uci` → `uciok` → `isready` → `readyok` handshake may
/// take after a spawn. The very first launch of a large engine on Windows can
/// be delayed by antivirus scanning, so this is longer than the per-command
/// synchronisation waits.
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
/// Upper bound on retained stderr lines used to explain a process failure.
const STDERR_TAIL_LINES: usize = 20;

/// Returned when the engine did not acknowledge `stop`; the only safe recovery
/// is a fresh process, because a late `bestmove` from the old search could
/// otherwise be attributed to the next one.
const DESYNC_ERROR: &str = "engine did not acknowledge stop; a restart is required";

/// Windows creation flag that prevents a console window from being allocated
/// for a console-subsystem child (Stockfish). It is ignored on other systems.
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Build a command for a helper/engine executable without allocating a
/// console window for it.
///
/// On Windows a GUI-subsystem application has no console. Starting a console
/// executable without `CREATE_NO_WINDOW` makes Windows allocate a new console
/// window for it, which is the CMD window users see. The flag suppresses that
/// window while leaving stdin/stdout/stderr redirection intact. Every child
/// process (engine, PowerShell/RAM probe, GPU probes) goes through here.
/// Linux and macOS need no special handling.
fn windowless_command<S: AsRef<std::ffi::OsStr>>(program: S) -> Command {
    #[allow(unused_mut)]
    let mut command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
}

/// Build the command used to start an engine.
fn engine_command(path: &Path) -> Command {
    windowless_command(path)
}

/// Milliseconds since the Unix epoch, used to order diagnostic lines.
fn timestamp_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Is opt-in engine logging enabled?
///
/// `KNIGHTMARE_ENGINE_LOG` names a file that receives every diagnostic line.
/// `KNIGHTMARE_ENGINE_DEBUG=1` also mirrors the same lines to stderr (useful
/// when the app is launched from a terminal). Neither is set in normal use.
fn debug_enabled() -> bool {
    std::env::var("KNIGHTMARE_ENGINE_LOG").is_ok_and(|path| !path.is_empty())
        || std::env::var("KNIGHTMARE_ENGINE_DEBUG").is_ok_and(|value| value == "1")
}

/// Append one timestamped diagnostic line without ever blocking the engine.
fn engine_log(message: &str) {
    if !debug_enabled() {
        return;
    }
    let line = format!("[{}] {message}", timestamp_ms());
    if let Ok(path) = std::env::var("KNIGHTMARE_ENGINE_LOG") {
        if !path.is_empty() {
            if let Ok(mut file) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
            {
                let _ = writeln!(file, "{line}");
            }
        }
    }
    if std::env::var("KNIGHTMARE_ENGINE_DEBUG").is_ok_and(|value| value == "1") {
        eprintln!("[engine] {line}");
    }
}

/// A UI event sink. Keeping this abstract lets the process manager be tested
/// with a mock UCI engine without constructing a Tauri runtime.
type EventSink = Arc<dyn Fn(EngineEvent) + Send + Sync>;

fn app_event_sink(app: &AppHandle) -> EventSink {
    let app = app.clone();
    Arc::new(move |event| {
        let _ = app.emit(ENGINE_EVENT, &event);
    })
}

#[allow(dead_code)]
fn noop_event_sink() -> EventSink {
    Arc::new(|_| {})
}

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
    /// Opt-in developer trace. Only emitted when the frontend has enabled
    /// engine debugging, so normal operation never pays for or displays it.
    #[serde(rename_all = "camelCase")]
    Diagnostic {
        gen: u64,
        timestamp_ms: u64,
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
    /// Every option the engine announced during the handshake, in order.
    pub options: Vec<UciOption>,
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
    let mut command = engine_command(&path);
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("failed to start engine at {} ({error})", path.display()))?;
    let pid = child.id();
    engine_log(&format!("probe: spawned pid={pid} path={}", path.display()));
    let stdout = match child.stdout.take() {
        Some(stdout) => stdout,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("engine stdout is unavailable".into());
        }
    };
    let stderr = match child.stderr.take() {
        Some(stderr) => stderr,
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Err("engine stderr is unavailable".into());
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

    // Start both readers before sending `uci`: an engine that writes output
    // immediately must never fill a pipe while the probe is still setting up.
    let (line_tx, line_rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if line_tx.send(line).is_err() {
                break;
            }
        }
    });
    let (err_tx, err_rx) = mpsc::channel::<String>();
    std::thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            if err_tx.send(line).is_err() {
                break;
            }
        }
    });

    let started = Instant::now();
    // A process that exits immediately can make even the first write fail.
    // That is a handshake failure, not a reason to leave cleanup behind.
    let write_error = writeln!(stdin, "uci").and_then(|_| stdin.flush()).err();
    engine_log(&format!(
        "probe: handshake start pid={pid} timeout_ms={}",
        timeout.as_millis()
    ));

    let deadline = started + timeout;
    let mut probe = EngineProbe::default();
    let mut saw_uciok = false;
    let mut early_exit: Option<ExitStatus> = None;
    let mut stderr_lines: VecDeque<String> = VecDeque::new();

    if write_error.is_none() {
        loop {
            // Drain stderr continuously so a chatty engine cannot block on a
            // full pipe, and so a failure message can include its last lines.
            while let Ok(line) = err_rx.try_recv() {
                push_bounded(&mut stderr_lines, line);
            }
            // Detect an early exit immediately instead of waiting for the
            // whole startup timeout.
            match child.try_wait() {
                Ok(Some(status)) => {
                    early_exit = Some(status);
                    break;
                }
                Ok(None) => {}
                Err(_) => {}
            }
            let now = Instant::now();
            if now >= deadline {
                break;
            }
            let slice = (deadline - now).min(Duration::from_millis(50));
            match line_rx.recv_timeout(slice) {
                Ok(line) => match parse_line(&line) {
                    Some(ParsedLine::Option(option)) => probe.options.push(option),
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
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    // stdout closed, which normally means the process is
                    // exiting. Give it a short bounded moment to report its
                    // status so the failure names an exit instead of a
                    // misleading zero-millisecond timeout.
                    let settle = Instant::now() + Duration::from_millis(250);
                    while Instant::now() < settle {
                        match child.try_wait() {
                            Ok(Some(status)) => {
                                early_exit = Some(status);
                                break;
                            }
                            Ok(None) => std::thread::sleep(Duration::from_millis(10)),
                            Err(_) => break,
                        }
                    }
                    break;
                }
            }
        }
    }

    // Collect whatever stderr arrived while the handshake was in progress.
    while let Ok(line) = err_rx.try_recv() {
        push_bounded(&mut stderr_lines, line);
    }
    let elapsed = started.elapsed();
    let stderr_suffix = format_stderr(&stderr_lines);

    // Always stop the probe process, whether the handshake succeeded, timed
    // out, or the reader hit an error. `quit` is the graceful path; a bounded
    // wait plus `kill` guarantees no orphan survives a wedged engine.
    let _ = writeln!(stdin, "quit");
    let _ = stdin.flush();
    drop(stdin);
    let exit_deadline = Instant::now() + PROBE_EXIT_WAIT;
    let mut exit_status = early_exit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                exit_status = Some(status);
                break;
            }
            Ok(None) if Instant::now() < exit_deadline => {
                std::thread::sleep(Duration::from_millis(10));
            }
            _ => {
                let _ = child.kill();
                if let Ok(status) = child.wait() {
                    exit_status = Some(status);
                }
                break;
            }
        }
    }
    engine_log(&format!(
        "probe: stopped pid={pid} exit={exit_status:?} elapsed_ms={} uciok={saw_uciok}",
        elapsed.as_millis()
    ));

    if !saw_uciok {
        return Err(probe_failure_message(
            &path,
            pid,
            elapsed,
            write_error,
            early_exit,
            &stderr_suffix,
        ));
    }
    engine_log(&format!(
        "probe: handshake complete pid={pid} name={:?} version={:?}",
        probe.name, probe.version
    ));
    Ok(probe)
}

fn push_bounded(lines: &mut VecDeque<String>, line: String) {
    if line.trim().is_empty() {
        return;
    }
    lines.push_back(line);
    while lines.len() > STDERR_TAIL_LINES {
        lines.pop_front();
    }
}

fn format_stderr(lines: &VecDeque<String>) -> String {
    if lines.is_empty() {
        return String::new();
    }
    let joined = lines
        .iter()
        .map(|line| line.trim())
        .collect::<Vec<_>>()
        .join(" | ");
    format!("; stderr: {joined}")
}

fn probe_failure_message(
    path: &Path,
    pid: u32,
    elapsed: Duration,
    write_error: Option<std::io::Error>,
    exit_status: Option<ExitStatus>,
    stderr_suffix: &str,
) -> String {
    if let Some(error) = write_error {
        return format!(
            "engine at {} did not complete the UCI handshake (the UCI command could not be written after {} ms: {error}){stderr_suffix}",
            path.display(),
            elapsed.as_millis()
        );
    }
    if let Some(status) = exit_status {
        return format!(
            "engine at {} exited before completing the UCI handshake (pid {pid}, {status}, after {} ms){stderr_suffix}",
            path.display(),
            elapsed.as_millis()
        );
    }
    format!(
        "engine at {} did not complete the UCI handshake within {} ms (pid {pid}){stderr_suffix}",
        path.display(),
        elapsed.as_millis()
    )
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
    search_ended: Mutex<bool>,
    search_ended_cv: Condvar,
    emit_lock: Mutex<()>,
    /// Serializes whole analyse/stop/quit sequences so two IPC calls can never
    /// interleave their UCI writes.
    command_lock: Mutex<()>,
    /// Serializes process creation and destruction. Without this, two callers
    /// that both observe a dead child can each spawn one, and the loser is
    /// dropped without ever being killed.
    lifecycle: Mutex<()>,
    /// The authoritative search whose output is currently being emitted.
    active: Mutex<Option<SearchToken>>,
    /// Options announced by the current process's `uci` handshake. Cleared on
    /// every spawn: the set can change with backend, network, or engine build.
    options: Mutex<DiscoveredOptions>,
    /// Explicit user values for the selected engine (the saved preferences).
    /// Survives respawns so a fresh process reapplies them; cleared when the
    /// selected executable changes.
    desired_options: Mutex<std::collections::BTreeMap<String, String>>,
    /// Values the current process has confirmed via an `isready` sync.
    /// Reset on every spawn — until then this process runs engine defaults.
    active_options: Mutex<std::collections::BTreeMap<String, String>>,
    /// Spawn epoch the last successful apply belonged to, and the desired
    /// snapshot it applied. Together they make re-applying idempotent.
    applied_epoch: AtomicU64,
    applied_snapshot: Mutex<std::collections::BTreeMap<String, String>>,
    /// Set when a `stop` was not acknowledged. The process cannot be reused
    /// safely because its late `bestmove` could be attributed to the next
    /// search; the next analyse restarts it.
    needs_restart: AtomicBool,
    identity: Mutex<IdentityState>,
    identity_ready: Mutex<bool>,
    identity_cv: Condvar,
    /// `uciok` is only half the handshake; `isready`/`readyok` completes it.
    handshake_ready: Mutex<bool>,
    handshake_cv: Condvar,
    /// Bumped on every respawn so a previous child's reader can tell that its
    /// EOF must not touch the newer process.
    spawn_epoch: AtomicU64,
    /// Last lines the engine wrote to stderr, used to explain an exit.
    stderr_tail: Mutex<VecDeque<String>>,
    /// Selected configured-engine executable. `None` keeps the legacy
    /// `KNIGHTMARE_STOCKFISH` / bundled lookup order intact.
    selected_path: Mutex<Option<PathBuf>>,
    /// Where UI events go. Abstracted so the lifecycle can be tested without
    /// a Tauri runtime.
    sink: EventSink,
    /// Mirrors opt-in developer logging to the browser console.
    debug_console: Arc<AtomicBool>,
}

/// Result of asking a running search to stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum StopOutcome {
    /// No search was outstanding.
    Idle,
    /// The engine acknowledged the stop with its `bestmove`.
    Stopped,
    /// No acknowledgement arrived in time; the process is desynchronised.
    TimedOut,
}

impl EngineShared {
    fn write(&self, cmd: &str) -> Result<(), String> {
        {
            let mut inner = self.inner.lock().unwrap();
            let stdin = inner.stdin.as_mut().ok_or("engine is not running")?;
            writeln!(stdin, "{cmd}").map_err(|e| format!("engine write failed: {e}"))?;
            stdin
                .flush()
                .map_err(|e| format!("engine write failed: {e}"))?;
        }
        // Logging happens after the lock is released so a slow log file can
        // never stall the reader or another command.
        self.debug(&format!(">> {cmd}"));
        Ok(())
    }

    /// Write a per-search slider value under the engine's own spelling of
    /// the option (matched by normalized alias), or skip it entirely when
    /// the engine does not announce any alias. Engines ignore unknown
    /// `setoption` names, but writing a wrong name would silently lose the
    /// setting — resolving against discovery avoids that.
    fn write_option_for_aliases(&self, aliases: &[&str], value: &str) -> Result<(), String> {
        let normalize = |name: &str| -> String {
            name.chars()
                .filter(|ch| ch.is_ascii_alphanumeric())
                .map(|ch| ch.to_ascii_lowercase())
                .collect()
        };
        let wanted: Vec<String> = aliases.iter().map(|alias| normalize(alias)).collect();
        let schema = self.options.lock().unwrap().snapshot();
        if let Some(option) = schema
            .iter()
            .find(|option| wanted.iter().any(|alias| alias == &normalize(&option.name)))
        {
            self.write(&setoption(&option.name, value)?)?;
        }
        Ok(())
    }

    /// Write the slider-backed hash/memory value to whichever spelling the
    /// engine announced. Lc0 has no Hash option; its RamLimitMb is the
    /// equivalent and can be zero ("unlimited") or above Stockfish's 2048 MB
    /// range, so it is clamped against its announced engine bounds and total
    /// system RAM instead of the Stockfish Hash ceiling.
    fn write_hash_option(&self, requested: u32) -> Result<(), String> {
        let normalize = |name: &str| -> String {
            name.chars()
                .filter(|ch| ch.is_ascii_alphanumeric())
                .map(|ch| ch.to_ascii_lowercase())
                .collect()
        };
        let classic = ["hash", "hashsize", "hashmb", "transpositiontablesize"]
            .iter()
            .map(|alias| normalize(alias))
            .collect::<Vec<_>>();
        let memory = ["ramlimitmb", "ramlimit"]
            .iter()
            .map(|alias| normalize(alias))
            .collect::<Vec<_>>();
        let schema = self.options.lock().unwrap().snapshot();
        let Some(option) = schema.iter().find(|option| {
            let key = normalize(&option.name);
            classic.iter().chain(memory.iter()).any(|alias| alias == &key)
        }) else {
            return Ok(());
        };
        let is_memory = memory.iter().any(|alias| alias == &normalize(&option.name));
        let value = match &option.kind {
            UciOptionKind::Spin { min, max, .. } => {
                let low = (*min).max(0) as u32;
                let high = (*max).max(0) as u32;
                let base = if is_memory {
                    requested
                } else {
                    effective_hash(requested)
                };
                let mut clamped = base.clamp(low.min(high), high);
                if is_memory {
                    if let Some(ram) = read_total_ram_mb() {
                        let cap = ram.min(u32::MAX as u64) as u32;
                        if cap > 0 {
                            clamped = clamped.min(cap.max(low));
                        }
                    }
                }
                clamped
            }
            _ => requested,
        };
        self.write(&setoption(&option.name, &value.to_string())?)
    }

    fn emit(&self, event: EngineEvent) {
        (self.sink)(event);
    }

    /// Append to the opt-in diagnostic stream and, when the frontend enabled
    /// engine debugging, forward it to the browser console through an event.
    fn debug(&self, message: &str) {
        let console = self.debug_console.load(Ordering::Relaxed);
        if !debug_enabled() && !console {
            return;
        }
        engine_log(message);
        if console {
            self.emit(EngineEvent::Diagnostic {
                gen: self.gen.load(Ordering::SeqCst),
                timestamp_ms: timestamp_ms(),
                message: message.to_string(),
            });
        }
    }

    fn push_stderr(&self, line: String) {
        if line.trim().is_empty() {
            return;
        }
        {
            let mut tail = self.stderr_tail.lock().unwrap();
            tail.push_back(line.clone());
            while tail.len() > STDERR_TAIL_LINES {
                tail.pop_front();
            }
        }
        self.debug(&format!("!! stderr: {line}"));
    }

    fn stderr_suffix(&self) -> String {
        let tail = self.stderr_tail.lock().unwrap();
        format_stderr(&tail)
    }

    /// Is the managed child still alive? Used to fail a handshake wait early
    /// when the process died instead of sleeping until the timeout.
    fn process_alive(&self) -> bool {
        let mut inner = self.inner.lock().unwrap();
        match inner.child.as_mut() {
            Some(child) => !matches!(child.try_wait(), Ok(Some(_))),
            None => false,
        }
    }

    fn wait_identity(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        loop {
            {
                let mut ready = self.identity_ready.lock().unwrap();
                if *ready {
                    return Ok(());
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err(format!(
                        "engine did not report its UCI identity within {} ms",
                        timeout.as_millis()
                    ));
                }
                let slice = (deadline - now).min(Duration::from_millis(100));
                let (guard, _) = self
                    .identity_cv
                    .wait_timeout(ready, slice)
                    .map_err(|_| "engine identity lock poisoned".to_string())?;
                ready = guard;
                if *ready {
                    return Ok(());
                }
            }
            if !self.process_alive() {
                return Err("engine process exited during startup".into());
            }
        }
    }

    /// Wait for the full `uci` → `uciok` → `isready` → `readyok` handshake.
    /// The search commands must never reach a half-initialised process.
    fn wait_ready(&self, timeout: Duration) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        loop {
            {
                let mut ready = self.handshake_ready.lock().unwrap();
                if *ready {
                    return Ok(());
                }
                let now = Instant::now();
                if now >= deadline {
                    return Err(format!(
                        "engine did not become ready within {} ms",
                        timeout.as_millis()
                    ));
                }
                let slice = (deadline - now).min(Duration::from_millis(100));
                let (guard, _) = self
                    .handshake_cv
                    .wait_timeout(ready, slice)
                    .map_err(|_| "engine readiness lock poisoned".to_string())?;
                ready = guard;
                if *ready {
                    return Ok(());
                }
            }
            if !self.process_alive() {
                return Err("engine process exited during startup".into());
            }
        }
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

    fn ensure_spawned(shared: &Arc<EngineShared>, fallback: &Path) -> Result<(), String> {
        // Hold the lifecycle lock across the whole check-and-spawn. Releasing
        // it between the check and the spawn is what allowed two callers to
        // create two processes and drop (orphan) the loser.
        let _lifecycle = shared.lifecycle.lock().unwrap();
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
        EngineShared::spawn_locked(shared, fallback)
    }

    /// Spawn a fresh child. The caller must hold `lifecycle`.
    fn spawn_locked(shared: &Arc<EngineShared>, fallback: &Path) -> Result<(), String> {
        let selected = shared.selected_path.lock().unwrap().clone();
        let path = selected.unwrap_or_else(|| fallback.to_path_buf());
        let mut command = engine_command(&path);
        command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        let mut child = command.spawn().map_err(|e| {
            shared.debug(&format!(
                "!! spawn failed path={} error={e}",
                path.display()
            ));
            match e.kind() {
                std::io::ErrorKind::NotFound => format!(
                    "no chess engine is configured (no executable at {}); set KNIGHTMARE_STOCKFISH to a UCI engine executable",
                    path.display()
                ),
                _ => format!(
                    "failed to start the chess engine at {} ({e}); check that the file exists and is executable",
                    path.display()
                ),
            }
        })?;
        let pid = child.id();
        let stdout = child.stdout.take().expect("piped stdout");
        let stdin = child.stdin.take().expect("piped stdin");
        let stderr = child.stderr.take().expect("piped stderr");

        // Drain stderr continuously so the pipe can never block the engine,
        // retain a short tail for failure messages, and mirror it to the
        // opt-in diagnostic log.
        let stderr_shared = Arc::clone(shared);
        std::thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines() {
                match line {
                    Ok(line) => stderr_shared.push_stderr(line),
                    Err(error) => {
                        stderr_shared.debug(&format!("!! stderr read error: {error}"));
                        break;
                    }
                }
            }
        });

        // Reset per-process state before any reader can observe it.
        {
            let mut inner = shared.inner.lock().unwrap();
            inner.child = Some(child);
            inner.stdin = Some(stdin);
            inner.new_game_sent = false;
        }
        *shared.identity.lock().unwrap() = IdentityState::default();
        shared.options.lock().unwrap().clear();
        // A fresh process runs engine defaults until desired values are
        // re-applied; desired itself survives the respawn on purpose.
        shared.active_options.lock().unwrap().clear();
        shared.applied_snapshot.lock().unwrap().clear();
        shared.applied_epoch.store(0, Ordering::SeqCst);
        *shared.identity_ready.lock().unwrap() = false;
        *shared.handshake_ready.lock().unwrap() = false;
        *shared.active.lock().unwrap() = None;
        *shared.search_ended.lock().unwrap() = true;
        shared.needs_restart.store(false, Ordering::SeqCst);
        shared.stderr_tail.lock().unwrap().clear();

        let epoch = shared.spawn_epoch.fetch_add(1, Ordering::SeqCst) + 1;
        shared.debug(&format!(
            "spawn: pid={pid} epoch={epoch} path={}",
            path.display()
        ));

        let reader_shared = Arc::clone(shared);
        std::thread::spawn(move || reader_loop(reader_shared, stdout, epoch));

        // A failed initial write must not leave a half-started child behind:
        // the next call would otherwise see a live process that never received
        // `uci` and wait for a handshake that can never happen.
        if let Err(error) = shared.write("uci") {
            shared.debug(&format!("spawn: initial uci write failed: {error}"));
            shared.shutdown_locked(RESTART_WAIT);
            return Err(format!("failed to start the UCI handshake: {error}"));
        }
        shared.emit(EngineEvent::Status {
            gen: shared.gen.load(Ordering::SeqCst),
            status: "starting".into(),
        });
        Ok(())
    }

    /// Wait for the current search's `bestmove`. Returns false on timeout.
    fn wait_search_end(&self) -> bool {
        let (lock, cv) = (&self.search_ended, &self.search_ended_cv);
        let mut ended = lock.lock().unwrap();
        let deadline = Instant::now() + STOP_WAIT;
        while !*ended {
            let now = Instant::now();
            if now >= deadline {
                return false;
            }
            let (guard, _) = cv.wait_timeout(ended, deadline - now).unwrap();
            ended = guard;
        }
        true
    }

    /// Stop the active search, if any.
    ///
    /// A stop that is not acknowledged within `STOP_WAIT` leaves the engine
    /// desynchronised: its late `bestmove` could otherwise be emitted under
    /// the next search's token. Such a process is marked for restart instead
    /// of being reused.
    fn stop_search(&self) -> StopOutcome {
        if self.active.lock().unwrap().is_none() {
            return StopOutcome::Idle;
        }
        if let Err(error) = self.write("stop") {
            self.debug(&format!("!! stop write failed: {error}"));
            self.needs_restart.store(true, Ordering::SeqCst);
            return StopOutcome::TimedOut;
        }
        if self.wait_search_end() {
            StopOutcome::Stopped
        } else {
            self.debug("!! stop was not acknowledged; marking the engine for restart");
            self.needs_restart.store(true, Ordering::SeqCst);
            StopOutcome::TimedOut
        }
    }

    pub fn quit_now(&self) {
        // `quit_now` is called with `command_lock` held, so no new search can
        // start while the process is being torn down.
        let _lifecycle = self.lifecycle.lock().unwrap();
        let _ = self.stop_search();
        let _ = self.write("quit");
        self.shutdown_locked(QUIT_WAIT);
    }

    /// Hard-stop the child regardless of whether it is responding.
    fn shutdown_process(&self, grace: Duration) {
        let _lifecycle = self.lifecycle.lock().unwrap();
        self.shutdown_locked(grace);
    }

    /// Replace the child in one lifecycle operation: shut the old process down
    /// and spawn a fresh one without another caller slipping in between.
    fn respawn(shared: &Arc<EngineShared>, fallback: &Path, grace: Duration) -> Result<(), String> {
        let _lifecycle = shared.lifecycle.lock().unwrap();
        shared.shutdown_locked(grace);
        EngineShared::spawn_locked(shared, fallback)
    }

    /// Shut the current child down. The caller must hold `lifecycle`.
    ///
    /// Bumping the spawn epoch before taking the handles makes the old
    /// reader's EOF a no-op: it must not report a failure, and it must never
    /// reap the replacement process. Closing stdin is the graceful path; a
    /// bounded wait followed by `kill` covers a wedged engine.
    fn shutdown_locked(&self, grace: Duration) {
        self.spawn_epoch.fetch_add(1, Ordering::SeqCst);
        self.needs_restart.store(false, Ordering::SeqCst);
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
        let Some(mut child) = child else {
            self.debug("shutdown: no process was running");
            return;
        };
        let pid = child.id();
        let deadline = Instant::now() + grace;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break Some(status),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                _ => {
                    let _ = child.kill();
                    break child.wait().ok();
                }
            }
        };
        self.debug(&format!("shutdown: pid={pid} exit={status:?}"));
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
        // A process whose last stop was not acknowledged is still running the
        // old search. It must be replaced, not reused, or its late `bestmove`
        // could be attributed to this search.
        if self.needs_restart.load(Ordering::SeqCst) {
            self.debug("analyse: engine is marked for restart");
            return Err(DESYNC_ERROR.into());
        }
        // Finish the previous search under its own token first. wait_search_end
        // only returns after its bestmove has been read and emitted, so no old
        // line can be mislabelled with the new search's identity.
        if self.stop_search() == StopOutcome::TimedOut {
            return Err(DESYNC_ERROR.into());
        }
        self.gen.store(gen, Ordering::SeqCst);
        let epoch = self.spawn_epoch.load(Ordering::SeqCst);
        self.debug(&format!("analyse: start gen={gen} epoch={epoch} fen={fen}"));

        let multipv = effective_multipv(multipv);
        let threads = effective_threads(threads);
        self.write_option_for_aliases(
            &["Threads", "ThreadCount", "NumThreads", "Cores", "CpuCores"],
            &threads.to_string(),
        )?;
        self.write_hash_option(hash_mb)?;
        self.write_option_for_aliases(&["MultiPV"], &multipv.to_string())?;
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
            // the new position goes out. This is not the initial startup
            // handshake, which the caller already completed.
            self.wait_ready(Duration::from_secs(5))?;
            self.inner.lock().unwrap().new_game_sent = true;
        }
        self.write(&format!("position fen {fen}"))?;

        // Install the token and reset the end flag atomically with respect to
        // the reader: it takes the token and sets the flag under the same lock
        // order, so a bestmove can never land between these two operations.
        {
            let mut active = self.active.lock().unwrap();
            *active = Some(SearchToken {
                gen,
                fen: fen.to_string(),
                epoch,
            });
            *self.search_ended.lock().unwrap() = false;
        }
        if let Err(error) = self.write(&go_command_limits(movetime_ms, depth, nodes)) {
            *self.active.lock().unwrap() = None;
            *self.search_ended.lock().unwrap() = true;
            return Err(error);
        }
        Ok(())
    }
}

fn reader_loop(shared: Arc<EngineShared>, stdout: ChildStdout, epoch: u64) {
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
            shared.debug("reader: superseded by a restart; dropping remaining output");
            break;
        }
        let line = match line {
            Ok(line) => line,
            Err(error) => {
                shared.debug(&format!("!! stdout read error: {error}"));
                break;
            }
        };
        match parse_line(&line) {
            Some(ParsedLine::UciOk) => {
                shared.debug("<< uciok");
                let mut identity_ready = shared.identity_ready.lock().unwrap();
                let first = !*identity_ready;
                *identity_ready = true;
                shared.identity_cv.notify_all();
                drop(identity_ready);
                if first {
                    shared.debug("<< uciok -> isready");
                    let _ = shared.write("isready");
                }
            }
            Some(ParsedLine::ReadyOk) => {
                shared.debug("<< readyok");
                *shared.handshake_ready.lock().unwrap() = true;
                shared.handshake_cv.notify_all();
                shared.emit(EngineEvent::Status {
                    gen: shared.gen.load(Ordering::SeqCst),
                    status: "ready".into(),
                });
            }
            Some(ParsedLine::Option(option)) => {
                shared.debug(&format!(
                    "<< option name {} type {}",
                    option.name,
                    option.type_name()
                ));
                shared.options.lock().unwrap().push(option);
            }
            Some(ParsedLine::Id { kind, value }) => {
                shared.debug(&format!("<< id {kind} {value}"));
                let mut identity = shared.identity.lock().unwrap();
                match kind.as_str() {
                    "name" => identity.name = Some(value),
                    "author" => identity.author = Some(value),
                    _ => {}
                }
            }
            Some(ParsedLine::Bestmove { bestmove, ponder }) => {
                // Taking the token and marking the search finished happen under
                // the same lock order as `start_search` installs the next
                // token. A duplicate or unsolicited bestmove therefore cannot
                // end a newer search.
                let token = {
                    let mut active = shared.active.lock().unwrap();
                    match active.take() {
                        Some(token) => {
                            let (lock, cv) = (&shared.search_ended, &shared.search_ended_cv);
                            *lock.lock().unwrap() = true;
                            cv.notify_all();
                            Some(token)
                        }
                        None => None,
                    }
                };
                if token.is_none() {
                    shared.debug(&format!(
                        "<< bestmove {:?} with no active search; ignored",
                        bestmove
                    ));
                    continue;
                }
                let token = token.unwrap();
                // Flush throttled evals (in arrival order) before announcing the end
                // of the search, so the final MultiPV batch is never lost.
                {
                    let batch: Vec<EngineEvent> = std::mem::take(&mut *pending.lock().unwrap());
                    for ev in batch {
                        shared.emit(ev);
                    }
                }
                last_emit = Instant::now();
                shared.debug(&format!(
                    "<< bestmove gen={} move={:?} epoch={}",
                    token.gen, bestmove, token.epoch
                ));
                shared.emit(EngineEvent::Bestmove {
                    gen: token.gen,
                    fen: Some(token.fen),
                    bestmove,
                    ponder,
                });
            }
            Some(ParsedLine::Info(info)) => {
                let Some(token) = shared.active_token() else {
                    // Output that arrives after the search ended has no owner;
                    // dropping it here keeps it out of the throttling machinery
                    // entirely.
                    continue;
                };
                let ev = EngineEvent::Info {
                    gen: token.gen,
                    fen: Some(token.fen),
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
                    shared.emit(ev);
                    last_emit = Instant::now();
                    pending.lock().unwrap().clear();
                } else {
                    // Accumulate the whole window; a flusher wakes after the remainder
                    // and emits every line, so no MultiPV index is ever dropped.
                    pending.lock().unwrap().push(ev);
                    if !flusher_running.swap(true, Ordering::SeqCst) {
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
                                flush_shared.emit(ev);
                            }
                            flush_running.store(false, Ordering::SeqCst);
                        });
                    }
                }
            }
            Some(ParsedLine::InfoString(text)) => {
                shared.debug(&format!("<< info string {text}"));
                if text.to_lowercase().contains("error") {
                    let token = shared.active_token();
                    let gen = token
                        .as_ref()
                        .map(|t| t.gen)
                        .unwrap_or_else(|| shared.gen.load(Ordering::SeqCst));
                    shared.emit(EngineEvent::Error {
                        gen,
                        fen: token.map(|t| t.fen),
                        message: text,
                    });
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
                let status = child.wait();
                shared.debug(&format!("reader: EOF exit={status:?} epoch={epoch}"));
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
        let suffix = shared.stderr_suffix();
        shared.debug(&format!(
            "!! engine process exited unexpectedly gen={gen} epoch={epoch}{suffix}"
        ));
        // A dead process can never acknowledge a stop; the next search must
        // start from a fresh child.
        shared.needs_restart.store(true, Ordering::SeqCst);
        *shared.active.lock().unwrap() = None;
        *shared.search_ended.lock().unwrap() = true;
        shared.emit(EngineEvent::Error {
            gen,
            fen: token.map(|t| t.fen),
            message: format!("engine process exited unexpectedly{suffix}"),
        });
        shared.emit(EngineEvent::Status {
            gen,
            status: "failed".into(),
        });
    }
}

#[derive(Default)]
pub struct EngineState {
    pub shared: Mutex<Option<Arc<EngineShared>>>,
    /// The user-selected configured engine, if any. Static (built-in)
    /// selections clear this so the environment/bundled lookup still applies.
    selected_path: Mutex<Option<PathBuf>>,
    /// Opt-in browser-console diagnostics, toggled by the frontend.
    debug_console: Arc<AtomicBool>,
}

impl EngineState {
    /// Build the process manager without starting anything. The caller decides
    /// whether it needs a live child (`get_or_create`) or is about to replace
    /// the process itself (`shared_for_restart`).
    fn new_shared(&self, selected: Option<PathBuf>, sink: EventSink) -> Arc<EngineShared> {
        Arc::new(EngineShared {
            inner: Mutex::new(Inner {
                child: None,
                stdin: None,
                new_game_sent: false,
            }),
            gen: AtomicU64::new(0),
            search_ended: Mutex::new(true),
            search_ended_cv: Condvar::new(),
            emit_lock: Mutex::new(()),
            command_lock: Mutex::new(()),
            lifecycle: Mutex::new(()),
            active: Mutex::new(None),
            options: Mutex::new(DiscoveredOptions::default()),
            desired_options: Mutex::new(std::collections::BTreeMap::new()),
            active_options: Mutex::new(std::collections::BTreeMap::new()),
            applied_epoch: AtomicU64::new(0),
            applied_snapshot: Mutex::new(std::collections::BTreeMap::new()),
            needs_restart: AtomicBool::new(false),
            identity: Mutex::new(IdentityState::default()),
            identity_ready: Mutex::new(false),
            identity_cv: Condvar::new(),
            handshake_ready: Mutex::new(false),
            handshake_cv: Condvar::new(),
            spawn_epoch: AtomicU64::new(0),
            stderr_tail: Mutex::new(VecDeque::new()),
            selected_path: Mutex::new(selected),
            sink,
            debug_console: Arc::clone(&self.debug_console),
        })
    }

    fn get_or_create(&self, sink: EventSink, fallback: &Path) -> Result<Arc<EngineShared>, String> {
        let mut slot = self.shared.lock().unwrap();
        let selected = self.selected_path.lock().unwrap().clone();
        if let Some(existing) = slot.as_ref() {
            // The slot outlives the process: a page-teardown quit (or a crash the
            // reader reaped) leaves it child-less. Every caller wants a live engine,
            // so re-ensure while still holding the slot — which serializes us
            // against a concurrent `quit_now`.
            let shared = Arc::clone(existing);
            *shared.selected_path.lock().unwrap() = selected;
            EngineShared::ensure_spawned(&shared, fallback)?;
            return Ok(shared);
        }
        let shared = self.new_shared(selected, sink);
        EngineShared::ensure_spawned(&shared, fallback)?;
        *slot = Some(Arc::clone(&shared));
        Ok(shared)
    }

    /// Prepare for a full process replacement without spawning first.
    ///
    /// `engine_restart` used to call `get_or_create`, which spawned a child
    /// and then immediately replaced it — two processes for every recovery.
    /// Returning the slot guard lets the caller take `command_lock` while
    /// still serialized against `quit_now`, then drop it before the restart.
    fn shared_for_restart(
        &self,
        sink: EventSink,
    ) -> (
        Arc<EngineShared>,
        std::sync::MutexGuard<'_, Option<Arc<EngineShared>>>,
    ) {
        let mut slot = self.shared.lock().unwrap();
        let selected = self.selected_path.lock().unwrap().clone();
        let shared = match slot.as_ref() {
            Some(existing) => {
                let shared = Arc::clone(existing);
                *shared.selected_path.lock().unwrap() = selected;
                shared
            }
            None => {
                let shared = self.new_shared(selected, sink);
                *slot = Some(Arc::clone(&shared));
                shared
            }
        };
        (shared, slot)
    }

    pub fn set_debug(&self, enabled: bool) {
        self.debug_console.store(enabled, Ordering::Relaxed);
    }

    pub fn quit_now(&self) {
        let slot = self.shared.lock().unwrap();
        if let Some(shared) = slot.as_ref() {
            // Serialize against an in-flight analyse/stop sequence so a search
            // cannot write into a process that is being torn down.
            let _command = shared.command_lock.lock().unwrap();
            shared.quit_now();
        }
    }

    /// Switch the configured engine path. Any running process is shut down so
    /// the next search cannot silently keep using the previous executable.
    pub fn set_selected_path(&self, path: Option<PathBuf>) {
        let slot = self.shared.lock().unwrap();
        *self.selected_path.lock().unwrap() = path.clone();
        if let Some(shared) = slot.as_ref() {
            let _command = shared.command_lock.lock().unwrap();
            shared.debug(&format!(
                "engine selection changed; shutting down (path={:?})",
                path.as_ref().map(|p| p.display().to_string())
            ));
            *shared.selected_path.lock().unwrap() = path;
            // Desired/active values belonged to the previous executable;
            // carrying them over would apply one engine's preferences to
            // another. The next selection re-seeds desired from the DB.
            shared.desired_options.lock().unwrap().clear();
            shared.active_options.lock().unwrap().clear();
            shared.applied_snapshot.lock().unwrap().clear();
            shared.applied_epoch.store(0, Ordering::SeqCst);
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
    /// Total system RAM in MB. On Linux this is the VM's allocation (the
    /// right cap inside WSL); other platforms read their native total.
    pub total_ram_mb: u64,
    /// Total GPU memory in MB (largest device), or None when no probe tool
    /// or GPU driver reported one. Best-effort: absence means "no cap known".
    pub gpu_memory_mb: Option<u64>,
}

/// Total RAM in MB; None when unreadable/unparsable on this platform.
/// Callers fall back to a permissive default. Probed once and cached: the
/// per-search Lc0 RamLimitMb clamp must not spawn a probe command every move.
pub fn read_total_ram_mb() -> Option<u64> {
    static CACHE: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(probe_total_ram_mb)
}

fn probe_total_ram_mb() -> Option<u64> {
    #[cfg(target_os = "linux")]
    {
        let meminfo = std::fs::read_to_string("/proc/meminfo").ok()?;
        let line = meminfo.lines().find(|l| l.starts_with("MemTotal:"))?;
        let kb: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
        Some(kb / 1024)
    }
    #[cfg(target_os = "macos")]
    {
        let output = windowless_command("/usr/sbin/sysctl")
            .args(["-n", "hw.memsize"])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        let bytes: u64 = text.trim().parse().ok()?;
        Some(bytes / (1024 * 1024))
    }
    #[cfg(windows)]
    {
        let output = windowless_command("powershell")
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "(Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory",
            ])
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&output.stdout);
        let bytes: u64 = text.trim().parse().ok()?;
        Some(bytes / (1024 * 1024))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

fn parse_nvidia_gpu_memory_mb(text: &str) -> Option<u64> {
    text.lines()
        .filter_map(|line| line.trim().parse::<u64>().ok())
        .filter(|value| *value > 0)
        .max()
}

/// `rocm-smi --showmeminfo vram` prints byte counts per device; the largest
/// digit run on a "VRAM Total Memory" line is that device's total in bytes.
fn parse_rocm_gpu_memory_mb(text: &str) -> Option<u64> {
    let mut best: Option<u64> = None;
    for line in text.lines() {
        if !line.to_lowercase().contains("vram total") {
            continue;
        }
        let mut run = String::new();
        let mut runs: Vec<u64> = Vec::new();
        for ch in line.chars().chain(std::iter::once(' ')) {
            if ch.is_ascii_digit() {
                run.push(ch);
            } else if !run.is_empty() {
                if let Ok(value) = run.parse::<u64>() {
                    runs.push(value);
                }
                run.clear();
            }
        }
        if let Some(bytes) = runs.into_iter().max().filter(|value| *value > 0) {
            let mb = bytes / (1024 * 1024);
            best = Some(best.map_or(mb, |current: u64| current.max(mb)));
        }
    }
    best
}

fn probe_gpu_memory_mb() -> Option<u64> {
    if let Ok(output) = windowless_command("nvidia-smi")
        .args([
            "--query-gpu=memory.total",
            "--format=csv,noheader,nounits",
        ])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(mb) = parse_nvidia_gpu_memory_mb(&text) {
                return Some(mb);
            }
        }
    }
    if let Ok(output) = windowless_command("rocm-smi")
        .args(["--showmeminfo", "vram"])
        .output()
    {
        if output.status.success() {
            let text = String::from_utf8_lossy(&output.stdout);
            if let Some(mb) = parse_rocm_gpu_memory_mb(&text) {
                return Some(mb);
            }
        }
    }
    None
}

/// Total GPU memory in MB (largest device), probed once per process: the
/// external tools are only consulted on the first `system_info` call.
pub fn read_gpu_memory_mb() -> Option<u64> {
    static CACHE: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    *CACHE.get_or_init(probe_gpu_memory_mb)
}

/// Hardware facts for the settings sliders and option caps (threads max,
/// hash safe cap, GPU-memory-aware spin ranges). The probes themselves:
/// the Windows RAM probe shells out to PowerShell and the GPU probe to
/// `nvidia-smi`/`rocm-smi`, so this must never run on the Tauri main thread.
pub fn system_info_blocking() -> SystemInfo {
    SystemInfo {
        logical_cpus: std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(2),
        total_ram_mb: read_total_ram_mb().unwrap_or(8192),
        gpu_memory_mb: read_gpu_memory_mb(),
    }
}

/// Hardware facts on the blocking pool. A synchronous Tauri command runs on
/// the main thread, which also drives the webview — the first call's
/// PowerShell/GPU probes would freeze the window for seconds at startup.
#[tauri::command]
pub async fn system_info() -> Result<SystemInfo, String> {
    run_blocking(|| Ok(system_info_blocking()), "system info").await
}

/// Analyse `fen`. Lazily spawns the engine, applies options, and starts a
/// `movetime` (or infinite, when `movetime_ms` is None) search.
///
/// This is the blocking implementation; the Tauri command wrapper below runs
/// it on the blocking pool so the webview's main thread never waits on a
/// handshake or a `stop`.
#[allow(clippy::too_many_arguments)]
pub fn analyse_blocking(
    app: &AppHandle,
    state: &EngineHandle,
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
    let sink = app_event_sink(app);
    let fallback = resolve_engine_path_from(Some(app));
    let shared = state.get_or_create(sink, &fallback)?;
    let _command = shared.command_lock.lock().unwrap();
    // Only genuinely stale commands are rejected. Equal generations are valid
    // because a batch analysis reuses one generation for every position it
    // searches; `beginExternalSearch` now allocates that generation at the top
    // of the sequence so it can never be behind live analysis.
    let latest = shared.gen.load(Ordering::SeqCst);
    if gen < latest {
        shared.debug(&format!(
            "<< reject stale analyse gen={gen} latest={latest}"
        ));
        return Err(format!(
            "stale engine command: analyse gen={gen} is older than {latest}"
        ));
    }
    // A full UCI handshake must finish before any setoption/position/go.
    shared.wait_ready(STARTUP_TIMEOUT).map_err(|error| {
        shared.debug(&format!("!! analyse handshake failed: {error}"));
        format!("analyse stage=handshake: {error}")
    })?;
    // Saved user preferences belong to the selected engine, not the process:
    // (re)apply them whenever this spawn has not confirmed them yet. The
    // per-search Threads/Hash/MultiPV slider writes in start_search remain
    // the transitional override for those three analysis settings.
    ensure_desired_applied(&shared, &fallback)
        .map_err(|error| format!("analyse stage=apply: {error}"))?;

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
        // The previous `stop` was not acknowledged, so the old search may still
        // emit a `bestmove` that could be mistaken for this one. Replace the
        // process once and retry. Any further failure is reported; the
        // frontend's explicit restart owns further recovery.
        Err(error) if error == DESYNC_ERROR => {
            shared.debug("analyse: engine desynchronised; restarting before the search");
            restart_engine(app, &shared)?;
            search(&shared).map_err(|error| format!("analyse stage=search: {error}"))
        }
        Err(error) => Err(format!("analyse stage=search: {error}")),
    }
}

/// Analyse `fen` on the blocking pool.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn engine_analyse(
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
    run_blocking(
        move || {
            analyse_blocking(
                &app,
                &state,
                gen,
                fen,
                multipv,
                movetime_ms,
                depth,
                nodes,
                threads,
                hash_mb,
            )
        },
        "engine analyse",
    )
    .await
}

/// Run a blocking engine operation off the Tauri main thread.
///
/// Tauri executes synchronous commands on the main thread, which also drives
/// the webview. A handshake or a `stop` wait can take seconds on a cold Windows
/// launch, so every engine command goes through here instead.
async fn run_blocking<F, T>(task: F, stage: &str) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(task)
        .await
        .map_err(|error| format!("{stage} task failed: {error}"))?
}

/// Stop any running search (no-op when idle). A stop whose generation is
/// already behind the newest search must not kill that newer search.
pub fn stop_blocking(state: &EngineHandle, gen: u64) -> Result<(), String> {
    let slot = state.shared.lock().unwrap();
    let Some(shared) = slot.as_ref() else {
        return Ok(());
    };
    let _command = shared.command_lock.lock().unwrap();
    let previous = shared.gen.load(Ordering::SeqCst);
    if gen < previous {
        shared.debug(&format!("<< ignore stale stop gen={gen} latest={previous}"));
        return Ok(());
    }
    // Finish the old search before publishing a newer generation. Its lines
    // stay tagged with the old search token while it winds down. An
    // unacknowledged stop marks the process for restart; the next analyse
    // replaces it before sending `go`.
    if shared.stop_search() == StopOutcome::TimedOut {
        shared.debug(&format!(
            "!! stop gen={gen} was not acknowledged; restart required before the next search"
        ));
    }
    shared.gen.store(gen, Ordering::SeqCst);
    shared.debug(&format!(">> stop gen={gen} (current={previous})"));
    Ok(())
}

/// Stop the active search on the blocking pool.
#[tauri::command]
pub async fn engine_stop(state: EngineHandle, gen: u64) -> Result<(), String> {
    run_blocking(move || stop_blocking(&state, gen), "engine stop").await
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
pub fn restart_blocking(
    app: &AppHandle,
    state: &EngineHandle,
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
    let sink = app_event_sink(app);
    // Do not ensure-spawn here: restart_engine is about to replace the process,
    // and spawning one only to kill it would double every recovery.
    let (shared, slot) = state.shared_for_restart(sink);
    let _command = shared.command_lock.lock().unwrap();
    drop(slot);
    let latest = shared.gen.load(Ordering::SeqCst);
    if gen < latest {
        shared.debug(&format!(
            "<< reject stale restart gen={gen} latest={latest}"
        ));
        return Err(format!(
            "stale engine command: restart gen={gen} is older than {latest}"
        ));
    }
    shared.gen.store(gen, Ordering::SeqCst);
    restart_engine(app, &shared)?;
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

/// Replace the process and restart the search on the blocking pool.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
pub async fn engine_restart(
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
    run_blocking(
        move || {
            restart_blocking(
                &app,
                &state,
                gen,
                fen,
                multipv,
                movetime_ms,
                depth,
                nodes,
                threads,
                hash_mb,
            )
        },
        "engine restart",
    )
    .await
}

/// Tear the child down and bring a fresh one up. The caller must hold
/// `command_lock`; this function deliberately does no generation handling so
/// the command entry points own that policy.
fn restart_engine(app: &AppHandle, shared: &Arc<EngineShared>) -> Result<(), String> {
    shared.debug(">> restart: shutting down old process");
    let fallback = resolve_engine_path_from(Some(app));
    EngineShared::respawn(shared, &fallback, RESTART_WAIT)
        .map_err(|error| format!("restart stage=spawn: {error}"))?;
    shared.wait_ready(STARTUP_TIMEOUT).map_err(|error| {
        shared.debug(&format!("!! restart handshake failed: {error}"));
        format!("restart stage=handshake: {error}")
    })?;
    // A fresh process runs engine defaults; desired user values belong to the
    // selected engine, not the process, so re-apply them before returning.
    apply_desired_shared(shared, &fallback, &[]).map(|_| ())
}

/// Result of applying desired values to the live process.
struct ApplyOutcome {
    restarted: bool,
    rejected: Vec<RejectedOption>,
    active: BTreeMap<String, String>,
}

/// Engine-default values of the current process, by option name.
fn engine_defaults(shared: &EngineShared) -> BTreeMap<String, String> {
    shared
        .options
        .lock()
        .unwrap()
        .snapshot()
        .iter()
        .filter_map(|option| option.default_value().map(|value| (option.name.clone(), value)))
        .collect()
}

/// `isready` sync: clears the ready flag first (the `ucinewgame` pattern) so
/// a fast `readyok` cannot be overwritten, then waits for the engine to
/// confirm it processed everything sent before it.
fn sync_engine_ready(shared: &EngineShared) -> Result<(), String> {
    {
        let mut ready = shared.handshake_ready.lock().unwrap();
        *ready = false;
    }
    shared.write("isready")?;
    shared.wait_ready(Duration::from_secs(5))
}

/// Apply the shared `desired_options` (and any button actions) to the live
/// process. The caller must hold `command_lock` and the handshake must be
/// complete. Stops a running search first; replaces the process when the
/// stop is not acknowledged or a restart-required option changed on an
/// already-configured process. Active values only advance after the
/// `isready` sync confirms the engine consumed the writes.
fn apply_desired_shared(
    shared: &Arc<EngineShared>,
    fallback: &Path,
    actions: &[String],
) -> Result<ApplyOutcome, String> {
    let schema = shared.options.lock().unwrap().snapshot();
    let desired = shared.desired_options.lock().unwrap().clone();
    let validated = validate_values(&schema, &desired);
    let (action_names, mut rejected) = validate_actions(&schema, actions);
    rejected.extend(validated.rejected.iter().cloned());

    let epoch = shared.spawn_epoch.load(Ordering::SeqCst);
    let previously_applied = shared.applied_epoch.load(Ordering::SeqCst) == epoch;
    let mut current = engine_defaults(shared);
    current.extend(shared.active_options.lock().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())));
    let wants_restart = previously_applied
        && !changed_restart_options(&validated.accepted, &current).is_empty();

    let mut restarted = false;
    if shared.stop_search() == StopOutcome::TimedOut || wants_restart {
        shared.debug("apply: replacing the process before applying options");
        EngineShared::respawn(shared, fallback, RESTART_WAIT)
            .map_err(|error| format!("apply stage=spawn: {error}"))?;
        shared
            .wait_ready(STARTUP_TIMEOUT)
            .map_err(|error| format!("apply stage=handshake: {error}"))?;
        restarted = true;
    }

    // Recompute what this process is running after any respawn.
    let mut running = engine_defaults(shared);
    running.extend(shared.active_options.lock().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())));

    let mut writes = 0usize;
    for (name, value) in &validated.accepted {
        if running.get(name) != Some(value) {
            shared.write(&setoption(name, value)?)?;
            writes += 1;
        }
    }
    for name in &action_names {
        shared.write(&setoption_button(name)?)?;
        writes += 1;
    }
    if writes > 0 {
        if let Err(error) = sync_engine_ready(shared) {
            // The process may or may not have consumed the writes; only a
            // fresh process is a safe next step.
            shared.needs_restart.store(true, Ordering::SeqCst);
            return Err(format!("apply stage=sync: {error}"));
        }
    }

    let mut active = engine_defaults(shared);
    active.extend(validated.accepted.iter().map(|(k, v)| (k.clone(), v.clone())));
    *shared.active_options.lock().unwrap() = active.clone();
    *shared.applied_snapshot.lock().unwrap() = validated.accepted.clone();
    shared
        .applied_epoch
        .store(shared.spawn_epoch.load(Ordering::SeqCst), Ordering::SeqCst);
    Ok(ApplyOutcome {
        restarted,
        rejected,
        active,
    })
}

/// Apply desired values unless this exact set was already confirmed on the
/// current process. Called before searches so respawns pick preferences up
/// without rewriting anything on the common path.
fn ensure_desired_applied(shared: &Arc<EngineShared>, fallback: &Path) -> Result<(), String> {
    let epoch = shared.spawn_epoch.load(Ordering::SeqCst);
    if shared.applied_epoch.load(Ordering::SeqCst) == epoch {
        let schema = shared.options.lock().unwrap().snapshot();
        let desired = shared.desired_options.lock().unwrap().clone();
        let accepted = validate_values(&schema, &desired).accepted;
        if *shared.applied_snapshot.lock().unwrap() == accepted {
            return Ok(());
        }
    }
    apply_desired_shared(shared, fallback, &[]).map(|_| ())
}

/// Persist explicit user values for a configured engine and, when that
/// engine is the live selected one, apply them to its process.
///
/// Persistence happens first and independently: saved values whose options
/// the engine does not currently announce are retained, and a failed apply
/// simply leaves them pending for the next spawn. Applying stops a running
/// search, restarts the process only when a stop goes unacknowledged or a
/// restart-required option changed, and reports active values only after
/// the engine's `readyok` sync.
pub fn configure_blocking(
    app: &AppHandle,
    state: &EngineHandle,
    db: &DbHandle,
    input: ConfigureOptionsInput,
) -> Result<ConfigureOptionsResult, String> {
    if input.engine_id.trim().is_empty() {
        return Err("engine id is required".into());
    }
    let saved_list = db.with(|conn| {
        crate::db::engines::set_option_values(
            conn,
            &crate::db::EngineOptionValuesInput {
                engine_id: input.engine_id.clone(),
                values: input
                    .values
                    .iter()
                    .map(|value| crate::db::EngineOptionValue {
                        name: value.name.clone(),
                        value: value.value.clone(),
                    })
                    .collect(),
                reset: input.reset,
            },
        )
    })?;
    let saved: BTreeMap<String, String> = saved_list
        .iter()
        .map(|value| (value.name.clone(), value.value.clone()))
        .collect();

    let fallback = resolve_engine_path_from(Some(app));
    let selected = state.selected_path.lock().unwrap().clone();
    let target = selected.clone().unwrap_or_else(|| fallback.clone());
    let matches = path_matches_expected(input.expected_path.as_deref(), &target);
    if !matches {
        return Ok(ConfigureOptionsResult {
            saved,
            active: BTreeMap::new(),
            applied: false,
            restarted: false,
            rejected: Vec::new(),
            path: Some(target.display().to_string()),
            path_matches: false,
        });
    }

    let sink = app_event_sink(app);
    let shared = state.get_or_create(sink, &fallback)?;
    shared
        .wait_identity(STARTUP_TIMEOUT)
        .map_err(|error| format!("configure stage=handshake: {error}"))?;
    shared
        .wait_ready(STARTUP_TIMEOUT)
        .map_err(|error| format!("configure stage=handshake: {error}"))?;
    let _command = shared.command_lock.lock().unwrap();
    *shared.desired_options.lock().unwrap() = saved.clone();
    let outcome = apply_desired_shared(&shared, &fallback, &input.actions)
        .map_err(|error| format!("configure stage=apply: {error}"))?;
    Ok(ConfigureOptionsResult {
        saved,
        active: outcome.active,
        applied: true,
        restarted: outcome.restarted,
        rejected: outcome.rejected,
        path: Some(configured_engine_path(app, &shared).display().to_string()),
        path_matches: true,
    })
}

/// Persist and apply configured options on the blocking pool.
#[tauri::command]
pub async fn engine_configure(
    app: AppHandle,
    state: EngineHandle,
    db: DbHandle,
    input: ConfigureOptionsInput,
) -> Result<ConfigureOptionsResult, String> {
    run_blocking(
        move || configure_blocking(&app, &state, &db, input),
        "engine configure",
    )
    .await
}

/// Graceful shutdown; a later analyse respawns the engine.
pub fn quit_blocking(state: &EngineHandle) -> Result<(), String> {
    state.quit_now();
    Ok(())
}

/// Graceful shutdown on the blocking pool.
#[tauri::command]
pub async fn engine_quit(state: EngineHandle) -> Result<(), String> {
    run_blocking(move || quit_blocking(&state), "engine quit").await
}

/// Select a configured engine executable for subsequent searches. Passing
/// `None` clears the selection and restores the environment/bundled lookup.
/// A path is validated before it is stored; the running process is shut down
/// so the next search respawns against the new executable.
pub fn select_path_blocking(state: &EngineHandle, path: Option<String>) -> Result<(), String> {
    let selected = match path {
        Some(raw) if !raw.trim().is_empty() => Some(validate_engine_path(&raw)?),
        _ => None,
    };
    state.set_selected_path(selected);
    Ok(())
}

/// Select the configured engine on the blocking pool.
#[tauri::command]
pub async fn engine_select_path(state: EngineHandle, path: Option<String>) -> Result<(), String> {
    run_blocking(
        move || select_path_blocking(&state, path),
        "engine select path",
    )
    .await
}

/// Enable or disable forwarding diagnostics to the browser console.
///
/// This only controls the UI mirror; the file/stderr sinks stay governed by
/// the environment variables. It is safe to toggle at any time.
pub fn set_debug_blocking(state: &EngineHandle, enabled: bool) -> Result<(), String> {
    state.set_debug(enabled);
    Ok(())
}

/// Toggle browser-console diagnostics on the blocking pool.
#[tauri::command]
pub async fn engine_set_debug(state: EngineHandle, enabled: bool) -> Result<(), String> {
    run_blocking(
        move || set_debug_blocking(&state, enabled),
        "engine set debug",
    )
    .await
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
pub fn probe_blocking(path: String) -> Result<EngineProbe, String> {
    probe_engine(&path)
}

/// Probe an executable on the blocking pool.
#[tauri::command]
pub async fn engine_probe(path: String) -> Result<EngineProbe, String> {
    run_blocking(move || probe_blocking(path), "engine probe").await
}

/// The executable the live process was started from.
fn configured_engine_path(app: &AppHandle, shared: &EngineShared) -> PathBuf {
    shared
        .selected_path
        .lock()
        .unwrap()
        .clone()
        .unwrap_or_else(|| resolve_engine_path_from(Some(app)))
}

/// Does the running executable match the path the caller expected?
fn path_matches_expected(expected_path: Option<&str>, path: &Path) -> bool {
    match expected_path {
        Some(expected) if !expected.trim().is_empty() => paths_match(Path::new(expected), path),
        _ => true,
    }
}

/// Facts reported by the currently configured UCI engine. The engine process
/// is shared with live analysis; this command only waits for the existing
/// `uci` handshake and never starts a replacement engine.
pub fn identity_blocking(
    app: &AppHandle,
    state: &EngineHandle,
    expected_path: Option<String>,
) -> Result<EngineRuntimeIdentity, String> {
    let sink = app_event_sink(app);
    let fallback = resolve_engine_path_from(Some(app));
    let shared = state.get_or_create(sink, &fallback)?;
    // A cold first launch may still be scanning a large executable; wait for
    // the full startup budget instead of reporting a false identity failure.
    shared.wait_identity(STARTUP_TIMEOUT)?;
    let path = configured_engine_path(app, &shared);
    let identity = shared.identity.lock().unwrap().clone();
    Ok(EngineRuntimeIdentity {
        path: path.display().to_string(),
        name: identity.name,
        author: identity.author,
        path_matches: path_matches_expected(expected_path.as_deref(), &path),
    })
}

/// Read the running engine's identity on the blocking pool.
#[tauri::command]
pub async fn engine_identity(
    app: AppHandle,
    state: EngineHandle,
    expected_path: Option<String>,
) -> Result<EngineRuntimeIdentity, String> {
    run_blocking(
        move || identity_blocking(&app, &state, expected_path),
        "engine identity",
    )
    .await
}

/// Every configuration option the running engine announced during its UCI
/// handshake, together with the identity they belong to. Options are only
/// valid for the process that announced them; a respawn rediscovers them.
pub fn options_blocking(
    app: &AppHandle,
    state: &EngineHandle,
    expected_path: Option<String>,
) -> Result<EngineOptionsSnapshot, String> {
    let sink = app_event_sink(app);
    let fallback = resolve_engine_path_from(Some(app));
    let shared = state.get_or_create(sink, &fallback)?;
    // Options precede `uciok`, so once the identity is ready the announced
    // list is complete. This never disturbs a running search.
    shared.wait_identity(STARTUP_TIMEOUT)?;
    let path = configured_engine_path(app, &shared);
    let identity = shared.identity.lock().unwrap().clone();
    let options = shared.options.lock().unwrap().snapshot();
    let active = if path_matches_expected(expected_path.as_deref(), &path) {
        shared.active_options.lock().unwrap().clone()
    } else {
        BTreeMap::new()
    };
    Ok(EngineOptionsSnapshot {
        path: path.display().to_string(),
        version: identity.name.as_deref().and_then(detect_version),
        name: identity.name,
        author: identity.author,
        path_matches: path_matches_expected(expected_path.as_deref(), &path),
        options,
        active,
    })
}

/// Read the running engine's announced options on the blocking pool.
#[tauri::command]
pub async fn engine_options(
    app: AppHandle,
    state: EngineHandle,
    expected_path: Option<String>,
) -> Result<EngineOptionsSnapshot, String> {
    run_blocking(
        move || options_blocking(&app, &state, expected_path),
        "engine options",
    )
    .await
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
    use crate::engine::configuration::models::UciOptionKind;

    /// Tests that write a mock engine and then execute it must not run
    /// concurrently. On Linux a `fork` in another test can inherit a script's
    /// write descriptor for the instant before `exec`, which makes the kernel
    /// report `ETXTBSY` for the freshly written file. Serializing those tests
    /// removes the race without changing what they exercise.
    #[cfg(unix)]
    static SPAWN_SERIAL: Mutex<()> = Mutex::new(());

    #[cfg(unix)]
    fn serialize_spawns() -> std::sync::MutexGuard<'static, ()> {
        SPAWN_SERIAL
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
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
        let _serial = serialize_spawns();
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
        let _serial = serialize_spawns();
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
        let _serial = serialize_spawns();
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
        let info = system_info_blocking();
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

    #[test]
    fn gpu_memory_parsers_read_tool_output() {
        assert_eq!(
            parse_nvidia_gpu_memory_mb("24576\n8192\n"),
            Some(24576),
            "the largest device wins"
        );
        assert_eq!(parse_nvidia_gpu_memory_mb(""), None);
        assert_eq!(parse_nvidia_gpu_memory_mb("n/a\n"), None);

        let rocm = "GPU[0] : VRAM Total Memory (B): 17179869184\n\
                    GPU[0] : VRAM Total Used Memory (B): 1073741824\n\
                    GPU[1] : VRAM Total Memory (B): 8589934592\n";
        assert_eq!(
            parse_rocm_gpu_memory_mb(rocm),
            Some(17179869184 / (1024 * 1024)),
            "used-memory lines and device indices must not win"
        );
        assert_eq!(parse_rocm_gpu_memory_mb("no devices"), None);
    }

    // ---------------------------------------------------- mock UCI engine
    //
    // These tests launch a real child process through the same code path the
    // application uses. The mock engine is a POSIX shell script, so the suite
    // is Unix-only; Windows behaviour (console suppression, real Stockfish)
    // still needs manual verification on Windows.

        #[test]
        fn real_stockfish_options_are_discovered_generically() {
            // CI does not ship the engine binary; the developer checkout does.
            let path = resolve_engine_path();
            if !path.exists() {
                return;
            }
            let probe = probe_engine(&path.display().to_string()).expect("stockfish probe");
            let find = |name: &str| probe.options.iter().find(|option| option.name == name);

            assert!(
                matches!(find("Threads").map(|o| &o.kind), Some(UciOptionKind::Spin { min: 1, .. })),
                "Threads must be a bounded spin: {:?}",
                probe.options
            );
            assert!(matches!(find("Hash").map(|o| &o.kind), Some(UciOptionKind::Spin { .. })));
            assert!(matches!(find("MultiPV").map(|o| &o.kind), Some(UciOptionKind::Spin { .. })));
            assert!(matches!(find("Skill Level").map(|o| &o.kind), Some(UciOptionKind::Spin { .. })));
            assert!(matches!(find("Ponder").map(|o| &o.kind), Some(UciOptionKind::Check { .. })));
            assert!(matches!(find("UCI_Chess960").map(|o| &o.kind), Some(UciOptionKind::Check { .. })));
            assert!(matches!(find("EvalFile").map(|o| &o.kind), Some(UciOptionKind::String { .. })));
            assert!(matches!(find("SyzygyPath").map(|o| &o.kind), Some(UciOptionKind::String { .. })));
            assert_eq!(find("Clear Hash").map(|o| &o.kind), Some(&UciOptionKind::Button));
            // A name containing spaces proves the parser does not split on
            // whitespace counts.
            assert!(find("Move Overhead").is_some());
        }

        #[test]
        fn real_lc0_options_are_discovered_when_available() {
            // Lc0 is large and machine-specific: opt in with its path.
            let Ok(path) = std::env::var("KNIGHTMARE_LC0") else {
                return;
            };
            if path.trim().is_empty() || !Path::new(&path).exists() {
                return;
            }
            // The handshake alone needs no network; only `isready` loads one.
            let probe = probe_engine(&path).expect("lc0 probe");
            let find = |name: &str| probe.options.iter().find(|option| option.name == name);

            assert!(
                probe.options.len() > 20,
                "Lc0 announces dozens of options, got {}",
                probe.options.len()
            );
            match find("Backend").map(|o| &o.kind) {
                Some(UciOptionKind::Combo { vars, .. }) => {
                    assert!(vars.len() > 1, "backend choices: {vars:?}");
                }
                other => panic!("Backend must be a combo, got {other:?}"),
            }
            assert!(matches!(find("NNCacheSize").map(|o| &o.kind), Some(UciOptionKind::Spin { .. })));
            assert!(matches!(find("Threads").map(|o| &o.kind), Some(UciOptionKind::Spin { .. })));
            assert!(matches!(find("Ponder").map(|o| &o.kind), Some(UciOptionKind::Check { .. })));
            assert!(matches!(find("WeightsFile").map(|o| &o.kind), Some(UciOptionKind::String { .. })));
            // Negative spin bounds (TaskWorkers default -1) must survive.
            match find("TaskWorkers").map(|o| &o.kind) {
                Some(UciOptionKind::Spin { min, .. }) => assert_eq!(*min, -1),
                other => panic!("TaskWorkers must be a spin, got {other:?}"),
            }
        }
    #[cfg(unix)]
    mod process_tests {
        use super::*;

        const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
        const BLACK_FEN: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1";

        static NEXT_ID: AtomicU64 = AtomicU64::new(0);

        fn temp_dir(label: &str) -> PathBuf {
            let dir = std::env::temp_dir().join(format!(
                "knightmare-engine-{label}-{}-{}",
                std::process::id(),
                NEXT_ID.fetch_add(1, Ordering::SeqCst)
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            dir
        }

        fn mock_engine(dir: &Path, body: &str) -> PathBuf {
            let path = dir.join("mock-engine");
            std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        fn channel_sink() -> (EventSink, mpsc::Receiver<EngineEvent>) {
            let (tx, rx) = mpsc::channel();
            let sink: EventSink = Arc::new(move |event| {
                let _ = tx.send(event);
            });
            (sink, rx)
        }

        fn shared_for(path: &Path, sink: EventSink) -> Arc<EngineShared> {
            Arc::new(EngineShared {
                inner: Mutex::new(Inner {
                    child: None,
                    stdin: None,
                    new_game_sent: false,
                }),
                gen: AtomicU64::new(0),
                search_ended: Mutex::new(true),
                search_ended_cv: Condvar::new(),
                emit_lock: Mutex::new(()),
                command_lock: Mutex::new(()),
                lifecycle: Mutex::new(()),
                active: Mutex::new(None),
                options: Mutex::new(DiscoveredOptions::default()),
            desired_options: Mutex::new(std::collections::BTreeMap::new()),
            active_options: Mutex::new(std::collections::BTreeMap::new()),
            applied_epoch: AtomicU64::new(0),
            applied_snapshot: Mutex::new(std::collections::BTreeMap::new()),
                needs_restart: AtomicBool::new(false),
                identity: Mutex::new(IdentityState::default()),
                identity_ready: Mutex::new(false),
                identity_cv: Condvar::new(),
                handshake_ready: Mutex::new(false),
                handshake_cv: Condvar::new(),
                spawn_epoch: AtomicU64::new(0),
                stderr_tail: Mutex::new(VecDeque::new()),
                selected_path: Mutex::new(Some(path.to_path_buf())),
                sink,
                debug_console: Arc::new(AtomicBool::new(false)),
            })
        }

        fn spawn_ready(shared: &Arc<EngineShared>, path: &Path) {
            EngineShared::ensure_spawned(shared, path).expect("engine spawn");
            shared
                .wait_ready(Duration::from_secs(5))
                .expect("engine handshake");
        }

        fn recv_until(
            rx: &mpsc::Receiver<EngineEvent>,
            pred: impl Fn(&EngineEvent) -> bool,
            timeout: Duration,
        ) -> EngineEvent {
            let deadline = Instant::now() + timeout;
            loop {
                let remaining = deadline.saturating_duration_since(Instant::now());
                assert!(
                    !remaining.is_zero(),
                    "timed out waiting for the expected engine event"
                );
                let event = rx.recv_timeout(remaining).expect("engine event");
                if pred(&event) {
                    return event;
                }
            }
        }

        #[test]
        fn probe_completes_the_handshake_and_reports_identity() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-ok");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci) echo "id name Mockfish 1.0"; echo "id author Knightmare tests"; echo "uciok" ;;
    quit) exit 0 ;;
  esac
done
"#,
            );
            let probe = probe_engine(path.to_str().unwrap()).expect("probe");
            assert_eq!(probe.name.as_deref(), Some("Mockfish 1.0"));
            assert_eq!(probe.version.as_deref(), Some("1.0"));
            assert_eq!(probe.author.as_deref(), Some("Knightmare tests"));
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_collects_every_announced_option() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-options");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci)
      echo "id name OptionFish 1.0"
      echo "option name Threads type spin default 2 min 1 max 64"
      echo "option name Move Overhead type spin default 10 min 0 max 5000"
      echo "option name Ponder type check default false"
      echo "option name Backend type combo default cudnn var cudnn var blas"
      echo "option name SyzygyPath type string default <empty>"
      echo "option name Clear Hash type button"
      echo "option name Weird type frobnicator default x"
      echo "uciok"
      ;;
    quit) exit 0 ;;
  esac
done
"#,
            );
            let probe = probe_engine(path.to_str().unwrap()).expect("probe");
            let names: Vec<_> = probe.options.iter().map(|o| o.name.as_str()).collect();
            assert_eq!(
                names,
                [
                    "Threads",
                    "Move Overhead",
                    "Ponder",
                    "Backend",
                    "SyzygyPath",
                    "Clear Hash"
                ],
                "unknown types are skipped without failing the handshake"
            );
            assert_eq!(
                probe.options[0].kind,
                UciOptionKind::Spin {
                    default: 2,
                    min: 1,
                    max: 64,
                }
            );
            assert_eq!(probe.options[1].name, "Move Overhead");
            assert_eq!(probe.options[2].kind, UciOptionKind::Check { default: false });
            assert_eq!(
                probe.options[3].kind,
                UciOptionKind::Combo {
                    default: "cudnn".into(),
                    vars: vec!["cudnn".into(), "blas".into()],
                }
            );
            assert_eq!(
                probe.options[4].kind,
                UciOptionKind::String {
                    default: "<empty>".into(),
                }
            );
            assert_eq!(probe.options[5].kind, UciOptionKind::Button);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_times_out_without_uciok_and_stops_the_process() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-timeout");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  [ "$line" = quit ] && exit 0
done
"#,
            );
            let started = Instant::now();
            let error =
                probe_engine_with_timeout(path.to_str().unwrap(), Duration::from_millis(250))
                    .expect_err("an engine that never answers must fail");
            assert!(
                error.contains("did not complete the UCI handshake"),
                "{error}"
            );
            assert!(error.contains("within"), "{error}");
            assert!(
                started.elapsed() < Duration::from_secs(5),
                "the probe must be bounded"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_reports_an_engine_that_exits_before_the_handshake() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-exit");
            let path = mock_engine(&dir, "read line\nexit 3\n");
            let error = probe_engine_with_timeout(path.to_str().unwrap(), Duration::from_secs(2))
                .expect_err("an early exit must fail the probe");
            assert!(
                error.contains("exited before completing the UCI handshake"),
                "{error}"
            );
            assert!(error.contains('3'), "exit status is missing: {error}");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_includes_stderr_in_the_failure() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-stderr");
            let path = mock_engine(
                &dir,
                r#"
echo "mock engine cannot load its network" >&2
sleep 0.2
read line
exit 2
"#,
            );
            let error = probe_engine_with_timeout(path.to_str().unwrap(), Duration::from_secs(2))
                .expect_err("the engine exits");
            assert!(error.contains("stderr:"), "{error}");
            assert!(error.contains("cannot load its network"), "{error}");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_drains_large_stdout_before_uciok() {
            let _serial = serialize_spawns();
            let dir = temp_dir("probe-buffering");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci)
      echo "id name Buffered 1.0"
      i=0
      while [ "$i" -lt 2000 ]; do
        echo "info string xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx $i"
        i=$((i+1))
      done
      echo "uciok"
      ;;
    quit) exit 0 ;;
  esac
done
"#,
            );
            let probe = probe_engine_with_timeout(path.to_str().unwrap(), Duration::from_secs(10))
                .expect("a chatty engine must not deadlock the probe");
            assert_eq!(probe.name.as_deref(), Some("Buffered 1.0"));
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn probe_rejects_a_non_executable_file() {
            let dir = temp_dir("probe-invalid");
            let path = dir.join("not-an-engine");
            std::fs::write(&path, "not executable").unwrap();
            let error = probe_engine(path.to_str().unwrap()).unwrap_err();
            assert!(error.contains("not executable"), "{error}");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn repeated_start_and_clean_shutdown_leave_no_process_behind() {
            let _serial = serialize_spawns();
            let dir = temp_dir("lifecycle");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
            );
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            for round in 0..3 {
                spawn_ready(&shared, &path);
                assert!(
                    shared.process_alive(),
                    "round {round}: engine must be alive"
                );
                shared.quit_now();
                assert!(
                    !shared.process_alive(),
                    "round {round}: quit must reap the child"
                );
            }
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn respawn_replaces_the_process_and_leaves_the_old_one_dead() {
            let _serial = serialize_spawns();
            let dir = temp_dir("respawn");
            let pids = dir.join("pids");
            let body = format!(
                r#"
echo "$$" >> '{}'
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
                pids.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            EngineShared::respawn(&shared, &path, RESTART_WAIT).expect("respawn");
            shared
                .wait_ready(Duration::from_secs(5))
                .expect("handshake after respawn");
            assert!(shared.process_alive());

            let text = std::fs::read_to_string(&pids).unwrap_or_default();
            let seen: Vec<u32> = text
                .lines()
                .filter_map(|line| line.trim().parse().ok())
                .collect();
            assert_eq!(
                seen.len(),
                2,
                "a controlled restart starts exactly one replacement: {text:?}"
            );
            #[cfg(target_os = "linux")]
            {
                assert!(
                    !std::path::Path::new(&format!("/proc/{}", seen[0])).exists(),
                    "the replaced process must not survive"
                );
                assert!(
                    std::path::Path::new(&format!("/proc/{}", seen[1])).exists(),
                    "the replacement must be the live process"
                );
            }

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn concurrent_ensure_spawned_creates_only_one_process() {
            let _serial = serialize_spawns();
            let dir = temp_dir("single-process");
            let pids = dir.join("pids");
            let body = format!(
                r#"
echo "$$" >> '{}'
sleep 0.2
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
                pids.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);

            let mut handles = Vec::new();
            for _ in 0..8 {
                let shared = Arc::clone(&shared);
                let fallback = path.clone();
                handles.push(std::thread::spawn(move || {
                    EngineShared::ensure_spawned(&shared, &fallback)
                }));
            }
            for handle in handles {
                handle.join().unwrap().expect("ensure_spawned");
            }

            // The child writes its pid on startup; wait for that write.
            let deadline = Instant::now() + Duration::from_secs(2);
            while Instant::now() < deadline
                && std::fs::read_to_string(&pids)
                    .map(|text| text.trim().is_empty())
                    .unwrap_or(true)
            {
                std::thread::sleep(Duration::from_millis(20));
            }
            let contents = std::fs::read_to_string(&pids).unwrap_or_default();
            let pids_seen: Vec<_> = contents
                .lines()
                .filter(|line| !line.trim().is_empty())
                .collect();
            assert_eq!(
                pids_seen.len(),
                1,
                "only one managed process may exist: {contents:?}"
            );

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn unexpected_exit_is_reported_and_marks_the_process_for_restart() {
            let _serial = serialize_spawns();
            let dir = temp_dir("crash");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    go*) exit 7 ;;
  esac
done
"#,
            );
            let (sink, rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);
            shared
                .start_search(1, START_FEN, 1, None, None, None, 1, 16)
                .expect("search starts");

            let failed = recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Status { status, .. } if status == "failed"),
                Duration::from_secs(3),
            );
            match failed {
                EngineEvent::Status { gen, .. } => assert_eq!(gen, 1),
                other => panic!("unexpected event: {other:?}"),
            }
            assert!(
                shared.needs_restart.load(Ordering::SeqCst),
                "a crashed process must be replaced before the next search"
            );
            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn rapid_position_changes_attribute_each_result_to_its_own_search() {
            let _serial = serialize_spawns();
            let dir = temp_dir("rapid");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    go*) echo "info depth 3 multipv 1 score cp 5 nodes 1 time 1 pv e2e4" ;;
    stop) echo "bestmove e2e4 ponder e7e5" ;;
    quit) exit 0 ;;
  esac
done
"#,
            );
            let (sink, rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            shared
                .start_search(1, START_FEN, 1, None, None, None, 1, 16)
                .expect("search 1");
            recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Info { gen: 1, fen: Some(fen), .. } if fen == START_FEN),
                Duration::from_secs(3),
            );

            shared
                .start_search(2, BLACK_FEN, 1, None, None, None, 1, 16)
                .expect("search 2");
            // The old search ends under its own token, never the new one.
            let old = recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Bestmove { gen: 1, .. }),
                Duration::from_secs(3),
            );
            match old {
                EngineEvent::Bestmove { fen, .. } => {
                    assert_eq!(fen.as_deref(), Some(START_FEN));
                }
                other => panic!("unexpected event: {other:?}"),
            }
            recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Info { gen: 2, fen: Some(fen), .. } if fen == BLACK_FEN),
                Duration::from_secs(3),
            );

            // Return to the starting position: it must behave like any other
            // position, with its own generation and FEN.
            shared
                .start_search(3, START_FEN, 1, None, None, None, 1, 16)
                .expect("search 3");
            recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Bestmove { gen: 2, .. }),
                Duration::from_secs(3),
            );
            recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Info { gen: 3, fen: Some(fen), .. } if fen == START_FEN),
                Duration::from_secs(3),
            );

            assert_eq!(shared.stop_search(), StopOutcome::Stopped);
            let last = recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Bestmove { gen: 3, .. }),
                Duration::from_secs(3),
            );
            match last {
                EngineEvent::Bestmove { fen, .. } => {
                    assert_eq!(fen.as_deref(), Some(START_FEN));
                }
                other => panic!("unexpected event: {other:?}"),
            }

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn an_unacknowledged_stop_forces_a_restart_before_the_next_search() {
            let _serial = serialize_spawns();
            let dir = temp_dir("desync");
            let path = mock_engine(
                &dir,
                r#"
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    go*) : ;;
    stop) : ;;
  esac
done
"#,
            );
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);
            shared
                .start_search(1, START_FEN, 1, None, None, None, 1, 16)
                .expect("search starts");

            assert_eq!(shared.stop_search(), StopOutcome::TimedOut);
            assert!(shared.needs_restart.load(Ordering::SeqCst));
            let error = shared
                .start_search(2, BLACK_FEN, 1, None, None, None, 1, 16)
                .expect_err("a desynchronised process must not be reused");
            assert_eq!(error, DESYNC_ERROR);

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn apply_writes_desired_options_and_buttons_once() {
            let _serial = serialize_spawns();
            let dir = temp_dir("apply-options");
            let log = dir.join("lines.log");
            let body = format!(
                r#"
while IFS= read -r line; do
  echo "$line" >> '{}'
  case "$line" in
    uci) echo "option name Threads type spin default 1 min 1 max 64"; echo "option name Backend type combo default cpu var cpu var gpu"; echo "option name Clear Hash type button"; echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
                log.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            shared
                .desired_options
                .lock()
                .unwrap()
                .insert("Threads".into(), "4".into());
            let outcome = apply_desired_shared(&shared, &path, &["Clear Hash".to_string()])
                .expect("apply");
            assert_eq!(outcome.active.get("Threads").map(String::as_str), Some("4"));
            assert_eq!(outcome.active.get("Backend").map(String::as_str), Some("cpu"));
            assert!(outcome.rejected.is_empty(), "{:?}", outcome.rejected);

            // Idempotent: ensuring again writes nothing more.
            ensure_desired_applied(&shared, &path).expect("ensure");
            let text = std::fs::read_to_string(&log).unwrap();
            assert_eq!(
                text.matches("setoption name Threads value 4").count(),
                1,
                "log:\n{text}"
            );
            assert_eq!(text.matches("setoption name Clear Hash").count(), 1);

            // Out-of-range desired values are rejected, never written.
            shared
                .desired_options
                .lock()
                .unwrap()
                .insert("Threads".into(), "999".into());
            let outcome = apply_desired_shared(&shared, &path, &[]).expect("apply invalid");
            assert_eq!(outcome.rejected.len(), 1);
            assert_eq!(outcome.rejected[0].name, "Threads");
            let text = std::fs::read_to_string(&log).unwrap();
            assert!(!text.contains("value 999"), "log:\n{text}");

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn changing_a_restart_required_option_replaces_the_process() {
            let _serial = serialize_spawns();
            let dir = temp_dir("apply-restart");
            let log = dir.join("lines.log");
            let pids = dir.join("pids");
            let body = format!(
                r#"
echo "$$" >> '{}'
while IFS= read -r line; do
  echo "$line" >> '{}'
  case "$line" in
    uci) echo "option name Backend type combo default cpu var cpu var gpu"; echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
                pids.display(),
                log.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            let pid_count = || {
                std::fs::read_to_string(&pids)
                    .unwrap_or_default()
                    .lines()
                    .filter(|line| !line.trim().is_empty())
                    .count()
            };

            // First apply on a fresh process: setoption only, no restart.
            shared
                .desired_options
                .lock()
                .unwrap()
                .insert("Backend".into(), "cpu".into());
            apply_desired_shared(&shared, &path, &[]).expect("first apply");
            assert_eq!(pid_count(), 1);

            // Changing Backend afterwards replaces the process, then applies.
            shared
                .desired_options
                .lock()
                .unwrap()
                .insert("Backend".into(), "gpu".into());
            let outcome = apply_desired_shared(&shared, &path, &[]).expect("backend change");
            assert!(outcome.restarted, "backend change must respawn");
            assert_eq!(outcome.active.get("Backend").map(String::as_str), Some("gpu"));
            assert_eq!(pid_count(), 2, "exactly one replacement process");
            let text = std::fs::read_to_string(&log).unwrap();
            assert!(text.contains("setoption name Backend value gpu"), "log:\n{text}");

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn real_stockfish_accepts_applied_options_and_searches() {
            // CI does not ship the engine binary; the developer checkout does.
            let path = resolve_engine_path();
            if !path.exists() {
                return;
            }
            let _serial = serialize_spawns();
            let (sink, rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            {
                let mut desired = shared.desired_options.lock().unwrap();
                desired.insert("Threads".into(), "2".into());
                desired.insert("Hash".into(), "64".into());
            }
            let outcome = apply_desired_shared(&shared, &path, &[]).expect("real apply");
            assert_eq!(outcome.active.get("Threads").map(String::as_str), Some("2"));
            assert_eq!(outcome.active.get("Hash").map(String::as_str), Some("64"));

            shared
                .start_search(1, START_FEN, 1, Some(200), None, None, 2, 64)
                .expect("search starts");
            let _bestmove = recv_until(
                &rx,
                |event| matches!(event, EngineEvent::Bestmove { gen: 1, .. }),
                Duration::from_secs(10),
            );
            shared.quit_now();
        }

        #[test]
        fn per_search_writes_use_the_engines_announced_option_names() {
            let _serial = serialize_spawns();
            let dir = temp_dir("alias-writes");
            let log = dir.join("lines.log");
            let body = format!(
                r#"
while IFS= read -r line; do
  echo "$line" >> '{}'
  case "$line" in
    uci) echo "option name Threads type spin default 1 min 1 max 64"; echo "option name HashSize type spin default 16 min 1 max 1024"; echo "option name MultiPV type spin default 1 min 1 max 256"; echo uciok ;;
    isready) echo readyok ;;
    go*) echo "bestmove e2e4" ;;
    quit) exit 0 ;;
  esac
done
"#,
                log.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            shared
                .start_search(1, START_FEN, 2, Some(100), None, None, 2, 64)
                .expect("search starts");
            let text = std::fs::read_to_string(&log).unwrap();
            assert!(text.contains("setoption name Threads value 2"), "log:\n{text}");
            assert!(
                text.contains("setoption name HashSize value 64"),
                "the Hash slider value must use the announced alias: {text}"
            );
            assert!(
                !text.contains("setoption name Hash value"),
                "the unannounced spelling must never be written: {text}"
            );
            assert!(text.contains("setoption name MultiPV value 2"), "log:\n{text}");

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn per_search_hash_uses_lc0_ram_limit_option() {
            let _serial = serialize_spawns();
            let dir = temp_dir("lc0-ram-limit-writes");
            let log = dir.join("lines.log");
            let body = format!(
                r#"
while IFS= read -r line; do
  echo "$line" >> '{}'
  case "$line" in
    uci) echo "option name Threads type spin default 0 min 0 max 128"; echo "option name RamLimitMb type spin default 0 min 0 max 100000000"; echo "option name MultiPV type spin default 1 min 1 max 500"; echo uciok ;;
    isready) echo readyok ;;
    go*) echo "bestmove e2e4" ;;
    quit) exit 0 ;;
  esac
done
"#,
                log.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            shared
                .start_search(1, START_FEN, 1, Some(100), None, None, 2, 4096)
                .expect("search starts");
            let text = std::fs::read_to_string(&log).unwrap();
            assert!(
                text.contains("setoption name RamLimitMb value 4096"),
                "Lc0's RamLimitMb is the hash equivalent and must accept >2048 MB: {text}"
            );
            assert!(
                !text.contains("setoption name Hash"),
                "no nonexistent Hash option may be written for Lc0: {text}"
            );

            let wait_for_log = |needle: &str| -> String {
                let deadline = Instant::now() + Duration::from_secs(2);
                loop {
                    let text = std::fs::read_to_string(&log).unwrap_or_default();
                    if text.contains(needle) || Instant::now() >= deadline {
                        return text;
                    }
                    std::thread::sleep(Duration::from_millis(10));
                }
            };

            // 0 means "unlimited" for Lc0 and must be preserved, not forced to
            // Stockfish's 16 MB floor.
            shared
                .start_search(2, START_FEN, 1, Some(100), None, None, 2, 0)
                .expect("search starts with unlimited RAM");
            let text = wait_for_log("setoption name RamLimitMb value 0");
            assert!(
                text.contains("setoption name RamLimitMb value 0"),
                "Lc0's RamLimitMb=0 must be written as-is: {text}"
            );

            // A request above total system RAM is capped at the system limit.
            if let Some(ram) = read_total_ram_mb() {
                let cap = ram.min(u32::MAX as u64) as u32;
                shared
                    .start_search(3, START_FEN, 1, Some(100), None, None, 2, u32::MAX)
                    .expect("search starts with huge RAM request");
                let needle = format!("setoption name RamLimitMb value {cap}");
                let text = wait_for_log(&needle);
                assert!(
                    text.contains(&needle),
                    "Lc0's RamLimitMb must be capped at total system RAM ({cap} MB): {text}"
                );
            }

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn stderr_tail_is_bounded_and_included_in_failure_text() {
            let dir = temp_dir("stderr-tail");
            let path = mock_engine(&dir, "exit 0\n");
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            for index in 0..(STDERR_TAIL_LINES + 5) {
                shared.push_stderr(format!("line {index}"));
            }
            let suffix = shared.stderr_suffix();
            assert!(suffix.contains("stderr:"), "{suffix}");
            assert!(
                suffix.contains(&format!("line {}", STDERR_TAIL_LINES + 4)),
                "{suffix}"
            );
            assert!(!suffix.contains("line 0"), "{suffix}");
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[test]
        fn live_process_discovers_options_and_clears_them_on_respawn() {
            let _serial = serialize_spawns();
            let dir = temp_dir("shared-options");
            let marker = dir.join("announced");
            let body = format!(
                r#"
if [ ! -f '{marker}' ]; then
  echo "option name Threads type spin default 1 min 1 max 8"
  echo "option name Backend type combo default cpu var cpu var gpu"
  touch '{marker}'
fi
while IFS= read -r line; do
  case "$line" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    quit) exit 0 ;;
  esac
done
"#,
                marker = marker.display()
            );
            let path = mock_engine(&dir, &body);
            let (sink, _rx) = channel_sink();
            let shared = shared_for(&path, sink);
            spawn_ready(&shared, &path);

            let options = shared.options.lock().unwrap().snapshot();
            assert_eq!(options.len(), 2);
            assert_eq!(options[0].name, "Threads");
            assert_eq!(options[1].name, "Backend");

            // The replacement announces nothing: the old process's schema must
            // never leak into the new process's configuration.
            EngineShared::respawn(&shared, &path, RESTART_WAIT).expect("respawn");
            shared
                .wait_ready(Duration::from_secs(5))
                .expect("handshake after respawn");
            assert!(
                shared.options.lock().unwrap().snapshot().is_empty(),
                "options are per-process and must be rediscovered"
            );

            shared.quit_now();
            let _ = std::fs::remove_dir_all(&dir);
        }

    }
}

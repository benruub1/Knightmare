// A tiny HTTP server that puts the app in a browser.
//
// The desktop app talks to its Rust backend through Tauri's IPC, which only
// exists inside the webview. A browser has no such channel, so this server
// offers the same commands over HTTP:
//
//   POST /api/invoke   {"command": "db_folder_list", "args": {}}
//   GET  /api/events   server-sent events (engine output, analysis updates)
//   POST /api/emit     {"event": "analysis://update", "payload": {…}}
//
// Every other path is served from the app's own assets (the same files the
// webview loads), so `http://127.0.0.1:8787/` is a complete second front end
// for the running app — same database, same engine, same events.
//
// The server is deliberately small and dependency-free: a listener, one
// thread per connection, and a broadcast list for the event stream. It binds
// to the loopback interface unless the operator asks for more.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc::{sync_channel, SyncSender, TrySendError};
use std::sync::{Arc, Mutex};
use std::thread;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Listener};

use crate::db::{self, DbState};
use crate::engine::{self, EngineState};
use crate::handle::{DbHandle, EngineHandle};

/// Default port for the web front end.
pub const DEFAULT_PORT: u16 = 8787;

/// Per-client event queue. A browser tab that stops reading must not make an
/// unbounded queue grow during a large import; it is disconnected instead.
const EVENT_QUEUE_CAPACITY: usize = 256;

/// The app's events, forwarded to the browsers.
///
/// Tauri's event system has no wildcard listener, so the names the front end
/// subscribes to are listed here. Keep in sync with `ENGINE_EVENT` and
/// `ANALYSIS_EVENT` on the frontend.
const WEB_EVENTS: &[&str] = &[
    "engine://update",
    "analysis://update",
    db::ONLINE_SYNC_EVENT,
    crate::sync::tasks::ONLINE_SYNC_TASK_EVENT,
];

/// How the server was configured.
#[derive(Clone, Debug)]
pub struct WebConfig {
    /// Interface to bind. Defaults to loopback.
    pub host: String,
    /// TCP port. Defaults to [`DEFAULT_PORT`].
    pub port: u16,
}

impl Default for WebConfig {
    fn default() -> Self {
        WebConfig {
            host: "127.0.0.1".to_string(),
            port: DEFAULT_PORT,
        }
    }
}

impl WebConfig {
    /// Read the configuration from the environment:
    /// `KNIGHTMARE_WEB` enables the server, `KNIGHTMARE_WEB_HOST` and
    /// `KNIGHTMARE_WEB_PORT` tune it.
    pub fn from_env() -> Option<WebConfig> {
        let enabled = std::env::var("KNIGHTMARE_WEB")
            .map(|v| !matches!(v.trim(), "" | "0" | "false" | "off"))
            .unwrap_or(false);
        if !enabled {
            return None;
        }
        let mut config = WebConfig::default();
        if let Ok(host) = std::env::var("KNIGHTMARE_WEB_HOST") {
            if !host.trim().is_empty() {
                config.host = host.trim().to_string();
            }
        }
        if let Ok(port) = std::env::var("KNIGHTMARE_WEB_PORT") {
            if let Ok(port) = port.trim().parse::<u16>() {
                config.port = port;
            }
        }
        Some(config)
    }
}

/// Body of `POST /api/invoke`.
#[derive(Debug, Deserialize)]
struct InvokeRequest {
    command: String,
    #[serde(default)]
    args: Value,
}

/// Body of `POST /api/emit`.
#[derive(Debug, Deserialize)]
struct EmitRequest {
    event: String,
    #[serde(default)]
    payload: Value,
}

/// Shared server state.
struct WebState {
    app: AppHandle,
    db: DbHandle,
    engine: EngineHandle,
    /// Connected server-sent-event clients.
    clients: Mutex<Vec<SyncSender<String>>>,
}

/// Start the web server. Returns the address it listens on.
pub fn start(
    app: AppHandle,
    db: Arc<DbState>,
    engine: Arc<EngineState>,
    config: WebConfig,
) -> std::io::Result<String> {
    let listener = TcpListener::bind((config.host.as_str(), config.port))?;
    let address = listener.local_addr()?.to_string();

    let state = Arc::new(WebState {
        app: app.clone(),
        db: DbHandle::new(db),
        engine: EngineHandle::new(engine),
        clients: Mutex::new(Vec::new()),
    });

    // Forward the app's events (engine output, analysis updates) to the
    // browsers. `listen_any` hears an event no matter which target it was
    // emitted for.
    {
        let state = Arc::clone(&state);
        for name in WEB_EVENTS {
            let state = Arc::clone(&state);
            app.listen_any(*name, move |event| {
                let payload: Value = serde_json::from_str(event.payload()).unwrap_or(Value::Null);
                let message = json!({ "event": name, "payload": payload });
                if let Ok(json) = serde_json::to_string(&message) {
                    state.broadcast(&json);
                }
            });
        }
    }

    let accept_state = Arc::clone(&state);
    thread::Builder::new()
        .name("knightmare-web".into())
        .spawn(move || {
            for stream in listener.incoming() {
                let Ok(stream) = stream else { continue };
                let state = Arc::clone(&accept_state);
                let _ = thread::Builder::new()
                    .name("knightmare-web-conn".into())
                    .spawn(move || {
                        if let Err(error) = handle_connection(&state, stream) {
                            eprintln!("[knightmare] web: connection error: {error}");
                        }
                    });
            }
        })?;

    Ok(address)
}

impl WebState {
    /// Send one JSON message to every connected event client.
    fn broadcast(&self, message: &str) {
        let mut clients = self.clients.lock().unwrap_or_else(|p| p.into_inner());
        clients.retain(|client| match client.try_send(message.to_string()) {
            Ok(()) => true,
            Err(TrySendError::Disconnected(_)) => false,
            Err(TrySendError::Full(_)) => {
                eprintln!("[knightmare] web: dropping an event client that stopped reading");
                false
            }
        });
    }

    /// Run one command and return its result as JSON.
    fn dispatch(&self, command: &str, args: Value) -> Result<Value, String> {
        dispatch_command(Some(&self.app), &self.db, &self.engine, command, args)
    }
}

// ------------------------------------------------------------------ routing

/// A parsed HTTP request.
struct Request {
    method: String,
    path: String,
    body: Vec<u8>,
}

fn handle_connection(state: &WebState, mut stream: TcpStream) -> std::io::Result<()> {
    let request = match read_request(&mut stream)? {
        Some(request) => request,
        None => return Ok(()),
    };

    match (request.method.as_str(), request.path.as_str()) {
        ("POST", "/api/invoke") => {
            let response = handle_invoke(state, &request.body);
            write_response(&mut stream, 200, "application/json", &response)
        }
        ("POST", "/api/emit") => {
            let response = handle_emit(state, &request.body);
            write_response(&mut stream, 200, "application/json", &response)
        }
        ("GET", "/api/events") => {
            // The event stream never ends; the browser closes it.
            stream_events(state, stream)
        }
        ("GET", _) => serve_asset(state, &mut stream, &request.path),
        _ => write_response(
            &mut stream,
            405,
            "text/plain; charset=utf-8",
            b"method not allowed",
        ),
    }
}

fn read_request(stream: &mut TcpStream) -> std::io::Result<Option<Request>> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(None);
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET").to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let line = line.trim_end();
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
        }
    }

    let length: usize = headers
        .get("content-length")
        .and_then(|v| v.parse().ok())
        .unwrap_or(0);
    // Ignore the query string: the front end does not use one.
    let path = target.split('?').next().unwrap_or("/").to_string();

    // The biggest request is a PGN import; anything larger is a mistake or
    // an attack, and must not be allocated.
    const MAX_BODY: usize = 64 * 1024 * 1024;
    if length > MAX_BODY {
        return Ok(Some(Request {
            method,
            path,
            body: Vec::new(),
        }));
    }
    let mut body = vec![0u8; length];
    if length > 0 {
        reader.read_exact(&mut body)?;
    }

    Ok(Some(Request { method, path, body }))
}

fn handle_invoke(state: &WebState, body: &[u8]) -> Vec<u8> {
    let request: InvokeRequest = match serde_json::from_slice(body) {
        Ok(request) => request,
        Err(error) => {
            return json_response(
                json!({ "ok": false, "error": format!("invalid request: {error}") }),
            )
        }
    };
    match state.dispatch(&request.command, request.args) {
        Ok(data) => json_response(json!({ "ok": true, "data": data })),
        Err(error) => json_response(json!({ "ok": false, "error": error })),
    }
}

fn handle_emit(state: &WebState, body: &[u8]) -> Vec<u8> {
    let request: EmitRequest = match serde_json::from_slice(body) {
        Ok(request) => request,
        Err(error) => {
            return json_response(
                json!({ "ok": false, "error": format!("invalid request: {error}") }),
            )
        }
    };
    // Emit into the app's event system: the desktop windows see it exactly as
    // they would from the webview, and the event sniffer forwards it to the
    // browsers.
    if let Err(error) = state.app.emit(&request.event, request.payload) {
        return json_response(json!({ "ok": false, "error": error.to_string() }));
    }
    json_response(json!({ "ok": true }))
}

fn json_response(value: Value) -> Vec<u8> {
    serde_json::to_vec(&value)
        .unwrap_or_else(|_| b"{\"ok\":false,\"error\":\"encoding failed\"}".to_vec())
}

fn write_response(
    stream: &mut TcpStream,
    status: u16,
    content_type: &str,
    body: &[u8],
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        _ => "Error",
    };
    let header = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(header.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

/// Serve one of the app's own assets (the same ones the webview loads).
fn serve_asset(state: &WebState, stream: &mut TcpStream, path: &str) -> std::io::Result<()> {
    let asset_path = path.trim_start_matches('/');
    let asset_path = if asset_path.is_empty() {
        "index.html"
    } else {
        asset_path
    };
    // Never serve anything outside the bundled assets.
    if asset_path.contains("..") {
        return write_response(stream, 404, "text/plain; charset=utf-8", b"not found");
    }
    match state.app.asset_resolver().get(asset_path.to_string()) {
        Some(asset) => write_response(stream, 200, &asset.mime_type, &asset.bytes),
        None => write_response(stream, 404, "text/plain; charset=utf-8", b"not found"),
    }
}

/// Hold the connection open and stream events to the browser.
fn stream_events(state: &WebState, mut stream: TcpStream) -> std::io::Result<()> {
    let (sender, receiver) = sync_channel::<String>(EVENT_QUEUE_CAPACITY);
    state
        .clients
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .push(sender);

    stream.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nConnection: keep-alive\r\n\r\n",
    )?;
    stream.flush()?;

    // A browser that goes away closes the socket; the write below then fails
    // and the loop ends, dropping the client from the broadcast list.
    for message in receiver {
        if stream
            .write_all(format!("data: {message}\n\n").as_bytes())
            .is_err()
        {
            break;
        }
        if stream.flush().is_err() {
            break;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------- dispatch

/// Deserialize the arguments of one command and call it.
///
/// Arguments marked `#[serde(default)]` may be missing from the payload;
/// the rest are required, exactly like in Tauri's IPC layer.
macro_rules! call {
    ($args:expr, $command:path, ($($lead:expr),* $(,)?), { $($(#[$meta:meta])* $field:ident : $ty:ty),* $(,)? }) => {{
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Args {
            $($(#[$meta])* $field: $ty),*
        }
        let parsed: Args = serde_json::from_value($args).map_err(|error| error.to_string())?;
        to_value($command($($lead),*, $(parsed.$field),*))
    }};
}

/// Route a command name to its implementation.
///
/// The command list mirrors `tauri::generate_handler!` in `main.rs`; both
/// sides call the same functions, so a command cannot drift between the
/// desktop app and the browser.
///
/// The app handle is optional so the routing can be exercised without a
/// running Tauri runtime (see the tests below); the engine commands need
/// it, the others do not.
fn dispatch_command(
    app: Option<&AppHandle>,
    db: &DbHandle,
    engine: &EngineHandle,
    command: &str,
    args: Value,
) -> Result<Value, String> {
    match command {
        // ------------------------------------------------------------ info
        "db_info" => plain_value(db::db_info(db.clone())),
        "system_info" => plain_value(engine::system_info_blocking()),

        // --------------------------------------------------------- folders
        "db_folder_create" => call!(args, db::db_folder_create, (db.clone(),), {
            name: String,
            #[serde(default)] parent_id: Option<String>,
            #[serde(default)] sort_order: Option<i64>,
        }),
        "db_folder_list" => to_value(db::db_folder_list(db.clone())),
        "db_folder_rename" => call!(args, db::db_folder_rename, (db.clone(),), {
            id: String,
            name: String,
        }),
        "db_folder_set_parent" => call!(args, db::db_folder_set_parent, (db.clone(),), {
            id: String,
            #[serde(default)] parent_id: Option<String>,
        }),
        "db_folder_delete" => call!(args, db::db_folder_delete, (db.clone(),), {
            id: String,
            #[serde(default)] move_to: Option<String>,
        }),

        // --------------------------------------------------------- players
        "db_player_create" => call!(args, db::db_player_create, (db.clone(),), {
            name: String,
            #[serde(default)] notes: Option<String>,
        }),
        "db_player_get" => call!(args, db::db_player_get, (db.clone(),), { id: String }),
        "db_player_list" => call!(args, db::db_player_list, (db.clone(),), {
            #[serde(default)] limit: Option<i64>,
            #[serde(default)] offset: Option<i64>,
        }),
        "db_player_search" => call!(args, db::db_player_search, (db.clone(),), {
            query: String,
            #[serde(default)] limit: Option<i64>,
            #[serde(default)] offset: Option<i64>,
        }),
        "db_player_query" => call!(args, db::db_player_query, (db.clone(),), {
            input: db::PlayerQueryInput,
        }),
        "db_player_statistics" => {
            call!(args, db::db_player_statistics, (db.clone(),), { id: String })
        }
        "db_player_update" => call!(args, db::db_player_update, (db.clone(),), {
            id: String,
            #[serde(default)] name: Option<String>,
            #[serde(default)] notes: Option<Option<String>>,
        }),
        "db_player_delete" => call!(args, db::db_player_delete, (db.clone(),), {
            id: String,
            #[serde(default)] mode: Option<String>,
        }),
        "db_player_merge" => call!(args, db::db_player_merge, (db.clone(),), {
            source_id: String,
            target_id: String,
        }),
        "db_player_duplicates" => to_value(db::db_player_duplicates(db.clone())),
        "db_player_finalize_names" => to_value(db::db_player_finalize_names(db.clone())),

        // ----------------------------------------------------- collections
        "db_collection_create" => call!(args, db::db_collection_create, (db.clone(),), {
            name: String,
            #[serde(default)] folder_id: Option<String>,
            #[serde(default)] description: Option<String>,
            #[serde(default)] parent_id: Option<String>,
            #[serde(default)] classification: Option<String>,
            #[serde(default)] provider: Option<String>,
            #[serde(default)] provider_id: Option<String>,
        }),
        "db_collection_list" => call!(args, db::db_collection_list, (db.clone(),), {
            #[serde(default)] folder_id: Option<String>,
        }),
        "db_collection_get" => call!(args, db::db_collection_get, (db.clone(),), { id: String }),
        "db_collection_update" => call!(args, db::db_collection_update, (db.clone(),), {
            id: String,
            #[serde(default)] name: Option<String>,
            #[serde(default)] description: Option<Option<String>>,
        }),
        "db_collection_edit" => call!(args, db::db_collection_edit, (db.clone(),), {
            id: String,
            edit: db::CollectionEditInput,
        }),
        "db_collection_move" => call!(args, db::db_collection_move, (db.clone(),), {
            id: String,
            #[serde(default)] folder_id: Option<String>,
        }),
        "db_collection_set_parent" => call!(
            args,
            db::db_collection_set_parent,
            (db.clone(),),
            {
                id: String,
                #[serde(default)] parent_id: Option<String>,
            }
        ),
        "db_collection_add_games" => call!(args, db::db_collection_add_games, (db.clone(),), {
            collection_id: String,
            game_ids: Vec<String>,
        }),
        "db_collection_remove_games" => call!(
            args,
            db::db_collection_remove_games,
            (db.clone(),),
            {
                collection_id: String,
                game_ids: Vec<String>,
            }
        ),
        "db_collection_delete" => {
            call!(args, db::db_collection_delete, (db.clone(),), { id: String })
        }
        "db_system_collection_list" => to_value(db::db_system_collection_list(db.clone())),
        "db_system_collection_rename" => {
            call!(args, db::db_system_collection_rename, (db.clone(),), {
                id: String,
                name: String,
            })
        }
        "db_provider_list" => to_value(db::db_provider_list(db.clone())),
        "db_provider_create" => call!(args, db::db_provider_create, (db.clone(),), {
            name: String,
            classification: String,
        }),
        "db_provider_rename" => call!(args, db::db_provider_rename, (db.clone(),), {
            id: String,
            name: String,
        }),
        "db_provider_delete" => call!(args, db::db_provider_delete, (db.clone(),), { id: String }),
        "db_provider_move_games" => call!(args, db::db_provider_move_games, (db.clone(),), {
            source_id: String,
            destination_id: String,
        }),
        "db_game_folder_create" => call!(args, db::db_game_folder_create, (db.clone(),), {
            name: String,
            #[serde(default)] parent_id: Option<String>,
            #[serde(default)] classification: Option<String>,
            #[serde(default)] provider_id: Option<String>,
            #[serde(default)] can_contain_games: Option<bool>,
            #[serde(default)] can_contain_subfolders: Option<bool>,
        }),
        "db_game_folder_delete" => call!(args, db::db_game_folder_delete, (db.clone(),), {
            folder_id: String,
            folder_kind: String,
            mode: String,
            #[serde(default)] destination_id: Option<String>,
        }),
        "db_folder_delete_destination" => call!(
            args,
            db::db_folder_delete_destination,
            (db.clone(),),
            {
                provider_id: String,
                mode: String,
                #[serde(default)] destination_id: Option<String>,
            }
        ),
        "db_folder_delete_container" => call!(
            args,
            db::db_folder_delete_container,
            (db.clone(),),
            {
                collection_id: String,
                mode: String,
                #[serde(default)] destination_id: Option<String>,
            }
        ),

        // ----------------------------------------------------------- games
        "db_game_create" => call!(args, db::db_game_create, (db.clone(),), {
            input: db::GameInput,
            #[serde(default)] collection_id: Option<String>,
            #[serde(default)] provider_id: Option<String>,
            #[serde(default)] classification: Option<String>,
            #[serde(default)] provider: Option<String>,
            #[serde(default)] collection_ids: Option<Vec<String>>,
        }),
        "db_game_get" => call!(args, db::db_game_get, (db.clone(),), { id: String }),
        "db_game_list" => call!(args, db::db_game_list, (db.clone(),), {
            #[serde(default)] collection_id: Option<String>,
            #[serde(default)] limit: Option<i64>,
            #[serde(default)] offset: Option<i64>,
        }),
        "db_game_query" => call!(args, db::db_game_query, (db.clone(),), {
            input: db::GameQueryInput,
        }),
        "db_game_query_ids" => call!(args, db::db_game_query_ids, (db.clone(),), {
            input: db::GameQueryInput,
        }),
        "db_game_export" => call!(args, db::db_game_export, (db.clone(),), {
            input: db::GameQueryInput,
        }),
        "db_metadata_backfill_dry_run" => to_value(db::db_metadata_backfill_dry_run(db.clone())),
        "db_metadata_backfill_run" => to_value(db::db_metadata_backfill_run(db.clone())),
        "db_game_column_values" => call!(args, db::db_game_column_values, (db.clone(),), {
            input: db::GameColumnValuesInput,
        }),
        "db_filter_schema" => to_value(db::db_filter_schema()),
        "db_game_sources" => to_value(db::db_game_sources(db.clone())),
        "db_game_source_counts" => to_value(db::db_game_source_counts(db.clone())),
        "db_game_events" => to_value(db::db_game_events(db.clone())),
        "db_library_tree" => to_value(db::db_library_tree(db.clone())),
        "db_explorer_query" => call!(args, db::db_explorer_query, (db.clone(),), {
            input: db::ExplorerQueryInput,
        }),
        "db_game_update" => call!(args, db::db_game_update, (db.clone(),), {
            input: db::GameUpdateInput,
        }),
        "db_game_participants" => {
            call!(args, db::db_game_participants, (db.clone(),), { game_id: String })
        }
        "db_game_participant_set" => {
            call!(args, db::db_game_participant_set, (db.clone(),), {
                game_id: String,
                color: String,
                #[serde(default)] player_id: Option<String>,
            })
        }
        "db_game_participant_name" => {
            call!(args, db::db_game_participant_name, (db.clone(),), {
                game_id: String,
                color: String,
                name: String,
            })
        }
        "db_game_participants_unassigned" => {
            call!(args, db::db_game_participants_unassigned, (db.clone(),), {
                #[serde(default)] limit: Option<i64>,
                #[serde(default)] offset: Option<i64>,
            })
        }
        "db_game_delete" => call!(args, db::db_game_delete, (db.clone(),), { id: String }),
        "db_game_delete_many" => {
            call!(args, db::db_game_delete_many, (db.clone(),), { ids: Vec<String> })
        }
        "db_game_set_destination" => {
            call!(args, db::db_game_set_destination, (db.clone(),), {
                ids: Vec<String>,
                provider_id: String,
                collection_ids: Vec<String>,
            })
        }
        "db_game_import" => call!(args, db::db_game_import, (db.clone(),), {
            games: Vec<db::GameInput>,
            #[serde(default)] collection_id: Option<String>,
            #[serde(default)] source: Option<String>,
            #[serde(default)] skip_duplicates: Option<bool>,
            #[serde(default)] provider_id: Option<String>,
            #[serde(default)] classification: Option<String>,
            #[serde(default)] provider: Option<String>,
            #[serde(default)] collection_ids: Option<Vec<String>>,
        }),

        // --------------------------------------------------- online accounts
        "db_online_account_create" => call!(args, db::db_online_account_create, (db.clone(),), {
            input: db::OnlineAccountCreateInput,
        }),
        "db_online_account_list" => call!(args, db::db_online_account_list, (db.clone(),), {
            #[serde(default)] player_id: Option<String>,
        }),
        "db_online_account_get" => {
            call!(args, db::db_online_account_get, (db.clone(),), { id: String })
        }
        "db_online_account_update" => call!(args, db::db_online_account_update, (db.clone(),), {
            input: db::OnlineAccountUpdateInput,
        }),
        "db_online_account_delete" => {
            call!(args, db::db_online_account_delete, (db.clone(),), {
                input: db::OnlineAccountDeleteInput,
            })
        }
        "db_online_account_sync_state" => {
            call!(args, db::db_online_account_sync_state, (db.clone(),), {
                account_id: String,
            })
        }
        "db_online_account_sync_state_update" => call!(
            args,
            db::db_online_account_sync_state_update,
            (db.clone(),),
            { input: db::OnlineSyncStateUpdateInput }
        ),
        "db_online_games_import" => call!(args, db::db_online_games_import, (db.clone(),), {
            input: db::OnlineGameImportInput,
        }),
        "db_online_account_verify" => call!(args, db::db_online_account_verify, (db.clone(),), {
            input: db::OnlineAccountVerifyInput,
        }),
        "db_online_games_preview" => call!(args, db::db_online_games_preview, (db.clone(),), {
            input: db::OnlineGamesFetchInput,
        }),
        "db_online_games_sync" => {
            let app = app
                .cloned()
                .ok_or_else(|| "online synchronisation needs a running app".to_string())?;
            call!(args, db::sync_games_blocking, (app, db.clone(),), {
                input: db::OnlineGamesSyncInput,
            })
        }
        "db_online_player_sync" => {
            let app = app
                .cloned()
                .ok_or_else(|| "online synchronisation needs a running app".to_string())?;
            call!(args, db::sync_player_blocking, (app, db.clone(),), {
                input: db::OnlinePlayerSyncInput,
            })
        }
        "db_online_sync_cancel" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                account_id: String,
            }
            let parsed: Args = serde_json::from_value(args).map_err(|error| error.to_string())?;
            to_value(Ok(db::db_online_sync_cancel(parsed.account_id)))
        }
        "db_online_sync_start_account" => {
            let app = app
                .cloned()
                .ok_or_else(|| "online synchronisation needs a running app".to_string())?;
            call!(args, db::db_online_sync_start_account, (app, db.clone(),), {
                input: db::OnlineGamesSyncInput,
            })
        }
        "db_online_sync_start_backfill" => {
            let app = app
                .cloned()
                .ok_or_else(|| "online synchronisation needs a running app".to_string())?;
            call!(args, db::db_online_sync_start_backfill, (app, db.clone(),), {
                input: db::OnlineBackfillInput,
            })
        }
        "db_online_sync_start_player" => {
            let app = app
                .cloned()
                .ok_or_else(|| "online synchronisation needs a running app".to_string())?;
            call!(args, db::db_online_sync_start_player, (app, db.clone(),), {
                input: db::OnlinePlayerSyncInput,
            })
        }
        "db_online_sync_task_status" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
            }
            let parsed: Args = serde_json::from_value(args).map_err(|error| error.to_string())?;
            to_value(Ok(db::db_online_sync_task_status(parsed.task_id)))
        }
        "db_online_sync_task_list" => to_value(Ok(db::db_online_sync_task_list())),
        "db_online_sync_task_cancel" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                task_id: String,
            }
            let parsed: Args = serde_json::from_value(args).map_err(|error| error.to_string())?;
            to_value(Ok(db::db_online_sync_task_cancel(parsed.task_id)))
        }

        // -------------------------------------------------- engine profiles
        "db_engine_profile_register" => {
            call!(args, db::db_engine_profile_register, (db.clone(),), {
                input: db::EngineProfileInput,
            })
        }
        "db_engine_profile_list" => to_value(db::db_engine_profile_list(db.clone())),
        "db_engine_profile_get" => {
            call!(args, db::db_engine_profile_get, (db.clone(),), { id: String })
        }
        "db_engine_profile_update_metadata" => {
            call!(args, db::db_engine_profile_update_metadata, (db.clone(),), {
                input: db::EngineProfileMetadataInput,
            })
        }
        "db_engine_profile_check" => {
            call!(args, db::db_engine_profile_check, (db.clone(),), { id: String })
        }
        "db_engine_profile_observe" => call!(args, db::db_engine_profile_observe, (db.clone(),), {
            id: String,
            observation: db::EngineObservation,
        }),

        // ----------------------------------------------- user engines
        "db_engine_list" => to_value(db::db_engine_list(db.clone())),
        "db_engine_get" => {
            call!(args, db::db_engine_get, (db.clone(),), { id: String })
        }
        "db_engine_create" => {
            call!(args, db::db_engine_create, (db.clone(),), {
                input: db::EngineConfigInput,
            })
        }
        "db_engine_update" => {
            call!(args, db::db_engine_update, (db.clone(),), {
                input: db::EngineConfigUpdate,
            })
        }
        "db_engine_delete" => {
            call!(args, db::db_engine_delete, (db.clone(),), { id: String })
        }
        "db_engine_check" => {
            call!(args, db::db_engine_check, (db.clone(),), { id: String })
        }
        "db_engine_options_get" => {
            call!(args, db::db_engine_options_get, (db.clone(),), { id: String })
        }
        "db_engine_options_set" => {
            call!(args, db::db_engine_options_set, (db.clone(),), {
                input: db::EngineOptionValuesInput,
            })
        }
        "db_engine_options_reset" => {
            call!(args, db::db_engine_options_reset, (db.clone(),), { id: String })
        }

        // ----------------------------------------------- analysis datasets
        "db_analysis_dataset_create" => {
            call!(args, db::db_analysis_dataset_create, (db.clone(),), {
                input: db::AnalysisDatasetInput,
            })
        }
        "db_analysis_dataset_get" => {
            call!(args, db::db_analysis_dataset_get, (db.clone(),), { id: String })
        }
        "db_analysis_dataset_list" => call!(args, db::db_analysis_dataset_list, (db.clone(),), {
            game_id: String,
        }),
        "db_analysis_dataset_list_for_profile" => {
            call!(args, db::db_analysis_dataset_list_for_profile, (db.clone(),), {
                engine_profile_id: String,
            })
        }
        "db_analysis_dataset_incomplete" => {
            to_value(db::db_analysis_dataset_incomplete(db.clone()))
        }
        "db_analysis_dataset_update_status" => {
            call!(args, db::db_analysis_dataset_update_status, (db.clone(),), {
                input: db::AnalysisDatasetStatusInput,
            })
        }
        "db_analysis_dataset_delete" => {
            call!(args, db::db_analysis_dataset_delete, (db.clone(),), {
                id: String,
            })
        }

        // ---------------------------------------- occurrence-based analyses
        "db_game_analysis_save" => {
            call!(args, db::db_game_analysis_save, (db.clone(),), {
                input: db::GameAnalysisSaveInput,
            })
        }
        "db_game_analyses_load" => {
            call!(args, db::db_game_analyses_load, (db.clone(),), {
                game_id: String,
            })
        }
        "db_game_analysis_load" => {
            call!(args, db::db_game_analysis_load, (db.clone(),), {
                analysis_id: String,
            })
        }
        "db_game_analysis_reusable_prefix" => {
            call!(args, db::db_game_analysis_reusable_prefix, (db.clone(),), {
                input: db::ReusablePrefixInput,
            })
        }
        "db_statistics_player_games" => {
            call!(args, db::db_statistics_player_games, (db.clone(),), {
                input: db::PlayerEvaluationGamesInput,
            })
        }

        // -------------------------------------------- position evaluations
        "db_position_evaluation_save" => {
            call!(args, db::db_position_evaluation_save, (db.clone(),), {
                input: db::EvaluationCheckpointInput,
            })
        }
        "db_position_evaluation_accept" => {
            call!(args, db::db_position_evaluation_accept, (db.clone(),), {
                id: String,
            })
        }
        "db_position_evaluation_latest" => {
            call!(args, db::db_position_evaluation_latest, (db.clone(),), {
                analysis_id: String,
                position_key: String,
            })
        }
        "db_position_evaluation_accepted" => {
            call!(args, db::db_position_evaluation_accepted, (db.clone(),), {
                analysis_id: String,
                position_key: String,
            })
        }
        "db_position_evaluation_best" => {
            call!(args, db::db_position_evaluation_best, (db.clone(),), {
                game_id: String,
                engine_profile_id: String,
                position_key: String,
            })
        }
        "db_position_evaluation_best_batch" => {
            call!(args, db::db_position_evaluation_best_batch, (db.clone(),), {
                game_id: String,
                engine_profile_id: String,
                position_keys: Vec<String>,
            })
        }
        "db_position_evaluation_history" => {
            call!(args, db::db_position_evaluation_history, (db.clone(),), {
                analysis_id: String,
                position_key: String,
            })
        }
        "db_position_evaluation_missing" => {
            call!(args, db::db_position_evaluation_missing, (db.clone(),), {
                analysis_id: String,
                positions: Vec<db::PositionStub>,
            })
        }
        "db_position_evaluation_summary" => {
            call!(args, db::db_position_evaluation_summary, (db.clone(),), {
                analysis_id: String,
                position_key: String,
            })
        }
        "db_position_evaluation_requiring_depth" => {
            call!(args, db::db_position_evaluation_requiring_depth, (db.clone(),), {
                analysis_id: String,
                target_depth: u32,
            })
        }

        // ------------------------------------------------------- positions
        "db_position_create" => call!(args, db::db_position_create, (db.clone(),), {
            fen: String,
            #[serde(default)] name: Option<String>,
            #[serde(default)] description: Option<String>,
            #[serde(default)] difficulty: Option<i64>,
            #[serde(default)] folder_id: Option<String>,
            #[serde(default)] tree_pgn: Option<String>,
        }),
        "db_position_query" => call!(args, db::db_position_query, (db.clone(),), {
            input: db::PositionQueryInput,
        }),
        "db_position_get" => call!(args, db::db_position_get, (db.clone(),), { id: String }),
        "db_position_list" => call!(args, db::db_position_list, (db.clone(),), {
            #[serde(default)] folder_id: Option<String>,
            #[serde(default)] tag_id: Option<String>,
            #[serde(default)] stm: Option<String>,
            #[serde(default)] limit: Option<i64>,
            #[serde(default)] offset: Option<i64>,
        }),
        "db_position_update" => call!(args, db::db_position_update, (db.clone(),), {
            input: db::PositionUpdateInput,
        }),
        "db_position_move" => call!(args, db::db_position_move, (db.clone(),), {
            id: String,
            #[serde(default)] folder_id: Option<String>,
        }),
        "db_position_delete" => call!(args, db::db_position_delete, (db.clone(),), { id: String }),

        // --------------------------------------------------------- studies
        "db_study_create" => call!(args, db::db_study_create, (db.clone(),), {
            input: db::StudyCreateInput,
        }),
        "db_study_query" => call!(args, db::db_study_query, (db.clone(),), {
            input: db::StudyQueryInput,
        }),
        "db_study_get" => call!(args, db::db_study_get, (db.clone(),), { id: String }),
        "db_study_update" => call!(args, db::db_study_update, (db.clone(),), {
            input: db::StudyUpdateInput,
        }),
        "db_study_move" => call!(args, db::db_study_move, (db.clone(),), {
            id: String,
            #[serde(default)] folder_id: Option<String>,
        }),
        "db_study_delete" => call!(args, db::db_study_delete, (db.clone(),), { id: String }),
        "db_study_position_add" => call!(args, db::db_study_position_add, (db.clone(),), {
            input: db::StudyPositionCreateInput,
        }),
        "db_study_position_update" => call!(args, db::db_study_position_update, (db.clone(),), {
            input: db::StudyPositionUpdateInput,
        }),
        "db_study_position_remove" => call!(args, db::db_study_position_remove, (db.clone(),), {
            id: String,
        }),
        "db_study_position_reorder" => call!(args, db::db_study_position_reorder, (db.clone(),), {
            study_id: String,
            position_id: String,
            to_index: i64,
        }),

        // ------------------------------------------------------------ tags
        "db_tag_create" => call!(args, db::db_tag_create, (db.clone(),), { name: String }),
        "db_tag_list" => call!(args, db::db_tag_list, (db.clone(),), {
            #[serde(default)] query: Option<String>,
        }),
        "db_tag_list_with_counts" => to_value(db::db_tag_list_with_counts(db.clone())),
        "db_tag_rename" => call!(args, db::db_tag_rename, (db.clone(),), {
            id: String,
            name: String,
        }),
        "db_tag_delete" => call!(args, db::db_tag_delete, (db.clone(),), { id: String }),
        "db_tag_attach" => call!(args, db::db_tag_attach, (db.clone(),), {
            tag_id: String,
            #[serde(default)] position_id: Option<String>,
            #[serde(default)] study_id: Option<String>,
        }),
        "db_tag_detach" => call!(args, db::db_tag_detach, (db.clone(),), {
            tag_id: String,
            #[serde(default)] position_id: Option<String>,
            #[serde(default)] study_id: Option<String>,
        }),
        "db_tag_list_for" => call!(args, db::db_tag_list_for, (db.clone(),), {
            #[serde(default)] position_id: Option<String>,
            #[serde(default)] study_id: Option<String>,
        }),

        // ---------------------------------------------------------- engine
        "engine_analyse" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            call!(args, engine::analyse_blocking, (&app, engine,), {
                gen: u64,
                fen: String,
                multipv: u32,
                #[serde(default)] movetime_ms: Option<u64>,
                #[serde(default)] depth: Option<u32>,
                #[serde(default)] nodes: Option<u64>,
                threads: u32,
                hash_mb: u32,
            })
        }
        "engine_stop" => call!(args, engine::stop_blocking, (engine,), { gen: u64 }),
        "engine_restart" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            call!(args, engine::restart_blocking, (&app, engine,), {
                gen: u64,
                fen: String,
                multipv: u32,
                #[serde(default)] movetime_ms: Option<u64>,
                #[serde(default)] depth: Option<u32>,
                #[serde(default)] nodes: Option<u64>,
                threads: u32,
                hash_mb: u32,
            })
        }
        "engine_quit" => to_value(engine::quit_blocking(engine)),
        "engine_identity" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            call!(args, engine::identity_blocking, (&app, engine,), {
                #[serde(default)] expected_path: Option<String>,
            })
        }
        "engine_options" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            call!(args, engine::options_blocking, (&app, engine,), {
                #[serde(default)] expected_path: Option<String>,
            })
        }
        "engine_configure" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            call!(args, engine::configure_blocking, (&app, engine, db,), {
                input: engine::configuration::apply::ConfigureOptionsInput,
            })
        }
        "engine_select_path" => call!(args, engine::select_path_blocking, (engine,), {
            #[serde(default)] path: Option<String>,
        }),
        "engine_set_debug" => call!(args, engine::set_debug_blocking, (engine,), {
            enabled: bool,
        }),
        "engine_browse" => {
            let app = app
                .cloned()
                .ok_or_else(|| "engine commands need a running app".to_string())?;
            to_value(engine::browse_engine_executable(&app))
        }
        "engine_probe" => {
            #[derive(serde::Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                path: String,
            }
            let parsed: Args = serde_json::from_value(args).map_err(|error| error.to_string())?;
            to_value(engine::probe_blocking(parsed.path))
        }

        other => Err(format!("unknown command: {other}")),
    }
}

/// Turn a command result into JSON.
fn to_value<T: Serialize>(result: Result<T, String>) -> Result<Value, String> {
    let value = result?;
    serde_json::to_value(value).map_err(|error| error.to_string())
}

/// Turn a plain return value into JSON.
fn plain_value<T: Serialize>(value: T) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|error| error.to_string())
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    /// The commands the desktop app registers with Tauri.
    fn tauri_commands() -> Vec<String> {
        let source = include_str!("main.rs");
        let start = source
            .find("tauri::generate_handler![")
            .expect("main.rs must register commands");
        let end = start + source[start..].find(']').expect("handler list must end");
        source[start..end]
            .split(',')
            .map(|entry| entry.trim())
            .filter(|entry| !entry.is_empty())
            .map(|entry| entry.rsplit("::").next().unwrap_or(entry).to_string())
            .collect()
    }

    /// Every command the desktop app exposes must also be reachable over
    /// HTTP, so the browser front end never silently loses a feature.
    #[test]
    fn every_tauri_command_is_reachable_over_http() {
        let db = DbHandle::new(Arc::new(DbState::failed("test database".into())));
        let engine = EngineHandle::new(Arc::new(EngineState::default()));
        let commands = tauri_commands();
        assert!(
            commands.len() > 50,
            "the handler list looks wrong: {commands:?}"
        );
        for command in commands {
            let outcome = dispatch_command(None, &db, &engine, &command, json!({}));
            if let Err(error) = outcome {
                assert!(
                    !error.starts_with("unknown command"),
                    "{command} is registered with Tauri but not handled by the web bridge"
                );
            }
        }
    }

    #[test]
    fn library_tree_and_account_deletion_are_dispatched_with_the_wire_shape() {
        let dir =
            std::env::temp_dir().join(format!("knightmare-web-tree-{}.db", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = DbHandle::new(Arc::new(DbState::open(dir.clone())));
        let engine = EngineHandle::new(Arc::new(EngineState::default()));

        let tree = dispatch_command(None, &db, &engine, "db_library_tree", json!({})).unwrap();
        assert!(tree["roots"].as_array().unwrap().len() >= 3);
        let all = &tree["roots"][0];
        assert_eq!(all["nodeType"], "all");
        assert_eq!(all["gameCount"], 0);

        // The explicit mode is part of the payload; a missing account must
        // produce a domain error, not an argument-deserialization error.
        let error = dispatch_command(
            None,
            &db,
            &engine,
            "db_online_account_delete",
            json!({"input": {"id": "missing", "mode": "keep_games"}}),
        )
        .expect_err("the account must exist");
        assert!(error.contains("online account not found"), "{error}");

        let error = dispatch_command(
            None,
            &db,
            &engine,
            "db_online_account_delete",
            json!({"input": {"id": "missing"}}),
        )
        .expect_err("mode is required");
        assert!(error.contains("missing field `mode`"), "{error}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Folder deletion once failed with `missing field 'folderid'` because the
    /// frontend sent snake_case args. The web bridge (and Tauri IPC) expect
    /// camelCase; lock that contract down for old and new folders alike.
    #[test]
    fn folder_delete_uses_camel_case_wire_args() {
        let dir =
            std::env::temp_dir().join(format!("knightmare-web-folder-{}.db", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = DbHandle::new(Arc::new(DbState::open(dir.clone())));
        let engine = EngineHandle::new(Arc::new(EngineState::default()));

        let wrong = dispatch_command(
            None,
            &db,
            &engine,
            "db_game_folder_delete",
            json!({"folder_id": "missing", "folder_kind": "collection", "mode": "move"}),
        )
        .expect_err("snake_case args must not deserialise");
        assert!(wrong.contains("missing field `folderId`"), "{wrong}");

        let right = dispatch_command(
            None,
            &db,
            &engine,
            "db_game_folder_delete",
            json!({"folderId": "missing", "folderKind": "collection", "mode": "move", "destinationId": null}),
        )
        .expect_err("the folder itself does not exist");
        assert!(!right.contains("missing field"), "{right}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A command nobody knows must fail loudly instead of doing nothing.
    #[test]
    fn unknown_commands_are_rejected() {
        let db = DbHandle::new(Arc::new(DbState::failed("test database".into())));
        let engine = EngineHandle::new(Arc::new(EngineState::default()));
        let error = dispatch_command(None, &db, &engine, "db_nonsense", json!({}))
            .expect_err("unknown commands must fail");
        assert!(
            error.contains("unknown command"),
            "unexpected error: {error}"
        );
    }

    /// The engine commands need a running app; without one they must say so
    /// rather than pretend to have worked.
    #[test]
    fn engine_commands_need_the_app() {
        let db = DbHandle::new(Arc::new(DbState::failed("test database".into())));
        let engine = EngineHandle::new(Arc::new(EngineState::default()));
        let error = dispatch_command(None, &db, &engine, "engine_analyse", json!({}))
            .expect_err("engine commands need the app");
        assert!(error.contains("running app"), "unexpected error: {error}");

        let error = dispatch_command(None, &db, &engine, "engine_browse", json!({}))
            .expect_err("the picker needs the app");
        assert!(error.contains("running app"), "unexpected error: {error}");

        let error = dispatch_command(None, &db, &engine, "engine_options", json!({}))
            .expect_err("option discovery needs the app");
        assert!(error.contains("running app"), "unexpected error: {error}");

        let error = dispatch_command(None, &db, &engine, "engine_configure", json!({}))
            .expect_err("configure needs the app");
        assert!(error.contains("running app"), "unexpected error: {error}");
    }

    /// The web server is opt-in and configured through the environment.
    #[test]
    fn web_config_is_read_from_the_environment() {
        // The environment is process-wide, so the test only asserts the
        // defaults the app falls back to.
        let config = WebConfig::default();
        assert_eq!(config.host, "127.0.0.1");
        assert_eq!(config.port, DEFAULT_PORT);
    }
}

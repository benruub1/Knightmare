// Prevents an extra console window on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod engine;
mod handle;
mod sync;
mod web;

use std::sync::Arc;

use tauri::Manager;

fn main() {
    // WSLg: audio output goes through the RDP pulse bridge at
    // /mnt/wslg/PulseServer, but not every launch shell exports
    // PULSE_SERVER. Without it WebKit/GStreamer falls back to the default
    // XDG pulse socket (/mnt/wslg/runtime-dir/pulse/native), which under
    // WSLg does not reach the Windows output — Web Audio can report
    // successful playback while the result is silent.
    //
    // Set the endpoint here, before tauri::Builder builds the app and
    // initializes the WebKit webview (and before WebKit spawns its
    // GStreamer/audio subprocesses, which inherit this process's
    // environ). Only fill it in when unset or empty so an explicitly
    // configured endpoint is never overwritten.
    const WSLG_SOCKET: &str = "/mnt/wslg/PulseServer";
    let existing = std::env::var("PULSE_SERVER").unwrap_or_default();
    if existing.trim().is_empty() {
        if std::path::Path::new(WSLG_SOCKET).exists() {
            std::env::set_var("PULSE_SERVER", format!("unix:{WSLG_SOCKET}"));
            eprintln!("[knightmare] audio: PULSE_SERVER was unset/empty; using WSLg fallback unix:{WSLG_SOCKET}");
        } else {
            eprintln!(
                "[knightmare] audio: PULSE_SERVER unset and {WSLG_SOCKET} missing; leaving unset"
            );
        }
    } else {
        eprintln!("[knightmare] audio: PULSE_SERVER already set ({existing}); leaving unchanged");
    }
    let builder = tauri::Builder::default();
    // Single instance (release builds only): a second launch exits before
    // setup and focuses the already-open window instead of starting another
    // process with its own engine/database. Debug builds are exempt so
    // `tauri dev` is never blocked by an installed copy. This must be the
    // first plugin registered.
    #[cfg(not(debug_assertions))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
        eprintln!("[knightmare] second launch {argv:?}; focusing the existing window");
        focus_main_window(app);
    }));
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(Arc::new(engine::EngineState::default()))
        .setup(|app| {
            // Open (or create) the library database in the local app data
            // directory. A database from an older build that used the roaming
            // app data directory is imported once, without deleting the old
            // file. A failure never aborts startup: the managed state carries
            // the error and every db command fails with it.
            let db = Arc::new(db::open_app_database(app.handle()));
            let info = db.info();
            if let Some(error) = &info.error {
                eprintln!("[knightmare] db: unavailable: {error}");
            } else {
                eprintln!(
                    "[knightmare] db: {} (schema v{})",
                    info.path, info.schema_version
                );
            }
            app.manage(Arc::clone(&db));

            // The browser front end is opt-in: `KNIGHTMARE_WEB=1` (or
            // `--web` on the command line) starts an HTTP server that serves
            // the same app to any browser on the machine.
            if web_requested() {
                let engine = app.state::<Arc<engine::EngineState>>().inner().clone();
                let config = web::WebConfig::from_env().unwrap_or_default();
                match web::start(app.handle().clone(), db, engine, config) {
                    Ok(address) => eprintln!("[knightmare] web: serving on http://{address}"),
                    Err(err) => eprintln!("[knightmare] web: could not start: {err}"),
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            engine::engine_analyse,
            engine::engine_stop,
            engine::engine_restart,
            engine::engine_quit,
            engine::engine_identity,
            engine::engine_options,
            engine::engine_configure,
            engine::engine_select_path,
            engine::engine_browse,
            engine::engine_probe,
            engine::engine_set_debug,
            engine::system_info,
            db::db_info,
            db::db_folder_create,
            db::db_folder_list,
            db::db_folder_rename,
            db::db_folder_set_parent,
            db::db_game_folder_delete,
            db::db_player_create,
            db::db_player_get,
            db::db_player_list,
            db::db_player_search,
            db::db_player_query,
            db::db_player_statistics,
            db::db_player_update,
            db::db_player_delete,
            db::db_player_merge,
            db::db_player_duplicates,
            db::db_player_finalize_names,
            db::db_collection_create,
            db::db_collection_list,
            db::db_collection_get,
            db::db_collection_update,
            db::db_collection_edit,
            db::db_collection_move,
            db::db_collection_set_parent,
            db::db_collection_add_games,
            db::db_collection_remove_games,
            db::db_collection_delete,
            db::db_system_collection_list,
            db::db_system_collection_rename,
            db::db_provider_list,
            db::db_provider_create,
            db::db_provider_rename,
            db::db_provider_delete,
            db::db_provider_move_games,
            db::db_game_folder_create,
            db::db_folder_delete,
            db::db_folder_delete_destination,
            db::db_folder_delete_container,
            db::db_game_create,
            db::db_game_get,
            db::db_game_list,
            db::db_game_query,
            db::db_game_query_ids,
            db::db_game_export,
            db::db_game_sources,
            db::db_game_source_counts,
            db::db_game_events,
            db::db_library_tree,
            db::db_explorer_query,
            db::db_game_update,
            db::db_game_participants,
            db::db_game_participant_set,
            db::db_game_participant_name,
            db::db_game_participants_unassigned,
            db::db_game_delete,
            db::db_game_delete_many,
            db::db_game_set_destination,
            db::db_game_import,
            db::db_metadata_backfill_dry_run,
            db::db_game_column_values,
            db::db_filter_schema,
            db::db_metadata_backfill_run,
            db::db_online_account_create,
            db::db_online_account_list,
            db::db_online_account_get,
            db::db_online_account_update,
            db::db_online_account_delete,
            db::db_online_account_sync_state,
            db::db_online_account_sync_state_update,
            db::db_online_games_import,
            db::db_online_account_verify,
            db::db_online_games_preview,
            db::db_online_games_sync,
            db::db_online_player_sync,
            db::db_online_sync_cancel,
            db::db_online_sync_start_account,
            db::db_online_sync_start_backfill,
            db::db_online_sync_start_player,
            db::db_online_sync_task_status,
            db::db_online_sync_task_list,
            db::db_online_sync_task_cancel,
            db::db_engine_profile_register,
            db::db_engine_profile_list,
            db::db_engine_profile_get,
            db::db_engine_profile_update_metadata,
            db::db_engine_profile_check,
            db::db_engine_profile_observe,
            db::db_engine_list,
            db::db_engine_get,
            db::db_engine_create,
            db::db_engine_update,
            db::db_engine_delete,
            db::db_engine_check,
            db::db_engine_options_get,
            db::db_engine_options_set,
            db::db_engine_options_reset,
            db::db_analysis_dataset_create,
            db::db_analysis_dataset_get,
            db::db_analysis_dataset_list,
            db::db_analysis_dataset_list_for_profile,
            db::db_analysis_dataset_incomplete,
            db::db_analysis_dataset_update_status,
            db::db_analysis_dataset_delete,
            db::db_game_analysis_save,
            db::db_game_analyses_load,
            db::db_game_analysis_load,
            db::db_game_analysis_reusable_prefix,
            db::db_statistics_player_games,
            db::db_position_evaluation_save,
            db::db_position_evaluation_accept,
            db::db_position_evaluation_latest,
            db::db_position_evaluation_accepted,
            db::db_position_evaluation_best,
            db::db_position_evaluation_best_batch,
            db::db_position_evaluation_history,
            db::db_position_evaluation_missing,
            db::db_position_evaluation_summary,
            db::db_position_evaluation_requiring_depth,
            db::db_position_create,
            db::db_position_get,
            db::db_position_list,
            db::db_position_query,
            db::db_position_update,
            db::db_position_move,
            db::db_position_delete,
            db::db_study_create,
            db::db_study_query,
            db::db_study_get,
            db::db_study_update,
            db::db_study_move,
            db::db_study_delete,
            db::db_study_position_add,
            db::db_study_position_update,
            db::db_study_position_remove,
            db::db_study_position_reorder,
            db::db_tag_create,
            db::db_tag_list,
            db::db_tag_list_with_counts,
            db::db_tag_rename,
            db::db_tag_delete,
            db::db_tag_attach,
            db::db_tag_detach,
            db::db_tag_list_for
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Clicking the macOS dock icon while the app is running reopens
            // (restores/focuses) the existing window rather than launching
            // a new instance.
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = event {
                focus_main_window(app);
            }
            // Kill Stockfish before the process goes away so no orphan search
            // keeps burning CPU after the window closes.
            if let tauri::RunEvent::ExitRequested { .. } = event {
                // Ask every live sync to stop at its next batch boundary. The
                // wait runs on a detached helper so the exit handler never
                // blocks the main loop; committed checkpoints are already on
                // disk and are the resume point for the next launch.
                let tasks = Arc::clone(sync::tasks::registry());
                tasks.cancel_all("application is closing");
                std::thread::spawn(move || tasks.wait_for_idle(std::time::Duration::from_secs(2)));
                if let Some(state) = app.try_state::<Arc<engine::EngineState>>() {
                    state.quit_now();
                }
            }
        });
}

/// Bring the main window forward: unminimize, show, and focus it. Used when
/// a second launch is folded into this instance (single-instance plugin) and
/// on macOS dock reopen. Best-effort: any failure just leaves the window as
/// it was.
// The only callers are cfg-gated (release plugin, macOS reopen), so this is
// unused in debug builds on other platforms.
#[allow(dead_code)]
fn focus_main_window(app: &tauri::AppHandle) {
    let Some(window) = app
        .get_webview_window("main")
        .or_else(|| app.webview_windows().into_values().next())
    else {
        return;
    };
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Is the browser front end requested?
///
/// Either `KNIGHTMARE_WEB=1` in the environment or `--web` on the command
/// line.
fn web_requested() -> bool {
    if std::env::args().any(|arg| arg == "--web") {
        return true;
    }
    std::env::var("KNIGHTMARE_WEB")
        .map(|value| !matches!(value.trim(), "" | "0" | "false" | "off"))
        .unwrap_or(false)
}

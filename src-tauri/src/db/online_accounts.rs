// Online accounts: the online identities (Lichess, Chess.com) linked to
// existing players.
//
// An account is NOT a player. It carries no games of its own and never
// appears in the player list; it only says "this player's games live over
// there, under this username". A player may have several accounts, even
// several on the same platform, and each account keeps its own
// synchronisation history.
//
// Identity: a username is unique per platform, and so is the stable
// provider id once the platform has confirmed the account (a Lichess user
// id, a Chess.com numeric player id). Both are enforced by unique indexes; the checks
// below turn a constraint violation into a readable message.
//
// Deleting an account keeps the games it imported (their
// `imported_via_account_id` becomes NULL). Deleting a player deletes their
// accounts and their checkpoints — the games stay.

use rusqlite::{params, Connection, OptionalExtension};

use super::game_sources;
use super::types::{
    validate_history_limit, OnlineAccount, OnlineAccountCreateInput, OnlineAccountDeleteInput,
    OnlineAccountUpdateInput, OnlineAccountWithState, ACCOUNT_REMOVE_KEEP_GAMES,
    ACCOUNT_REMOVE_REMOVE_GAMES, DEFAULT_INITIAL_HISTORICAL_LIMIT, PLATFORM_VALUES,
};
use super::{now_ms, players};

const ACCOUNT_COLS: &str = "id, player_id, platform, username, username_norm,
  platform_user_id, enabled, initial_historical_limit, created_at, modified_at";

fn row_to_account(row: &rusqlite::Row<'_>) -> rusqlite::Result<OnlineAccount> {
    Ok(OnlineAccount {
        id: row.get(0)?,
        player_id: row.get(1)?,
        platform: row.get(2)?,
        username: row.get(3)?,
        username_norm: row.get(4)?,
        platform_user_id: row.get(5)?,
        enabled: row.get(6)?,
        initial_historical_limit: row.get(7)?,
        created_at: row.get(8)?,
        modified_at: row.get(9)?,
    })
}

/// Usernames are case-insensitive on both platforms; the stored form keeps
/// the user's spelling, the normalized form is what the unique index sees.
fn normalize_username(username: &str) -> String {
    username.trim().to_lowercase()
}

fn check_platform(platform: &str) -> Result<(), String> {
    if PLATFORM_VALUES.contains(&platform) {
        Ok(())
    } else {
        Err(format!(
            "unknown platform '{platform}' (expected one of {})",
            PLATFORM_VALUES.join(", ")
        ))
    }
}

pub fn get(conn: &Connection, id: &str) -> Result<OnlineAccount, String> {
    conn.query_row(
        &format!("SELECT {ACCOUNT_COLS} FROM online_accounts WHERE id = ?1"),
        params![id],
        row_to_account,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("online account not found: {id}"))
}

/// The account with its synchronisation checkpoint.
pub fn get_with_state(conn: &Connection, id: &str) -> Result<OnlineAccountWithState, String> {
    let account = get(conn, id)?;
    let sync = super::sync::state(conn, id)?;
    Ok(OnlineAccountWithState { account, sync })
}

/// Every account, or the accounts of one player. Ordered by player, then
/// platform and username, so the list is stable across calls.
pub fn list(
    conn: &Connection,
    player_id: Option<&str>,
) -> Result<Vec<OnlineAccountWithState>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {ACCOUNT_COLS} FROM online_accounts
             WHERE ?1 IS NULL OR player_id = ?1
             ORDER BY player_id, platform, username_norm"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![player_id], row_to_account)
        .map_err(|e| e.to_string())?;
    let accounts = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    accounts
        .into_iter()
        .map(|account| {
            let sync = super::sync::state(conn, &account.id)?;
            Ok(OnlineAccountWithState { account, sync })
        })
        .collect()
}

/// The accounts of one player that are enabled for synchronisation — the set
/// a player-level sync run walks. Used by the synchronisation orchestrator.
pub fn enabled_for_player(
    conn: &Connection,
    player_id: &str,
) -> Result<Vec<OnlineAccount>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {ACCOUNT_COLS} FROM online_accounts
             WHERE player_id = ?1 AND enabled = 1
             ORDER BY platform, username_norm"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![player_id], row_to_account)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Find an account by the platform's stable id (used to recognise an
/// account that was renamed between runs). Used by the synchronisation
/// orchestrator.
#[allow(dead_code)]
pub fn find_by_identity(
    conn: &Connection,
    platform: &str,
    platform_user_id: &str,
) -> Result<Option<OnlineAccount>, String> {
    conn.query_row(
        &format!(
            "SELECT {ACCOUNT_COLS} FROM online_accounts
             WHERE platform = ?1 AND platform_user_id = ?2"
        ),
        params![platform, platform_user_id],
        row_to_account,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Reject an identity that is already linked to somebody else. The same
/// username may exist on both platforms, and several accounts of one player
/// may sit on the same platform — but one online identity belongs to exactly
/// one player.
fn check_identity_free(
    conn: &Connection,
    platform: &str,
    username_norm: &str,
    platform_user_id: Option<&str>,
    except_id: Option<&str>,
) -> Result<(), String> {
    let clash: Option<(String, String)> = conn
        .query_row(
            "SELECT id, player_id FROM online_accounts
             WHERE platform = ?1 AND username_norm = ?2 AND (?3 IS NULL OR id != ?3)",
            params![platform, username_norm, except_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((_, owner)) = clash {
        let owner_name = players::get(conn, &owner)
            .map(|player| player.name)
            .unwrap_or_else(|_| owner.clone());
        return Err(format!(
            "this {platform} account is already linked to {owner_name}"
        ));
    }
    if let Some(provider_id) = platform_user_id {
        let clash: Option<String> = conn
            .query_row(
                "SELECT id FROM online_accounts
                 WHERE platform = ?1 AND platform_user_id = ?2 AND (?3 IS NULL OR id != ?3)",
                params![platform, provider_id, except_id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if clash.is_some() {
            return Err(format!(
                "this {platform} account is already linked by its platform id"
            ));
        }
    }
    Ok(())
}

/// Create an account for a player. The synchronisation checkpoint is created
/// with it, so an account is always ready to be synced.
/// Associate the still-unassigned participants of this account's games with
/// the account's player. Games imported before the account was linked (or
/// whose owner side was never resolved) follow the manual link; original
/// participant names are untouched.
pub fn link_participants(conn: &Connection, account: &OnlineAccount) -> Result<usize, String> {
    conn.execute(
        "UPDATE game_participants
            SET player_id = ?1, modified_at = ?2
          WHERE player_id IS NULL
            AND game_id IN (SELECT game_id FROM game_sources WHERE account_id = ?3)
            AND LOWER(TRIM(original_name)) = ?4",
        params![account.player_id, now_ms(), account.id, account.username_norm],
    )
    .map_err(|e| e.to_string())
}

pub fn create(
    conn: &Connection,
    input: &OnlineAccountCreateInput,
) -> Result<OnlineAccount, String> {
    check_platform(&input.platform)?;
    let limit = match input.initial_historical_limit {
        Some(value) => validate_history_limit(value)?,
        None => DEFAULT_INITIAL_HISTORICAL_LIMIT,
    };
    let username = input.username.trim();
    if username.is_empty() {
        return Err("username cannot be empty".into());
    }
    // The player must exist: an account is always attached to one.
    players::get(conn, &input.player_id)?;
    let username_norm = normalize_username(username);
    let platform_user_id = input
        .platform_user_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(str::to_string);
    check_identity_free(
        conn,
        &input.platform,
        &username_norm,
        platform_user_id.as_deref(),
        None,
    )?;

    let now = now_ms();
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start transaction: {e}"))?;
    let id: String = tx
        .query_row(
            "INSERT INTO online_accounts
               (player_id, platform, username, username_norm, platform_user_id,
                enabled, initial_historical_limit, created_at, modified_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6, ?7, ?7) RETURNING id",
            params![
                input.player_id,
                input.platform,
                username,
                username_norm,
                platform_user_id,
                limit,
                now
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO online_account_sync_state (online_account_id, updated_at)
         VALUES (?1, ?2)",
        params![id, now],
    )
    .map_err(|e| e.to_string())?;
    // Linking a provider account may reclaim games retained from a previous
    // account with the same stable identity. This happens inside the account
    // transaction so a failed reconnect never leaves a half-linked account.
    game_sources::reconnect_account(
        &tx,
        &id,
        &input.platform,
        platform_user_id.as_deref(),
        &username,
    )?;
    let account = get(&tx, &id)?;
    link_participants(&tx, &account)?;
    tx.commit()
        .map_err(|e| format!("cannot commit account: {e}"))?;
    get(conn, &id)
}

/// Update the username, the platform id, or the enabled flag. Absent fields
/// stay unchanged.
pub fn update(
    conn: &Connection,
    input: &OnlineAccountUpdateInput,
) -> Result<OnlineAccount, String> {
    let mut account = get(conn, &input.id)?;
    if let Some(username) = &input.username {
        let username = username.as_deref().unwrap_or_default().trim();
        if username.is_empty() {
            return Err("username cannot be empty".into());
        }
        account.username = username.to_string();
        account.username_norm = normalize_username(username);
    }
    if let Some(platform_user_id) = &input.platform_user_id {
        account.platform_user_id = platform_user_id
            .as_deref()
            .map(str::trim)
            .filter(|id| !id.is_empty())
            .map(str::to_string);
    }
    if let Some(enabled) = input.enabled {
        account.enabled = enabled;
    }
    if let Some(limit) = input.initial_historical_limit {
        account.initial_historical_limit = validate_history_limit(limit)?;
    }
    check_identity_free(
        conn,
        &account.platform,
        &account.username_norm,
        account.platform_user_id.as_deref(),
        Some(&account.id),
    )?;
    let modified = now_ms();
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start account update: {e}"))?;
    tx.execute(
        "UPDATE online_accounts
            SET username = ?1, username_norm = ?2, platform_user_id = ?3,
                enabled = ?4, initial_historical_limit = ?5, modified_at = ?6
          WHERE id = ?7",
        params![
            account.username.clone(),
            account.username_norm.clone(),
            account.platform_user_id.clone(),
            account.enabled,
            account.initial_historical_limit,
            modified,
            account.id.clone()
        ],
    )
    .map_err(|e| e.to_string())?;
    // A newly attached stable provider id can reconnect retained sources.
    game_sources::reconnect_account(
        &tx,
        &account.id,
        &account.platform,
        account.platform_user_id.as_deref(),
        &account.username,
    )?;
    tx.commit()
        .map_err(|e| format!("cannot commit account update: {e}"))?;
    get(conn, &account.id)
}

/// Delete an account. Its checkpoint goes with it; the games it imported
/// stay in the library (their account link becomes NULL).
#[allow(dead_code)] // retained for repository tests and older callers
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    delete_with_mode(
        conn,
        &OnlineAccountDeleteInput {
            id: id.to_string(),
            mode: ACCOUNT_REMOVE_KEEP_GAMES.to_string(),
        },
    )
}

/// Remove an account with an explicit game policy.
///
/// Source changes, game deletion and the account row are one transaction, so
/// a failure at any step leaves the account and its games exactly as they
/// were. Sync state and archive validators cascade with the account row;
/// game-source provenance snapshots survive because their account reference
/// is nullable.
pub fn delete_with_mode(conn: &Connection, input: &OnlineAccountDeleteInput) -> Result<(), String> {
    let account = get(conn, &input.id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start account removal: {e}"))?;
    match input.mode.as_str() {
        ACCOUNT_REMOVE_KEEP_GAMES => {
            game_sources::detach_account(&tx, &input.id)?;
        }
        ACCOUNT_REMOVE_REMOVE_GAMES => {
            game_sources::remove_account_sources_in(&tx, &account)?;
        }
        other => return Err(format!("unknown account removal mode '{other}'")),
    }
    tx.execute(
        "DELETE FROM online_accounts WHERE id = ?1",
        params![input.id],
    )
    .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit account removal: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{collections, open_test_db, sync, OnlineSyncStateUpdateInput};

    fn player(conn: &Connection, name: &str) -> String {
        players::create(conn, name, None).expect("player").id
    }

    fn create_account(
        conn: &Connection,
        player_id: &str,
        platform: &str,
        username: &str,
    ) -> Result<OnlineAccount, String> {
        create(
            conn,
            &OnlineAccountCreateInput {
                player_id: player_id.to_string(),
                platform: platform.to_string(),
                username: username.to_string(),
                platform_user_id: None,
                initial_historical_limit: None,
            },
        )
    }

    #[test]
    fn an_account_needs_an_existing_player() {
        let conn = open_test_db();
        let error = create_account(&conn, "nobody", "lichess", "john123").unwrap_err();
        assert!(error.contains("player"), "unexpected error: {error}");
    }

    #[test]
    fn an_account_is_created_with_a_synchronisation_checkpoint() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();
        assert_eq!(account.username, "john123");
        assert_eq!(account.username_norm, "john123");
        assert_eq!(account.platform, "lichess");
        assert!(account.enabled);
        assert!(account.platform_user_id.is_none());

        let sync = sync::state(&conn, &account.id).unwrap();
        assert_eq!(sync.sync_status, "idle");
        assert_eq!(sync.games_imported, 0);
        assert!(!sync.initial_import_complete);
        assert!(sync.last_successful_sync.is_none());
    }

    #[test]
    fn an_account_keeps_its_configured_initial_history_limit() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");

        assert_eq!(
            crate::db::types::INITIAL_LIMIT_PRESETS,
            &[1_000, 5_000, 10_000, 25_000, -1]
        );
        let default = create_account(&conn, &player_id, "lichess", "john123").unwrap();
        assert_eq!(
            default.initial_historical_limit,
            DEFAULT_INITIAL_HISTORICAL_LIMIT
        );
        assert_eq!(default.initial_historical_limit, 10_000);

        let custom = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: player_id.clone(),
                platform: "lichess".into(),
                username: "john_custom".into(),
                platform_user_id: None,
                initial_historical_limit: Some(725),
            },
        )
        .unwrap();
        assert_eq!(custom.initial_historical_limit, 725);

        let everything = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: "chesscom".into(),
                username: "john_all".into(),
                platform_user_id: None,
                initial_historical_limit: Some(-1),
            },
        )
        .unwrap();
        assert_eq!(everything.initial_historical_limit, -1);

        let invalid = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: default.player_id.clone(),
                platform: "lichess".into(),
                username: "john_zero".into(),
                platform_user_id: None,
                initial_historical_limit: Some(0),
            },
        )
        .unwrap_err();
        assert!(
            invalid.contains("history limit"),
            "unexpected error: {invalid}"
        );
    }

    #[test]
    fn changing_the_initial_limit_never_touches_games_or_checkpoints() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();

        let report = sync::import_games(
            &conn,
            &crate::db::types::OnlineGameImportInput {
                account_id: account.id.clone(),
                games: vec![crate::db::types::OnlineGameInput {
                    external_game_id: "before-limit-change".into(),
                    pgn: "[White \"John\"]\n[Black \"Opponent\"]\n\n1. e4 1-0".into(),
                    white_name: Some("John".into()),
                    black_name: Some("Opponent".into()),
                    owner_side: Some("white".into()),
                    played_at: Some(1_788_000_000),
                    variant: None,
                }],
                collection_id: None,
                source: None,
            },
        )
        .unwrap();
        assert_eq!(report.imported_games, 1);

        let before = sync::update_state(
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
                backfill_progress: Some(1_200),
                sync_status: Some("running".into()),
                last_error: Some(None),
                games_imported: Some(21),
            },
        )
        .unwrap();

        let updated = update(
            &conn,
            &OnlineAccountUpdateInput {
                id: account.id.clone(),
                username: None,
                platform_user_id: None,
                enabled: None,
                initial_historical_limit: Some(25_000),
            },
        )
        .unwrap();
        assert_eq!(updated.initial_historical_limit, 25_000);

        // The checkpoint is a different row: configuration alone must not
        // import, delete, reset or advance any part of it.
        assert_eq!(sync::state(&conn, &account.id).unwrap(), before);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            collections::get_game(&conn, &report.imported_ids[0])
                .unwrap()
                .external_game_id
                .as_deref(),
            Some("before-limit-change")
        );

        let invalid = update(
            &conn,
            &OnlineAccountUpdateInput {
                id: account.id.clone(),
                username: None,
                platform_user_id: None,
                enabled: None,
                initial_historical_limit: Some(-2),
            },
        )
        .unwrap_err();
        assert!(
            invalid.contains("history limit"),
            "unexpected error: {invalid}"
        );
        assert_eq!(
            get(&conn, &account.id).unwrap().initial_historical_limit,
            25_000
        );
        assert_eq!(sync::state(&conn, &account.id).unwrap(), before);
    }

    #[test]
    fn a_player_may_have_several_accounts_on_the_same_platform() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        create_account(&conn, &player_id, "lichess", "john123").unwrap();
        create_account(&conn, &player_id, "lichess", "john_alt").unwrap();
        create_account(&conn, &player_id, "chesscom", "johnsmith").unwrap();

        let accounts = list(&conn, Some(&player_id)).unwrap();
        assert_eq!(accounts.len(), 3);
        assert_eq!(enabled_for_player(&conn, &player_id).unwrap().len(), 3);
    }

    #[test]
    fn a_player_run_only_selects_that_players_enabled_accounts() {
        let conn = open_test_db();
        let john = player(&conn, "John");
        let peter = player(&conn, "Peter");

        create_account(&conn, &john, "lichess", "john123").unwrap();
        create_account(&conn, &john, "chesscom", "johnsmith").unwrap();
        let disabled = create_account(&conn, &john, "lichess", "john_old").unwrap();
        update(
            &conn,
            &OnlineAccountUpdateInput {
                id: disabled.id,
                username: None,
                platform_user_id: None,
                enabled: Some(false),
                initial_historical_limit: None,
            },
        )
        .unwrap();
        let peter_account = create_account(&conn, &peter, "lichess", "peter123").unwrap();

        let john_accounts = enabled_for_player(&conn, &john).unwrap();
        let names: Vec<&str> = john_accounts
            .iter()
            .map(|account| account.username.as_str())
            .collect();
        assert_eq!(
            names,
            vec!["johnsmith", "john123"],
            "platform, then username"
        );
        assert!(john_accounts
            .iter()
            .all(|account| account.player_id == john));

        let peter_accounts = enabled_for_player(&conn, &peter).unwrap();
        assert_eq!(peter_accounts.len(), 1);
        assert_eq!(
            peter_accounts[0].id, peter_account.id,
            "Peter stays untouched"
        );
    }

    #[test]
    fn one_online_identity_belongs_to_one_player() {
        let conn = open_test_db();
        let john = player(&conn, "John");
        let peter = player(&conn, "Peter");
        create_account(&conn, &john, "lichess", "john123").unwrap();

        let error = create_account(&conn, &peter, "lichess", "john123").unwrap_err();
        assert!(
            error.contains("already linked"),
            "unexpected error: {error}"
        );
        // The same username on another platform is a different identity.
        create_account(&conn, &peter, "chesscom", "john123").unwrap();
    }

    #[test]
    fn usernames_are_compared_case_insensitively() {
        let conn = open_test_db();
        let john = player(&conn, "John");
        let peter = player(&conn, "Peter");
        create_account(&conn, &john, "lichess", "John123").unwrap();
        let error = create_account(&conn, &peter, "lichess", "john123").unwrap_err();
        assert!(
            error.contains("already linked"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn the_platform_id_is_unique_too() {
        let conn = open_test_db();
        let john = player(&conn, "John");
        let peter = player(&conn, "Peter");
        let first = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: john.clone(),
                platform: "lichess".into(),
                username: "john123".into(),
                platform_user_id: Some("42".into()),
                initial_historical_limit: None,
            },
        )
        .unwrap();
        let error = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: peter.clone(),
                platform: "lichess".into(),
                username: "john_renamed".into(),
                platform_user_id: Some("42".into()),
                initial_historical_limit: None,
            },
        )
        .unwrap_err();
        assert!(error.contains("platform id"), "unexpected error: {error}");

        // The same provider id on another platform is a different account.
        create(
            &conn,
            &OnlineAccountCreateInput {
                player_id: peter.clone(),
                platform: "chesscom".into(),
                username: "john123".into(),
                platform_user_id: Some("42".into()),
                initial_historical_limit: None,
            },
        )
        .expect("chesscom account");
        assert_eq!(first.platform_user_id.as_deref(), Some("42"));
    }

    #[test]
    fn an_unknown_platform_is_rejected() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let error = create_account(&conn, &player_id, "chessclub", "john").unwrap_err();
        assert!(
            error.contains("unknown platform"),
            "unexpected error: {error}"
        );
    }

    #[test]
    fn accounts_can_be_disabled_and_re_enabled() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();

        let updated = update(
            &conn,
            &OnlineAccountUpdateInput {
                id: account.id.clone(),
                username: None,
                platform_user_id: None,
                enabled: Some(false),
                initial_historical_limit: None,
            },
        )
        .unwrap();
        assert!(!updated.enabled);
        assert_eq!(enabled_for_player(&conn, &player_id).unwrap().len(), 0);

        let updated = update(
            &conn,
            &OnlineAccountUpdateInput {
                id: account.id,
                username: None,
                platform_user_id: None,
                enabled: Some(true),
                initial_historical_limit: None,
            },
        )
        .unwrap();
        assert!(updated.enabled);
    }

    #[test]
    fn deleting_a_player_removes_their_accounts() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();

        players::delete(&conn, &player_id).unwrap();
        assert!(get(&conn, &account.id).is_err());
        assert!(sync::state(&conn, &account.id).is_err());
    }

    #[test]
    fn deleting_an_account_keeps_its_games() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();

        // Store one game through the online import path, so the game really
        // points at the account.
        let report = super::super::sync::import_games(
            &conn,
            &crate::db::types::OnlineGameImportInput {
                account_id: account.id.clone(),
                games: vec![crate::db::types::OnlineGameInput {
                    external_game_id: "abc123".into(),
                    pgn: "[White \"John\"]\n[Black \"Opponent\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0"
                        .into(),
                    white_name: Some("John".into()),
                    black_name: Some("Opponent".into()),
                    owner_side: Some("white".into()),
                    played_at: None,
                    variant: None,
                }],
                collection_id: None,
                source: None,
            },
        )
        .unwrap();
        assert_eq!(report.imported_games, 1);
        let game_id = report.imported_ids[0].clone();

        delete(&conn, &account.id).unwrap();
        let game = collections::get_game(&conn, &game_id).unwrap();
        assert!(game.pgn.contains("e4"));
        assert!(game.imported_via_account_id.is_none());
        assert_eq!(game.external_game_id.as_deref(), Some("abc123"));
    }

    #[test]
    fn removing_an_account_with_keep_games_detaches_sources_and_deletes_state() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();
        let report = sync::import_games(
            &conn,
            &crate::db::types::OnlineGameImportInput {
                account_id: account.id.clone(),
                games: vec![crate::db::types::OnlineGameInput {
                    external_game_id: "keep-me".into(),
                    pgn: "[White \"John\"]\n[Black \"Opponent\"]\n\n1. e4 1-0".into(),
                    white_name: Some("John".into()),
                    black_name: Some("Opponent".into()),
                    owner_side: Some("white".into()),
                    played_at: None,
                    variant: None,
                }],
                collection_id: None,
                source: None,
            },
        )
        .unwrap();
        let game_id = &report.imported_ids[0];
        sync::update_state(
            &conn,
            &OnlineSyncStateUpdateInput {
                account_id: account.id.clone(),
                sync_status: Some("running".into()),
                ..OnlineSyncStateUpdateInput::default()
            },
        )
        .unwrap();

        delete_with_mode(
            &conn,
            &OnlineAccountDeleteInput {
                id: account.id.clone(),
                mode: ACCOUNT_REMOVE_KEEP_GAMES.into(),
            },
        )
        .unwrap();

        assert!(get(&conn, &account.id).is_err());
        assert!(
            sync::state(&conn, &account.id).is_err(),
            "checkpoint removed"
        );
        let game = collections::get_game(&conn, game_id).unwrap();
        assert_eq!(game.imported_via_account_id, None);
        let sources = game_sources::list_for_game(&conn, game_id).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].account_id, None);
        assert_eq!(sources[0].account_username.as_deref(), Some("john123"));
        assert_eq!(sources[0].provider_game_id.as_deref(), Some("keep-me"));
    }

    #[test]
    fn removing_an_account_with_remove_games_keeps_shared_and_analysed_games() {
        let conn = open_test_db();
        let john = player(&conn, "John");
        let peter = player(&conn, "Peter");
        let first = create_account(&conn, &john, "lichess", "john123").unwrap();
        let second = create_account(&conn, &peter, "lichess", "peter123").unwrap();

        let import = |account_id: &str| {
            sync::import_games(
                &conn,
                &crate::db::types::OnlineGameImportInput {
                    account_id: account_id.to_string(),
                    games: vec![crate::db::types::OnlineGameInput {
                        external_game_id: "shared-game".into(),
                        pgn: "[White \"John\"]\n[Black \"Peter\"]\n\n1. e4 e5 1-0".into(),
                        white_name: Some("John".into()),
                        black_name: Some("Peter".into()),
                        owner_side: if account_id == first.id {
                            Some("white".into())
                        } else {
                            Some("black".into())
                        },
                        played_at: None,
                        variant: None,
                    }],
                    collection_id: None,
                    source: None,
                },
            )
            .unwrap()
        };
        let first_report = import(&first.id);
        let second_report = import(&second.id);
        assert_eq!(second_report.duplicate_games, 1);
        let game_id = &first_report.imported_ids[0];

        let profile_id = crate::db::engine_profiles::register(
            &conn,
            &crate::db::types::EngineProfileInput {
                engine_id: "stockfish".into(),
                engine_name: "Stockfish".into(),
                engine_version: None,
                engine_type: crate::db::types::EngineType::Stockfish,
                executable_ref: "/tmp/stockfish".into(),
                backend: None,
                network_identity: None,
                network_path: None,
                options: Default::default(),
                metadata: None,
            },
        )
        .unwrap()
        .id;
        conn.execute(
            "INSERT INTO analysis_datasets
               (id, game_id, engine_profile_id, policy_name, policy_json,
                configuration_key, dedupe_key, created_at, updated_at)
             VALUES ('analysis-1', ?1, ?2, 'quick', '{}', 'key', 'dedupe', 1, 1)",
            params![game_id, profile_id],
        )
        .unwrap();

        delete_with_mode(
            &conn,
            &OnlineAccountDeleteInput {
                id: first.id.clone(),
                mode: ACCOUNT_REMOVE_REMOVE_GAMES.into(),
            },
        )
        .unwrap();

        assert!(get(&conn, &first.id).is_err());
        assert!(get(&conn, &second.id).is_ok(), "unrelated account survives");
        assert!(collections::get_game(&conn, game_id).is_ok());
        let sources = game_sources::list_for_game(&conn, game_id).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].account_id.as_deref(), Some(second.id.as_str()));
        let analyses: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM analysis_datasets WHERE game_id = ?1",
                params![game_id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(analyses, 1);
    }

    #[test]
    fn a_failed_account_deletion_rolls_back_source_changes() {
        let conn = open_test_db();
        let player_id = player(&conn, "John");
        let account = create_account(&conn, &player_id, "lichess", "john123").unwrap();
        let report = sync::import_games(
            &conn,
            &crate::db::types::OnlineGameImportInput {
                account_id: account.id.clone(),
                games: vec![crate::db::types::OnlineGameInput {
                    external_game_id: "rollback-account".into(),
                    pgn: "[White \"John\"]\n[Black \"Opponent\"]\n\n1. e4 1-0".into(),
                    white_name: Some("John".into()),
                    black_name: Some("Opponent".into()),
                    owner_side: Some("white".into()),
                    played_at: None,
                    variant: None,
                }],
                collection_id: None,
                source: None,
            },
        )
        .unwrap();
        let game_id = &report.imported_ids[0];
        conn.execute(
            "CREATE TRIGGER block_account_delete BEFORE DELETE ON online_accounts
             BEGIN SELECT RAISE(ABORT, 'cannot remove account'); END",
            [],
        )
        .unwrap();

        let error = delete_with_mode(
            &conn,
            &OnlineAccountDeleteInput {
                id: account.id.clone(),
                mode: ACCOUNT_REMOVE_KEEP_GAMES.into(),
            },
        )
        .expect_err("the trigger must abort deletion");
        assert!(error.contains("cannot remove account"));
        assert!(get(&conn, &account.id).is_ok());
        assert_eq!(
            game_sources::list_for_game(&conn, game_id).unwrap()[0]
                .account_id
                .as_deref(),
            Some(account.id.as_str()),
            "the detach rolled back with the account delete"
        );
    }

    #[test]
    fn linking_an_account_reconnects_retained_sources() {
        let conn = open_test_db();
        let game_id = crate::db::collections::create_game(
            &conn,
            None,
            &crate::db::types::GameInput {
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
                pgn: "[White \"John\"]\n[Black \" Opponent\"]\n\n1. e4 1-0".into(),
            },
        )
        .unwrap()
        .id;
        game_sources::insert(
            &conn,
            &game_sources::GameSourceInput {
                game_id: game_id.clone(),
                source_kind: game_sources::SOURCE_ONLINE.into(),
                provider: Some("lichess".into()),
                provider_game_id: Some("reconnect-me".into()),
                account_id: None,
                account_provider_id: Some("stable-id".into()),
                account_username: Some("old-name".into()),
                source_label: Some("lichess:old-name".into()),
            },
        )
        .unwrap();

        let player_id = player(&conn, "John");
        let account = create(
            &conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: "lichess".into(),
                username: "new-name".into(),
                platform_user_id: Some("stable-id".into()),
                initial_historical_limit: None,
            },
        )
        .unwrap();
        let online_sources = game_sources::list_for_game(&conn, &game_id)
            .unwrap()
            .into_iter()
            .filter(|source| source.source_kind == game_sources::SOURCE_ONLINE)
            .collect::<Vec<_>>();
        assert_eq!(online_sources.len(), 1);
        assert_eq!(
            online_sources[0].account_id.as_deref(),
            Some(account.id.as_str()),
            "stable provider id takes precedence over the username snapshot"
        );
    }

    #[test]
    fn linking_an_account_claims_its_games_and_never_follows_a_name_coincidence() {
        let conn = open_test_db();
        // The online username happens to equal another person's canonical name.
        let namesake = player(&conn, "chess_master");
        let owner = player(&conn, "Klaas de Vries");
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, source_platform,
                                external_game_id, white_name, black_name,
                                created_at, modified_at)
             VALUES ('g1', '1. e4 *', 'provider-system-lichess', 'online', 'lichess',
                     'ext-1', 'chess_master', 'Opponent', 1, 1)",
            [],
        )
        .unwrap();
        // The game was imported before the account existed.
        let account = create_account(&conn, &owner, "lichess", "chess_master").unwrap();
        conn.execute(
            "INSERT INTO game_sources
               (game_id, source_kind, provider, account_id, account_username,
                created_at, modified_at)
             VALUES ('g1', 'online', 'lichess', ?1, 'chess_master', 1, 1)",
            params![account.id],
        )
        .unwrap();

        let changed = link_participants(&conn, &account).unwrap();
        assert_eq!(changed, 1, "the owner side of the account's games is claimed");
        let participant: Option<String> = conn
            .query_row(
                "SELECT player_id FROM game_participants WHERE game_id = 'g1' AND color = 'white'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            participant.as_deref(),
            Some(owner.as_str()),
            "the linked account wins over the same-named player"
        );
        assert_ne!(
            participant.as_deref(),
            Some(namesake.as_str()),
            "a username is not a person's name"
        );
    }
}

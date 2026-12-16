// Game provenance as a relationship.
//
// `games` keeps its legacy nullable provenance columns for compatibility and
// deduplication, but a game can now have several independent source rows. A
// source is internal (a game added by hand), a PGN import, or an online import
// from a provider account. Online rows snapshot the provider id and username
// so provenance survives when the account row is removed.
//
// This module contains only repository operations. Commands, importer wiring
// and the virtual library tree are added separately so the schema and its
// safety rules can be tested first.
#![allow(dead_code)] // the command/importer/explorer wiring lands in later increments

use rusqlite::{params, Connection};

use super::types::OnlineAccount;
use super::{now_ms, online_accounts};

pub const SOURCE_INTERNAL: &str = "internal";
pub const SOURCE_PGN: &str = "pgn";
pub const SOURCE_ONLINE: &str = "online";

pub const PROVIDER_LICHESS: &str = "lichess";
pub const PROVIDER_CHESSCOM: &str = "chesscom";

const SOURCE_COLS: &str = "id, game_id, source_kind, provider, provider_game_id,
  account_id, account_provider_id, account_username, source_label,
  created_at, modified_at";

/// One provenance association of one game.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameSource {
    pub id: String,
    pub game_id: String,
    pub source_kind: String,
    pub provider: Option<String>,
    pub provider_game_id: Option<String>,
    pub account_id: Option<String>,
    pub account_provider_id: Option<String>,
    pub account_username: Option<String>,
    pub source_label: Option<String>,
    pub created_at: i64,
    pub modified_at: i64,
}

/// Insert shape for a new source association.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameSourceInput {
    pub game_id: String,
    pub source_kind: String,
    pub provider: Option<String>,
    pub provider_game_id: Option<String>,
    pub account_id: Option<String>,
    pub account_provider_id: Option<String>,
    pub account_username: Option<String>,
    pub source_label: Option<String>,
}

/// Outcome of removing one account's source associations. Game deletion is
/// deliberately conservative; the ids make the decision auditable in tests.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RemovalReport {
    pub sources_removed: usize,
    pub games_deleted: usize,
    pub games_preserved: usize,
    pub deleted_game_ids: Vec<String>,
}

fn row_to_source(row: &rusqlite::Row<'_>) -> rusqlite::Result<GameSource> {
    Ok(GameSource {
        id: row.get(0)?,
        game_id: row.get(1)?,
        source_kind: row.get(2)?,
        provider: row.get(3)?,
        provider_game_id: row.get(4)?,
        account_id: row.get(5)?,
        account_provider_id: row.get(6)?,
        account_username: row.get(7)?,
        source_label: row.get(8)?,
        created_at: row.get(9)?,
        modified_at: row.get(10)?,
    })
}

fn validate_input(input: &GameSourceInput) -> Result<(), String> {
    if input.game_id.trim().is_empty() {
        return Err("a game source needs a game".into());
    }
    match input.source_kind.as_str() {
        SOURCE_INTERNAL | SOURCE_PGN | SOURCE_ONLINE => {}
        other => return Err(format!("unknown game source kind '{other}'")),
    }
    match input.provider.as_deref() {
        None => {}
        Some(PROVIDER_LICHESS) | Some(PROVIDER_CHESSCOM) => {}
        Some(other) => return Err(format!("unknown online provider '{other}'")),
    }
    Ok(())
}

/// Every source association of one game, in stable creation order.
pub fn list_for_game(conn: &Connection, game_id: &str) -> Result<Vec<GameSource>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {SOURCE_COLS} FROM game_sources
              WHERE game_id = ?1 ORDER BY source_kind, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![game_id], row_to_source)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// True when the game still has at least one source association.
pub fn has_sources(conn: &Connection, game_id: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM game_sources WHERE game_id = ?1)",
        params![game_id],
        |row| row.get::<_, bool>(0),
    )
    .map_err(|e| e.to_string())
}

/// Add a source association. Re-adding the same association is a no-op, which
/// makes replayed imports and repeated migration-style backfills idempotent.
pub fn insert(conn: &Connection, input: &GameSourceInput) -> Result<String, String> {
    validate_input(input)?;
    let now = now_ms();
    let normalized_provider = input
        .provider
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    let normalized_provider_game_id = input
        .provider_game_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let normalized_account_id = input
        .account_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let normalized_account_provider_id = input
        .account_provider_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());
    let normalized_account_username = input
        .account_username
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let normalized_label = input
        .source_label
        .as_deref()
        .map(str::trim)
        .filter(|label| !label.is_empty());

    conn.execute(
        "INSERT INTO game_sources
           (game_id, source_kind, provider, provider_game_id, account_id,
            account_provider_id, account_username, source_label,
            created_at, modified_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9)
         ON CONFLICT DO NOTHING",
        params![
            input.game_id.trim(),
            input.source_kind,
            normalized_provider,
            normalized_provider_game_id,
            normalized_account_id,
            normalized_account_provider_id,
            normalized_account_username,
            normalized_label,
            now
        ],
    )
    .map_err(|e| e.to_string())?;

    conn.query_row(
        "SELECT id FROM game_sources
          WHERE game_id = ?1 AND source_kind = ?2
            AND IFNULL(provider, '') = ?3
            AND IFNULL(provider_game_id, '') = ?4
            AND IFNULL(account_id, '') = ?5
            AND IFNULL(account_provider_id, '') = ?6
            AND IFNULL(account_username, '') = ?7
            AND IFNULL(source_label, '') = ?8",
        params![
            input.game_id.trim(),
            input.source_kind,
            normalized_provider.unwrap_or_default(),
            normalized_provider_game_id.unwrap_or_default(),
            normalized_account_id.unwrap_or_default(),
            normalized_account_provider_id.unwrap_or_default(),
            normalized_account_username.unwrap_or_default(),
            normalized_label.unwrap_or_default()
        ],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Detach games from an account without deleting any game or provenance row.
/// Provider ids and usernames remain on the source rows as snapshots.
pub fn detach_account(conn: &Connection, account_id: &str) -> Result<usize, String> {
    conn.execute(
        "UPDATE game_sources SET account_id = NULL, modified_at = ?2
          WHERE account_id = ?1",
        params![account_id, now_ms()],
    )
    .map_err(|e| e.to_string())
}

/// Remove one account's source rows, then delete only those games that no
/// longer have any source, collection or analysis reference. Everything runs
/// in one transaction; the caller removes the account row/state afterwards.
pub fn remove_account_sources(
    conn: &Connection,
    account_id: &str,
) -> Result<RemovalReport, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start account source removal: {e}"))?;
    let account = online_accounts::get(conn, account_id)?;
    let report = remove_account_sources_in(&tx, &account)?;
    tx.commit()
        .map_err(|e| format!("cannot commit account source removal: {e}"))?;
    Ok(report)
}

/// The transactional body of [`remove_account_sources`]. Callers that already
/// own a transaction (the account-removal command) use this variant so the
/// source changes and the account row commit together.
pub(crate) fn remove_account_sources_in(
    conn: &Connection,
    account: &OnlineAccount,
) -> Result<RemovalReport, String> {
    let account_id = account.id.as_str();
    let stable_id = account.platform_user_id.as_deref().unwrap_or("").trim();
    let username = account.username.trim().to_lowercase();
    let source_key = format!("{}:{}", account.platform, username);

    // Match both live source links and retained snapshots. A previous
    // "keep games" removal detaches source rows but leaves the provider id and
    // username behind; without this, "remove games" would only delete games
    // imported after the account was reconnected.
    let matches = "(
        account_id = ?1
        OR (
          account_id IS NULL
          AND provider = ?2
          AND (
            (?3 <> '' AND account_provider_id = ?3)
            OR (IFNULL(account_provider_id, '') = '' AND account_username IS NOT NULL
                AND LOWER(TRIM(account_username)) = ?4)
            OR (IFNULL(account_username, '') = '' AND source_label IS NOT NULL
                AND LOWER(source_label) = ?5)
          )
        )
      )";
    let mut candidates = Vec::new();
    {
        let sql = format!(
            "SELECT DISTINCT game_id FROM game_sources WHERE {matches}
             UNION
             SELECT DISTINCT id FROM games WHERE imported_via_account_id = ?1"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(
                params![
                    account_id,
                    account.platform,
                    stable_id,
                    username,
                    source_key
                ],
                |row| row.get::<_, String>(0),
            )
            .map_err(|e| e.to_string())?;
        for row in rows {
            candidates.push(row.map_err(|e| e.to_string())?);
        }
    }

    let sources_removed = conn
        .execute(
            &format!("DELETE FROM game_sources WHERE {matches}"),
            params![
                account_id,
                account.platform,
                stable_id,
                username,
                source_key
            ],
        )
        .map_err(|e| e.to_string())?;

    let mut deleted_game_ids = Vec::new();
    // Players linked to the removed games are cleaned up below when no game
    // is left for them; collect them while the games still exist.
    let player_candidates = super::players::ids_for_games(conn, &candidates)?;
    for game_id in &candidates {
        let deleted = conn
            .execute(
                "DELETE FROM games
                  WHERE id = ?1
                    AND collection_id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM game_sources gs WHERE gs.game_id = games.id)
                    AND NOT EXISTS (SELECT 1 FROM analysis_datasets ad WHERE ad.game_id = games.id)",
                params![game_id],
            )
            .map_err(|e| e.to_string())?;
        if deleted > 0 {
            deleted_game_ids.push(game_id.clone());
        }
    }
    super::players::prune_without_games(conn, &player_candidates)?;
    Ok(RemovalReport {
        sources_removed,
        games_deleted: deleted_game_ids.len(),
        games_preserved: candidates.len().saturating_sub(deleted_game_ids.len()),
        deleted_game_ids,
    })
}

/// Reconnect retained source rows to a newly linked account.
///
/// Stable provider ids are authoritative. Username matching is only allowed
/// for rows that never had a stable id. Non-null account links are never
/// overwritten, so this is safe to call repeatedly.
pub fn reconnect_account(
    conn: &Connection,
    account_id: &str,
    provider: &str,
    provider_user_id: Option<&str>,
    username: &str,
) -> Result<usize, String> {
    let stable_id = provider_user_id
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .unwrap_or_default();
    let normalized_username = username.trim().to_lowercase();
    if account_id.trim().is_empty() || normalized_username.is_empty() {
        return Ok(0);
    }

    conn.execute(
        "UPDATE game_sources
            SET account_id = ?1, modified_at = ?5
          WHERE account_id IS NULL
            AND provider = ?2
            AND (
              (?3 <> '' AND account_provider_id = ?3)
              OR (IFNULL(account_provider_id, '') = ''
                  AND account_username IS NOT NULL
                  AND LOWER(TRIM(account_username)) = ?4)
            )",
        params![
            account_id,
            provider,
            stable_id,
            normalized_username,
            now_ms()
        ],
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::types::{ExplorerQueryInput, GameQueryInput};
    use crate::db::{collections, open_test_db, players, sync, OnlineAccountCreateInput};

    fn account(conn: &Connection, name: &str, provider_id: Option<&str>) -> String {
        let player_id = players::create(conn, name, None).expect("player").id;
        let platform = if name.starts_with("chess") {
            PROVIDER_CHESSCOM
        } else {
            PROVIDER_LICHESS
        };
        let account = crate::db::online_accounts::create(
            conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: platform.to_string(),
                username: name.to_string(),
                platform_user_id: provider_id.map(str::to_string),
                initial_historical_limit: None,
            },
        )
        .expect("account");
        account.id
    }

    /// Insert a game row directly so source tests control provenance precisely.
    fn game(conn: &Connection, external_id: &str) -> String {
        conn.query_row(
            "INSERT INTO games (id, white_name, black_name, result, pgn,
                                created_at, modified_at)
             VALUES (?1, 'John', 'Opponent', '1-0', ?2, 1, 1)
             RETURNING id",
            params![
                format!("g-{external_id}"),
                format!("[Site \"https://lichess.org/{external_id}\"]\n\n1. e4 1-0")
            ],
            |row| row.get(0),
        )
        .expect("game")
    }

    fn online_source(conn: &Connection, game_id: &str, account_id: &str) -> String {
        let saved = sync::state(conn, account_id).expect("state");
        let account = crate::db::online_accounts::get(conn, account_id).expect("account");
        insert(
            conn,
            &GameSourceInput {
                game_id: game_id.to_string(),
                source_kind: SOURCE_ONLINE.to_string(),
                provider: Some(account.platform.clone()),
                provider_game_id: Some(format!("id-{game_id}")),
                account_id: Some(account_id.to_string()),
                account_provider_id: account.platform_user_id.clone(),
                account_username: Some(account.username.clone()),
                source_label: Some(format!("{}:{}", account.platform, account.username)),
            },
        )
        .expect("source");
        assert_eq!(saved.online_account_id, account_id);
        game_id.to_string()
    }

    #[test]
    fn a_repeated_source_insert_does_not_duplicate_rows() {
        let conn = open_test_db();
        let game_id = game(&conn, "abc123");
        let input = GameSourceInput {
            game_id: game_id.clone(),
            source_kind: SOURCE_INTERNAL.to_string(),
            provider: None,
            provider_game_id: None,
            account_id: None,
            account_provider_id: None,
            account_username: None,
            source_label: None,
        };
        let first = insert(&conn, &input).expect("first");
        let second = insert(&conn, &input).expect("second");
        assert_eq!(first, second);
        assert_eq!(list_for_game(&conn, &game_id).unwrap().len(), 1);
        assert!(has_sources(&conn, &game_id).unwrap());
    }

    #[test]
    fn detach_account_keeps_games_and_provenance_snapshots() {
        let conn = open_test_db();
        let account_id = account(&conn, "lichess_john", Some("stable-john"));
        let game_id = game(&conn, "abc123");
        online_source(&conn, &game_id, &account_id);

        assert_eq!(detach_account(&conn, &account_id).unwrap(), 1);
        let sources = list_for_game(&conn, &game_id).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].account_id, None);
        assert_eq!(
            sources[0].account_provider_id.as_deref(),
            Some("stable-john")
        );
        assert_eq!(sources[0].account_username.as_deref(), Some("lichess_john"));
        assert_eq!(
            collections::get_game(&conn, &game_id).unwrap().id,
            game_id,
            "the game survives a detach"
        );
    }

    #[test]
    fn removing_an_account_deletes_only_unreferenced_online_games() {
        let conn = open_test_db();
        let account_id = account(&conn, "lichess_john", Some("stable-john"));
        let other_id = account(&conn, "chess_other", Some("stable-other"));

        let online_only = game(&conn, "online-only");
        online_source(&conn, &online_only, &account_id);

        let shared = game(&conn, "shared");
        online_source(&conn, &shared, &account_id);
        online_source(&conn, &shared, &other_id);

        let pgn_and_online = game(&conn, "pgn-and-online");
        online_source(&conn, &pgn_and_online, &account_id);
        insert(
            &conn,
            &GameSourceInput {
                game_id: pgn_and_online.clone(),
                source_kind: SOURCE_PGN.to_string(),
                provider: None,
                provider_game_id: None,
                account_id: None,
                account_provider_id: None,
                account_username: None,
                source_label: Some("Extern.pgn".into()),
            },
        )
        .unwrap();

        let internal_and_online = game(&conn, "internal-and-online");
        online_source(&conn, &internal_and_online, &account_id);
        insert(
            &conn,
            &GameSourceInput {
                game_id: internal_and_online.clone(),
                source_kind: SOURCE_INTERNAL.to_string(),
                provider: None,
                provider_game_id: None,
                account_id: None,
                account_provider_id: None,
                account_username: None,
                source_label: None,
            },
        )
        .unwrap();

        let collected = game(&conn, "collected");
        online_source(&conn, &collected, &account_id);
        let collection_id =
            collections::create_collection(&conn, "Tournaments", None, Some("keeps games".into()))
                .unwrap()
                .id;
        conn.execute(
            "UPDATE games SET collection_id = ?2 WHERE id = ?1",
            params![collected, collection_id],
        )
        .unwrap();

        let report = remove_account_sources(&conn, &account_id).unwrap();
        assert_eq!(report.sources_removed, 5);
        assert_eq!(report.games_deleted, 1);
        assert_eq!(report.deleted_game_ids, vec![online_only.clone()]);
        assert_eq!(report.games_preserved, 4);

        assert!(collections::get_game(&conn, &online_only).is_err());
        for id in [&shared, &pgn_and_online, &internal_and_online, &collected] {
            assert!(
                collections::get_game(&conn, id).is_ok(),
                "game {id} survives"
            );
        }
        assert_eq!(list_for_game(&conn, &shared).unwrap().len(), 1);
        assert!(list_for_game(&conn, &pgn_and_online)
            .unwrap()
            .iter()
            .any(|source| source.source_kind == SOURCE_PGN));
        assert!(list_for_game(&conn, &internal_and_online)
            .unwrap()
            .iter()
            .any(|source| source.source_kind == SOURCE_INTERNAL));
    }

    #[test]
    fn an_analysis_reference_keeps_an_online_only_game() {
        let conn = open_test_db();
        let account_id = account(&conn, "lichess_john", Some("stable-john"));
        let game_id = game(&conn, "analysed");
        online_source(&conn, &game_id, &account_id);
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
             VALUES ('dataset-1', ?1, ?2, 'quick', '{}', 'key', 'dedupe', 1, 1)",
            params![game_id, profile_id],
        )
        .unwrap();

        let report = remove_account_sources(&conn, &account_id).unwrap();
        assert_eq!(report.games_deleted, 0);
        assert_eq!(report.games_preserved, 1);
        assert!(collections::get_game(&conn, &game_id).is_ok());
    }

    #[test]
    fn reconnection_prefers_stable_id_and_limits_username_fallback() {
        let conn = open_test_db();
        // Accounts exist first; creating an account already runs the reconnection
        // repository, so sources are inserted afterwards to exercise it directly.
        let wrong_id = account(&conn, "shared-name", Some("new-stable-id"));
        let right_id = account(&conn, "lichess_old", Some("old-stable-id"));
        let game_id = game(&conn, "reconnect");
        insert(
            &conn,
            &GameSourceInput {
                game_id: game_id.clone(),
                source_kind: SOURCE_ONLINE.to_string(),
                provider: Some(PROVIDER_LICHESS.to_string()),
                provider_game_id: Some("provider-game-1".into()),
                account_id: None,
                account_provider_id: Some("old-stable-id".into()),
                account_username: Some("shared-name".into()),
                source_label: Some("lichess:shared-name".into()),
            },
        )
        .unwrap();
        let username_only = game(&conn, "username-only");
        insert(
            &conn,
            &GameSourceInput {
                game_id: username_only.clone(),
                source_kind: SOURCE_ONLINE.to_string(),
                provider: Some(PROVIDER_LICHESS.to_string()),
                provider_game_id: Some("provider-game-2".into()),
                account_id: None,
                account_provider_id: None,
                account_username: Some("shared-name".into()),
                source_label: Some("lichess:shared-name".into()),
            },
        )
        .unwrap();

        // A different stable id with the same username must not claim the row
        // that remembers its original provider id.
        assert_eq!(
            reconnect_account(
                &conn,
                &wrong_id,
                PROVIDER_LICHESS,
                Some("new-stable-id"),
                "shared-name"
            )
            .unwrap(),
            1,
            "only the username-only row is eligible"
        );
        let sources = list_for_game(&conn, &game_id).unwrap();
        assert_eq!(sources[0].account_id, None);
        assert_eq!(
            list_for_game(&conn, &username_only).unwrap()[0]
                .account_id
                .as_deref(),
            Some(wrong_id.as_str())
        );

        // The original stable id reclaims only its own row.
        assert_eq!(
            reconnect_account(
                &conn,
                &right_id,
                PROVIDER_LICHESS,
                Some("old-stable-id"),
                "other-name"
            )
            .unwrap(),
            1
        );
        assert_eq!(
            list_for_game(&conn, &game_id).unwrap()[0]
                .account_id
                .as_deref(),
            Some(right_id.as_str())
        );
    }

    #[test]
    fn the_shared_query_builder_filters_by_source_kind_provider_and_account() {
        let conn = open_test_db();
        let account_id = account(&conn, "lichess_john", Some("stable-john"));

        let internal = game(&conn, "internal");
        insert(
            &conn,
            &GameSourceInput {
                game_id: internal.clone(),
                source_kind: SOURCE_INTERNAL.to_string(),
                provider: None,
                provider_game_id: None,
                account_id: None,
                account_provider_id: None,
                account_username: None,
                source_label: None,
            },
        )
        .unwrap();

        let pgn = game(&conn, "pgn");
        insert(
            &conn,
            &GameSourceInput {
                game_id: pgn.clone(),
                source_kind: SOURCE_PGN.to_string(),
                provider: None,
                provider_game_id: None,
                account_id: None,
                account_provider_id: None,
                account_username: None,
                source_label: Some("Extern.pgn".into()),
            },
        )
        .unwrap();

        let lichess = game(&conn, "lichess");
        online_source(&conn, &lichess, &account_id);
        let chesscom = game(&conn, "chesscom");
        insert(
            &conn,
            &GameSourceInput {
                game_id: chesscom.clone(),
                source_kind: SOURCE_ONLINE.to_string(),
                provider: Some(PROVIDER_CHESSCOM.to_string()),
                provider_game_id: Some("chesscom-game".into()),
                account_id: None,
                account_provider_id: None,
                account_username: Some("chesscom_john".into()),
                source_label: Some("chesscom:chesscom_john".into()),
            },
        )
        .unwrap();

        conn.execute(
            "UPDATE games SET classification = 'online', source_platform = 'lichess' WHERE id = ?1",
            params![lichess],
        )
        .unwrap();
        conn.execute(
            "UPDATE games SET classification = 'online', source_platform = 'chesscom' WHERE id = ?1",
            params![chesscom],
        )
        .unwrap();

        let ids = |input: GameQueryInput| -> Vec<String> {
            let mut found: Vec<String> = collections::query(&conn, &input)
                .unwrap()
                .items
                .into_iter()
                .map(|row| row.id)
                .collect();
            found.sort();
            found
        };
        let mut expected_all = vec![
            internal.clone(),
            pgn.clone(),
            lichess.clone(),
            chesscom.clone(),
        ];
        expected_all.sort();
        assert_eq!(ids(GameQueryInput::default()), expected_all);

        assert_eq!(
            ids(GameQueryInput {
                source_kind: Some(SOURCE_INTERNAL.into()),
                ..GameQueryInput::default()
            }),
            vec![internal]
        );
        assert_eq!(
            ids(GameQueryInput {
                source_kind: Some(SOURCE_PGN.into()),
                ..GameQueryInput::default()
            }),
            vec![pgn]
        );
        assert_eq!(
            ids(GameQueryInput {
                source_kind: Some(SOURCE_ONLINE.into()),
                ..GameQueryInput::default()
            }),
            {
                let mut found = vec![lichess.clone(), chesscom.clone()];
                found.sort();
                found
            }
        );
        assert_eq!(
            ids(GameQueryInput {
                provider: Some(PROVIDER_LICHESS.into()),
                ..GameQueryInput::default()
            }),
            vec![lichess.clone()]
        );
        assert_eq!(
            ids(GameQueryInput {
                provider: Some(PROVIDER_CHESSCOM.into()),
                ..GameQueryInput::default()
            }),
            vec![chesscom]
        );
        assert_eq!(
            ids(GameQueryInput {
                online_account_id: Some(account_id),
                ..GameQueryInput::default()
            }),
            vec![lichess.clone()]
        );
        assert_eq!(
            ids(GameQueryInput {
                online_account_key: Some("lichess:lichess_john".into()),
                ..GameQueryInput::default()
            }),
            vec![lichess]
        );

        assert!(collections::query(
            &conn,
            &GameQueryInput {
                source_kind: Some("bogus".into()),
                ..GameQueryInput::default()
            }
        )
        .is_err());
        assert!(collections::query(
            &conn,
            &GameQueryInput {
                provider: Some("bogus".into()),
                ..GameQueryInput::default()
            }
        )
        .is_err());
    }

    #[test]
    fn the_explorer_reuses_the_library_provenance_filters() {
        let input = ExplorerQueryInput {
            fen: "8/8/8/8/8/8/8/8 w - - 0 1".into(),
            source_kind: Some(SOURCE_ONLINE.into()),
            provider: Some(PROVIDER_LICHESS.into()),
            online_account_id: Some("acc-1".into()),
            online_account_key: Some("lichess:john".into()),
            ..ExplorerQueryInput::default()
        };
        let query = input.game_query();
        assert_eq!(query.source_kind, input.source_kind);
        assert_eq!(query.provider, input.provider);
        assert_eq!(query.online_account_id, input.online_account_id);
        assert_eq!(query.online_account_key, input.online_account_key);
    }

    #[test]
    fn removing_an_account_also_deletes_retained_older_games() {
        let conn = open_test_db();
        let account_id = account(&conn, "lichess_john", Some("stable-john"));
        let saved_account = crate::db::online_accounts::get(&conn, &account_id).unwrap();

        // An older game was detached by an earlier "keep games" removal and
        // never acquired a stable-id snapshot.
        let older = game(&conn, "older");
        insert(
            &conn,
            &GameSourceInput {
                game_id: older.clone(),
                source_kind: SOURCE_ONLINE.into(),
                provider: Some(PROVIDER_LICHESS.into()),
                provider_game_id: Some("older-game".into()),
                account_id: None,
                account_provider_id: None,
                account_username: Some("lichess_john".into()),
                source_label: Some("lichess:lichess_john".into()),
            },
        )
        .unwrap();
        // A newer game is still linked to the reconnected account.
        let newer = game(&conn, "newer");
        online_source(&conn, &newer, &account_id);
        // Another account with a different stable id must be untouched.
        let other_id = account(&conn, "lichess_other", Some("stable-other"));
        let other_game = game(&conn, "other");
        online_source(&conn, &other_game, &other_id);

        let report = remove_account_sources_in(&conn, &saved_account).unwrap();
        assert_eq!(report.games_deleted, 2);
        assert!(report.deleted_game_ids.contains(&older));
        assert!(report.deleted_game_ids.contains(&newer));
        assert!(collections::get_game(&conn, &other_game).is_ok());
        assert_eq!(
            list_for_game(&conn, &other_game).unwrap()[0]
                .account_id
                .as_deref(),
            Some(other_id.as_str())
        );
    }
}

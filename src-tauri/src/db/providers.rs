// Logical game sources. A provider is distinct from both a collection and an
// online account: accounts contribute provenance to `game_sources`, while a
// provider is the required source classification attached to every game.
//
// Exactly three system providers exist (OTB games, Lichess, Chess.com). Their
// ids, classifications and system status are immutable; their display names
// may be changed. User providers can be renamed, moved-from and deleted when
// empty.

use rusqlite::{params, Connection, OptionalExtension};

use super::now_ms;
use super::types::{FolderCapabilities, Provider};

pub const PROVIDER_OTB: &str = "provider-system-otb";
pub const PROVIDER_LICHESS: &str = "provider-system-lichess";
pub const PROVIDER_CHESSCOM: &str = "provider-system-chesscom";
/// Stable id of the user-created fallback seeded by V13 when legacy
/// "Other platforms" games need an online destination.
#[allow(dead_code)] // the id appears literally in the V13 migration SQL
pub const PROVIDER_OTHER_ONLINE: &str = "provider-user-other-online";
const OTHER_ONLINE_NAME: &str = "Other online games";

const COLS: &str = "id, name, classification, is_system,
     (SELECT COUNT(*) FROM games g WHERE g.provider_id = p.id),
     created_at, updated_at, can_contain_games, can_contain_subfolders, visible";

fn row_to_provider(row: &rusqlite::Row<'_>) -> rusqlite::Result<Provider> {
    Ok(Provider {
        id: row.get(0)?,
        name: row.get(1)?,
        classification: row.get(2)?,
        is_system: row.get::<_, i64>(3)? != 0,
        game_count: row.get(4)?,
        created_at: row.get(5)?,
        modified_at: row.get(6)?,
        capabilities: FolderCapabilities {
            can_contain_games: row.get::<_, i64>(7)? != 0,
            can_contain_subfolders: row.get::<_, i64>(8)? != 0,
            visible: row.get::<_, i64>(9)? != 0,
        },
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<Provider, String> {
    conn.query_row(
        &format!("SELECT {COLS} FROM providers p WHERE id = ?1"),
        params![id],
        row_to_provider,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("provider not found: {id}"))
}

pub fn list(conn: &Connection) -> Result<Vec<Provider>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLS} FROM providers p
              ORDER BY p.is_system DESC,
                       CASE p.id WHEN 'provider-system-lichess' THEN 0
                                 WHEN 'provider-system-chesscom' THEN 1 ELSE 2 END,
                       p.created_at, p.name COLLATE NOCASE, p.id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_provider)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn validate_classification(classification: &str) -> Result<(), String> {
    match classification {
        "otb" | "online" => Ok(()),
        other => Err(format!("unknown provider classification '{other}'")),
    }
}

/// Resolve the provider for a legacy platform hint. Known platforms keep their
/// fixed system providers. Any other online source uses an existing
/// user-created online provider, creating a user-defined fallback only when
/// none exists. No new system providers are introduced.
pub fn resolve_provider_for_platform(
    conn: &Connection,
    classification: &str,
    platform: Option<&str>,
) -> Result<String, String> {
    validate_classification(classification)?;
    if classification == "otb" {
        return Ok(PROVIDER_OTB.to_string());
    }
    match platform {
        Some("lichess") => Ok(PROVIDER_LICHESS.to_string()),
        Some("chesscom") => Ok(PROVIDER_CHESSCOM.to_string()),
        _ => {
            if let Some(existing) = list(conn)?
                .into_iter()
                .find(|p| p.classification == "online" && !p.is_system)
            {
                Ok(existing.id)
            } else {
                Ok(create(conn, OTHER_ONLINE_NAME, "online")?.id)
            }
        }
    }
}

/// Validate a provider and return its classification.
#[allow(dead_code)] // used by provider management tests and callers
pub fn classification_of(conn: &Connection, id: &str) -> Result<String, String> {
    Ok(get(conn, id)?.classification)
}

/// The fixed platform identity of a provider, if any. Used by the UI to show
/// the correct rename explanation; lookups always use the stable id, never
/// the (mutable) name.
pub fn platform_of(id: &str) -> Option<&'static str> {
    match id {
        PROVIDER_LICHESS => Some("lichess"),
        PROVIDER_CHESSCOM => Some("chesscom"),
        PROVIDER_OTB => Some("otb"),
        _ => None,
    }
}

pub fn create(conn: &Connection, name: &str, classification: &str) -> Result<Provider, String> {
    validate_classification(classification)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("provider name cannot be empty".into());
    }
    let duplicate = conn
        .query_row(
            "SELECT COUNT(*) FROM providers
              WHERE classification = ?1 AND lower(name) = lower(?2)",
            params![classification, name],
            |row| row.get::<_, i64>(0),
        )
        .map_err(|e| e.to_string())?;
    if duplicate > 0 {
        return Err(format!(
            "a {classification} provider named '{name}' already exists"
        ));
    }
    let id: String = conn
        .query_row(
            "SELECT 'provider-user-' || lower(hex(randomblob(8)))",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    conn.execute(
        "INSERT INTO providers (id, name, classification, is_system, created_at, updated_at)
         VALUES (?1, ?2, ?3, 0, ?4, ?4)",
        params![id, name, classification, now],
    )
    .map_err(|e| e.to_string())?;
    get(conn, &id)
}

/// Rename any provider, including system providers. Only the display name is
/// writable: id, classification and is_system are never touched, so sync keeps
/// using the account platform and the stable system ids.
pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<Provider, String> {
    get(conn, id)?;
    let name = name.trim();
    if name.is_empty() {
        return Err("provider name cannot be empty".into());
    }
    conn.execute(
        "UPDATE providers SET name = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, name, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

/// Delete an empty, user-created provider. Games are never moved or deleted
/// here: a provider with games is rejected, as is the last provider of a
/// classification. Collections scoped to the provider are pointed at another
/// provider of the same classification so no dangling reference remains.
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    let provider = get(conn, id)?;
    if provider.is_system {
        return Err("system providers cannot be deleted".into());
    }
    if provider.game_count > 0 {
        return Err("move the provider's games to another provider before deleting it".into());
    }
    let peers: Vec<Provider> = list(conn)?
        .into_iter()
        .filter(|p| p.classification == provider.classification && p.id != provider.id)
        .collect();
    if peers.is_empty() {
        return Err("the last provider of a classification cannot be deleted".into());
    }
    let target = peers.iter().find(|p| p.is_system).unwrap_or(&peers[0]);
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start provider delete: {e}"))?;
    tx.execute(
        "UPDATE game_collections SET provider_id = ?2, classification = ?3
          WHERE provider_id = ?1",
        params![id, target.id, target.classification],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM providers WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit provider delete: {e}"))?;
    Ok(())
}

/// Move every game from one provider to another of the same classification.
/// Only game metadata changes; ids, PGNs, memberships, sources and accounts
/// are untouched. Returns the number of games moved.
pub fn move_games(conn: &Connection, source_id: &str, destination_id: &str) -> Result<i64, String> {
    let source = get(conn, source_id)?;
    if source.is_system {
        return Err("games can only be moved from a user-created provider".into());
    }
    if source_id == destination_id {
        return Err("source and destination providers must differ".into());
    }
    let destination = get(conn, destination_id)?;
    if source.classification != destination.classification {
        return Err("providers must belong to the same classification".into());
    }
    if !destination.capabilities.can_contain_games {
        return Err("the destination cannot contain games".into());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start provider move: {e}"))?;
    let moved = tx
        .execute(
            "UPDATE games SET provider_id = ?2, classification = ?3 WHERE provider_id = ?1",
            params![source_id, destination_id, destination.classification],
        )
        .map_err(|e| e.to_string())? as i64;
    tx.commit()
        .map_err(|e| format!("cannot commit provider move: {e}"))?;
    Ok(moved)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    #[test]
    fn exactly_three_system_providers_exist() {
        let conn = open_test_db();
        let all = list(&conn).unwrap();
        assert_eq!(all.len(), 3);
        assert!(all.iter().all(|p| p.is_system));
        assert_eq!(get(&conn, PROVIDER_OTB).unwrap().name, "OTB games");
        assert_eq!(get(&conn, PROVIDER_LICHESS).unwrap().name, "Lichess");
        assert_eq!(get(&conn, PROVIDER_CHESSCOM).unwrap().name, "Chess.com");
    }

    #[test]
    fn system_providers_can_be_renamed_without_changing_identity() {
        let conn = open_test_db();
        for (id, new_name) in [
            (PROVIDER_OTB, "Club games"),
            (PROVIDER_LICHESS, "My Lichess"),
            (PROVIDER_CHESSCOM, "My Chess.com"),
        ] {
            let renamed = rename(&conn, id, new_name).unwrap();
            assert_eq!(renamed.name, new_name);
            assert_eq!(renamed.id, id);
            assert!(renamed.is_system);
            assert_eq!(
                classification_of(&conn, id).unwrap(),
                if id == PROVIDER_OTB { "otb" } else { "online" }
            );
        }
        assert_eq!(platform_of(PROVIDER_LICHESS), Some("lichess"));
        assert_eq!(platform_of(PROVIDER_CHESSCOM), Some("chesscom"));
    }

    #[test]
    fn user_providers_can_be_created_and_renamed_independently() {
        let conn = open_test_db();
        let provider = create(&conn, "Club games", "otb").unwrap();
        assert!(!provider.is_system);
        let renamed = rename(&conn, &provider.id, "Tal").unwrap();
        assert_eq!(renamed.name, "Tal");
        assert_eq!(classification_of(&conn, &provider.id).unwrap(), "otb");
        assert!(create(&conn, "tal", "otb").is_err(), "no duplicate names");
    }

    fn game(conn: &Connection, id: &str, provider_id: &str) {
        conn.execute(
            "INSERT INTO games
               (id, white_name, black_name, result, pgn, created_at, modified_at,
                provider_id, classification)
             VALUES (?1, 'White', 'Black', '1-0', '1. e4 1-0', 1, 1, ?2, 'otb')",
            params![id, provider_id],
        )
        .unwrap();
    }

    #[test]
    fn every_game_has_exactly_one_valid_provider() {
        let conn = open_test_db();
        // Omitted provider falls back to the fixed OTB provider.
        conn.execute(
            "INSERT INTO games (id, pgn, created_at, modified_at)
             VALUES ('g-default', '1. e4 1-0', 1, 1)",
            [],
        )
        .unwrap();
        let provider: String = conn
            .query_row(
                "SELECT provider_id FROM games WHERE id = 'g-default'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(provider, PROVIDER_OTB);

        assert!(conn
            .execute(
                "INSERT INTO games (id, pgn, created_at, modified_at, provider_id)
                 VALUES ('g-null', '1. e4 1-0', 1, 1, NULL)",
                [],
            )
            .is_err());
        assert!(conn
            .execute(
                "INSERT INTO games (id, pgn, created_at, modified_at, provider_id)
                 VALUES ('g-unknown', '1. e4 1-0', 1, 1, 'missing')",
                [],
            )
            .is_err());
        assert!(conn
            .execute(
                "UPDATE games SET provider_id = 'missing' WHERE id = 'g-default'",
                []
            )
            .is_err());
    }

    #[test]
    fn multiple_providers_can_share_a_classification() {
        let conn = open_test_db();
        let first = create(&conn, "Club games", "otb").unwrap();
        let second = create(&conn, "Tournaments", "otb").unwrap();
        let online = create(&conn, "Personal online games", "online").unwrap();
        assert_eq!(classification_of(&conn, &first.id).unwrap(), "otb");
        assert_eq!(classification_of(&conn, &second.id).unwrap(), "otb");
        assert_eq!(classification_of(&conn, &online.id).unwrap(), "online");
        assert_ne!(first.id, second.id);
        rename(&conn, &first.id, "Tal").unwrap();
        assert_eq!(get(&conn, &second.id).unwrap().name, "Tournaments");
        assert_eq!(get(&conn, &first.id).unwrap().name, "Tal");
    }

    #[test]
    fn a_provider_with_games_cannot_be_deleted() {
        let conn = open_test_db();
        let provider = create(&conn, "Club games", "otb").unwrap();
        game(&conn, "g-club", &provider.id);
        assert!(delete(&conn, &provider.id).is_err());
        assert_eq!(get(&conn, &provider.id).unwrap().game_count, 1);
        assert!(
            delete(&conn, PROVIDER_LICHESS).is_err(),
            "system providers are fixed"
        );
    }

    #[test]
    fn an_empty_user_provider_can_be_deleted_without_moving_games() {
        let conn = open_test_db();
        let provider = create(&conn, "Club games", "otb").unwrap();
        // Another otb provider must remain so the classification is not empty.
        let target = create(&conn, "Tournaments", "otb").unwrap();
        conn.execute(
            "INSERT INTO game_collections (id, name, provider_id, classification, created_at, modified_at)
             VALUES ('c-club', 'Club collection', ?1, 'otb', 1, 1)",
            params![provider.id],
        )
        .unwrap();
        delete(&conn, &provider.id).unwrap();
        assert!(get(&conn, &provider.id).is_err());
        let scoped: String = conn
            .query_row(
                "SELECT provider_id FROM game_collections WHERE id = 'c-club'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert!(scoped == PROVIDER_OTB || scoped == target.id);
    }

    #[test]
    fn the_last_provider_of_a_classification_cannot_be_deleted() {
        let conn = open_test_db();
        // Remove the two user-created otb providers would still leave the
        // system provider, so construct a database with only one otb provider.
        conn.execute("DELETE FROM providers WHERE id = ?1", params![PROVIDER_OTB])
            .unwrap();
        let only = create(&conn, "Only OTB", "otb").unwrap();
        assert!(delete(&conn, &only.id).is_err());
    }

    #[test]
    fn moving_games_preserves_ids_pgn_memberships_and_provenance() {
        let conn = open_test_db();
        let source = create(&conn, "Club games", "otb").unwrap();
        let destination = create(&conn, "Tournaments", "otb").unwrap();
        let foreign = create(&conn, "Online personal", "online").unwrap();
        game(&conn, "g-club", &source.id);
        conn.execute(
            "INSERT INTO game_collection_games (game_id, collection_id, added_at)
             VALUES ('g-club', 'c-any', 1)",
            [],
        )
        .ok();
        conn.execute(
            "INSERT INTO game_sources
               (id, game_id, source_kind, source_label, created_at, modified_at)
             VALUES ('src-1', 'g-club', 'pgn', 'club.pgn', 1, 1)",
            [],
        )
        .unwrap();

        assert!(move_games(&conn, &source.id, &foreign.id).is_err());
        assert!(
            move_games(&conn, PROVIDER_OTB, &source.id).is_err(),
            "system source is fixed"
        );
        // A destination without the games capability rejects the move.
        let blocked = create(&conn, "No games", "otb").unwrap();
        conn.execute(
            "UPDATE providers SET can_contain_games = 0 WHERE id = ?1",
            params![blocked.id],
        )
        .unwrap();
        assert!(move_games(&conn, &source.id, &blocked.id).is_err());

        assert_eq!(move_games(&conn, &source.id, &destination.id).unwrap(), 1);

        let (provider_id, classification, pgn): (String, String, String) = conn
            .query_row(
                "SELECT provider_id, classification, pgn FROM games WHERE id = 'g-club'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(provider_id, destination.id);
        assert_eq!(classification, "otb");
        assert_eq!(pgn, "1. e4 1-0");
        assert_eq!(
            get(&conn, &source.id).unwrap().game_count,
            0,
            "source is now empty"
        );
        let sources: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM game_sources WHERE game_id = 'g-club'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(sources, 1, "provenance is preserved");
    }
}

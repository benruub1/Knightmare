// Transactional folder deletion operations. "Folder" is a UI concept: a
// destination is backed by a provider, an organizational folder by a row in
// game_collections. Games are never deleted implicitly — permanent deletion is
// an explicit mode selected by the caller.

use rusqlite::{params, Connection};

use super::collections;
use super::providers;

pub const PROTECTED_PROVIDERS: &[&str] =
    &[providers::PROVIDER_LICHESS, providers::PROVIDER_CHESSCOM];

#[derive(Clone, Debug, PartialEq)]
pub enum DestinationDeletion {
    /// Move every game in the destination to another compatible destination.
    Move { destination_id: String },
    /// Explicitly and permanently remove every game in the destination.
    DeleteGames,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ContainerDeletion {
    Move {
        destination_id: String,
    },
    DeleteGames,
    /// Delete only this folder: immediate children move up one level and
    /// every game stays in its existing destination.
    PromoteChildren,
}

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDeleteReport {
    pub games_moved: i64,
    pub games_deleted: i64,
    pub folders_deleted: i64,
    pub children_promoted: i64,
}

fn game_ids_for_provider(conn: &Connection, provider_id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare("SELECT id FROM games WHERE provider_id = ?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![provider_id], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn game_ids_for_collections(conn: &Connection, ids: &[String]) -> Result<Vec<String>, String> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found = Vec::new();
    for id in ids {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT g.id FROM games g
                  LEFT JOIN game_collection_games m ON m.game_id = g.id
                 WHERE g.collection_id = ?1 OR m.collection_id = ?1 ORDER BY g.id",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            let id = row.map_err(|e| e.to_string())?;
            if !found.contains(&id) {
                found.push(id);
            }
        }
    }
    Ok(found)
}

fn move_games_in_tx(
    tx: &Connection,
    game_ids: &[String],
    destination_id: &str,
) -> Result<i64, String> {
    let destination = providers::get(tx, destination_id)?;
    if !destination.capabilities.can_contain_games {
        return Err("the destination cannot contain games".into());
    }
    let mut moved = 0i64;
    for id in game_ids {
        moved += tx
            .execute(
                "UPDATE games SET provider_id = ?2, classification = ?3 WHERE id = ?1",
                params![id, destination.id, destination.classification],
            )
            .map_err(|e| e.to_string())? as i64;
    }
    Ok(moved)
}

fn delete_games_in_tx(tx: &Connection, game_ids: &[String]) -> Result<i64, String> {
    // Remember the linked players before the games vanish: rows left without a
    // single game are removed from the player list as well.
    let mut deleted = 0i64;
    for id in game_ids {
        deleted += tx
            .execute("DELETE FROM games WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())? as i64;
    }
    crate::db::players::prune_players_without_games(tx)?;
    Ok(deleted)
}

/// Delete an empty or populated destination (provider).
pub fn delete_destination(
    conn: &Connection,
    provider_id: &str,
    mode: DestinationDeletion,
) -> Result<FolderDeleteReport, String> {
    let provider = providers::get(conn, provider_id)?;
    if PROTECTED_PROVIDERS.contains(&provider_id) {
        return Err("this destination is required and cannot be deleted".into());
    }
    if let DestinationDeletion::Move { destination_id } = &mode {
        if destination_id == provider_id {
            return Err("source and destination must differ".into());
        }
        let target = providers::get(conn, destination_id)?;
        if target.classification != provider.classification {
            return Err("the destination must have the same classification".into());
        }
    }

    let games = game_ids_for_provider(conn, provider_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start destination delete: {e}"))?;
    let mut report = FolderDeleteReport::default();
    match mode {
        DestinationDeletion::Move { destination_id } => {
            report.games_moved = move_games_in_tx(&tx, &games, &destination_id)?;
        }
        DestinationDeletion::DeleteGames => {
            report.games_deleted = delete_games_in_tx(&tx, &games)?;
        }
    }
    // Organizational folders scoped to the removed destination follow its
    // games to a peer of the same classification, so no dangling reference is
    // left behind.
    let peer: Option<String> = tx
        .query_row(
            "SELECT id FROM providers WHERE classification = ?1 AND id <> ?2
              ORDER BY is_system DESC, created_at, id LIMIT 1",
            params![provider.classification, provider_id],
            |row| row.get(0),
        )
        .ok();
    if let Some(peer) = peer {
        tx.execute(
            "UPDATE game_collections SET provider_id = ?2 WHERE provider_id = ?1",
            params![provider_id, peer],
        )
        .map_err(|e| e.to_string())?;
    } else {
        let still_scoped: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM game_collections WHERE provider_id = ?1",
                params![provider_id],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        if still_scoped > 0 {
            return Err("cannot delete the last destination of this classification".into());
        }
    }
    tx.execute("DELETE FROM providers WHERE id = ?1", params![provider_id])
        .map_err(|e| e.to_string())?;
    report.folders_deleted = 1;
    tx.commit()
        .map_err(|e| format!("cannot commit destination delete: {e}"))?;
    Ok(report)
}

/// Delete an organizational folder, optionally with its whole subtree.
pub fn delete_container(
    conn: &Connection,
    collection_id: &str,
    mode: ContainerDeletion,
) -> Result<FolderDeleteReport, String> {
    let collection = collections::get_collection(conn, collection_id)?;
    let subtree = collections::collection_and_descendants(conn, collection_id)?;
    // Immediate children (ids are needed for promotion).
    let mut stmt = conn
        .prepare("SELECT id FROM game_collections WHERE parent_id = ?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let child_ids: Vec<String> = stmt
        .query_map(params![collection_id], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;

    if let ContainerDeletion::Move { destination_id } = &mode {
        let target = providers::get(conn, destination_id)?;
        let games = game_ids_for_collections(conn, &subtree)?;
        let classifications: Vec<String> = {
            let mut seen = Vec::new();
            for id in &games {
                let class: String = conn
                    .query_row(
                        "SELECT classification FROM games WHERE id = ?1",
                        params![id],
                        |row| row.get(0),
                    )
                    .map_err(|e| e.to_string())?;
                if !seen.contains(&class) {
                    seen.push(class);
                }
            }
            seen
        };
        if classifications.iter().any(|c| c != &target.classification) {
            return Err(
                "the subtree contains games of other classifications; choose a destination for each classification"
                    .into(),
            );
        }
    }
    if mode == ContainerDeletion::PromoteChildren && child_ids.is_empty() {
        return Err("this folder has no subfolders to promote".into());
    }

    let games = game_ids_for_collections(conn, &subtree)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start folder delete: {e}"))?;
    let mut report = FolderDeleteReport::default();
    report.children_promoted = child_ids.len() as i64;
    match &mode {
        ContainerDeletion::Move { destination_id } => {
            report.games_moved = move_games_in_tx(&tx, &games, destination_id)?;
            for id in &subtree {
                tx.execute("DELETE FROM game_collections WHERE id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
            }
            report.folders_deleted = subtree.len() as i64;
        }
        ContainerDeletion::DeleteGames => {
            report.games_deleted = delete_games_in_tx(&tx, &games)?;
            for id in &subtree {
                tx.execute("DELETE FROM game_collections WHERE id = ?1", params![id])
                    .map_err(|e| e.to_string())?;
            }
            report.folders_deleted = subtree.len() as i64;
        }
        ContainerDeletion::PromoteChildren => {
            for id in &child_ids {
                tx.execute(
                    "UPDATE game_collections SET parent_id = ?2, modified_at = ?3 WHERE id = ?1",
                    params![id, collection.parent_id, super::now_ms()],
                )
                .map_err(|e| e.to_string())?;
            }
            tx.execute(
                "DELETE FROM game_collections WHERE id = ?1",
                params![collection_id],
            )
            .map_err(|e| e.to_string())?;
            report.folders_deleted = 1;
        }
    }
    tx.commit()
        .map_err(|e| format!("cannot commit folder delete: {e}"))?;
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::collections::{
        create_collection_with_parent, create_game_with_options, GameWriteOptions,
    };
    use crate::db::open_test_db;

    fn input(title: &str) -> crate::db::types::GameInput {
        crate::db::types::GameInput {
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
            pgn: format!("[Event \"{title}\"]\n\n1. e4 e5 1-0"),
        }
    }

    fn game(conn: &Connection, provider_id: &str, title: &str) -> String {
        create_game_with_options(
            conn,
            &input(title),
            &GameWriteOptions {
                provider_id: Some(provider_id.into()),
                ..GameWriteOptions::default()
            },
        )
        .unwrap()
        .id
    }

    #[test]
    fn folder_creation_and_deletion_persist_across_reload() {
        use crate::db::{DbHandle, DbState};
        use std::sync::Arc;
        let dir =
            std::env::temp_dir().join(format!("knightmare-folder-repro-{}.db", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let handle = DbHandle::new(Arc::new(DbState::open(dir.clone())));
        let folder = crate::db::db_game_folder_create(
            handle.clone(),
            "Test folder".into(),
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        let report = crate::db::db_game_folder_delete(
            handle.clone(),
            folder.id.clone(),
            "collection".into(),
            "delete_games".into(),
            None,
        )
        .unwrap();
        assert_eq!(report.folders_deleted, 1);
        assert!(handle
            .with(|conn| crate::db::collections::get_collection(conn, &folder.id))
            .is_err());
        // Simulate an application reload: the deletion must be persisted.
        let reopened = DbHandle::new(Arc::new(DbState::open(dir.clone())));
        assert!(reopened
            .with(|conn| crate::db::collections::get_collection(conn, &folder.id))
            .is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn protected_destinations_cannot_be_deleted() {
        let conn = open_test_db();
        assert!(delete_destination(
            &conn,
            providers::PROVIDER_LICHESS,
            DestinationDeletion::DeleteGames,
        )
        .is_err());
    }

    #[test]
    fn deleting_a_destination_can_move_or_permanently_delete_games() {
        let conn = open_test_db();
        let source = providers::create(&conn, "Club matches", "otb").unwrap();
        let target = providers::create(&conn, "Other matches", "otb").unwrap();
        let id = game(&conn, &source.id, "move me");
        let report = delete_destination(
            &conn,
            &source.id,
            DestinationDeletion::Move {
                destination_id: target.id.clone(),
            },
        )
        .unwrap();
        assert_eq!(report.games_moved, 1);
        let provider: String = conn
            .query_row(
                "SELECT provider_id FROM games WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(provider, target.id);

        let report =
            delete_destination(&conn, &target.id, DestinationDeletion::DeleteGames).unwrap();
        assert_eq!(report.games_deleted, 1);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn moving_subtree_games_to_a_gameless_provider_is_rejected() {
        let conn = open_test_db();
        let root = create_collection_with_parent(&conn, "Root", None, None, None).unwrap();
        let blocked = providers::create(&conn, "Blocked", "otb").unwrap();
        conn.execute(
            "UPDATE providers SET can_contain_games = 0 WHERE id = ?1",
            params![blocked.id],
        )
        .unwrap();
        assert!(delete_container(
            &conn,
            &root.id,
            ContainerDeletion::Move {
                destination_id: blocked.id.clone(),
            },
        )
        .is_err());
        assert!(crate::db::collections::get_collection(&conn, &root.id).is_ok());
    }

    #[test]
    fn container_deletion_moves_all_subtree_games_or_promotes_children() {
        let conn = open_test_db();
        let root = create_collection_with_parent(&conn, "Tournaments", None, None, None).unwrap();
        let child =
            create_collection_with_parent(&conn, "Club", None, None, Some(&root.id)).unwrap();
        let other =
            create_collection_with_parent(&conn, "Online", None, None, Some(&root.id)).unwrap();
        let target = providers::create(&conn, "Other tournaments", "otb").unwrap();
        let a = create_game_with_options(
            &conn,
            &input("A"),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![child.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap()
        .id;
        let b = create_game_with_options(
            &conn,
            &input("B"),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![other.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap()
        .id;

        let report = delete_container(
            &conn,
            &root.id,
            ContainerDeletion::Move {
                destination_id: target.id.clone(),
            },
        )
        .unwrap();
        assert_eq!(report.games_moved, 2);
        assert_eq!(report.folders_deleted, 3);
        for id in [a, b] {
            let provider: String = conn
                .query_row(
                    "SELECT provider_id FROM games WHERE id = ?1",
                    params![id],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(provider, target.id);
        }

        // Promotion keeps games where they are and lifts children to root.
        let root2 =
            create_collection_with_parent(&conn, "Chess tournaments", None, None, None).unwrap();
        let child2 =
            create_collection_with_parent(&conn, "Finals", None, None, Some(&root2.id)).unwrap();
        let c = create_game_with_options(
            &conn,
            &input("C"),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![child2.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap()
        .id;
        let report =
            delete_container(&conn, &root2.id, ContainerDeletion::PromoteChildren).unwrap();
        assert_eq!(report.children_promoted, 1);
        assert_eq!(
            crate::db::collections::get_collection(&conn, &child2.id)
                .unwrap()
                .parent_id,
            None
        );
        let provider: String = conn
            .query_row(
                "SELECT provider_id FROM games WHERE id = ?1",
                params![c],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(provider, providers::PROVIDER_OTB);
    }
}

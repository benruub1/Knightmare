// Game collections and games. A game keeps denormalized player names plus
// optional player links (set explicitly, never inferred from a name match),
// and its complete PGN text — unknown headers, variations, comments, NAGs,
// and shape directives all round-trip inside that text.

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::game_sources::{
    self, PROVIDER_CHESSCOM, PROVIDER_LICHESS, SOURCE_INTERNAL, SOURCE_ONLINE, SOURCE_PGN,
};
use super::providers;
use super::types::{
    ColumnFilter, Game, GameCollection, GameColumnValuesInput, GameInput, GameQueryInput,
    GameQueryResult, GameQueryRow, GameSourceSummary, GameUpdateInput, ImportFailure,
    ImportReport,
};
use super::{escape_like, normalize_name, now_ms, validate_fen_structure, RESULT_VALUES};

const COLLECTION_COLS: &str =
    "c.id, c.name, c.description, c.folder_id, c.created_at, c.modified_at, c.parent_id,
     c.classification, c.provider, c.provider_id,
     c.can_contain_games, c.can_contain_subfolders, c.visible";
const GAME_COLS: &str = "id, collection_id, white_id, black_id, white_name, black_name,
  white_elo, black_elo, result, date, event, site, round, eco, opening, comments, pgn,
  content_hash, imported_at, source,
  source_platform, external_game_id, imported_via_account_id, created_at, modified_at,
  classification, provider_id, opening_ply, ply_count,
  metadata_extracted_version, metadata_extraction_error,
  time_control_raw, time_control_json, time_control_base_seconds,
  time_control_increment_seconds, time_control_category, orientation,
  move_count";

fn row_to_collection(row: &rusqlite::Row<'_>) -> rusqlite::Result<GameCollection> {
    Ok(GameCollection {
        id: row.get(0)?,
        name: row.get(1)?,
        description: row.get(2)?,
        folder_id: row.get(3)?,
        created_at: row.get(4)?,
        modified_at: row.get(5)?,
        parent_id: row.get(6)?,
        classification: row.get(7)?,
        provider: row.get(8)?,
        provider_id: row.get(9)?,
        capabilities: super::types::FolderCapabilities {
            can_contain_games: row.get::<_, i64>(10)? != 0,
            can_contain_subfolders: row.get::<_, i64>(11)? != 0,
            visible: row.get::<_, i64>(12)? != 0,
        },
        game_count: row.get(13)?,
    })
}

fn row_to_game(row: &rusqlite::Row<'_>) -> rusqlite::Result<Game> {
    Ok(Game {
        id: row.get(0)?,
        collection_id: row.get(1)?,
        white_id: row.get(2)?,
        black_id: row.get(3)?,
        white_name: row.get(4)?,
        black_name: row.get(5)?,
        white_elo: row.get(6)?,
        black_elo: row.get(7)?,
        result: row.get(8)?,
        date: row.get(9)?,
        event: row.get(10)?,
        site: row.get(11)?,
        round: row.get(12)?,
        eco: row.get(13)?,
        opening: row.get(14)?,
        comments: row.get(15)?,
        pgn: row.get(16)?,
        content_hash: row.get(17)?,
        imported_at: row.get(18)?,
        source: row.get(19)?,
        source_platform: row.get(20)?,
        external_game_id: row.get(21)?,
        imported_via_account_id: row.get(22)?,
        created_at: row.get(23)?,
        modified_at: row.get(24)?,
        classification: row.get(25)?,
        provider_id: row.get(26)?,
        opening_ply: row.get(27)?,
        ply_count: row.get(28)?,
        metadata_extracted_version: row.get(29)?,
        metadata_extraction_error: row.get(30)?,
        time_control_raw: row.get(31)?,
        time_control: row
            .get::<_, Option<String>>(32)?
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default(),
        time_control_base_seconds: row.get(33)?,
        time_control_increment_seconds: row.get(34)?,
        time_control_category: row.get(35)?,
        orientation: row.get(36)?,
        move_count: row.get(37)?,
        collection_ids: Vec::new(),
    })
}

// ----------------------------------------------------------- collections

pub fn get_collection(conn: &Connection, id: &str) -> Result<GameCollection, String> {
    conn.query_row(
        &format!(
            "SELECT {COLLECTION_COLS}, (SELECT COUNT(*) FROM games g WHERE g.collection_id = c.id)
       FROM game_collections c WHERE c.id = ?1"
        ),
        params![id],
        row_to_collection,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("collection not found: {id}"))
}

pub fn list_collections(
    conn: &Connection,
    folder_id: Option<&str>,
) -> Result<Vec<GameCollection>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {COLLECTION_COLS}, (SELECT COUNT(*) FROM games g WHERE g.collection_id = c.id)
       FROM game_collections c
       WHERE ?1 IS NULL OR c.folder_id = ?1
       ORDER BY c.name, c.id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![folder_id], row_to_collection)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn validate_collection_scope(
    classification: Option<&str>,
    provider: Option<&str>,
) -> Result<(), String> {
    match (classification, provider) {
        (None, None) => Ok(()),
        (Some("otb"), None) => Ok(()),
        (Some("online"), None) => Ok(()),
        (Some("online"), Some(PROVIDER_LICHESS)) => Ok(()),
        (Some("online"), Some(PROVIDER_CHESSCOM)) => Ok(()),
        (Some("otb"), Some(_)) => Err("an OTB collection cannot have an online provider".into()),
        (None, Some(_)) => Err("a provider requires the online classification".into()),
        (Some(other), _) => Err(format!("unknown collection classification '{other}'")),
    }
}

#[allow(dead_code)] // legacy repository wrapper retained for callers and tests
pub fn create_collection(
    conn: &Connection,
    name: &str,
    folder_id: Option<&str>,
    description: Option<&str>,
) -> Result<GameCollection, String> {
    create_collection_with_parent(conn, name, folder_id, description, None)
}

/// Create a user collection with an optional parent collection.
pub fn create_collection_with_parent(
    conn: &Connection,
    name: &str,
    folder_id: Option<&str>,
    description: Option<&str>,
    parent_id: Option<&str>,
) -> Result<GameCollection, String> {
    create_collection_scoped(
        conn,
        name,
        folder_id,
        description,
        parent_id,
        None,
        None,
        None,
    )
}

/// Games directly assigned to a folder (legacy link or membership). Used for
/// the visible folder state; descendant games do not make a folder a destination.
pub fn folder_direct_game_count(conn: &Connection, id: &str) -> i64 {
    conn.query_row(
        "SELECT (SELECT COUNT(*) FROM games WHERE collection_id = ?1)
              + (SELECT COUNT(*) FROM game_collection_games WHERE collection_id = ?1)",
        params![id],
        |row| row.get(0),
    )
    .unwrap_or(0)
}

/// A folder can receive games exactly when its explicit capability says so
/// (game and mixed folders). Whether it currently has subfolders is
/// irrelevant: an organizational folder (games capability off) rejects
/// games, a mixed folder accepts them alongside its subfolders.
pub fn assert_folder_can_receive_games(conn: &Connection, id: &str) -> Result<(), String> {
    let collection = get_collection(conn, id)?;
    if !collection.capabilities.can_contain_games {
        return Err("this folder cannot contain games".into());
    }
    Ok(())
}

/// A provider may store games directly (with no folder membership) only
/// when its explicit capability allows it. Scoped folder destinations are
/// validated separately; this guards the bare-provider storage interior
/// paths (manual saves, imports, destination moves) use.
pub fn assert_provider_can_store_direct_games(
    conn: &Connection,
    provider_id: &str,
) -> Result<(), String> {
    let provider = providers::get(conn, provider_id)?;
    if !provider.capabilities.can_contain_games {
        return Err("this destination cannot contain games".into());
    }
    Ok(())
}

/// Run a write closure atomically: a real transaction at top level, or a
/// savepoint when the caller already owns one (commands often wrap several
/// repository calls). Either way the closure's writes commit or roll back
/// together.
fn with_write_scope<T>(
    conn: &Connection,
    f: impl FnOnce(&Connection) -> Result<T, String>,
) -> Result<T, String> {
    if conn.is_autocommit() {
        let tx = conn
            .unchecked_transaction()
            .map_err(|e| format!("cannot start transaction: {e}"))?;
        let value = f(&tx)?;
        tx.commit().map_err(|e| format!("cannot commit: {e}"))?;
        Ok(value)
    } else {
        conn.execute_batch("SAVEPOINT library_write;")
            .map_err(|e| e.to_string())?;
        match f(conn) {
            Ok(value) => {
                conn.execute_batch("RELEASE library_write;")
                    .map_err(|e| e.to_string())?;
                Ok(value)
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK TO library_write; RELEASE library_write;");
                Err(error)
            }
        }
    }
}

/// Create a collection in a virtual system scope or Custom, as a mixed,
/// visible folder.
pub fn create_collection_scoped(
    conn: &Connection,
    name: &str,
    folder_id: Option<&str>,
    description: Option<&str>,
    parent_id: Option<&str>,
    classification: Option<&str>,
    provider: Option<&str>,
    provider_id: Option<&str>,
) -> Result<GameCollection, String> {
    create_collection_scoped_with_capabilities(
        conn,
        name,
        folder_id,
        description,
        parent_id,
        classification,
        provider,
        provider_id,
        super::types::FolderCapabilities::MIXED,
    )
}

/// Create a collection with explicit folder capabilities. Subfolder
/// creation is governed by the destination's subfolder capability (the
/// parent collection's, or the provider's when created directly under a
/// provider), never by whether it already has children. Direct games are
/// only relocated into the new folder when the destination's games
/// capability is off (an organizational destination must not hold games);
/// a mixed destination keeps its direct games alongside the new subfolder.
pub fn create_collection_scoped_with_capabilities(
    conn: &Connection,
    name: &str,
    folder_id: Option<&str>,
    description: Option<&str>,
    parent_id: Option<&str>,
    classification: Option<&str>,
    provider: Option<&str>,
    provider_id: Option<&str>,
    capabilities: super::types::FolderCapabilities,
) -> Result<GameCollection, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("collection name cannot be empty".into());
    }
    if let Some(folder) = folder_id {
        super::folders::get(conn, folder)?;
    }
    validate_collection_scope(classification, provider)?;
    let provider_row = match provider_id {
        Some(id) => Some(providers::get(conn, id)?),
        None => None,
    };
    let resolved_classification = if let Some(p) = &provider_row {
        if let Some(classification) = classification {
            if classification != p.classification {
                return Err("classification must match the selected provider".into());
            }
        }
        Some(p.classification.clone())
    } else {
        classification.map(str::to_string)
    };
    let parent_row = match parent_id {
        Some(parent) => Some(get_collection(conn, parent)?),
        None => None,
    };
    if let Some(parent) = &parent_row {
        if parent.classification != resolved_classification
            || parent.provider_id.as_deref() != provider_id
        {
            return Err("a child collection must use its parent's location".into());
        }
        if !parent.capabilities.can_contain_subfolders {
            return Err("this folder cannot contain subfolders".into());
        }
    } else if let Some(p) = &provider_row {
        if !p.capabilities.can_contain_subfolders {
            return Err("this folder cannot contain subfolders".into());
        }
    }
    // Games-capability of the destination the new folder is created under:
    // the parent collection when nested, otherwise the provider.
    let destination_can_contain_games = match (&parent_row, &provider_row) {
        (Some(parent), _) => parent.capabilities.can_contain_games,
        (None, Some(p)) => p.capabilities.can_contain_games,
        (None, None) => true,
    };
    let id = with_write_scope(conn, |conn| {
        let id: String = conn
            .query_row(
                "INSERT INTO game_collections
                   (name, description, folder_id, parent_id, classification, provider,
                    provider_id, can_contain_games, can_contain_subfolders, visible,
                    created_at, modified_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11) RETURNING id",
                params![
                    name,
                    description,
                    folder_id,
                    parent_id,
                    resolved_classification,
                    provider,
                    provider_id,
                    capabilities.can_contain_games as i64,
                    capabilities.can_contain_subfolders as i64,
                    capabilities.visible as i64,
                    now_ms()
                ],
                |row| row.get(0),
            )
            .map_err(|e| e.to_string())?;
        let now = now_ms();
        // Healing only ever lands games in a folder that may contain them:
        // an organizational new folder never receives stranded games.
        if !destination_can_contain_games && capabilities.can_contain_games {
            if let Some(provider) = provider_id {
                // Games stored directly in the destination provider come
                // down into the new folder; the destination itself may not
                // hold games.
                conn.execute(
                    "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
                     SELECT g.id, ?1, ?2 FROM games g
                      WHERE g.provider_id = ?3 AND g.collection_id IS NULL
                        AND NOT EXISTS (SELECT 1 FROM game_collection_games m
                                         WHERE m.game_id = g.id)",
                    params![id, now, provider],
                )
                .map_err(|e| e.to_string())?;
            }
            if let Some(parent) = parent_id {
                // Direct games of an organizational parent move down into
                // the new child instead of being stranded in a folder that
                // cannot contain games.
                conn.execute(
                    "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
                     SELECT game_id, ?1, ?2 FROM game_collection_games WHERE collection_id = ?3",
                    params![id, now, parent],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "DELETE FROM game_collection_games WHERE collection_id = ?1",
                    params![parent],
                )
                .map_err(|e| e.to_string())?;
                conn.execute(
                    "UPDATE games SET collection_id = ?1 WHERE collection_id = ?2",
                    params![id, parent],
                )
                .map_err(|e| e.to_string())?;
            }
        }
        Ok(id)
    })?;
    get_collection(conn, &id)
}

/// All descendants of a collection, including itself. Used by hierarchy
/// filters and by cycle prevention when moving a collection.
pub fn collection_and_descendants(conn: &Connection, id: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "WITH RECURSIVE tree(id) AS (
               SELECT ?1
               UNION ALL
               SELECT c.id FROM game_collections c JOIN tree t ON c.parent_id = t.id
             )
             SELECT id FROM tree",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![id], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    let mut ids = Vec::new();
    for row in rows {
        ids.push(row.map_err(|e| e.to_string())?);
    }
    Ok(ids)
}

/// Move a collection under a new parent (or to the root). Rejects cycles.
pub fn set_collection_parent(
    conn: &Connection,
    id: &str,
    parent_id: Option<&str>,
) -> Result<GameCollection, String> {
    let collection = get_collection(conn, id)?;
    if let Some(parent) = parent_id {
        if parent == id {
            return Err("a collection cannot be its own parent".into());
        }
        let parent_collection = get_collection(conn, parent)?;
        if parent_collection.classification != collection.classification
            || parent_collection.provider_id != collection.provider_id
        {
            return Err("a child collection must stay in its parent's location".into());
        }
        let descendants = collection_and_descendants(conn, id)?;
        if descendants.iter().any(|descendant| descendant == parent) {
            return Err("a collection cannot be moved into its own descendant".into());
        }
        if !parent_collection.capabilities.can_contain_subfolders {
            return Err("this folder cannot contain subfolders".into());
        }
    }
    conn.execute(
        "UPDATE game_collections SET parent_id = ?1, modified_at = ?2 WHERE id = ?3",
        params![parent_id, now_ms(), id],
    )
    .map_err(|e| e.to_string())?;
    get_collection(conn, id)
}

pub fn update_collection(
    conn: &Connection,
    id: &str,
    name: Option<&str>,
    description: Option<Option<&str>>,
) -> Result<GameCollection, String> {
    let mut collection = get_collection(conn, id)?;
    if let Some(new_name) = name {
        let new_name = new_name.trim();
        if new_name.is_empty() {
            return Err("collection name cannot be empty".into());
        }
        collection.name = new_name.to_string();
    }
    if let Some(new_description) = description {
        collection.description = new_description.map(str::to_string);
    }
    conn.execute(
        "UPDATE game_collections SET name = ?1, description = ?2, modified_at = ?3 WHERE id = ?4",
        params![collection.name, collection.description, now_ms(), id],
    )
    .map_err(|e| e.to_string())?;
    get_collection(conn, id)
}

/// Edit a folder's name and type (capabilities) as one operation, handling
/// existing contents transactionally:
///
/// - Losing the games capability with direct games present requires a
///   games-capable destination collection; those games move there first.
/// - Losing the subfolders capability with subfolders present reparents
///   them to the chosen subfolder-capable destination (preserving each
///   subtree). With no destination chosen nothing moves: the subfolders
///   stay exactly where they are. Moving is only ever forced by an actual
///   conflict the user resolves with a destination.
/// - Gaining a capability needs no migration: contents stay in place.
///
/// All destinations are validated against their explicit capabilities
/// before anything changes, and every write commits or rolls back together.
pub fn update_collection_edit(
    conn: &Connection,
    id: &str,
    edit: &super::types::CollectionEditInput,
) -> Result<GameCollection, String> {
    let collection = get_collection(conn, id)?;
    let new_name = match &edit.name {
        Some(name) => {
            let trimmed = name.trim();
            if trimmed.is_empty() {
                return Err("collection name cannot be empty".into());
            }
            trimmed.to_string()
        }
        None => collection.name.clone(),
    };
    let can_contain_games =
        edit.can_contain_games.unwrap_or(collection.capabilities.can_contain_games);
    let can_contain_subfolders = edit
        .can_contain_subfolders
        .unwrap_or(collection.capabilities.can_contain_subfolders);
    let losing_games = collection.capabilities.can_contain_games && !can_contain_games;
    let losing_subfolders =
        collection.capabilities.can_contain_subfolders && !can_contain_subfolders;

    let mut stmt = conn
        .prepare("SELECT id FROM game_collections WHERE parent_id = ?1 ORDER BY id")
        .map_err(|e| e.to_string())?;
    let child_ids: Vec<String> = stmt
        .query_map(params![id], |row| row.get(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<_, _>>()
        .map_err(|e| e.to_string())?;

    let games_destination: Option<String> =
        if losing_games && folder_direct_game_count(conn, id) > 0 {
            let destination_id = edit
                .games_destination_id
                .as_deref()
                .ok_or("choose a destination folder for this folder's games")?;
            if destination_id == id {
                return Err("games cannot be moved into the folder being converted".into());
            }
            assert_folder_can_receive_games(conn, destination_id)?;
            Some(destination_id.to_string())
        } else {
            None
        };

    let subfolders_destination: Option<String> =
        if losing_subfolders && !child_ids.is_empty() {
            match &edit.subfolders_destination_id {
                Some(destination_id) => {
                    if destination_id == id {
                        return Err("subfolders cannot be moved into their own folder".into());
                    }
                    let destination = get_collection(conn, destination_id)?;
                    if !destination.capabilities.can_contain_subfolders {
                        return Err("the destination cannot contain subfolders".into());
                    }
                    if destination.classification != collection.classification
                        || destination.provider_id != collection.provider_id
                    {
                        return Err("subfolders must stay in their parent's location".into());
                    }
                    let subtree = collection_and_descendants(conn, id)?;
                    if subtree.iter().any(|node| node == destination_id) {
                        return Err(
                            "subfolders cannot be moved into one of their own descendants"
                                .into(),
                        );
                    }
                    Some(destination_id.clone())
                }
                // No destination chosen: nothing moves (see fn docs).
                None => None,
            }
        } else {
            None
        };

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start folder edit: {e}"))?;
    if let Some(destination_id) = &games_destination {
        let now = now_ms();
        tx.execute(
            "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
             SELECT game_id, ?1, ?2 FROM game_collection_games WHERE collection_id = ?3",
            params![destination_id, now, id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "DELETE FROM game_collection_games WHERE collection_id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE games SET collection_id = ?1 WHERE collection_id = ?2",
            params![destination_id, id],
        )
        .map_err(|e| e.to_string())?;
    }
    if losing_subfolders && !child_ids.is_empty() {
        match &subfolders_destination {
            Some(destination_id) => {
                for child_id in &child_ids {
                    tx.execute(
                        "UPDATE game_collections SET parent_id = ?1, modified_at = ?2 WHERE id = ?3",
                        params![destination_id, now_ms(), child_id],
                    )
                    .map_err(|e| e.to_string())?;
                }
            }
            // No destination chosen: subfolders stay in place; only the
            // capability flips. Nothing is moved without being necessary
            // and chosen.
            None => {}
        }
    }
    tx.execute(
        "UPDATE game_collections SET name = ?1, can_contain_games = ?2,
           can_contain_subfolders = ?3, modified_at = ?4 WHERE id = ?5",
        params![
            new_name,
            can_contain_games as i64,
            can_contain_subfolders as i64,
            now_ms(),
            id
        ],
    )
    .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit folder edit: {e}"))?;
    get_collection(conn, id)
}

pub fn move_collection(
    conn: &Connection,
    id: &str,
    folder_id: Option<&str>,
) -> Result<GameCollection, String> {
    get_collection(conn, id)?;
    if let Some(folder) = folder_id {
        super::folders::get(conn, folder)?;
    }
    conn.execute(
        "UPDATE game_collections SET folder_id = ?1, modified_at = ?2 WHERE id = ?3",
        params![folder_id, now_ms(), id],
    )
    .map_err(|e| e.to_string())?;
    get_collection(conn, id)
}

/// Delete a user collection without deleting any game.
///
/// Direct children are promoted to the deleted collection's parent (or root).
/// Legacy `games.collection_id` links are cleared first so the old cascade
/// cannot remove games; membership rows cascade with the collection only.
pub fn delete_collection(conn: &Connection, id: &str) -> Result<(), String> {
    let collection = get_collection(conn, id)?;
    // Only games assigned directly to this collection block deletion. Child
    // collections are promoted below and their games are untouched.
    let direct_games = folder_direct_game_count(conn, id);
    if direct_games > 0 {
        return Err("move the collection's games elsewhere before deleting it".into());
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start collection delete: {e}"))?;
    tx.execute(
        "UPDATE game_collections SET parent_id = ?2, modified_at = ?3 WHERE parent_id = ?1",
        params![id, collection.parent_id, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE games SET collection_id = NULL WHERE collection_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM game_collections WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit collection delete: {e}"))?;
    Ok(())
}

// ---------------------------------------------------------------- games

pub fn get_game(conn: &Connection, id: &str) -> Result<Game, String> {
    let mut game: Game = conn
        .query_row(
            &format!("SELECT {GAME_COLS} FROM games WHERE id = ?1"),
            params![id],
            row_to_game,
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("game not found: {id}"))?;
    let mut stmt = conn
        .prepare("SELECT collection_id FROM game_collection_games WHERE game_id = ?1 ORDER BY collection_id")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![id], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    for row in rows {
        game.collection_ids.push(row.map_err(|e| e.to_string())?);
    }
    // Legacy rows store the folder in `games.collection_id`; surface it as a
    // membership so the Save Game dialog restores the game's current folder
    // instead of silently falling back to the provider.
    if let Some(legacy) = &game.collection_id {
        if !game.collection_ids.contains(legacy) {
            game.collection_ids.push(legacy.clone());
        }
    }
    Ok(game)
}

pub fn list_games(
    conn: &Connection,
    collection_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<Game>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {GAME_COLS} FROM games
       WHERE ?1 IS NULL OR collection_id = ?1
       ORDER BY created_at DESC, id LIMIT ?2 OFFSET ?3"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![collection_id, limit, offset], row_to_game)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

const QUERY_COLS: &str =
    "g.id, g.collection_id, c.name, f.name, g.white_id, g.black_id, g.white_name,
   g.black_name, g.result, g.date, g.event, g.eco, g.opening, g.source,
   g.source_platform, g.external_game_id, g.classification, g.source_platform,
   (SELECT p.name FROM game_participants gp JOIN players p ON p.id = gp.player_id
     WHERE gp.game_id = g.id AND gp.color = 'white') AS white_player_name,
   (SELECT p.name FROM game_participants gp JOIN players p ON p.id = gp.player_id
     WHERE gp.game_id = g.id AND gp.color = 'black') AS black_player_name,
   (SELECT oa.username FROM game_participants gp
      JOIN online_accounts oa ON oa.player_id = gp.player_id
     WHERE gp.game_id = g.id AND gp.color = 'white'
       AND oa.platform = g.source_platform
     ORDER BY oa.username_norm LIMIT 1) AS white_account_name,
   (SELECT oa.username FROM game_participants gp
      JOIN online_accounts oa ON oa.player_id = gp.player_id
     WHERE gp.game_id = g.id AND gp.color = 'black'
       AND oa.platform = g.source_platform
     ORDER BY oa.username_norm LIMIT 1) AS black_account_name,
   g.time_control_raw, g.time_control_base_seconds,
   g.time_control_increment_seconds, g.time_control_category,
   g.ply_count, g.white_elo, g.black_elo,
   (SELECT gs.source_kind FROM game_sources gs WHERE gs.game_id = g.id
     ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END,
              gs.created_at, gs.id LIMIT 1) AS source_kind,
   (SELECT gs.source_label FROM game_sources gs WHERE gs.game_id = g.id
     ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END,
              gs.created_at, gs.id LIMIT 1) AS source_label";

/// A game date counts as usable when it starts with a 4-digit year; that
/// same predicate seeds the possible-range comparison below.
pub(crate) const DATED: &str = "g.date IS NOT NULL AND g.date GLOB '[0-9][0-9][0-9][0-9]*'";

/// Lower bound of a game's possible date range: dots stripped, unknown
/// parts (`?`) widened to zero, then zero-padded to 8 digits — so "2024"
/// → 20240000 and "2024.??.??" → 20240000.
pub(crate) const DATE_LO: &str = "substr(replace(replace(g.date, '.', ''), '?', '0') || '00000000', 1, 8)";

/// Upper bound of a game's possible date range: unknown parts widened to
/// nine and padded with nines — so "2024" → 20249999 and "2024.??.??" →
/// 20249999.
pub(crate) const DATE_HI: &str = "substr(replace(replace(g.date, '.', ''), '?', '9') || '99999999', 1, 8)";

fn parse_bound_part(value: &str, min: u32, max: u32, what: &str) -> Result<String, String> {
    if value.len() != 2 || !value.chars().all(|c| c.is_ascii_digit()) {
        return Err(format!("invalid {what} in date bound: {value:?}"));
    }
    let n: u32 = value
        .parse()
        .map_err(|_| format!("invalid {what} in date bound: {value:?}"))?;
    if !(min..=max).contains(&n) {
        return Err(format!("{what} out of range in date bound: {value:?}"));
    }
    Ok(value.to_string())
}

/// "YYYY" | "YYYY.MM" | "YYYY.MM.DD" (dashes also accepted) → inclusive (from, to) keys as
/// "YYYYMMDD". Partial bounds widen to the full month/year (from gets the
/// earliest, to the latest). A year must be exactly 4 digits, so anything
/// above 9999 is rejected rather than truncated to 8 characters.
pub(crate) fn parse_date_bound(value: &str) -> Result<(String, String), String> {
    let value = value.trim();
    let parts: Vec<&str> = value.split(['-', '.']).collect();
    let invalid =
        || format!("invalid date bound: {value:?} (expected YYYY, YYYY.MM, or YYYY.MM.DD)");
    match parts.as_slice() {
        [year] => {
            if year.len() != 4 || !year.chars().all(|c| c.is_ascii_digit()) {
                return Err(invalid());
            }
            Ok((format!("{year}0101"), format!("{year}1231")))
        }
        [year, month] => {
            if year.len() != 4 || !year.chars().all(|c| c.is_ascii_digit()) {
                return Err(invalid());
            }
            let month = parse_bound_part(month, 1, 12, "month")?;
            Ok((format!("{year}{month}01"), format!("{year}{month}31")))
        }
        [year, month, day] => {
            if year.len() != 4 || !year.chars().all(|c| c.is_ascii_digit()) {
                return Err(invalid());
            }
            let month = parse_bound_part(month, 1, 12, "month")?;
            let day = parse_bound_part(day, 1, 31, "day")?;
            Ok((format!("{year}{month}{day}"), format!("{year}{month}{day}")))
        }
        _ => Err(invalid()),
    }
}

/// SQL expression for a game's folder "directory": the classification
/// root's name (OTB/Online, user-renamable), the online provider name, and
/// the collection chain (recursive, since collections nest). OTB games in
/// the OTB destination show just "OTB"; a membership-only game uses its
/// first collection. Games in several folders show the first one.
pub(crate) fn folder_path_expr() -> String {
    let anchor_id = "COALESCE(g.collection_id, (SELECT m.collection_id \
        FROM game_collection_games m WHERE m.game_id = g.id \
        ORDER BY m.added_at, m.collection_id LIMIT 1))";
    let chain = format!(
        "(WITH RECURSIVE up(id, path, parent_id) AS ( \
           SELECT id, name, parent_id FROM game_collections WHERE id = {anchor_id} \
           UNION ALL \
           SELECT p.id, p.name || '/' || up.path, p.parent_id \
             FROM game_collections p JOIN up ON p.id = up.parent_id \
         ) SELECT path FROM up WHERE parent_id IS NULL)"
    );
    format!(
        "(CASE \
           WHEN g.classification IS NOT NULL THEN \
             (SELECT name FROM system_collections WHERE classification = g.classification) \
             || CASE WHEN g.classification = 'online' AND g.provider_id IS NOT NULL \
                     THEN '/' || (SELECT name FROM providers WHERE id = g.provider_id) \
                     ELSE '' END \
             || CASE WHEN {chain} IS NOT NULL THEN '/' || {chain} ELSE '' END \
           ELSE COALESCE({chain}, g.source) END)"
    )
}

/// SQL expression for a library column's *displayed* value (Stage 8
/// filter row). White/Black mirror `participantLabels`: a linked online
/// account shows its username on this game's platform first (with the
/// player's canonical name in parentheses), otherwise the recorded PGN name.
/// Unknown columns are rejected.
fn column_display_expr(column: &str) -> Result<String, String> {
    let participant = |color: &str| {
        format!(
            "(SELECT gp.original_name FROM game_participants gp \
              WHERE gp.game_id = g.id AND gp.color = '{color}')"
        )
    };
    let player_name = |color: &str| {
        format!(
            "(SELECT p.name FROM game_participants gp JOIN players p ON p.id = gp.player_id \
              WHERE gp.game_id = g.id AND gp.color = '{color}')"
        )
    };
    let account_name = |color: &str| {
        format!(
            "(SELECT oa.username FROM game_participants gp \
              JOIN online_accounts oa ON oa.player_id = gp.player_id \
              WHERE gp.game_id = g.id AND gp.color = '{color}' \
                AND oa.platform = g.source_platform \
              ORDER BY oa.username_norm LIMIT 1)"
        )
    };
    let label = |color: &str| {
        let account = account_name(color);
        let player = player_name(color);
        let original = participant(color);
        format!(
            "CASE \
               WHEN {account} IS NOT NULL THEN \
                 CASE WHEN {player} IS NOT NULL AND LOWER({player}) <> LOWER({account}) \
                      THEN {account} || ' (' || {player} || ')' ELSE {account} END \
               ELSE COALESCE({original}, {player}, 'Unknown') END"
        )
    };
    let by_kind = |expr: &str| {
        format!(
            "(SELECT {expr} FROM game_sources gs WHERE gs.game_id = g.id \
              ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END, \
                       gs.created_at, gs.id LIMIT 1)"
        )
    };
    Ok(match column {
        "date" => "g.date".into(),
        "white" => label("white"),
        "black" => label("black"),
        "result" => "g.result".into(),
        "event" => "CASE WHEN g.event IS NULL OR TRIM(g.event) = '' THEN '-' ELSE g.event END".into(),
        "eco" => "g.eco".into(),
        "opening" => "g.opening".into(),
        "folder" => folder_path_expr(),
        "sourceType" => format!(
            "CASE {} WHEN 'online' THEN 'Online' WHEN 'pgn' THEN 'PGN' \
             WHEN 'internal' THEN 'Manual' \
             WHEN g.source_platform IS NOT NULL THEN 'Online' \
             WHEN g.source IS NOT NULL THEN 'PGN' ELSE 'Manual' END",
            by_kind("gs.source_kind")
        ),
        "sourceDetail" => format!(
            "COALESCE({}, g.source, 'manual')",
            by_kind("gs.source_label")
        ),
        "moves" => "CAST((g.ply_count + 1) / 2 AS TEXT)".into(),
        "whiteElo" => "CAST(g.white_elo AS TEXT)".into(),
        "blackElo" => "CAST(g.black_elo AS TEXT)".into(),
        "timeControl" => "g.time_control_raw".into(),
        "category" => {
            "CASE WHEN g.time_control_raw IS NULL THEN '-' ELSE g.time_control_category END".into()
        }
        other => return Err(format!("unsupported column filter: {other}")),
    })
}

/// Normalize a displayed value in SQL the way `normalize_name` does in
/// Rust (trim + collapse whitespace + lowercase), for exact matching.
pub(crate) fn sql_normalized(expr: &str) -> String {
    format!(
        "replace(replace(replace(lower(trim(CAST({expr} AS TEXT))), '  ', ' '), '  ', ' '), char(9), ' ')"
    )
}

fn column_filter_clauses(
    filters: &[ColumnFilter],
    sql: &mut String,
    params: &mut Vec<Box<dyn rusqlite::ToSql>>,
) -> Result<(), String> {
    for filter in filters {
        let value = filter.value.trim().to_string();
        if value.is_empty() {
            continue;
        }
        let expr = column_display_expr(&filter.column)?;
        let normalized = super::normalize_name(&value);
        // Substring match (partial searches: 'kla' finds 'Klaas'), still
        // case- and whitespace-insensitive; LIKE wildcards are escaped.
        sql.push_str(&format!(
            " AND {} LIKE ? ESCAPE '\\'",
            sql_normalized(&expr)
        ));
        params.push(Box::new(format!("%{}%", escape_like(&normalized))));
    }
    Ok(())
}

/// WHERE clause + bound params for `query()`. Returns the statement prefix
/// (the folder-subtree CTE, empty when unused — its parameter, when
/// present, is always params[0]), the WHERE body, and the params in order.
/// Built twice (count + page) so the total and the page can never disagree.
fn query_where(
    conn: &Connection,
    input: &GameQueryInput,
) -> Result<(String, String, Vec<Box<dyn rusqlite::ToSql>>), String> {
    let mut prefix = String::new();
    let mut sql = String::from("1 = 1");
    let mut params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    let non_empty = |v: &Option<String>| {
        v.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };

    // Folder subtree first so its bound param leads the list.
    if let Some(folder) = non_empty(&input.folder_id) {
        prefix = "WITH RECURSIVE folder_tree(id) AS (
      SELECT ? UNION ALL
      SELECT f.id FROM folders f JOIN folder_tree t ON f.parent_id = t.id
    ) "
        .to_string();
        params.push(Box::new(folder));
        sql.push_str(
            " AND g.collection_id IN
         (SELECT c.id FROM game_collections c
           WHERE c.folder_id IN (SELECT id FROM folder_tree))",
        );
    }

    if let Some(search) = non_empty(&input.search) {
        // General PGN-text search: the original participant names and the
        // canonical names of the linked players. Online usernames are not
        // player identities and are never matched here.
        // Player text search resolves people, never accounts: a participant
        // linked to a player is searched by the canonical player name only,
        // so a visible online username is not searchable. An unassigned
        // participant keeps its recorded PGN name searchable as plain text.
        let pattern = format!("%{}%", escape_like(&normalize_name(&search)));
        sql.push_str(
            " AND (EXISTS (SELECT 1 FROM game_participants gp
                            JOIN players p ON p.id = gp.player_id
                           WHERE gp.game_id = g.id AND p.name_norm LIKE ? ESCAPE '\\')
          OR EXISTS (SELECT 1 FROM game_participants gp
                      WHERE gp.game_id = g.id AND gp.player_id IS NULL
                        AND LOWER(TRIM(gp.original_name)) LIKE ? ESCAPE '\\'))",
        );
        params.push(Box::new(pattern.clone()));
        params.push(Box::new(pattern));
    }

    // Player + color: which side the player sat on (either = in the game).
    let player = non_empty(&input.player_id);
    let color = non_empty(&input.color);
    if player.is_none() {
        if color.is_some() {
            return Err("color filter requires a player".into());
        }
    } else if let Some(player) = &player {
        // A player is a person: every game of every linked account matches.
        let side = "EXISTS (SELECT 1 FROM game_participants gp
                              WHERE gp.game_id = g.id AND gp.player_id = ?)";
        match color.as_deref() {
            None | Some("either") => {
                sql.push_str(&format!(" AND {side}"));
                params.push(Box::new(player.clone()));
            }
            Some("white") => {
                sql.push_str(
                    " AND EXISTS (SELECT 1 FROM game_participants gp
                                   WHERE gp.game_id = g.id AND gp.player_id = ?
                                     AND gp.color = 'white')",
                );
                params.push(Box::new(player.clone()));
            }
            Some("black") => {
                sql.push_str(
                    " AND EXISTS (SELECT 1 FROM game_participants gp
                                   WHERE gp.game_id = g.id AND gp.player_id = ?
                                     AND gp.color = 'black')",
                );
                params.push(Box::new(player.clone()));
            }
            Some(other) => return Err(format!("unsupported color: {other}")),
        }
    }

    // Opponent: with a player+color the other side; otherwise any game the
    // opponent played in.
    if let Some(opponent) = non_empty(&input.opponent_player_id) {
        let side = "EXISTS (SELECT 1 FROM game_participants gp
                              WHERE gp.game_id = g.id AND gp.player_id = ?)";
        match (player.is_some(), color.as_deref()) {
            (true, Some("white")) => {
                sql.push_str(
                    " AND EXISTS (SELECT 1 FROM game_participants gp
                                   WHERE gp.game_id = g.id AND gp.player_id = ?
                                     AND gp.color = 'black')",
                );
                params.push(Box::new(opponent));
            }
            (true, Some("black")) => {
                sql.push_str(
                    " AND EXISTS (SELECT 1 FROM game_participants gp
                                   WHERE gp.game_id = g.id AND gp.player_id = ?
                                     AND gp.color = 'white')",
                );
                params.push(Box::new(opponent));
            }
            _ => {
                sql.push_str(&format!(" AND {side}"));
                params.push(Box::new(opponent));
            }
        }
    }

    if let Some(result) = non_empty(&input.result) {
        match result.as_str() {
            // Perspective keywords need the player for membership; win/loss
            // additionally depend on which side they sat on. Draw/unknown are
            // token matches — the player clause above supplies membership.
            "win" | "loss" | "draw" | "unknown" => {
                let player = player
                    .as_ref()
                    .ok_or_else(|| format!("result '{result}' requires a player"))?;
                match result.as_str() {
                    "win" => {
                        sql.push_str(
                            " AND EXISTS (SELECT 1 FROM game_participants gp
                                           WHERE gp.game_id = g.id AND gp.player_id = ?
                                             AND ((gp.color = 'white' AND g.result = '1-0')
                                               OR (gp.color = 'black' AND g.result = '0-1')))",
                        );
                        params.push(Box::new(player.clone()));
                    }
                    "loss" => {
                        sql.push_str(
                            " AND EXISTS (SELECT 1 FROM game_participants gp
                                           WHERE gp.game_id = g.id AND gp.player_id = ?
                                             AND ((gp.color = 'white' AND g.result = '0-1')
                                               OR (gp.color = 'black' AND g.result = '1-0')))",
                        );
                        params.push(Box::new(player.clone()));
                    }
                    "draw" => sql.push_str(" AND g.result = '1/2-1/2'"),
                    _ => sql.push_str(" AND g.result = '*'"),
                }
            }
            "1-0" | "0-1" | "1/2-1/2" | "*" => {
                sql.push_str(" AND g.result = ?");
                params.push(Box::new(result));
            }
            other => return Err(format!("unsupported result filter: {other}")),
        }
    }

    if let Some(opening) = non_empty(&input.opening) {
        let pattern = format!("%{}%", escape_like(&opening.to_lowercase()));
        sql.push_str(" AND LOWER(IFNULL(g.opening, '')) LIKE ? ESCAPE '\\'");
        params.push(Box::new(pattern));
    }
    if let Some(eco) = non_empty(&input.eco) {
        let pattern = format!("%{}%", escape_like(&eco.to_uppercase()));
        sql.push_str(" AND UPPER(IFNULL(g.eco, '')) LIKE ? ESCAPE '\\'");
        params.push(Box::new(pattern));
    }

    let include_undated = input.include_undated.unwrap_or(true);
    if !include_undated {
        sql.push_str(&format!(" AND ({DATED})"));
    }
    let from = non_empty(&input.date_from);
    let to = non_empty(&input.date_to);
    if from.is_some() || to.is_some() {
        let from_key = from
            .as_deref()
            .map(parse_date_bound)
            .transpose()?
            .map(|(f, _)| f);
        let to_key = to
            .as_deref()
            .map(parse_date_bound)
            .transpose()?
            .map(|(_, t)| t);
        let range = match (&from_key, &to_key) {
            (Some(_), Some(_)) => format!("({DATE_HI} >= ? AND {DATE_LO} <= ?)"),
            (Some(_), None) => format!("({DATE_HI} >= ?)"),
            (None, Some(_)) => format!("({DATE_LO} <= ?)"),
            (None, None) => unreachable!(),
        };
        if include_undated {
            // Undated games pass the bounds only when explicitly kept; dated
            // games match when their possible range intersects the request.
            sql.push_str(&format!(" AND (NOT ({DATED}) OR {range})"));
        } else {
            sql.push_str(&format!(" AND {range}"));
        }
        if let Some(key) = from_key {
            params.push(Box::new(key));
        }
        if let Some(key) = to_key {
            params.push(Box::new(key));
        }
    }

    if let Some(collection) = non_empty(&input.collection_id) {
        sql.push_str(" AND g.collection_id = ?");
        params.push(Box::new(collection));
    }
    if let Some(ids) = input.game_ids.as_ref().filter(|ids| !ids.is_empty()) {
        let placeholders = vec!["?"; ids.len()].join(", ");
        sql.push_str(&format!(" AND g.id IN ({placeholders})"));
        for id in ids {
            params.push(Box::new(id.clone()));
        }
    }
    if input.unfiled == Some(true) {
        sql.push_str(" AND g.collection_id IS NULL");
    }
    if input.top_level == Some(true) {
        sql.push_str(
            " AND g.collection_id IN
         (SELECT id FROM game_collections WHERE folder_id IS NULL)",
        );
    }
    if let Some(source) = non_empty(&input.source) {
        sql.push_str(" AND g.source = ?");
        params.push(Box::new(source));
    }

    if let Some(min) = input.ply_min {
        if min < 0 {
            return Err("ply_min must not be negative".into());
        }
        sql.push_str(" AND g.ply_count >= ?");
        params.push(Box::new(min));
    }
    if let Some(max) = input.ply_max {
        if max < 0 {
            return Err("ply_max must not be negative".into());
        }
        sql.push_str(" AND g.ply_count <= ?");
        params.push(Box::new(max));
    }
    if let Some(category) = non_empty(&input.time_category) {
        match category.as_str() {
            "bullet"
            | "blitz"
            | "rapid"
            | "classical"
            | "correspondence"
            | "untimed"
            | "unknown" => {}
            other => return Err(format!("unsupported time category: {other}")),
        }
        sql.push_str(" AND g.time_control_category = ?");
        params.push(Box::new(category));
    }

    // Classification is game metadata, independent of import method.
    if let Some(classification) = non_empty(&input.classification) {
        match classification.as_str() {
            "otb" | "online" => {}
            other => return Err(format!("unsupported game classification: {other}")),
        }
        sql.push_str(" AND g.classification = ?");
        params.push(Box::new(classification));
    }

    // Provenance filters resolve through `game_sources`; the provider filter
    // uses the game's own provider field so manually classified online games
    // are included too.
    if let Some(label) = non_empty(&input.source_label) {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM game_sources gsl
                WHERE gsl.game_id = g.id AND gsl.source_kind = ?1
                  AND gsl.source_label = ?2)",
        );
        params.push(Box::new(SOURCE_PGN.to_string()));
        params.push(Box::new(label));
    }
    if let Some(kind) = non_empty(&input.source_kind) {
        match kind.as_str() {
            SOURCE_INTERNAL | SOURCE_PGN | SOURCE_ONLINE => {}
            other => return Err(format!("unsupported source kind: {other}")),
        }
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM game_sources gs
                WHERE gs.game_id = g.id AND gs.source_kind = ?)",
        );
        params.push(Box::new(kind));
    }
    if let Some(provider) = non_empty(&input.provider) {
        match provider.as_str() {
            PROVIDER_LICHESS | PROVIDER_CHESSCOM => {}
            other => return Err(format!("unsupported online provider: {other}")),
        }
        sql.push_str(" AND g.source_platform = ?");
        params.push(Box::new(provider));
    }
    // The hierarchy picker combines classifications, providers, collections
    // and Custom as one OR group. Independent filters above remain AND.
    let mut location_clauses: Vec<String> = Vec::new();
    if let Some(values) = input.classifications.as_ref().filter(|v| !v.is_empty()) {
        for value in values {
            match value.as_str() {
                "otb" | "online" => {}
                other => return Err(format!("unsupported game classification: {other}")),
            }
        }
        let placeholders = vec!["?"; values.len()].join(", ");
        location_clauses.push(format!("g.classification IN ({placeholders})"));
        for value in values {
            params.push(Box::new(value.clone()));
        }
    }
    if let Some(values) = input.providers.as_ref().filter(|v| !v.is_empty()) {
        for value in values {
            match value.as_str() {
                PROVIDER_LICHESS | PROVIDER_CHESSCOM => {}
                other => return Err(format!("unsupported online provider: {other}")),
            }
        }
        let placeholders = vec!["?"; values.len()].join(", ");
        location_clauses.push(format!(
            "(g.classification = 'online' AND g.source_platform IN ({placeholders}))"
        ));
        for value in values {
            params.push(Box::new(value.clone()));
        }
    }
    if let Some(values) = input.provider_ids.as_ref().filter(|v| !v.is_empty()) {
        let placeholders = vec!["?"; values.len()].join(", ");
        location_clauses.push(format!("g.provider_id IN ({placeholders})"));
        for value in values {
            params.push(Box::new(value.clone()));
        }
    }
    if let Some(selected) = input.collection_ids.as_ref().filter(|ids| !ids.is_empty()) {
        let mut expanded = Vec::new();
        for id in selected {
            for descendant in collection_and_descendants(conn, id)? {
                if !expanded.contains(&descendant) {
                    expanded.push(descendant);
                }
            }
        }
        if !expanded.is_empty() {
            let placeholders = vec!["?"; expanded.len()].join(", ");
            location_clauses.push(format!(
                "(g.collection_id IN ({placeholders})
                  OR EXISTS (SELECT 1 FROM game_collection_games gcm
                              WHERE gcm.game_id = g.id AND gcm.collection_id IN ({placeholders})))"
            ));
            for id in &expanded {
                params.push(Box::new(id.clone()));
            }
            for id in &expanded {
                params.push(Box::new(id.clone()));
            }
        }
    }
    if input.custom == Some(true) {
        location_clauses.push(
            "(g.collection_id IS NULL AND NOT EXISTS
              (SELECT 1 FROM game_collection_games gc WHERE gc.game_id = g.id))"
                .into(),
        );
    }
    if let Some(ids) = input.online_account_ids.as_ref().filter(|v| !v.is_empty()) {
        let placeholders = vec!["?"; ids.len()].join(", ");
        location_clauses.push(format!(
            "EXISTS (SELECT 1 FROM game_sources ga
                      WHERE ga.game_id = g.id AND ga.account_id IN ({placeholders}))"
        ));
        for id in ids {
            params.push(Box::new(id.clone()));
        }
    }
    if let Some(keys) = input.online_account_keys.as_ref().filter(|v| !v.is_empty()) {
        let placeholders = vec!["?"; keys.len()].join(", ");
        location_clauses.push(format!(
            "EXISTS (SELECT 1 FROM game_sources gak
                      LEFT JOIN online_accounts oa2 ON oa2.id = gak.account_id
                      WHERE gak.game_id = g.id
                        AND ((gak.account_id IS NULL AND gak.source_label IN ({placeholders}))
                          OR (oa2.platform IS NOT NULL
                              AND oa2.platform || ':' || oa2.username IN ({placeholders}))))"
        ));
        for key in keys {
            params.push(Box::new(key.clone()));
        }
        for key in keys {
            params.push(Box::new(key.clone()));
        }
    }
    if !location_clauses.is_empty() {
        sql.push_str(&format!(" AND ({})", location_clauses.join(" OR ")));
    }

    column_filter_clauses(&input.column_filters, &mut sql, &mut params)?;

    // The folder picker distinguishes "all folders" (no clause) from
    // "nothing selected" (this flag): the latter matches no game at all.
    if input.match_none == Some(true) {
        sql.push_str(" AND 0 = 1");
    }

    if let Some(advanced) = input.advanced.as_ref().filter(|group| !group.conditions.is_empty()) {
        super::advanced_filter::apply(advanced, &mut sql, &mut params)?;
    }

    let account_id = non_empty(&input.online_account_id);
    let account_key = non_empty(&input.online_account_key);
    let mut account_clauses = Vec::new();
    if let Some(id) = &account_id {
        account_clauses.push("ga.account_id = ?");
        params.push(Box::new(id.clone()));
    }
    if let Some(key) = &account_key {
        // A detached account keeps its `provider:username` snapshot; a live
        // account is matched through its linked account row.
        account_clauses.push("(ga.account_id IS NULL AND ga.source_label = ?)");
        params.push(Box::new(key.clone()));
        account_clauses.push("(oa.platform IS NOT NULL AND oa.platform || ':' || oa.username = ?)");
        params.push(Box::new(key.clone()));
    }
    if !account_clauses.is_empty() {
        sql.push_str(&format!(
            " AND EXISTS (SELECT 1 FROM game_sources ga
                LEFT JOIN online_accounts oa ON oa.id = ga.account_id
                 WHERE ga.game_id = g.id AND ({}))",
            account_clauses.join(" OR ")
        ));
    }

    Ok((prefix, sql, params))
}

/// Distinct PGN filenames imported into the game library, ordered for a
/// stable location menu. Games imported before source tracking (or through
/// a direct create) have NULL/empty sources and are deliberately omitted.
pub fn list_sources(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT DISTINCT source FROM games
        WHERE source IS NOT NULL AND TRIM(source) <> ''
        ORDER BY source COLLATE NOCASE, source",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Distinct non-empty event names, most-used first. Feeds the event
/// suggestions of the save-game dialog.
///
/// Games imported from Lichess or Chess.com never contribute: their events
/// (online-game labels) would otherwise swamp the suggestions for a game
/// being saved by hand. Provenance decides, not the current folder — an
/// imported online game stays excluded wherever it is filed, while a
/// manual or PGN game merely stored under the Online hierarchy counts.
pub fn list_events(conn: &Connection) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT event FROM games
              WHERE event IS NOT NULL AND TRIM(event) <> ''
                AND (source_platform IS NULL
                     OR source_platform NOT IN ('lichess', 'chesscom'))
                AND NOT EXISTS (SELECT 1 FROM game_sources gs
                                 WHERE gs.game_id = games.id
                                   AND gs.source_kind = 'online')
              GROUP BY event
              ORDER BY COUNT(*) DESC, event COLLATE NOCASE, event",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Imported PGN filenames plus their game counts. The Games page shows one
/// collection per source file, so this replaces the manual collection list.
pub fn list_source_counts(conn: &Connection) -> Result<Vec<GameSourceSummary>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT source, COUNT(*) FROM games
        WHERE source IS NOT NULL AND TRIM(source) <> ''
        GROUP BY source
        ORDER BY source COLLATE NOCASE, source",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(GameSourceSummary {
                source: row.get(0)?,
                game_count: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn row_to_game_query_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<GameQueryRow> {
    Ok(GameQueryRow {
        id: row.get(0)?,
        collection_id: row.get(1)?,
        collection_name: row.get(2)?,
        folder_name: row.get(3)?,
        white_id: row.get(4)?,
        black_id: row.get(5)?,
        white_name: row.get(6)?,
        black_name: row.get(7)?,
        result: row.get(8)?,
        date: row.get(9)?,
        event: row.get(10)?,
        eco: row.get(11)?,
        opening: row.get(12)?,
        source: row.get(13)?,
        source_platform: row.get(14)?,
        external_game_id: row.get(15)?,
        classification: row.get(16)?,
        provider: row.get(17)?,
        white_player_name: row.get(18)?,
        black_player_name: row.get(19)?,
        white_account_name: row.get(20)?,
        black_account_name: row.get(21)?,
        time_control_raw: row.get(22)?,
        time_control_base_seconds: row.get(23)?,
        time_control_increment_seconds: row.get(24)?,
        time_control_category: row.get(25)?,
        ply_count: row.get(26)?,
        move_count: row.get(31)?,
        white_elo: row.get(27)?,
        black_elo: row.get(28)?,
        source_kind: row.get(29)?,
        source_label: row.get(30)?,
        folder_path: row.get(32)?,
    })
}

/// Server-side game library search: combined filters (player/color/
/// opponent/result/date/location/search) evaluated in SQLite, whitelisted
/// sort, LIMIT/OFFSET pagination with a total count — the frontend never
/// holds more than one page. Rows carry metadata only; the PGN loads
/// through `get_game` when a row is opened.
///
/// An optional `position_fen` narrows the result by replaying candidate
/// PGNs (the same canonical EPD match as the explorer) before the SQL page
/// and total are computed.
pub fn query(conn: &Connection, input: &GameQueryInput) -> Result<GameQueryResult, String> {
    let position_fen = input
        .position_fen
        .as_deref()
        .map(str::trim)
        .filter(|fen| !fen.is_empty());
    let Some(position_fen) = position_fen else {
        return query_sql(conn, input);
    };
    let target = super::explorer::position_key(position_fen)?;
    let limit = input.limit.unwrap_or(50).clamp(1, 500);
    let offset = input.offset.unwrap_or(0).max(0);
    let candidates = pgns_matching(conn, input)?;
    let matching_ids: Vec<String> = candidates
        .into_iter()
        .filter(|(_, pgn, _)| super::explorer::reaches_position(pgn, &target))
        .map(|(id, _, _)| id)
        .collect();
    if matching_ids.is_empty() {
        return Ok(GameQueryResult {
            items: Vec::new(),
            total: 0,
            limit,
            offset,
        });
    }
    let mut scoped = input.clone();
    scoped.position_fen = None;
    scoped.game_ids = Some(matching_ids);
    query_sql(conn, &scoped)
}

fn query_sql(conn: &Connection, input: &GameQueryInput) -> Result<GameQueryResult, String> {
    let limit = input.limit.unwrap_or(50).clamp(1, 500);
    let offset = input.offset.unwrap_or(0).max(0);
    // Whitelisted ORDER BY fragments only — sort/direction never reach SQL as
    // raw strings. NULL sort keys always sort last (the IS NULL term ignores
    // direction), then id breaks ties so pages never overlap.
    let dir = match input.direction.as_deref().unwrap_or("desc") {
        "asc" => "ASC",
        "desc" => "DESC",
        other => return Err(format!("unsupported sort direction: {other}")),
    };
    let order_by = match input.sort.as_deref().unwrap_or("date") {
        "date" => format!("(g.date IS NULL) ASC, g.date {dir}"),
        "white" => format!("(g.white_name IS NULL) ASC, g.white_name COLLATE NOCASE {dir}"),
        "black" => format!("(g.black_name IS NULL) ASC, g.black_name COLLATE NOCASE {dir}"),
        "result" => format!("g.result {dir}"),
        "ply" => format!("(g.ply_count IS NULL) ASC, g.ply_count {dir}"),
        "event" => format!("(g.event IS NULL) ASC, g.event COLLATE NOCASE {dir}"),
        "eco" => format!("(g.eco IS NULL) ASC, g.eco COLLATE NOCASE {dir}"),
        "opening" => format!("(g.opening IS NULL) ASC, g.opening COLLATE NOCASE {dir}"),
        "whiteelo" => format!("(g.white_elo IS NULL) ASC, g.white_elo {dir}"),
        "blackelo" => format!("(g.black_elo IS NULL) ASC, g.black_elo {dir}"),
        "timecontrol" => format!(
            "(g.time_control_base_seconds IS NULL) ASC, g.time_control_base_seconds {dir}, g.time_control_increment_seconds {dir}"
        ),
        "category" => format!(
            "(g.time_control_category IS NULL) ASC, g.time_control_category COLLATE NOCASE {dir}"
        ),
        "sourcetype" => format!(
            "(EXISTS (SELECT 1 FROM game_sources gs WHERE gs.game_id = g.id)) DESC, CASE (SELECT gs.source_kind FROM game_sources gs WHERE gs.game_id = g.id ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END, gs.created_at, gs.id LIMIT 1) WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END {dir}"
        ),
        "source" => format!(
            "((SELECT gs.source_label FROM game_sources gs WHERE gs.game_id = g.id ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END, gs.created_at, gs.id LIMIT 1) IS NULL) ASC, (SELECT gs.source_label FROM game_sources gs WHERE gs.game_id = g.id ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 WHEN 'pgn' THEN 1 ELSE 2 END, gs.created_at, gs.id LIMIT 1) COLLATE NOCASE {dir}"
        ),
        other => return Err(format!("unsupported sort field: {other}")),
    };

    let (prefix, where_sql, count_params) = query_where(conn, input)?;
    let total: i64 = conn
        .query_row(
            &format!(
                "{prefix}SELECT COUNT(*) FROM games g
         LEFT JOIN game_collections c ON c.id = g.collection_id
         LEFT JOIN folders f ON f.id = c.folder_id
        WHERE {where_sql}"
            ),
            params_from_iter(
                count_params
                    .iter()
                    .map(|b| b.as_ref() as &dyn rusqlite::ToSql),
            ),
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;

    let (prefix, where_sql, page_params) = query_where(conn, input)?;
    let sql = format!(
        "{prefix}SELECT {QUERY_COLS}, g.move_count, {} AS folder_path
       FROM games g
       LEFT JOIN game_collections c ON c.id = g.collection_id
       LEFT JOIN folders f ON f.id = c.folder_id
      WHERE {where_sql}
      ORDER BY {order_by}, g.id {dir}
      LIMIT ? OFFSET ?",
        folder_path_expr()
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = page_params.iter().map(|b| b.as_ref()).collect();
    bound.push(&limit);
    bound.push(&offset);
    let rows = stmt
        .query_map(bound.as_slice(), row_to_game_query_row)
        .map_err(|e| e.to_string())?;
    let items = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(GameQueryResult {
        items,
        total,
        limit,
        offset,
    })
}

/// Ids of every game matching the same filters as `query`, ignoring pagination.
/// Used by "Select All" so very large selections do not require loading pages.
pub fn query_ids(conn: &Connection, input: &GameQueryInput) -> Result<Vec<String>, String> {
    let (prefix, where_sql, params) = query_where(conn, input)?;
    let sql = format!(
        "{prefix}SELECT g.id FROM games g
        LEFT JOIN game_collections c ON c.id = g.collection_id
        LEFT JOIN folders f ON f.id = c.folder_id
       WHERE {where_sql} ORDER BY g.id"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params_from_iter(params.iter().map(|b| b.as_ref() as &dyn rusqlite::ToSql)),
            |row| row.get::<_, String>(0),
        )
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Distinct displayed values of one column matching the current library
/// filters (with that column's own filter cleared) and an optional typed
/// suggestion search. Feeds the filter-row autocomplete.
pub fn column_values(
    conn: &Connection,
    input: &GameColumnValuesInput,
) -> Result<Vec<String>, String> {
    let expr = column_display_expr(&input.column)?;
    let mut query = input.query.clone().unwrap_or_default();
    query
        .column_filters
        .retain(|filter| filter.column != input.column);
    let (prefix, where_sql, mut params) = query_where(conn, &query)?;
    let mut sql = format!(
        "{prefix}SELECT DISTINCT {expr} AS v FROM games g \
         LEFT JOIN game_collections c ON c.id = g.collection_id \
         LEFT JOIN folders f ON f.id = c.folder_id \
         WHERE {where_sql} AND {expr} IS NOT NULL AND TRIM(CAST({expr} AS TEXT)) <> ''"
    );
    if let Some(search) = input
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let pattern = format!("%{}%", escape_like(&super::normalize_name(search)));
        sql.push_str(&format!(
            " AND {} LIKE ? ESCAPE '\\'",
            sql_normalized(&expr)
        ));
        params.push(Box::new(pattern));
    }
    sql.push_str(" ORDER BY v COLLATE NOCASE LIMIT 50");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params_from_iter(params.iter().map(|b| b.as_ref() as &dyn rusqlite::ToSql)),
            |row| row.get::<_, String>(0),
        )
        .map_err(|e| e.to_string())?;
    let mut values = Vec::new();
    for row in rows {
        values.push(row.map_err(|e| e.to_string())?);
    }
    Ok(values)
}

/// PGN text plus the stored result for every game matching the same
/// filters as the browser. The opening explorer needs movetext rather than
/// a metadata page, but filter semantics must stay identical, so this
/// reuses `query_where` instead of growing a second WHERE builder. Ordered
/// by id so aggregation is deterministic.
pub(crate) fn pgns_matching(
    conn: &Connection,
    input: &GameQueryInput,
) -> Result<Vec<(String, String, String)>, String> {
    let (prefix, where_sql, params) = query_where(conn, input)?;
    let sql = format!(
        "{prefix}SELECT g.id, g.pgn, g.result FROM games g
         LEFT JOIN game_collections c ON c.id = g.collection_id
         LEFT JOIN folders f ON f.id = c.folder_id
        WHERE {where_sql} ORDER BY g.id"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params_from_iter(params.iter().map(|b| b.as_ref() as &dyn rusqlite::ToSql)),
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Export the games matching a library filter as one multi-game PGN document.
///
/// The stored PGN is already lossless, so export only adds the document
/// separator plus the game metadata that lives in dedicated columns: Elo
/// headers and the game-level comment. `pgns_matching` keeps its three-column
/// shape because the explorer also consumes it.
pub fn export_pgns(conn: &Connection, input: &GameQueryInput) -> Result<String, String> {
    let (prefix, where_sql, params) = query_where(conn, input)?;
    let sql = format!(
        "{prefix}SELECT g.id, g.pgn, g.result, g.white_elo, g.black_elo, g.comments
         FROM games g
         LEFT JOIN game_collections c ON c.id = g.collection_id
         LEFT JOIN folders f ON f.id = c.folder_id
        WHERE {where_sql} ORDER BY g.id"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let games = stmt
        .query_map(
            params_from_iter(params.iter().map(|b| b.as_ref() as &dyn rusqlite::ToSql)),
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<i64>>(3)?,
                    row.get::<_, Option<i64>>(4)?,
                    row.get::<_, Option<String>>(5)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut out = String::new();
    for (_id, pgn, white_elo, black_elo, comments) in games {
        let trimmed = pgn.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !out.is_empty() {
            out.push_str("\n\n");
        }
        out.push_str(&with_game_metadata(trimmed, white_elo, black_elo, comments.as_deref()));
    }
    Ok(out)
}

/// Write Elo headers and a game-level comment into a stored PGN.
///
/// Header edits are limited to the header block; the movetext is untouched
/// apart from the comment, which is inserted before the first move exactly
/// once. A missing rating never removes an existing header, so a raw imported
/// PGN that the parser could not interpret stays intact.
fn with_game_metadata(
    pgn: &str,
    white_elo: Option<i64>,
    black_elo: Option<i64>,
    comments: Option<&str>,
) -> String {
    let mut text = pgn.to_string();
    for (key, value) in [("WhiteElo", white_elo), ("BlackElo", black_elo)] {
        let Some(value) = value else { continue };
        text = set_header(&text, key, &value.to_string());
    }
    let comment = comments.map(str::trim).filter(|text| !text.is_empty());
    if comment_needs_sync(&text, comment) {
        text = sync_pgn_comment(&text, comment);
    }
    text
}

/// True when the PGN's effective game comment differs from the stored value,
/// an existing `[comments]` header still holds another value alongside a
/// matching root brace comment, or a stored comment has no `[comments]`
/// header at all (manually added games carry their comment only as a root
/// brace comment, or only in the column, until one is written for them).
fn comment_needs_sync(pgn: &str, comment: Option<&str>) -> bool {
    if super::game_metadata::extract_game_comment(pgn).as_deref() != comment {
        return true;
    }
    match super::game_metadata::comment_header(pgn) {
        Some(header) => header.as_deref() != comment,
        None => comment.is_some(),
    }
}

/// Replace `[Key "..."]` in the header block, or append it at the end of the
/// headers when absent. The value is escaped for PGN.
fn set_header(pgn: &str, key: &str, value: &str) -> String {
    let escaped = value.replace('\\', "\\\\").replace('"', "\\\"");
    let line = format!("[{key} \"{escaped}\"]");
    let mut lines: Vec<String> = pgn.lines().map(str::to_string).collect();
    let header_end = lines
        .iter()
        .position(|line| !line.trim_start().starts_with('['))
        .unwrap_or(lines.len());
    if let Some(existing) = lines[..header_end]
        .iter()
        .position(|line| line.trim_start().starts_with(&format!("[{key} ")))
    {
        lines[existing] = line;
    } else {
        lines.insert(header_end, line);
    }
    lines.join("\n")
}

/// Insert/update/remove the stored PGN's game-level comment so the PGN and
/// `games.comments` stay in sync. Leading root brace comments are rewritten
/// (shape-only root comments are preserved), an existing `[comments "…"]` /
/// `[comment "…"]` header is updated/removed in place, a `[Comments "…"]`
/// header is invented when a comment exists but the PGN has none (manually
/// added games), and per-move comments are untouched.
fn sync_pgn_comment(pgn: &str, comment: Option<&str>) -> String {
    let comment = comment.map(str::trim).filter(|text| !text.is_empty());
    let header_style = super::game_metadata::comment_header(pgn).is_some()
        && super::game_metadata::extract_root_comment(pgn).is_none();
    let with_header = sync_comment_header(pgn, comment);
    if header_style {
        return with_header;
    }
    rewrite_root_comment(&with_header, comment)
}

fn comment_header_key(line: &str) -> Option<&str> {
    let rest = line.trim_start().strip_prefix('[')?;
    let key_end = rest.find(|c: char| c.is_whitespace() || c == '"' || c == ']')?;
    if key_end == 0 {
        return None;
    }
    let key = &rest[..key_end];
    if key.eq_ignore_ascii_case("comments") || key.eq_ignore_ascii_case("comment") {
        Some(key)
    } else {
        None
    }
}

fn escape_comment_header(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\r', " ")
        .replace('\n', " ")
}

fn sync_comment_header(pgn: &str, comment: Option<&str>) -> String {
    let lines: Vec<&str> = pgn.split('\n').collect();
    let header_end = lines
        .iter()
        .position(|line| !line.trim_start().starts_with('['))
        .unwrap_or(lines.len());
    let mut changed = false;
    let mut other_headers = false;
    let mut seen_comment_header = false;
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    for (index, line) in lines.iter().enumerate() {
        if index < header_end {
            if let Some(key) = comment_header_key(line) {
                changed = true;
                seen_comment_header = true;
                if let Some(comment) = comment {
                    out.push(format!("[{key} \"{}\"]", escape_comment_header(comment)));
                }
                continue;
            }
            if line.trim_start().starts_with('[') {
                other_headers = true;
            }
        }
        out.push((*line).to_string());
    }
    // Manually added games have no comment header to update in place;
    // invent one so the exported/stored PGN carries the comment as a
    // `[Comments "…"]` tag like an imported header-style game does.
    if !seen_comment_header {
        if let Some(comment) = comment {
            let at = header_end.min(out.len());
            out.insert(at, format!("[Comments \"{}\"]", escape_comment_header(comment)));
            changed = true;
            other_headers = true;
        }
    }
    if !changed {
        return pgn.to_string();
    }
    let joined = out.join("\n");
    if other_headers {
        joined
    } else {
        joined.trim_start_matches('\n').to_string()
    }
}

fn comment_blocks(comment: &str) -> Vec<String> {
    comment
        .split('}')
        .map(str::trim)
        .filter(|part| !part.is_empty())
        .map(|part| format!("{{{part}}}"))
        .collect()
}

fn rewrite_root_comment(pgn: &str, comment: Option<&str>) -> String {
    let start = super::game_metadata::movetext_start(pgn);
    let (head, body) = pgn.split_at(start);
    let bytes = body.as_bytes();
    let mut index = 0usize;
    let mut kept_shapes: Vec<String> = Vec::new();
    loop {
        let mut next = index;
        while next < bytes.len() && bytes[next].is_ascii_whitespace() {
            next += 1;
        }
        if next >= bytes.len() || bytes[next] != b'{' {
            index = next;
            break;
        }
        let Some(end) = bytes[next + 1..].iter().position(|&b| b == b'}') else {
            index = next;
            break;
        };
        let content = &body[next + 1..next + 1 + end];
        let stripped = super::game_metadata::strip_shape_directives(content);
        if stripped.is_empty() && !content.trim().is_empty() {
            kept_shapes.push(format!("{{{content}}}"));
        }
        index = next + end + 2;
    }
    let mut rebuilt = String::new();
    if let Some(comment) = comment {
        for block in comment_blocks(comment) {
            rebuilt.push_str(&block);
            rebuilt.push(' ');
        }
    }
    for shape in &kept_shapes {
        rebuilt.push_str(shape);
        rebuilt.push(' ');
    }
    rebuilt.push_str(&body[index..]);
    format!("{head}{rebuilt}")
}

/// Read one `[Tag "value"]` header out of a PGN text. The implementation
/// lives in `game_metadata` (shared with the online importer and the
/// platform adapters); this delegate keeps existing call sites unchanged.
pub(crate) fn extract_header(pgn: &str, key: &str) -> Option<String> {
    super::game_metadata::extract_header(pgn, key)
}

/// The game's start position, for structural validation (chess legality
/// itself is the frontend's job).
fn extract_fen_tag(pgn: &str) -> Option<String> {
    extract_header(pgn, "FEN")
}



fn validate_game(conn: &Connection, input: &GameInput) -> Result<(), String> {
    for (label, elo) in [("white", input.white_elo), ("black", input.black_elo)] {
        if let Some(elo) = elo {
            if !(1..=4000).contains(&elo) {
                return Err(format!(
                    "invalid {label} rating {elo} (expected 1 to 4000)"
                ));
            }
        }
    }
    if let Some(result) = &input.result {
        if !RESULT_VALUES.contains(&result.as_str()) {
            return Err(format!(
                "invalid result '{result}' (expected one of {})",
                RESULT_VALUES.join(", ")
            ));
        }
    }
    if let Some(fen) = extract_fen_tag(&input.pgn) {
        validate_fen_structure(&fen)?;
    }
    for (label, player_id) in [("white", &input.white_id), ("black", &input.black_id)] {
        if let Some(id) = player_id {
            super::players::get(conn, id).map_err(|e| format!("{label} player: {e}"))?;
        }
    }
    Ok(())
}

/// Resolve a player link for inserts: keep the explicit name when given,
/// else take the linked player's stored name so denormalized copies stay
/// complete.
fn resolve_player(
    conn: &Connection,
    player_id: Option<&str>,
    name: Option<&str>,
) -> Result<(Option<String>, Option<String>), String> {
    match player_id {
        Some(id) => {
            let player = super::players::get(conn, id)?;
            Ok((
                Some(id.to_string()),
                Some(name.unwrap_or(&player.name).to_string()),
            ))
        }
        None => Ok((None, name.map(str::to_string))),
    }
}

/// Resolve a player link for updates. Explicit patches win: clearing the id
/// detaches the link (keeping the denormalized name unless a name patch
/// clears it too); a name patch alone rewrites the denormalized name.
fn resolve_player_update(
    conn: &Connection,
    id_patch: &Option<Option<String>>,
    name_patch: &Option<Option<String>>,
    current_id: &Option<String>,
    current_name: &Option<String>,
) -> Result<(Option<String>, Option<String>), String> {
    match (id_patch, name_patch) {
        (None, None) => Ok((current_id.clone(), current_name.clone())),
        (None, Some(name)) => Ok((current_id.clone(), name.clone())),
        (Some(id), name) => match id.as_deref() {
            None => Ok((
                None,
                name.as_ref()
                    .cloned()
                    .unwrap_or_else(|| current_name.clone()),
            )),
            Some(id) => {
                let player = super::players::get(conn, id)?;
                let name = match name {
                    Some(name) => name.clone(),
                    None => Some(player.name.clone()),
                };
                Ok((Some(id.to_string()), name))
            }
        },
    }
}

/// Import-only extras stamped onto a game at insert time. `content_hash`
/// set to `Some` participates in duplicate detection; `None` (manual
/// creates and deliberate "import anyway" copies) never collides.
/// `source_platform`/`external_game_id`/`imported_via_account_id` are the
/// provenance of an online game; the PGN import path leaves them empty.
pub(crate) struct ImportMeta {
    source: Option<String>,
    content_hash: Option<String>,
    source_platform: Option<String>,
    external_game_id: Option<String>,
    imported_via_account_id: Option<String>,
    classification: String,
}

impl ImportMeta {
    /// The extras of a plain PGN import: source label, hash and classification.
    fn imported(
        source: Option<String>,
        content_hash: Option<String>,
        classification: String,
        provider: Option<String>,
    ) -> Self {
        ImportMeta {
            source,
            content_hash,
            source_platform: if classification == "online" {
                provider
            } else {
                None
            },
            external_game_id: None,
            imported_via_account_id: None,
            classification,
        }
    }
}

pub(crate) fn insert_game(
    conn: &Connection,
    collection_id: Option<&str>,
    input: &GameInput,
    import: Option<&ImportMeta>,
    provider_id: &str,
    classification: &str,
) -> Result<Game, String> {
    validate_game(conn, input)?;
    // Stage 3 gate: standard chess only, checked before any INSERT so a
    // rejected game leaves no partial row. Batch imports turn this error
    // into a per-game failure and continue with the rest of the file.
    super::game_metadata::validate_supported_variant(&input.pgn, None)?;
    if let Some(id) = collection_id {
        assert_folder_can_receive_games(conn, id)?;
    }
    if classification != "otb" && classification != "online" {
        return Err(format!("unknown game classification '{classification}'"));
    }
    // Explicit fields win; PGN headers fill the gaps so a raw game import
    // carries its metadata into the queryable columns. The header values
    // come from the shared metadata extraction (`game_metadata::extract`),
    // which returns exactly what the previous per-header reads produced.
    let extracted = super::game_metadata::extract(&input.pgn);
    let super::game_metadata::ExtractedMetadata {
        white_name: white_header,
        black_name: black_header,
        white_elo: white_elo_header,
        black_elo: black_elo_header,
        result: result_header,
        date: date_header,
        event: event_header,
        site: site_header,
        round: round_header,
        eco: eco_header,
        opening: opening_header,
        opening_ply: opening_ply_header,
        comments: comments_from_pgn,
        ply_count,
        time_control_raw,
        time_control,
        time_control_base_seconds,
        time_control_increment_seconds,
        time_control_category,
        errors: extraction_errors,
    } = extracted;
    let time_control_json = super::game_metadata::time_control_json(&time_control);
    let extraction_error: Option<String> = if extraction_errors.is_empty() {
        None
    } else {
        Some(extraction_errors.join("; "))
    };
    let white_name = input
        .white_name
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| white_header.as_deref().filter(|n| !n.trim().is_empty()));
    let black_name = input
        .black_name
        .as_deref()
        .filter(|n| !n.trim().is_empty())
        .or_else(|| black_header.as_deref().filter(|n| !n.trim().is_empty()));
    let (white_id, white_name) = resolve_player(conn, input.white_id.as_deref(), white_name)?;
    let (black_id, black_name) = resolve_player(conn, input.black_id.as_deref(), black_name)?;
    let result = input
        .result
        .as_deref()
        .or(result_header.as_deref())
        .unwrap_or("*");
    if !RESULT_VALUES.contains(&result) {
        return Err(format!(
            "invalid result '{result}' (expected one of {})",
            RESULT_VALUES.join(", ")
        ));
    }
    let date = input.date.as_deref().or(date_header.as_deref());
    let event = input.event.as_deref().or(event_header.as_deref());
    let site = input.site.as_deref().or(site_header.as_deref());
    let round = input.round.as_deref().or(round_header.as_deref());
    // An empty rating field is "not recorded", never zero. Explicit input wins
    // over the PGN header, so a user edit is not overwritten by the raw game.
    let white_elo = input.white_elo.or(white_elo_header);
    let black_elo = input.black_elo.or(black_elo_header);
    let comments = match input.comments.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed.to_string())
            }
        }
        None => comments_from_pgn,
    };
    let mut pgn = input.pgn.clone();
    if comment_needs_sync(&pgn, comments.as_deref()) {
        pgn = sync_pgn_comment(&pgn, comments.as_deref());
    }
    let (
        imported_at,
        source,
        content_hash,
        source_platform,
        external_game_id,
        imported_via_account_id,
        stored_classification,
    ) = match import {
        Some(meta) => (
            Some(now_ms()),
            meta.source.clone(),
            meta.content_hash.clone(),
            meta.source_platform.clone(),
            meta.external_game_id.clone(),
            meta.imported_via_account_id.clone(),
            meta.classification.clone(),
        ),
        None => (
            None,
            None,
            None,
            None,
            None,
            None,
            classification.to_string(),
        ),
    };
    let id: String = conn
        .query_row(
            &format!(
                "INSERT INTO games (collection_id, white_id, black_id, white_name, black_name,
                            white_elo, black_elo, result, date, event, site, round, eco,
                            opening, comments, pgn,
                            content_hash, imported_at, source, source_platform,
                            external_game_id, imported_via_account_id,
                            created_at, modified_at, classification, provider_id,
                            opening_ply, ply_count, metadata_extracted_version,
                            metadata_extraction_error, time_control_raw,
                            time_control_json, time_control_base_seconds,
                            time_control_increment_seconds, time_control_category)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                 ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?23, ?24, ?25, ?26, ?27, ?28, ?29,
                 ?30, ?31, ?32, ?33, ?34)
         RETURNING id"
            ),
            params![
                collection_id,
                white_id,
                black_id,
                white_name,
                black_name,
                white_elo,
                black_elo,
                result,
                date,
                event,
                site,
                round,
                eco_header,
                opening_header,
                comments,
                pgn,
                content_hash,
                imported_at,
                source,
                source_platform,
                external_game_id,
                imported_via_account_id,
                now_ms(),
                stored_classification,
                provider_id,
                opening_ply_header,
                ply_count,
                super::game_metadata::METADATA_EXTRACTED_VERSION,
                extraction_error,
                time_control_raw,
                time_control_json,
                time_control_base_seconds,
                time_control_increment_seconds,
                time_control_category
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;

    // Participants are the authoritative player relationship; the legacy
    // white_*/black_* columns above stay their mirror.
    super::participants::ensure_for_game(conn, &id)?;

    // The source row is written with the game, inside the caller's
    // transaction/savepoint. Manual games are internal; PGN imports carry the
    // original filename as their label.
    let (source_kind, source_label) = match import {
        Some(meta) => (SOURCE_PGN, meta.source.clone()),
        None => (SOURCE_INTERNAL, None),
    };
    game_sources::insert(
        conn,
        &game_sources::GameSourceInput {
            game_id: id.clone(),
            source_kind: source_kind.to_string(),
            provider: if stored_classification == "online" {
                source_platform.clone()
            } else {
                None
            },
            provider_game_id: None,
            account_id: None,
            account_provider_id: None,
            account_username: None,
            source_label,
        },
    )?;
    get_game(conn, &id)
}

pub fn create_game(
    conn: &Connection,
    collection_id: Option<&str>,
    input: &GameInput,
) -> Result<Game, String> {
    if let Some(collection) = collection_id {
        get_collection(conn, collection)?;
    }
    insert_game(
        conn,
        collection_id,
        input,
        None,
        providers::PROVIDER_OTB,
        "otb",
    )
}

/// Create a game with explicit classification and collection memberships.
pub fn create_game_with_options(
    conn: &Connection,
    input: &GameInput,
    options: &GameWriteOptions,
) -> Result<Game, String> {
    let (provider_id, classification) = options.resolve(conn)?;
    if options.collection_ids.is_empty() {
        assert_provider_can_store_direct_games(conn, &provider_id)?;
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start game create: {e}"))?;
    let game = insert_game(&tx, None, input, None, &provider_id, &classification)?;
    set_game_collections(&tx, &game.id, &options.collection_ids)?;
    tx.commit()
        .map_err(|e| format!("cannot commit game create: {e}"))?;
    get_game(conn, &game.id)
}

pub fn update_game(conn: &Connection, input: &GameUpdateInput) -> Result<Game, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start game update: {e}"))?;
    let game = update_game_in_tx(&tx, input)?;
    tx.commit()
        .map_err(|e| format!("cannot commit game update: {e}"))?;
    Ok(game)
}

/// Same update rules as [`update_game`], but without owning the transaction.
/// The explicit game/analysis save needs to commit the game and all of its
/// evaluations atomically.
pub(crate) fn update_game_in_tx(
    conn: &Connection,
    input: &GameUpdateInput,
) -> Result<Game, String> {
    let game = get_game(conn, &input.id)?;
    let white = resolve_player_update(
        conn,
        &input.white_id,
        &input.white_name,
        &game.white_id,
        &game.white_name,
    )?;
    let black = resolve_player_update(
        conn,
        &input.black_id,
        &input.black_name,
        &game.black_id,
        &game.black_name,
    )?;
    let result = match &input.result {
        Some(patch) => patch.clone().unwrap_or_else(|| "*".to_string()),
        None => game.result.clone(),
    };
    let date = match &input.date {
        Some(patch) => patch.clone(),
        None => game.date.clone(),
    };
    let event = match &input.event {
        Some(patch) => patch.clone(),
        None => game.event.clone(),
    };
    let site = match &input.site {
        Some(patch) => patch.clone(),
        None => game.site.clone(),
    };
    let round = match &input.round {
        Some(patch) => patch.clone(),
        None => game.round.clone(),
    };
    // A missing field preserves the stored rating/comment; an explicit null
    // clears it. The distinction matters: clearing is a user action, whereas a
    // dialog that does not touch ratings must not erase them.
    let white_elo = match &input.white_elo {
        Some(patch) => *patch,
        None => game.white_elo,
    };
    let black_elo = match &input.black_elo {
        Some(patch) => *patch,
        None => game.black_elo,
    };
    let explicit_comments = input.comments.is_some();
    let mut comments = match &input.comments {
        Some(patch) => patch
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string),
        None => game.comments.clone(),
    };
    let mut pgn = input.pgn.clone().unwrap_or_else(|| game.pgn.clone());
    if !explicit_comments && comments.is_none() {
        comments = super::game_metadata::extract_game_comment(&pgn);
    }
    if comment_needs_sync(&pgn, comments.as_deref()) {
        pgn = sync_pgn_comment(&pgn, comments.as_deref());
    }
    // Re-lifted from the final PGN exactly as before, via the shared
    // extraction so update and insert can never disagree.
    let extracted = super::game_metadata::extract(&pgn);
    let eco = extracted.eco;
    let opening = extracted.opening;
    let opening_ply = extracted.opening_ply;
    // A changed PGN must still be standard chess; a metadata-only edit
    // keeps working even for a legacy row imported before this gate.
    if pgn != game.pgn {
        super::game_metadata::validate_supported_variant(&pgn, None)?;
    }
    // Ply metadata is a pure function of the PGN text: recompute it only
    // when the text actually changes, so a metadata-only edit (ratings,
    // names, folders) never rewrites it.
    let (
        ply_count,
        metadata_extracted_version,
        metadata_extraction_error,
        time_control_raw,
        time_control_json,
        time_control_base_seconds,
        time_control_increment_seconds,
        time_control_category,
    ) = if pgn != game.pgn {
        let error: Option<String> = if extracted.errors.is_empty() {
            None
        } else {
            Some(extracted.errors.join("; "))
        };
        (
            extracted.ply_count,
            super::game_metadata::METADATA_EXTRACTED_VERSION,
            error,
            extracted.time_control_raw.clone(),
            super::game_metadata::time_control_json(&extracted.time_control),
            extracted.time_control_base_seconds,
            extracted.time_control_increment_seconds,
            extracted.time_control_category.clone(),
        )
    } else {
        // Preserve the stored structured JSON verbatim (NULL vs "[]" for
        // -/? is not recoverable from the parsed DTO alone).
        let stored_json: Option<String> = conn
            .query_row(
                "SELECT time_control_json FROM games WHERE id = ?1",
                rusqlite::params![input.id],
                |row| row.get(0),
            )
            .unwrap_or(None);
        (
            game.ply_count,
            game.metadata_extracted_version,
            game.metadata_extraction_error.clone(),
            game.time_control_raw.clone(),
            stored_json,
            game.time_control_base_seconds,
            game.time_control_increment_seconds,
            game.time_control_category.clone(),
        )
    };
    let write = GameWriteOptions {
        provider_id: input.provider_id.clone().or_else(|| {
            if input.classification.is_none() && input.provider.is_none() {
                Some(game.provider_id.clone())
            } else {
                None
            }
        }),
        classification: input.classification.clone(),
        provider: input.provider.clone().unwrap_or(None),
        collection_ids: input.collection_ids.clone().unwrap_or_default(),
    };
    let (provider_id, classification) = write.resolve(conn)?;
    // Bare-provider storage (no folder memberships in the result) requires
    // the provider's games capability; scoped saves are checked per folder.
    let stores_directly = match &input.collection_ids {
        Some(ids) => ids.is_empty(),
        None => game.collection_ids.is_empty(),
    };
    if stores_directly {
        assert_provider_can_store_direct_games(conn, &provider_id)?;
    }
    let provider = if classification == "online" {
        write.provider.clone()
    } else {
        None
    };

    validate_game(
        conn,
        &GameInput {
            white_id: white.0.clone(),
            black_id: black.0.clone(),
            white_name: white.1.clone(),
            black_name: black.1.clone(),
            white_elo,
            black_elo,
            result: Some(result.clone()),
            date: date.clone(),
            event: event.clone(),
            site: site.clone(),
            round: round.clone(),
            comments: comments.clone(),
            pgn: pgn.clone(),
        },
    )?;
    conn.execute(
        "UPDATE games SET white_id = ?1, black_id = ?2, white_name = ?3, black_name = ?4,
                        white_elo = ?5, black_elo = ?6,
                        result = ?7, date = ?8, event = ?9, site = ?10, round = ?11,
                        comments = ?12, pgn = ?13,
                        modified_at = ?14, classification = ?15, source_platform = ?16,
                        provider_id = ?17, eco = ?18, opening = ?19, opening_ply = ?20,
                        ply_count = ?21, metadata_extracted_version = ?22,
                        metadata_extraction_error = ?23, time_control_raw = ?24,
                        time_control_json = ?25, time_control_base_seconds = ?26,
                        time_control_increment_seconds = ?27,
                        time_control_category = ?28
       WHERE id = ?29",
        params![
            white.0,
            black.0,
            white.1,
            black.1,
            white_elo,
            black_elo,
            result,
            date,
            event,
            site,
            round,
            comments,
            pgn,
            now_ms(),
            classification,
            provider,
            provider_id,
            eco,
            opening,
            opening_ply,
            ply_count,
            metadata_extracted_version,
            metadata_extraction_error,
            time_control_raw,
            time_control_json,
            time_control_base_seconds,
            time_control_increment_seconds,
            time_control_category,
            input.id
        ],
    )
    .map_err(|e| e.to_string())?;
    // An explicit participant patch is mirrored into the participant rows
    // (and back), so both representations stay equal. A changed participant
    // name is resolved to a person (or creates one) in the same transaction.
    for (color, id_patch, name_patch, resolved) in [
        ("white", &input.white_id, &input.white_name, &white),
        ("black", &input.black_id, &input.black_name, &black),
    ] {
        if id_patch.is_none() && name_patch.is_none() {
            continue;
        }
        let mut player_id = resolved.0.clone();
        let resolved_name = resolved.1.clone();
        if let Some(name) = name_patch {
            // Compare with the game before this update: the database trigger
            // already copied the new name into the participant row.
            let before = if color == "white" {
                game.white_name.as_deref()
            } else {
                game.black_name.as_deref()
            };
            let changed = name.as_deref() != before
                && !name.as_deref().unwrap_or("").trim().is_empty();
            if changed {
                match super::players::resolve_or_create(conn, resolved_name.as_deref().unwrap_or(""))? {
                    resolution if resolution.player_id.is_some() => {
                        player_id = resolution.player_id;
                    }
                    _ => {
                        // Ambiguous: keep the name but never guess a person.
                        player_id = None;
                    }
                }
            }
        }
        super::participants::set_side(
            conn,
            &input.id,
            color,
            player_id.as_deref(),
            resolved_name.as_deref(),
        )?;
    }
    // A participant that moved away may have been its player's last game.
    super::players::prune_players_without_games(conn)?;
    if let Some(ids) = &input.collection_ids {
        set_game_collections(conn, &input.id, ids)?;
        // Memberships are authoritative once replaced; clear the legacy
        // single-folder pointer so the game does not linger in both places.
        conn.execute(
            "UPDATE games SET collection_id = NULL WHERE id = ?1",
            params![input.id],
        )
        .map_err(|e| e.to_string())?;
    }
    get_game(conn, &input.id)
}

pub fn delete_game(conn: &Connection, id: &str) -> Result<(), String> {
    get_game(conn, id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start game delete: {e}"))?;
    tx.execute("DELETE FROM games WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    // A player whose only game just disappeared leaves the player list; a
    // hand-added player was never a candidate and keeps its row.
    super::players::prune_players_without_games(&tx)?;
    tx.commit()
        .map_err(|e| format!("cannot commit game delete: {e}"))?;
    Ok(())
}

/// Delete a set of games in one transaction. Membership/provenance rows
/// cascade with the game; players left without any game are removed too.
/// Returns the number removed.
pub fn delete_games(conn: &Connection, ids: &[String]) -> Result<i64, String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start game delete: {e}"))?;
    let mut deleted = 0i64;
    for id in ids {
        deleted += tx
            .execute("DELETE FROM games WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())? as i64;
    }
    super::players::prune_players_without_games(&tx)?;
    tx.commit()
        .map_err(|e| format!("cannot commit game delete: {e}"))?;
    Ok(deleted)
}

/// Move a set of games to one destination: the provider (which derives their
/// classification) plus the folder memberships scoped below it. The folder
/// list is authoritative, so moving to a bare provider clears memberships.
pub fn set_games_destination(
    conn: &Connection,
    ids: &[String],
    provider_id: &str,
    collection_ids: &[String],
) -> Result<i64, String> {
    let provider = providers::get(conn, provider_id)?;
    if collection_ids.is_empty() {
        assert_provider_can_store_direct_games(conn, provider_id)?;
    }
    for id in collection_ids {
        get_collection(conn, id)?;
        assert_folder_can_receive_games(conn, id)?;
    }
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start destination change: {e}"))?;
    let mut changed = 0i64;
    for id in ids {
        changed += tx
            .execute(
                "UPDATE games SET provider_id = ?2, classification = ?3, modified_at = ?4
                 WHERE id = ?1",
                params![id, provider_id, provider.classification, now_ms()],
            )
            .map_err(|e| e.to_string())? as i64;
        set_game_collections(&tx, id, collection_ids)?;
        // Memberships are authoritative once replaced; clear the legacy
        // single-folder pointer so the game does not linger in both places.
        tx.execute(
            "UPDATE games SET collection_id = NULL WHERE id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit()
        .map_err(|e| format!("cannot commit destination change: {e}"))?;
    Ok(changed)
}

/// Options for a PGN import batch. `skip_duplicates` (default true) drops
/// games whose content hash already exists; when false a deliberate copy is
/// inserted with a NULL hash so it never collides with the original.
pub struct ImportOptions {
    pub source: Option<String>,
    pub skip_duplicates: bool,
}

impl Default for ImportOptions {
    fn default() -> Self {
        Self {
            source: None,
            skip_duplicates: true,
        }
    }
}

/// Classification and user-collection membership supplied when a game is
/// created or imported. Import method is recorded separately by `GameSource`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GameWriteOptions {
    /// Required first-class provider id.
    pub provider_id: Option<String>,
    /// Legacy classification hint, kept for callers that have not migrated yet.
    pub classification: Option<String>,
    /// Legacy platform hint, kept for callers that have not migrated yet.
    pub provider: Option<String>,
    pub collection_ids: Vec<String>,
}

impl Default for GameWriteOptions {
    fn default() -> Self {
        Self {
            provider_id: Some(providers::PROVIDER_OTB.into()),
            classification: None,
            provider: None,
            collection_ids: Vec::new(),
        }
    }
}

impl GameWriteOptions {
    /// Resolve the provider and its classification. Classification is derived
    /// from the provider, never accepted independently for a provider id.
    pub fn resolve(&self, conn: &Connection) -> Result<(String, String), String> {
        if let Some(id) = &self.provider_id {
            let provider = providers::get(conn, id)?;
            if let Some(classification) = &self.classification {
                if classification != &provider.classification {
                    return Err("classification must match the selected provider".into());
                }
            }
            return Ok((provider.id, provider.classification));
        }
        let classification = self.classification.as_deref().unwrap_or("otb");
        let id = providers::resolve_provider_for_platform(
            conn,
            classification,
            self.provider.as_deref(),
        )?;
        let provider = providers::get(conn, &id)?;
        Ok((provider.id, provider.classification))
    }
}

/// Replace the membership rows for a game. Recalled inside the caller's
/// transaction/savepoint; duplicate ids collapse through the primary key.
pub(crate) fn set_game_collections(
    conn: &Connection,
    game_id: &str,
    collection_ids: &[String],
) -> Result<(), String> {
    for id in collection_ids {
        get_collection(conn, id)?;
        assert_folder_can_receive_games(conn, id)?;
    }
    conn.execute(
        "DELETE FROM game_collection_games WHERE game_id = ?1",
        params![game_id],
    )
    .map_err(|e| e.to_string())?;
    let now = now_ms();
    for id in collection_ids {
        conn.execute(
            "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
             VALUES (?1, ?2, ?3)",
            params![game_id, id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn insert_game_collections(
    conn: &Connection,
    game_id: &str,
    collection_ids: &[String],
) -> Result<(), String> {
    let now = now_ms();
    for id in collection_ids {
        get_collection(conn, id)?;
        assert_folder_can_receive_games(conn, id)?;
        conn.execute(
            "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
             VALUES (?1, ?2, ?3)",
            params![game_id, id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Add existing games to a user collection without touching other memberships.
pub fn add_games_to_collection(
    conn: &Connection,
    collection_id: &str,
    game_ids: &[String],
) -> Result<(), String> {
    get_collection(conn, collection_id)?;
    assert_folder_can_receive_games(conn, collection_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start collection add: {e}"))?;
    let now = now_ms();
    for game_id in game_ids {
        get_game(&tx, game_id)?;
        tx.execute(
            "INSERT OR IGNORE INTO game_collection_games (game_id, collection_id, added_at)
             VALUES (?1, ?2, ?3)",
            params![game_id, collection_id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit()
        .map_err(|e| format!("cannot commit collection add: {e}"))?;
    Ok(())
}

/// Remove games from a user collection; the game rows are never deleted.
pub fn remove_games_from_collection(
    conn: &Connection,
    collection_id: &str,
    game_ids: &[String],
) -> Result<(), String> {
    get_collection(conn, collection_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start collection remove: {e}"))?;
    for game_id in game_ids {
        tx.execute(
            "DELETE FROM game_collection_games WHERE game_id = ?1 AND collection_id = ?2",
            params![game_id, collection_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit()
        .map_err(|e| format!("cannot commit collection remove: {e}"))?;
    Ok(())
}

/// Import a batch of parsed games with player discovery and duplicate
/// detection.
///
/// Transaction boundaries: one outer transaction covers the whole batch so
/// a commit is all-or-nothing at the file level, and every game runs inside
/// its own savepoint — a game that fails validation or insert rolls back
/// only itself (including any players it discovered), so one malformed game
/// can never orphan records or discard its neighbours. Player counters are
/// tallied only for games that actually commit.
///
/// Duplicate detection: `content_hash` is SHA-256 over the whitespace-
/// normalized PGN text, so re-importing the same file (same parse+render
/// path → same text) hits the same hash, while two games between the same
/// players with different moves never do. The explicit lookup runs before
/// discovery so skipped games create no players; the partial unique index
/// on `content_hash` is the safety net behind it.
///
/// Player discovery: White/Black headers (or explicit names) are matched
/// case-insensitively after whitespace normalization; missing or blank
/// names store the denormalized name (or NULL) with no link.
#[allow(dead_code)] // legacy repository wrapper retained for callers and tests
pub fn import_games(
    conn: &Connection,
    collection_id: Option<&str>,
    games: &[GameInput],
    opts: &ImportOptions,
) -> Result<ImportReport, String> {
    import_games_with_options(
        conn,
        collection_id,
        games,
        opts,
        &GameWriteOptions::default(),
    )
}

/// PGN import with explicit classification/provider/collection memberships.
pub fn import_games_with_options(
    conn: &Connection,
    collection_id: Option<&str>,
    games: &[GameInput],
    opts: &ImportOptions,
    write: &GameWriteOptions,
) -> Result<ImportReport, String> {
    let (provider_id, classification) = write.resolve(conn)?;
    if let Some(collection) = collection_id {
        assert_folder_can_receive_games(conn, collection)?;
    } else if write.collection_ids.is_empty() {
        assert_provider_can_store_direct_games(conn, &provider_id)?;
    }
    let mut tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start transaction: {e}"))?;
    let mut report = ImportReport {
        total_games_detected: games.len(),
        ..Default::default()
    };
    for (index, input) in games.iter().enumerate() {
        let hash = super::content_hash(&input.pgn);
        if opts.skip_duplicates {
            let existing: Option<String> = tx
                .query_row(
                    "SELECT id FROM games WHERE content_hash = ?1",
                    params![hash],
                    |row| row.get(0),
                )
                .optional()
                .map_err(|e| format!("cannot check duplicates: {e}"))?;
            if let Some(existing) = existing {
                // A duplicate game still came from this PGN file, so record
                // the additional association inside the batch transaction.
                game_sources::insert(&tx, &pgn_source(&existing, opts.source.as_deref()))?;
                insert_game_collections(&tx, &existing, &write.collection_ids)?;
                report.duplicate_games += 1;
                continue;
            }
        }
        // Per-game savepoint: discovery + insert commit together or not at all.
        let mut savepoint = tx
            .savepoint()
            .map_err(|e| format!("cannot start savepoint: {e}"))?;
        match import_one(
            &savepoint,
            collection_id,
            input,
            hash,
            opts,
            write,
            &provider_id,
            &classification,
        ) {
            Ok(outcome) => {
                savepoint
                    .commit()
                    .map_err(|e| format!("cannot commit game {index}: {e}"))?;
                match outcome {
                    Imported::Game {
                        id,
                        players_created,
                        players_reused,
                    } => {
                        report.imported_games += 1;
                        report.players_created += players_created;
                        report.players_reused += players_reused;
                        report.imported_ids.push(id);
                    }
                    Imported::Duplicate => report.duplicate_games += 1,
                }
            }
            Err(error) => {
                savepoint.rollback().ok(); // drop the savepoint; keep the batch
                report.failed_games += 1;
                report.errors.push(ImportFailure { index, error });
            }
        }
    }
    tx.commit()
        .map_err(|e| format!("cannot commit import batch: {e}"))?;
    Ok(report)
}

enum Imported {
    Game {
        id: String,
        players_created: usize,
        players_reused: usize,
    },
    Duplicate,
}

/// A PGN source association. Re-importing the same game from another file
/// adds another row; inserting the same association twice is a no-op in the
/// repository.
fn pgn_source(game_id: &str, source: Option<&str>) -> game_sources::GameSourceInput {
    game_sources::GameSourceInput {
        game_id: game_id.to_string(),
        source_kind: SOURCE_PGN.to_string(),
        provider: None,
        provider_game_id: None,
        account_id: None,
        account_provider_id: None,
        account_username: None,
        source_label: source.map(str::to_string),
    }
}

fn import_one(
    conn: &Connection,
    collection_id: Option<&str>,
    input: &GameInput,
    hash: String,
    opts: &ImportOptions,
    write: &GameWriteOptions,
    provider_id: &str,
    classification: &str,
) -> Result<Imported, String> {
    // Duplicate re-check inside the savepoint: an identical game earlier in
    // this same batch has already committed its hash.
    if opts.skip_duplicates {
        let existing: Option<String> = conn
            .query_row(
                "SELECT id FROM games WHERE content_hash = ?1",
                params![hash],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(existing) = existing {
            game_sources::insert(conn, &pgn_source(&existing, opts.source.as_deref()))?;
            return Ok(Imported::Duplicate);
        }
    }
    let mut input = input.clone();
    let mut players_created = 0usize;
    let mut players_reused = 0usize;
    for side in ["white", "black"] {
        let header = extract_header(&input.pgn, if side == "white" { "White" } else { "Black" });
        let explicit = match side {
            "white" => input.white_name.clone(),
            _ => input.black_name.clone(),
        };
        let linked = match side {
            "white" => input.white_id.clone(),
            _ => input.black_id.clone(),
        };
        if linked.is_some() {
            continue; // explicit link wins; discovery never overrides it
        }
        let name = explicit.or(header);
        if let Some(name) = name.as_deref().filter(|n| !n.trim().is_empty()) {
            // A manual PGN carries actual names: resolve the person or create
            // the profile. Ambiguous names stay unassigned.
            let resolved = super::players::resolve_or_create(conn, name)?;
            if resolved.created {
                players_created += 1;
            } else if resolved.player_id.is_some() {
                players_reused += 1;
            }
            if let Some(player_id) = resolved.player_id {
                match side {
                    "white" => input.white_id = Some(player_id),
                    _ => input.black_id = Some(player_id),
                }
            }
        }
    }
    // Import-anyway copies must not share the hash (partial unique index).
    let stored_hash = if opts.skip_duplicates {
        Some(hash)
    } else {
        None
    };
    let meta = ImportMeta::imported(
        opts.source.clone(),
        stored_hash,
        classification.to_string(),
        if classification == "online" {
            write.provider.clone()
        } else {
            None
        },
    );
    let game = insert_game(
        conn,
        collection_id,
        &input,
        Some(&meta),
        provider_id,
        classification,
    )?;
    set_game_collections(conn, &game.id, &write.collection_ids)?;
    Ok(Imported::Game {
        id: game.id,
        players_created,
        players_reused,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, players};
    use std::path::{Path, PathBuf};

    /// Open a WAL file database exactly the way the app does (see
    /// `db::open_at`), so tests can verify durability from a second
    /// connection — the same view an external reader (the E2E harness)
    /// has.
    fn open_wal_db(path: &Path) -> Connection {
        let conn = Connection::open(path).expect("open");
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .expect("busy");
        conn.execute_batch(
            "PRAGMA foreign_keys = ON;
         PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;",
        )
        .expect("pragma");
        crate::db::migrate::init_schema(&conn, path).expect("schema");
        conn
    }

    fn temp_wal_db(tag: &str) -> PathBuf {
        let path = std::env::temp_dir().join(format!(
            "knightmare-import-test-{}-{tag}.db",
            std::process::id()
        ));
        for suffix in ["", "-wal", "-shm"] {
            let mut os = path.as_os_str().to_owned();
            os.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(os));
        }
        path
    }

    fn cleanup_wal_db(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let mut os = path.as_os_str().to_owned();
            os.push(suffix);
            let _ = std::fs::remove_file(PathBuf::from(os));
        }
    }

    const GAME: &str = "[Event \"Test\"]\n[Site \"?\"]\n[Date \"2026.01.01\"]\n[Round \"1\"]\n[White \"Alpha\"]\n[Black \"Beta\"]\n[Result \"1-0\"]\n\n1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0";

    fn input(pgn: &str) -> GameInput {
        GameInput {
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
            pgn: pgn.to_string(),
        }
    }

    #[test]
    fn time_category_is_stored_preserved_and_recomputed_with_the_pgn() {
        let conn = open_test_db();
        let created = create_game(
            &conn,
            None,
            &input("[TimeControl \"300+3\"]\n\n1. e4 e5 *"),
        )
        .expect("create");
        assert_eq!(created.time_control_category.as_deref(), Some("blitz"));
        assert_eq!(created.metadata_extracted_version, 5);
        // Ply/TC metadata from Stage 2/4 ride along untouched.
        assert_eq!(created.ply_count, Some(2));
        assert_eq!(created.time_control_base_seconds, Some(300));

        // Unrelated metadata edit preserves the category.
        let mut patch = update_input(&created.id);
        patch.white_name = Some(Some("Renamed".into()));
        let updated = update_game(&conn, &patch).expect("rename");
        assert_eq!(updated.time_control_category.as_deref(), Some("blitz"));

        // PGN replacement recomputes category (and ply) from the new text.
        let mut patch = update_input(&created.id);
        patch.pgn = Some("[TimeControl \"1/604800\"]\n\n1. e4 e5 e6 *".into());
        let updated = update_game(&conn, &patch).expect("replace pgn");
        assert_eq!(updated.time_control_category.as_deref(), Some("correspondence"));
        assert_eq!(updated.ply_count, Some(3));

        // Untimed manual game.
        let untimed = create_game(&conn, None, &input("[TimeControl \"-\"]\n\n1. e4 *"))
            .expect("untimed");
        assert_eq!(untimed.time_control_category.as_deref(), Some("untimed"));
    }

    #[test]
    fn time_control_is_stored_preserved_and_recomputed_with_the_pgn() {
        let conn = open_test_db();
        let tc_pgn = "[White \"Alpha\"]\n[Black \"Beta\"]\n[TimeControl \"40/7200:3600+10\"]\n\n1. e4 e5 *";
        let created = create_game(&conn, None, &input(tc_pgn)).expect("create");
        assert_eq!(created.time_control_raw.as_deref(), Some("40/7200:3600+10"));
        assert_eq!(created.time_control_base_seconds, Some(7200));
        assert_eq!(created.time_control_increment_seconds, Some(0));
        assert_eq!(created.time_control.len(), 2);
        assert_eq!(created.time_control[1].moves, None);
        assert_eq!(created.time_control[1].base_seconds, 3600);
        assert_eq!(created.time_control[1].increment_seconds, 10);
        assert_eq!(created.metadata_extracted_version, 5);
        let json: Option<String> = conn
            .query_row("SELECT time_control_json FROM games WHERE id = ?1", rusqlite::params![created.id], |r| r.get(0))
            .unwrap();
        assert!(json.unwrap().contains("\"baseSeconds\":7200"));

        // Metadata-only edit preserves every time-control field verbatim.
        let mut patch = update_input(&created.id);
        patch.white_name = Some(Some("Alpha II".into()));
        let updated = update_game(&conn, &patch).expect("rename");
        assert_eq!(updated.time_control_raw.as_deref(), Some("40/7200:3600+10"));
        assert_eq!(updated.time_control.len(), 2);

        // PGN replacement recomputes from the new header.
        let mut patch = update_input(&created.id);
        patch.pgn = Some("[White \"Alpha\"]\n[Black \"Beta\"]\n[TimeControl \"300+3\"]\n\n1. e4 e5 *".into());
        let updated = update_game(&conn, &patch).expect("replace pgn");
        assert_eq!(updated.time_control_raw.as_deref(), Some("300+3"));
        assert_eq!(updated.time_control_base_seconds, Some(300));
        assert_eq!(updated.time_control_increment_seconds, Some(3));
        assert_eq!(updated.time_control.len(), 1);
    }

    #[test]
    fn time_control_errors_and_ply_errors_are_both_preserved() {
        let conn = open_test_db();
        // Unterminated variation (ply error) + malformed TC: both recorded,
        // import still succeeds.
        let pgn = "[White \"Alpha\"]\n[TimeControl \"soon\"]\n\n1. e4 (1... c5 *";
        let created = create_game(&conn, None, &input(pgn)).expect("create despite metadata errors");
        assert_eq!(created.ply_count, None);
        assert_eq!(created.time_control_raw.as_deref(), Some("soon"));
        assert!(created.time_control.is_empty());
        assert_eq!(created.time_control_base_seconds, None);
        let error = created.metadata_extraction_error.clone().expect("both errors stored");
        assert!(error.contains("ply_count:"), "{error}");
        assert!(error.contains("time_control:"), "{error}");

        // Metadata-only edit preserves the combined error string.
        let mut patch = update_input(&created.id);
        patch.white_name = Some(Some("Alpha II".into()));
        let updated = update_game(&conn, &patch).expect("rename");
        assert_eq!(updated.metadata_extraction_error.as_deref(), Some(error.as_str()));

        // Untimed and unknown store "[]" with no error.
        for raw in ["-", "?"] {
            let pgn = format!("[TimeControl \"{raw}\"]\n\n1. e4 *");
            let game = create_game(&conn, None, &input(&pgn)).expect("untimed/unknown");
            assert_eq!(game.time_control_raw.as_deref(), Some(raw));
            assert!(game.time_control.is_empty());
            assert_eq!(game.metadata_extraction_error, None);
            let json: Option<String> = conn
                .query_row("SELECT time_control_json FROM games WHERE id = ?1", rusqlite::params![game.id], |r| r.get(0))
                .unwrap();
            assert_eq!(json.as_deref(), Some("[]"));
        }
    }

    #[test]
    fn time_control_metadata_is_identical_across_manual_and_pgn_import() {
        let conn = open_test_db();
        let pgn = "[White \"Alpha\"]\n[Black \"Beta\"]\n[TimeControl \"1/604800\"]\n\n1. e4 e5 *";
        let manual = create_game(&conn, None, &input(pgn)).expect("manual");
        let report = import_games(
            &conn,
            None,
            &[input(&pgn.replace("e4 e5", "d4 d5"))],
            &ImportOptions { source: Some("tc.pgn".into()), skip_duplicates: true },
        )
        .unwrap();
        let imported = get_game(&conn, &report.imported_ids[0]).unwrap();
        for game in [&manual, &imported] {
            assert_eq!(game.time_control_raw.as_deref(), Some("1/604800"));
            assert_eq!(game.time_control_base_seconds, Some(604800));
            assert_eq!(game.time_control_increment_seconds, Some(0));
            assert_eq!(game.time_control.len(), 1);
            assert_eq!(game.time_control[0].moves, Some(1));
            assert_eq!(game.metadata_extracted_version, 5);
        }
    }

    #[test]
    fn unsupported_variants_are_rejected_without_partial_insert() {
        let conn = open_test_db();
        let count = |conn: &Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0)).unwrap()
        };
        assert_eq!(count(&conn), 0);
        for (pgn, needle) in [
            ("[Variant \"chess960\"]\n\n1. e4 e5 *", "Chess960"),
            ("[Variant \"Fischer Random\"]\n\n1. e4 e5 *", "Chess960"),
            ("[Variant \"Crazyhouse\"]\n\n1. e4 e5 *", "Crazyhouse"),
            ("[Rules \"atomic\"]\n\n1. e4 e5 *", "Atomic"),
            ("[Variant \"Martian Chess\"]\n\n1. e4 e5 *", "Martian Chess"),
        ] {
            let err = create_game(&conn, None, &input(pgn)).unwrap_err();
            assert!(err.contains(needle), "{err}");
            assert_eq!(count(&conn), 0, "no partial row for {needle}");
        }
        // Standard chess from a custom FEN is accepted.
        let custom = "[SetUp \"1\"]\n[FEN \"rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1\"]\n\n1... e5 *";
        let game = create_game(&conn, None, &input(custom)).expect("custom start is standard");
        assert_eq!(game.ply_count, Some(1));
        assert_eq!(count(&conn), 1);
    }

    #[test]
    fn a_mixed_pgn_batch_imports_standard_games_and_reports_the_rest() {
        let conn = open_test_db();
        let games = vec![
            input(GAME),
            input("[Variant \"chess960\"]\n\n1. e4 e5 *"),
            input("[White \"Alpha\"]\n[Black \"Beta\"]\n\n1. d4 d5 *"),
        ];
        let report = import_games(
            &conn,
            None,
            &games,
            &ImportOptions { source: Some("mixed.pgn".into()), skip_duplicates: true },
        )
        .unwrap();
        assert_eq!(report.imported_games, 2);
        assert_eq!(report.failed_games, 1);
        assert_eq!(report.errors.len(), 1);
        assert_eq!(report.errors[0].index, 1);
        assert!(report.errors[0].error.contains("Chess960"), "{}", report.errors[0].error);
        let total: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
            .unwrap();
        assert_eq!(total, 2, "only the standard games were stored");
    }

    #[test]
    fn advanced_filters_compile_to_the_expected_games() {
        use super::super::types::{AdvancedCondition, AdvancedFilterGroup};
        let conn = open_test_db();
        let cond = |field: &str, operator: &str, value: serde_json::Value| AdvancedCondition {
            field: field.into(),
            operator: operator.into(),
            value: if value.is_null() { None } else { Some(value) },
        };
        let group = |conditions: Vec<AdvancedCondition>| {
            Some(AdvancedFilterGroup {
                logic: Some("and".into()),
                conditions,
            })
        };
        let make = |pgn: &str| create_game(&conn, None, &input(pgn)).expect("game");
        // A: strong white, odd black rating, Sicilian, 2026, white win, blitz.
        let a = make(
            "[White \"Klaas de Vries\"]\n[Black \"Opponent\"]\n[WhiteElo \"1900\"]\n[BlackElo \"2001\"]\n[Opening \"Sicilian Defense\"]\n[Date \"2026.02.01\"]\n[Result \"1-0\"]\n[TimeControl \"300+3\"]\n\n1. e4 c5 2. Nf3 1-0",
        );
        // B: weaker white, even black rating, Italian, 2025, black win, bullet.
        let b = make(
            "[White \"K. Laat\"]\n[Black \"Other\"]\n[WhiteElo \"1500\"]\n[BlackElo \"1800\"]\n[Opening \"Italian Game\"]\n[Date \"2025.06.15\"]\n[Result \"0-1\"]\n[TimeControl \"60+0\"]\n\n1. e4 e5 0-1",
        );
        // C: no ratings, no TC, Sicilian, 2024, draw.
        let c = make(
            "[White \"Klaas\"]\n[Black \"Someone\"]\n[Opening \"Sicilian Defense\"]\n[Date \"2024.12.31\"]\n[Result \"1/2-1/2\"]\n\n1. d4 d5 1/2-1/2",
        );
        // D: long game (70 plies = 35 moves).
        let long_moves: Vec<String> = (1..=35).map(|i| format!("{i}. e4 e5")).collect();
        let d = make(&format!(
            "[White \"Long\"]\n[Black \"Game\"]\n[Date \"2023.01.01\"]\n[Result \"1-0\"]\n\n{} 1-0",
            long_moves.join(" ")
        ));

        let ids = |advanced: Option<AdvancedFilterGroup>| {
            let mut found: Vec<String> = query(
                &conn,
                &GameQueryInput {
                    advanced,
                    limit: Some(500),
                    ..GameQueryInput::default()
                },
            )
            .unwrap()
            .items
            .into_iter()
            .map(|row| row.id)
            .collect();
            found.sort();
            found
        };
        let sorted = |games: &[&String]| {
            let mut v: Vec<String> = games.iter().map(|id| (*id).clone()).collect();
            v.sort();
            v
        };

        // Numeric comparison, parity and divisibility.
        assert_eq!(ids(group(vec![cond("whiteRating", "greaterThan", 1800.into())])), vec![a.id.clone()]);
        assert_eq!(ids(group(vec![cond("blackRating", "isEven", serde_json::Value::Null)])), vec![b.id.clone()]);
        assert_eq!(ids(group(vec![cond("blackRating", "isOdd", serde_json::Value::Null)])), vec![a.id.clone()]);
        assert_eq!(ids(group(vec![cond("plies", "divisibleBy", 3.into())])), vec![a.id.clone()]);
        assert_eq!(
            ids(group(vec![
                cond("moves", "greaterThan", 30.into()),
                cond("moves", "lessThan", 60.into()),
            ])),
            vec![d.id.clone()]
        );
        assert_eq!(
            ids(group(vec![cond("whiteRating", "between", serde_json::json!({"from": 1490, "to": 1600}))])),
            vec![b.id.clone()]
        );

        // Text matching, including startsWith.
        assert_eq!(
            ids(group(vec![cond("opening", "startsWith", "Sicil".into())])),
            sorted(&[&a.id, &c.id])
        );
        assert_eq!(ids(group(vec![cond("event", "isEmpty", serde_json::Value::Null)])), sorted(&[&a.id, &b.id, &c.id, &d.id]));

        // Dates use the same possible-range semantics as basic bounds.
        assert_eq!(
            ids(group(vec![cond("date", "between", serde_json::json!({"from": "2025-01-01", "to": "2026-12-31"}))])),
            sorted(&[&a.id, &b.id])
        );
        assert_eq!(ids(group(vec![cond("date", "after", "2025.12.31".into())])), vec![a.id.clone()]);

        // Select fields, including multi-select negation.
        assert_eq!(
            ids(group(vec![cond("timeCategory", "isNotOneOf", serde_json::json!(["blitz", "bullet"]))])),
            sorted(&[&c.id, &d.id])
        );

        // Entity matching by player id vs. PGN-name text matching of
        // historical names (aliases are gone; whiteName/blackName cover text).
        let klaas = players::create(&conn, "Klaas de Vries", None).unwrap();
        conn.execute(
            "UPDATE game_participants SET player_id = ?1 WHERE game_id = ?2 AND color = 'white'",
            rusqlite::params![klaas.id, a.id],
        )
        .unwrap();
        crate::db::participants::sync_legacy_columns(&conn, &a.id).unwrap();
        assert_eq!(
            ids(group(vec![cond("whitePlayer", "is", serde_json::json!({"playerId": klaas.id}))])),
            vec![a.id.clone()]
        );
        assert_eq!(
            ids(group(vec![cond("whiteName", "contains", "klaas".into())])),
            sorted(&[&a.id, &c.id]),
            "historical PGN names match by text even without a player row"
        );

        // Basic and advanced filters combine with AND.
        let combined = query(
            &conn,
            &GameQueryInput {
                result: Some("1-0".into()),
                advanced: group(vec![cond("whiteRating", "greaterThan", 1800.into())]),
                ..GameQueryInput::default()
            },
        )
        .unwrap();
        assert_eq!(combined.total, 1);
        assert_eq!(combined.items[0].id, a.id);

        // Empty-value filtering and rejection of invalid conditions.
        assert_eq!(ids(group(vec![cond("whiteRating", "isEmpty", serde_json::Value::Null)])), sorted(&[&c.id, &d.id]));
        for bad in [
            cond("nope", "is", "x".into()),
            cond("opening", "isEven", serde_json::Value::Null),
            cond("whitePlayer", "contains", "klaas".into()),
            cond("whiteRating", "greaterThan", "many".into()),
            cond("whiteRating", "greaterThan", 9999.into()),
            cond("date", "on", "not-a-date".into()),
            cond("plies", "divisibleBy", 0.into()),
            cond("timeCategory", "is", "hyperbullet".into()),
        ] {
            assert!(
                query(
                    &conn,
                    &GameQueryInput {
                        advanced: group(vec![bad.clone()]),
                        ..GameQueryInput::default()
                    },
                )
                .is_err(),
                "expected rejection: {bad:?}"
            );
        }
    }

    #[test]
    fn advanced_game_comment_filter_searches_extracted_comments() {
        use super::super::types::{AdvancedCondition, AdvancedFilterGroup};
        let conn = open_test_db();
        let cond = |operator: &str, value: serde_json::Value| {
            Some(AdvancedFilterGroup {
                logic: Some("and".into()),
                conditions: vec![AdvancedCondition {
                    field: "comments".into(),
                    operator: operator.into(),
                    value: Some(value),
                }],
            })
        };
        let root = create_game(&conn, None, &input("{ Queen pawn plan } 1. d4 d5 *"))
            .expect("root comment");
        let header = create_game(
            &conn,
            None,
            &input("[comments \"Kingside attack\"]\n\n1. e4 e5 *"),
        )
        .expect("header comment");
        create_game(&conn, None, &input("1. c4 c5 *")).expect("no comment");

        let ids = |advanced| {
            let mut found: Vec<String> = query(
                &conn,
                &GameQueryInput {
                    advanced,
                    limit: Some(50),
                    ..GameQueryInput::default()
                },
            )
            .unwrap()
            .items
            .into_iter()
            .map(|row| row.id)
            .collect();
            found.sort();
            found
        };
        assert_eq!(
            ids(cond("contains", "queen pawn".into())),
            vec![root.id.clone()]
        );
        assert_eq!(
            ids(cond("contains", "KINGSIDE".into())),
            vec![header.id.clone()]
        );
        assert_eq!(ids(cond("isNotEmpty", serde_json::Value::Null)).len(), 2);
    }

    #[test]
    fn match_none_is_distinct_from_an_absent_location_filter() {
        let conn = open_test_db();
        create_game(&conn, None, &input(GAME)).expect("first");
        create_game(&conn, None, &input(GAME)).expect("second");
        let total = |match_none: Option<bool>| {
            query(
                &conn,
                &GameQueryInput {
                    match_none,
                    ..GameQueryInput::default()
                },
            )
            .unwrap()
            .total
        };
        assert_eq!(total(None), 2, "absent filter matches everything");
        assert_eq!(total(Some(false)), 2);
        assert_eq!(total(Some(true)), 0, "explicit none matches nothing");
    }

    #[test]
    fn column_filters_match_exactly_ignoring_case_and_whitespace() {
        let conn = open_test_db();
        let make = |event: &str, eco: &str, tc: &str, moves: &str| {
            let pgn = format!(
                "[White \"A\"]\n[Black \"B\"]\n[Event \"{event}\"]\n[ECO \"{eco}\"]\n[TimeControl \"{tc}\"]\n\n{moves} *"
            );
            create_game(&conn, None, &input(&pgn)).expect("game")
        };
        let a = make("King Pawn Open", "C20", "300+3", "1. e4 e5");
        let b = make("Queen Pawn", "D02", "-", "1. d4 *");

        let filtered = |filters: Vec<ColumnFilter>| {
            query(
                &conn,
                &GameQueryInput {
                    column_filters: filters,
                    ..GameQueryInput::default()
                },
            )
            .unwrap()
            .items
            .into_iter()
            .map(|row| row.id)
            .collect::<Vec<_>>()
        };
        let one = |column: &str, value: &str| {
            vec![ColumnFilter {
                column: column.into(),
                value: value.into(),
            }]
        };
        // Case/whitespace-insensitive substring match.
        assert_eq!(filtered(one("event", "  king   pawn OPEN ")), vec![a.id.clone()]);
        assert_eq!(filtered(one("event", "King Pawn")), vec![a.id.clone()]);
        assert_eq!(
            {
                let mut both = filtered(one("event", "pawn"));
                both.sort();
                both
            },
            {
                let mut both = vec![a.id.clone(), b.id.clone()];
                both.sort();
                both
            }
        );
        assert_eq!(filtered(one("eco", "c2")), vec![a.id.clone()]);
        assert_eq!(filtered(one("category", "BLITZ")), vec![a.id.clone()]);
        assert_eq!(filtered(one("category", "untimed")), vec![b.id.clone()]);
        // Missing values match the displayed '-' (event/timeControl here
        // both have values, so '-' matches nothing).
        assert_eq!(filtered(one("event", "-")), Vec::<String>::new());
        // Both games have move_count 1 (2 plies and 1 ply both round to
        // one move-pair); ply sort keeps the comparison deterministic.
        let both = query(
            &conn,
            &GameQueryInput {
                column_filters: one("moves", "1"),
                sort: Some("ply".into()),
                direction: Some("asc".into()),
                ..GameQueryInput::default()
            },
        )
        .unwrap()
        .items
        .into_iter()
        .map(|row| row.id)
        .collect::<Vec<_>>();
        let mut both_sorted = both;
        both_sorted.sort();
        let mut expected = vec![b.id.clone(), a.id.clone()];
        expected.sort();
        assert_eq!(both_sorted, expected, "move count 1");
        assert_eq!(filtered(one("moves", "2")), Vec::<String>::new(), "no 2-move game");
        assert!(
            query(
                &conn,
                &GameQueryInput {
                    column_filters: one("bogus", "x"),
                    ..GameQueryInput::default()
                },
            )
            .is_err()
        );

        // Distinct values for suggestions, narrowed by search text.
        let values = column_values(
            &conn,
            &GameColumnValuesInput {
                column: "event".into(),
                search: Some("pawn".into()),
                query: None,
            },
        )
        .unwrap();
        assert_eq!(values, vec!["King Pawn Open".to_string(), "Queen Pawn".to_string()]);
        let categories = column_values(
            &conn,
            &GameColumnValuesInput {
                column: "category".into(),
                search: None,
                query: None,
            },
        )
        .unwrap();
        assert_eq!(categories, vec!["blitz".to_string(), "untimed".to_string()]);
    }

    #[test]
    fn folder_column_filter_resolves_collection_name_across_query_paths() {
        let conn = open_test_db();
        let folder = crate::db::folders::create(&conn, "Online", None, None).expect("folder");
        let collection =
            create_collection(&conn, "Lichess", Some(&folder.id), None).expect("collection");
        let filed = create_game(
            &conn,
            Some(&collection.id),
            &input("[White \"A\"]\n[Black \"B\"]\n\n1. e4 *"),
        )
        .expect("filed game");
        create_game(
            &conn,
            None,
            &input("[White \"C\"]\n[Black \"D\"]\n\n1. d4 *"),
        )
        .expect("unfiled game");

        // A folder-scoped search using the Folder column filter references
        // collection/folder names even though the game row has no source.
        let input = GameQueryInput {
            folder_id: Some(folder.id.clone()),
            column_filters: vec![ColumnFilter {
                column: "folder".into(),
                value: "lichess".into(),
            }],
            ..GameQueryInput::default()
        };
        let result = query(&conn, &input).expect("folder column filter query");
        assert_eq!(result.total, 1);
        assert_eq!(result.items.len(), 1);
        assert_eq!(result.items[0].id, filed.id);
        assert_eq!(
            super::query_ids(&conn, &input).expect("matching ids"),
            vec![filed.id.clone()]
        );
        let matching = pgns_matching(&conn, &input).expect("matching pgns");
        assert_eq!(matching.len(), 1);
        assert_eq!(matching[0].0, filed.id);
        let exported = export_pgns(&conn, &input).expect("export folder filter");
        assert!(exported.contains("1. e4"));
        assert!(!exported.contains("1. d4"));

        let values = column_values(
            &conn,
            &GameColumnValuesInput {
                column: "folder".into(),
                search: None,
                query: Some(input),
            },
        )
        .expect("folder suggestions");
        assert_eq!(values, vec!["OTB/Lichess".to_string()], "folder directory path");
    }

    #[test]
    fn query_filters_by_ply_range_and_category_and_sorts_by_ply() {
        let conn = open_test_db();
        let make = |tc: &str, moves: &str| {
            let pgn = format!(
                "[White \"A\"]\n[Black \"B\"]\n[TimeControl \"{tc}\"]\n\n{moves} *"
            );
            create_game(&conn, None, &input(&pgn)).expect("game")
        };
        let bullet = make("60+0", "1. e4 *"); // 1 ply, bullet
        let blitz = make("300+3", "1. e4 e5 2. Nf3 *"); // 3 plies, blitz
        let rapid = make("900+10", "1. e4 e5 2. Nf3 Nc6 3. Bc4 *"); // 5 plies, rapid

        let ids = |input: GameQueryInput| -> Vec<String> {
            query(&conn, &input)
                .unwrap()
                .items
                .into_iter()
                .map(|row| row.id)
                .collect()
        };
        // Inclusive ply bounds; NULL ply never matches.
        assert_eq!(
            ids(GameQueryInput {
                ply_min: Some(3),
                ply_max: Some(5),
                sort: Some("ply".into()),
                direction: Some("asc".into()),
                ..GameQueryInput::default()
            }),
            vec![blitz.id.clone(), rapid.id.clone()]
        );
        assert_eq!(
            ids(GameQueryInput {
                ply_max: Some(1),
                ..GameQueryInput::default()
            }),
            vec![bullet.id.clone()]
        );
        // Exact category filter.
        assert_eq!(
            ids(GameQueryInput {
                time_category: Some("blitz".into()),
                ..GameQueryInput::default()
            }),
            vec![blitz.id.clone()]
        );
        assert_eq!(
            ids(GameQueryInput {
                time_category: Some("classical".into()),
                ..GameQueryInput::default()
            }),
            Vec::<String>::new()
        );
        assert!(
            query(
                &conn,
                &GameQueryInput {
                    time_category: Some("hyperbullet".into()),
                    ..GameQueryInput::default()
                },
            )
            .is_err()
        );
        // Ply sort ascending/descending.
        assert_eq!(
            ids(GameQueryInput {
                sort: Some("ply".into()),
                direction: Some("asc".into()),
                ..GameQueryInput::default()
            }),
            vec![bullet.id.clone(), blitz.id.clone(), rapid.id.clone()]
        );
        assert_eq!(
            ids(GameQueryInput {
                sort: Some("ply".into()),
                direction: Some("desc".into()),
                ..GameQueryInput::default()
            }),
            vec![rapid.id.clone(), blitz.id.clone(), bullet.id.clone()]
        );
        // Row DTO carries derived move count + ratings fields.
        let rows = query(&conn, &GameQueryInput::default()).unwrap();
        let blitz_row = rows.items.iter().find(|r| r.id == blitz.id).unwrap();
        assert_eq!(blitz_row.ply_count, Some(3));
        assert_eq!(blitz_row.move_count, Some(2));
        assert_eq!(blitz_row.time_control_category.as_deref(), Some("blitz"));
    }

    #[test]
    fn ply_count_is_stored_on_create_and_recomputed_only_when_pgn_changes() {
        let conn = open_test_db();
        let created = create_game(&conn, None, &input(GAME)).expect("create");
        // GAME mainline: e4 e5 Qh5 Nc6 Bc4 Nf6 Qxf7# = 7 ply.
        assert_eq!(created.ply_count, Some(7));
        assert_eq!(created.move_count, Some(4), "(7 + 1) / 2");
        assert_eq!(created.metadata_extracted_version, 5);
        assert_eq!(created.metadata_extraction_error, None);

        // Metadata-only edit: ply metadata preserved.
        let mut patch = update_input(&created.id);
        patch.white_name = Some(Some("Alpha II".into()));
        let updated = update_game(&conn, &patch).expect("rename");
        assert_eq!(updated.ply_count, Some(7));

        // PGN replacement: ply metadata recomputed from the new text.
        let mut patch = update_input(&created.id);
        patch.pgn = Some("[White \"Alpha\"]\n[Black \"Beta\"]\n\n1. e4 e5 *".into());
        let updated = update_game(&conn, &patch).expect("replace pgn");
        assert_eq!(updated.ply_count, Some(2));
        assert_eq!(updated.move_count, Some(1));
        assert_eq!(updated.metadata_extracted_version, 5);
    }

    #[test]
    fn ratings_and_comments_round_trip_and_reach_the_exported_pgn() {
        let conn = open_test_db();
        let mut data = input(GAME);
        data.white_elo = Some(2810);
        data.black_elo = Some(2750);
        data.comments = Some("Prepared line".into());
        let created = create_game_with_options(
            &conn,
            &data,
            &GameWriteOptions::default(),
        )
        .expect("create rated game");
        assert_eq!(created.white_elo, Some(2810));
        assert_eq!(created.black_elo, Some(2750));
        assert_eq!(created.comments.as_deref(), Some("Prepared line"));

        // A missing patch preserves; an explicit null clears only that field.
        let updated = update_game(
            &conn,
            &GameUpdateInput {
                id: created.id.clone(),
                white_elo: Some(None),
                black_elo: Some(Some(2800)),
                comments: Some(Some("Updated note".into())),
                pgn: None,
                white_id: None,
                black_id: None,
                white_name: None,
                black_name: None,
                result: None,
                date: None,
                event: None,
                site: None,
                round: None,
                provider_id: None,
                classification: None,
                provider: None,
                collection_ids: None,
            },
        )
        .expect("update metadata");
        assert_eq!(updated.white_elo, None);
        assert_eq!(updated.black_elo, Some(2800));
        assert_eq!(updated.comments.as_deref(), Some("Updated note"));

        let exported = export_pgns(&conn, &GameQueryInput::default()).expect("export");
        assert!(!exported.contains("[WhiteElo"), "cleared rating stays out");
        assert!(exported.contains("[BlackElo \"2800\"]"));
        assert!(exported.contains("{Updated note}"));
        assert!(
            exported.contains("[Comments \"Updated note\"]"),
            "manual games export the comment as a header too: {exported}"
        );

        // Ratings are validated rather than stored as zero or garbage.
        let mut bad = input(GAME);
        bad.white_elo = Some(0);
        assert!(create_game_with_options(&conn, &bad, &GameWriteOptions::default()).is_err());
    }

    #[test]
    fn game_comments_stay_in_sync_with_the_stored_pgn() {
        let conn = open_test_db();
        let mut data = input("1. e4 { move note } e5 *");
        data.comments = Some("Game note".into());
        let created = create_game(&conn, None, &data).expect("create with comment");
        assert_eq!(created.comments.as_deref(), Some("Game note"));
        let stored: String = conn
            .query_row(
                "SELECT pgn FROM games WHERE id = ?1",
                rusqlite::params![created.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(
            super::super::game_metadata::extract_game_comment(&stored).as_deref(),
            Some("Game note")
        );
        assert!(stored.contains("{ move note }"), "per-move comment preserved");
        assert!(
            stored.contains("[Comments \"Game note\"]"),
            "a comment with no header in the source PGN gains one: {stored}"
        );
        assert_eq!(created.pgn, stored, "the returned DTO reflects the synced PGN");

        // Updating the comments column rewrites the PGN's game comment.
        let mut patch = update_input(&created.id);
        patch.comments = Some(Some("Edited note".into()));
        let updated = update_game(&conn, &patch).expect("update comment");
        assert_eq!(updated.comments.as_deref(), Some("Edited note"));
        assert_eq!(
            super::super::game_metadata::extract_game_comment(&updated.pgn).as_deref(),
            Some("Edited note")
        );
        assert!(updated.pgn.contains("{ move note }"));
        assert!(!updated.pgn.contains("Game note"));

        // Clearing comments removes the root comment but keeps move comments.
        let mut patch = update_input(&created.id);
        patch.comments = Some(None);
        let cleared = update_game(&conn, &patch).expect("clear comment");
        assert_eq!(cleared.comments, None);
        assert!(!cleared.pgn.contains("Edited note"));
        assert!(!cleared.pgn.contains("Game note"));
        assert!(cleared.pgn.contains("{ move note }"));

        // Imported header-style comments are extracted and updated in place.
        let header = create_game(
            &conn,
            None,
            &input("[comments \"Header note\"]\n[White \"A\"]\n[Black \"B\"]\n\n1. d4 *"),
        )
        .expect("header comment");
        assert_eq!(header.comments.as_deref(), Some("Header note"));
        let mut patch = update_input(&header.id);
        patch.comments = Some(Some("Updated header".into()));
        let updated_header = update_game(&conn, &patch).expect("update header");
        assert_eq!(
            updated_header.comments.as_deref(),
            Some("Updated header")
        );
        assert!(
            updated_header.pgn.contains("[comments \"Updated header\"]"),
            "{}",
            updated_header.pgn
        );
        assert!(!updated_header.pgn.contains("Header note"));

        // A stale header next to a matching root comment is still synced.
        let mut both = input("[comments \"Stale\"]\n[White \"A\"]\n\n{ Root note } 1. e4 *");
        both.comments = Some("Root note".into());
        let synced = create_game(&conn, None, &both).expect("sync stale header");
        assert!(synced.pgn.contains("[comments \"Root note\"]"), "{}", synced.pgn);
        assert!(!synced.pgn.contains("Stale"));

        // Clearing comments removes both the header and the root comment,
        // leaving the movetext untouched.
        let mut patch = update_input(&synced.id);
        patch.comments = Some(None);
        let cleared_both = update_game(&conn, &patch).expect("clear both");
        assert_eq!(cleared_both.comments, None);
        assert!(!cleared_both.pgn.contains("comments"), "{}", cleared_both.pgn);
        assert!(!cleared_both.pgn.contains("Root note"));
        assert!(cleared_both.pgn.contains("1. e4 *"), "{}", cleared_both.pgn);
    }

    #[test]
    fn a_legacy_game_folder_is_surfaced_and_replaced_by_memberships() {
        let conn = open_test_db();
        let club =
            create_collection_with_parent(&conn, "Club", None, None, None).expect("folder");
        let created = create_game(&conn, Some(&club.id), &input(GAME)).expect("legacy game");
        // The Save Game dialog must restore the current folder even when the
        // row predates membership tables.
        assert_eq!(get_game(&conn, &created.id).unwrap().collection_ids, vec![club.id.clone()]);

        let updated = update_game(
            &conn,
            &GameUpdateInput {
                id: created.id.clone(),
                collection_ids: Some(Vec::new()),
                pgn: None,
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
                provider_id: None,
                classification: None,
                provider: None,
            },
        )
        .expect("clear folder");
        assert!(updated.collection_ids.is_empty());
        assert_eq!(updated.collection_id, None, "the legacy pointer is cleared");
    }

    #[test]
    fn default_folder_hierarchy_is_seeded_without_duplicates() {
        let conn = open_test_db();
        crate::db::migrate::ensure_default_game_hierarchy(&conn).expect("seed once");
        crate::db::migrate::ensure_default_game_hierarchy(&conn).expect("seed twice");
        let providers: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM providers WHERE id IN
                   ('provider-system-otb', 'provider-system-lichess', 'provider-system-chesscom')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(providers, 3, "idempotent seeding never duplicates providers");
        let collections: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM system_collections WHERE id IN
                   ('system-collection-otb', 'system-collection-online')",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(collections, 2);
        // A user rename survives a reseed: only missing ids are inserted.
        conn.execute(
            "UPDATE providers SET name = 'My Lichess' WHERE id = 'provider-system-lichess'",
            [],
        )
        .unwrap();
        crate::db::migrate::ensure_default_game_hierarchy(&conn).expect("seed again");
        let name: String = conn
            .query_row(
                "SELECT name FROM providers WHERE id = 'provider-system-lichess'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(name, "My Lichess");
    }

    #[test]
    fn a_game_provider_is_the_only_source_of_classification() {
        let conn = open_test_db();
        let online = providers::create(&conn, "Personal online games", "online").unwrap();

        let created = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(online.id.clone()),
                collection_ids: Vec::new(),
                ..GameWriteOptions::default()
            },
        )
        .expect("create with user provider");
        assert_eq!(created.provider_id, online.id);
        assert_eq!(created.classification, "online");

        // A contradictory legacy hint is rejected rather than silently ignored.
        assert!(create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(online.id.clone()),
                classification: Some("otb".into()),
                collection_ids: Vec::new(),
                provider: None,
            },
        )
        .is_err());

        // Changing the provider changes the classification with it.
        let otb = providers::create(&conn, "Club games", "otb").unwrap();
        let updated = update_game(
            &conn,
            &GameUpdateInput {
                id: created.id.clone(),
                provider_id: Some(otb.id.clone()),
                white_id: None,
                black_id: None,
                white_name: None,
                black_name: None,
                result: None,
                date: None,
                event: None,
                site: None,
                round: None,
                white_elo: None,
                black_elo: None,
                comments: None,
                pgn: None,
                classification: None,
                provider: None,
                collection_ids: None,
            },
        )
        .expect("update provider");
        assert_eq!(updated.provider_id, otb.id);
        assert_eq!(updated.classification, "otb");
    }

    #[test]
    fn a_manual_game_gets_an_internal_source() {
        let conn = open_test_db();
        let game = create_game(&conn, None, &input(GAME)).expect("game");
        let sources = game_sources::list_for_game(&conn, &game.id).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].source_kind, game_sources::SOURCE_INTERNAL);
        assert_eq!(sources[0].source_label, None);
        assert_eq!(sources[0].provider, None);
        assert_eq!(sources[0].account_id, None);
    }

    #[test]
    fn pgn_import_records_classification_provider_and_memberships() {
        let conn = open_test_db();
        let club = create_collection_with_parent(&conn, "Club", None, None, None).unwrap();
        let team = create_collection_with_parent(&conn, "Team", None, None, None).unwrap();
        let write = GameWriteOptions {
            provider_id: Some(providers::PROVIDER_OTB.into()),
            classification: Some("otb".into()),
            provider: None,
            collection_ids: vec![club.id.clone(), team.id.clone()],
        };
        let report = import_games_with_options(
            &conn,
            None,
            &[input(GAME)],
            &ImportOptions {
                source: Some("club.pgn".into()),
                skip_duplicates: true,
            },
            &write,
        )
        .unwrap();
        assert_eq!(report.imported_games, 1);
        let game = get_game(&conn, &report.imported_ids[0]).unwrap();
        assert_eq!(game.provider_id, providers::PROVIDER_OTB);
        assert_eq!(game.classification, "otb");
        assert_eq!(game.source_platform, None);
        assert_eq!(game.collection_ids.len(), 2);
        let sources = game_sources::list_for_game(&conn, &game.id).unwrap();
        assert_eq!(sources[0].source_kind, game_sources::SOURCE_PGN);
        assert_eq!(sources[0].source_label.as_deref(), Some("club.pgn"));

        let mut online_pgn = input(GAME);
        online_pgn.pgn = GAME.replace("e4 e5", "d4 d5");
        let online_write = GameWriteOptions {
            provider_id: Some(providers::PROVIDER_LICHESS.into()),
            classification: Some("online".into()),
            provider: Some(PROVIDER_LICHESS.into()),
            collection_ids: Vec::new(),
        };
        let online_report = import_games_with_options(
            &conn,
            None,
            &[online_pgn],
            &ImportOptions::default(),
            &online_write,
        )
        .unwrap();
        let online = get_game(&conn, &online_report.imported_ids[0]).unwrap();
        assert_eq!(online.provider_id, providers::PROVIDER_LICHESS);
        assert_eq!(online.classification, "online");
        assert_eq!(online.source_platform.as_deref(), Some(PROVIDER_LICHESS));
        assert!(
            online.collection_ids.is_empty(),
            "imports do not auto-join collections"
        );
    }

    #[test]
    fn bulk_query_provider_change_and_delete_keep_games_consistent() {
        let conn = open_test_db();
        let first = create_game(&conn, None, &input(GAME)).unwrap();
        let second = create_game(&conn, None, &input(GAME)).unwrap();
        let ids = vec![first.id.clone(), second.id.clone()];

        let found = super::query_ids(&conn, &GameQueryInput::default()).unwrap();
        assert!(found.contains(&first.id) && found.contains(&second.id));

        let provider = providers::create(&conn, "Online personal", "online").unwrap();
        // The provider must stay empty until its subfolder exists; creating a
        // folder below a destination that already holds games is rejected.
        let folder = create_collection_scoped(
            &conn,
            "Bulk destination",
            None,
            None,
            None,
            Some("online"),
            Some(PROVIDER_LICHESS),
            Some(&provider.id),
        )
        .unwrap();
        assert_eq!(
            set_games_destination(&conn, &ids, &provider.id, &[]).unwrap(),
            2
        );
        for id in &ids {
            let game = get_game(&conn, id).unwrap();
            assert_eq!(game.provider_id, provider.id);
            assert_eq!(game.classification, "online");
            assert!(game.collection_ids.is_empty());
        }

        // A folder destination keeps the provider scope and replaces any
        // previous memberships.
        assert_eq!(
            set_games_destination(&conn, &ids, &provider.id, std::slice::from_ref(&folder.id))
                .unwrap(),
            2
        );
        for id in &ids {
            let game = get_game(&conn, id).unwrap();
            assert_eq!(game.provider_id, provider.id);
            assert_eq!(game.collection_ids, vec![folder.id.clone()]);
            assert!(game.collection_id.is_none(), "legacy pointer is cleared");
        }

        assert_eq!(delete_games(&conn, &ids).unwrap(), 2);
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .unwrap();
        assert_eq!(remaining, 0);
    }

    #[test]
    fn nested_collection_filters_and_export_use_distinct_games() {
        let conn = open_test_db();
        let parent = create_collection_with_parent(&conn, "Club", None, None, None).unwrap();
        let child =
            create_collection_with_parent(&conn, "Team", None, None, Some(&parent.id)).unwrap();
        let game_id = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                classification: Some("otb".into()),
                provider: None,
                collection_ids: vec![child.id.clone()],
            },
        )
        .unwrap()
        .id;

        let found = query(
            &conn,
            &GameQueryInput {
                collection_ids: Some(vec![parent.id.clone(), child.id.clone()]),
                ..GameQueryInput::default()
            },
        )
        .unwrap();
        assert_eq!(
            found.total, 1,
            "overlapping selections do not duplicate a game"
        );
        assert_eq!(found.items[0].id, game_id);

        let pgn = export_pgns(
            &conn,
            &GameQueryInput {
                classification: Some("otb".into()),
                ..GameQueryInput::default()
            },
        )
        .unwrap();
        assert!(pgn.contains("1. e4 e5"), "{pgn}");
    }

    #[test]
    fn game_storage_follows_the_games_capability_not_the_children() {
        let conn = open_test_db();
        // A mixed parent (the default) accepts direct games even though it
        // has a child folder: capabilities are explicit, never inferred
        // from the current children.
        let parent = create_collection_with_parent(&conn, "Tal's games", None, None, None).unwrap();
        let child =
            create_collection_with_parent(&conn, "Attacking games", None, None, Some(&parent.id))
                .unwrap();
        let direct = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                classification: Some("otb".into()),
                provider: None,
                collection_ids: vec![parent.id.clone()],
            },
        )
        .unwrap()
        .id;
        assert_eq!(
            get_game(&conn, &direct).unwrap().collection_ids,
            vec![parent.id.clone()]
        );

        // An organizational folder rejects games by capability.
        let org = create_collection_scoped_with_capabilities(
            &conn,
            "Organizational",
            None,
            None,
            None,
            Some("otb"),
            None,
            None,
            crate::db::types::FolderCapabilities {
                can_contain_games: false,
                can_contain_subfolders: true,
                visible: true,
            },
        )
        .unwrap();
        assert!(
            create_game_with_options(
                &conn,
                &input(GAME),
                &GameWriteOptions {
                    provider_id: Some(providers::PROVIDER_OTB.into()),
                    classification: Some("otb".into()),
                    provider: None,
                    collection_ids: vec![org.id.clone()],
                },
            )
            .is_err(),
            "an organizational folder cannot receive games"
        );

        let mut child_pgn = input(GAME);
        child_pgn.pgn = GAME.replace("e4 e5", "d4 d5");
        let nested = create_game_with_options(
            &conn,
            &child_pgn,
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                classification: Some("otb".into()),
                provider: None,
                collection_ids: vec![child.id.clone()],
            },
        )
        .unwrap()
        .id;

        let found = query(
            &conn,
            &GameQueryInput {
                collection_ids: Some(vec![parent.id.clone()]),
                ..GameQueryInput::default()
            },
        )
        .unwrap();
        assert_eq!(
            found.total, 2,
            "the parent filter includes its direct and descendant games"
        );
        let ids: Vec<&str> = found.items.iter().map(|row| row.id.as_str()).collect();
        assert!(ids.contains(&direct.as_str()));
        assert!(ids.contains(&nested.as_str()));
        assert_eq!(
            get_game(&conn, &nested).unwrap().collection_ids,
            vec![child.id]
        );
    }

    #[test]
    fn editing_a_folder_renames_and_retypes_with_validated_content_migrations() {
        use crate::db::types::CollectionEditInput;
        let conn = open_test_db();
        let memberships = |game_id: &str| -> Vec<String> {
            conn.prepare("SELECT collection_id FROM game_collection_games WHERE game_id = ?1")
                .unwrap()
                .query_map(params![game_id], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        let folder = create_collection_with_parent(&conn, "Folder", None, None, None).unwrap();
        let child = create_collection_with_parent(&conn, "Child", None, None, Some(&folder.id)).unwrap();
        let grandchild =
            create_collection_with_parent(&conn, "Grandchild", None, None, Some(&child.id)).unwrap();
        let dest = create_collection_with_parent(&conn, "Destination", None, None, None).unwrap();
        let org_dest = create_collection_scoped_with_capabilities(
            &conn,
            "Org destination",
            None,
            None,
            None,
            None,
            None,
            None,
            crate::db::types::FolderCapabilities {
                can_contain_games: false,
                can_contain_subfolders: true,
                visible: true,
            },
        )
        .unwrap();
        let direct = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![folder.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        let in_child = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![grandchild.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();

        // Rename only: capabilities and contents untouched.
        let renamed = update_collection_edit(
            &conn,
            &folder.id,
            &CollectionEditInput { name: Some("Renamed".into()), ..CollectionEditInput::default() },
        )
        .unwrap();
        assert_eq!(renamed.name, "Renamed");
        assert!(renamed.capabilities.can_contain_games);
        assert_eq!(memberships(&direct.id), vec![folder.id.clone()]);

        // Mixed -> Organizational with direct games: destination required
        // and must be games-capable and not the folder itself.
        let org_edit = |games_destination_id: Option<&str>| CollectionEditInput {
            can_contain_games: Some(false),
            games_destination_id: games_destination_id.map(str::to_string),
            ..CollectionEditInput::default()
        };
        assert!(update_collection_edit(&conn, &folder.id, &org_edit(None)).is_err());
        assert!(update_collection_edit(&conn, &folder.id, &org_edit(Some(&org_dest.id))).is_err());
        assert!(update_collection_edit(&conn, &folder.id, &org_edit(Some(&folder.id))).is_err());
        assert_eq!(memberships(&direct.id), vec![folder.id.clone()], "failed edits move nothing");
        let converted = update_collection_edit(&conn, &folder.id, &org_edit(Some(&dest.id))).unwrap();
        assert!(!converted.capabilities.can_contain_games);
        assert!(converted.capabilities.can_contain_subfolders);
        assert_eq!(memberships(&direct.id), vec![dest.id.clone()]);
        assert_eq!(memberships(&in_child.id), vec![grandchild.id.clone()], "subtree games untouched");

        // Organizational -> Mixed: no migration, subfolders remain.
        let back = update_collection_edit(
            &conn,
            &folder.id,
            &CollectionEditInput {
                can_contain_games: Some(true),
                ..CollectionEditInput::default()
            },
        )
        .unwrap();
        assert!(back.capabilities.can_contain_games);
        assert_eq!(get_collection(&conn, &child.id).unwrap().parent_id, Some(folder.id.clone()));

        // Mixed -> Game with subfolders: destination validation.
        let game_edit = |subfolders_destination_id: Option<&str>| CollectionEditInput {
            can_contain_subfolders: Some(false),
            subfolders_destination_id: subfolders_destination_id.map(str::to_string),
            ..CollectionEditInput::default()
        };
        // Into its own subtree is rejected.
        assert!(update_collection_edit(&conn, &folder.id, &game_edit(Some(&grandchild.id))).is_err());
        // Into a games-only folder is rejected.
        let game_only = create_collection_scoped_with_capabilities(
            &conn,
            "Games only",
            None,
            None,
            None,
            None,
            None,
            None,
            crate::db::types::FolderCapabilities {
                can_contain_games: true,
                can_contain_subfolders: false,
                visible: true,
            },
        )
        .unwrap();
        assert!(update_collection_edit(&conn, &folder.id, &game_edit(Some(&game_only.id))).is_err());
        assert_eq!(get_collection(&conn, &child.id).unwrap().parent_id, Some(folder.id.clone()));
        // Valid destination: children (with their whole subtree) move there.
        let converted_game = update_collection_edit(&conn, &folder.id, &game_edit(Some(&dest.id))).unwrap();
        assert!(!converted_game.capabilities.can_contain_subfolders);
        assert_eq!(get_collection(&conn, &child.id).unwrap().parent_id, Some(dest.id.clone()));
        assert_eq!(get_collection(&conn, &grandchild.id).unwrap().parent_id, Some(child.id.clone()));
        assert_eq!(memberships(&in_child.id), vec![grandchild.id.clone()]);

        // No destination chosen: nothing moves. The folder stays under its
        // parent and its subfolders stay in place; only the capability flips.
        let outer = create_collection_with_parent(&conn, "Outer", None, None, None).unwrap();
        let inner = create_collection_with_parent(&conn, "Inner", None, None, Some(&outer.id)).unwrap();
        let inner_child =
            create_collection_with_parent(&conn, "Inner child", None, None, Some(&inner.id)).unwrap();
        let stayed = update_collection_edit(&conn, &inner.id, &game_edit(None)).unwrap();
        assert!(!stayed.capabilities.can_contain_subfolders);
        assert_eq!(
            stayed.parent_id,
            Some(outer.id.clone()),
            "no destination chosen: the folder is not moved anywhere"
        );
        assert_eq!(
            get_collection(&conn, &inner_child.id).unwrap().parent_id,
            Some(inner.id.clone()),
            "subfolders and their hierarchy are preserved in place"
        );

        // Moving a folder into a games-only folder is rejected by capability.
        assert!(set_collection_parent(&conn, &outer.id, Some(&game_only.id)).is_err());
        assert!(set_collection_parent(&conn, &outer.id, Some(&outer.id)).is_err());
    }

    #[test]
    fn direct_provider_storage_requires_the_games_capability() {
        let conn = open_test_db();
        let provider = providers::create(&conn, "No direct games", "otb").unwrap();
        conn.execute(
            "UPDATE providers SET can_contain_games = 0 WHERE id = ?1",
            params![provider.id],
        )
        .unwrap();
        // Bare provider (direct) save is rejected...
        assert!(create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(provider.id.clone()),
                ..GameWriteOptions::default()
            },
        )
        .is_err());
        // ...but saving into a games-capable folder scoped to it works.
        let folder = create_collection_scoped(
            &conn,
            "Scoped folder",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&provider.id),
        )
        .unwrap();
        let scoped = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(provider.id.clone()),
                collection_ids: vec![folder.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        assert_eq!(scoped.collection_ids, vec![folder.id.clone()]);
        // Moving existing games to the bare provider is rejected too.
        assert!(set_games_destination(&conn, &[scoped.id.clone()], &provider.id, &[]).is_err());
    }

    #[test]
    fn creating_a_subfolder_keeps_mixed_destination_games_and_heals_organizational_ones() {
        let conn = open_test_db();
        let memberships = |game_id: &str| -> Vec<String> {
            conn.prepare("SELECT collection_id FROM game_collection_games WHERE game_id = ?1")
                .unwrap()
                .query_map(params![game_id], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };

        // Mixed provider destination: direct games stay in the provider
        // when a subfolder is created beneath it.
        let destination = providers::create(&conn, "Club matches", "otb").unwrap();
        let game = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(destination.id.clone()),
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        let folder = create_collection_scoped(
            &conn,
            "Club matches",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&destination.id),
        )
        .unwrap();
        assert_eq!(
            memberships(&game.id),
            Vec::<String>::new(),
            "a mixed provider keeps its direct games alongside subfolders"
        );

        // Mixed folder parent: direct games stay in the parent.
        let in_folder = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(destination.id.clone()),
                collection_ids: vec![folder.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        let _subfolder = create_collection_scoped(
            &conn,
            "Subfolder",
            None,
            None,
            Some(&folder.id),
            Some("otb"),
            None,
            Some(&destination.id),
        )
        .unwrap();
        assert_eq!(memberships(&in_folder.id), vec![folder.id.clone()]);

        // Organizational provider destination (games capability off):
        // direct games heal down into the first folder created beneath it.
        // (The game predates the capability flip, as legacy rows would.)
        let org_destination = providers::create(&conn, "Archive provider", "otb").unwrap();
        let stranded = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(org_destination.id.clone()),
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE providers SET can_contain_games = 0 WHERE id = ?1",
            params![org_destination.id],
        )
        .unwrap();
        let org_folder = create_collection_scoped(
            &conn,
            "Archive",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&org_destination.id),
        )
        .unwrap();
        assert_eq!(memberships(&stranded.id), vec![org_folder.id.clone()]);

        // Organizational collection parent: a legacy direct membership
        // heals down into the new subfolder (same transaction/savepoint).
        let org = create_collection_scoped_with_capabilities(
            &conn,
            "Organizational",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&org_destination.id),
            crate::db::types::FolderCapabilities {
                can_contain_games: false,
                can_contain_subfolders: true,
                visible: true,
            },
        )
        .unwrap();
        conn.execute(
            "UPDATE game_collection_games SET collection_id = ?1 WHERE game_id = ?2",
            params![org.id, stranded.id],
        )
        .unwrap();
        let org_child = create_collection_scoped(
            &conn,
            "Organizational child",
            None,
            None,
            Some(&org.id),
            Some("otb"),
            None,
            Some(&org_destination.id),
        )
        .unwrap();
        assert_eq!(memberships(&stranded.id), vec![org_child.id.clone()]);

        // A games-only folder cannot contain subfolders, by capability.
        let game_only = create_collection_scoped_with_capabilities(
            &conn,
            "Games only",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&org_destination.id),
            crate::db::types::FolderCapabilities {
                can_contain_games: true,
                can_contain_subfolders: false,
                visible: true,
            },
        )
        .unwrap();
        let rejected = create_collection_scoped(
            &conn,
            "Too deep",
            None,
            None,
            Some(&game_only.id),
            Some("otb"),
            None,
            Some(&org_destination.id),
        )
        .expect_err("a games-only folder must reject subfolders");
        assert!(rejected.contains("subfolders"), "{rejected}");
    }

    #[test]
    fn deleting_a_collection_promotes_children_and_keeps_games() {
        let conn = open_test_db();
        let parent = create_collection_with_parent(&conn, "Parent", None, None, None).unwrap();
        let child =
            create_collection_with_parent(&conn, "Child", None, None, Some(&parent.id)).unwrap();
        let game_id = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                classification: Some("otb".into()),
                provider: None,
                collection_ids: vec![child.id.clone()],
            },
        )
        .unwrap()
        .id;
        // Children alone do not block deletion of an empty parent.
        delete_collection(&conn, &parent.id).unwrap();
        assert!(get_collection(&conn, &child.id)
            .unwrap()
            .parent_id
            .is_none());
        let game = get_game(&conn, &game_id).unwrap();
        assert_eq!(game.collection_ids, vec![child.id]);
    }

    #[test]
    fn deleting_an_empty_parent_promotes_children_and_keeps_its_provider() {
        let conn = open_test_db();
        let provider = providers::create(&conn, "Club games", "otb").unwrap();
        let parent = create_collection_scoped(
            &conn,
            "Club games",
            None,
            None,
            None,
            Some("otb"),
            None,
            Some(&provider.id),
        )
        .unwrap();
        let child = create_collection_scoped(
            &conn,
            "Endgames",
            None,
            None,
            Some(&parent.id),
            Some("otb"),
            None,
            Some(&provider.id),
        )
        .unwrap();
        // The child has a game; that does NOT make the parent non-empty.
        create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(provider.id.clone()),
                collection_ids: vec![child.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        delete_collection(&conn, &parent.id).unwrap();
        assert!(get_collection(&conn, &parent.id).is_err());
        assert_eq!(
            get_collection(&conn, &child.id).unwrap().parent_id,
            None,
            "child promoted to root"
        );
        assert!(
            providers::get(&conn, &provider.id).is_ok(),
            "provider is not deleted"
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 1, "no games deleted");
    }

    #[test]
    fn a_game_can_be_edited_to_online_with_provider_and_memberships() {
        let conn = open_test_db();
        let collection =
            create_collection_with_parent(&conn, "Analysis", None, None, None).unwrap();
        let game_id = create_game(&conn, None, &input(GAME)).unwrap().id;
        update_game(
            &conn,
            &GameUpdateInput {
                provider_id: None,
                id: game_id.clone(),
                white_id: None,
                black_id: None,
                white_name: None,
                black_name: None,
                result: None,
                date: None,
                event: None,
                site: None,
                round: None,
                white_elo: None,
                black_elo: None,
                comments: None,
                pgn: None,
                classification: Some("online".into()),
                provider: Some(Some(PROVIDER_CHESSCOM.into())),
                collection_ids: Some(vec![collection.id.clone()]),
            },
        )
        .unwrap();
        let game = get_game(&conn, &game_id).unwrap();
        assert_eq!(game.classification, "online");
        assert_eq!(game.source_platform.as_deref(), Some(PROVIDER_CHESSCOM));
        assert_eq!(game.collection_ids, vec![collection.id]);
    }

    #[test]
    fn moving_a_collection_rejects_cycles() {
        let conn = open_test_db();
        let parent = create_collection_with_parent(&conn, "Parent", None, None, None).unwrap();
        let child =
            create_collection_with_parent(&conn, "Child", None, None, Some(&parent.id)).unwrap();
        assert!(set_collection_parent(&conn, &parent.id, Some(&child.id)).is_err());
        assert!(set_collection_parent(&conn, &child.id, Some(&child.id)).is_err());
        assert!(set_collection_parent(&conn, &child.id, None).is_ok());
    }

    #[test]
    fn multiple_collection_ids_filter_across_collections() {
        let conn = open_test_db();
        let first = create_collection(&conn, "First", None, None).unwrap();
        let second = create_collection(&conn, "Second", None, None).unwrap();
        let other = create_collection(&conn, "Other", None, None).unwrap();
        create_game(&conn, Some(&first.id), &input(GAME)).unwrap();
        create_game(&conn, Some(&second.id), &input(GAME)).unwrap();
        create_game(&conn, Some(&other.id), &input(GAME)).unwrap();

        let found = query(
            &conn,
            &GameQueryInput {
                collection_ids: Some(vec![first.id.clone(), second.id.clone()]),
                ..GameQueryInput::default()
            },
        )
        .unwrap();
        assert_eq!(found.total, 2);
        assert!(found.items.iter().all(|row| {
            row.collection_id.as_deref() == Some(first.id.as_str())
                || row.collection_id.as_deref() == Some(second.id.as_str())
        }));
    }

    #[test]
    fn a_pgn_import_keeps_the_filename_and_collection_assignment() {
        let conn = open_test_db();
        let collection = create_collection(&conn, "Imported", None, None).unwrap();
        let opts = ImportOptions {
            source: Some("Extern.pgn".into()),
            skip_duplicates: true,
        };
        let report = import_games(&conn, Some(&collection.id), &[input(GAME)], &opts).unwrap();
        assert_eq!(report.imported_games, 1);
        let game = get_game(&conn, &report.imported_ids[0]).unwrap();
        assert_eq!(game.collection_id.as_deref(), Some(collection.id.as_str()));

        let sources = game_sources::list_for_game(&conn, &game.id).unwrap();
        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].source_kind, game_sources::SOURCE_PGN);
        assert_eq!(sources[0].source_label.as_deref(), Some("Extern.pgn"));
    }

    #[test]
    fn a_pgn_duplicate_gets_an_additional_source_association() {
        let conn = open_test_db();
        let first_opts = ImportOptions {
            source: Some("first.pgn".into()),
            skip_duplicates: true,
        };
        let second_opts = ImportOptions {
            source: Some("second.pgn".into()),
            skip_duplicates: true,
        };
        let first = import_games(&conn, None, &[input(GAME)], &first_opts).unwrap();
        let second = import_games(&conn, None, &[input(GAME)], &second_opts).unwrap();
        assert_eq!(first.imported_games, 1);
        assert_eq!(second.imported_games, 0);
        assert_eq!(second.duplicate_games, 1);

        let game_id = &first.imported_ids[0];
        let sources = game_sources::list_for_game(&conn, game_id).unwrap();
        let mut labels: Vec<&str> = sources
            .iter()
            .map(|source| source.source_label.as_deref().unwrap_or_default())
            .collect();
        labels.sort();
        assert_eq!(labels, vec!["first.pgn", "second.pgn"]);
        assert!(sources
            .iter()
            .all(|source| source.source_kind == game_sources::SOURCE_PGN));
        assert_eq!(list_games(&conn, None, 10, 0).unwrap().len(), 1);
    }

    #[test]
    fn a_failed_pgn_import_leaves_no_source_row() {
        let conn = open_test_db();
        let opts = ImportOptions {
            source: Some("broken.pgn".into()),
            skip_duplicates: true,
        };
        let mut broken = input(GAME);
        broken.result = Some("2-0".into());
        let report = import_games(&conn, None, &[broken], &opts).unwrap();
        assert_eq!(report.failed_games, 1);
        assert_eq!(report.imported_games, 0);
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM game_sources", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
    }

    #[test]
    fn collection_and_game_crud() {
        let conn = open_test_db();
        let collection =
            create_collection(&conn, "My games", None, Some("notes")).expect("collection");
        let mut game_input = input(GAME);
        game_input.result = Some("1-0".into());
        game_input.event = Some("Test".into());
        let game = create_game(&conn, Some(&collection.id), &game_input).expect("game");
        assert_eq!(game.white_name.as_deref(), Some("Alpha"));
        assert_eq!(game.result, "1-0");
        assert_eq!(game.pgn, GAME);
        let listed = list_games(&conn, Some(&collection.id), 50, 0).expect("list");
        assert_eq!(listed.len(), 1);
        let counted = get_collection(&conn, &collection.id).expect("collection");
        assert_eq!(counted.game_count, 1);
        let updated = update_game(
            &conn,
            &GameUpdateInput {
                provider_id: None,
                id: game.id.clone(),
                white_id: None,
                black_id: None,
                white_name: Some(Some("Alpha II".into())),
                black_name: None,
                result: Some(Some("1/2-1/2".into())),
                date: None,
                event: None,
                site: None,
                round: None,
                white_elo: None,
                black_elo: None,
                comments: None,
                pgn: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
            },
        )
        .expect("update");
        assert_eq!(updated.white_name.as_deref(), Some("Alpha II"));
        assert_eq!(updated.result, "1/2-1/2");
        assert_eq!(updated.pgn, GAME, "pgn untouched when omitted");
        delete_game(&conn, &game.id).expect("delete game");
        delete_collection(&conn, &collection.id).expect("delete collection");
    }

    #[test]
    fn deleting_games_prunes_players_left_without_games() {
        let conn = open_test_db();
        let white = players::create(&conn, "White Player", None).expect("white");
        let black = players::create(&conn, "Black Player", None).expect("black");
        // A player added by hand may legitimately have zero games.
        let keeper = players::create(&conn, "Keeper", None).expect("keeper");

        let mut first_input = input(GAME);
        first_input.white_id = Some(white.id.clone());
        first_input.black_id = Some(black.id.clone());
        let first = create_game(&conn, None, &first_input).expect("first");

        let mut second_input = input(GAME);
        second_input.white_id = Some(white.id.clone());
        let second = create_game(&conn, None, &second_input).expect("second");

        let exists = |id: &str| -> bool {
            conn.query_row(
                "SELECT COUNT(*) FROM players WHERE id = ?1",
                params![id],
                |row| row.get::<_, i64>(0),
            )
            .unwrap()
                > 0
        };

        delete_game(&conn, &first.id).expect("delete first");
        assert!(exists(&white.id), "white still has the second game");
        assert!(!exists(&black.id), "black had no other game");
        assert!(exists(&keeper.id), "a hand-added player is never pruned");

        delete_games(&conn, std::slice::from_ref(&second.id)).expect("delete second");
        assert!(!exists(&white.id), "the last game is gone");
        assert!(exists(&keeper.id));
    }

    #[test]
    fn query_rows_carry_the_folder_directory_path() {
        let conn = open_test_db();
        let parent = create_collection_scoped(
            &conn, "Club", None, None, None, Some("otb"), None, None,
        )
        .unwrap();
        let child = create_collection_scoped(
            &conn, "Team", None, None, Some(&parent.id), Some("otb"), None, None,
        )
        .unwrap();
        let online_folder = create_collection_scoped(
            &conn,
            "Blitz prep",
            None,
            None,
            None,
            Some("online"),
            None,
            Some(providers::PROVIDER_LICHESS),
        )
        .unwrap();
        let in_child = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                collection_ids: vec![child.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        let bare_otb = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_OTB.into()),
                ..GameWriteOptions::default()
            },
        )
        .unwrap();
        let online = create_game_with_options(
            &conn,
            &input(GAME),
            &GameWriteOptions {
                provider_id: Some(providers::PROVIDER_LICHESS.into()),
                collection_ids: vec![online_folder.id.clone()],
                ..GameWriteOptions::default()
            },
        )
        .unwrap();

        let rows = query(&conn, &GameQueryInput::default()).unwrap().items;
        let path_of = |id: &str| {
            rows.iter()
                .find(|row| row.id == id)
                .unwrap_or_else(|| panic!("missing row {id}"))
                .folder_path
                .clone()
        };
        assert_eq!(path_of(&in_child.id).as_deref(), Some("OTB/Club/Team"));
        assert_eq!(path_of(&bare_otb.id).as_deref(), Some("OTB"));
        assert_eq!(path_of(&online.id).as_deref(), Some("Online/Lichess/Blitz prep"));
    }

    #[test]
    fn event_names_are_distinct_and_ordered_by_use() {
        let conn = open_test_db();
        let with_event = |name: &str| {
            let mut game_input = input(GAME);
            game_input.event = Some(name.into());
            create_game(&conn, None, &game_input).unwrap();
        };
        with_event("Berlin");
        with_event("Wijk aan Zee");
        with_event("Wijk aan Zee");
        with_event("   ");
        assert_eq!(
            list_events(&conn).unwrap(),
            vec!["Wijk aan Zee".to_string(), "Berlin".to_string()],
            "blank events are skipped and the most used comes first"
        );
    }

    #[test]
    fn event_suggestions_exclude_games_imported_from_online_platforms() {
        let conn = open_test_db();
        let make_game = |event: &str, provider_id: &str| -> String {
            let mut game_input = input(GAME);
            game_input.event = Some(event.into());
            create_game_with_options(
                &conn,
                &game_input,
                &GameWriteOptions {
                    provider_id: Some(provider_id.into()),
                    ..GameWriteOptions::default()
                },
            )
            .unwrap()
            .id
        };

        // Manual games, one of them filed under an online provider.
        make_game("Club night", providers::PROVIDER_OTB);
        make_game("Manual online", providers::PROVIDER_LICHESS);
        make_game("Shared", providers::PROVIDER_OTB);

        // Lichess-imported games: online provenance row plus platform stamp.
        for suffix in ["a", "b"] {
            let id = make_game(if suffix == "a" { "Live Chess" } else { "Shared" }, providers::PROVIDER_LICHESS);
            conn.execute(
                "UPDATE games SET source_platform = 'lichess', classification = 'online' WHERE id = ?1",
                params![id],
            )
            .unwrap();
            game_sources::insert(
                &conn,
                &game_sources::GameSourceInput {
                    game_id: id.clone(),
                    source_kind: game_sources::SOURCE_ONLINE.into(),
                    provider: Some(game_sources::PROVIDER_LICHESS.into()),
                    provider_game_id: Some(format!("lichess-{suffix}")),
                    account_id: None,
                    account_provider_id: None,
                    account_username: Some("alice".into()),
                    source_label: Some("lichess:alice".into()),
                },
            )
            .unwrap();
        }

        // Chess.com-imported legacy game: platform stamp only, no source row.
        let chesscom = make_game("Online Chess", providers::PROVIDER_CHESSCOM);
        conn.execute(
            "UPDATE games SET source_platform = 'chesscom', classification = 'online' WHERE id = ?1",
            params![chesscom],
        )
        .unwrap();

        // An imported online game filed under OTB stays excluded: provenance
        // decides, not the folder it currently lives in.
        let moved = make_game("Live Chess", providers::PROVIDER_LICHESS);
        conn.execute(
            "UPDATE games SET source_platform = 'lichess', classification = 'otb', provider_id = 'provider-system-otb' WHERE id = ?1",
            params![moved],
        )
        .unwrap();
        game_sources::insert(
            &conn,
            &game_sources::GameSourceInput {
                game_id: moved,
                source_kind: game_sources::SOURCE_ONLINE.into(),
                provider: Some(game_sources::PROVIDER_LICHESS.into()),
                provider_game_id: Some("lichess-moved".into()),
                account_id: None,
                account_provider_id: None,
                account_username: Some("alice".into()),
                source_label: Some("lichess:alice".into()),
            },
        )
        .unwrap();

        assert_eq!(
            list_events(&conn).unwrap(),
            vec![
                "Club night".to_string(),
                "Manual online".to_string(),
                "Shared".to_string()
            ],
            "only manual/PGN games contribute events; imported online games \
             never do, wherever they are filed"
        );
    }

    #[test]
    fn player_links_are_explicit_and_survive_player_delete() {
        let conn = open_test_db();
        let player = players::create(&conn, "Magnus Carlsen", None).expect("player");
        let mut game_input = input(GAME);
        game_input.white_id = Some(player.id.clone());
        let game = create_game(&conn, None, &game_input).expect("game");
        assert_eq!(game.white_id.as_deref(), Some(player.id.as_str()));
        assert_eq!(
            game.white_name.as_deref(),
            Some("Alpha"),
            "the game's own header name wins; the link is the association"
        );
        players::delete(&conn, &player.id).expect("delete player");
        let after = get_game(&conn, &game.id).expect("game survives");
        assert_eq!(after.white_id, None, "link cleared");
        assert_eq!(
            after.white_name.as_deref(),
            Some("Alpha"),
            "denormalized name kept"
        );
    }

    #[test]
    fn explicit_name_beats_header_and_player_name_fills_the_gap() {
        let conn = open_test_db();
        let player = players::create(&conn, "Magnus Carlsen", None).expect("player");
        let mut game_input = input(GAME);
        game_input.white_id = Some(player.id.clone());
        game_input.white_name = Some("M. Carlsen".into());
        let named = create_game(&conn, None, &game_input).expect("named");
        assert_eq!(named.white_name.as_deref(), Some("M. Carlsen"));
        // No header, no explicit name: the linked player's name is denormalized.
        let bare = "[Result \"*\"]\n\n1. e4 *";
        let mut bare_input = input(bare);
        bare_input.white_id = Some(player.id.clone());
        let filled = create_game(&conn, None, &bare_input).expect("filled");
        assert_eq!(filled.white_name.as_deref(), Some("Magnus Carlsen"));
    }

    #[test]
    fn invalid_result_and_fen_and_player_are_rejected() {
        let conn = open_test_db();
        let mut bad_result = input(GAME);
        bad_result.result = Some("2-0".into());
        assert!(create_game(&conn, None, &bad_result).is_err());

        let bad_fen_game = "[FEN \"8/8/8/8/8/8/8 w - - 0 1\"]\n\n*";
        assert!(create_game(&conn, None, &input(bad_fen_game)).is_err());

        let mut missing_player = input(GAME);
        missing_player.white_id = Some("nope".into());
        let err = create_game(&conn, None, &missing_player).expect_err("missing player");
        assert!(err.contains("white player"), "unexpected: {err}");
    }

    #[test]
    fn import_batch_keeps_valid_games_and_reports_failures() {
        let conn = open_test_db();
        let collection = create_collection(&conn, "Imported", None, None).expect("collection");
        let games = vec![
            input(GAME),
            input("[FEN \"broken\"]\n\n1. e4 *"),
            input("1. d4 d5 *"),
        ];
        let report = import_games(
            &conn,
            Some(&collection.id),
            &games,
            &ImportOptions {
                source: Some("batch.pgn".into()),
                ..Default::default()
            },
        )
        .expect("import");
        assert_eq!(report.total_games_detected, 3);
        assert_eq!(report.imported_games, 2);
        assert_eq!(report.failed_games, 1);
        assert_eq!(report.errors[0].index, 1);
        assert_eq!(
            get_collection(&conn, &collection.id).expect("c").game_count,
            2
        );
        let imported = get_game(&conn, &report.imported_ids[0]).expect("game");
        assert_eq!(imported.source.as_deref(), Some("batch.pgn"));
        assert!(imported.imported_at.is_some());
        assert!(imported.content_hash.is_some());
    }

    #[test]
    fn manual_import_resolves_known_players_and_creates_new_ones() {
        let conn = open_test_db();
        let magnus = players::create(&conn, "Magnus Carlsen", None).expect("magnus");
        let caruana = players::create(&conn, "Fabiano Caruana", None).expect("caruana");
        let games = vec![
      input("[White \"Magnus Carlsen\"]\n[Black \"  Fabiano   CARUANA \"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0"),
      input("[White \"magnus carlsen\"]\n[Black \"Hikaru Nakamura\"]\n[Result \"0-1\"]\n\n1. d4 d5 0-1"),
    ];
        let report = import_games(&conn, None, &games, &ImportOptions::default()).expect("import");
        assert_eq!(report.imported_games, 2);
        assert_eq!(report.players_created, 1, "only the new name becomes a person");
        assert_eq!(report.players_reused, 3, "three participants matched a person");
        let first = get_game(&conn, &report.imported_ids[0]).expect("game 1");
        let second = get_game(&conn, &report.imported_ids[1]).expect("game 2");
        assert_eq!(first.white_id.as_deref(), Some(magnus.id.as_str()));
        assert_eq!(
            first.white_id, second.white_id,
            "same normalized name resolves to the same person"
        );
        assert_eq!(first.black_id.as_deref(), Some(caruana.id.as_str()));
        let hikaru = players::find_by_norm(&conn, "hikaru nakamura")
            .expect("find")
            .expect("created from the actual name");
        assert_eq!(second.black_id.as_deref(), Some(hikaru.id.as_str()));
        assert_eq!(first.white_name.as_deref(), Some("Magnus Carlsen"));
        assert_eq!(
            second.white_name.as_deref(),
            Some("magnus carlsen"),
            "the original PGN name is kept"
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM players", [], |r| r.get(0))
            .expect("n");
        assert_eq!(count, 3);
    }

    #[test]
    fn import_links_same_player_on_both_sides_and_skips_blank_names() {
        let conn = open_test_db();
        let anonymous = players::create(&conn, "Anonymous", None).expect("anonymous");
        let mirror = input("[White \"Anonymous\"]\n[Black \"Anonymous\"]\n[Result \"1/2-1/2\"]\n\n1. e4 e5 1/2-1/2");
        let blank = input("[White \"?\"]\n[Black \"\"]\n[Result \"*\"]\n\n1. e4 *");
        let report =
            import_games(&conn, None, &[mirror, blank], &ImportOptions::default()).expect("import");
        assert_eq!(report.imported_games, 2);
        let mirror_game = get_game(&conn, &report.imported_ids[0]).expect("mirror");
        assert_eq!(
            mirror_game.white_id, mirror_game.black_id,
            "same person both colors"
        );
        assert_eq!(mirror_game.white_id.as_deref(), Some(anonymous.id.as_str()));
        assert_eq!(report.players_created, 0);
        let blank_game = get_game(&conn, &report.imported_ids[1]).expect("blank");
        assert_eq!(blank_game.black_id, None, "blank name gets no link");
        assert_eq!(blank_game.white_id, None, "'?' is not a person");
    }

    fn update_input(id: &str) -> GameUpdateInput {
        GameUpdateInput {
            id: id.into(),
            white_id: None,
            black_id: None,
            white_name: None,
            black_name: None,
            result: None,
            date: None,
            event: None,
            site: None,
            round: None,
            white_elo: None,
            black_elo: None,
            comments: None,
            pgn: None,
            classification: None,
            provider: None,
            provider_id: None,
            collection_ids: None,
        }
    }

    #[test]
    fn player_search_uses_canonical_names_not_online_usernames() {
        let conn = open_test_db();
        let klaas = players::create(&conn, "Klaas de Vries", None).unwrap();
        conn.execute(
            "INSERT INTO online_accounts
               (player_id, platform, username, username_norm, enabled, created_at, modified_at)
             VALUES (?1, 'lichess', 'chess_master', 'chess_master', 1, 1, 1)",
            params![klaas.id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, source_platform,
                                white_id, white_name, black_name, created_at, modified_at)
             VALUES ('g1', '1. e4 *', 'provider-system-lichess', 'online', 'lichess',
                     ?1, 'chess_master', 'Opponent', 1, 1)",
            params![klaas.id],
        )
        .unwrap();
        // An unassigned participant keeps its recorded PGN name searchable.
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification,
                                white_name, black_name, created_at, modified_at)
             VALUES ('g2', '1. d4 *', 'provider-system-otb', 'otb',
                     'Unknown Guy', 'Other', 1, 1)",
            [],
        )
        .unwrap();

        let search = |text: &str| -> Vec<String> {
            query(
                &conn,
                &GameQueryInput {
                    search: Some(text.into()),
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                },
            )
            .unwrap()
            .items
            .into_iter()
            .map(|row| row.id)
            .collect()
        };
        assert_eq!(search("Klaas de Vries"), vec!["g1"]);
        assert_eq!(search("klaas"), vec!["g1"]);
        assert!(
            search("chess_master").is_empty(),
            "an online username is not a player identity"
        );
        assert_eq!(search("unknown guy"), vec!["g2"]);
    }

    #[test]
    fn the_displayed_online_username_follows_the_game_platform() {
        let conn = open_test_db();
        let player = players::create(&conn, "Klaas de Vries", None).unwrap();
        for (platform, username) in [("lichess", "master_li"), ("chesscom", "master_cc")] {
            conn.execute(
                "INSERT INTO online_accounts
                   (player_id, platform, username, username_norm, enabled, created_at, modified_at)
                 VALUES (?1, ?2, ?3, ?3, 1, 1, 1)",
                params![player.id, platform, username],
            )
            .unwrap();
        }
        for (id, platform, provider) in [
            ("g-li", "lichess", "provider-system-lichess"),
            ("g-cc", "chesscom", "provider-system-chesscom"),
            ("g-otb", "", "provider-system-otb"),
        ] {
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification,
                                    source_platform, white_id, white_name,
                                    created_at, modified_at)
                 VALUES (?1, '1. e4 *', ?2, ?3, ?4, ?5, 'master', 1, 1)",
                params![
                    id,
                    provider,
                    if platform.is_empty() { "otb" } else { "online" },
                    if platform.is_empty() { None } else { Some(platform) },
                    player.id
                ],
            )
            .unwrap();
        }
        let found = query(
            &conn,
            &GameQueryInput {
                game_ids: Some(vec!["g-li".into(), "g-cc".into(), "g-otb".into()]),
                limit: Some(10),
                offset: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        let by_id: std::collections::HashMap<&str, &GameQueryRow> =
            found.items.iter().map(|row| (row.id.as_str(), row)).collect();
        assert_eq!(
            by_id["g-li"].white_account_name.as_deref(),
            Some("master_li"),
            "the lichess game shows the lichess account"
        );
        assert_eq!(
            by_id["g-cc"].white_account_name.as_deref(),
            Some("master_cc"),
            "the chess.com game shows the chess.com account"
        );
        assert_eq!(by_id["g-otb"].white_account_name, None);
        assert_eq!(
            by_id["g-li"].white_player_name.as_deref(),
            Some("Klaas de Vries")
        );
    }

    #[test]
    fn renaming_a_player_keeps_the_recorded_game_name_and_links_the_player() {
        let conn = open_test_db();
        let player = players::create(&conn, "K. de Vries", None).expect("player");
        let mut game_input = input(GAME);
        game_input.white_id = Some(player.id.clone());
        game_input.white_name = Some("K. de Vries".into());
        let game = create_game(&conn, None, &game_input).expect("game");

        players::update(&conn, &player.id, Some("Klaas de Vries"), None).expect("rename");

        let found = query(
            &conn,
            &GameQueryInput {
                game_ids: Some(vec![game.id.clone()]),
                limit: Some(10),
                offset: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        let row = &found.items[0];
        assert_eq!(
            row.white_name.as_deref(),
            Some("K. de Vries"),
            "the original PGN name is preserved"
        );
        assert_eq!(
            row.white_player_name.as_deref(),
            Some("Klaas de Vries"),
            "the linked player's canonical name stays available for online labels"
        );
    }

    #[test]
    fn changing_a_participant_name_reassociates_the_player() {
        let conn = open_test_db();
        let old = players::create(&conn, "Old Name", None).unwrap();
        let mut game_input = input(GAME);
        game_input.white_id = Some(old.id.clone());
        game_input.white_name = Some("Old Name".into());
        let game = create_game(&conn, None, &game_input).unwrap();

        // An existing person is resolved by the new name.
        let existing = players::create(&conn, "Existing Person", None).unwrap();
        let mut patch = update_input(&game.id);
        patch.white_name = Some(Some("Existing Person".into()));
        update_game(&conn, &patch).unwrap();
        let participant = crate::db::participants::get(&conn, &game.id, "white")
            .unwrap()
            .unwrap();
        assert_eq!(participant.player_id.as_deref(), Some(existing.id.as_str()));
        assert_eq!(participant.original_name, "Existing Person");
        assert!(players::get(&conn, &old.id).is_err(), "the old player is pruned");

        // A new name creates the person.
        let mut patch = update_input(&game.id);
        patch.white_name = Some(Some("Brand New".into()));
        update_game(&conn, &patch).unwrap();
        let created = players::find_by_norm(&conn, "brand new").unwrap().unwrap();
        let participant = crate::db::participants::get(&conn, &game.id, "white")
            .unwrap()
            .unwrap();
        assert_eq!(participant.player_id.as_deref(), Some(created.id.as_str()));
        let mirror: Option<String> = conn
            .query_row("SELECT white_id FROM games WHERE id = ?1", params![game.id], |r| r.get(0))
            .unwrap();
        assert_eq!(mirror.as_deref(), Some(created.id.as_str()));
    }

    #[test]
    fn player_filters_use_participants_and_never_online_usernames() {
        let conn = open_test_db();
        let klaas = players::create(&conn, "Klaas de Vries", None).expect("klaas");
        let other = players::create(&conn, "Someone Else", None).expect("other");
        conn.execute(
            "INSERT INTO online_accounts
               (player_id, platform, username, username_norm, enabled, created_at, modified_at)
             VALUES (?1, 'lichess', 'chess_master', 'chess_master', 1, 1, 1)",
            params![klaas.id],
        )
        .unwrap();
        let mut game_input = input(GAME);
        // The participant name is the online username, the person is Klaas.
        game_input.white_id = Some(klaas.id.clone());
        game_input.white_name = Some("chess_master".into());
        let game = create_game(&conn, None, &game_input).expect("game");

        let query = |player_id: &str| {
            query(
                &conn,
                &GameQueryInput {
                    player_id: Some(player_id.into()),
                    limit: Some(50),
                    offset: Some(0),
                    ..Default::default()
                },
            )
            .unwrap()
        };
        assert_eq!(query(&klaas.id).items.len(), 1, "the person owns the game");
        assert_eq!(query(&other.id).items.len(), 0, "no other player matches");

        // Online usernames are not player suggestions.
        let suggestions = players::query(
            &conn,
            &crate::db::types::PlayerQueryInput {
                search: Some("chess_master".into()),
                limit: None,
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(suggestions.total, 0);
        let by_person = players::query(
            &conn,
            &crate::db::types::PlayerQueryInput {
                search: Some("Klaas".into()),
                limit: None,
                offset: None,
            },
        )
        .unwrap();
        assert_eq!(by_person.total, 1);
        assert_eq!(by_person.items[0].stats.total_games, 1);
        assert_eq!(game.white_id.as_deref(), Some(klaas.id.as_str()));
    }

    #[test]
    fn import_skips_duplicates_and_can_import_anyway() {
        let conn = open_test_db();
        let games = vec![input(GAME)];
        let first = import_games(&conn, None, &games, &ImportOptions::default()).expect("first");
        assert_eq!(first.imported_games, 1);
        let again = import_games(&conn, None, &games, &ImportOptions::default()).expect("again");
        assert_eq!(again.imported_games, 0);
        assert_eq!(again.duplicate_games, 1);
        assert_eq!(
            again.players_reused, 0,
            "skipped games create/reuse no players"
        );
        // A different game between the same players is NOT a duplicate.
        let other = vec![input(
            "[White \"Alpha\"]\n[Black \"Beta\"]\n[Result \"0-1\"]\n\n1. d4 d5 0-1",
        )];
        let third = import_games(&conn, None, &other, &ImportOptions::default()).expect("other");
        assert_eq!(third.imported_games, 1, "same players, different moves");
        // Import-anyway: deliberate copy stored with a NULL hash.
        let anyway = import_games(
            &conn,
            None,
            &games,
            &ImportOptions {
                skip_duplicates: false,
                ..Default::default()
            },
        )
        .expect("anyway");
        assert_eq!(anyway.imported_games, 1);
        assert_eq!(anyway.duplicate_games, 0);
        let copied = get_game(&conn, &anyway.imported_ids[0]).expect("copy");
        assert!(
            copied.content_hash.is_none(),
            "deliberate copies never collide"
        );
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
            .expect("n");
        assert_eq!(count, 3);
    }

    #[test]
    fn a_failed_game_leaves_no_participants_and_keeps_neighbours() {
        let conn = open_test_db();
        let games = vec![
      input("[White \"First Player\"]\n[Black \"Second Player\"]\n[Result \"1-0\"]\n\n1. e4 1-0"),
      // Invalid result: fails validation after participant resolution.
      input("[White \"Ghost Player\"]\n[Black \"Victim Player\"]\n[Result \"2-0\"]\n\n1. e4 2-0"),
      input("[White \"Third Player\"]\n[Black \"Fourth Player\"]\n[Result \"*\"]\n\n1. d4 *"),
    ];
        let report = import_games(&conn, None, &games, &ImportOptions::default()).expect("import");
        assert_eq!(report.imported_games, 2);
        assert_eq!(report.failed_games, 1);
        assert_eq!(report.errors[0].index, 1);
        assert!(
            report.errors[0].error.contains("invalid result"),
            "{}",
            report.errors[0].error
        );
        let participants: i64 = conn
            .query_row("SELECT COUNT(*) FROM game_participants", [], |r| r.get(0))
            .expect("participants");
        assert_eq!(participants, 4, "two participants for each committed game");
        let ghosts: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM game_participants WHERE original_name LIKE '%Ghost%'",
                [],
                |r| r.get(0),
            )
            .expect("ghost");
        assert_eq!(ghosts, 0, "the failed game left nothing behind");
        let people: i64 = conn
            .query_row("SELECT COUNT(*) FROM players", [], |r| r.get(0))
            .expect("players");
        assert_eq!(people, 4, "each side of the two imported games became a person");
    }

    #[test]
    fn import_preserves_eco_opening_and_start_fen() {
        let conn = open_test_db();
        let pgn = "[Event \"Fischer\"]\n[White \"Bobby Fischer\"]\n[Black \"Boris Spassky\"]\n\
               [Result \"1-0\"]\n[ECO \"B90\"]\n[Opening \"Sicilian, Najdorf\"]\n\
               [FEN \"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2\"]\n\
               [SetUp \"1\"]\n\n2. Nf3 Nc6 1-0";
        let report =
            import_games(&conn, None, &[input(pgn)], &ImportOptions::default()).expect("import");
        assert_eq!(report.imported_games, 1);
        let game = get_game(&conn, &report.imported_ids[0]).expect("game");
        assert_eq!(game.eco.as_deref(), Some("B90"));
        assert_eq!(game.opening.as_deref(), Some("Sicilian, Najdorf"));
        assert!(
            game.pgn.contains("[FEN"),
            "starting position preserved in the PGN text"
        );
    }

    #[test]
    fn import_commits_durably_on_a_wal_file_database() {
        // Regression: the import batch must be visible to OTHER connections
        // (the E2E harness reads via Python sqlite3) — not only to the app's
        // own connection. In-memory tests can't catch a lost COMMIT.
        let path = temp_wal_db("import-wal");
        {
            let conn = open_wal_db(&path);
            let report = import_games(&conn, None, &[input(GAME)], &ImportOptions::default())
                .expect("import");
            assert_eq!(report.imported_games, 1);
            let n: i64 = conn
                .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
                .expect("same");
            assert_eq!(n, 1, "same connection sees the game");
            drop(conn);
        }
        {
            // Fresh connection — what an external reader sees after the app's
            // transaction closed.
            let conn = open_wal_db(&path);
            let n: i64 = conn
                .query_row("SELECT COUNT(*) FROM games", [], |r| r.get(0))
                .expect("other");
            assert_eq!(n, 1, "other connection sees the committed game");
            let p: i64 = conn
                .query_row("SELECT COUNT(*) FROM game_participants", [], |r| r.get(0))
                .expect("participants");
            assert_eq!(p, 2, "participants committed with the game");
            cleanup_wal_db(&path);
        }
    }

    #[test]
    fn deleting_collection_keeps_its_games() {
        let conn = open_test_db();
        let collection = create_collection(&conn, "Temp", None, None).expect("collection");
        let game_id = create_game(&conn, Some(&collection.id), &input(GAME))
            .expect("game")
            .id;
        assert!(
            delete_collection(&conn, &collection.id).is_err(),
            "non-empty collection"
        );
        conn.execute(
            "UPDATE games SET collection_id = NULL WHERE id = ?1",
            params![game_id],
        )
        .unwrap();
        delete_collection(&conn, &collection.id).expect("delete");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 1, "collections organize games; they do not own them");
        let legacy: Option<String> = conn
            .query_row("SELECT collection_id FROM games", [], |row| row.get(0))
            .expect("game");
        assert_eq!(legacy, None);
    }

    #[test]
    fn collection_folder_moves_and_restricts() {
        let conn = open_test_db();
        let folder = crate::db::folders::create(&conn, "Tournaments", None, None).expect("folder");
        let collection =
            create_collection(&conn, "Kasparov", Some(&folder.id), None).expect("collection");
        let moved = move_collection(&conn, &collection.id, None).expect("move");
        assert_eq!(moved.folder_id, None);
        assert!(
            crate::db::folders::delete(&conn, &folder.id, None).is_ok(),
            "folder now empty"
        );
        let back =
            move_collection(&conn, &collection.id, Some(&folder.id)).expect_err("folder gone");
        assert!(back.contains("not found"), "unexpected: {back}");
    }

    // ------------------------------------------------------------- query

    /// A PGN without a Date header, for seeding an undated game.
    const BARE: &str = "[Result \"*\"]\n\n1. e4 *";

    fn seed(
        conn: &Connection,
        collection: Option<&str>,
        white: Option<&str>,
        black: Option<&str>,
        white_name: &str,
        black_name: &str,
        result: &str,
        date: Option<&str>,
    ) -> Game {
        let mut g = input(if date.is_some() { GAME } else { BARE });
        g.white_id = white.map(str::to_string);
        g.black_id = black.map(str::to_string);
        g.white_name = Some(white_name.into());
        g.black_name = Some(black_name.into());
        g.result = Some(result.into());
        g.date = date.map(str::to_string);
        create_game(conn, collection, &g).expect("seed game")
    }

    /// Five games over three players with folders/collections for filter
    /// tests: Alice 3 games (2W 1L as white/black mix), Bob 3, Carol 2.
    fn seed_query_fixture() -> (Connection, Vec<Game>) {
        let conn = open_test_db();
        let alice = players::create(&conn, "Alice", None).expect("alice");
        let bob = players::create(&conn, "Bob", None).expect("bob");
        let carol = players::create(&conn, "Carol", None).expect("carol");

        let tournaments = crate::db::folders::create(&conn, "Tournaments", None, None).expect("t");
        let classical =
            crate::db::folders::create(&conn, "Classical", Some(&tournaments.id), None).expect("c");
        let online = crate::db::folders::create(&conn, "Online", None, None).expect("o");
        let in_classical =
            create_collection(&conn, "Kasparov", Some(&classical.id), None).expect("col");
        let in_online = create_collection(&conn, "Lichess", Some(&online.id), None).expect("col");
        let top = create_collection(&conn, "Notebook", None, None).expect("col");

        let games = vec![
            // 1: Alice beats Bob, in Classical (under Tournaments)
            seed(
                &conn,
                Some(&in_classical.id),
                Some(&alice.id),
                Some(&bob.id),
                "Alice",
                "Bob",
                "1-0",
                Some("2024.03.15"),
            ),
            // 2: Bob beats Alice, same collection
            seed(
                &conn,
                Some(&in_classical.id),
                Some(&bob.id),
                Some(&alice.id),
                "Bob",
                "Alice",
                "0-1",
                Some("2024.06.01"),
            ),
            // 3: draw, year-only date, Online folder
            seed(
                &conn,
                Some(&in_online.id),
                Some(&alice.id),
                Some(&carol.id),
                "Alice",
                "Carol",
                "1/2-1/2",
                Some("2024"),
            ),
            // 4: unfinished, undated, unfiled (no collection)
            seed(
                &conn,
                None,
                Some(&bob.id),
                Some(&carol.id),
                "Bob",
                "Carol",
                "*",
                None,
            ),
            // 5: Carol beats Alice, top-level collection (no folder)
            seed(
                &conn,
                Some(&top.id),
                Some(&carol.id),
                Some(&alice.id),
                "Carol",
                "Alice",
                "1-0",
                Some("2025.01.10"),
            ),
        ];
        (conn, games)
    }

    fn query_ids(result: GameQueryResult) -> Vec<String> {
        result.items.into_iter().map(|g| g.id).collect()
    }

    #[test]
    fn game_sources_are_distinct_sorted_and_filterable() {
        let (conn, games) = seed_query_fixture();
        conn.execute(
            "UPDATE games SET source = 'Zeta.pgn' WHERE id = ?1",
            params![games[0].id],
        )
        .expect("source 1");
        conn.execute(
            "UPDATE games SET source = 'alpha.pgn' WHERE id = ?1",
            params![games[1].id],
        )
        .expect("source 2");
        conn.execute(
            "UPDATE games SET source = 'alpha.pgn' WHERE id = ?1",
            params![games[2].id],
        )
        .expect("source 3");
        conn.execute(
            "UPDATE games SET source = '  ' WHERE id = ?1",
            params![games[3].id],
        )
        .expect("blank source");

        assert_eq!(
            list_sources(&conn).expect("sources"),
            vec!["alpha.pgn", "Zeta.pgn"]
        );
        let counts = list_source_counts(&conn).expect("source counts");
        assert_eq!(counts.len(), 2);
        assert_eq!(counts[0].source, "alpha.pgn");
        assert_eq!(counts[0].game_count, 2);
        assert_eq!(counts[1].source, "Zeta.pgn");
        assert_eq!(counts[1].game_count, 1);
        let filtered = query(
            &conn,
            &GameQueryInput {
                source: Some("alpha.pgn".into()),
                ..Default::default()
            },
        )
        .expect("source query");
        assert_eq!(filtered.total, 2);
        let ids = query_ids(filtered);
        assert!(ids.contains(&games[1].id) && ids.contains(&games[2].id));
        let blank = query(
            &conn,
            &GameQueryInput {
                source: Some("  ".into()),
                ..Default::default()
            },
        )
        .expect("blank source is ignored");
        assert_eq!(
            blank.total, 5,
            "empty source filter does not constrain the query"
        );
    }

    #[test]
    fn game_query_filters_by_reached_position() {
        let conn = open_test_db();
        let e4_e5 = create_game(&conn, None, &input("1. e4 e5 2. Nf3 *"))
            .expect("e4 e5")
            .id;
        let e4_c5 = create_game(&conn, None, &input("1. e4 c5 2. Nf3 *"))
            .expect("e4 c5")
            .id;
        let d4_d5 = create_game(&conn, None, &input("1. d4 d5 2. c4 *"))
            .expect("d4 d5")
            .id;

        const INITIAL: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
        const AFTER_E4: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
        const AFTER_E4_E5: &str = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
        const AFTER_D4: &str = "rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1";
        let at = |fen: &str, limit: Option<i64>, offset: Option<i64>| {
            query(
                &conn,
                &GameQueryInput {
                    position_fen: Some(fen.into()),
                    limit,
                    offset,
                    ..GameQueryInput::default()
                },
            )
        };

        let initial = at(INITIAL, Some(50), Some(0)).expect("initial position");
        assert_eq!(initial.total, 3, "every mainline starts at the initial position");

        let after_e4 = at(AFTER_E4, Some(50), Some(0)).expect("after e4");
        let mut e4_ids: Vec<&str> = after_e4.items.iter().map(|row| row.id.as_str()).collect();
        e4_ids.sort_unstable();
        let mut expected = [e4_e5.as_str(), e4_c5.as_str()];
        expected.sort_unstable();
        assert_eq!(e4_ids, expected);
        assert_eq!(after_e4.total, 2);

        let after_e4_e5 = at(AFTER_E4_E5, Some(50), Some(0)).expect("after e4 e5");
        assert_eq!(after_e4_e5.total, 1);
        assert_eq!(after_e4_e5.items[0].id, e4_e5);

        let after_d4 = at(AFTER_D4, Some(50), Some(0)).expect("after d4");
        assert_eq!(after_d4.total, 1);
        assert_eq!(after_d4.items[0].id, d4_d5);

        // The position filter paginates and counts after matching, not before.
        let first = at(AFTER_E4, Some(1), Some(0)).expect("first page");
        let second = at(AFTER_E4, Some(1), Some(1)).expect("second page");
        assert_eq!(first.total, 2);
        assert_eq!(second.total, 2);
        assert_eq!(first.items.len(), 1);
        assert_eq!(second.items.len(), 1);
        assert_ne!(first.items[0].id, second.items[0].id);

        // No mainline reaches a move that was never played.
        let unreachable = at(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1",
            None,
            None,
        )
        .expect("different side to move");
        assert_eq!(unreachable.total, 0);

        // An empty folder selection intersects with the position filter and
        // still matches nothing.
        let match_none = query(
            &conn,
            &GameQueryInput {
                position_fen: Some(AFTER_E4.into()),
                match_none: Some(true),
                ..GameQueryInput::default()
            },
        )
        .expect("position with match-none");
        assert_eq!(match_none.total, 0);
        assert!(match_none.items.is_empty());

        assert!(
            at("not a fen", None, None).is_err(),
            "an invalid position filter is rejected"
        );
    }

    #[test]
    fn game_query_sorts_and_paginates_with_total() {
        let (conn, games) = seed_query_fixture();
        let all = query(&conn, &GameQueryInput::default()).expect("all");
        assert_eq!(all.total, 5);
        assert_eq!(all.items.len(), 5);
        // date desc default: 2025 (Notebook) first, then 2024.06, 2024.03,
        // 2024 (year-only), NULL last.
        let dates: Vec<Option<&str>> = all.items.iter().map(|g| g.date.as_deref()).collect();
        assert_eq!(dates[0], Some("2025.01.10"));
        assert_eq!(dates[1], Some("2024.06.01"));
        assert_eq!(dates[3], Some("2024"));
        assert_eq!(dates[4], None, "NULL date sorts last");

        let page1 = query(
            &conn,
            &GameQueryInput {
                limit: Some(2),
                offset: Some(0),
                ..Default::default()
            },
        )
        .expect("page1");
        assert_eq!(page1.total, 5);
        assert_eq!(page1.items.len(), 2);
        let page2 = query(
            &conn,
            &GameQueryInput {
                limit: Some(2),
                offset: Some(2),
                ..Default::default()
            },
        )
        .expect("page2");
        assert_eq!(page2.items.len(), 2);
        let page3 = query(
            &conn,
            &GameQueryInput {
                limit: Some(2),
                offset: Some(4),
                ..Default::default()
            },
        )
        .expect("page3");
        assert_eq!(page3.items.len(), 1);
        let mut seen: Vec<String> = Vec::new();
        for page in [&page1, &page2, &page3] {
            for g in &page.items {
                assert!(!seen.contains(&g.id), "pages must not overlap");
                seen.push(g.id.clone());
            }
        }
        assert_eq!(seen.len(), 5);

        let asc = query(
            &conn,
            &GameQueryInput {
                sort: Some("date".into()),
                direction: Some("asc".into()),
                ..Default::default()
            },
        )
        .expect("asc");
        assert_eq!(
            asc.items[0].date.as_deref(),
            Some("2024"),
            "year-only first"
        );

        let white = query(
            &conn,
            &GameQueryInput {
                sort: Some("white".into()),
                direction: Some("asc".into()),
                ..Default::default()
            },
        )
        .expect("white");
        let names: Vec<&str> = white
            .items
            .iter()
            .map(|g| g.white_name.as_deref().unwrap())
            .collect();
        let mut sorted = names.to_vec();
        sorted.sort_by(|a, b| a.to_lowercase().cmp(&b.to_lowercase()));
        assert_eq!(names, sorted.as_slice());

        let bad = query(
            &conn,
            &GameQueryInput {
                sort: Some("pgn".into()),
                ..Default::default()
            },
        )
        .expect_err("bad sort");
        assert!(bad.contains("unsupported sort field"), "{bad}");
        let bad_dir = query(
            &conn,
            &GameQueryInput {
                direction: Some("sideways".into()),
                ..Default::default()
            },
        )
        .expect_err("bad direction");
        assert!(bad_dir.contains("unsupported sort direction"), "{bad_dir}");

        // Row shape: metadata fields populated, no PGN (the GameQueryRow type
        // has no pgn field — pages stay small no matter the movetext length).
        let newest = &all.items[0];
        assert_eq!(newest.collection_name.as_deref(), Some("Notebook"));
        assert_eq!(newest.folder_name, None, "top-level collection");
        let in_classical = all
            .items
            .iter()
            .find(|g| g.collection_name.as_deref() == Some("Kasparov"))
            .expect("Kasparov row");
        assert_eq!(in_classical.folder_name.as_deref(), Some("Classical"));
        assert_eq!(in_classical.eco, None);
        let _ = games;
    }

    #[test]
    fn game_query_player_color_opponent_and_result_filters() {
        let (conn, games) = seed_query_fixture();
        let alice = players::find_by_norm(&conn, "alice")
            .expect("a")
            .expect("row");
        let bob = players::find_by_norm(&conn, "bob")
            .expect("b")
            .expect("row");

        // Alice as white: games 1 and 3.
        let as_white = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                color: Some("white".into()),
                ..Default::default()
            },
        )
        .expect("white");
        assert_eq!(as_white.total, 2);

        // Alice as black: games 2 and 5.
        let as_black = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                color: Some("black".into()),
                ..Default::default()
            },
        )
        .expect("black");
        assert_eq!(as_black.total, 2);

        // Either side: all 4 Alice games.
        let either = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                ..Default::default()
            },
        )
        .expect("either");
        assert_eq!(either.total, 4);

        // Color without a player is rejected.
        let no_player = query(
            &conn,
            &GameQueryInput {
                color: Some("white".into()),
                ..Default::default()
            },
        )
        .expect_err("color alone");
        assert!(no_player.contains("requires a player"), "{no_player}");
        let bad_color = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                color: Some("green".into()),
                ..Default::default()
            },
        )
        .expect_err("bad color");
        assert!(bad_color.contains("unsupported color"), "{bad_color}");

        // Alice white vs Bob: game 1 only.
        let duel = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                color: Some("white".into()),
                opponent_player_id: Some(bob.id.clone()),
                ..Default::default()
            },
        )
        .expect("duel");
        assert_eq!(duel.total, 1);
        assert_eq!(duel.items[0].id, games[0].id);

        // Perspective results: Alice wins = game 1 (white 1-0) and game 2
        // (black 0-1 — black wins); Alice losses = game 5 only (black, white
        // won 1-0). Game 3 is her draw; game 4 doesn't involve her.
        let wins = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                result: Some("win".into()),
                ..Default::default()
            },
        )
        .expect("wins");
        assert_eq!(wins.total, 2, "games 1 and 2");
        let mut win_ids = query_ids(wins);
        win_ids.sort();
        let mut expected = vec![games[0].id.clone(), games[1].id.clone()];
        expected.sort();
        assert_eq!(win_ids, expected);
        let losses = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                result: Some("loss".into()),
                ..Default::default()
            },
        )
        .expect("losses");
        assert_eq!(losses.total, 1, "game 5 only");
        assert_eq!(losses.items[0].id, games[4].id);

        // Draw/unknown need the player for membership, but match on the token.
        let draws = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                result: Some("draw".into()),
                ..Default::default()
            },
        )
        .expect("draws");
        assert_eq!(draws.total, 1);
        assert_eq!(draws.items[0].id, games[2].id);

        // Absolute result needs no player.
        let absolutes = query(
            &conn,
            &GameQueryInput {
                result: Some("1-0".into()),
                ..Default::default()
            },
        )
        .expect("1-0");
        assert_eq!(absolutes.total, 2, "games 1 and 5");

        // Perspective without player, and unknown tokens, are rejected.
        let win_no_player = query(
            &conn,
            &GameQueryInput {
                result: Some("win".into()),
                ..Default::default()
            },
        )
        .expect_err("win needs player");
        assert!(
            win_no_player.contains("requires a player"),
            "{win_no_player}"
        );
        let bogus = query(
            &conn,
            &GameQueryInput {
                result: Some("2-0".into()),
                ..Default::default()
            },
        )
        .expect_err("bogus");
        assert!(bogus.contains("unsupported result filter"), "{bogus}");
    }

    #[test]
    fn game_query_date_bounds_intersect_possible_ranges() {
        let (conn, games) = seed_query_fixture();

        // Full year 2024: games 1, 2, 3 (year-only matches) — and the undated
        // game passes because include_undated defaults to true.
        let year = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2024-01-01".into()),
                date_to: Some("2024-12-31".into()),
                ..Default::default()
            },
        )
        .expect("year");
        assert_eq!(year.total, 4, "3 dated + undated kept by default");

        // Same bounds but undated games hidden entirely.
        let dated_only = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2024-01-01".into()),
                date_to: Some("2024-12-31".into()),
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("dated only");
        assert_eq!(dated_only.total, 3);

        // include_undated=false without bounds still hides undated games.
        let no_undated = query(
            &conn,
            &GameQueryInput {
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("no undated");
        assert_eq!(no_undated.total, 4, "games 1,2,3,5");

        // Partial "YYYY" bound widens to the whole year; with no upper bound
        // this means "on or after 2024", so the 2025 game matches too — and
        // the undated game passes by default.
        let partial = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2024".into()),
                ..Default::default()
            },
        )
        .expect("partial");
        assert_eq!(partial.total, 5, "3×2024 + 2025 + undated default");

        // Same lower bound, but undated hidden and an upper bound caps it.
        let capped = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2024".into()),
                date_to: Some("2024-12-31".into()),
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("capped");
        assert_eq!(capped.total, 3);

        // Only 2025.
        let y2025 = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2025-01-01".into()),
                date_to: Some("2025-12-31".into()),
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("2025");
        assert_eq!(y2025.total, 1);
        assert_eq!(y2025.items[0].id, games[4].id);

        // Inclusive endpoints: 2024.03.15 itself matches from=that day, and
        // the year-only "2024" game also matches — its possible range
        // (20240000–20249999) intersects the single day.
        let edge = query(
            &conn,
            &GameQueryInput {
                date_from: Some("2024-03-15".into()),
                date_to: Some("2024-03-15".into()),
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("edge");
        assert_eq!(edge.total, 2);

        let bad = query(
            &conn,
            &GameQueryInput {
                date_from: Some("03/15/2024".into()),
                ..Default::default()
            },
        )
        .expect_err("bad format");
        assert!(bad.contains("invalid date bound"), "{bad}");
        let bad_year = query(
            &conn,
            &GameQueryInput {
                date_from: Some("10000".into()),
                ..Default::default()
            },
        )
        .expect_err("year > 9999");
        assert!(bad_year.contains("invalid date bound"), "{bad_year}");
        let bad_month = query(
            &conn,
            &GameQueryInput {
                date_to: Some("2024-13".into()),
                ..Default::default()
            },
        )
        .expect_err("month 13");
        assert!(bad_month.contains("month out of range"), "{bad_month}");
    }

    #[test]
    fn game_query_location_and_search_filters() {
        let (conn, games) = seed_query_fixture();
        let tournaments = {
            let mut stmt = conn
                .prepare("SELECT id FROM folders WHERE name = 'Tournaments'")
                .expect("stmt");
            let id: String = stmt.query_row([], |r| r.get(0)).expect("id");
            id
        };
        let classical = {
            let mut stmt = conn
                .prepare("SELECT id FROM folders WHERE name = 'Classical'")
                .expect("stmt");
            let id: String = stmt.query_row([], |r| r.get(0)).expect("id");
            id
        };
        let online = {
            let mut stmt = conn
                .prepare("SELECT id FROM folders WHERE name = 'Online'")
                .expect("stmt");
            let id: String = stmt.query_row([], |r| r.get(0)).expect("id");
            id
        };

        // Folder subtree: Tournaments includes Classical's collection.
        let subtree = query(
            &conn,
            &GameQueryInput {
                folder_id: Some(tournaments.clone()),
                ..Default::default()
            },
        )
        .expect("subtree");
        assert_eq!(subtree.total, 2, "games 1 and 2 under Classical");

        // Direct folder (no children): still works and only matches its own.
        let classical_only = query(
            &conn,
            &GameQueryInput {
                folder_id: Some(classical),
                ..Default::default()
            },
        )
        .expect("classical");
        assert_eq!(classical_only.total, 2);

        let online_only = query(
            &conn,
            &GameQueryInput {
                folder_id: Some(online),
                ..Default::default()
            },
        )
        .expect("online");
        assert_eq!(online_only.total, 1, "game 3");

        // Unknown folder id: CTE yields the id but nothing matches.
        let missing = query(
            &conn,
            &GameQueryInput {
                folder_id: Some("nope".into()),
                ..Default::default()
            },
        )
        .expect("missing folder");
        assert_eq!(missing.total, 0);

        // Unfiled: game 4 only.
        let unfiled = query(
            &conn,
            &GameQueryInput {
                unfiled: Some(true),
                ..Default::default()
            },
        )
        .expect("unfiled");
        assert_eq!(unfiled.total, 1);
        assert_eq!(unfiled.items[0].id, games[3].id);

        // Top-level: collection with no folder (Notebook) → game 5.
        let top = query(
            &conn,
            &GameQueryInput {
                top_level: Some(true),
                ..Default::default()
            },
        )
        .expect("top");
        assert_eq!(top.total, 1);
        assert_eq!(top.items[0].id, games[4].id);

        // Search over denormalized names, case/whitespace tolerant input.
        let search = query(
            &conn,
            &GameQueryInput {
                search: Some("  ALICE ".into()),
                ..Default::default()
            },
        )
        .expect("search");
        assert_eq!(search.total, 4, "every game Alice played in");

        // Search matches the linked player's norm even when the denormalized
        // name differs (game 1 stores "Alice" — use a norm-only hit).
        let bob_hit = query(
            &conn,
            &GameQueryInput {
                search: Some("bob".into()),
                ..Default::default()
            },
        )
        .expect("bob");
        assert_eq!(bob_hit.total, 3);

        // LIKE metacharacters in input are literal.
        let literal = query(
            &conn,
            &GameQueryInput {
                search: Some("%".into()),
                ..Default::default()
            },
        )
        .expect("percent");
        assert_eq!(literal.total, 0);

        // Combined: Alice white + folder subtree + date range.
        let alice = players::find_by_norm(&conn, "alice")
            .expect("a")
            .expect("row");
        let combined = query(
            &conn,
            &GameQueryInput {
                player_id: Some(alice.id.clone()),
                color: Some("white".into()),
                folder_id: Some(tournaments),
                date_from: Some("2024-01-01".into()),
                date_to: Some("2024-12-31".into()),
                include_undated: Some(false),
                ..Default::default()
            },
        )
        .expect("combined");
        assert_eq!(combined.total, 1, "game 1 only");
        assert_eq!(combined.items[0].id, games[0].id);
    }
}

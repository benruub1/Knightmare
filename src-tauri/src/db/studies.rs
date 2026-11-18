// Studies: one study owns an ordered list of independent starting positions,
// each with its own complete move tree. This is deliberately not the lila
// chapter model: the normal case is a single starting position, and the move
// tree itself is the navigation mechanism.
//
// A study position may optionally reference a saved `positions` row. The
// reference records provenance/reuse only: FEN and tree PGN are snapshotted
// into the study row, so editing a study never mutates a shared saved
// position, and deleting either side cannot destroy the other's content.

use rusqlite::{params, Connection, OptionalExtension};

use super::types::{
    Study, StudyCreateInput, StudyPosition, StudyPositionCreateInput, StudyPositionUpdateInput,
    StudyQueryInput, StudyUpdateInput, StudyWithPositions,
};
use super::{now_ms, validate_fen_structure, STUDY_TYPES};

pub const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn normalize_text(value: Option<String>) -> Option<String> {
    non_empty(value)
}

fn check_study_type(study_type: &str) -> Result<(), String> {
    if STUDY_TYPES.contains(&study_type) {
        Ok(())
    } else {
        Err(format!(
            "invalid study type '{study_type}' (expected one of {})",
            STUDY_TYPES.join(", ")
        ))
    }
}

fn check_fen(fen: &str) -> Result<(), String> {
    validate_fen_structure(fen)
}

fn row_to_study(row: &rusqlite::Row<'_>) -> rusqlite::Result<Study> {
    Ok(Study {
        id: row.get(0)?,
        title: row.get(1)?,
        description: row.get(2)?,
        study_type: row.get(3)?,
        folder_id: row.get(4)?,
        position_count: row.get(7)?,
        created_at: row.get(5)?,
        modified_at: row.get(6)?,
    })
}

fn row_to_position(row: &rusqlite::Row<'_>) -> rusqlite::Result<StudyPosition> {
    Ok(StudyPosition {
        id: row.get(0)?,
        study_id: row.get(1)?,
        saved_position_id: row.get(2)?,
        name: row.get(3)?,
        description: row.get(4)?,
        fen: row.get(5)?,
        tree_pgn: row.get(6)?,
        sort_order: row.get(7)?,
        created_at: row.get(8)?,
        modified_at: row.get(9)?,
    })
}

const STUDY_SELECT: &str =
    "SELECT s.id, s.title, s.description, s.type, s.folder_id, s.created_at, s.modified_at,
       (SELECT COUNT(*) FROM study_positions sp WHERE sp.study_id = s.id)";

const POSITION_SELECT: &str = "SELECT sp.id, sp.study_id, sp.saved_position_id, sp.name,
       sp.description, sp.fen, sp.tree_pgn, sp.sort_order, sp.created_at, sp.modified_at
       FROM study_positions sp";

pub fn get(conn: &Connection, id: &str) -> Result<Study, String> {
    conn.query_row(
        &format!("{STUDY_SELECT} FROM studies s WHERE s.id = ?1"),
        params![id],
        row_to_study,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("study not found: {id}"))
}

fn get_position(conn: &Connection, id: &str) -> Result<StudyPosition, String> {
    conn.query_row(
        &format!("{POSITION_SELECT} WHERE sp.id = ?1"),
        params![id],
        row_to_position,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("study position not found: {id}"))
}

/// Search/filter studies. Folder filters use the same recursive subtree
/// semantics as the game browser, so a parent folder includes nested folders.
pub fn query(conn: &Connection, input: &StudyQueryInput) -> Result<Vec<Study>, String> {
    let mut prefix = String::new();
    let mut sql = String::from("1 = 1");
    let mut values: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();

    if let Some(folder) = input
        .folder_id
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        prefix = "WITH RECURSIVE folder_tree(id) AS (
      SELECT ? UNION ALL
      SELECT f.id FROM folders f JOIN folder_tree t ON f.parent_id = t.id
    ) "
        .to_string();
        values.push(Box::new(folder.to_string()));
        sql.push_str(" AND s.folder_id IN (SELECT id FROM folder_tree)");
    }
    if input.unfiled {
        sql.push_str(" AND s.folder_id IS NULL");
    }
    if input.top_level {
        sql.push_str(" AND s.folder_id IN (SELECT id FROM folders WHERE parent_id IS NULL)");
    }
    if let Some(kind) = input
        .kind
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        check_study_type(kind)?;
        sql.push_str(" AND s.type = ?");
        values.push(Box::new(kind.to_string()));
    }
    if let Some(search) = input
        .search
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
    {
        let pattern = format!("%{}%", super::escape_like(search));
        sql.push_str(
            " AND (IFNULL(s.title, '') LIKE ? ESCAPE '\\'
          OR IFNULL(s.description, '') LIKE ? ESCAPE '\\')",
        );
        values.push(Box::new(pattern.clone()));
        values.push(Box::new(pattern));
    }

    let statement = format!(
        "{prefix}{STUDY_SELECT} FROM studies s WHERE {sql}
     ORDER BY s.modified_at DESC, s.title, s.id"
    );
    let mut stmt = conn.prepare(&statement).map_err(|e| e.to_string())?;
    let params: Vec<&dyn rusqlite::ToSql> = values.iter().map(|v| v.as_ref()).collect();
    let rows = stmt
        .query_map(params.as_slice(), row_to_study)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Study plus its positions in member order, with complete move trees.
pub fn get_with_positions(conn: &Connection, id: &str) -> Result<StudyWithPositions, String> {
    let study = get(conn, id)?;
    let mut stmt = conn
        .prepare(&format!(
            "{POSITION_SELECT} WHERE sp.study_id = ?1 ORDER BY sp.sort_order, sp.id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![id], row_to_position)
        .map_err(|e| e.to_string())?;
    let positions = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(StudyWithPositions { study, positions })
}

/// Create a study and its required initial starting position atomically, so
/// no chapter-creation step is ever exposed to the user.
pub fn create_with_position(
    conn: &Connection,
    input: &StudyCreateInput,
) -> Result<StudyWithPositions, String> {
    let title = input.title.trim();
    if title.is_empty() {
        return Err("study title cannot be empty".into());
    }
    let study_type = input.study_type.as_deref().unwrap_or("opening");
    check_study_type(study_type)?;
    if let Some(folder) = input.folder_id.as_deref().filter(|v| !v.is_empty()) {
        super::folders::get(conn, folder)?;
    }
    let fen = input
        .fen
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(START_FEN);
    check_fen(fen)?;
    let tree_pgn = normalize_text(input.tree_pgn.clone());
    let position_name = normalize_text(input.position_name.clone());
    let now = now_ms();

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start study transaction: {e}"))?;
    let id: String = tx
        .query_row(
            "INSERT INTO studies (title, description, type, folder_id, created_at, modified_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING id",
            params![
                title,
                normalize_text(input.description.clone()),
                study_type,
                input.folder_id.as_deref().filter(|v| !v.is_empty()),
                now
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO study_positions
       (study_id, saved_position_id, name, description, fen, tree_pgn,
        sort_order, created_at, modified_at)
     VALUES (?1, NULL, ?2, NULL, ?3, ?4, 0, ?5, ?5)",
        params![id, position_name, fen, tree_pgn, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit study creation: {e}"))?;
    get_with_positions(conn, &id)
}

pub fn update(conn: &Connection, input: &StudyUpdateInput) -> Result<Study, String> {
    let mut study = get(conn, &input.id)?;
    if let Some(title) = input.title.as_deref() {
        let title = title.trim();
        if title.is_empty() {
            return Err("study title cannot be empty".into());
        }
        study.title = title.to_string();
    }
    if let Some(description) = &input.description {
        study.description = normalize_text(description.clone());
    }
    if let Some(study_type) = input.study_type.as_deref() {
        check_study_type(study_type)?;
        study.study_type = study_type.to_string();
    }
    if let Some(folder) = &input.folder_id {
        if let Some(folder) = folder.as_deref().filter(|v| !v.is_empty()) {
            super::folders::get(conn, folder)?;
        }
        study.folder_id = folder.clone().filter(|v| !v.is_empty());
    }
    conn.execute(
        "UPDATE studies SET title = ?1, description = ?2, type = ?3, folder_id = ?4,
              modified_at = ?5 WHERE id = ?6",
        params![
            study.title,
            study.description,
            study.study_type,
            study.folder_id,
            now_ms(),
            input.id
        ],
    )
    .map_err(|e| e.to_string())?;
    get(conn, &input.id)
}

pub fn move_to(conn: &Connection, id: &str, folder_id: Option<&str>) -> Result<Study, String> {
    get(conn, id)?;
    let folder_id = folder_id.map(str::trim).filter(|v| !v.is_empty());
    if let Some(folder) = folder_id {
        super::folders::get(conn, folder)?;
    }
    conn.execute(
        "UPDATE studies SET folder_id = ?1, modified_at = ?2 WHERE id = ?3",
        params![folder_id, now_ms(), id],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

/// Deleting a study cascades its own positions but never the saved positions
/// they optionally reference.
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    get(conn, id)?;
    conn.execute("DELETE FROM studies WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn position_add(
    conn: &Connection,
    input: &StudyPositionCreateInput,
) -> Result<StudyPosition, String> {
    get(conn, &input.study_id)?;
    let saved = match input.saved_position_id.as_deref().filter(|v| !v.is_empty()) {
        Some(id) => Some(super::positions::get(conn, id)?),
        None => None,
    };
    let fen = input
        .fen
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
        .or_else(|| saved.as_ref().map(|p| p.fen.clone()))
        .unwrap_or_else(|| START_FEN.to_string());
    check_fen(&fen)?;
    let name =
        normalize_text(input.name.clone()).or_else(|| saved.as_ref().and_then(|p| p.name.clone()));
    let description = normalize_text(input.description.clone())
        .or_else(|| saved.as_ref().and_then(|p| p.description.clone()));
    let tree_pgn = normalize_text(input.tree_pgn.clone())
        .or_else(|| saved.as_ref().and_then(|p| p.tree_pgn.clone()));
    let now = now_ms();

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start position transaction: {e}"))?;
    let next: i64 = tx
        .query_row(
            "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM study_positions WHERE study_id = ?1",
            params![input.study_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let id: String = tx
        .query_row(
            "INSERT INTO study_positions
         (study_id, saved_position_id, name, description, fen, tree_pgn,
          sort_order, created_at, modified_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8) RETURNING id",
            params![
                input.study_id,
                input.saved_position_id.as_deref().filter(|v| !v.is_empty()),
                name,
                description,
                fen,
                tree_pgn,
                next,
                now
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    touch_study(&tx, &input.study_id, now)?;
    tx.commit()
        .map_err(|e| format!("cannot commit position add: {e}"))?;
    get_position(conn, &id)
}

pub fn position_update(
    conn: &Connection,
    input: &StudyPositionUpdateInput,
) -> Result<StudyPosition, String> {
    let mut position = get_position(conn, &input.id)?;
    if let Some(name) = &input.name {
        position.name = normalize_text(name.clone());
    }
    if let Some(description) = &input.description {
        position.description = normalize_text(description.clone());
    }
    if let Some(fen) = input.fen.as_deref() {
        let fen = fen.trim();
        check_fen(fen)?;
        position.fen = fen.to_string();
    }
    if let Some(tree) = &input.tree_pgn {
        position.tree_pgn = normalize_text(tree.clone());
    }
    let now = now_ms();
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start position update: {e}"))?;
    tx.execute(
        "UPDATE study_positions
       SET name = ?1, description = ?2, fen = ?3, tree_pgn = ?4, modified_at = ?5
     WHERE id = ?6",
        params![
            position.name,
            position.description,
            position.fen,
            position.tree_pgn,
            now,
            input.id
        ],
    )
    .map_err(|e| e.to_string())?;
    touch_study(&tx, &position.study_id, now)?;
    tx.commit()
        .map_err(|e| format!("cannot commit position update: {e}"))?;
    get_position(conn, &input.id)
}

/// Remove one study position. The optional saved-position row is untouched;
/// remaining positions are renumbered densely from zero.
pub fn position_remove(conn: &Connection, position_id: &str) -> Result<(), String> {
    let position = get_position(conn, position_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start position removal: {e}"))?;
    tx.execute(
        "DELETE FROM study_positions WHERE id = ?1",
        params![position_id],
    )
    .map_err(|e| e.to_string())?;
    renumber(&tx, &position.study_id)?;
    touch_study(&tx, &position.study_id, now_ms())?;
    tx.commit()
        .map_err(|e| format!("cannot commit position removal: {e}"))?;
    Ok(())
}

pub fn position_reorder(
    conn: &Connection,
    study_id: &str,
    position_id: &str,
    to_index: i64,
) -> Result<(), String> {
    get(conn, study_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start reorder: {e}"))?;
    let mut ids: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM study_positions WHERE study_id = ?1 ORDER BY sort_order, id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![study_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    let Some(from) = ids.iter().position(|id| id == position_id) else {
        return Err("position is not in this study".into());
    };
    ids.remove(from);
    let target = (to_index.max(0) as usize).min(ids.len());
    ids.insert(target, position_id.to_string());
    for (order, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE study_positions SET sort_order = ?1 WHERE id = ?2",
            params![order as i64, id],
        )
        .map_err(|e| e.to_string())?;
    }
    touch_study(&tx, study_id, now_ms())?;
    tx.commit()
        .map_err(|e| format!("cannot commit reorder: {e}"))?;
    Ok(())
}

fn renumber(tx: &rusqlite::Transaction<'_>, study_id: &str) -> Result<(), String> {
    let ids: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM study_positions WHERE study_id = ?1 ORDER BY sort_order, id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![study_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    for (order, id) in ids.iter().enumerate() {
        tx.execute(
            "UPDATE study_positions SET sort_order = ?1 WHERE id = ?2",
            params![order as i64, id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn touch_study(tx: &rusqlite::Transaction<'_>, study_id: &str, now: i64) -> Result<(), String> {
    tx.execute(
        "UPDATE studies SET modified_at = ?1 WHERE id = ?2",
        params![now, study_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, positions, Position};

    const MIDDLEGAME: &str = "r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4";
    const QUEEN_ENDGAME: &str = "8/8/8/8/8/5QK1/8/6k1 w - - 0 1";

    fn create(conn: &rusqlite::Connection, title: &str, kind: &str) -> StudyWithPositions {
        create_with_position(
            conn,
            &StudyCreateInput {
                title: title.into(),
                description: Some("description".into()),
                study_type: Some(kind.into()),
                folder_id: None,
                position_name: Some("Start".into()),
                fen: Some(START_FEN.into()),
                tree_pgn: None,
            },
        )
        .expect("study")
    }

    fn add_saved(conn: &rusqlite::Connection) -> Position {
        positions::create(
            conn,
            Some("Saved"),
            MIDDLEGAME,
            Some("shared"),
            None,
            None,
            Some("1. Bc4 *"),
        )
        .expect("position")
    }

    #[test]
    fn create_with_initial_position_and_custom_endgame_fen() {
        let conn = open_test_db();
        let opening = create(&conn, "Italian", "opening");
        assert_eq!(opening.study.title, "Italian");
        assert_eq!(opening.study.study_type, "opening");
        assert_eq!(opening.positions.len(), 1);
        assert_eq!(opening.positions[0].fen, START_FEN);
        assert_eq!(opening.positions[0].name.as_deref(), Some("Start"));

        let endgame = create_with_position(
            &conn,
            &StudyCreateInput {
                title: "Lucena".into(),
                description: None,
                study_type: Some("endgame".into()),
                folder_id: None,
                position_name: None,
                fen: Some(QUEEN_ENDGAME.into()),
                tree_pgn: None,
            },
        )
        .expect("endgame");
        assert_eq!(endgame.study.study_type, "endgame");
        assert_eq!(endgame.positions[0].fen, QUEEN_ENDGAME);
        assert_eq!(endgame.study.position_count, 1);
    }

    #[test]
    fn create_rejects_bad_input_without_partial_rows() {
        let conn = open_test_db();
        for input in [
            StudyCreateInput {
                title: "   ".into(),
                description: None,
                study_type: None,
                folder_id: None,
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
            StudyCreateInput {
                title: "Bad FEN".into(),
                description: None,
                study_type: None,
                folder_id: None,
                position_name: None,
                fen: Some("not a fen".into()),
                tree_pgn: None,
            },
            StudyCreateInput {
                title: "Bad type".into(),
                description: None,
                study_type: Some("novelty".into()),
                folder_id: None,
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
        ] {
            assert!(create_with_position(&conn, &input).is_err());
        }
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM studies", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0, "failed creation must not leave a study behind");
    }

    #[test]
    fn query_filters_search_kind_and_folder_subtree() {
        let conn = open_test_db();
        let parent = crate::db::folders::create(&conn, "Parent", None, None).expect("parent");
        let child =
            crate::db::folders::create(&conn, "Child", Some(&parent.id), None).expect("child");
        let a = create_with_position(
            &conn,
            &StudyCreateInput {
                title: "Sicilian".into(),
                description: Some("open game".into()),
                study_type: Some("opening".into()),
                folder_id: Some(child.id.clone()),
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("a");
        let _b = create_with_position(
            &conn,
            &StudyCreateInput {
                title: "Rook endgame".into(),
                description: None,
                study_type: Some("endgame".into()),
                folder_id: None,
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("b");

        let in_parent = query(
            &conn,
            &StudyQueryInput {
                folder_id: Some(parent.id.clone()),
                ..Default::default()
            },
        )
        .expect("query");
        assert_eq!(in_parent.len(), 1);
        assert_eq!(in_parent[0].id, a.study.id);

        let unfiled = query(
            &conn,
            &StudyQueryInput {
                unfiled: true,
                ..Default::default()
            },
        )
        .expect("unfiled");
        assert_eq!(unfiled.len(), 1);
        assert_eq!(unfiled[0].title, "Rook endgame");

        let openings = query(
            &conn,
            &StudyQueryInput {
                kind: Some("opening".into()),
                ..Default::default()
            },
        )
        .expect("kind");
        assert_eq!(openings.len(), 1);

        let search = query(
            &conn,
            &StudyQueryInput {
                search: Some("sicil".into()),
                ..Default::default()
            },
        )
        .expect("search");
        assert_eq!(search.len(), 1);
        assert_eq!(search[0].title, "Sicilian");
    }

    #[test]
    fn positions_are_ordered_reordered_and_removed() {
        let conn = open_test_db();
        let study = create(&conn, "Positions", "opening");
        let second = position_add(
            &conn,
            &StudyPositionCreateInput {
                study_id: study.study.id.clone(),
                saved_position_id: None,
                name: Some("Middle".into()),
                description: None,
                fen: Some(MIDDLEGAME.into()),
                tree_pgn: None,
            },
        )
        .expect("second");
        let third = position_add(
            &conn,
            &StudyPositionCreateInput {
                study_id: study.study.id.clone(),
                saved_position_id: None,
                name: None,
                description: None,
                fen: Some(QUEEN_ENDGAME.into()),
                tree_pgn: Some("1. Qf6 *".into()),
            },
        )
        .expect("third");
        let loaded = get_with_positions(&conn, &study.study.id).expect("loaded");
        assert_eq!(loaded.positions.len(), 3);
        assert_eq!(loaded.positions[2].id, third.id);
        assert_eq!(loaded.positions[2].tree_pgn.as_deref(), Some("1. Qf6 *"));

        position_reorder(&conn, &study.study.id, &third.id, 0).expect("reorder");
        let loaded = get_with_positions(&conn, &study.study.id).expect("reordered");
        let ids: Vec<&str> = loaded.positions.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            vec![
                third.id.as_str(),
                study.positions[0].id.as_str(),
                second.id.as_str()
            ]
        );

        position_remove(&conn, &second.id).expect("remove");
        let loaded = get_with_positions(&conn, &study.study.id).expect("after remove");
        assert_eq!(loaded.positions.len(), 2);
        let orders: Vec<i64> = loaded.positions.iter().map(|p| p.sort_order).collect();
        assert_eq!(orders, vec![0, 1], "orders stay dense after removal");
        assert!(get(&conn, &study.study.id).expect("study").position_count == 2);
    }

    #[test]
    fn saved_position_is_reused_as_a_snapshot_across_studies() {
        let conn = open_test_db();
        let saved = add_saved(&conn);
        let a = create(&conn, "A", "opening");
        let b = create(&conn, "B", "endgame");
        for study in [&a, &b] {
            position_add(
                &conn,
                &StudyPositionCreateInput {
                    study_id: study.study.id.clone(),
                    saved_position_id: Some(saved.id.clone()),
                    name: None,
                    description: None,
                    fen: None,
                    tree_pgn: None,
                },
            )
            .expect("reuse");
        }
        let saved_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM positions", [], |row| row.get(0))
            .expect("count");
        assert_eq!(
            saved_count, 1,
            "reuse must not duplicate the saved position"
        );
        let links: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM study_positions WHERE saved_position_id = ?1",
                params![saved.id],
                |row| row.get(0),
            )
            .expect("links");
        assert_eq!(links, 2);
        for study in [&a, &b] {
            let loaded = get_with_positions(&conn, &study.study.id).expect("loaded");
            let reused = loaded.positions.last().expect("reused");
            assert_eq!(reused.saved_position_id.as_deref(), Some(saved.id.as_str()));
            assert_eq!(reused.fen, MIDDLEGAME);
            assert_eq!(reused.tree_pgn.as_deref(), Some("1. Bc4 *"));
            assert_eq!(reused.description.as_deref(), Some("shared"));
        }
    }

    #[test]
    fn delete_and_unlink_preserve_the_other_side() {
        let conn = open_test_db();
        let saved = add_saved(&conn);
        let a = create(&conn, "A", "opening");
        let position = position_add(
            &conn,
            &StudyPositionCreateInput {
                study_id: a.study.id.clone(),
                saved_position_id: Some(saved.id.clone()),
                name: Some("Snapshot".into()),
                description: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("add");

        // Removing membership never deletes the reusable saved position.
        position_remove(&conn, &position.id).expect("remove membership");
        positions::get(&conn, &saved.id).expect("saved survives");
        assert!(
            get_with_positions(&conn, &a.study.id)
                .expect("study")
                .positions
                .len()
                == 1
        );

        // Deleting the saved position only clears the link; snapshot remains.
        let again = position_add(
            &conn,
            &StudyPositionCreateInput {
                study_id: a.study.id.clone(),
                saved_position_id: Some(saved.id.clone()),
                name: None,
                description: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("add again");
        positions::delete(&conn, &saved.id).expect("delete saved");
        let loaded = get_with_positions(&conn, &a.study.id).expect("loaded");
        let snapshot = loaded
            .positions
            .iter()
            .find(|p| p.id == again.id)
            .expect("snapshot");
        assert_eq!(snapshot.saved_position_id, None);
        assert_eq!(snapshot.fen, MIDDLEGAME);
    }

    #[test]
    fn delete_study_cascades_only_its_positions() {
        let conn = open_test_db();
        let saved = add_saved(&conn);
        let study = create(&conn, "Doomed", "opening");
        position_add(
            &conn,
            &StudyPositionCreateInput {
                study_id: study.study.id.clone(),
                saved_position_id: Some(saved.id.clone()),
                name: None,
                description: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("add");
        delete(&conn, &study.study.id).expect("delete study");
        let left: i64 = conn
            .query_row("SELECT COUNT(*) FROM study_positions", [], |row| row.get(0))
            .expect("count");
        assert_eq!(left, 0);
        positions::get(&conn, &saved.id).expect("saved position survives");
    }

    #[test]
    fn metadata_update_and_fen_validation() {
        let conn = open_test_db();
        let study = create(&conn, "Old", "opening");
        let folder = crate::db::folders::create(&conn, "Folder", None, None).expect("folder");
        let updated = update(
            &conn,
            &StudyUpdateInput {
                id: study.study.id.clone(),
                title: Some("New".into()),
                description: Some(Some("changed".into())),
                study_type: Some("endgame".into()),
                folder_id: Some(Some(folder.id.clone())),
            },
        )
        .expect("update");
        assert_eq!(updated.title, "New");
        assert_eq!(updated.description.as_deref(), Some("changed"));
        assert_eq!(updated.study_type, "endgame");
        assert_eq!(updated.folder_id.as_deref(), Some(folder.id.as_str()));

        let position = &study.positions[0];
        assert!(position_update(
            &conn,
            &StudyPositionUpdateInput {
                id: position.id.clone(),
                name: None,
                description: None,
                fen: Some("garbage".into()),
                tree_pgn: None,
            },
        )
        .is_err());
        let unchanged = get_with_positions(&conn, &study.study.id).expect("loaded");
        assert_eq!(unchanged.positions[0].fen, START_FEN);
    }
}

// Saved positions: a FEN start plus an optional solution tree stored as PGN
// (`tree_pgn`), which preserves variations, comments, NAGs, and %cal/%csl
// shape directives through the existing tree round-trip machinery. The
// side-to-move is a generated column derived from the FEN, so it can never
// drift out of sync.

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::types::{
    Position, PositionQueryInput, PositionQueryResult, PositionRow, PositionUpdateInput,
};
use super::{escape_like, now_ms, validate_fen_structure};

const POSITION_COLS: &str =
    "id, name, fen, description, difficulty, folder_id, tree_pgn, created_at, modified_at";

pub(super) fn row_to_position(row: &rusqlite::Row<'_>) -> rusqlite::Result<Position> {
    Ok(Position {
        id: row.get(0)?,
        name: row.get(1)?,
        fen: row.get(2)?,
        description: row.get(3)?,
        difficulty: row.get(4)?,
        folder_id: row.get(5)?,
        tree_pgn: row.get(6)?,
        created_at: row.get(7)?,
        modified_at: row.get(8)?,
    })
}

fn check_difficulty(difficulty: Option<i64>) -> Result<(), String> {
    if let Some(value) = difficulty {
        if !(1..=5).contains(&value) {
            return Err("difficulty must be between 1 and 5".into());
        }
    }
    Ok(())
}

pub fn get(conn: &Connection, id: &str) -> Result<Position, String> {
    conn.query_row(
        &format!("SELECT {POSITION_COLS} FROM positions WHERE id = ?1"),
        params![id],
        row_to_position,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("position not found: {id}"))
}

pub fn list(
    conn: &Connection,
    folder_id: Option<&str>,
    tag_id: Option<&str>,
    stm: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<Vec<Position>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {POSITION_COLS} FROM positions p
       WHERE (?1 IS NULL OR p.folder_id = ?1)
         AND (?2 IS NULL OR EXISTS (SELECT 1 FROM position_tags pt
                                    WHERE pt.position_id = p.id AND pt.tag_id = ?2))
         AND (?3 IS NULL OR p.stm = ?3)
       ORDER BY p.created_at DESC, p.id
       LIMIT ?4 OFFSET ?5"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![folder_id, tag_id, stm, limit, offset],
            row_to_position,
        )
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// WHERE clause + bound params for `query()`. Built twice (count + page)
/// so the total and the page can never disagree.
fn query_where(
    input: &PositionQueryInput,
) -> Result<(String, Vec<Box<dyn rusqlite::ToSql>>), String> {
    let mut sql = String::from("1 = 1");
    let mut params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(folder) = &input.folder_id {
        sql.push_str(" AND p.folder_id = ?");
        params.push(Box::new(folder.clone()));
    }
    if input.unfiled {
        sql.push_str(" AND p.folder_id IS NULL");
    }
    if let Some(stm) = &input.stm {
        if stm != "w" && stm != "b" {
            return Err("stm must be 'w' or 'b'".into());
        }
        sql.push_str(" AND p.stm = ?");
        params.push(Box::new(stm.clone()));
    }
    if let Some(search) = input
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // SQLite's LIKE is case-insensitive for ASCII, matching the library's
        // previous client-side substring search; wildcards in input are literal.
        let pattern = format!("%{}%", escape_like(search));
        sql.push_str(
            " AND (p.name LIKE ? ESCAPE '\\' OR IFNULL(p.description, '') LIKE ? ESCAPE '\\')",
        );
        params.push(Box::new(pattern.clone()));
        params.push(Box::new(pattern));
    }
    if !input.tag_ids.is_empty() {
        let mut unique: Vec<&String> = Vec::new();
        for id in &input.tag_ids {
            if !unique.contains(&id) {
                unique.push(id);
            }
        }
        let placeholders = vec!["?"; unique.len()].join(", ");
        // Match-all (AND) semantics: the position must carry every requested tag.
        sql.push_str(&format!(
            " AND (SELECT COUNT(DISTINCT pt.tag_id) FROM position_tags pt
             WHERE pt.position_id = p.id AND pt.tag_id IN ({placeholders})) = {count}",
            count = unique.len()
        ));
        for id in unique {
            params.push(Box::new(id.clone()));
        }
    }
    Ok((sql, params))
}

/// Server-side search: name/description substring, exact folder, match-all
/// tags, side to move, whitelisted sort, and LIMIT/OFFSET pagination with a
/// total count — everything the library view needs without loading the
/// whole table into memory. Each row carries its tag ids (one statement).
pub fn query(conn: &Connection, input: &PositionQueryInput) -> Result<PositionQueryResult, String> {
    let limit = input.limit.unwrap_or(50).clamp(1, 500);
    let offset = input.offset.unwrap_or(0).max(0);
    // Whitelisted ORDER BY fragments only — sort/direction never reach SQL
    // as raw strings. NULL names always sort last, then id breaks ties so
    // pages never overlap or skip equal-valued rows.
    let dir = match input.direction.as_deref().unwrap_or("desc") {
        "asc" => "ASC",
        "desc" => "DESC",
        other => return Err(format!("unsupported sort direction: {other}")),
    };
    let order_by = match input.sort.as_deref().unwrap_or("created") {
        "name" => format!("(p.name IS NULL) ASC, p.name COLLATE NOCASE {dir}"),
        "created" => format!("p.created_at {dir}"),
        "modified" => format!("p.modified_at {dir}"),
        other => return Err(format!("unsupported sort field: {other}")),
    };

    let (where_sql, count_params) = query_where(input)?;
    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM positions p WHERE {where_sql}"),
            params_from_iter(
                count_params
                    .iter()
                    .map(|b| b.as_ref() as &dyn rusqlite::ToSql),
            ),
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;

    let (page_where, page_params) = query_where(input)?;
    let sql = format!(
        "SELECT {POSITION_COLS},
            (SELECT group_concat(pt.tag_id) FROM position_tags pt
             WHERE pt.position_id = p.id) AS tag_ids
     FROM positions p
     WHERE {page_where}
     ORDER BY {order_by}, p.id {dir}
     LIMIT ? OFFSET ?"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let tag_col = POSITION_COLS.matches(',').count() + 1;
    let mut bound: Vec<&dyn rusqlite::ToSql> = page_params.iter().map(|b| b.as_ref()).collect();
    bound.push(&limit);
    bound.push(&offset);
    let rows = stmt
        .query_map(bound.as_slice(), |row| {
            let position = row_to_position(row)?;
            let packed: Option<String> = row.get(tag_col)?;
            let tag_ids = packed
                .map(|s| {
                    s.split(',')
                        .filter(|t| !t.is_empty())
                        .map(String::from)
                        .collect()
                })
                .unwrap_or_default();
            Ok(PositionRow { position, tag_ids })
        })
        .map_err(|e| e.to_string())?;
    let items = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(PositionQueryResult {
        items,
        total,
        limit,
        offset,
    })
}

pub fn create(
    conn: &Connection,
    name: Option<&str>,
    fen: &str,
    description: Option<&str>,
    difficulty: Option<i64>,
    folder_id: Option<&str>,
    tree_pgn: Option<&str>,
) -> Result<Position, String> {
    validate_fen_structure(fen)?;
    check_difficulty(difficulty)?;
    if let Some(folder) = folder_id {
        super::folders::get(conn, folder)?;
    }
    let id: String = conn
        .query_row(
            "INSERT INTO positions (name, fen, description, difficulty, folder_id, tree_pgn,
                              created_at, modified_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7) RETURNING id",
            params![
                name,
                fen,
                description,
                difficulty,
                folder_id,
                tree_pgn,
                now_ms()
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    get(conn, &id)
}

pub fn update(conn: &Connection, input: &PositionUpdateInput) -> Result<Position, String> {
    let mut position = get(conn, &input.id)?;
    if let Some(fen) = &input.fen {
        validate_fen_structure(fen)?;
        position.fen = fen.clone();
    }
    if let Some(name) = &input.name {
        position.name = name.clone();
    }
    if let Some(description) = &input.description {
        position.description = description.clone();
    }
    if let Some(difficulty) = &input.difficulty {
        check_difficulty(*difficulty)?;
        position.difficulty = *difficulty;
    }
    if let Some(folder_id) = &input.folder_id {
        if let Some(folder) = folder_id {
            super::folders::get(conn, folder)?;
        }
        position.folder_id = folder_id.clone();
    }
    if let Some(tree_pgn) = &input.tree_pgn {
        position.tree_pgn = tree_pgn.clone();
    }
    conn.execute(
        "UPDATE positions SET name = ?1, fen = ?2, description = ?3, difficulty = ?4,
                            folder_id = ?5, tree_pgn = ?6, modified_at = ?7
       WHERE id = ?8",
        params![
            position.name,
            position.fen,
            position.description,
            position.difficulty,
            position.folder_id,
            position.tree_pgn,
            now_ms(),
            input.id
        ],
    )
    .map_err(|e| e.to_string())?;
    get(conn, &input.id)
}

pub fn move_to(conn: &Connection, id: &str, folder_id: Option<&str>) -> Result<Position, String> {
    get(conn, id)?;
    if let Some(folder) = folder_id {
        super::folders::get(conn, folder)?;
    }
    conn.execute(
        "UPDATE positions SET folder_id = ?1, modified_at = ?2 WHERE id = ?3",
        params![folder_id, now_ms(), id],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

/// Deleting a position also removes it from every study and drops its tags
/// (both link tables cascade).
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    get(conn, id)?;
    conn.execute("DELETE FROM positions WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, studies, tags};

    const KIWIPETE: &str = "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1";

    #[test]
    fn create_get_update_delete_round_trip() {
        let conn = open_test_db();
        let position = create(
            &conn,
            Some("Kiwipete"),
            KIWIPETE,
            Some("rich position"),
            Some(3),
            None,
            None,
        )
        .expect("create");
        assert_eq!(position.name.as_deref(), Some("Kiwipete"));
        let updated = update(
            &conn,
            &PositionUpdateInput {
                id: position.id.clone(),
                name: Some(None),
                fen: None,
                description: Some(Some("annotated".to_string())),
                difficulty: Some(Some(5)),
                folder_id: Some(None),
                tree_pgn: Some(Some("[SetUp \"1\"]\n\n1. O-O *".to_string())),
            },
        )
        .expect("update");
        assert_eq!(updated.name, None);
        assert_eq!(updated.description.as_deref(), Some("annotated"));
        assert_eq!(updated.difficulty, Some(5));
        assert!(updated.tree_pgn.as_deref().unwrap().contains("O-O"));
        delete(&conn, &position.id).expect("delete");
        assert!(get(&conn, &position.id).is_err());
    }

    #[test]
    fn rejects_invalid_fen_and_difficulty() {
        let conn = open_test_db();
        assert!(create(&conn, None, "not a fen", None, None, None, None).is_err());
        assert!(create(&conn, None, KIWIPETE, None, Some(0), None, None).is_err());
        assert!(create(&conn, None, KIWIPETE, None, Some(6), None, None).is_err());
    }

    #[test]
    fn side_to_move_comes_from_the_fen() {
        let conn = open_test_db();
        let white = create(&conn, None, KIWIPETE, None, None, None, None).expect("white stm");
        assert_eq!(
            list(&conn, None, None, Some("w"), 50, 0).expect("w").len(),
            1
        );
        assert_eq!(
            list(&conn, None, None, Some("b"), 50, 0).expect("b").len(),
            0
        );
        // Updating the FEN flips the derived stm with it.
        let black_fen = KIWIPETE.replace(" w ", " b ");
        update(
            &conn,
            &PositionUpdateInput {
                id: white.id.clone(),
                name: None,
                fen: Some(black_fen),
                description: None,
                difficulty: None,
                folder_id: None,
                tree_pgn: None,
            },
        )
        .expect("fen update");
        assert_eq!(
            list(&conn, None, None, Some("b"), 50, 0).expect("b").len(),
            1
        );
        assert_eq!(
            list(&conn, None, None, Some("w"), 50, 0).expect("w").len(),
            0
        );
    }

    #[test]
    fn folder_filter_and_move() {
        let conn = open_test_db();
        let folder = crate::db::folders::create(&conn, "Endgames", None, None).expect("folder");
        let position =
            create(&conn, None, KIWIPETE, None, None, Some(&folder.id), None).expect("create");
        assert_eq!(
            list(&conn, Some(&folder.id), None, None, 50, 0)
                .expect("in folder")
                .len(),
            1
        );
        let moved = move_to(&conn, &position.id, None).expect("to root");
        assert_eq!(moved.folder_id, None);
        assert_eq!(
            list(&conn, Some(&folder.id), None, None, 50, 0)
                .expect("in folder")
                .len(),
            0
        );
    }

    #[test]
    fn tag_filter_and_cascade_on_delete() {
        let conn = open_test_db();
        let position = create(&conn, None, KIWIPETE, None, None, None, None).expect("position");
        let tag = tags::create(&conn, "Fork").expect("tag");
        tags::attach(&conn, &tag.id, Some(&position.id), None).expect("attach");
        assert_eq!(
            list(&conn, None, Some(&tag.id), None, 50, 0)
                .expect("tagged")
                .len(),
            1
        );
        delete(&conn, &position.id).expect("delete position");
        // The link row is gone; listing by the tag now finds nothing and does
        // not error.
        assert_eq!(
            list(&conn, None, Some(&tag.id), None, 50, 0)
                .expect("tagged")
                .len(),
            0
        );
    }

    #[test]
    fn folder_delete_restricts_when_positions_present() {
        let conn = open_test_db();
        let folder = crate::db::folders::create(&conn, "Keep", None, None).expect("folder");
        create(&conn, None, KIWIPETE, None, None, Some(&folder.id), None).expect("position");
        let err = crate::db::folders::delete(&conn, &folder.id, None).expect_err("restricted");
        assert!(err.contains("not empty"), "unexpected: {err}");
    }

    #[test]
    fn deleting_saved_position_keeps_study_snapshot() {
        let conn = open_test_db();
        let study = crate::db::studies::create_with_position(
            &conn,
            &crate::db::StudyCreateInput {
                title: "Tactics".into(),
                description: None,
                study_type: None,
                folder_id: None,
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("study");
        let saved = create(&conn, None, KIWIPETE, None, None, None, None).expect("position");
        let added = studies::position_add(
            &conn,
            &crate::db::StudyPositionCreateInput {
                study_id: study.study.id.clone(),
                saved_position_id: Some(saved.id.clone()),
                name: None,
                description: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("add");
        delete(&conn, &saved.id).expect("delete saved position");
        let with_positions = studies::get_with_positions(&conn, &study.study.id).expect("study");
        let snapshot = with_positions
            .positions
            .iter()
            .find(|p| p.id == added.id)
            .expect("snapshot remains");
        assert_eq!(snapshot.saved_position_id, None);
        assert_eq!(snapshot.fen, KIWIPETE);
    }

    fn seed(
        conn: &Connection,
        name: Option<&str>,
        description: Option<&str>,
        folder: Option<&str>,
    ) -> Position {
        create(conn, name, KIWIPETE, description, None, folder, None).expect("seed")
    }

    #[test]
    fn query_reports_total_and_pages_without_gaps_or_duplicates() {
        let conn = open_test_db();
        for name in ["one", "two", "three", "four", "five"] {
            seed(&conn, Some(name), None, None);
        }
        let page1 = query(
            &conn,
            &PositionQueryInput {
                limit: Some(3),
                offset: Some(0),
                ..Default::default()
            },
        )
        .expect("page 1");
        assert_eq!(page1.total, 5);
        assert_eq!(page1.items.len(), 3);
        assert_eq!(page1.limit, 3);
        assert_eq!(page1.offset, 0);
        let page2 = query(
            &conn,
            &PositionQueryInput {
                limit: Some(3),
                offset: Some(3),
                ..Default::default()
            },
        )
        .expect("page 2");
        assert_eq!(page2.total, 5);
        assert_eq!(page2.items.len(), 2);
        let mut ids: Vec<String> = page1
            .items
            .iter()
            .chain(page2.items.iter())
            .map(|r| r.position.id.clone())
            .collect();
        let before = ids.len();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), before, "pages must never overlap");
        // Defaults: 50 per page from the top; oversized limits clamp.
        let defaulted = query(&conn, &PositionQueryInput::default()).expect("default");
        assert_eq!(defaulted.limit, 50);
        assert_eq!(defaulted.offset, 0);
        let clamped = query(
            &conn,
            &PositionQueryInput {
                limit: Some(10_000),
                ..Default::default()
            },
        )
        .expect("clamp");
        assert_eq!(clamped.limit, 500);
        let negative = query(
            &conn,
            &PositionQueryInput {
                limit: Some(-5),
                offset: Some(-5),
                ..Default::default()
            },
        )
        .expect("negative");
        assert_eq!(negative.limit, 1);
        assert_eq!(negative.offset, 0);
    }

    #[test]
    fn query_filters_by_folder_tags_stm_and_search() {
        let conn = open_test_db();
        let folder = crate::db::folders::create(&conn, "Tactics", None, None).expect("folder");
        let a = seed(&conn, Some("Fork on e5"), None, Some(&folder.id));
        let b = seed(&conn, None, Some("quiet description"), None);
        let c = seed(&conn, Some("other"), None, None);
        let t1 = tags::create(&conn, "middlegame").expect("t1");
        let t2 = tags::create(&conn, "theme fork").expect("t2");
        tags::attach(&conn, &t1.id, Some(&a.id), None).expect("a t1");
        tags::attach(&conn, &t2.id, Some(&a.id), None).expect("a t2");
        tags::attach(&conn, &t1.id, Some(&c.id), None).expect("c t1");

        // Exact folder filter.
        let q = query(
            &conn,
            &PositionQueryInput {
                folder_id: Some(folder.id.clone()),
                ..Default::default()
            },
        )
        .expect("folder");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, a.id);

        // Tag AND semantics: only `a` carries both tags.
        let q = query(
            &conn,
            &PositionQueryInput {
                tag_ids: vec![t1.id.clone(), t2.id.clone()],
                ..Default::default()
            },
        )
        .expect("both tags");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, a.id);
        // One tag matches both tagged positions, and rows carry their tag ids.
        let q = query(
            &conn,
            &PositionQueryInput {
                tag_ids: vec![t1.id.clone()],
                ..Default::default()
            },
        )
        .expect("t1");
        assert_eq!(q.total, 2);
        let a_row = q
            .items
            .iter()
            .find(|r| r.position.id == a.id)
            .expect("a row");
        assert!(a_row.tag_ids.contains(&t1.id) && a_row.tag_ids.contains(&t2.id));

        // Search matches name OR description, case-insensitively.
        let q = query(
            &conn,
            &PositionQueryInput {
                search: Some("FORK".into()),
                ..Default::default()
            },
        )
        .expect("name search");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, a.id);
        let q = query(
            &conn,
            &PositionQueryInput {
                search: Some("quiet".into()),
                ..Default::default()
            },
        )
        .expect("description search");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, b.id);

        // Every seeded FEN is white to move.
        let q = query(
            &conn,
            &PositionQueryInput {
                stm: Some("b".into()),
                ..Default::default()
            },
        )
        .expect("stm");
        assert_eq!(q.total, 0);
        let err = query(
            &conn,
            &PositionQueryInput {
                stm: Some("x".into()),
                ..Default::default()
            },
        )
        .expect_err("bad stm");
        assert!(err.contains("stm"), "unexpected: {err}");
    }

    #[test]
    fn query_search_treats_wildcards_literally() {
        let conn = open_test_db();
        let pct = seed(&conn, Some("100% tactics"), None, None);
        seed(&conn, Some("clean tactics"), None, None);
        let q = query(
            &conn,
            &PositionQueryInput {
                search: Some("100%".into()),
                ..Default::default()
            },
        )
        .expect("literal %");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, pct.id);
        // A bare '%' matches only rows that actually contain the character.
        let q = query(
            &conn,
            &PositionQueryInput {
                search: Some("%".into()),
                ..Default::default()
            },
        )
        .expect("bare %");
        assert_eq!(q.total, 1);
        assert_eq!(q.items[0].position.id, pct.id);
    }

    #[test]
    fn query_sorts_name_with_nulls_last_and_rejects_unknown_fields() {
        let conn = open_test_db();
        seed(&conn, Some("Bravo"), None, None);
        seed(&conn, Some("alpha"), None, None);
        seed(&conn, None, None, None);
        let q = query(
            &conn,
            &PositionQueryInput {
                sort: Some("name".into()),
                direction: Some("asc".into()),
                ..Default::default()
            },
        )
        .expect("name asc");
        let names: Vec<Option<&str>> = q.items.iter().map(|r| r.position.name.as_deref()).collect();
        assert_eq!(
            names,
            vec![Some("alpha"), Some("Bravo"), None],
            "NOCASE order, NULLs last"
        );
        let q = query(
            &conn,
            &PositionQueryInput {
                sort: Some("name".into()),
                direction: Some("desc".into()),
                ..Default::default()
            },
        )
        .expect("name desc");
        let names: Vec<Option<&str>> = q.items.iter().map(|r| r.position.name.as_deref()).collect();
        assert_eq!(
            names,
            vec![Some("Bravo"), Some("alpha"), None],
            "NULLs last in both directions"
        );
        // Unknown sort fields and directions never reach SQL.
        let err = query(
            &conn,
            &PositionQueryInput {
                sort: Some("name; DROP TABLE positions".into()),
                ..Default::default()
            },
        )
        .expect_err("bad sort");
        assert!(err.contains("unsupported sort field"), "unexpected: {err}");
        let err = query(
            &conn,
            &PositionQueryInput {
                direction: Some("sideways".into()),
                ..Default::default()
            },
        )
        .expect_err("bad direction");
        assert!(
            err.contains("unsupported sort direction"),
            "unexpected: {err}"
        );
    }
}

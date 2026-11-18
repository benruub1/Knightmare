// Tags: free-form labels for positions and studies. Uniqueness is enforced
// on the normalized form (trim + collapse inner whitespace + lowercase) so
// "Fork" and "  fork " are the same tag; renames that collide are rejected.
// Links live in per-type tables (position_tags / study_tags) so both sides
// keep real foreign keys.

use rusqlite::{params, Connection, OptionalExtension};

use super::now_ms;
use super::types::{Tag, TagWithCount};

const TAG_COLS: &str = "id, name, name_norm, created_at, modified_at";

fn row_to_tag(row: &rusqlite::Row<'_>) -> rusqlite::Result<Tag> {
    Ok(Tag {
        id: row.get(0)?,
        name: row.get(1)?,
        name_norm: row.get(2)?,
        created_at: row.get(3)?,
        modified_at: row.get(4)?,
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<Tag, String> {
    conn.query_row(
        &format!("SELECT {TAG_COLS} FROM tags WHERE id = ?1"),
        params![id],
        row_to_tag,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("tag not found: {id}"))
}

/// Idempotent create: normalizing to an existing tag returns it instead of
/// failing or duplicating.
pub fn create(conn: &Connection, name: &str) -> Result<Tag, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("tag name cannot be empty".into());
    }
    let norm = super::normalize_name(name);
    conn.execute(
        "INSERT INTO tags (name, name_norm, created_at, modified_at) VALUES (?1, ?2, ?3, ?3)
     ON CONFLICT(name_norm) DO NOTHING",
        params![name, norm, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    conn.query_row(
        &format!("SELECT {TAG_COLS} FROM tags WHERE name_norm = ?1"),
        params![norm],
        row_to_tag,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "tag not found after insert".to_string())
}

pub fn list(conn: &Connection, query: Option<&str>) -> Result<Vec<Tag>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {TAG_COLS} FROM tags
       WHERE ?1 IS NULL OR name_norm LIKE ?2 ESCAPE '\\'
       ORDER BY name_norm, name"
        ))
        .map_err(|e| e.to_string())?;
    let norm = query.map(super::normalize_name).filter(|n| !n.is_empty());
    let pattern = norm
        .as_ref()
        .map(|n| format!("%{}%", super::escape_like(n)));
    let filter: Option<&str> = pattern.as_deref();
    let rows = stmt
        .query_map(params![filter, filter], row_to_tag)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// The tag browser listing: every tag with how many positions use it, in
/// one statement (studies are not counted — the library is position-centric).
pub fn list_with_counts(conn: &Connection) -> Result<Vec<TagWithCount>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {TAG_COLS},
              (SELECT COUNT(*) FROM position_tags pt WHERE pt.tag_id = t.id)
       FROM tags t
       ORDER BY t.name_norm, t.name"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(TagWithCount {
                tag: row_to_tag(row)?,
                position_count: row.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<Tag, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("tag name cannot be empty".into());
    }
    get(conn, id)?;
    let norm = super::normalize_name(name);
    conn.execute(
        "UPDATE tags SET name = ?1, name_norm = ?2, modified_at = ?3 WHERE id = ?4",
        params![name, norm, now_ms(), id],
    )
    .map_err(|e| {
        let message = e.to_string();
        if message.contains("UNIQUE") {
            "a tag with this name already exists".to_string()
        } else {
            message
        }
    })?;
    get(conn, id)
}

/// Deleting a tag detaches it from every position and study (cascades).
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    get(conn, id)?;
    conn.execute("DELETE FROM tags WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

fn check_target(
    conn: &Connection,
    position_id: Option<&str>,
    study_id: Option<&str>,
) -> Result<(), String> {
    match (position_id, study_id) {
        (Some(_), None) => Ok(()),
        (None, Some(_)) => Ok(()),
        (Some(_), Some(_)) => Err("exactly one of positionId or studyId is required".into()),
        (None, None) => Err("exactly one of positionId or studyId is required".into()),
    }
    .and_then(|()| {
        if let Some(id) = position_id {
            super::positions::get(conn, id)?;
        }
        if let Some(id) = study_id {
            super::studies::get(conn, id)?;
        }
        Ok(())
    })
}

pub fn attach(
    conn: &Connection,
    tag_id: &str,
    position_id: Option<&str>,
    study_id: Option<&str>,
) -> Result<(), String> {
    get(conn, tag_id)?;
    check_target(conn, position_id, study_id)?;
    let (table, target_id) = match (position_id, study_id) {
        (Some(id), None) => ("position_tags", id),
        (None, Some(id)) => ("study_tags", id),
        _ => unreachable!(),
    };
    let column = if table == "position_tags" {
        "position_id"
    } else {
        "study_id"
    };
    conn.execute(
        &format!("INSERT OR IGNORE INTO {table} ({column}, tag_id) VALUES (?1, ?2)"),
        params![target_id, tag_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn detach(
    conn: &Connection,
    tag_id: &str,
    position_id: Option<&str>,
    study_id: Option<&str>,
) -> Result<(), String> {
    check_target(conn, position_id, study_id)?;
    let (table, target_id) = match (position_id, study_id) {
        (Some(id), None) => ("position_tags", id),
        (None, Some(id)) => ("study_tags", id),
        _ => unreachable!(),
    };
    let column = if table == "position_tags" {
        "position_id"
    } else {
        "study_id"
    };
    conn.execute(
        &format!("DELETE FROM {table} WHERE {column} = ?1 AND tag_id = ?2"),
        params![target_id, tag_id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn list_for(
    conn: &Connection,
    position_id: Option<&str>,
    study_id: Option<&str>,
) -> Result<Vec<Tag>, String> {
    check_target(conn, position_id, study_id)?;
    let (sql, target_id) = match (position_id, study_id) {
        (Some(id), None) => (
            "SELECT t.id, t.name, t.name_norm, t.created_at, t.modified_at
       FROM position_tags pt JOIN tags t ON t.id = pt.tag_id
       WHERE pt.position_id = ?1 ORDER BY t.name_norm, t.name",
            id,
        ),
        (None, Some(id)) => (
            "SELECT t.id, t.name, t.name_norm, t.created_at, t.modified_at
       FROM study_tags st JOIN tags t ON t.id = st.tag_id
       WHERE st.study_id = ?1 ORDER BY t.name_norm, t.name",
            id,
        ),
        _ => unreachable!(),
    };
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![target_id], row_to_tag)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{open_test_db, positions, studies};

    const FEN: &str = "8/8/8/8/8/5QK1/6k1/8 w - - 0 1";

    #[test]
    fn create_dedups_by_normalized_name() {
        let conn = open_test_db();
        let first = create(&conn, "Fork").expect("first");
        let again = create(&conn, "  fork ").expect("second");
        assert_eq!(first.id, again.id, "same tag, not a duplicate");
        let listed = list(&conn, None).expect("list");
        assert_eq!(listed.len(), 1);
    }

    #[test]
    fn rename_collisions_are_rejected() {
        let conn = open_test_db();
        let pin = create(&conn, "Pin").expect("pin");
        let skewer = create(&conn, "Skewer").expect("skewer");
        assert!(rename(&conn, &skewer.id, "PIN").is_err(), "collision");
        let renamed = rename(&conn, &skewer.id, "Skewer motif").expect("rename");
        assert_eq!(renamed.name, "Skewer motif");
        assert_eq!(pin.name, "Pin");
    }

    #[test]
    fn attach_detach_position_and_study() {
        let conn = open_test_db();
        let tag = create(&conn, "Rook endgame").expect("tag");
        let position =
            positions::create(&conn, None, FEN, None, None, None, None).expect("position");
        let study = studies::create_with_position(
            &conn,
            &crate::db::StudyCreateInput {
                title: "Ender".into(),
                description: None,
                study_type: Some("endgame".into()),
                folder_id: None,
                position_name: None,
                fen: None,
                tree_pgn: None,
            },
        )
        .expect("study")
        .study;
        attach(&conn, &tag.id, Some(&position.id), None).expect("attach position");
        attach(&conn, &tag.id, Some(&position.id), None).expect("attach is idempotent");
        attach(&conn, &tag.id, None, Some(&study.id)).expect("attach study");
        assert_eq!(
            list_for(&conn, Some(&position.id), None)
                .expect("for position")
                .len(),
            1
        );
        assert_eq!(
            list_for(&conn, None, Some(&study.id))
                .expect("for study")
                .len(),
            1
        );
        // Exactly one target required.
        assert!(attach(&conn, &tag.id, None, None).is_err());
        assert!(attach(&conn, &tag.id, Some(&position.id), Some(&study.id)).is_err());
        detach(&conn, &tag.id, Some(&position.id), None).expect("detach");
        assert!(list_for(&conn, Some(&position.id), None)
            .expect("for position")
            .is_empty());
    }

    #[test]
    fn delete_tag_detaches_links() {
        let conn = open_test_db();
        let tag = create(&conn, "Checkmate").expect("tag");
        let position =
            positions::create(&conn, None, FEN, None, None, None, None).expect("position");
        attach(&conn, &tag.id, Some(&position.id), None).expect("attach");
        delete(&conn, &tag.id).expect("delete");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM position_tags", [], |row| row.get(0))
            .expect("count");
        assert_eq!(count, 0);
    }

    #[test]
    fn query_filter_is_literal_like() {
        let conn = open_test_db();
        create(&conn, "Deflection").expect("a");
        create(&conn, "Back rank mate").expect("b");
        let hits = list(&conn, Some("BACK")).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].name, "Back rank mate");
        assert!(list(&conn, Some("%")).expect("literal").is_empty());
    }

    #[test]
    fn list_with_counts_counts_positions_per_tag() {
        let conn = open_test_db();
        let hot = create(&conn, "Hot").expect("hot");
        let cold = create(&conn, "Cold").expect("cold");
        let p1 = positions::create(&conn, None, FEN, None, None, None, None).expect("p1");
        let p2 = positions::create(
            &conn,
            None,
            &FEN.replace(" w ", " b "),
            None,
            None,
            None,
            None,
        )
        .expect("p2");
        attach(&conn, &hot.id, Some(&p1.id), None).expect("a1");
        attach(&conn, &hot.id, Some(&p2.id), None).expect("a2");
        let listed = list_with_counts(&conn).expect("list");
        let counted = listed.iter().find(|t| t.tag.id == hot.id).expect("hot");
        assert_eq!(counted.position_count, 2);
        let zero = listed.iter().find(|t| t.tag.id == cold.id).expect("cold");
        assert_eq!(zero.position_count, 0);
    }
}

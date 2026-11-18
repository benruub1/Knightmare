// Folder repository: one shared hierarchy for positions, studies, and game
// collections. Cycle prevention is app-level (walk the ancestor chain before
// any reparent); the schema's ON DELETE RESTRICT stops items or subfolders
// from being orphaned by a folder delete.

use rusqlite::{params, Connection, OptionalExtension};

use super::now_ms;
use super::types::{Folder, FolderWithCounts};

const FOLDER_COLS: &str = "id, name, parent_id, sort_order, created_at";

fn row_to_folder(row: &rusqlite::Row<'_>) -> rusqlite::Result<Folder> {
    Ok(Folder {
        id: row.get(0)?,
        name: row.get(1)?,
        parent_id: row.get(2)?,
        sort_order: row.get(3)?,
        created_at: row.get(4)?,
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<Folder, String> {
    conn.query_row(
        &format!("SELECT {FOLDER_COLS} FROM folders WHERE id = ?1"),
        params![id],
        row_to_folder,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("folder not found: {id}"))
}

/// The library sidebar listing: every folder in hierarchy order plus its
/// direct position count and subfolder count, in one statement.
pub fn list_with_counts(conn: &Connection) -> Result<Vec<FolderWithCounts>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {FOLDER_COLS},
              (SELECT COUNT(*) FROM positions po WHERE po.folder_id = f.id),
              (SELECT COUNT(*) FROM folders c WHERE c.parent_id = f.id)
       FROM folders f
       ORDER BY f.parent_id IS NOT NULL, f.parent_id, f.sort_order, f.name"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok(FolderWithCounts {
                folder: row_to_folder(row)?,
                position_count: row.get(5)?,
                subfolder_count: row.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn next_sort_order(conn: &Connection, parent_id: Option<&str>) -> Result<i64, String> {
    conn.query_row(
        "SELECT COALESCE(MAX(sort_order), -1) + 1 FROM folders WHERE parent_id IS ?1",
        params![parent_id],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

pub fn create(
    conn: &Connection,
    name: &str,
    parent_id: Option<&str>,
    sort_order: Option<i64>,
) -> Result<Folder, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("folder name cannot be empty".into());
    }
    if let Some(parent) = parent_id {
        get(conn, parent)?;
    }
    let order = match sort_order {
        Some(order) => order,
        None => next_sort_order(conn, parent_id)?,
    };
    conn.query_row(
        &format!(
            "INSERT INTO folders (name, parent_id, sort_order, created_at)
       VALUES (?1, ?2, ?3, ?4) RETURNING {FOLDER_COLS}"
        ),
        params![name, parent_id, order, now_ms()],
        row_to_folder,
    )
    .map_err(|e| e.to_string())
}

pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<Folder, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("folder name cannot be empty".into());
    }
    get(conn, id)?;
    conn.execute(
        "UPDATE folders SET name = ?1 WHERE id = ?2",
        params![name, id],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

fn parent_of(conn: &Connection, id: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT parent_id FROM folders WHERE id = ?1",
        params![id],
        |row| row.get::<_, Option<String>>(0),
    )
    .optional()
    .map_err(|e| e.to_string())
    .map(|row| row.flatten())
}

/// Walk up from `start`; error if `needle` appears in the chain (reparenting
/// there would create a cycle).
fn ensure_not_ancestor(conn: &Connection, needle: &str, start: &str) -> Result<(), String> {
    let mut current = Some(start.to_string());
    let mut hops = 0usize;
    while let Some(id) = current {
        if id == needle {
            return Err("cannot move a folder into one of its own subfolders".into());
        }
        hops += 1;
        if hops > 10_000 {
            return Err("folder hierarchy is cyclic; refusing to walk it".into());
        }
        current = parent_of(conn, &id)?;
    }
    Ok(())
}

pub fn set_parent(conn: &Connection, id: &str, parent_id: Option<&str>) -> Result<Folder, String> {
    get(conn, id)?;
    if let Some(parent) = parent_id {
        if parent == id {
            return Err("a folder cannot be its own parent".into());
        }
        get(conn, parent)?;
        ensure_not_ancestor(conn, id, parent)?;
    }
    conn.execute(
        "UPDATE folders SET parent_id = ?1 WHERE id = ?2",
        params![parent_id, id],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

fn counts(conn: &Connection, id: &str) -> Result<(i64, i64), String> {
    let subfolders: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM folders WHERE parent_id = ?1",
            params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let items: i64 = conn
        .query_row(
            "SELECT (SELECT COUNT(*) FROM positions WHERE folder_id = ?1)
            + (SELECT COUNT(*) FROM game_collections WHERE folder_id = ?1)
            + (SELECT COUNT(*) FROM studies WHERE folder_id = ?1)",
            params![id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok((subfolders, items))
}

/// Delete a folder. Without `move_to` the folder must be empty; with it, the
/// direct subfolders and all library items are re-homed to the target first
/// (the target may not live inside the folder being deleted).
pub fn delete(conn: &Connection, id: &str, move_to: Option<&str>) -> Result<(), String> {
    if id.starts_with("default:") {
        return Err("default folders cannot be deleted".into());
    }
    get(conn, id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start transaction: {e}"))?;
    // `moveTo: ""` is the top level: subfolders become roots and their
    // contents are unfiled, matching what the delete dialog offers.
    let move_to_top = move_to == Some("");
    if let Some(target) = move_to.filter(|t| !t.is_empty()) {
        if target == id {
            return Err("cannot move folder contents into itself".into());
        }
        get(&tx, target)?;
        ensure_not_ancestor(&tx, id, target)?;
        tx.execute(
            "UPDATE folders SET parent_id = ?1 WHERE parent_id = ?2",
            params![target, id],
        )
        .map_err(|e| e.to_string())?;
        for table in ["positions", "game_collections", "studies"] {
            tx.execute(
                &format!("UPDATE {table} SET folder_id = ?1 WHERE folder_id = ?2"),
                params![target, id],
            )
            .map_err(|e| e.to_string())?;
        }
    } else if move_to_top {
        tx.execute(
            "UPDATE folders SET parent_id = NULL WHERE parent_id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
        for table in ["positions", "game_collections", "studies"] {
            tx.execute(
                &format!("UPDATE {table} SET folder_id = NULL WHERE folder_id = ?1"),
                params![id],
            )
            .map_err(|e| e.to_string())?;
        }
    } else {
        let (subfolders, items) = counts(&tx, id)?;
        if subfolders + items > 0 {
            return Err(format!(
        "folder is not empty ({subfolders} subfolders, {items} items); move the contents first or pass moveTo"
      ));
        }
    }
    tx.execute("DELETE FROM folders WHERE id = ?1", params![id])
        .map_err(|e| {
            let message = e.to_string();
            if message.contains("FOREIGN KEY") {
                "folder still has contents; move them before deleting".to_string()
            } else {
                message
            }
        })?;
    tx.commit()
        .map_err(|e| format!("cannot commit folder delete: {e}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    #[test]
    fn creates_nested_folders_and_lists_parents_first() {
        let conn = open_test_db();
        let root = create(&conn, "Openings", None, None).expect("root");
        let child = create(&conn, "Sicilian", Some(&root.id), None).expect("child");
        assert_eq!(child.parent_id.as_deref(), Some(root.id.as_str()));
        let listed = list_with_counts(&conn).expect("list");
        let root_pos = listed
            .iter()
            .position(|f| f.folder.id == root.id)
            .expect("root listed");
        let child_pos = listed
            .iter()
            .position(|f| f.folder.id == child.id)
            .expect("child listed");
        assert!(root_pos < child_pos, "parents must list before children");
        // Auto sort order continues after the seeded defaults.
        assert!(root.sort_order >= 4);
    }

    #[test]
    fn rejects_cycles_and_self_parenting() {
        let conn = open_test_db();
        let a = create(&conn, "A", None, None).expect("a");
        let b = create(&conn, "B", Some(&a.id), None).expect("b");
        let c = create(&conn, "C", Some(&b.id), None).expect("c");
        assert!(
            set_parent(&conn, &a.id, Some(&c.id)).is_err(),
            "cycle a<-b<-c<-a"
        );
        assert!(
            set_parent(&conn, &a.id, Some(&a.id)).is_err(),
            "self parent"
        );
        let err = set_parent(&conn, &c.id, Some("missing")).expect_err("missing parent");
        assert!(err.contains("not found"), "unexpected: {err}");
    }

    #[test]
    fn move_to_root_and_reparent() {
        let conn = open_test_db();
        let a = create(&conn, "A", None, None).expect("a");
        let b = create(&conn, "B", Some(&a.id), None).expect("b");
        let moved = set_parent(&conn, &b.id, None).expect("to root");
        assert_eq!(moved.parent_id, None);
    }

    #[test]
    fn delete_requires_empty_or_move_target() {
        let conn = open_test_db();
        let a = create(&conn, "A", None, None).expect("a");
        let b = create(&conn, "B", Some(&a.id), None).expect("b");
        let err = delete(&conn, &a.id, None).expect_err("not empty");
        assert!(err.contains("not empty"), "unexpected: {err}");
        // Moving contents into its own child would cycle; into a sibling works.
        let sibling = create(&conn, "S", None, None).expect("sibling");
        delete(&conn, &a.id, Some(&sibling.id)).expect("move + delete");
        assert!(get(&conn, &a.id).is_err());
        assert_eq!(
            get(&conn, &b.id).expect("b survives").parent_id,
            Some(sibling.id)
        );
    }

    #[test]
    fn delete_moves_items_and_rejects_own_subtree_target() {
        let conn = open_test_db();
        let a = create(&conn, "A", None, None).expect("a");
        let b = create(&conn, "B", Some(&a.id), None).expect("b");
        let position = crate::db::positions::create(
            &conn,
            None,
            "8/8/8/8/8/8/8/8 w - - 0 1",
            None,
            None,
            Some(&a.id),
            None,
        )
        .expect("position");
        let err = delete(&conn, &a.id, Some(&b.id)).expect_err("target in subtree");
        assert!(err.contains("subfolder"), "unexpected: {err}");
        let outside = create(&conn, "Outside", None, None).expect("outside");
        delete(&conn, &a.id, Some(&outside.id)).expect("move + delete");
        let moved = crate::db::positions::get(&conn, &position.id).expect("position");
        assert_eq!(moved.folder_id, Some(outside.id.clone()));
        assert_eq!(get(&conn, &b.id).expect("b").parent_id, Some(outside.id));
    }

    #[test]
    fn empty_name_is_rejected() {
        let conn = open_test_db();
        assert!(create(&conn, "   ", None, None).is_err());
    }

    #[test]
    fn delete_rejects_default_folders() {
        let conn = open_test_db();
        let err = delete(&conn, "default:games", None).expect_err("default");
        assert!(
            err.contains("default folders cannot be deleted"),
            "unexpected: {err}"
        );
        let err = delete(&conn, "default:openings", Some("")).expect_err("default with move");
        assert!(
            err.contains("default folders cannot be deleted"),
            "unexpected: {err}"
        );
        assert!(get(&conn, "default:games").is_ok(), "still present");
    }

    #[test]
    fn delete_to_top_level_unfiles_contents() {
        let conn = open_test_db();
        let a = create(&conn, "Archive", None, None).expect("a");
        let b = create(&conn, "Nested", Some(&a.id), None).expect("b");
        let position = crate::db::positions::create(
            &conn,
            None,
            "8/8/8/8/8/8/8/8 w - - 0 1",
            None,
            None,
            Some(&a.id),
            None,
        )
        .expect("position");
        delete(&conn, &a.id, Some("")).expect("delete to top level");
        assert!(get(&conn, &a.id).is_err());
        assert_eq!(get(&conn, &b.id).expect("b survives").parent_id, None);
        assert_eq!(
            crate::db::positions::get(&conn, &position.id)
                .expect("position survives")
                .folder_id,
            None
        );
    }

    #[test]
    fn list_with_counts_reports_direct_contents() {
        let conn = open_test_db();
        let a = create(&conn, "Busy", None, None).expect("a");
        let b = create(&conn, "Quiet", None, None).expect("b");
        create(&conn, "Child", Some(&a.id), None).expect("child");
        crate::db::positions::create(
            &conn,
            None,
            "8/8/8/8/8/8/8/8 w - - 0 1",
            None,
            None,
            Some(&a.id),
            None,
        )
        .expect("p1");
        crate::db::positions::create(
            &conn,
            None,
            "8/8/8/8/8/5QK1/6k1/8 w - - 0 1",
            None,
            None,
            Some(&a.id),
            None,
        )
        .expect("p2");
        let listed = list_with_counts(&conn).expect("list");
        let busy = listed.iter().find(|f| f.folder.id == a.id).expect("busy");
        assert_eq!(busy.position_count, 2);
        assert_eq!(busy.subfolder_count, 1);
        let quiet = listed.iter().find(|f| f.folder.id == b.id).expect("quiet");
        assert_eq!(quiet.position_count, 0);
        assert_eq!(quiet.subfolder_count, 0);
    }
}

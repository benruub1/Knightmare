// The two fixed classification collections. They are persistent entities so a
// user can rename them, but their ids and classification identities never
// change. No create/move/delete operations are exposed: exactly one collection
// exists per classification, seeded by the V13 migration.

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;

use super::now_ms;

pub const SYSTEM_COLLECTION_OTB: &str = "system-collection-otb";
pub const SYSTEM_COLLECTION_ONLINE: &str = "system-collection-online";

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemCollection {
    pub id: String,
    pub name: String,
    pub classification: String,
    pub created_at: i64,
    pub modified_at: i64,
}

fn row_to_system_collection(row: &rusqlite::Row<'_>) -> rusqlite::Result<SystemCollection> {
    Ok(SystemCollection {
        id: row.get(0)?,
        name: row.get(1)?,
        classification: row.get(2)?,
        created_at: row.get(3)?,
        modified_at: row.get(4)?,
    })
}

pub fn list(conn: &Connection) -> Result<Vec<SystemCollection>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, name, classification, created_at, updated_at
               FROM system_collections
              ORDER BY CASE classification WHEN 'otb' THEN 0 ELSE 1 END",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_system_collection)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get(conn: &Connection, id: &str) -> Result<SystemCollection, String> {
    conn.query_row(
        "SELECT id, name, classification, created_at, updated_at
           FROM system_collections WHERE id = ?1",
        params![id],
        row_to_system_collection,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("system collection not found: {id}"))
}

/// Rename a fixed system collection. Only the display name is writable.
pub fn rename(conn: &Connection, id: &str, name: &str) -> Result<SystemCollection, String> {
    get(conn, id)?; // validates the id and its fixed identity
    let name = name.trim();
    if name.is_empty() {
        return Err("system collection name cannot be empty".into());
    }
    conn.execute(
        "UPDATE system_collections SET name = ?2, updated_at = ?3 WHERE id = ?1",
        params![id, name, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    #[test]
    fn there_are_exactly_two_fixed_system_collections() {
        let conn = open_test_db();
        let all = list(&conn).unwrap();
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].id, SYSTEM_COLLECTION_OTB);
        assert_eq!(all[0].classification, "otb");
        assert_eq!(all[1].id, SYSTEM_COLLECTION_ONLINE);
        assert_eq!(all[1].classification, "online");
    }

    #[test]
    fn renaming_a_system_collection_keeps_its_identity() {
        let conn = open_test_db();
        let renamed = rename(&conn, SYSTEM_COLLECTION_ONLINE, "Web games").unwrap();
        assert_eq!(renamed.name, "Web games");
        assert_eq!(renamed.id, SYSTEM_COLLECTION_ONLINE);
        assert_eq!(renamed.classification, "online");
        assert_eq!(get(&conn, SYSTEM_COLLECTION_OTB).unwrap().name, "OTB");
        assert!(rename(&conn, "system-collection-missing", "X").is_err());
        assert!(rename(&conn, SYSTEM_COLLECTION_OTB, "  ").is_err());
    }
}

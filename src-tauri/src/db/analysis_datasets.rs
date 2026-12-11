// Independent analysis datasets. One game may have any number of datasets,
// but each dataset belongs to exactly one engine profile and one policy.
// Creation is idempotent for the same configuration; a deliberate second run
// must pass `forceNew`, so analysis is never silently overwritten.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::types::{
    AnalysisDataset, AnalysisDatasetInput, AnalysisPolicy, AnalysisStatus, EngineProfile,
};
use super::{engine_profiles, now_ms};

const DATASET_SELECT: &str = "SELECT id, game_id, engine_profile_id, label, policy_json,
  configuration_key, status, created_at, updated_at, completed_at,
  game_revision_id, identity_model
  FROM analysis_datasets";

fn hash_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

pub(crate) fn configuration_key(
    profile: &EngineProfile,
    policy: &AnalysisPolicy,
) -> Result<String, String> {
    let canonical = json!({
        "version": 1,
        "profileFingerprint": profile.fingerprint,
        "policy": policy,
    });
    Ok(hash_hex(canonical.to_string().as_bytes()))
}

fn parse_policy(raw: &str) -> Result<AnalysisPolicy, String> {
    serde_json::from_str(raw).map_err(|e| format!("invalid analysis policy: {e}"))
}

fn row_to_dataset(row: &rusqlite::Row<'_>) -> rusqlite::Result<AnalysisDataset> {
    let policy_json: String = row.get(4)?;
    let status: String = row.get(6)?;
    Ok(AnalysisDataset {
        id: row.get(0)?,
        game_id: row.get(1)?,
        engine_profile_id: row.get(2)?,
        label: row.get(3)?,
        policy: parse_policy(&policy_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        configuration_key: row.get(5)?,
        status: AnalysisStatus::parse(&status).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                6,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        created_at: row.get(7)?,
        updated_at: row.get(8)?,
        completed_at: row.get(9)?,
        game_revision_id: row.get(10)?,
        identity_model: row.get(11)?,
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<AnalysisDataset, String> {
    conn.query_row(
        &format!("{DATASET_SELECT} WHERE id = ?1"),
        params![id],
        row_to_dataset,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("analysis dataset not found: {id}"))
}

pub fn list_for_game(conn: &Connection, game_id: &str) -> Result<Vec<AnalysisDataset>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{DATASET_SELECT} WHERE game_id = ?1 ORDER BY created_at, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![game_id], row_to_dataset)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn list_for_profile(
    conn: &Connection,
    profile_id: &str,
) -> Result<Vec<AnalysisDataset>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{DATASET_SELECT} WHERE engine_profile_id = ?1 ORDER BY created_at DESC, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![profile_id], row_to_dataset)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn list_incomplete(conn: &Connection) -> Result<Vec<AnalysisDataset>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{DATASET_SELECT} WHERE status IN
              ('not-started', 'queued', 'running', 'partially-analysed', 'stale')
             ORDER BY created_at, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_dataset)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn game_exists(conn: &Connection, game_id: &str) -> Result<(), String> {
    conn.query_row(
        "SELECT 1 FROM games WHERE id = ?1",
        params![game_id],
        |_| Ok(()),
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("game not found: {game_id}"))
}

pub fn create(conn: &Connection, input: &AnalysisDatasetInput) -> Result<AnalysisDataset, String> {
    input.policy.validate()?;
    game_exists(conn, &input.game_id)?;
    let profile = engine_profiles::get(conn, &input.engine_profile_id)?;
    let config_key = configuration_key(&profile, &input.policy)?;

    if !input.force_new {
        let existing = conn
            .query_row(
                &format!(
                    "{DATASET_SELECT}
                     WHERE game_id = ?1 AND engine_profile_id = ?2 AND configuration_key = ?3
                       AND identity_model = 'legacy'
                     ORDER BY created_at, id LIMIT 1"
                ),
                params![input.game_id, input.engine_profile_id, config_key],
                row_to_dataset,
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(existing) = existing {
            return Ok(existing);
        }
    }

    let dedupe_key = if input.force_new {
        conn.query_row("SELECT lower(hex(randomblob(16)))", [], |row| {
            row.get::<_, String>(0)
        })
        .map_err(|e| e.to_string())?
    } else {
        config_key.clone()
    };
    let policy_json = serde_json::to_string(&input.policy)
        .map_err(|e| format!("cannot serialize analysis policy: {e}"))?;
    let label = input
        .label
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let now = now_ms();
    let id: String = conn
        .query_row(
            "INSERT INTO analysis_datasets
               (game_id, engine_profile_id, label, policy_name, policy_json,
                requested_depth, requested_time_ms, requested_nodes, min_depth,
                configuration_key, dedupe_key, status, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'not-started', ?12, ?12)
             RETURNING id",
            params![
                input.game_id,
                input.engine_profile_id,
                label,
                input.policy.name.trim(),
                policy_json,
                input.policy.requested_depth,
                input.policy.requested_time_ms,
                input.policy.requested_nodes,
                input.policy.min_depth,
                config_key,
                dedupe_key,
                now,
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    get(conn, &id)
}

/// Status transitions protect terminal outcomes: a cancelled or failed
/// dataset can never become completed accidentally. Any dataset can be marked
/// stale when its engine profile or source evaluations change.
pub fn transition_allowed(from: AnalysisStatus, to: AnalysisStatus) -> bool {
    use AnalysisStatus::*;
    if from == to {
        return true;
    }
    match to {
        NotStarted => false,
        Queued => matches!(
            from,
            NotStarted | Stale | PartiallyAnalysed | Failed | Cancelled
        ),
        Running => matches!(
            from,
            NotStarted | Queued | Stale | PartiallyAnalysed | Failed | Cancelled
        ),
        PartiallyAnalysed => matches!(from, Running),
        Completed => matches!(from, Running | PartiallyAnalysed),
        Cancelled => matches!(
            from,
            NotStarted | Queued | Running | PartiallyAnalysed | Stale
        ),
        Failed => matches!(from, Queued | Running | PartiallyAnalysed),
        Stale => from != NotStarted,
    }
}

pub fn update_status(
    conn: &Connection,
    id: &str,
    status: AnalysisStatus,
) -> Result<AnalysisDataset, String> {
    let current = get(conn, id)?;
    if !transition_allowed(current.status, status) {
        return Err(format!(
            "invalid analysis status transition: {} -> {}",
            current.status.as_str(),
            status.as_str()
        ));
    }
    let now = now_ms();
    let completed_at = if status == AnalysisStatus::Completed {
        Some(now)
    } else {
        None
    };
    conn.execute(
        "UPDATE analysis_datasets
         SET status = ?2, completed_at = ?3, updated_at = ?4
         WHERE id = ?1",
        params![id, status.as_str(), completed_at, now],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    get(conn, id)?;
    conn.execute("DELETE FROM analysis_datasets WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::collections;
    use crate::db::types::{EngineProfileInput, EngineType, GameInput};
    use crate::db::{engine_profiles, open_test_db};
    use std::collections::BTreeMap;

    fn game(conn: &Connection, tag: &str) -> String {
        collections::create_game(
            conn,
            None,
            &GameInput {
                white_id: None,
                black_id: None,
                white_name: Some("White".into()),
                black_name: Some("Black".into()),
                white_elo: None,
                black_elo: None,
                result: Some("1-0".into()),
                date: None,
                event: None,
                site: None,
                round: None,
                comments: None,
                pgn: format!("[Event \"{tag}\"]\n\n1. e4 e5 2. Nf3 *"),
            },
        )
        .unwrap()
        .id
    }

    fn profile(conn: &Connection, name: &str, executable: &str) -> EngineProfile {
        engine_profiles::register(
            conn,
            &EngineProfileInput {
                engine_id: name.into(),
                engine_name: name.into(),
                engine_version: Some("1".into()),
                engine_type: EngineType::Stockfish,
                executable_ref: executable.into(),
                backend: None,
                network_identity: None,
                network_path: None,
                options: BTreeMap::new(),
                metadata: None,
            },
        )
        .unwrap()
    }

    fn dataset(
        conn: &Connection,
        game_id: &str,
        profile_id: &str,
        policy: AnalysisPolicy,
    ) -> AnalysisDataset {
        create(
            conn,
            &AnalysisDatasetInput {
                game_id: game_id.into(),
                engine_profile_id: profile_id.into(),
                policy,
                label: None,
                force_new: false,
            },
        )
        .unwrap()
    }

    #[test]
    fn multiple_profiles_and_policies_remain_independent() {
        let conn = open_test_db();
        let game_id = game(&conn, "independent");
        let a = profile(&conn, "stockfish-a", "/tmp/a");
        let b = profile(&conn, "stockfish-b", "/tmp/b");
        let quick = dataset(&conn, &game_id, &a.id, AnalysisPolicy::quick());
        let deep = dataset(&conn, &game_id, &a.id, AnalysisPolicy::deep());
        let other = dataset(&conn, &game_id, &b.id, AnalysisPolicy::quick());
        assert_ne!(quick.id, deep.id);
        assert_ne!(quick.id, other.id);
        assert_eq!(list_for_game(&conn, &game_id).unwrap().len(), 3);
        assert_eq!(
            get(&conn, &deep.id).unwrap().policy.requested_depth,
            Some(26)
        );
    }

    #[test]
    fn same_configuration_is_idempotent_but_force_new_is_allowed() {
        let conn = open_test_db();
        let game_id = game(&conn, "idempotent");
        let profile = profile(&conn, "stockfish", "/tmp/sf");
        let first = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::standard());
        let second = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::standard());
        assert_eq!(first.id, second.id);
        let forced = create(
            &conn,
            &AnalysisDatasetInput {
                game_id: game_id.clone(),
                engine_profile_id: profile.id.clone(),
                policy: AnalysisPolicy::standard(),
                label: Some("second run".into()),
                force_new: true,
            },
        )
        .unwrap();
        assert_ne!(forced.id, first.id);
        assert_eq!(list_for_game(&conn, &game_id).unwrap().len(), 2);
    }

    #[test]
    fn status_transitions_prevent_accidental_completion() {
        let conn = open_test_db();
        let game_id = game(&conn, "status");
        let profile = profile(&conn, "stockfish", "/tmp/sf");
        let dataset = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::quick());

        let running = update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();
        assert_eq!(running.status, AnalysisStatus::Running);
        let cancelled = update_status(&conn, &dataset.id, AnalysisStatus::Cancelled).unwrap();
        assert_eq!(cancelled.status, AnalysisStatus::Cancelled);
        assert!(update_status(&conn, &dataset.id, AnalysisStatus::Completed).is_err());
        assert_eq!(
            get(&conn, &dataset.id).unwrap().status,
            AnalysisStatus::Cancelled
        );
        update_status(&conn, &dataset.id, AnalysisStatus::Queued).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::PartiallyAnalysed).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();

        let running = update_status(&conn, &dataset.id, AnalysisStatus::Stale).unwrap();
        assert_eq!(running.status, AnalysisStatus::Stale);
        update_status(&conn, &dataset.id, AnalysisStatus::Queued).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();
        let partial = update_status(&conn, &dataset.id, AnalysisStatus::PartiallyAnalysed).unwrap();
        assert_eq!(partial.status, AnalysisStatus::PartiallyAnalysed);
        let complete = update_status(&conn, &dataset.id, AnalysisStatus::Completed).unwrap();
        assert_eq!(complete.status, AnalysisStatus::Completed);
        assert!(complete.completed_at.is_some());
    }

    #[test]
    fn new_and_failed_datasets_can_be_queued_but_terminal_states_cannot_be_forced_complete() {
        let conn = open_test_db();
        let game_id = game(&conn, "queue");
        let profile = profile(&conn, "stockfish", "/tmp/sf");
        let dataset = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::quick());
        let queued = update_status(&conn, &dataset.id, AnalysisStatus::Queued).unwrap();
        assert_eq!(queued.status, AnalysisStatus::Queued);
        update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Failed).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Queued).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Running).unwrap();
        update_status(&conn, &dataset.id, AnalysisStatus::Cancelled).unwrap();
        assert!(update_status(&conn, &dataset.id, AnalysisStatus::Completed).is_err());
    }

    #[test]
    fn incomplete_datasets_are_findable() {
        let conn = open_test_db();
        let game_id = game(&conn, "incomplete");
        let profile = profile(&conn, "stockfish", "/tmp/sf");
        let a = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::quick());
        let b = dataset(&conn, &game_id, &profile.id, AnalysisPolicy::standard());
        update_status(&conn, &a.id, AnalysisStatus::Running).unwrap();
        update_status(&conn, &b.id, AnalysisStatus::Cancelled).unwrap();
        let ids: Vec<String> = list_incomplete(&conn)
            .unwrap()
            .into_iter()
            .map(|d| d.id)
            .collect();
        assert_eq!(ids, vec![a.id]);
    }
}

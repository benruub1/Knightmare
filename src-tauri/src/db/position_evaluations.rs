// Position evaluations and append-only checkpoints.
//
// A position_evaluations row is the stable aggregate for one position inside
// one analysis dataset. Every completed or interrupted search is stored as an
// evaluation_checkpoints row instead of overwriting the aggregate. This keeps
// depth history while allowing one explicit latest checkpoint and one accepted
// checkpoint per position. Checkpoints inherit all ownership from their
// dataset, so evaluations from different profiles can never share a row.

use rusqlite::{params, Connection, OptionalExtension};

use super::analysis_datasets;
use super::types::{
    AnalysisDataset, AnalysisPolicy, EvaluationCheckpoint, EvaluationCheckpointInput,
    PositionEvaluationSummary, PositionStub,
};
use super::{now_ms, validate_fen_structure};

const CHECKPOINT_SELECT: &str = "SELECT id, analysis_id, evaluation_id, game_id,
  engine_profile_id, position_key, score_type, cp, mate, perspective, depth, sel_depth,
  nodes, time_ms, multipv, pv_json, search_completed, acceptance, acceptance_reason,
  is_latest, is_accepted, created_at FROM evaluation_checkpoints";

pub struct AcceptanceDecision {
    pub acceptance: &'static str,
    pub reason: String,
    pub accepted: bool,
}

/// Policy acceptance is explicit and independent of depth ranking:
/// - interrupted/incomplete searches are never accepted;
/// - `minDepth` is always required;
/// - a requested depth is sufficient only when achieved;
/// - when no depth target exists, requested nodes/time become the effort target;
/// - an explicit `accept` may override a target, but never completeness.
pub fn acceptance_for(
    policy: &AnalysisPolicy,
    depth: u32,
    nodes: Option<u64>,
    time_ms: Option<u64>,
    completed: bool,
    explicit: Option<bool>,
) -> AcceptanceDecision {
    acceptance_for_score(policy, depth, nodes, time_ms, completed, explicit, None)
}

/// Same policy decision with the score available, so a terminal checkmate
/// (`mate == 0`) is accepted regardless of the searched depth or effort.
pub fn acceptance_for_score(
    policy: &AnalysisPolicy,
    depth: u32,
    nodes: Option<u64>,
    time_ms: Option<u64>,
    completed: bool,
    explicit: Option<bool>,
    mate: Option<i32>,
) -> AcceptanceDecision {
    if !completed {
        return AcceptanceDecision {
            acceptance: "interrupted",
            reason: "search did not complete".into(),
            accepted: false,
        };
    }
    if explicit == Some(false) {
        return AcceptanceDecision {
            acceptance: "rejected",
            reason: "explicitly rejected".into(),
            accepted: false,
        };
    }
    if mate == Some(0) {
        return AcceptanceDecision {
            acceptance: "accepted",
            reason: "checkmate position is terminal".into(),
            accepted: true,
        };
    }
    if let Some(min) = policy.min_depth {
        if depth < min {
            return AcceptanceDecision {
                acceptance: "below-target",
                reason: format!("depth {depth} is below minimum depth {min}"),
                accepted: false,
            };
        }
    }
    if explicit == Some(true) {
        return AcceptanceDecision {
            acceptance: "accepted",
            reason: "explicitly accepted".into(),
            accepted: true,
        };
    }
    if let Some(target) = policy.requested_depth {
        if depth < target {
            return AcceptanceDecision {
                acceptance: "below-target",
                reason: format!("depth {depth} is below requested depth {target}"),
                accepted: false,
            };
        }
    } else if let Some(target_nodes) = policy.requested_nodes {
        if nodes.unwrap_or(0) < target_nodes {
            return AcceptanceDecision {
                acceptance: "below-target",
                reason: format!(
                    "{} nodes is below requested nodes {target_nodes}",
                    nodes.unwrap_or(0)
                ),
                accepted: false,
            };
        }
    } else if let Some(target_time) = policy.requested_time_ms {
        if time_ms.unwrap_or(0) < target_time {
            return AcceptanceDecision {
                acceptance: "below-target",
                reason: format!(
                    "{} ms is below requested time {target_time}",
                    time_ms.unwrap_or(0)
                ),
                accepted: false,
            };
        }
    }
    AcceptanceDecision {
        acceptance: "accepted",
        reason: "policy target satisfied".into(),
        accepted: true,
    }
}

fn parse_pv(raw: &str) -> Result<Vec<String>, String> {
    serde_json::from_str(raw).map_err(|e| format!("invalid checkpoint PV: {e}"))
}

fn row_to_checkpoint(row: &rusqlite::Row<'_>) -> rusqlite::Result<EvaluationCheckpoint> {
    let score_type: String = row.get(6)?;
    let cp: Option<i32> = row.get(7)?;
    let mate: Option<i32> = row.get(8)?;
    let pv_json: String = row.get(15)?;
    Ok(EvaluationCheckpoint {
        id: row.get(0)?,
        analysis_id: row.get(1)?,
        evaluation_id: row.get(2)?,
        game_id: row.get(3)?,
        engine_profile_id: row.get(4)?,
        position_key: row.get(5)?,
        cp: if score_type == "cp" { cp } else { None },
        mate: if score_type == "mate" { mate } else { None },
        perspective: row.get(9)?,
        depth: row.get(10)?,
        sel_depth: row.get(11)?,
        nodes: row.get(12)?,
        time_ms: row.get(13)?,
        multipv: row.get(14)?,
        pv: parse_pv(&pv_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                15,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        search_completed: row.get::<_, i64>(16)? != 0,
        acceptance: row.get(17)?,
        acceptance_reason: row.get(18)?,
        is_latest: row.get::<_, i64>(19)? != 0,
        is_accepted: row.get::<_, i64>(20)? != 0,
        created_at: row.get(21)?,
    })
}

fn get_checkpoint(conn: &Connection, id: &str) -> Result<EvaluationCheckpoint, String> {
    conn.query_row(
        &format!("{CHECKPOINT_SELECT} WHERE id = ?1"),
        params![id],
        row_to_checkpoint,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("evaluation checkpoint not found: {id}"))
}

fn validate_score(input: &EvaluationCheckpointInput) -> Result<(), String> {
    match (input.cp, input.mate) {
        (Some(_), None) | (None, Some(_)) => Ok(()),
        _ => Err("exactly one of cp or mate is required".into()),
    }
}

fn ensure_evaluation(
    conn: &Connection,
    dataset: &AnalysisDataset,
    input: &EvaluationCheckpointInput,
) -> Result<String, String> {
    if let Some(existing) = conn
        .query_row(
            "SELECT id, fen FROM position_evaluations WHERE analysis_id = ?1 AND position_key = ?2",
            params![input.analysis_id, input.position_key],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?
    {
        if existing.1 != input.fen {
            return Err(format!(
                "position key '{}' is already stored with a different FEN",
                input.position_key
            ));
        }
        return Ok(existing.0);
    }
    let now = now_ms();
    conn.query_row(
        "INSERT INTO position_evaluations
           (game_id, analysis_id, engine_profile_id, position_key, fen, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
         RETURNING id",
        params![
            dataset.game_id,
            dataset.id,
            dataset.engine_profile_id,
            input.position_key,
            input.fen,
            now
        ],
        |row| row.get(0),
    )
    .map_err(|e| e.to_string())
}

/// Save one search checkpoint. The outer transaction covers the aggregate,
/// latest/accepted flags, and the history row, so failures never leave a
/// partially accepted evaluation.
pub fn save_checkpoint(
    conn: &Connection,
    input: &EvaluationCheckpointInput,
) -> Result<EvaluationCheckpoint, String> {
    validate_fen_structure(&input.fen)?;
    if input.position_key.trim().is_empty() {
        return Err("position key cannot be empty".into());
    }
    validate_score(input)?;
    let dataset = analysis_datasets::get(conn, &input.analysis_id)?;
    if dataset.identity_model != "legacy" {
        return Err(
            "occurrence analyses must be saved through the explicit game-analysis save".into(),
        );
    }
    let decision = acceptance_for_score(
        &dataset.policy,
        input.depth,
        input.nodes,
        input.time_ms,
        input.search_completed,
        input.accept,
        input.mate,
    );

    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    let evaluation_id = ensure_evaluation(&tx, &dataset, input)?;
    if decision.accepted {
        tx.execute(
            "UPDATE evaluation_checkpoints
             SET is_accepted = 0,
                 acceptance = CASE WHEN acceptance = 'accepted' THEN 'superseded' ELSE acceptance END
             WHERE evaluation_id = ?1 AND is_accepted = 1",
            params![evaluation_id],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.execute(
        "UPDATE evaluation_checkpoints SET is_latest = 0 WHERE evaluation_id = ?1",
        params![evaluation_id],
    )
    .map_err(|e| e.to_string())?;
    let pv_json = serde_json::to_string(&input.pv)
        .map_err(|e| format!("cannot serialize principal variation: {e}"))?;
    let now = now_ms();
    let id: String = tx
        .query_row(
            "INSERT INTO evaluation_checkpoints
               (analysis_id, evaluation_id, game_id, engine_profile_id, position_key,
                score_type, cp, mate, perspective, depth, sel_depth, nodes, time_ms,
                multipv, pv_json, search_completed, acceptance, acceptance_reason,
                is_latest, is_accepted, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'white', ?9, ?10, ?11, ?12,
                     ?13, ?14, ?15, ?16, ?17, 1, ?18, ?19)
             RETURNING id",
            params![
                dataset.id,
                evaluation_id,
                dataset.game_id,
                dataset.engine_profile_id,
                input.position_key,
                if input.cp.is_some() { "cp" } else { "mate" },
                input.cp,
                input.mate,
                input.depth,
                input.sel_depth,
                input.nodes,
                input.time_ms,
                input.multipv.unwrap_or(1),
                pv_json,
                if input.search_completed { 1 } else { 0 },
                decision.acceptance,
                decision.reason,
                if decision.accepted { 1 } else { 0 },
                now,
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE position_evaluations SET updated_at = ?2 WHERE id = ?1",
        params![evaluation_id, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    get_checkpoint(conn, &id)
}

/// Explicitly accept an existing completed checkpoint. This is the override
/// for "best accepted" when policy/number ranking is not the user's choice;
/// interrupted searches remain unacceptable.
pub fn accept_checkpoint(conn: &Connection, id: &str) -> Result<EvaluationCheckpoint, String> {
    let checkpoint = get_checkpoint(conn, id)?;
    if !checkpoint.search_completed {
        return Err("an interrupted search cannot be accepted".into());
    }
    if checkpoint.is_accepted {
        return Ok(checkpoint);
    }
    let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE evaluation_checkpoints
         SET is_accepted = 0,
             acceptance = CASE WHEN acceptance = 'accepted' THEN 'superseded' ELSE acceptance END
         WHERE evaluation_id = ?1 AND is_accepted = 1",
        params![checkpoint.evaluation_id],
    )
    .map_err(|e| e.to_string())?;
    let now = now_ms();
    tx.execute(
        "UPDATE evaluation_checkpoints
         SET is_accepted = 1, acceptance = 'accepted', acceptance_reason = 'explicitly accepted'
         WHERE id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    tx.execute(
        "UPDATE position_evaluations SET updated_at = ?2 WHERE id = ?1",
        params![checkpoint.evaluation_id, now],
    )
    .map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    get_checkpoint(conn, id)
}

pub fn latest(
    conn: &Connection,
    analysis_id: &str,
    position_key: &str,
) -> Result<Option<EvaluationCheckpoint>, String> {
    conn.query_row(
        &format!(
            "{CHECKPOINT_SELECT} WHERE analysis_id = ?1 AND position_key = ?2 AND is_latest = 1"
        ),
        params![analysis_id, position_key],
        row_to_checkpoint,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn accepted(
    conn: &Connection,
    analysis_id: &str,
    position_key: &str,
) -> Result<Option<EvaluationCheckpoint>, String> {
    conn.query_row(
        &format!(
            "{CHECKPOINT_SELECT} WHERE analysis_id = ?1 AND position_key = ?2 AND is_accepted = 1"
        ),
        params![analysis_id, position_key],
        row_to_checkpoint,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Highest-depth retained checkpoint for one position across every dataset
/// belonging to the same game and engine profile. A completed search always
/// outranks an interrupted one; among equals the newest checkpoint wins.
/// This is a read-side view only: it never changes M4 acceptance flags.
pub fn best_for_game(
    conn: &Connection,
    game_id: &str,
    engine_profile_id: &str,
    position_key: &str,
) -> Result<Option<EvaluationCheckpoint>, String> {
    conn.query_row(
        &format!(
            "{CHECKPOINT_SELECT}
             WHERE game_id = ?1 AND engine_profile_id = ?2 AND position_key = ?3
               AND acceptance != 'rejected'
             ORDER BY search_completed DESC, depth DESC, created_at DESC, rowid DESC
             LIMIT 1"
        ),
        params![game_id, engine_profile_id, position_key],
        row_to_checkpoint,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Batch form of [`best_for_game`] used by the analysis view; results keep the
/// caller's position order and omit positions with no retained checkpoint.
pub fn best_for_game_positions(
    conn: &Connection,
    game_id: &str,
    engine_profile_id: &str,
    position_keys: &[String],
) -> Result<Vec<EvaluationCheckpoint>, String> {
    let mut out = Vec::new();
    for position_key in position_keys {
        if let Some(checkpoint) = best_for_game(conn, game_id, engine_profile_id, position_key)? {
            out.push(checkpoint);
        }
    }
    Ok(out)
}

/// Every legacy position-keyed checkpoint for one analysis, in creation order.
/// This is the read-only compatibility path for analyses created before
/// occurrence-based persistence. It is never converted into ply-keyed data.
pub fn for_analysis(
    conn: &Connection,
    analysis_id: &str,
) -> Result<Vec<EvaluationCheckpoint>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{CHECKPOINT_SELECT} WHERE analysis_id = ?1 ORDER BY created_at, rowid"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![analysis_id], row_to_checkpoint)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn history(
    conn: &Connection,
    analysis_id: &str,
    position_key: &str,
) -> Result<Vec<EvaluationCheckpoint>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{CHECKPOINT_SELECT} WHERE analysis_id = ?1 AND position_key = ?2
             ORDER BY created_at DESC, rowid DESC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![analysis_id, position_key], row_to_checkpoint)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn missing_positions(
    conn: &Connection,
    analysis_id: &str,
    positions: &[PositionStub],
) -> Result<Vec<PositionStub>, String> {
    let mut out = Vec::new();
    for position in positions {
        let exists: bool = conn
            .query_row(
                "SELECT 1 FROM position_evaluations WHERE analysis_id = ?1 AND position_key = ?2",
                params![analysis_id, position.position_key],
                |_| Ok(true),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .unwrap_or(false);
        if !exists {
            out.push(position.clone());
        }
    }
    Ok(out)
}

fn classification_status(state: &str) -> &'static str {
    match state {
        "sufficient" => "evaluated",
        "below-target" => "provisional",
        _ => "pending",
    }
}

/// Position summaries whose accepted (or, before any acceptance, latest) depth
/// is below `target_depth`. Used by incremental analysis to find work.
pub fn requiring_depth(
    conn: &Connection,
    analysis_id: &str,
    target_depth: u32,
) -> Result<Vec<PositionEvaluationSummary>, String> {
    analysis_datasets::get(conn, analysis_id)?;
    let mut stmt = conn
        .prepare(
            "SELECT pe.position_key, pe.fen,
               (SELECT c.id FROM evaluation_checkpoints c
                 WHERE c.evaluation_id = pe.id AND c.is_latest = 1) AS latest_id,
               (SELECT c.id FROM evaluation_checkpoints c
                 WHERE c.evaluation_id = pe.id AND c.is_accepted = 1) AS accepted_id,
               (SELECT c.depth FROM evaluation_checkpoints c
                 WHERE c.evaluation_id = pe.id AND c.is_latest = 1) AS latest_depth,
               (SELECT c.depth FROM evaluation_checkpoints c
                 WHERE c.evaluation_id = pe.id AND c.is_accepted = 1) AS accepted_depth
             FROM position_evaluations pe
             WHERE pe.analysis_id = ?1
               AND CASE
                 WHEN EXISTS (
                   SELECT 1 FROM evaluation_checkpoints c
                   WHERE c.evaluation_id = pe.id AND c.is_accepted = 1
                 ) THEN (
                   SELECT c.mate FROM evaluation_checkpoints c
                   WHERE c.evaluation_id = pe.id AND c.is_accepted = 1
                 )
                 ELSE (
                   SELECT c.mate FROM evaluation_checkpoints c
                   WHERE c.evaluation_id = pe.id AND c.is_latest = 1
                 )
               END IS NOT 0
             ORDER BY pe.position_key",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![analysis_id], |row| {
            let latest_depth: Option<u32> = row.get(4)?;
            let accepted_depth: Option<u32> = row.get(5)?;
            Ok(PositionEvaluationSummary {
                analysis_id: analysis_id.to_string(),
                position_key: row.get(0)?,
                fen: row.get(1)?,
                latest_checkpoint_id: row.get(2)?,
                accepted_checkpoint_id: row.get(3)?,
                latest_depth,
                accepted_depth,
                state: if accepted_depth.is_some() {
                    "sufficient".into()
                } else {
                    "below-target".into()
                },
                status: if accepted_depth.is_some() {
                    "evaluated"
                } else {
                    "provisional"
                }
                .into(),
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for row in rows {
        let summary = row.map_err(|e| e.to_string())?;
        let depth = summary.accepted_depth.or(summary.latest_depth).unwrap_or(0);
        if depth < target_depth {
            out.push(summary);
        }
    }
    Ok(out)
}

pub fn summary(
    conn: &Connection,
    analysis_id: &str,
    position_key: &str,
) -> Result<PositionEvaluationSummary, String> {
    let row = conn
        .query_row(
            "SELECT pe.fen,
               (SELECT c.id FROM evaluation_checkpoints c WHERE c.evaluation_id = pe.id AND c.is_latest = 1),
               (SELECT c.id FROM evaluation_checkpoints c WHERE c.evaluation_id = pe.id AND c.is_accepted = 1),
               (SELECT c.depth FROM evaluation_checkpoints c WHERE c.evaluation_id = pe.id AND c.is_latest = 1),
               (SELECT c.depth FROM evaluation_checkpoints c WHERE c.evaluation_id = pe.id AND c.is_accepted = 1)
             FROM position_evaluations pe WHERE pe.analysis_id = ?1 AND pe.position_key = ?2",
            params![analysis_id, position_key],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, Option<u32>>(3)?,
                    row.get::<_, Option<u32>>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| format!("position evaluation not found: {position_key}"))?;
    let state = if row.4.is_some() {
        "sufficient".to_string()
    } else {
        "below-target".to_string()
    };
    Ok(PositionEvaluationSummary {
        analysis_id: analysis_id.to_string(),
        position_key: position_key.to_string(),
        fen: row.0,
        latest_checkpoint_id: row.1,
        accepted_checkpoint_id: row.2,
        latest_depth: row.3,
        accepted_depth: row.4,
        status: classification_status(&state).into(),
        state,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::collections;
    use crate::db::types::{AnalysisDatasetInput, EngineProfileInput, EngineType, GameInput};
    use crate::db::{analysis_datasets, engine_profiles, open_test_db};
    use std::collections::BTreeMap;

    const FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const KEY: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -";

    fn setup(policy: AnalysisPolicy) -> (Connection, AnalysisDataset) {
        let conn = open_test_db();
        let game = collections::create_game(
            &conn,
            None,
            &GameInput {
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
                pgn: "1. e4 *".into(),
            },
        )
        .unwrap();
        let profile = engine_profiles::register(
            &conn,
            &EngineProfileInput {
                engine_id: "stockfish".into(),
                engine_name: "Stockfish".into(),
                engine_version: Some("17".into()),
                engine_type: EngineType::Stockfish,
                executable_ref: "/tmp/sf".into(),
                backend: None,
                network_identity: None,
                network_path: None,
                options: BTreeMap::new(),
                metadata: None,
            },
        )
        .unwrap();
        let dataset = analysis_datasets::create(
            &conn,
            &AnalysisDatasetInput {
                game_id: game.id,
                engine_profile_id: profile.id,
                policy,
                label: None,
                force_new: false,
            },
        )
        .unwrap();
        (conn, dataset)
    }

    fn checkpoint(
        conn: &Connection,
        dataset: &AnalysisDataset,
        key: &str,
        fen: &str,
        depth: u32,
        cp: i32,
        completed: bool,
    ) -> EvaluationCheckpoint {
        save_checkpoint(
            conn,
            &EvaluationCheckpointInput {
                analysis_id: dataset.id.clone(),
                position_key: key.into(),
                fen: fen.into(),
                cp: Some(cp),
                mate: None,
                depth,
                sel_depth: None,
                nodes: Some(depth as u64 * 1000),
                time_ms: Some(depth as u64 * 10),
                multipv: Some(1),
                pv: vec!["e2e4".into()],
                search_completed: completed,
                accept: None,
            },
        )
        .unwrap()
    }

    #[test]
    fn depths_coexist_and_history_is_retained() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        checkpoint(&conn, &dataset, KEY, FEN, 18, 25, true);
        checkpoint(&conn, &dataset, KEY, FEN, 22, 30, true);
        let history = history(&conn, &dataset.id, KEY).unwrap();
        assert_eq!(history.len(), 3);
        let depths: Vec<u32> = history.iter().map(|c| c.depth).collect();
        assert!(depths.contains(&14) && depths.contains(&18) && depths.contains(&22));
        assert_eq!(latest(&conn, &dataset.id, KEY).unwrap().unwrap().depth, 22);
    }

    #[test]
    fn acceptance_uses_policy_not_just_the_latest_depth() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        assert_eq!(
            accepted(&conn, &dataset.id, KEY).unwrap().unwrap().depth,
            14
        );
        checkpoint(&conn, &dataset, KEY, FEN, 18, 25, true);
        assert_eq!(
            accepted(&conn, &dataset.id, KEY).unwrap().unwrap().depth,
            18
        );
        checkpoint(&conn, &dataset, KEY, FEN, 10, 5, true);
        let latest = latest(&conn, &dataset.id, KEY).unwrap().unwrap();
        let accepted = accepted(&conn, &dataset.id, KEY).unwrap().unwrap();
        assert_eq!(latest.depth, 10);
        assert_eq!(accepted.depth, 18);
        assert_eq!(
            summary(&conn, &dataset.id, KEY).unwrap().state,
            "sufficient"
        );
    }

    #[test]
    fn best_for_game_selects_the_deepest_completed_checkpoint_across_datasets() {
        let (conn, quick) = setup(AnalysisPolicy::quick());
        let deep = analysis_datasets::create(
            &conn,
            &AnalysisDatasetInput {
                game_id: quick.game_id.clone(),
                engine_profile_id: quick.engine_profile_id.clone(),
                policy: AnalysisPolicy::deep(),
                label: Some("deep".into()),
                force_new: false,
            },
        )
        .unwrap();
        checkpoint(&conn, &quick, KEY, FEN, 14, 10, true);
        checkpoint(&conn, &deep, KEY, FEN, 26, 20, true);
        checkpoint(&conn, &quick, KEY, FEN, 18, 30, true);

        let best = best_for_game(&conn, &quick.game_id, &quick.engine_profile_id, KEY)
            .unwrap()
            .unwrap();
        assert_eq!(best.depth, 26);
        assert_eq!(best.analysis_id, deep.id);
    }

    #[test]
    fn best_for_game_prefers_completed_and_isolates_profiles() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        checkpoint(&conn, &dataset, KEY, FEN, 22, 10, false);
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        let best = best_for_game(&conn, &dataset.game_id, &dataset.engine_profile_id, KEY)
            .unwrap()
            .unwrap();
        assert_eq!(best.depth, 14);
        assert!(best.search_completed);

        let other = engine_profiles::register(
            &conn,
            &EngineProfileInput {
                engine_id: "stockfish-other".into(),
                engine_name: "Stockfish Other".into(),
                engine_version: Some("17".into()),
                engine_type: EngineType::Stockfish,
                executable_ref: "/tmp/sf-other".into(),
                backend: None,
                network_identity: None,
                network_path: None,
                options: BTreeMap::new(),
                metadata: None,
            },
        )
        .unwrap();
        let other_dataset = analysis_datasets::create(
            &conn,
            &AnalysisDatasetInput {
                game_id: dataset.game_id.clone(),
                engine_profile_id: other.id.clone(),
                policy: AnalysisPolicy::quick(),
                label: None,
                force_new: false,
            },
        )
        .unwrap();
        checkpoint(&conn, &other_dataset, KEY, FEN, 30, 0, true);
        let isolated = best_for_game(&conn, &dataset.game_id, &dataset.engine_profile_id, KEY)
            .unwrap()
            .unwrap();
        assert_eq!(isolated.depth, 14);

        let keys = vec![KEY.to_string(), "missing".into()];
        let batch =
            best_for_game_positions(&conn, &dataset.game_id, &dataset.engine_profile_id, &keys)
                .unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].depth, 14);
    }

    #[test]
    fn best_for_game_skips_explicitly_rejected_checkpoints() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        let rejected = save_checkpoint(
            &conn,
            &EvaluationCheckpointInput {
                analysis_id: dataset.id.clone(),
                position_key: KEY.into(),
                fen: FEN.into(),
                cp: Some(10),
                mate: None,
                depth: 30,
                sel_depth: None,
                nodes: Some(30_000),
                time_ms: Some(300),
                multipv: Some(1),
                pv: vec!["e2e4".into()],
                search_completed: true,
                accept: Some(false),
            },
        )
        .unwrap();
        assert_eq!(rejected.acceptance, "rejected");
        assert!(!rejected.is_accepted);

        let best = best_for_game(&conn, &dataset.game_id, &dataset.engine_profile_id, KEY)
            .unwrap()
            .unwrap();
        assert_eq!(best.depth, 14);
        assert_eq!(best.acceptance, "accepted");
    }

    #[test]
    fn interrupted_or_below_target_searches_are_not_accepted() {
        let (conn, dataset) = setup(AnalysisPolicy::standard());
        checkpoint(&conn, &dataset, KEY, FEN, 12, 0, true);
        assert!(accepted(&conn, &dataset.id, KEY).unwrap().is_none());
        checkpoint(&conn, &dataset, KEY, FEN, 20, 0, false);
        assert!(accepted(&conn, &dataset.id, KEY).unwrap().is_none());
        let latest = latest(&conn, &dataset.id, KEY).unwrap().unwrap();
        assert_eq!(latest.acceptance, "interrupted");
        assert_eq!(
            summary(&conn, &dataset.id, KEY).unwrap().state,
            "below-target"
        );
    }

    #[test]
    fn explicit_acceptance_can_override_a_policy_target() {
        let (conn, dataset) = setup(AnalysisPolicy::standard());
        let low = checkpoint(&conn, &dataset, KEY, FEN, 12, 0, true);
        assert!(!low.is_accepted);
        let chosen = accept_checkpoint(&conn, &low.id).unwrap();
        assert!(chosen.is_accepted);
        assert_eq!(
            accepted(&conn, &dataset.id, KEY).unwrap().unwrap().id,
            low.id
        );
        assert_eq!(
            history(&conn, &dataset.id, KEY).unwrap()[0].acceptance,
            "accepted"
        );
        let summary = summary(&conn, &dataset.id, KEY).unwrap();
        assert_eq!(summary.state, "sufficient");
        assert_eq!(summary.status, "evaluated");
    }

    #[test]
    fn time_and_node_policies_are_explicit_effort_targets() {
        let time_policy = AnalysisPolicy {
            name: "custom".into(),
            requested_depth: None,
            requested_time_ms: Some(5000),
            requested_nodes: None,
            min_depth: Some(8),
        };
        let below = acceptance_for(&time_policy, 7, None, Some(5000), true, None);
        assert!(!below.accepted);
        assert_eq!(below.acceptance, "below-target");
        let accepted = acceptance_for(&time_policy, 8, None, Some(5000), true, None);
        assert!(accepted.accepted);

        let node_policy = AnalysisPolicy {
            name: "custom".into(),
            requested_depth: None,
            requested_time_ms: None,
            requested_nodes: Some(1000),
            min_depth: None,
        };
        assert!(!acceptance_for(&node_policy, 30, Some(999), None, true, None).accepted);
        assert!(acceptance_for(&node_policy, 30, Some(1000), None, true, None).accepted);
        assert!(!acceptance_for(&node_policy, 30, Some(1000), None, false, None).accepted);
    }

    #[test]
    fn terminal_checkmate_is_accepted_regardless_of_policy_targets() {
        let (conn, dataset) = setup(AnalysisPolicy::standard());
        let mate = save_checkpoint(
            &conn,
            &EvaluationCheckpointInput {
                analysis_id: dataset.id.clone(),
                position_key: KEY.into(),
                fen: FEN.into(),
                cp: None,
                mate: Some(0),
                depth: 0,
                sel_depth: None,
                nodes: Some(0),
                time_ms: Some(0),
                multipv: Some(1),
                pv: Vec::new(),
                search_completed: true,
                accept: None,
            },
        )
        .unwrap();
        assert_eq!(mate.acceptance, "accepted");
        assert_eq!(
            mate.acceptance_reason.as_deref(),
            Some("checkmate position is terminal")
        );
        assert!(mate.is_accepted);
        assert_eq!(
            accepted(&conn, &dataset.id, KEY).unwrap().unwrap().id,
            mate.id
        );
        assert!(
            requiring_depth(&conn, &dataset.id, 20).unwrap().is_empty(),
            "a terminal mate evaluation requires no further depth"
        );
    }

    #[test]
    fn missing_and_deeper_positions_are_findable() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        let other_fen = "8/8/4k3/8/8/4K3/4P3/8 w - - 0 1";
        let other_key = "8/8/4k3/8/8/4K3/4P3/8 w - -";
        checkpoint(&conn, &dataset, KEY, FEN, 14, 0, true);
        let missing = missing_positions(
            &conn,
            &dataset.id,
            &[
                PositionStub {
                    position_key: KEY.into(),
                    fen: FEN.into(),
                },
                PositionStub {
                    position_key: other_key.into(),
                    fen: other_fen.into(),
                },
            ],
        )
        .unwrap();
        assert_eq!(missing.len(), 1);
        assert_eq!(missing[0].position_key, other_key);

        save_checkpoint(
            &conn,
            &EvaluationCheckpointInput {
                analysis_id: dataset.id.clone(),
                position_key: other_key.into(),
                fen: other_fen.into(),
                cp: Some(0),
                mate: None,
                depth: 9,
                sel_depth: None,
                nodes: None,
                time_ms: None,
                multipv: None,
                pv: Vec::new(),
                search_completed: true,
                accept: None,
            },
        )
        .unwrap();
        let requiring = requiring_depth(&conn, &dataset.id, 14).unwrap();
        assert_eq!(requiring.len(), 1);
        assert_eq!(requiring[0].position_key, other_key);
    }

    #[test]
    fn profiles_never_share_evaluations() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        let profile_b = engine_profiles::register(
            &conn,
            &EngineProfileInput {
                engine_id: "lc0".into(),
                engine_name: "Lc0".into(),
                engine_version: Some("1".into()),
                engine_type: EngineType::Lc0,
                executable_ref: "/tmp/lc0".into(),
                backend: None,
                network_identity: Some("sha256:net".into()),
                network_path: None,
                options: BTreeMap::new(),
                metadata: None,
            },
        )
        .unwrap();
        let dataset_b = analysis_datasets::create(
            &conn,
            &AnalysisDatasetInput {
                game_id: dataset.game_id.clone(),
                engine_profile_id: profile_b.id,
                policy: AnalysisPolicy::quick(),
                label: None,
                force_new: false,
            },
        )
        .unwrap();
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        assert!(accepted(&conn, &dataset_b.id, KEY).unwrap().is_none());
        assert_eq!(history(&conn, &dataset_b.id, KEY).unwrap().len(), 0);
    }

    #[test]
    fn deleting_a_game_cascades_analysis_rows() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        collections::delete_game(&conn, &dataset.game_id).unwrap();
        let dataset_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM analysis_datasets", [], |r| r.get(0))
            .unwrap();
        let eval_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM position_evaluations", [], |r| {
                r.get(0)
            })
            .unwrap();
        let checkpoint_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM evaluation_checkpoints", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!((dataset_count, eval_count, checkpoint_count), (0, 0, 0));
    }

    #[test]
    fn failed_checkpoint_insert_rolls_back_latest_and_accepted_flags() {
        let (conn, dataset) = setup(AnalysisPolicy::quick());
        let old = checkpoint(&conn, &dataset, KEY, FEN, 14, 20, true);
        conn.execute_batch(
            "CREATE TRIGGER fail_checkpoint BEFORE INSERT ON evaluation_checkpoints
             BEGIN SELECT RAISE(ABORT, 'forced failure'); END;",
        )
        .unwrap();
        let err = save_checkpoint(
            &conn,
            &EvaluationCheckpointInput {
                analysis_id: dataset.id.clone(),
                position_key: KEY.into(),
                fen: FEN.into(),
                cp: Some(10),
                mate: None,
                depth: 18,
                sel_depth: None,
                nodes: None,
                time_ms: None,
                multipv: None,
                pv: Vec::new(),
                search_completed: true,
                accept: None,
            },
        )
        .unwrap_err();
        assert!(err.contains("forced failure"));
        assert_eq!(latest(&conn, &dataset.id, KEY).unwrap().unwrap().id, old.id);
        assert_eq!(
            accepted(&conn, &dataset.id, KEY).unwrap().unwrap().id,
            old.id
        );
        assert_eq!(history(&conn, &dataset.id, KEY).unwrap().len(), 1);
    }
}

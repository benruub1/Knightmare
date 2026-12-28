// Occurrence-based analysis persistence.
//
// An occurrence analysis belongs to one exact main-line revision: starting FEN
// plus the ordered UCI moves. Evaluations are keyed by `(analysis_id, ply)`;
// FEN and position keys are diagnostics and are never used as identity. This
// module is deliberately separate from the legacy position-keyed tables:
// legacy datasets are read through `position_evaluations::for_analysis` and
// are never merged with occurrence analyses.

use std::collections::BTreeSet;

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::json;
use sha2::{Digest, Sha256};

use super::analysis_datasets;
use super::collections::{self, GameWriteOptions, ImportMeta};
use super::position_evaluations;
use super::types::{
    AnalysisDataset, AnalysisPolicy, AnalysisStatus, GameAnalysesBundle, GameAnalysisSaveInput,
    GameAnalysisSaveResult, GameRevision, GameRevisionInput, GameUpdateInput, NewGameAnalysisInput,
    OccurrenceCheckpointInput, OccurrenceEvaluationCheckpoint, ReusableAnalysisPrefix,
    ReusablePrefixInput, SelectedGameAnalysis,
};
use super::{engine_profiles, now_ms, players, validate_fen_structure};

const REVISION_SELECT: &str = "SELECT id, game_id, revision_key, start_fen,
  mainline_json, created_at FROM game_revisions";

const CHECKPOINT_SELECT: &str = "SELECT id, analysis_id, position_id, game_id,
  engine_profile_id, ply, fen, position_key, score_type, cp, mate, perspective,
  depth, sel_depth, nodes, time_ms, multipv, bestmove, pv_json, search_completed,
  acceptance, acceptance_reason, reused_from_checkpoint_id, is_latest,
  is_accepted, created_at FROM analysis_evaluation_checkpoints";

fn hash_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn normalize_moves(moves: &[String]) -> Result<Vec<String>, String> {
    moves
        .iter()
        .map(|mv| {
            let mv = mv.trim();
            if mv.is_empty() {
                return Err("main-line moves cannot be empty".into());
            }
            if mv.chars().any(char::is_whitespace) {
                return Err(format!("invalid main-line move '{mv}'"));
            }
            Ok(mv.to_string())
        })
        .collect()
}

/// Exact revision identity: starting position plus ordered main-line moves.
/// Metadata is intentionally absent, so renaming or rating a game never
/// invalidates its analyses.
pub fn revision_key(start_fen: &str, moves: &[String]) -> Result<String, String> {
    let moves = normalize_moves(moves)?;
    let canonical = json!({
        "version": 1,
        "startFen": start_fen.trim(),
        "moves": moves,
    });
    Ok(hash_hex(canonical.to_string().as_bytes()))
}

fn parse_moves(raw: &str) -> Result<Vec<String>, String> {
    serde_json::from_str(raw).map_err(|e| format!("invalid revision mainline: {e}"))
}

fn row_to_revision(row: &rusqlite::Row<'_>) -> rusqlite::Result<GameRevision> {
    let mainline_json: String = row.get(4)?;
    Ok(GameRevision {
        id: row.get(0)?,
        game_id: row.get(1)?,
        revision_key: row.get(2)?,
        start_fen: row.get(3)?,
        moves: parse_moves(&mainline_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        created_at: row.get(5)?,
    })
}

pub fn get_revision(conn: &Connection, id: &str) -> Result<GameRevision, String> {
    conn.query_row(
        &format!("{REVISION_SELECT} WHERE id = ?1"),
        params![id],
        row_to_revision,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("game revision not found: {id}"))
}

pub fn list_revisions(conn: &Connection, game_id: &str) -> Result<Vec<GameRevision>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{REVISION_SELECT} WHERE game_id = ?1 ORDER BY created_at, rowid"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![game_id], row_to_revision)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Find the exact revision or create it. Returns whether a new revision row was
/// created; prefix reuse is only allowed for a freshly created revision.
fn find_or_create_revision(
    conn: &Connection,
    game_id: &str,
    input: &GameRevisionInput,
) -> Result<(GameRevision, bool), String> {
    let start_fen = input.start_fen.trim();
    if start_fen.is_empty() {
        return Err("revision start FEN cannot be empty".into());
    }
    validate_fen_structure(start_fen)?;
    let moves = normalize_moves(&input.moves)?;
    let key = revision_key(start_fen, &moves)?;

    let existing = conn
        .query_row(
            &format!("{REVISION_SELECT} WHERE game_id = ?1 AND revision_key = ?2"),
            params![game_id, key],
            row_to_revision,
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(revision) = existing {
        return Ok((revision, false));
    }

    let mainline_json =
        serde_json::to_string(&moves).map_err(|e| format!("cannot serialize mainline: {e}"))?;
    let id: String = conn
        .query_row(
            "INSERT INTO game_revisions
               (game_id, revision_key, start_fen, mainline_json, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             RETURNING id",
            params![game_id, key, start_fen, mainline_json, now_ms()],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok((get_revision(conn, &id)?, true))
}

fn parse_pv(raw: &str) -> Result<Vec<String>, String> {
    serde_json::from_str(raw).map_err(|e| format!("invalid checkpoint PV: {e}"))
}

fn row_to_checkpoint(row: &rusqlite::Row<'_>) -> rusqlite::Result<OccurrenceEvaluationCheckpoint> {
    let score_type: String = row.get(8)?;
    let cp: Option<i32> = row.get(9)?;
    let mate: Option<i32> = row.get(10)?;
    let pv_json: String = row.get(18)?;
    Ok(OccurrenceEvaluationCheckpoint {
        id: row.get(0)?,
        analysis_id: row.get(1)?,
        position_id: row.get(2)?,
        game_id: row.get(3)?,
        engine_profile_id: row.get(4)?,
        ply: row.get::<_, i64>(5)? as u32,
        fen: row.get(6)?,
        position_key: row.get(7)?,
        cp: if score_type == "cp" { cp } else { None },
        mate: if score_type == "mate" { mate } else { None },
        perspective: row.get(11)?,
        depth: row.get::<_, i64>(12)? as u32,
        sel_depth: row.get::<_, Option<i64>>(13)?.map(|v| v as u32),
        nodes: row.get::<_, Option<i64>>(14)?.map(|v| v as u64),
        time_ms: row.get::<_, Option<i64>>(15)?.map(|v| v as u64),
        multipv: row.get::<_, i64>(16)? as u32,
        bestmove: row.get(17)?,
        pv: parse_pv(&pv_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                18,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        search_completed: row.get::<_, i64>(19)? != 0,
        acceptance: row.get(20)?,
        acceptance_reason: row.get(21)?,
        reused_from_checkpoint_id: row.get(22)?,
        is_latest: row.get::<_, i64>(23)? != 0,
        is_accepted: row.get::<_, i64>(24)? != 0,
        created_at: row.get(25)?,
    })
}

/// All occurrence checkpoints for one analysis in one batched query.
pub fn checkpoints_for_analysis(
    conn: &Connection,
    analysis_id: &str,
) -> Result<Vec<OccurrenceEvaluationCheckpoint>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{CHECKPOINT_SELECT} WHERE analysis_id = ?1 ORDER BY ply, created_at, rowid"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![analysis_id], row_to_checkpoint)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn ensure_position(
    conn: &Connection,
    analysis_id: &str,
    game_id: &str,
    checkpoint: &OccurrenceCheckpointInput,
) -> Result<String, String> {
    if checkpoint.fen.trim().is_empty() {
        return Err(format!("ply {} has an empty FEN", checkpoint.ply));
    }
    if checkpoint.position_key.trim().is_empty() {
        return Err(format!("ply {} has an empty position key", checkpoint.ply));
    }
    let now = now_ms();
    let id = conn
        .query_row(
            "INSERT INTO analysis_positions
               (analysis_id, game_id, ply, fen, position_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
             ON CONFLICT(analysis_id, ply) DO UPDATE SET
               fen = excluded.fen,
               position_key = excluded.position_key,
               updated_at = excluded.updated_at
             RETURNING id",
            params![
                analysis_id,
                game_id,
                checkpoint.ply as i64,
                checkpoint.fen.trim(),
                checkpoint.position_key.trim(),
                now
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(id)
}

fn insert_checkpoint(
    conn: &Connection,
    analysis_id: &str,
    position_id: &str,
    game_id: &str,
    profile_id: &str,
    policy: &AnalysisPolicy,
    checkpoint: &OccurrenceCheckpointInput,
) -> Result<(), String> {
    let (score_type, cp, mate) = match (checkpoint.cp, checkpoint.mate) {
        (Some(cp), None) => ("cp", Some(cp), None),
        (None, Some(mate)) => ("mate", None, Some(mate)),
        (None, None) => {
            return Err(format!(
                "ply {} has neither a centipawn nor a mate score",
                checkpoint.ply
            ))
        }
        (Some(_), Some(_)) => {
            return Err(format!(
                "ply {} has both a centipawn and a mate score",
                checkpoint.ply
            ))
        }
    };
    if checkpoint.multipv.unwrap_or(1) != 1 {
        return Err("multi-PV evaluations are not part of this persistence model".into());
    }
    let decision = position_evaluations::acceptance_for_score(
        policy,
        checkpoint.depth,
        checkpoint.nodes,
        checkpoint.time_ms,
        checkpoint.search_completed,
        None,
        mate,
    );
    let pv_json =
        serde_json::to_string(&checkpoint.pv).map_err(|e| format!("cannot encode PV: {e}"))?;
    let bestmove = checkpoint
        .bestmove
        .as_deref()
        .map(str::trim)
        .filter(|mv| !mv.is_empty());
    conn.execute(
        "INSERT INTO analysis_evaluation_checkpoints
           (analysis_id, position_id, game_id, engine_profile_id, ply, fen,
            position_key, score_type, cp, mate, perspective, depth, sel_depth,
            nodes, time_ms, multipv, bestmove, pv_json, search_completed,
            acceptance, acceptance_reason, reused_from_checkpoint_id,
            is_latest, is_accepted, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'white', ?11, ?12,
                 ?13, ?14, 1, ?15, ?16, ?17, ?18, ?19, NULL, 1, ?20, ?21)",
        params![
            analysis_id,
            position_id,
            game_id,
            profile_id,
            checkpoint.ply as i64,
            checkpoint.fen.trim(),
            checkpoint.position_key.trim(),
            score_type,
            cp,
            mate,
            checkpoint.depth as i64,
            checkpoint.sel_depth.map(|v| v as i64),
            checkpoint.nodes.map(|v| v as i64),
            checkpoint.time_ms.map(|v| v as i64),
            bestmove,
            pv_json,
            i64::from(checkpoint.search_completed),
            decision.acceptance,
            decision.reason,
            i64::from(decision.accepted),
            now_ms(),
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Store one evaluation in a maintained analysis, keeping the best result per
/// ply: a deeper search replaces the stored one, a shallower one is dropped,
/// and an equal depth only replaces an interrupted search. Returns whether the
/// new value was stored.
fn merge_checkpoint(
    conn: &Connection,
    analysis_id: &str,
    position_id: &str,
    game_id: &str,
    profile_id: &str,
    policy: &AnalysisPolicy,
    checkpoint: &OccurrenceCheckpointInput,
) -> Result<bool, String> {
    let existing = conn
        .query_row(
            "SELECT id, depth, search_completed
               FROM analysis_evaluation_checkpoints
              WHERE position_id = ?1 AND is_latest = 1",
            params![position_id],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some((old_id, old_depth, old_completed)) = existing {
        let depth = checkpoint.depth as i64;
        let better = depth > old_depth
            || (depth == old_depth && old_completed == 0 && checkpoint.search_completed);
        if !better {
            return Ok(false);
        }
        // The partial unique indexes allow one latest and one accepted row per
        // position: retire the old value before storing the better one.
        conn.execute(
            "UPDATE analysis_evaluation_checkpoints
                SET is_latest = 0, is_accepted = 0,
                    acceptance = 'superseded',
                    acceptance_reason = 'replaced by a deeper evaluation'
              WHERE id = ?1",
            params![old_id],
        )
        .map_err(|e| e.to_string())?;
    }
    insert_checkpoint(
        conn,
        analysis_id,
        position_id,
        game_id,
        profile_id,
        policy,
        checkpoint,
    )?;
    Ok(true)
}

/// The maintained dataset for one engine profile, revision and configuration,
/// if an earlier save already created it.
fn find_maintained_analysis(
    conn: &Connection,
    game_id: &str,
    revision_id: &str,
    engine_profile_id: &str,
) -> Result<Option<String>, String> {
    // The policy is not part of the identity: Live and Analyze Game, at any
    // time setting, contribute to the same per-profile dataset.
    conn.query_row(
        "SELECT id FROM analysis_datasets
          WHERE game_id = ?1 AND game_revision_id = ?2 AND engine_profile_id = ?3
            AND identity_model = 'occurrence'
          ORDER BY created_at DESC, id DESC
          LIMIT 1",
        params![game_id, revision_id, engine_profile_id],
        |row| row.get(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

fn copy_reused_checkpoints(
    conn: &Connection,
    target_analysis_id: &str,
    target_game_id: &str,
    source_analysis_id: &str,
    max_ply: usize,
    working_plies: &BTreeSet<u32>,
) -> Result<usize, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{CHECKPOINT_SELECT}
             WHERE analysis_id = ?1 AND ply <= ?2 AND search_completed = 1
               AND is_accepted = 1
             ORDER BY ply, created_at"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            params![source_analysis_id, max_ply as i64],
            row_to_checkpoint,
        )
        .map_err(|e| e.to_string())?;
    let source = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    drop(stmt);

    let mut copied = 0;
    for checkpoint in source {
        if working_plies.contains(&checkpoint.ply) {
            continue;
        }
        let position_id = ensure_position(
            conn,
            target_analysis_id,
            target_game_id,
            &OccurrenceCheckpointInput {
                ply: checkpoint.ply,
                fen: checkpoint.fen.clone(),
                position_key: checkpoint.position_key.clone(),
                cp: checkpoint.cp,
                mate: checkpoint.mate,
                depth: checkpoint.depth,
                sel_depth: checkpoint.sel_depth,
                nodes: checkpoint.nodes,
                time_ms: checkpoint.time_ms,
                multipv: Some(checkpoint.multipv),
                bestmove: checkpoint.bestmove.clone(),
                pv: checkpoint.pv.clone(),
                search_completed: true,
            },
        )?;
        conn.execute(
            "INSERT INTO analysis_evaluation_checkpoints
               (analysis_id, position_id, game_id, engine_profile_id, ply, fen,
                position_key, score_type, cp, mate, perspective, depth, sel_depth,
                nodes, time_ms, multipv, bestmove, pv_json, search_completed,
                acceptance, acceptance_reason, reused_from_checkpoint_id,
                is_latest, is_accepted, created_at)
             SELECT ?1, ?2, ?3, engine_profile_id, ply, fen, position_key,
                    score_type, cp, mate, perspective, depth, sel_depth, nodes,
                    time_ms, multipv, bestmove, pv_json, 1, 'accepted',
                    'reused from unchanged prefix', id, 1, 1, ?4
             FROM analysis_evaluation_checkpoints WHERE id = ?5",
            params![
                target_analysis_id,
                position_id,
                target_game_id,
                now_ms(),
                checkpoint.id
            ],
        )
        .map_err(|e| e.to_string())?;
        copied += 1;
    }
    Ok(copied)
}

struct CompatibleSource {
    analysis_id: String,
    revision: GameRevision,
    common_prefix_moves: usize,
}

fn compatible_source(
    conn: &Connection,
    game_id: &str,
    profile_id: &str,
    target_revision: &GameRevision,
) -> Result<Option<CompatibleSource>, String> {
    let row: Option<(String, String)> = conn
        .query_row(
            "SELECT ad.id, ad.game_revision_id
             FROM analysis_datasets ad
             JOIN game_revisions gr ON gr.id = ad.game_revision_id
             WHERE ad.game_id = ?1 AND ad.engine_profile_id = ?2
               AND ad.identity_model = 'occurrence'
               AND ad.game_revision_id != ?3
             ORDER BY ad.created_at DESC, ad.rowid DESC
             LIMIT 1",
            params![game_id, profile_id, target_revision.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((analysis_id, revision_id)) = row else {
        return Ok(None);
    };
    let revision = get_revision(conn, &revision_id)?;
    if revision.start_fen.trim() != target_revision.start_fen.trim() {
        return Ok(None);
    }
    let common_prefix_moves = revision
        .moves
        .iter()
        .zip(target_revision.moves.iter())
        .take_while(|(a, b)| a == b)
        .count();
    Ok(Some(CompatibleSource {
        analysis_id,
        revision,
        common_prefix_moves,
    }))
}

fn insert_analysis(
    conn: &Connection,
    game_id: &str,
    revision_id: &str,
    input: &NewGameAnalysisInput,
) -> Result<AnalysisDataset, String> {
    input.policy.validate()?;
    let profile = engine_profiles::get(conn, &input.engine_profile_id)?;
    let config_key = analysis_datasets::configuration_key(&profile, &input.policy)?;
    let policy_json = serde_json::to_string(&input.policy)
        .map_err(|e| format!("cannot serialize analysis policy: {e}"))?;
    let label = input
        .label
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty());
    let dedupe_key: String = conn
        .query_row("SELECT lower(hex(randomblob(16)))", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let now = now_ms();
    let id: String = conn
        .query_row(
            "INSERT INTO analysis_datasets
               (game_id, engine_profile_id, label, policy_name, policy_json,
                requested_depth, requested_time_ms, requested_nodes, min_depth,
                configuration_key, dedupe_key, status, created_at, updated_at,
                game_revision_id, identity_model)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
                     'not-started', ?12, ?12, ?13, 'occurrence')
             RETURNING id",
            params![
                game_id,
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
                revision_id,
            ],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    analysis_datasets::get(conn, &id)
}

fn finalize_analysis_status(
    conn: &Connection,
    analysis_id: &str,
    total_positions: usize,
) -> Result<AnalysisDataset, String> {
    let completed: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT ply)
             FROM analysis_evaluation_checkpoints
             WHERE analysis_id = ?1 AND search_completed = 1",
            params![analysis_id],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let status = if completed == 0 {
        AnalysisStatus::NotStarted
    } else if completed as usize >= total_positions {
        AnalysisStatus::Completed
    } else {
        AnalysisStatus::PartiallyAnalysed
    };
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
        params![analysis_id, status.as_str(), completed_at, now],
    )
    .map_err(|e| e.to_string())?;
    analysis_datasets::get(conn, analysis_id)
}

/// Saved games follow the same player discovery as PGN imports: an explicit
/// link wins, an existing link is preserved on update, and otherwise the
/// explicit name (or the PGN header) creates or reuses a player. Without this
/// the game is stored with denormalized names only, so it never appears in the
/// player list.
fn with_discovered_players(
    conn: &Connection,
    input: &GameAnalysisSaveInput,
) -> Result<super::types::GameInput, String> {
    let mut game = input.game.clone();
    let existing = match input.game_id.as_deref() {
        Some(id) => Some(collections::get_game(conn, id)?),
        None => None,
    };
    for (side, header) in [("white", "White"), ("black", "Black")] {
        let (id, name) = if side == "white" {
            (&mut game.white_id, &mut game.white_name)
        } else {
            (&mut game.black_id, &mut game.black_name)
        };
        if id.is_some() {
            continue; // explicit link wins; discovery never overrides it
        }
        let linked = existing.as_ref().and_then(|current| {
            if side == "white" {
                current.white_id.clone()
            } else {
                current.black_id.clone()
            }
        });
        if let Some(linked) = linked {
            *id = Some(linked);
            continue;
        }
        let discovered = name
            .as_deref()
            .filter(|value| !value.trim().is_empty())
            .map(str::to_string)
            .or_else(|| collections::extract_header(&input.game.pgn, header));
        if let Some(discovered) = discovered
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            // A manual save carries actual names: resolve the person or
            // create the profile (ambiguous names stay unassigned).
            let resolved = players::resolve_or_create(conn, discovered)?;
            if let Some(player_id) = resolved.player_id {
                *id = Some(player_id);
            }
        }
    }
    Ok(game)
}

/// Explicit save: the game, its revision, all analyses and all checkpoints are
/// committed in one transaction. Engine work must happen before this call.
/// Errors roll back the whole save, leaving the working state untouched.
pub fn save_game_with_analyses(
    conn: &Connection,
    input: &GameAnalysisSaveInput,
) -> Result<GameAnalysisSaveResult, String> {
    for analysis in &input.analyses {
        analysis.policy.validate()?;
        let mut seen = BTreeSet::new();
        for checkpoint in &analysis.checkpoints {
            if !seen.insert(checkpoint.ply) {
                return Err(format!(
                    "analysis contains duplicate evaluations for ply {}",
                    checkpoint.ply
                ));
            }
        }
    }

    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start analysis save: {e}"))?;
    let result = save_within_transaction(&tx, input);
    match result {
        Ok(result) => {
            tx.commit()
                .map_err(|e| format!("cannot commit analysis save: {e}"))?;
            Ok(result)
        }
        Err(error) => {
            // Dropping the transaction rolls everything back.
            drop(tx);
            Err(error)
        }
    }
}

fn save_within_transaction(
    conn: &Connection,
    input: &GameAnalysisSaveInput,
) -> Result<GameAnalysisSaveResult, String> {
    let game_input = with_discovered_players(conn, input)?;
    let options = GameWriteOptions {
        provider_id: input.provider_id.clone(),
        classification: input.classification.clone(),
        provider: input.provider.clone(),
        collection_ids: input.collection_ids.clone().unwrap_or_default(),
    };

    let game = match &input.game_id {
        Some(game_id) => {
            let patch = GameUpdateInput {
                id: game_id.clone(),
                white_id: Some(game_input.white_id.clone()),
                black_id: Some(game_input.black_id.clone()),
                white_name: Some(game_input.white_name.clone()),
                black_name: Some(game_input.black_name.clone()),
                white_elo: Some(game_input.white_elo),
                black_elo: Some(game_input.black_elo),
                result: Some(game_input.result.clone()),
                date: Some(game_input.date.clone()),
                event: Some(game_input.event.clone()),
                site: Some(game_input.site.clone()),
                round: Some(game_input.round.clone()),
                comments: Some(game_input.comments.clone()),
                pgn: Some(game_input.pgn.clone()),
                provider_id: input.provider_id.clone(),
                classification: input.classification.clone(),
                provider: input.provider.clone().map(Some),
                collection_ids: input.collection_ids.clone(),
            };
            collections::update_game_in_tx(conn, &patch)?
        }
        None => {
            let (provider_id, classification) = options.resolve(conn)?;
            let game = collections::insert_game(
                conn,
                None,
                &game_input,
                None::<&ImportMeta>,
                &provider_id,
                &classification,
            )?;
            collections::set_game_collections(conn, &game.id, &options.collection_ids)?;
            game
        }
    };

    // Board orientation is a view preference, not PGN metadata: it is
    // applied here, in the same transaction, and only when the save
    // supplies one (a metadata-only update never clears it).
    if let Some(orientation) = input.orientation.as_deref() {
        if orientation != "white" && orientation != "black" {
            return Err(format!(
                "invalid orientation '{orientation}' (expected white or black)"
            ));
        }
        conn.execute(
            "UPDATE games SET orientation = ?1 WHERE id = ?2",
            rusqlite::params![orientation, game.id],
        )
        .map_err(|e| e.to_string())?;
    }
    // The write above is outside the game DTO built so far: re-read it so
    // the save result reflects the stored orientation.
    let game = collections::get_game(conn, &game.id)?;

    let (revision, revision_created) = find_or_create_revision(conn, &game.id, &input.revision)?;
    let total_positions = revision.moves.len() + 1;
    let mut analyses = Vec::with_capacity(input.analyses.len());
    let mut reused_checkpoints = 0;

    for analysis_input in &input.analyses {
        let source = if revision_created {
            compatible_source(conn, &game.id, &analysis_input.engine_profile_id, &revision)?
        } else {
            None
        };

        // One maintained dataset per engine profile and configuration: a
        // later save (Live or Analyze Game) merges into it instead of
        // creating a rival dataset that could shadow deeper results.
        let maintained = find_maintained_analysis(
            conn,
            &game.id,
            &revision.id,
            &analysis_input.engine_profile_id,
        )?;
        let analysis = match maintained {
            Some(id) => analysis_datasets::get(conn, &id)?,
            None => insert_analysis(conn, &game.id, &revision.id, analysis_input)?,
        };
        let working_plies = analysis_input
            .checkpoints
            .iter()
            .map(|c| c.ply)
            .collect::<BTreeSet<_>>();

        if let Some(source) = &source {
            reused_checkpoints += copy_reused_checkpoints(
                conn,
                &analysis.id,
                &game.id,
                &source.analysis_id,
                source.common_prefix_moves,
                &working_plies,
            )?;
        }

        for checkpoint in &analysis_input.checkpoints {
            if checkpoint.ply as usize > revision.moves.len() {
                return Err(format!(
                    "ply {} is outside the revision's {} moves",
                    checkpoint.ply,
                    revision.moves.len()
                ));
            }
            let position_id = ensure_position(conn, &analysis.id, &game.id, checkpoint)?;
            merge_checkpoint(
                conn,
                &analysis.id,
                &position_id,
                &game.id,
                &analysis_input.engine_profile_id,
                &analysis_input.policy,
                checkpoint,
            )?;
        }

        if !analyses.iter().any(|item: &AnalysisDataset| item.id == analysis.id) {
            analyses.push(finalize_analysis_status(conn, &analysis.id, total_positions)?);
        }
    }

    Ok(GameAnalysisSaveResult {
        game,
        revision,
        analyses,
        reused_checkpoints,
    })
}

pub fn load_game_analyses(conn: &Connection, game_id: &str) -> Result<GameAnalysesBundle, String> {
    Ok(GameAnalysesBundle {
        game: collections::get_game(conn, game_id)?,
        revisions: list_revisions(conn, game_id)?,
        analyses: analysis_datasets::list_for_game(conn, game_id)?,
    })
}

/// Load exactly one selected analysis. Legacy datasets expose only their old
/// position-keyed checkpoints; occurrence datasets expose only ply-keyed rows.
/// The two representations are never combined.
pub fn load_selected_analysis(
    conn: &Connection,
    analysis_id: &str,
) -> Result<SelectedGameAnalysis, String> {
    let analysis = analysis_datasets::get(conn, analysis_id)?;
    if analysis.identity_model == "legacy" {
        return Ok(SelectedGameAnalysis {
            analysis: analysis.clone(),
            revision: None,
            checkpoints: Vec::new(),
            legacy_checkpoints: position_evaluations::for_analysis(conn, analysis_id)?,
        });
    }
    let revision = analysis
        .game_revision_id
        .as_deref()
        .map(|id| get_revision(conn, id))
        .transpose()?;
    Ok(SelectedGameAnalysis {
        analysis,
        revision,
        checkpoints: checkpoints_for_analysis(conn, analysis_id)?,
        legacy_checkpoints: Vec::new(),
    })
}

/// Preview the compatible unchanged prefix a new save could inherit. This is
/// read-only; the actual copy happens inside the save transaction.
pub fn reusable_prefix(
    conn: &Connection,
    input: &ReusablePrefixInput,
) -> Result<ReusableAnalysisPrefix, String> {
    let target = GameRevision {
        id: String::new(),
        game_id: input.game_id.clone(),
        revision_key: revision_key(&input.start_fen, &input.moves)?,
        start_fen: input.start_fen.trim().to_string(),
        moves: normalize_moves(&input.moves)?,
        created_at: 0,
    };
    let Some(source) = compatible_source(
        conn,
        &input.game_id,
        &input.engine_profile_id,
        &target,
    )?
    else {
        return Ok(ReusableAnalysisPrefix {
            source_analysis_id: None,
            source_revision_id: None,
            common_prefix_moves: 0,
            checkpoints: Vec::new(),
        });
    };
    let checkpoints = checkpoints_for_analysis(conn, &source.analysis_id)?
        .into_iter()
        .filter(|checkpoint| {
            checkpoint.ply as usize <= source.common_prefix_moves
                && checkpoint.search_completed
                && checkpoint.is_accepted
        })
        .collect();
    Ok(ReusableAnalysisPrefix {
        source_analysis_id: Some(source.analysis_id),
        source_revision_id: Some(source.revision.id),
        common_prefix_moves: source.common_prefix_moves,
        checkpoints,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;
    use crate::db::types::{
        AnalysisDatasetInput, EngineProfile, EngineProfileInput, EngineType, GameInput,
    };
    use std::collections::BTreeMap;

    const START_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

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

    fn game_input(pgn: &str) -> GameInput {
        GameInput {
            white_id: None,
            black_id: None,
            white_name: Some("White".into()),
            black_name: Some("Black".into()),
            white_elo: None,
            black_elo: None,
            result: Some("1-0".into()),
            date: Some("2026.01.01".into()),
            event: Some("Test".into()),
            site: None,
            round: None,
            comments: None,
            pgn: pgn.into(),
        }
    }

    fn checkpoint(ply: u32, cp: i32, depth: u32) -> OccurrenceCheckpointInput {
        OccurrenceCheckpointInput {
            ply,
            fen: format!("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - {ply} 1"),
            position_key: format!("position-{ply}"),
            cp: Some(cp),
            mate: None,
            depth,
            sel_depth: None,
            nodes: Some(1_000),
            time_ms: Some(10),
            multipv: Some(1),
            bestmove: None,
            pv: vec!["e2e4".into()],
            search_completed: true,
        }
    }

    fn save(
        conn: &Connection,
        game_id: Option<&str>,
        pgn: &str,
        moves: &[&str],
        analyses: Vec<NewGameAnalysisInput>,
    ) -> GameAnalysisSaveResult {
        save_game_with_analyses(
            conn,
            &GameAnalysisSaveInput {
                game_id: game_id.map(str::to_string),
                game: game_input(pgn),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: moves.iter().map(|m| m.to_string()).collect(),
                },
                analyses,
            },
        )
        .unwrap()
    }

    fn save_game(
        conn: &Connection,
        game_id: Option<&str>,
        game: GameInput,
        moves: &[&str],
    ) -> GameAnalysisSaveResult {
        save_game_with_analyses(
            conn,
            &GameAnalysisSaveInput {
                game_id: game_id.map(str::to_string),
                game,
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: moves.iter().map(|m| m.to_string()).collect(),
                },
                analyses: Vec::new(),
            },
        )
        .unwrap()
    }

    fn analysis(
        profile_id: &str,
        checkpoints: Vec<OccurrenceCheckpointInput>,
    ) -> NewGameAnalysisInput {
        NewGameAnalysisInput {
            engine_profile_id: profile_id.into(),
            label: None,
            policy: AnalysisPolicy::standard(),
            checkpoints,
        }
    }

    #[test]
    fn creates_game_without_analysis() {
        let conn = open_test_db();
        let saved = save(
            &conn,
            None,
            "[Event \"empty\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            Vec::new(),
        );
        assert_eq!(
            collections::get_game(&conn, &saved.game.id).unwrap().id,
            saved.game.id
        );
        assert!(saved.analyses.is_empty());
        assert_eq!(list_revisions(&conn, &saved.game.id).unwrap().len(), 1);
    }

    #[test]
    fn creates_game_with_partial_and_complete_analyses() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let partial = save(
            &conn,
            None,
            "[Event \"partial\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20)])],
        );
        assert_eq!(
            partial.analyses[0].status,
            AnalysisStatus::PartiallyAnalysed
        );
        assert_eq!(partial.analyses[0].identity_model, "occurrence");

        let complete = save(
            &conn,
            None,
            "[Event \"complete\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(
                &profile.id,
                vec![
                    checkpoint(0, 10, 20),
                    checkpoint(1, 20, 20),
                    checkpoint(2, 30, 20),
                ],
            )],
        );
        assert_eq!(complete.analyses[0].status, AnalysisStatus::Completed);
        assert_eq!(
            checkpoints_for_analysis(&conn, &complete.analyses[0].id)
                .unwrap()
                .len(),
            3
        );
    }

    #[test]
    fn repeated_saves_maintain_one_dataset_per_profile_with_best_depth() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"one\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20), checkpoint(1, 20, 20)])],
        );
        let analysis_id = first.analyses[0].id.clone();

        // A later, shallower run merges into the same dataset: the deeper
        // values stay, the missing ply keeps its old value.
        let second = save(
            &conn,
            Some(&first.game.id),
            "[Event \"one\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 99, 12)])],
        );
        assert_eq!(second.analyses.len(), 1);
        assert_eq!(second.analyses[0].id, analysis_id, "no rival dataset");
        let stored = checkpoints_for_analysis(&conn, &analysis_id).unwrap();
        let latest: Vec<_> = stored.iter().filter(|c| c.is_latest).collect();
        assert_eq!(latest.len(), 2, "one latest row per position");
        let at_root = latest.iter().find(|c| c.ply == 0).unwrap();
        assert_eq!(at_root.depth, 20, "the deeper evaluation wins");
        assert_eq!(at_root.cp, Some(10));

        // A deeper run replaces the value for its ply only.
        save(
            &conn,
            Some(&first.game.id),
            "[Event \"one\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 42, 30)])],
        );
        let stored = checkpoints_for_analysis(&conn, &analysis_id).unwrap();
        let latest: Vec<_> = stored.iter().filter(|c| c.is_latest).collect();
        let at_root = latest.iter().find(|c| c.ply == 0).unwrap();
        assert_eq!(at_root.depth, 30);
        assert_eq!(at_root.cp, Some(42));
        assert_eq!(
            stored.iter().filter(|c| c.acceptance == "superseded").count(),
            1,
            "the replaced root row is kept as history"
        );
    }

    #[test]
    fn two_profiles_keep_independent_datasets_for_one_game() {
        let conn = open_test_db();
        let stockfish = profile(&conn, "sf", "/tmp/sf");
        let leela = profile(&conn, "lc0", "/tmp/lc0");
        let first = save(
            &conn,
            None,
            "[Event \"multi\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&stockfish.id, vec![checkpoint(0, 10, 20)])],
        );
        let second = save(
            &conn,
            Some(&first.game.id),
            "[Event \"multi\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&leela.id, vec![checkpoint(1, -50, 15)])],
        );
        assert_ne!(first.analyses[0].id, second.analyses[0].id);
        assert_eq!(second.analyses.len(), 1);
        let bundle = load_game_analyses(&conn, &first.game.id).unwrap();
        assert_eq!(bundle.analyses.len(), 2, "one dataset per engine profile");
        let sf_total = checkpoints_for_analysis(&conn, &first.analyses[0].id)
            .unwrap()
            .iter()
            .filter(|c| c.is_latest)
            .count();
        let lc_total = checkpoints_for_analysis(&conn, &second.analyses[0].id)
            .unwrap()
            .iter()
            .filter(|c| c.is_latest)
            .count();
        assert_eq!((sf_total, lc_total), (1, 1), "results never mix");

        // Reopening restores each profile's evaluations, depths and coverage.
        let sf = load_selected_analysis(&conn, &first.analyses[0].id).unwrap();
        let lc = load_selected_analysis(&conn, &second.analyses[0].id).unwrap();
        assert_eq!(sf.checkpoints[0].ply, 0);
        assert_eq!(sf.checkpoints[0].depth, 20);
        assert_eq!(sf.checkpoints[0].cp, Some(10));
        assert_eq!(lc.checkpoints[0].ply, 1);
        assert_eq!(lc.checkpoints[0].depth, 15);
        assert_eq!(lc.checkpoints[0].cp, Some(-50));
        assert_eq!(sf.checkpoints.len(), 1, "partial coverage stays partial");
        assert_eq!(lc.checkpoints.len(), 1);
    }

    #[test]
    fn a_different_time_policy_keeps_the_same_profile_dataset() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"policy\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20)])],
        );
        let mut slower = analysis(&profile.id, vec![checkpoint(1, 20, 18)]);
        slower.policy = AnalysisPolicy {
            requested_time_ms: Some(30_000),
            ..AnalysisPolicy::standard()
        };
        let second = save(
            &conn,
            Some(&first.game.id),
            "[Event \"policy\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![slower],
        );
        assert_eq!(
            second.analyses[0].id, first.analyses[0].id,
            "the time policy is not part of the dataset identity"
        );
        let latest: Vec<_> = checkpoints_for_analysis(&conn, &first.analyses[0].id)
            .unwrap()
            .into_iter()
            .filter(|c| c.is_latest)
            .collect();
        assert_eq!(latest.len(), 2, "both evaluations live in one dataset");
    }

    #[test]
    fn a_changed_move_keeps_only_the_shared_prefix_after_reload() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let pgn = "[Event \"edited\"]\n\n1. e4 e5 2. Nf3 Nc6 *";
        let first = save(
            &conn,
            None,
            pgn,
            &["e2e4", "e7e5", "g1f3", "b8c6"],
            vec![analysis(
                &profile.id,
                vec![
                    checkpoint(0, 10, 20),
                    checkpoint(1, 20, 20),
                    checkpoint(2, 30, 20),
                    checkpoint(3, 40, 20),
                ],
            )],
        );
        // The third move changes: positions 0..=2 keep their complete move
        // sequence, everything after it does not.
        let second = save(
            &conn,
            Some(&first.game.id),
            pgn,
            &["e2e4", "e7e5", "f1c4", "b8c6"],
            vec![analysis(
                &profile.id,
                vec![
                    checkpoint(0, 10, 20),
                    checkpoint(1, 20, 20),
                    checkpoint(2, 99, 25),
                ],
            )],
        );

        let bundle = load_game_analyses(&conn, &first.game.id).unwrap();
        assert_eq!(bundle.revisions.len(), 2, "both revisions stay in the game");
        let old = bundle
            .analyses
            .iter()
            .find(|a| a.game_revision_id.as_deref() == Some(&first.revision.id))
            .expect("old revision keeps its dataset");
        let new = bundle
            .analyses
            .iter()
            .find(|a| a.game_revision_id.as_deref() == Some(&second.revision.id))
            .expect("new revision has its own dataset");
        assert_ne!(old.id, new.id, "a changed line never overwrites the old one");

        let old_latest = checkpoints_for_analysis(&conn, &old.id)
            .unwrap()
            .into_iter()
            .filter(|c| c.is_latest)
            .count();
        assert_eq!(old_latest, 4, "the old line keeps its evaluations");
        let new_latest: Vec<_> = checkpoints_for_analysis(&conn, &new.id)
            .unwrap()
            .into_iter()
            .filter(|c| c.is_latest)
            .collect();
        assert_eq!(
            new_latest.iter().map(|c| c.ply).collect::<Vec<_>>(),
            vec![0, 1, 2],
            "only the shared prefix is associated with the changed line"
        );
        assert_eq!(
            new_latest.iter().find(|c| c.ply == 2).unwrap().depth,
            25,
            "the new evaluation wins for its own position"
        );
    }

    #[test]
    fn saving_an_existing_game_keeps_its_id() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"one\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 5, 20)])],
        );
        let mut edit = game_input("[Event \"renamed\"]\n\n1. e4 e5 *");
        edit.event = Some("Renamed".into());
        let second = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(first.game.id.clone()),
                game: edit,
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: vec![analysis(&profile.id, vec![checkpoint(0, 7, 20)])],
            },
        )
        .unwrap();
        assert_eq!(second.game.id, first.game.id);
        assert_eq!(second.game.event.as_deref(), Some("Renamed"));
        assert_eq!(
            collections::list_games(&conn, None, 10, 0).unwrap().len(),
            1
        );
    }

    #[test]
    fn saved_games_link_existing_players_and_create_new_names() {
        let conn = open_test_db();
        let kees = players::create(&conn, "Kees", None).unwrap();
        let mut game = game_input("[Event \"saved\"]\n\n1. e4 e5 *");
        game.white_name = Some("Kees".into());
        game.black_name = Some("Klaas".into());
        let saved = save_game(&conn, None, game, &["e2e4", "e7e5"]);

        let stored = collections::get_game(&conn, &saved.game.id).unwrap();
        assert_eq!(stored.white_id.as_deref(), Some(kees.id.as_str()));
        let klaas = players::find_by_norm(&conn, "klaas").unwrap().unwrap();
        assert_eq!(
            stored.black_id.as_deref(),
            Some(klaas.id.as_str()),
            "a manual save creates the person for a new actual name"
        );
        assert_eq!(stored.black_name.as_deref(), Some("Klaas"), "name preserved");
        assert_eq!(players::list(&conn, 100, 0).unwrap().len(), 2);
    }

    #[test]
    fn saved_games_fall_back_to_pgn_headers_for_players() {
        let conn = open_test_db();
        let kees = players::create(&conn, "Kees", None).unwrap();
        let mut game = game_input("[White \"Kees\"]\n[Black \"Klaas\"]\n\n1. e4 e5 *");
        game.white_name = None;
        game.black_name = None;
        let saved = save_game(&conn, None, game, &["e2e4", "e7e5"]);

        let stored = collections::get_game(&conn, &saved.game.id).unwrap();
        assert_eq!(stored.white_id.as_deref(), Some(kees.id.as_str()));
        assert!(stored.black_id.is_some(), "the header name becomes a person");
    }

    #[test]
    fn saved_orientation_is_stored_restored_and_never_cleared_implicitly() {
        let conn = open_test_db();
        let save_with = |game_id: Option<&str>, orientation: Option<&str>| {
            save_game_with_analyses(
                &conn,
                &GameAnalysisSaveInput {
                    game_id: game_id.map(str::to_string),
                    game: game_input("[Event \"oriented\"]\n\n1. e4 e5 *"),
                    orientation: orientation.map(str::to_string),
                    provider_id: None,
                    classification: Some("otb".into()),
                    provider: None,
                    collection_ids: None,
                    revision: GameRevisionInput {
                        start_fen: START_FEN.into(),
                        moves: vec!["e2e4".into(), "e7e5".into()],
                    },
                    analyses: Vec::new(),
                },
            )
            .unwrap()
        };
        // A manual save records the side the user played on.
        let saved = save_with(None, Some("black"));
        assert_eq!(saved.game.orientation.as_deref(), Some("black"));
        let id = saved.game.id.clone();
        assert_eq!(
            collections::get_game(&conn, &id).unwrap().orientation.as_deref(),
            Some("black")
        );

        // A later save without an orientation (metadata-only) preserves it.
        let saved = save_with(Some(&id), None);
        assert_eq!(saved.game.orientation.as_deref(), Some("black"));

        // An explicit orientation replaces it.
        let saved = save_with(Some(&id), Some("white"));
        assert_eq!(saved.game.orientation.as_deref(), Some("white"));

        // Invalid values are rejected and leave the stored one untouched.
        let error = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(id.clone()),
                game: game_input("1. e4 *"),
                orientation: Some("sideways".into()),
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into()],
                },
                analyses: Vec::new(),
            },
        )
        .unwrap_err();
        assert!(error.contains("orientation"), "{error}");
        assert_eq!(
            collections::get_game(&conn, &id).unwrap().orientation.as_deref(),
            Some("white")
        );
    }

    #[test]
    fn saved_games_without_names_add_no_players() {
        let conn = open_test_db();
        let manual = players::create(&conn, "Manual entry", None).unwrap();
        let mut game = game_input("[Event \"nameless\"]\n\n1. e4 e5 *");
        game.white_name = None;
        game.black_name = None;
        let saved = save_game(&conn, None, game, &["e2e4", "e7e5"]);

        assert!(saved.game.white_id.is_none());
        assert!(saved.game.black_id.is_none());
        assert!(saved.game.white_name.is_none());
        assert!(saved.game.black_name.is_none());
        let listed: Vec<String> = players::list(&conn, 100, 0)
            .unwrap()
            .into_iter()
            .map(|player| player.name)
            .collect();
        assert_eq!(
            listed,
            vec![manual.name],
            "a nameless save never invents an Unknown player"
        );
    }

    #[test]
    fn saved_games_reuse_existing_players_for_new_spellings() {
        let conn = open_test_db();
        let kees = players::create(&conn, "Kees", None).unwrap();
        let klaas = players::create(&conn, "Klaas", None).unwrap();
        let mut first = game_input("[Event \"one\"]\n\n1. e4 e5 *");
        first.white_name = Some("Kees".into());
        first.black_name = Some("Klaas".into());
        let one = save_game(&conn, None, first, &["e2e4", "e7e5"]);
        let wanted = collections::get_game(&conn, &one.game.id).unwrap();

        let mut second = game_input("[Event \"two\"]\n\n1. d4 d5 *");
        second.white_name = Some("  kees ".into());
        second.black_name = Some("KLAAS".into());
        let two = save_game(&conn, None, second, &["d2d4", "d7d5"]);

        let stored = collections::get_game(&conn, &two.game.id).unwrap();
        assert_eq!(stored.white_id, wanted.white_id);
        assert_eq!(stored.black_id, wanted.black_id);
        assert_eq!(stored.white_id.as_deref(), Some(kees.id.as_str()));
        assert_eq!(stored.black_id.as_deref(), Some(klaas.id.as_str()));
        assert_eq!(players::list(&conn, 100, 0).unwrap().len(), 2);
    }

    #[test]
    fn saving_an_existing_game_preserves_player_links() {
        let conn = open_test_db();
        players::create(&conn, "Kees", None).unwrap();
        players::create(&conn, "Klaas", None).unwrap();
        let mut first = game_input("[Event \"one\"]\n\n1. e4 e5 *");
        first.white_name = Some("Kees".into());
        first.black_name = Some("Klaas".into());
        let one = save_game(&conn, None, first, &["e2e4", "e7e5"]);
        let before = collections::get_game(&conn, &one.game.id).unwrap();
        assert!(before.white_id.is_some());
        assert!(before.black_id.is_some());

        // A later save without names must not detach the existing links.
        let mut edit = game_input("[Event \"renamed\"]\n\n1. e4 e5 *");
        edit.white_name = None;
        edit.black_name = None;
        edit.event = Some("Renamed".into());
        let two = save_game(&conn, Some(&one.game.id), edit, &["e2e4", "e7e5"]);
        let after = collections::get_game(&conn, &two.game.id).unwrap();
        assert_eq!(after.white_id, before.white_id);
        assert_eq!(after.black_id, before.black_id);
        assert_eq!(after.event.as_deref(), Some("Renamed"));
    }

    #[test]
    fn updating_an_unlinked_game_links_discovered_players() {
        let conn = open_test_db();
        let mut game = game_input("[Event \"plain\"]\n\n1. e4 e5 *");
        game.white_name = None;
        game.black_name = None;
        // A pre-fix saved game: stored without any player links.
        let plain = save_game(&conn, None, game, &["e2e4", "e7e5"]);
        assert!(plain.game.white_id.is_none());
        assert!(plain.game.black_id.is_none());

        let mut edit = game_input("[Event \"finished\"]\n\n1. e4 e5 *");
        edit.white_name = Some("Kees".into());
        edit.black_name = Some("Klaas".into());
        edit.event = Some("Finished".into());
        save_game(&conn, Some(&plain.game.id), edit, &["e2e4", "e7e5"]);

        let stored = collections::get_game(&conn, &plain.game.id).unwrap();
        let white = players::find_by_norm(&conn, "kees").unwrap();
        let black = players::find_by_norm(&conn, "klaas").unwrap();
        assert_eq!(stored.white_id, white.map(|player| player.id));
        assert_eq!(stored.black_id, black.map(|player| player.id));
    }

    #[test]
    fn repeated_analyses_for_one_profile_share_their_dataset() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        // Two inputs for the same profile and policy in one save maintain one
        // dataset: the equal-depth result keeps the first accepted value.
        let saved = save(
            &conn,
            None,
            "[Event \"multi\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![
                analysis(&profile.id, vec![checkpoint(0, 5, 20)]),
                analysis(&profile.id, vec![checkpoint(0, 99, 20)]),
            ],
        );
        assert_eq!(saved.analyses.len(), 1);
        let stored = checkpoints_for_analysis(&conn, &saved.analyses[0].id).unwrap();
        let latest: Vec<_> = stored.iter().filter(|c| c.is_latest).collect();
        assert_eq!(latest.len(), 1);
        assert_eq!(latest[0].cp, Some(5), "equal depth never overwrites");
    }

    #[test]
    fn repeated_and_transposed_positions_are_independent_occurrences() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let repeated_a = checkpoint(0, 10, 20);
        let mut repeated_b = checkpoint(2, 20, 20);
        repeated_b.fen = repeated_a.fen.clone();
        repeated_b.position_key = repeated_a.position_key.clone();
        let mut transposed = checkpoint(3, 30, 20);
        transposed.fen = "transposed-fen".into();
        transposed.position_key = "shared-key".into();
        let mut transposed_two = checkpoint(4, 40, 20);
        transposed_two.fen = "transposed-fen".into();
        transposed_two.position_key = "shared-key".into();
        let saved = save(
            &conn,
            None,
            "[Event \"occurrences\"]\n\n1. e4 e5 2. Nf3 Nc6 *",
            &["e2e4", "e7e5", "g1f3", "b8c6"],
            vec![analysis(
                &profile.id,
                vec![repeated_a, repeated_b, transposed, transposed_two],
            )],
        );
        let rows = checkpoints_for_analysis(&conn, &saved.analyses[0].id).unwrap();
        assert_eq!(rows.len(), 4);
        assert_eq!(rows[0].cp, Some(10));
        assert_eq!(rows[1].cp, Some(20));
        assert_eq!(rows[2].cp, Some(30));
        assert_eq!(rows[3].cp, Some(40));
        assert!(rows
            .iter()
            .all(|row| row.analysis_id == saved.analyses[0].id));
    }

    #[test]
    fn selected_analysis_never_merges_datasets() {
        let conn = open_test_db();
        let stockfish = profile(&conn, "sf", "/tmp/sf");
        let leela = profile(&conn, "lc0", "/tmp/lc0");
        let saved = save(
            &conn,
            None,
            "[Event \"selected\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![
                analysis(&stockfish.id, vec![checkpoint(0, 1, 20)]),
                analysis(&leela.id, vec![checkpoint(1, 2, 20)]),
            ],
        );
        assert_eq!(saved.analyses.len(), 2);
        let first = load_selected_analysis(&conn, &saved.analyses[0].id).unwrap();
        let second = load_selected_analysis(&conn, &saved.analyses[1].id).unwrap();
        assert_eq!(first.checkpoints.len(), 1);
        assert!(first
            .checkpoints
            .iter()
            .all(|c| c.analysis_id == saved.analyses[0].id));
        assert!(second
            .checkpoints
            .iter()
            .all(|c| c.analysis_id == saved.analyses[1].id));
        assert_eq!(first.checkpoints[0].cp, Some(1));
        assert_eq!(second.checkpoints[0].cp, Some(2));
        assert!(first.legacy_checkpoints.is_empty());
        assert_eq!(first.analysis.identity_model, "occurrence");
    }

    #[test]
    fn revision_fingerprint_ignores_metadata_but_tracks_moves_and_start() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let saved = save(
            &conn,
            None,
            "[Event \"fingerprint\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 5, 20)])],
        );
        let mut renamed = game_input("[Event \"fingerprint\"]\n\n1. e4 e5 *");
        renamed.event = Some("Other".into());
        renamed.white_name = Some("Someone".into());
        let second = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(saved.game.id.clone()),
                game: renamed,
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(second.revision.id, saved.revision.id);
        assert_eq!(list_revisions(&conn, &saved.game.id).unwrap().len(), 1);

        let other_start = revision_key(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1",
            &["e2e4".into()],
        )
        .unwrap();
        assert_ne!(
            other_start,
            revision_key(START_FEN, &["e2e4".into()]).unwrap()
        );
        assert_ne!(
            revision_key(START_FEN, &["e2e4".into()]).unwrap(),
            revision_key(START_FEN, &["d2d4".into()]).unwrap()
        );
    }

    #[test]
    fn new_revision_reuses_only_the_unchanged_prefix() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"prefix\"]\n\n1. e4 e5 2. Nf3 *",
            &["e2e4", "e7e5", "g1f3"],
            vec![analysis(
                &profile.id,
                vec![
                    checkpoint(0, 10, 20),
                    checkpoint(1, 20, 20),
                    checkpoint(2, 30, 20),
                ],
            )],
        );
        let edited = save(
            &conn,
            Some(&first.game.id),
            "[Event \"prefix\"]\n\n1. e4 c5 2. Nf3 *",
            &["e2e4", "c7c5", "g1f3"],
            vec![analysis(&profile.id, vec![checkpoint(3, 40, 20)])],
        );

        assert_ne!(edited.revision.id, first.revision.id);
        assert_eq!(edited.reused_checkpoints, 2);
        assert_eq!(
            list_revisions(&conn, &first.game.id).unwrap().len(),
            2,
            "both revisions are preserved"
        );

        let rows = checkpoints_for_analysis(&conn, &edited.analyses[0].id).unwrap();
        let plies = rows.iter().map(|row| row.ply).collect::<Vec<_>>();
        assert_eq!(plies, vec![0, 1, 3]);
        assert_eq!(rows[0].cp, Some(10));
        assert_eq!(rows[1].cp, Some(20));
        assert_eq!(rows[2].cp, Some(40));
        assert!(rows[0].reused_from_checkpoint_id.is_some());
        assert!(rows[1].reused_from_checkpoint_id.is_some());
        assert!(rows[2].reused_from_checkpoint_id.is_none());

        // The original revision's analysis is untouched.
        let original = checkpoints_for_analysis(&conn, &first.analyses[0].id).unwrap();
        assert_eq!(
            original.iter().map(|row| row.ply).collect::<Vec<_>>(),
            vec![0, 1, 2]
        );
    }

    #[test]
    fn restoring_the_original_move_sequence_restores_its_revision_and_analysis() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"restore\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(
                &profile.id,
                vec![checkpoint(0, 10, 20), checkpoint(1, 20, 20)],
            )],
        );

        save(
            &conn,
            Some(&first.game.id),
            "[Event \"restore\"]\n\n1. d4 d5 *",
            &["d2d4", "d7d5"],
            vec![analysis(&profile.id, vec![checkpoint(0, 50, 20)])],
        );

        let restored = save(
            &conn,
            Some(&first.game.id),
            "[Event \"restore\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            Vec::new(),
        );
        assert_eq!(restored.revision.id, first.revision.id);
        assert_eq!(restored.reused_checkpoints, 0);
        assert_eq!(list_revisions(&conn, &first.game.id).unwrap().len(), 2);

        let bundle = load_game_analyses(&conn, &first.game.id).unwrap();
        assert!(bundle.analyses.iter().any(|a| a.id == first.analyses[0].id));
        let selected = load_selected_analysis(&conn, &first.analyses[0].id).unwrap();
        assert_eq!(
            selected.revision.as_ref().map(|r| r.id.as_str()),
            Some(first.revision.id.as_str())
        );
        assert_eq!(selected.checkpoints.len(), 2);
    }

    #[test]
    fn a_different_start_position_does_not_reuse_evaluations() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"start\"]\n\n1. e4 *",
            &["e2e4"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20)])],
        );
        let other_fen = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR b KQkq - 0 1";
        let saved = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(first.game.id.clone()),
                game: game_input("[Event \"start\"]\n\n1. e4 *"),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: other_fen.into(),
                    moves: vec!["e2e4".into()],
                },
                analyses: vec![analysis(&profile.id, Vec::new())],
            },
        )
        .unwrap();
        assert_eq!(saved.reused_checkpoints, 0);
        assert_eq!(saved.analyses[0].status, AnalysisStatus::NotStarted);
    }

    #[test]
    fn legacy_analyses_survive_migration_and_are_not_converted() {
        let path = std::env::temp_dir().join(format!(
            "knightmare-occurrence-migration-{}.db",
            std::process::id()
        ));
        let _ = std::fs::remove_file(&path);
        let conn = Connection::open(&path).expect("open");
        conn.execute_batch("PRAGMA foreign_keys = ON;").expect("fk");
        crate::db::migrate::run_migrations(&conn, &path, &crate::db::migrate::MIGRATIONS[..15])
            .expect("v15");

        conn.execute(
            "INSERT INTO games (id, pgn, created_at, modified_at)
             VALUES ('legacy-game', '[Event \"legacy\"]\n\n1. e4 *', 1, 1)",
            [],
        )
        .expect("game");
        conn.execute(
            "INSERT INTO engine_profiles
               (id, engine_id, engine_name, engine_type, executable_ref, fingerprint,
                created_at, updated_at)
             VALUES ('legacy-profile', 'sf', 'Stockfish', 'stockfish', '/tmp/sf',
                     ?1, 1, 1)",
            params!["a".repeat(64)],
        )
        .expect("profile");
        conn.execute(
            "INSERT INTO analysis_datasets
               (id, game_id, engine_profile_id, policy_name, policy_json,
                configuration_key, dedupe_key, status, created_at, updated_at)
             VALUES ('legacy-analysis', 'legacy-game', 'legacy-profile', 'standard',
                     '{\"name\":\"standard\",\"requestedDepth\":20}',
                     'legacy-config', 'legacy-dedupe', 'completed', 1, 1)",
            [],
        )
        .expect("dataset");
        conn.execute(
            "INSERT INTO position_evaluations
               (id, game_id, analysis_id, engine_profile_id, position_key, fen,
                created_at, updated_at)
             VALUES ('legacy-position', 'legacy-game', 'legacy-analysis',
                     'legacy-profile', 'legacy-key', 'legacy-fen', 1, 1)",
            [],
        )
        .expect("position");
        conn.execute(
            "INSERT INTO evaluation_checkpoints
               (id, analysis_id, evaluation_id, game_id, engine_profile_id,
                position_key, score_type, cp, depth, acceptance, is_latest,
                is_accepted, created_at)
             VALUES ('legacy-checkpoint', 'legacy-analysis', 'legacy-position',
                     'legacy-game', 'legacy-profile', 'legacy-key', 'cp', 12, 20,
                     'accepted', 1, 1, 1)",
            [],
        )
        .expect("checkpoint");

        crate::db::migrate::run_migrations(&conn, &path, crate::db::migrate::MIGRATIONS)
            .expect("v16");

        let dataset = analysis_datasets::get(&conn, "legacy-analysis").unwrap();
        assert_eq!(dataset.identity_model, "legacy");
        assert!(dataset.game_revision_id.is_none());

        let selected = load_selected_analysis(&conn, "legacy-analysis").unwrap();
        assert!(selected.checkpoints.is_empty());
        assert_eq!(selected.legacy_checkpoints.len(), 1);
        assert_eq!(selected.legacy_checkpoints[0].cp, Some(12));

        drop(conn);
        for suffix in ["", "-wal", "-shm", ".backup-v15"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
        }
    }

    #[test]
    fn legacy_dataset_creation_never_returns_an_occurrence_analysis() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let saved = save(
            &conn,
            None,
            "[Event \"legacy-path\"]\n\n1. e4 *",
            &["e2e4"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20)])],
        );
        let legacy = analysis_datasets::create(
            &conn,
            &AnalysisDatasetInput {
                game_id: saved.game.id.clone(),
                engine_profile_id: profile.id.clone(),
                policy: AnalysisPolicy::standard(),
                label: None,
                force_new: false,
            },
        )
        .unwrap();
        assert_ne!(legacy.id, saved.analyses[0].id);
        assert_eq!(legacy.identity_model, "legacy");
        assert!(legacy.game_revision_id.is_none());
        assert_eq!(
            analysis_datasets::list_for_game(&conn, &saved.game.id)
                .unwrap()
                .len(),
            2
        );
    }

    #[test]
    fn resaving_an_existing_game_preserves_and_updates_its_analysis() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"resave\"]\n\n1. e4 e5 *",
            &["e2e4", "e7e5"],
            vec![analysis(
                &profile.id,
                vec![checkpoint(0, 10, 20), checkpoint(1, 20, 20)],
            )],
        );
        let game_id = first.game.id.clone();
        let analysis_id = first.analyses[0].id.clone();

        // Metadata-only save with no analyses keeps the stored rows.
        let second = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(game_id.clone()),
                game: game_input("[Event \"resaved\"]\n\n1. e4 e5 *"),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: Vec::new(),
            },
        )
        .unwrap();
        assert_eq!(second.game.id, game_id);
        assert!(second.analyses.is_empty());
        let loaded = load_selected_analysis(&conn, &analysis_id).unwrap();
        assert_eq!(loaded.checkpoints.len(), 2);
        assert!(loaded.checkpoints.iter().all(|c| c.is_latest));

        // Re-saving the same evaluations keeps them readable, latest and accepted.
        let third = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(game_id.clone()),
                game: game_input("[Event \"resaved\"]\n\n1. e4 e5 *"),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: vec![analysis(
                    &profile.id,
                    vec![checkpoint(0, 10, 20), checkpoint(1, 20, 20)],
                )],
            },
        )
        .unwrap();
        assert_eq!(third.analyses.len(), 1);
        assert_eq!(third.analyses[0].id, analysis_id);
        let loaded = load_selected_analysis(&conn, &analysis_id).unwrap();
        let latest = loaded.checkpoints.iter().filter(|c| c.is_latest).collect::<Vec<_>>();
        assert_eq!(latest.len(), 2, "one latest row per ply survives a re-save");
        assert!(latest.iter().all(|c| c.is_accepted));

        // A deeper result replaces each ply's latest value.
        save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(game_id.clone()),
                game: game_input("[Event \"resaved\"]\n\n1. e4 e5 *"),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: vec![analysis(
                    &profile.id,
                    vec![checkpoint(0, 11, 25), checkpoint(1, 22, 25)],
                )],
            },
        )
        .unwrap();
        let loaded = load_selected_analysis(&conn, &analysis_id).unwrap();
        let latest = loaded.checkpoints.iter().filter(|c| c.is_latest).collect::<Vec<_>>();
        assert_eq!(latest.len(), 2);
        assert!(latest.iter().all(|c| c.depth == 25));
        assert!(latest.iter().all(|c| c.is_accepted));
    }

    #[test]
    fn failed_analysis_insert_rolls_back_the_whole_save() {
        let conn = open_test_db();
        let profile = profile(&conn, "sf", "/tmp/sf");
        let first = save(
            &conn,
            None,
            "[Event \"atomic\"]\n\n1. e4 *",
            &["e2e4"],
            vec![analysis(&profile.id, vec![checkpoint(0, 10, 20)])],
        );
        let before = collections::get_game(&conn, &first.game.id).unwrap();

        let mut invalid = checkpoint(1, 20, 20);
        invalid.cp = Some(20);
        invalid.mate = Some(3);
        let error = save_game_with_analyses(
            &conn,
            &GameAnalysisSaveInput {
                game_id: Some(first.game.id.clone()),
                game: game_input("[Event \"should roll back\"]\n\n1. e4 e5 *"),
                orientation: None,
                provider_id: None,
                classification: Some("otb".into()),
                provider: None,
                collection_ids: None,
                revision: GameRevisionInput {
                    start_fen: START_FEN.into(),
                    moves: vec!["e2e4".into(), "e7e5".into()],
                },
                analyses: vec![analysis(&profile.id, vec![invalid])],
            },
        )
        .unwrap_err();
        assert!(error.contains("both a centipawn and a mate score"));

        let after = collections::get_game(&conn, &first.game.id).unwrap();
        assert_eq!(after.event, before.event);
        assert_eq!(after.pgn, before.pgn);
        assert_eq!(list_revisions(&conn, &first.game.id).unwrap().len(), 1);
        assert_eq!(
            analysis_datasets::list_for_game(&conn, &first.game.id)
                .unwrap()
                .len(),
            1
        );
    }
}

// Statistics data foundation: bulk-load, for one player's games, the single
// automatically selected occurrence analysis per game plus its qualifying
// checkpoints. All metric calculation stays in TypeScript (the existing
// analysis implementations live there); this module only selects and loads.
//
// Selection rules (deterministic, stored data only):
// - candidates are occurrence datasets for the game's *current* revision
//   (recomputed from the stored PGN), optionally restricted to one engine
//   profile and minus explicitly excluded profiles — never a fallback to an
//   older revision or an excluded profile;
// - a checkpoint qualifies exactly as in the derived single-game analysis:
//   `is_latest = 1 AND is_accepted = 1 AND search_completed = 1`;
// - ranking: qualifying evaluated plies DESC, average depth DESC, then the
//   stable analysis id ASC as the final tie-break. No timestamps or engine
//   preferences participate.
//
// Legacy position-keyed datasets are never selected or merged; their mere
// existence is reported (`has_legacy_analysis`) for coverage transparency.

use std::collections::HashMap;
use std::io::Cursor;
use std::ops::ControlFlow;

use pgn_reader::{RawTag, Reader, SanPlus, Visitor};
use rusqlite::{params, params_from_iter, Connection};
use shakmaty::fen::Epd;
use shakmaty::{CastlingMode, Chess, EnPassantMode, Position};

use super::collections::{self, parse_date_bound, DATE_HI, DATE_LO, DATED};
use super::game_sources::{PROVIDER_CHESSCOM, PROVIDER_LICHESS};
use super::explorer::parse_position;
use super::occurrence_analyses;
use super::players;
use super::types::{
    AvailableEngineProfile, PlayerEvaluationGamesInput, PlayerEvaluationGamesResult,
    PlayerGameEvaluation, StatisticsCheckpoint,
};
use std::collections::BTreeMap;

/// FEN of the standard starting position, as written by the frontend when a
/// game has no `[FEN]` header.
const DEFAULT_START_FEN: &str =
    "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

#[derive(Default)]
struct MainlineTags {
    fen: Option<String>,
    variant: Option<String>,
}

struct MainlineState {
    start_fen: String,
    pos: Chess,
    moves: Vec<String>,
}

struct MainlineVisitor;

impl Visitor for MainlineVisitor {
    type Tags = MainlineTags;
    type Movetext = MainlineState;
    type Output = Result<(String, Vec<String>), String>;

    fn begin_tags(&mut self) -> ControlFlow<Self::Output, Self::Tags> {
        ControlFlow::Continue(MainlineTags::default())
    }

    fn tag(
        &mut self,
        tags: &mut Self::Tags,
        name: &[u8],
        value: RawTag<'_>,
    ) -> ControlFlow<Self::Output> {
        let text = String::from_utf8_lossy(value.as_bytes()).trim().to_string();
        match name {
            b"FEN" => tags.fen = Some(text),
            b"Variant" | b"Rules" => tags.variant = Some(text),
            _ => {}
        }
        ControlFlow::Continue(())
    }

    fn begin_movetext(&mut self, tags: Self::Tags) -> ControlFlow<Self::Output, Self::Movetext> {
        if let Some(variant) = &tags.variant {
            let standard = variant.is_empty()
                || variant.eq_ignore_ascii_case("standard")
                || variant.eq_ignore_ascii_case("chess");
            if !standard {
                return ControlFlow::Break(Err(format!("unsupported variant: {variant}")));
            }
        }
        let (pos, start_fen) = match &tags.fen {
            Some(fen) => match parse_position(fen) {
                Ok(pos) => (pos, fen.trim().to_string()),
                Err(error) => return ControlFlow::Break(Err(error)),
            },
            None => (Chess::default(), DEFAULT_START_FEN.to_string()),
        };
        ControlFlow::Continue(MainlineState {
            start_fen,
            pos,
            moves: Vec::new(),
        })
    }

    fn san(&mut self, state: &mut Self::Movetext, san_plus: SanPlus) -> ControlFlow<Self::Output> {
        let mv = match san_plus.san.to_move(&state.pos) {
            Ok(mv) => mv,
            Err(error) => return ControlFlow::Break(Err(format!("illegal move: {error}"))),
        };
        state.moves.push(mv.to_uci(CastlingMode::Standard).to_string());
        state.pos.play_unchecked(mv);
        ControlFlow::Continue(())
    }

    fn end_game(&mut self, state: Self::Movetext) -> Self::Output {
        Ok((state.start_fen, state.moves))
    }
}

/// Replay one stored PGN's mainline. `None` means the PGN cannot be replayed
/// (malformed or a non-standard variant); such games carry no mainline and
/// no revision match, but still appear in scope for result-only statistics.
fn replay_mainline(pgn: &str) -> Option<(String, Vec<String>)> {
    let mut reader = Reader::new(Cursor::new(pgn.as_bytes()));
    let mut visitor = MainlineVisitor;
    match reader.read_game(&mut visitor) {
        Ok(Some(Ok(mainline))) => Some(mainline),
        _ => None,
    }
}

/// Castling UCI has two spellings for the same move: king-to-rook
/// (`e1h1`, what the frontend tree stores in revision mainlines) and
/// king-to-destination (`e1g1`, what shakmaty produces with
/// `CastlingMode::Standard` when replaying PGN). Normalizing both to the
/// destination form makes revision matching representation-independent; a
/// genuine king move can never cover e1→h1/a1 or e8→h8/a8, so this mapping
/// is unambiguous.
fn normalize_castling(mv: &str) -> &str {
    match mv {
        "e1h1" => "e1g1",
        "e1a1" => "e1c1",
        "e8h8" => "e8g8",
        "e8a8" => "e8c8",
        other => other,
    }
}

/// The stored revision matching a replayed mainline exactly (same starting
/// position and same ordered UCI moves, modulo castling spelling — see
/// `normalize_castling`). The revision key is tried first (replayed moves
/// mapped back to the stored king-to-rook spelling, which is what the
/// stored key was hashed over); the position+move comparison guards against
/// FEN string formatting drift between the header as stored and the
/// frontend's canonical rendering.
fn matching_revision_id(
    conn: &Connection,
    game_id: &str,
    start_fen: &str,
    moves: &[String],
) -> Result<Option<String>, String> {
    let revisions = occurrence_analyses::list_revisions(conn, game_id)?;
    if revisions.is_empty() {
        return Ok(None);
    }
    let stored_form: Vec<String> = moves
        .iter()
        .map(|mv| match mv.as_str() {
            "e1g1" => "e1h1".to_string(),
            "e1c1" => "e1a1".to_string(),
            "e8g8" => "e8h8".to_string(),
            "e8c8" => "e8a8".to_string(),
            other => other.to_string(),
        })
        .collect();
    for candidate in [moves, stored_form.as_slice()] {
        if let Ok(key) = occurrence_analyses::revision_key(start_fen, candidate) {
            if let Some(revision) = revisions.iter().find(|r| r.revision_key == key) {
                return Ok(Some(revision.id.clone()));
            }
        }
    }
    let normalized_replay: Vec<&str> = moves.iter().map(|mv| normalize_castling(mv)).collect();
    let target_epd = parse_position(start_fen)
        .map(|pos| Epd::from_position(&pos, EnPassantMode::Legal))
        .ok();
    if let Some(target_epd) = target_epd {
        for revision in &revisions {
            let normalized_stored: Vec<&str> =
                revision.moves.iter().map(|mv| normalize_castling(mv)).collect();
            if normalized_stored != normalized_replay {
                continue;
            }
            let revision_epd = parse_position(&revision.start_fen)
                .map(|pos| Epd::from_position(&pos, EnPassantMode::Legal))
                .ok();
            if revision_epd.as_ref() == Some(&target_epd) {
                return Ok(Some(revision.id.clone()));
            }
        }
    }
    Ok(None)
}

struct Candidate {
    analysis_id: String,
    engine_profile_id: String,
    engine_name: String,
    engine_version: Option<String>,
    evaluated_plies: i64,
    average_depth: f64,
}

/// All eligible datasets for one revision, best first. The ORDER BY is the
/// whole ranking contract: plies DESC, average depth DESC, analysis id ASC.
fn select_candidates(
    conn: &Connection,
    game_id: &str,
    revision_id: &str,
    explicit_profile: Option<&str>,
    excluded_profiles: &[String],
) -> Result<Vec<Candidate>, String> {
    let mut sql = String::from(
        "SELECT ad.id, ad.engine_profile_id, ep.engine_name, ep.engine_version, \
                COUNT(*) AS plies, AVG(c.depth) AS avg_depth \
         FROM analysis_datasets ad \
         JOIN engine_profiles ep ON ep.id = ad.engine_profile_id \
         JOIN analysis_evaluation_checkpoints c ON c.analysis_id = ad.id \
         WHERE ad.game_id = ?1 AND ad.identity_model = 'occurrence' \
           AND ad.game_revision_id = ?2 \
           AND c.is_latest = 1 AND c.is_accepted = 1 AND c.search_completed = 1",
    );
    let mut binds: Vec<Box<dyn rusqlite::ToSql>> =
        vec![Box::new(game_id.to_string()), Box::new(revision_id.to_string())];
    if let Some(profile) = explicit_profile {
        sql.push_str(" AND ad.engine_profile_id = ?");
        binds.push(Box::new(profile.to_string()));
    }
    if !excluded_profiles.is_empty() {
        let marks = excluded_profiles
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(", ");
        sql.push_str(&format!(" AND ad.engine_profile_id NOT IN ({marks})"));
        for profile in excluded_profiles {
            binds.push(Box::new(profile.clone()));
        }
    }
    sql.push_str(
        " GROUP BY ad.id, ad.engine_profile_id, ep.engine_name, ep.engine_version \
         ORDER BY plies DESC, avg_depth DESC, ad.id ASC",
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params_from_iter(binds.iter().map(|b| b.as_ref())), |row| {
            Ok(Candidate {
                analysis_id: row.get(0)?,
                engine_profile_id: row.get(1)?,
                engine_name: row.get(2)?,
                engine_version: row.get(3)?,
                evaluated_plies: row.get(4)?,
                average_depth: row.get::<_, Option<f64>>(5)?.unwrap_or(0.0),
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

fn qualifying_checkpoints(
    conn: &Connection,
    analysis_id: &str,
) -> Result<Vec<StatisticsCheckpoint>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT ply, position_key, fen, score_type, cp, mate, depth \
             FROM analysis_evaluation_checkpoints \
             WHERE analysis_id = ?1 AND is_latest = 1 AND is_accepted = 1 \
               AND search_completed = 1 \
             ORDER BY ply",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![analysis_id], |row| {
            let score_type: String = row.get(3)?;
            let cp: Option<i32> = row.get(4)?;
            let mate: Option<i32> = row.get(5)?;
            Ok(StatisticsCheckpoint {
                ply: row.get(0)?,
                position_key: row.get(1)?,
                fen: row.get(2)?,
                cp: if score_type == "cp" { cp } else { None },
                mate: if score_type == "mate" { mate } else { None },
                depth: row.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Bulk-load one player's games with the selected analysis per game. Games
/// whose stored PGN no longer matches any analysed revision (or that were
/// never analysed) are returned with no selection — excluded from
/// evaluation-derived metrics by the caller, never silently reassigned.
pub fn load_player_games(
    conn: &Connection,
    input: &PlayerEvaluationGamesInput,
) -> Result<PlayerEvaluationGamesResult, String> {
    players::get(conn, &input.player_id)?;
    if let Some(color) = &input.color {
        if color != "white" && color != "black" {
            return Err(format!("invalid color '{color}' (expected white or black)"));
        }
    }
    let excluded: Vec<String> = input
        .excluded_engine_profile_ids
        .clone()
        .unwrap_or_default();

    // Date scope, reusing the library's partial-date range-intersection
    // semantics verbatim (DATED/DATE_LO/DATE_HI/parse_date_bound). With a
    // range active, undated games are excluded unless explicitly kept;
    // without a range they are always retained.
    let non_empty = |value: &Option<String>| {
        value
            .as_deref()
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_string)
    };
    let date_from = non_empty(&input.date_from);
    let date_to = non_empty(&input.date_to);
    let has_range = date_from.is_some() || date_to.is_some();
    let include_undated = input.include_undated.unwrap_or(!has_range);
    let from_key = match &date_from {
        Some(text) => Some(parse_date_bound(text)?.0),
        None => None,
    };
    let to_key = match &date_to {
        Some(text) => Some(parse_date_bound(text)?.1),
        None => None,
    };

    // Folder/hierarchy scope mirrors the game library query: every selected
    // location node forms one OR group, with collection selections expanded
    // to their descendants and matching legacy links or memberships.
    let collection_scope: Option<Vec<String>> = match non_empty(&input.collection_id) {
        Some(id) => Some(collections::collection_and_descendants(conn, &id)?),
        None => None,
    };
    let classifications: Vec<String> = input
        .classifications
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect();
    for value in &classifications {
        match value.as_str() {
            "otb" | "online" => {}
            other => return Err(format!("unsupported game classification: {other}")),
        }
    }
    let providers: Vec<String> = input
        .providers
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect();
    for value in &providers {
        match value.as_str() {
            PROVIDER_LICHESS | PROVIDER_CHESSCOM => {}
            other => return Err(format!("unsupported online provider: {other}")),
        }
    }
    let provider_ids: Vec<String> = input
        .provider_ids
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect();
    let mut selected_collection_scope: Vec<String> = Vec::new();
    for id in input
        .collection_ids
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
    {
        for descendant in collections::collection_and_descendants(conn, &id)? {
            if !selected_collection_scope.contains(&descendant) {
                selected_collection_scope.push(descendant);
            }
        }
    }
    let online_account_ids: Vec<String> = input
        .online_account_ids
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect();
    let online_account_keys: Vec<String> = input
        .online_account_keys
        .clone()
        .unwrap_or_default()
        .into_iter()
        .filter(|value| !value.trim().is_empty())
        .collect();

    let scope_where = |with_date: bool| -> (String, Vec<Box<dyn rusqlite::ToSql>>) {
        let mut sql = String::from("gp.player_id = ?");
        let mut binds: Vec<Box<dyn rusqlite::ToSql>> = vec![Box::new(input.player_id.clone())];
        // Unknown-result games are not part of statistics at all.
        sql.push_str(" AND g.result IN ('1-0', '0-1', '1/2-1/2')");
        if let Some(color) = &input.color {
            sql.push_str(" AND gp.color = ?");
            binds.push(Box::new(color.clone()));
        }
        let mut location_clauses: Vec<String> = Vec::new();
        if let Some(ids) = &collection_scope {
            if ids.is_empty() {
                location_clauses.push("0 = 1".into());
            } else {
                let marks = ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
                location_clauses.push(format!(
                    "(g.collection_id IN ({marks}) OR EXISTS (SELECT 1 FROM game_collection_games gcm WHERE gcm.game_id = g.id AND gcm.collection_id IN ({marks})))"
                ));
            }
        }
        if !classifications.is_empty() {
            let marks = classifications.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            location_clauses.push(format!("g.classification IN ({marks})"));
        }
        if !providers.is_empty() {
            let marks = providers.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            location_clauses.push(format!(
                "(g.classification = 'online' AND g.source_platform IN ({marks}))"
            ));
        }
        if !provider_ids.is_empty() {
            let marks = provider_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            location_clauses.push(format!("g.provider_id IN ({marks})"));
        }
        if !selected_collection_scope.is_empty() {
            let marks = selected_collection_scope
                .iter()
                .map(|_| "?")
                .collect::<Vec<_>>()
                .join(", ");
            location_clauses.push(format!(
                "(g.collection_id IN ({marks}) OR EXISTS (SELECT 1 FROM game_collection_games gcm WHERE gcm.game_id = g.id AND gcm.collection_id IN ({marks})))"
            ));
        }
        if input.custom == Some(true) {
            location_clauses.push(
                "(g.collection_id IS NULL AND NOT EXISTS (SELECT 1 FROM game_collection_games gc WHERE gc.game_id = g.id))"
                    .into(),
            );
        }
        if !online_account_ids.is_empty() {
            let marks = online_account_ids.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            location_clauses.push(format!(
                "EXISTS (SELECT 1 FROM game_sources ga WHERE ga.game_id = g.id AND ga.account_id IN ({marks}))"
            ));
        }
        if !online_account_keys.is_empty() {
            let marks = online_account_keys.iter().map(|_| "?").collect::<Vec<_>>().join(", ");
            location_clauses.push(format!(
                "EXISTS (SELECT 1 FROM game_sources gak LEFT JOIN online_accounts oa2 ON oa2.id = gak.account_id WHERE gak.game_id = g.id AND ((gak.account_id IS NULL AND gak.source_label IN ({marks})) OR (oa2.platform IS NOT NULL AND oa2.platform || ':' || oa2.username IN ({marks}))))"
            ));
        }
        if !location_clauses.is_empty() {
            sql.push_str(&format!(" AND ({})", location_clauses.join(" OR ")));
            if let Some(ids) = &collection_scope {
                for id in ids {
                    binds.push(Box::new(id.clone()));
                }
                for id in ids {
                    binds.push(Box::new(id.clone()));
                }
            }
            for value in &classifications {
                binds.push(Box::new(value.clone()));
            }
            for value in &providers {
                binds.push(Box::new(value.clone()));
            }
            for value in &provider_ids {
                binds.push(Box::new(value.clone()));
            }
            for id in &selected_collection_scope {
                binds.push(Box::new(id.clone()));
            }
            for id in &selected_collection_scope {
                binds.push(Box::new(id.clone()));
            }
            for id in &online_account_ids {
                binds.push(Box::new(id.clone()));
            }
            for key in &online_account_keys {
                binds.push(Box::new(key.clone()));
            }
            for key in &online_account_keys {
                binds.push(Box::new(key.clone()));
            }
        }
        if input.match_none == Some(true) {
            sql.push_str(" AND 0 = 1");
        }
        if with_date {
            if !include_undated {
                sql.push_str(&format!(" AND ({DATED})"));
            }
            if has_range {
                let range = match (&from_key, &to_key) {
                    (Some(_), Some(_)) => format!("({DATE_HI} >= ? AND {DATE_LO} <= ?)"),
                    (Some(_), None) => format!("({DATE_HI} >= ?)"),
                    (None, Some(_)) => format!("({DATE_LO} <= ?)"),
                    (None, None) => unreachable!(),
                };
                if include_undated {
                    sql.push_str(&format!(" AND (NOT ({DATED}) OR {range})"));
                } else {
                    sql.push_str(&format!(" AND {range}"));
                }
                if let Some(key) = &from_key {
                    binds.push(Box::new(key.clone()));
                }
                if let Some(key) = &to_key {
                    binds.push(Box::new(key.clone()));
                }
            }
        }
        (sql, binds)
    };

    let total_games_before_date_filter: i64 = {
        let (where_sql, binds) = scope_where(false);
        conn.query_row(
            &format!(
                "SELECT COUNT(*) FROM game_participants gp JOIN games g ON g.id = gp.game_id                  WHERE {where_sql}"
            ),
            params_from_iter(binds.iter().map(|b| b.as_ref())),
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?
    };

    let game_rows: Vec<(
        String,
        String,
        String,
        Option<String>,
        Option<i64>,
        Option<i64>,
        String,
    )> = {
        let (where_sql, binds) = scope_where(true);
        let sql = format!(
            "SELECT g.id, gp.color, g.result, g.date, g.white_elo, g.black_elo, g.pgn              FROM game_participants gp JOIN games g ON g.id = gp.game_id              WHERE {where_sql} ORDER BY g.date, g.id"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(binds.iter().map(|b| b.as_ref())), |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };

    // Legacy/occurrence existence per game, one query each for the scope.
    let games_with_identity = |identity: &str| -> Result<HashMap<String, bool>, String> {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT game_id FROM analysis_datasets                  WHERE identity_model = ?1",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![identity], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        let mut map = HashMap::new();
        for row in rows {
            map.insert(row.map_err(|e| e.to_string())?, true);
        }
        Ok(map)
    };
    let legacy_games = games_with_identity("legacy")?;
    let occurrence_games = games_with_identity("occurrence")?;

    let mut available: BTreeMap<String, AvailableEngineProfile> = BTreeMap::new();
    let mut out = Vec::with_capacity(game_rows.len());
    for (game_id, color, result, date, white_elo, black_elo, pgn) in game_rows {
        let (start_fen, moves) = match replay_mainline(&pgn) {
            Some((fen, moves)) => (Some(fen), moves),
            None => (None, Vec::new()),
        };
        let revision_id = match &start_fen {
            Some(fen) => matching_revision_id(conn, &game_id, fen, &moves)?,
            None => None,
        };
        let mut evaluation = PlayerGameEvaluation {
            game_id: game_id.clone(),
            color,
            result,
            date,
            white_elo,
            black_elo,
            start_fen,
            moves,
            revision_id: revision_id.clone(),
            selected_analysis_id: None,
            engine_profile_id: None,
            engine_name: None,
            engine_version: None,
            evaluated_plies: 0,
            average_depth: 0.0,
            candidate_count: 0,
            has_legacy_analysis: legacy_games.contains_key(&game_id),
            has_occurrence_analysis: occurrence_games.contains_key(&game_id),
            checkpoints: Vec::new(),
        };
        if let Some(revision_id) = revision_id {
            let candidates = select_candidates(
                conn,
                &game_id,
                &revision_id,
                input.engine_profile_id.as_deref(),
                &excluded,
            )?;
            evaluation.candidate_count = candidates.len() as i64;
            for candidate in &candidates {
                available
                    .entry(candidate.engine_profile_id.clone())
                    .or_insert_with(|| AvailableEngineProfile {
                        engine_profile_id: candidate.engine_profile_id.clone(),
                        engine_name: candidate.engine_name.clone(),
                        engine_version: candidate.engine_version.clone(),
                    });
            }
            if let Some(best) = candidates.into_iter().next() {
                evaluation.checkpoints = qualifying_checkpoints(conn, &best.analysis_id)?;
                evaluation.evaluated_plies = best.evaluated_plies;
                evaluation.average_depth = best.average_depth;
                evaluation.selected_analysis_id = Some(best.analysis_id);
                evaluation.engine_profile_id = Some(best.engine_profile_id);
                evaluation.engine_name = Some(best.engine_name);
                evaluation.engine_version = best.engine_version;
            }
        }
        out.push(evaluation);
    }

    let mut available_engine_profiles: Vec<AvailableEngineProfile> =
        available.into_values().collect();
    available_engine_profiles.sort_by(|a, b| {
        a.engine_name
            .cmp(&b.engine_name)
            .then_with(|| a.engine_version.cmp(&b.engine_version))
            .then_with(|| a.engine_profile_id.cmp(&b.engine_profile_id))
    });

    Ok(PlayerEvaluationGamesResult {
        games: out,
        total_games_before_date_filter,
        available_engine_profiles,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;
    use std::time::Instant;

    const START_FEN: &str =
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const MOVES: [&str; 4] = ["e2e4", "e7e5", "g1f3", "b8c6"];
    const PGN: &str = "[Event \"Test\"]\n[Result \"1-0\"]\n\n1. e4 e5 2. Nf3 Nc6 1-0\n";

    fn add_player(conn: &Connection, id: &str) {
        let now = crate::db::now_ms();
        conn.execute(
            "INSERT INTO players (id, name, name_norm, created_at, modified_at) \
             VALUES (?1, ?2, ?2, ?3, ?3)",
            params![id, id, now],
        )
        .unwrap();
    }

    fn add_game(conn: &Connection, id: &str, pgn: &str, result: &str) {
        let now = crate::db::now_ms();
        conn.execute(
            "INSERT INTO games (id, result, pgn, created_at, modified_at) \
             VALUES (?1, ?2, ?3, ?4, ?4)",
            params![id, result, pgn, now],
        )
        .unwrap();
    }

    fn add_participant(conn: &Connection, game_id: &str, player_id: &str, color: &str) {
        let now = crate::db::now_ms();
        // The insert trigger already created both sides with no player linked;
        // upsert over that row instead of violating UNIQUE(game_id, color).
        conn.execute(
            "INSERT INTO game_participants (game_id, color, original_name, player_id, created_at, modified_at) \
             VALUES (?1, ?2, ?2, ?3, ?4, ?4) \
             ON CONFLICT(game_id, color) DO UPDATE SET player_id = excluded.player_id",
            params![game_id, color, player_id, now],
        )
        .unwrap();
    }

    fn add_profile(conn: &Connection, id: &str, name: &str, version: &str) {
        let now = crate::db::now_ms();
        conn.execute(
            "INSERT INTO engine_profiles (id, engine_id, engine_name, engine_version, engine_type, \
             executable_ref, fingerprint, created_at, updated_at) \
             VALUES (?1, ?1, ?2, ?3, 'stockfish', 'x', ?4, ?5, ?5)",
            params![id, name, version, id.repeat(64).chars().take(64).collect::<String>(), now],
        )
        .unwrap();
    }

    fn add_revision(conn: &Connection, id: &str, game_id: &str, moves: &[&str]) -> String {
        let key = occurrence_analyses::revision_key(
            START_FEN,
            &moves.iter().map(|m| m.to_string()).collect::<Vec<_>>(),
        )
        .unwrap();
        let now = crate::db::now_ms();
        let mainline = serde_json::to_string(&moves).unwrap();
        conn.execute(
            "INSERT INTO game_revisions (id, game_id, revision_key, start_fen, mainline_json, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![id, game_id, key, START_FEN, mainline, now],
        )
        .unwrap();
        id.to_string()
    }

    fn add_dataset(conn: &Connection, id: &str, game_id: &str, profile: &str, revision: &str, identity: &str) {
        let now = crate::db::now_ms();
        conn.execute(
            "INSERT INTO analysis_datasets (id, game_id, engine_profile_id, policy_name, policy_json, \
             configuration_key, dedupe_key, status, created_at, updated_at, game_revision_id, identity_model) \
             VALUES (?1, ?2, ?3, 'standard', '{}', 'cfg', ?4, 'completed', ?5, ?5, ?6, ?7)",
            params![id, game_id, profile, id, now, revision, identity],
        )
        .unwrap();
    }

    #[allow(clippy::too_many_arguments)]
    fn add_checkpoint(
        conn: &Connection,
        analysis: &str,
        game: &str,
        profile: &str,
        ply: i64,
        depth: i64,
        cp: i64,
        latest: i64,
        accepted: i64,
        completed: i64,
    ) {
        let now = crate::db::now_ms();
        let pos_id = format!("pos-{analysis}-{ply}-{depth}-{latest}-{accepted}");
        conn.execute(
            "INSERT INTO analysis_positions (id, analysis_id, game_id, ply, fen, position_key, created_at, updated_at) \
             VALUES (?1, ?2, ?3, ?4, 'fen', ?5, ?6, ?6) \
             ON CONFLICT(analysis_id, ply) DO NOTHING",
            params![pos_id, analysis, game, ply, format!("key-{ply}"), now],
        )
        .unwrap();
        let pos_id: String = conn
            .query_row(
                "SELECT id FROM analysis_positions WHERE analysis_id = ?1 AND ply = ?2",
                params![analysis, ply],
                |r| r.get(0),
            )
            .unwrap();
        conn.execute(
            "INSERT INTO analysis_evaluation_checkpoints (analysis_id, position_id, game_id, engine_profile_id, \
             ply, fen, position_key, score_type, cp, perspective, depth, search_completed, acceptance, \
             is_latest, is_accepted, created_at) \
             VALUES (?1, ?2, ?3, ?4, ?5, 'fen', ?6, 'cp', ?7, 'white', ?8, ?9, 'accepted', ?10, ?11, ?12)",
            params![
                analysis, pos_id, game, profile, ply, format!("key-{ply}"), cp, depth,
                completed, latest, accepted, now
            ],
        )
        .unwrap();
    }

    /// One qualifying run of `plies` checkpoints at a fixed depth.
    fn add_run(conn: &Connection, analysis: &str, game: &str, profile: &str, plies: i64, depth: i64) {
        for ply in 0..plies {
            add_checkpoint(conn, analysis, game, profile, ply, depth, 10, 1, 1, 1);
        }
    }

    fn setup() -> Connection {
        let conn = open_test_db();
        add_player(&conn, "player-1");
        conn
    }

    fn load(conn: &Connection, input: PlayerEvaluationGamesInput) -> Vec<PlayerGameEvaluation> {
        load_player_games(conn, &input).unwrap().games
    }

    fn load_full(
        conn: &Connection,
        input: PlayerEvaluationGamesInput,
    ) -> PlayerEvaluationGamesResult {
        load_player_games(conn, &input).unwrap()
    }

    fn base_input() -> PlayerEvaluationGamesInput {
        PlayerEvaluationGamesInput {
            player_id: "player-1".into(),
            color: None,
            engine_profile_id: None,
            excluded_engine_profile_ids: None,
            collection_id: None,
            classifications: None,
            providers: None,
            provider_ids: None,
            collection_ids: None,
            custom: None,
            online_account_ids: None,
            online_account_keys: None,
            match_none: None,
            date_from: None,
            date_to: None,
            include_undated: None,
        }
    }

    fn seeded_game(conn: &Connection, game: &str) -> String {
        add_game(conn, game, PGN, "1-0");
        add_participant(conn, game, "player-1", "white");
        add_revision(conn, &format!("rev-{game}"), game, &MOVES)
    }

    #[test]
    fn three_engine_example_picks_most_plies_then_depth() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-sf18", "Stockfish", "18");
        add_profile(&conn, "p-sf19", "Stockfish", "19");
        add_profile(&conn, "p-lc0", "Lc0", "0.31");
        add_dataset(&conn, "a-sf18", "game-1", "p-sf18", &revision, "occurrence");
        add_dataset(&conn, "a-sf19", "game-1", "p-sf19", &revision, "occurrence");
        add_dataset(&conn, "a-lc0", "game-1", "p-lc0", &revision, "occurrence");
        add_run(&conn, "a-sf18", "game-1", "p-sf18", 65, 30);
        add_run(&conn, "a-sf19", "game-1", "p-sf19", 70, 25);
        add_run(&conn, "a-lc0", "game-1", "p-lc0", 70, 22);

        let games = load(&conn, base_input());
        assert_eq!(games.len(), 1);
        let game = &games[0];
        assert_eq!(game.selected_analysis_id.as_deref(), Some("a-sf19"));
        assert_eq!(game.engine_version.as_deref(), Some("19"));
        assert_eq!(game.evaluated_plies, 70);
        assert_eq!(game.candidate_count, 3);
        assert_eq!(game.checkpoints.len(), 70);
    }

    #[test]
    fn identical_metrics_tie_break_by_analysis_id() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-a", "Stockfish", "19");
        add_profile(&conn, "p-b", "Stockfish", "19");
        add_dataset(&conn, "a-second", "game-1", "p-b", &revision, "occurrence");
        add_dataset(&conn, "a-first", "game-1", "p-a", &revision, "occurrence");
        add_run(&conn, "a-second", "game-1", "p-b", 10, 20);
        add_run(&conn, "a-first", "game-1", "p-a", 10, 20);

        let games = load(&conn, base_input());
        assert_eq!(
            games[0].selected_analysis_id.as_deref(),
            Some("a-first"),
            "ascending analysis id is the final tie-break"
        );
    }

    #[test]
    fn explicit_profile_and_exclusions_never_fall_back() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_profile(&conn, "p-lc0", "Lc0", "0.31");
        add_dataset(&conn, "a-sf", "game-1", "p-sf", &revision, "occurrence");
        add_dataset(&conn, "a-lc0", "game-1", "p-lc0", &revision, "occurrence");
        add_run(&conn, "a-sf", "game-1", "p-sf", 50, 25);
        add_run(&conn, "a-lc0", "game-1", "p-lc0", 40, 25);

        let explicit = load(
            &conn,
            PlayerEvaluationGamesInput {
                engine_profile_id: Some("p-lc0".into()),
                ..base_input()
            },
        );
        assert_eq!(explicit[0].selected_analysis_id.as_deref(), Some("a-lc0"));

        let excluded = load(
            &conn,
            PlayerEvaluationGamesInput {
                excluded_engine_profile_ids: Some(vec!["p-sf".into()]),
                ..base_input()
            },
        );
        assert_eq!(excluded[0].selected_analysis_id.as_deref(), Some("a-lc0"));
        assert_eq!(excluded[0].candidate_count, 1);

        let excluded_all = load(
            &conn,
            PlayerEvaluationGamesInput {
                excluded_engine_profile_ids: Some(vec!["p-sf".into(), "p-lc0".into()]),
                ..base_input()
            },
        );
        assert_eq!(excluded_all[0].selected_analysis_id, None);
        assert_eq!(excluded_all[0].candidate_count, 0);
    }

    #[test]
    fn non_qualifying_checkpoints_do_not_count() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_dataset(&conn, "a-sf", "game-1", "p-sf", &revision, "occurrence");
        // 3 qualifying, plus one of each ineligible kind.
        add_run(&conn, "a-sf", "game-1", "p-sf", 3, 20);
        add_checkpoint(&conn, "a-sf", "game-1", "p-sf", 3, 20, 0, 1, 0, 1); // below-target (not accepted)
        add_checkpoint(&conn, "a-sf", "game-1", "p-sf", 4, 20, 0, 1, 1, 0); // interrupted
        add_checkpoint(&conn, "a-sf", "game-1", "p-sf", 5, 20, 0, 0, 1, 1); // superseded (not latest)

        let games = load(&conn, base_input());
        assert_eq!(games[0].evaluated_plies, 3);
        assert_eq!(games[0].checkpoints.len(), 3);
    }

    #[test]
    fn edited_game_does_not_match_old_revision() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_dataset(&conn, "a-sf", "game-1", "p-sf", &revision, "occurrence");
        add_run(&conn, "a-sf", "game-1", "p-sf", 10, 20);

        // The stored PGN moves diverge after the analysed revision: some
        // other edit replaced the mainline, so the analysis is stale.
        conn.execute(
            "UPDATE games SET pgn = ?1 WHERE id = 'game-1'",
            params!["[Event \"Test\"]\n\n1. d4 d5 2. Nf3 Nc6 *"],
        )
        .unwrap();
        let games = load(&conn, base_input());
        assert_eq!(games[0].revision_id, None);
        assert_eq!(games[0].selected_analysis_id, None);
        assert_eq!(games[0].moves, vec!["d2d4", "d7d5", "g1f3", "b8c6"]);

        // A fresh analysis against the edited revision is selected again.
        let new_revision = add_revision(&conn, "rev-game-1-v2", "game-1", &["d2d4", "d7d5", "g1f3", "b8c6"]);
        add_dataset(&conn, "a-sf-v2", "game-1", "p-sf", &new_revision, "occurrence");
        add_run(&conn, "a-sf-v2", "game-1", "p-sf", 8, 18);
        let games = load(&conn, base_input());
        assert_eq!(games[0].selected_analysis_id.as_deref(), Some("a-sf-v2"));
        assert_eq!(games[0].revision_id.as_deref(), Some("rev-game-1-v2"));
    }

    #[test]
    fn legacy_dataset_is_reported_but_never_selected() {
        let conn = setup();
        let revision = seeded_game(&conn, "game-1");
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_dataset(&conn, "a-legacy", "game-1", "p-sf", &revision, "legacy");

        let games = load(&conn, base_input());
        assert!(games[0].has_legacy_analysis);
        assert_eq!(games[0].selected_analysis_id, None);
        assert_eq!(games[0].candidate_count, 0);
    }

    #[test]
    fn color_scope_and_unknown_player() {
        let conn = setup();
        seeded_game(&conn, "game-1");
        add_game(&conn, "game-2", PGN, "0-1");
        add_participant(&conn, "game-2", "player-1", "black");

        let white = load(
            &conn,
            PlayerEvaluationGamesInput {
                color: Some("white".into()),
                ..base_input()
            },
        );
        assert_eq!(white.len(), 1);
        assert_eq!(white[0].color, "white");

        assert!(load_player_games(
            &conn,
            &PlayerEvaluationGamesInput {
                player_id: "missing".into(),
                ..base_input()
            }
        )
        .is_err());
    }

    fn add_game_dated(
        conn: &Connection,
        id: &str,
        date: Option<&str>,
        white_elo: Option<i64>,
        black_elo: Option<i64>,
    ) {
        let now = crate::db::now_ms();
        conn.execute(
            "INSERT INTO games (id, result, date, white_elo, black_elo, pgn, created_at, modified_at) \
             VALUES (?1, '1-0', ?2, ?3, ?4, ?5, ?6, ?6)",
            params![id, date, white_elo, black_elo, PGN, now],
        )
        .unwrap();
        add_participant(conn, id, "player-1", "white");
    }

    #[test]
    fn unknown_result_games_are_excluded_entirely() {
        let conn = setup();
        add_game(&conn, "g-win", PGN, "1-0");
        add_game(&conn, "g-draw", PGN, "1/2-1/2");
        add_game(&conn, "g-unknown", PGN, "*");
        add_participant(&conn, "g-win", "player-1", "white");
        add_participant(&conn, "g-draw", "player-1", "white");
        add_participant(&conn, "g-unknown", "player-1", "white");

        let result = load_full(&conn, base_input());
        let ids: Vec<&str> = result.games.iter().map(|g| g.game_id.as_str()).collect();
        assert_eq!(ids, vec!["g-draw", "g-win"]);
        assert_eq!(result.total_games_before_date_filter, 2);
    }

    #[test]
    fn collection_scope_includes_descendants_and_memberships() {
        let conn = setup();
        let parent = collections::create_collection_with_parent(&conn, "Parent", None, None, None).unwrap();
        let child = collections::create_collection_with_parent(
            &conn,
            "Child",
            None,
            None,
            Some(&parent.id),
        )
        .unwrap();
        let other = collections::create_collection_with_parent(&conn, "Other", None, None, None).unwrap();

        add_game(&conn, "g-legacy-parent", PGN, "1-0");
        add_participant(&conn, "g-legacy-parent", "player-1", "white");
        conn.execute(
            "UPDATE games SET collection_id = ?1 WHERE id = 'g-legacy-parent'",
            params![parent.id],
        )
        .unwrap();

        add_game(&conn, "g-member-child", PGN, "1-0");
        add_participant(&conn, "g-member-child", "player-1", "white");
        conn.execute(
            "INSERT INTO game_collection_games (game_id, collection_id, added_at) VALUES (?1, ?2, 1)",
            params!["g-member-child", child.id],
        )
        .unwrap();

        add_game(&conn, "g-other", PGN, "1-0");
        add_participant(&conn, "g-other", "player-1", "white");
        conn.execute(
            "UPDATE games SET collection_id = ?1 WHERE id = 'g-other'",
            params![other.id],
        )
        .unwrap();

        let in_parent = load(
            &conn,
            PlayerEvaluationGamesInput {
                collection_id: Some(parent.id.clone()),
                ..base_input()
            },
        );
        let ids: Vec<&str> = in_parent.iter().map(|g| g.game_id.as_str()).collect();
        assert_eq!(ids, vec!["g-legacy-parent", "g-member-child"]);

        let in_child = load(
            &conn,
            PlayerEvaluationGamesInput {
                collection_id: Some(child.id),
                ..base_input()
            },
        );
        assert_eq!(in_child.len(), 1);
        assert_eq!(in_child[0].game_id, "g-member-child");

        let in_missing = load(
            &conn,
            PlayerEvaluationGamesInput {
                collection_id: Some("missing-collection".into()),
                ..base_input()
            },
        );
        assert!(in_missing.is_empty());
    }

    #[test]
    fn date_range_intersects_partial_dates_and_excludes_undated_by_default() {
        let conn = setup();
        add_game_dated(&conn, "g-full", Some("2024.06.15"), None, None);
        add_game_dated(&conn, "g-year", Some("2024"), None, None);
        add_game_dated(&conn, "g-old", Some("2023.12.31"), None, None);
        add_game_dated(&conn, "g-undated", None, None, None);
        add_game_dated(&conn, "g-unknown", Some("????.??.??"), None, None);

        let all = load_full(&conn, base_input());
        assert_eq!(all.games.len(), 5);
        assert_eq!(all.total_games_before_date_filter, 5);

        let ranged = load_full(
            &conn,
            PlayerEvaluationGamesInput {
                date_from: Some("2024.01.01".into()),
                date_to: Some("2024.12.31".into()),
                ..base_input()
            },
        );
        let ids: Vec<&str> = ranged.games.iter().map(|g| g.game_id.as_str()).collect();
        assert_eq!(ids, vec!["g-year", "g-full"], "undated excluded by default");
        assert_eq!(ranged.total_games_before_date_filter, 5);

        let month = load(
            &conn,
            PlayerEvaluationGamesInput {
                date_from: Some("2024.06".into()),
                date_to: Some("2024.06".into()),
                ..base_input()
            },
        );
        assert_eq!(month.len(), 2, "the year-only game intersects June 2024");

        let incl = load(
            &conn,
            PlayerEvaluationGamesInput {
                date_from: Some("2024".into()),
                date_to: Some("2024".into()),
                include_undated: Some(true),
                ..base_input()
            },
        );
        assert_eq!(incl.len(), 4, "undated kept only when explicitly included");

        let no_range_excluding_undated = load(
            &conn,
            PlayerEvaluationGamesInput {
                include_undated: Some(false),
                ..base_input()
            },
        );
        assert_eq!(no_range_excluding_undated.len(), 3);

        assert!(load_player_games(
            &conn,
            &PlayerEvaluationGamesInput {
                date_from: Some("2024.13.01".into()),
                ..base_input()
            }
        )
        .is_err());
    }

    #[test]
    fn ratings_and_available_profiles_are_reported() {
        let conn = setup();
        add_game_dated(&conn, "game-1", Some("2024.05.01"), Some(2400), Some(1800));
        let revision = add_revision(&conn, "rev-game-1", "game-1", &MOVES);
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_profile(&conn, "p-lc0", "Lc0", "0.31");
        add_dataset(&conn, "a-sf", "game-1", "p-sf", &revision, "occurrence");
        add_dataset(&conn, "a-lc0", "game-1", "p-lc0", &revision, "occurrence");
        add_run(&conn, "a-sf", "game-1", "p-sf", 10, 25);
        add_run(&conn, "a-lc0", "game-1", "p-lc0", 5, 20);

        let result = load_full(&conn, base_input());
        let game = &result.games[0];
        assert_eq!(game.white_elo, Some(2400));
        assert_eq!(game.black_elo, Some(1800));
        assert!(game.has_occurrence_analysis);
        let profile_ids: Vec<&str> = result
            .available_engine_profiles
            .iter()
            .map(|p| p.engine_profile_id.as_str())
            .collect();
        assert_eq!(profile_ids, vec!["p-lc0", "p-sf"], "sorted by engine name");
    }

    #[test]
    fn castling_games_match_their_stored_revisions() {
        // Regression: stored revision mainlines (written by the frontend
        // tree) spell castling king-to-rook (e1h1/e8h8), while the loader's
        // shakmaty replay produces king-to-destination (e1g1/e8g8). Without
        // normalization every castling game failed revision matching and
        // its analysis was silently excluded from statistics.
        let conn = setup();
        let pgn = "[Event \"Castle\"]\n[Result \"1-0\"]\n\n1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6 5. d3 O-O 1-0\n";
        add_game(&conn, "game-castle", pgn, "1-0");
        add_participant(&conn, "game-castle", "player-1", "white");
        let revision = add_revision(
            &conn,
            "rev-castle",
            "game-castle",
            &[
                "e2e4", "e7e5", "g1f3", "b8c6", "f1c4", "f8c5", "e1h1", "g8f6", "d2d3",
                "e8h8",
            ],
        );
        add_profile(&conn, "p-sf", "Stockfish", "19");
        add_dataset(&conn, "a-sf", "game-castle", "p-sf", &revision, "occurrence");
        add_run(&conn, "a-sf", "game-castle", "p-sf", 11, 22);

        let games = load(&conn, base_input());
        assert_eq!(
            games[0].selected_analysis_id.as_deref(),
            Some("a-sf"),
            "castling in both king-to-rook and king-to-destination games must match"
        );
        assert_eq!(games[0].evaluated_plies, 11);
        assert_eq!(games[0].moves[6], "e1g1", "replayed mainline uses destination castling");
    }

    #[test]
    fn loads_a_thousand_analysed_games_and_reports_timing() {
        let conn = setup();
        add_profile(&conn, "p-sf", "Stockfish", "19");
        {
            let tx = conn.unchecked_transaction().unwrap();
            for i in 0..1000 {
                let game = format!("bulk-{i}");
                tx.execute(
                    "INSERT INTO games (id, result, pgn, created_at, modified_at) VALUES (?1, '1-0', ?2, 1, 1)",
                    params![game, PGN],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO game_participants (game_id, color, original_name, player_id, created_at, modified_at) \
                     VALUES (?1, 'white', 'x', 'player-1', 1, 1) \
                     ON CONFLICT(game_id, color) DO UPDATE SET player_id = excluded.player_id",
                    params![game],
                )
                .unwrap();
                let revision = format!("rev-{game}");
                let key = occurrence_analyses::revision_key(
                    START_FEN,
                    &MOVES.iter().map(|m| m.to_string()).collect::<Vec<_>>(),
                )
                .unwrap();
                let mainline = serde_json::to_string(&MOVES).unwrap();
                tx.execute(
                    "INSERT INTO game_revisions (id, game_id, revision_key, start_fen, mainline_json, created_at) \
                     VALUES (?1, ?2, ?3, ?4, ?5, 1)",
                    params![revision, game, key, START_FEN, mainline],
                )
                .unwrap();
                tx.execute(
                    "INSERT INTO analysis_datasets (id, game_id, engine_profile_id, policy_name, policy_json, \
                     configuration_key, dedupe_key, status, created_at, updated_at, game_revision_id, identity_model) \
                     VALUES (?1, ?2, 'p-sf', 'standard', '{}', 'cfg', ?3, 'completed', 1, 1, ?4, 'occurrence')",
                    params![format!("a-{game}"), game, format!("d-{game}"), revision],
                )
                .unwrap();
                for ply in 0..60 {
                    let pos = format!("pos-{game}-{ply}");
                    tx.execute(
                        "INSERT INTO analysis_positions (id, analysis_id, game_id, ply, fen, position_key, created_at, updated_at) \
                         VALUES (?1, ?2, ?3, ?4, 'fen', 'k', 1, 1)",
                        params![pos, format!("a-{game}"), game, ply],
                    )
                    .unwrap();
                    tx.execute(
                        "INSERT INTO analysis_evaluation_checkpoints (analysis_id, position_id, game_id, engine_profile_id, \
                         ply, fen, position_key, score_type, cp, perspective, depth, search_completed, acceptance, \
                         is_latest, is_accepted, created_at) \
                         VALUES (?1, ?2, ?3, 'p-sf', ?4, 'fen', 'k', 'cp', 5, 'white', 20, 1, 'accepted', 1, 1, 1)",
                        params![format!("a-{game}"), pos, game, ply],
                    )
                    .unwrap();
                }
            }
            tx.commit().unwrap();
        }
        let started = Instant::now();
        let games = load(&conn, base_input());
        let elapsed = started.elapsed();
        eprintln!(
            "statistics bulk load: {} games in {:?}",
            games.len(),
            elapsed
        );
        assert_eq!(games.len(), 1000);
        assert!(games.iter().all(|g| g.selected_analysis_id.is_some()));
        assert!(games.iter().all(|g| g.checkpoints.len() == 60));
    }
}

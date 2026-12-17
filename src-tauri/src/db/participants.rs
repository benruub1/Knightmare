// Game participants: one row per side of a game. The participant keeps the
// name recorded in the PGN (`original_name`) independently of the optional
// link to a real player and one of that player's identities. Player
// statistics, filters and preparation all read `player_id` from here; the
// legacy `games.white_*` / `games.black_*` columns are kept in sync for older
// database consumers and never hold canonical player names.

use rusqlite::{params, Connection, OptionalExtension};

use super::types::GameParticipant;
use super::{now_ms, players};

const PARTICIPANT_SELECT: &str = "SELECT gp.id, gp.game_id, gp.color,
  gp.original_name, gp.player_id, p.name, gp.identity_id, pi.name,
  g.source_platform,
  (SELECT oa.username FROM online_accounts oa
    WHERE oa.player_id = gp.player_id AND oa.platform = g.source_platform
    ORDER BY oa.username_norm LIMIT 1) AS account_name,
  gp.created_at, gp.modified_at
  FROM game_participants gp
  JOIN games g ON g.id = gp.game_id
  LEFT JOIN players p ON p.id = gp.player_id
  LEFT JOIN player_identities pi ON pi.id = gp.identity_id";

const COLORS: [(&str, &str); 2] = [("white", "White"), ("black", "Black")];

fn row_to_participant(row: &rusqlite::Row<'_>) -> rusqlite::Result<GameParticipant> {
    Ok(GameParticipant {
        id: row.get(0)?,
        game_id: row.get(1)?,
        color: row.get(2)?,
        original_name: row.get(3)?,
        player_id: row.get(4)?,
        player_name: row.get(5)?,
        identity_id: row.get(6)?,
        identity_name: row.get(7)?,
        platform: row.get(8)?,
        account_name: row.get(9)?,
        created_at: row.get(10)?,
        modified_at: row.get(11)?,
    })
}

pub fn list_for_game(conn: &Connection, game_id: &str) -> Result<Vec<GameParticipant>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{PARTICIPANT_SELECT} WHERE gp.game_id = ?1 ORDER BY gp.color DESC"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![game_id], row_to_participant)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn get(
    conn: &Connection,
    game_id: &str,
    color: &str,
) -> Result<Option<GameParticipant>, String> {
    conn.query_row(
        &format!("{PARTICIPANT_SELECT} WHERE gp.game_id = ?1 AND gp.color = ?2"),
        params![game_id, color],
        row_to_participant,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Every game has exactly two participants. Creates the missing rows from the
/// legacy columns of the game; existing rows are untouched.
pub fn ensure_for_game(conn: &Connection, game_id: &str) -> Result<(), String> {
    let (white_id, black_id, white_name, black_name, created, modified): (
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
        i64,
    ) = conn
        .query_row(
            "SELECT white_id, black_id, white_name, black_name, created_at, modified_at
               FROM games WHERE id = ?1",
            params![game_id],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                ))
            },
        )
        .map_err(|e| e.to_string())?;
    for (color, player_id, name) in [
        ("white", white_id, white_name),
        ("black", black_id, black_name),
    ] {
        conn.execute(
            "INSERT OR IGNORE INTO game_participants
               (game_id, color, original_name, player_id, identity_id, created_at, modified_at)
             VALUES (?1, ?2, ?3, ?4, NULL, ?5, ?6)",
            params![game_id, color, name.unwrap_or_default(), player_id, created, modified],
        )
        .map_err(|e| e.to_string())?;
        if let Some(player_id) = get(conn, game_id, color)?.and_then(|p| p.player_id) {
            players::mark_has_been_in_game(conn, &player_id)?;
        }
    }
    Ok(())
}

/// Copy participants into the legacy game columns. Names stay the original
/// PGN names; only ids follow the participant links.
pub fn sync_legacy_columns(conn: &Connection, game_id: &str) -> Result<(), String> {
    let white = get(conn, game_id, "white")?;
    let black = get(conn, game_id, "black")?;
    let (Some(white), Some(black)) = (white, black) else {
        return Ok(());
    };
    conn.execute(
        "UPDATE games
            SET white_id = ?2, black_id = ?3, white_name = ?4, black_name = ?5
          WHERE id = ?1
            AND (white_id IS NOT ?2 OR black_id IS NOT ?3
              OR white_name IS NOT ?4 OR black_name IS NOT ?5)",
        params![
            game_id,
            white.player_id,
            black.player_id,
            white.original_name,
            black.original_name
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Apply an explicit name/id patch from the game editor to one side and keep
/// both representations equal. Only called when the patch asked for it, so an
/// unrelated game edit never rewrites the original participant name.
pub fn set_side(
    conn: &Connection,
    game_id: &str,
    color: &str,
    player_id: Option<&str>,
    original_name: Option<&str>,
    identity_id: Option<&str>,
) -> Result<(), String> {
    ensure_for_game(conn, game_id)?;
    let current = get(conn, game_id, color)?;
    let Some(current) = current else {
        return Err(format!("participant {color} not found"));
    };
    let identity = if identity_id.is_some() {
        identity_id
    } else if current.player_id.as_deref() == player_id {
        current.identity_id.as_deref()
    } else {
        // An identity always belongs to its player.
        None
    };
    conn.execute(
        "UPDATE game_participants
            SET player_id = ?3, identity_id = ?4,
                original_name = COALESCE(?5, original_name), modified_at = ?6
          WHERE game_id = ?1 AND color = ?2",
        params![
            game_id,
            color,
            player_id,
            identity,
            original_name,
            now_ms()
        ],
    )
    .map_err(|e| e.to_string())?;
    if let Some(player_id) = player_id {
        players::mark_has_been_in_game(conn, player_id)?;
    }
    sync_legacy_columns(conn, game_id)?;
    Ok(())
}

/// Assign (or clear) the player of one participant. The identity, when given,
/// must belong to that player. Runs the lifecycle cleanup for the old player.
pub fn set_player(
    conn: &Connection,
    game_id: &str,
    color: &str,
    player_id: Option<&str>,
    identity_id: Option<&str>,
) -> Result<GameParticipant, String> {
    if !COLORS.iter().any(|(value, _)| *value == color) {
        return Err(format!("unknown participant color '{color}'"));
    }
    if identity_id.is_some() && player_id.is_none() {
        return Err("an identity requires its player".into());
    }
    if let (Some(identity), Some(player)) = (identity_id, player_id) {
        let owner: Option<String> = conn
            .query_row(
                "SELECT player_id FROM player_identities WHERE id = ?1",
                params![identity],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        match owner {
            Some(owner) if owner == player => {}
            Some(_) => return Err("the identity belongs to another player".into()),
            None => return Err(format!("player identity not found: {identity}")),
        }
    }
    ensure_for_game(conn, game_id)?;
    let changed = conn
        .execute(
            "UPDATE game_participants
                SET player_id = ?3, identity_id = ?4, modified_at = ?5
              WHERE game_id = ?1 AND color = ?2
                AND (player_id IS NOT ?3 OR identity_id IS NOT ?4)",
            params![game_id, color, player_id, identity_id, now_ms()],
        )
        .map_err(|e| e.to_string())?;
    if let Some(player_id) = player_id {
        players::mark_has_been_in_game(conn, player_id)?;
    }
    sync_legacy_columns(conn, game_id)?;
    if changed > 0 {
        // Reassigning the last game of a former player removes it.
        players::prune_players_without_games(conn)?;
    }
    get(conn, game_id, color)?.ok_or_else(|| format!("participant {color} not found"))
}

/// Attach one of the participant player's identities (or clear it).
pub fn set_identity(
    conn: &Connection,
    game_id: &str,
    color: &str,
    identity_id: Option<&str>,
) -> Result<(), String> {
    ensure_for_game(conn, game_id)?;
    let participant = get(conn, game_id, color)?
        .ok_or_else(|| format!("participant {color} not found"))?;
    if let Some(identity) = identity_id {
        let Some(player_id) = participant.player_id.as_deref() else {
            return Err("an identity requires a player".into());
        };
        let owner: Option<String> = conn
            .query_row(
                "SELECT player_id FROM player_identities WHERE id = ?1",
                params![identity],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if owner.as_deref() != Some(player_id) {
            return Err("the identity belongs to another player".into());
        }
    }
    conn.execute(
        "UPDATE game_participants SET identity_id = ?3, modified_at = ?4
          WHERE game_id = ?1 AND color = ?2",
        params![game_id, color, identity_id, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Explicitly change the name recorded for one side (never done implicitly by
/// a player association).
pub fn set_original_name(
    conn: &Connection,
    game_id: &str,
    color: &str,
    name: &str,
) -> Result<GameParticipant, String> {
    ensure_for_game(conn, game_id)?;
    conn.execute(
        "UPDATE game_participants
            SET original_name = ?3, modified_at = ?4
          WHERE game_id = ?1 AND color = ?2",
        params![game_id, color, name.trim(), now_ms()],
    )
    .map_err(|e| e.to_string())?;
    sync_legacy_columns(conn, game_id)?;
    get(conn, game_id, color)?.ok_or_else(|| format!("participant {color} not found"))
}

/// Participants without a linked player, newest games first.
pub fn list_unassigned(
    conn: &Connection,
    limit: i64,
    offset: i64,
) -> Result<Vec<GameParticipant>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{PARTICIPANT_SELECT}
              WHERE gp.player_id IS NULL AND TRIM(gp.original_name) <> ''
              ORDER BY gp.created_at DESC, gp.game_id, gp.color
              LIMIT ?1 OFFSET ?2"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit, offset], row_to_participant)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    fn game(conn: &Connection, id: &str, white_name: &str, black_name: &str) {
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, result,
                                white_name, black_name, created_at, modified_at)
             VALUES (?1, '1. e4 *', 'provider-system-otb', 'otb', '*', ?2, ?3, 1, 1)",
            params![id, white_name, black_name],
        )
        .unwrap();
        ensure_for_game(conn, id).unwrap();
    }

    #[test]
    fn assigning_a_player_keeps_the_original_name_and_mirrors_the_legacy_column() {
        let conn = open_test_db();
        let alice = players::create(&conn, "Alice", None).unwrap();
        game(&conn, "g1", "A. Opponent", "B. Opponent");

        let assigned = set_player(&conn, "g1", "white", Some(&alice.id), None).unwrap();
        assert_eq!(assigned.player_id.as_deref(), Some(alice.id.as_str()));
        assert_eq!(assigned.original_name, "A. Opponent");
        let (white_id, white_name): (Option<String>, Option<String>) = conn
            .query_row(
                "SELECT white_id, white_name FROM games WHERE id = 'g1'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap();
        assert_eq!(white_id.as_deref(), Some(alice.id.as_str()));
        assert_eq!(white_name.as_deref(), Some("A. Opponent"), "never the canonical name");

        let cleared = set_player(&conn, "g1", "white", None, None).unwrap();
        assert!(cleared.player_id.is_none());
        assert_eq!(cleared.original_name, "A. Opponent");
        let white_id: Option<String> = conn
            .query_row("SELECT white_id FROM games WHERE id = 'g1'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(white_id, None);
    }

    #[test]
    fn a_participant_exposes_the_platform_account_of_its_player() {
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
                                white_id, white_name, created_at, modified_at)
             VALUES ('g1', '1. e4 *', 'provider-system-lichess', 'online', 'lichess',
                     ?1, 'chess_master', 1, 1)",
            params![klaas.id],
        )
        .unwrap();
        ensure_for_game(&conn, "g1").unwrap();
        let participant = get(&conn, "g1", "white").unwrap().unwrap();
        assert_eq!(participant.platform.as_deref(), Some("lichess"));
        assert_eq!(participant.account_name.as_deref(), Some("chess_master"));
        assert_eq!(participant.player_name.as_deref(), Some("Klaas de Vries"));
    }

    #[test]
    fn an_identity_must_belong_to_the_participant_player() {
        let conn = open_test_db();
        let alice = players::create(&conn, "Alice", None).unwrap();
        let bob = players::create(&conn, "Bob", None).unwrap();
        let identity = players::create_identity(
            &conn,
            &crate::db::types::PlayerIdentityInput {
                player_id: alice.id.clone(),
                identity_type: "otb".into(),
                name: "A. van Dijk".into(),
            },
        )
        .unwrap();
        game(&conn, "g1", "X", "Y");

        let error = set_player(&conn, "g1", "white", Some(&bob.id), Some(&identity.id)).unwrap_err();
        assert!(error.contains("another player"), "{error}");
        let ok = set_player(&conn, "g1", "white", Some(&alice.id), Some(&identity.id)).unwrap();
        assert_eq!(ok.identity_id.as_deref(), Some(identity.id.as_str()));
        // An identity cannot be attached without its player.
        assert!(set_player(&conn, "g1", "white", None, Some(&identity.id)).is_err());
    }

    #[test]
    fn reassigning_the_last_game_removes_the_former_player() {
        let conn = open_test_db();
        let alice = players::create(&conn, "Alice", None).unwrap();
        let bob = players::create(&conn, "Bob", None).unwrap();
        game(&conn, "g1", "X", "Y");
        set_player(&conn, "g1", "white", Some(&alice.id), None).unwrap();
        set_player(&conn, "g1", "white", Some(&bob.id), None).unwrap();
        assert!(players::get(&conn, &alice.id).is_err(), "the former player is gone");
        assert!(players::get(&conn, &bob.id).is_ok());
    }
}

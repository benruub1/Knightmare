// Player repository. Names are stored verbatim (denormalized copies also
// live on each game) plus a normalized form used for search. Norms are
// intentionally NOT unique: importing two "Magnus Carlsen" spellings creates
// two rows, and games only point at a player when a link was chosen
// explicitly — name matches never auto-merge.

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::types::{
    Player, PlayerQueryInput, PlayerQueryResult, PlayerStatistics, PlayerWithStats,
};
use super::{escape_like, now_ms};

const PLAYER_COLS: &str = "id, name, name_norm, notes, created_at, modified_at";

/// Per-player aggregates as correlated subqueries (alias `p`), shared by
/// `query` and `statistics` so a search row and a profile can never
/// disagree. Every count starts from the player's link on the game; win
/// and loss additionally depend on which side they sat on. Dates only
/// count games whose date starts with a 4-digit year — NULL and
/// "????.??.??" are skipped, and a partial date like "2024" is reported
/// as-is (lexicographic min/max in PGN format, never expanded).
const STATS_SELECT: &str = "
  (SELECT COUNT(*) FROM games g WHERE g.white_id = p.id OR g.black_id = p.id) AS total_games,
  (SELECT COUNT(*) FROM games g WHERE g.white_id = p.id) AS white_games,
  (SELECT COUNT(*) FROM games g WHERE g.black_id = p.id) AS black_games,
  (SELECT COUNT(*) FROM games g
    WHERE (g.white_id = p.id AND g.result = '1-0')
       OR (g.black_id = p.id AND g.result = '0-1')) AS wins,
  (SELECT COUNT(*) FROM games g
    WHERE (g.white_id = p.id AND g.result = '0-1')
       OR (g.black_id = p.id AND g.result = '1-0')) AS losses,
  (SELECT COUNT(*) FROM games g
    WHERE (g.white_id = p.id OR g.black_id = p.id) AND g.result = '1/2-1/2') AS draws,
  (SELECT COUNT(*) FROM games g
    WHERE (g.white_id = p.id OR g.black_id = p.id) AND g.result = '*') AS unknown_games,
  (SELECT MIN(g.date) FROM games g
    WHERE (g.white_id = p.id OR g.black_id = p.id)
      AND g.date GLOB '[0-9][0-9][0-9][0-9]*') AS first_game_date,
  (SELECT MAX(g.date) FROM games g
    WHERE (g.white_id = p.id OR g.black_id = p.id)
      AND g.date GLOB '[0-9][0-9][0-9][0-9]*') AS last_game_date";

fn row_to_player(row: &rusqlite::Row<'_>) -> rusqlite::Result<Player> {
    Ok(Player {
        id: row.get(0)?,
        name: row.get(1)?,
        name_norm: row.get(2)?,
        notes: row.get(3)?,
        created_at: row.get(4)?,
        modified_at: row.get(5)?,
    })
}

fn row_to_statistics(row: &rusqlite::Row<'_>, start: usize) -> rusqlite::Result<PlayerStatistics> {
    Ok(PlayerStatistics {
        total_games: row.get(start)?,
        white_games: row.get(start + 1)?,
        black_games: row.get(start + 2)?,
        wins: row.get(start + 3)?,
        losses: row.get(start + 4)?,
        draws: row.get(start + 5)?,
        unknown_games: row.get(start + 6)?,
        first_game_date: row.get(start + 7)?,
        last_game_date: row.get(start + 8)?,
    })
}

pub fn get(conn: &Connection, id: &str) -> Result<Player, String> {
    conn.query_row(
        &format!("SELECT {PLAYER_COLS} FROM players WHERE id = ?1"),
        params![id],
        row_to_player,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("player not found: {id}"))
}

pub fn create(conn: &Connection, name: &str, notes: Option<&str>) -> Result<Player, String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("player name cannot be empty".into());
    }
    let norm = super::normalize_name(name);
    conn.query_row(
        &format!(
            "INSERT INTO players (name, name_norm, notes, created_at, modified_at)
       VALUES (?1, ?2, ?3, ?4, ?4) RETURNING {PLAYER_COLS}"
        ),
        params![name, norm, notes, now_ms()],
        row_to_player,
    )
    .map_err(|e| e.to_string())
}

pub fn list(conn: &Connection, limit: i64, offset: i64) -> Result<Vec<Player>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PLAYER_COLS} FROM players ORDER BY name_norm, name LIMIT ?1 OFFSET ?2"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![limit, offset], row_to_player)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn search(
    conn: &Connection,
    query: &str,
    limit: i64,
    offset: i64,
) -> Result<Vec<Player>, String> {
    let norm = super::normalize_name(query);
    if norm.is_empty() {
        return list(conn, limit, offset);
    }
    let pattern = format!("%{}%", super::escape_like(&norm));
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PLAYER_COLS} FROM players WHERE name_norm LIKE ?1 ESCAPE '\\'
       ORDER BY name_norm, name LIMIT ?2 OFFSET ?3"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![pattern, limit, offset], row_to_player)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

/// Server-side player search with per-row aggregates. Case/whitespace
/// tolerant via `name_norm`, LIKE wildcards escaped, LIMIT/OFFSET with a
/// total count. Stats ride as subqueries so each player appears exactly
/// once — no join fan-out, no client-side tallies.
pub fn query(conn: &Connection, input: &PlayerQueryInput) -> Result<PlayerQueryResult, String> {
    let limit = input.limit.unwrap_or(50).clamp(1, 500);
    let offset = input.offset.unwrap_or(0).max(0);
    let mut where_sql = String::from("1 = 1");
    let mut count_params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
    if let Some(search) = input
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let pattern = format!("%{}%", escape_like(&super::normalize_name(search)));
        where_sql.push_str(" AND name_norm LIKE ? ESCAPE '\\'");
        count_params.push(Box::new(pattern));
    }
    let total: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM players WHERE {where_sql}"),
            params_from_iter(
                count_params
                    .iter()
                    .map(|b| b.as_ref() as &dyn rusqlite::ToSql),
            ),
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    let sql = format!(
        "SELECT {PLAYER_COLS}, {STATS_SELECT}
       FROM players p
      WHERE {where_sql}
      ORDER BY p.name_norm, p.name, p.id
      LIMIT ? OFFSET ?"
    );
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let mut bound: Vec<&dyn rusqlite::ToSql> = count_params.iter().map(|b| b.as_ref()).collect();
    bound.push(&limit);
    bound.push(&offset);
    let rows = stmt
        .query_map(bound.as_slice(), |row| {
            Ok(PlayerWithStats {
                player: row_to_player(row)?,
                stats: row_to_statistics(row, 6)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let items = rows
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(PlayerQueryResult {
        items,
        total,
        limit,
        offset,
    })
}

/// Live aggregates for one player's profile, computed from the game
/// records on every read — never maintained counters.
pub fn statistics(conn: &Connection, id: &str) -> Result<PlayerStatistics, String> {
    get(conn, id)?;
    conn.query_row(
        &format!("SELECT {STATS_SELECT} FROM players p WHERE p.id = ?1"),
        params![id],
        |row| row_to_statistics(row, 0),
    )
    .map_err(|e| e.to_string())
}

/// First player with this normalized name, oldest first. Norms are not
/// unique (the user may deliberately keep two spellings), so ties resolve
/// deterministically by creation time then id.
pub fn find_by_norm(conn: &Connection, norm: &str) -> Result<Option<Player>, String> {
    conn.query_row(
        &format!(
            "SELECT {PLAYER_COLS} FROM players WHERE name_norm = ?1
         ORDER BY created_at, id LIMIT 1"
        ),
        params![norm],
        row_to_player,
    )
    .optional()
    .map_err(|e| e.to_string())
}

/// Import-time discovery: reuse the oldest player whose normalized name
/// matches (case-insensitive, whitespace-collapsed), else create one.
/// Returns the player plus whether this call created it. Different
/// spellings that normalize differently stay separate players — only exact
/// normalized matches are reused.
pub fn find_or_create(conn: &Connection, name: &str) -> Result<(Player, bool), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("player name cannot be empty".into());
    }
    let norm = super::normalize_name(name);
    if let Some(existing) = find_by_norm(conn, &norm)? {
        return Ok((existing, false));
    }
    Ok((create(conn, name, None)?, true))
}

/// Update name and/or notes. `notes = Some(None)` clears the note.
pub fn update(
    conn: &Connection,
    id: &str,
    name: Option<&str>,
    notes: Option<Option<&str>>,
) -> Result<Player, String> {
    let mut player = get(conn, id)?;
    if let Some(new_name) = name {
        let new_name = new_name.trim();
        if new_name.is_empty() {
            return Err("player name cannot be empty".into());
        }
        player.name = new_name.to_string();
        player.name_norm = super::normalize_name(new_name);
    }
    if let Some(new_notes) = notes {
        player.notes = new_notes.map(str::to_string);
    }
    let modified = now_ms();
    conn.execute(
        "UPDATE players SET name = ?1, name_norm = ?2, notes = ?3, modified_at = ?4 WHERE id = ?5",
        params![player.name, player.name_norm, player.notes, modified, id],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

pub const PLAYER_REMOVE_KEEP_GAMES: &str = "keep_games";
pub const PLAYER_REMOVE_REMOVE_GAMES: &str = "remove_games";

/// Deleting a player detaches it from games (ON DELETE SET NULL); the
/// denormalized names on those games stay intact.
#[allow(dead_code)] // retained for repository tests and older callers
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    delete_with_mode(conn, id, PLAYER_REMOVE_KEEP_GAMES)
}

/// Remove a player with an explicit game policy.
///
/// `keep_games` leaves every game in the library and only detaches the
/// player link. `remove_games` also deletes the games that belong to this
/// player alone: a game where the other side is linked to another player is
/// kept, because it is part of that kept player's history too. The player
/// row and the games are removed in one transaction so a failure leaves both
/// untouched.
pub fn delete_with_mode(conn: &Connection, id: &str, mode: &str) -> Result<(), String> {
    get(conn, id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start player removal: {e}"))?;
    match mode {
        PLAYER_REMOVE_KEEP_GAMES => {}
        PLAYER_REMOVE_REMOVE_GAMES => {
            let doomed: Vec<String> = {
                let mut stmt = tx
                    .prepare(
                        "SELECT id FROM games
                          WHERE (white_id = ?1 AND (black_id IS NULL OR black_id = ?1))
                             OR (black_id = ?1 AND (white_id IS NULL OR white_id = ?1))",
                    )
                    .map_err(|e| e.to_string())?;
                let rows = stmt
                    .query_map(params![id], |row| row.get::<_, String>(0))
                    .map_err(|e| e.to_string())?;
                rows.collect::<Result<Vec<_>, _>>()
                    .map_err(|e| e.to_string())?
            };
            // The other side of these games may be left without any game too.
            let candidates = ids_for_games(&tx, &doomed)?;
            tx.execute(
                "DELETE FROM games
                  WHERE (white_id = ?1 AND (black_id IS NULL OR black_id = ?1))
                     OR (black_id = ?1 AND (white_id IS NULL OR white_id = ?1))",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            prune_without_games(&tx, &candidates)?;
        }
        other => return Err(format!("unknown player removal mode '{other}'")),
    }
    tx.execute("DELETE FROM players WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit player removal: {e}"))?;
    Ok(())
}

/// Player ids linked to any of these games (either side), de-duplicated.
/// Collect them before the games are deleted to know whose player rows may
/// become orphans.
pub fn ids_for_games<S: AsRef<str>>(
    conn: &Connection,
    game_ids: &[S],
) -> Result<Vec<String>, String> {
    let mut ids: Vec<String> = Vec::new();
    let mut stmt = conn
        .prepare("SELECT white_id, black_id FROM games WHERE id = ?1")
        .map_err(|e| e.to_string())?;
    for game_id in game_ids {
        let row = stmt
            .query_row(params![game_id.as_ref()], |row| {
                Ok((
                    row.get::<_, Option<String>>(0)?,
                    row.get::<_, Option<String>>(1)?,
                ))
            })
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some((white, black)) = row {
            for id in [white, black].into_iter().flatten() {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    Ok(ids)
}

/// Delete the players in `candidates` that have no games left after a game
/// deletion. Only candidates are considered, so a player added by hand keeps
/// its zero-game row. Returns how many players were removed.
pub fn prune_without_games(conn: &Connection, candidates: &[String]) -> Result<usize, String> {
    let mut removed = 0;
    for id in candidates {
        removed += conn
            .execute(
                "DELETE FROM players
                  WHERE id = ?1
                    AND NOT EXISTS (SELECT 1 FROM games WHERE white_id = ?1 OR black_id = ?1)",
                params![id],
            )
            .map_err(|e| e.to_string())?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    #[test]
    fn create_and_search_normalizes_names() {
        let conn = open_test_db();
        let player = create(&conn, "  Magnus   Carlsen ", None).expect("create");
        assert_eq!(player.name_norm, "magnus carlsen");
        let hits = search(&conn, "CARLSEN", 50, 0).expect("search");
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].id, player.id);
        // LIKE wildcards in the query are escaped, not interpreted.
        assert!(search(&conn, "%", 50, 0)
            .expect("literal percent")
            .is_empty());
    }

    #[test]
    fn same_name_is_not_merged_automatically() {
        let conn = open_test_db();
        let a = create(&conn, "Magnus Carlsen", None).expect("a");
        let b = create(&conn, "magnus carlsen", None).expect("b");
        assert_ne!(a.id, b.id);
        assert_eq!(a.name_norm, b.name_norm);
    }

    #[test]
    fn update_changes_name_norm_and_clears_notes() {
        let conn = open_test_db();
        let player = create(&conn, "Bot", Some("v1")).expect("create");
        let updated = update(&conn, &player.id, Some(" Deep  Blue "), Some(None)).expect("update");
        assert_eq!(
            updated.name, "Deep  Blue",
            "display name keeps inner spacing"
        );
        assert_eq!(updated.name_norm, "deep blue", "norm collapses it");
        assert_eq!(updated.notes, None);
    }

    #[test]
    fn find_or_create_reuses_case_and_whitespace_variants() {
        let conn = open_test_db();
        let (first, created) = find_or_create(&conn, "Magnus Carlsen").expect("first");
        assert!(created);
        let (again, created) = find_or_create(&conn, "  magnus   CARLSEN ").expect("reuse");
        assert!(!created, "normalized match must reuse, not duplicate");
        assert_eq!(again.id, first.id);
        assert_eq!(again.name, "Magnus Carlsen", "original display name kept");
    }

    #[test]
    fn find_or_create_keeps_different_spellings_apart() {
        let conn = open_test_db();
        let (a, created_a) = find_or_create(&conn, "Magnus Carlsen").expect("a");
        assert!(created_a);
        let (b, created_b) = find_or_create(&conn, "Magnus Carlsen Jr").expect("b");
        assert!(created_b, "different spelling is a different player");
        assert_ne!(a.id, b.id);
    }

    #[test]
    fn find_or_create_rejects_blank_names() {
        let conn = open_test_db();
        assert!(find_or_create(&conn, "   ").is_err());
    }

    // ------------------------------------------------------------ query

    /// Build a game linking `white`/`black` players (ids) with a result/date.
    fn add_game(
        conn: &Connection,
        white: Option<&str>,
        black: Option<&str>,
        white_name: &str,
        black_name: &str,
        result: &str,
        date: Option<&str>,
    ) {
        let date_tag = date
            .map(|d| format!("[Date \"{d}\"]\n"))
            .unwrap_or_default();
        let pgn = format!(
      "[White \"{white_name}\"]\n[Black \"{black_name}\"]\n[Result \"{result}\"]\n{date_tag}\n1. e4 {result}"
    );
        let input = crate::db::types::GameInput {
            white_id: white.map(str::to_string),
            black_id: black.map(str::to_string),
            white_name: Some(white_name.into()),
            black_name: Some(black_name.into()),
            white_elo: None,
            black_elo: None,
            result: Some(result.into()),
            date: date.map(str::to_string),
            event: None,
            site: None,
            round: None,
            comments: None,
            pgn,
        };
        crate::db::collections::create_game(conn, None, &input).expect("game");
    }

    /// Alice: 4 games — win as white (1-0), win as black (0-1), draw,
    /// unknown; Bob opposes her in all four. Carol: one unfinished game.
    /// Game 2's `0-1` means Black (Alice) won; game 4's `*` is unknown.
    fn seed_players_fixture() -> Connection {
        let conn = open_test_db();
        let alice = create(&conn, "Alice", None).expect("alice");
        let bob = create(&conn, "Bob", None).expect("bob");
        let carol = create(&conn, "Carol", None).expect("carol");
        add_game(
            &conn,
            Some(&alice.id),
            Some(&bob.id),
            "Alice",
            "Bob",
            "1-0",
            Some("2024.03.15"),
        );
        add_game(
            &conn,
            Some(&bob.id),
            Some(&alice.id),
            "Bob",
            "Alice",
            "0-1",
            Some("2024.06.01"),
        );
        add_game(
            &conn,
            Some(&alice.id),
            Some(&bob.id),
            "Alice",
            "Bob",
            "1/2-1/2",
            Some("2024"),
        );
        add_game(
            &conn,
            Some(&bob.id),
            Some(&alice.id),
            "Bob",
            "Alice",
            "*",
            None,
        );
        add_game(&conn, Some(&carol.id), None, "Carol", "?", "*", None);
        conn
    }

    #[test]
    fn query_searches_with_stats_and_paginates() {
        let conn = seed_players_fixture();
        let all = query(&conn, &PlayerQueryInput::default()).expect("all");
        assert_eq!(all.total, 3);
        assert_eq!(all.items.len(), 3);
        let alice = all
            .items
            .iter()
            .find(|p| p.player.name == "Alice")
            .expect("alice");
        assert_eq!(alice.stats.total_games, 4);
        assert_eq!(alice.stats.white_games, 2);
        assert_eq!(alice.stats.black_games, 2);
        assert_eq!(
            alice.stats.wins, 2,
            "white 1-0 in game 1, black 0-1 in game 2"
        );
        assert_eq!(alice.stats.losses, 0, "she never lost");
        assert_eq!(alice.stats.draws, 1);
        assert_eq!(alice.stats.unknown_games, 1);
        assert_eq!(alice.stats.first_game_date.as_deref(), Some("2024"));
        assert_eq!(alice.stats.last_game_date.as_deref(), Some("2024.06.01"));

        // Case- and whitespace-tolerant search.
        let hit = query(
            &conn,
            &PlayerQueryInput {
                search: Some("  aLiCe ".into()),
                ..Default::default()
            },
        )
        .expect("search");
        assert_eq!(hit.total, 1);
        assert_eq!(hit.items[0].player.name, "Alice");

        // LIKE metacharacters are literal.
        let literal = query(
            &conn,
            &PlayerQueryInput {
                search: Some("%".into()),
                ..Default::default()
            },
        )
        .expect("percent");
        assert_eq!(literal.total, 0);

        // Pagination.
        let page = query(
            &conn,
            &PlayerQueryInput {
                limit: Some(2),
                offset: Some(0),
                ..Default::default()
            },
        )
        .expect("page");
        assert_eq!(page.total, 3);
        assert_eq!(page.items.len(), 2);
        let rest = query(
            &conn,
            &PlayerQueryInput {
                limit: Some(2),
                offset: Some(2),
                ..Default::default()
            },
        )
        .expect("rest");
        assert_eq!(rest.items.len(), 1);
        let mut names: Vec<String> = page.items.iter().map(|p| p.player.name.clone()).collect();
        names.extend(rest.items.iter().map(|p| p.player.name.clone()));
        names.sort();
        assert_eq!(names, ["Alice", "Bob", "Carol"], "no overlap, all present");
    }

    #[test]
    fn removing_a_player_can_keep_every_game() {
        let conn = seed_players_fixture();
        let alice = find_by_norm(&conn, "alice").expect("find").expect("row");
        let games_before: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("games");

        delete_with_mode(&conn, &alice.id, PLAYER_REMOVE_KEEP_GAMES).expect("remove");

        assert!(get(&conn, &alice.id).is_err(), "the player row is gone");
        let games_after: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("games");
        assert_eq!(games_after, games_before, "keep_games never deletes a game");
        let linked: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM games WHERE white_id = ?1 OR black_id = ?1",
                params![alice.id],
                |row| row.get(0),
            )
            .expect("links");
        assert_eq!(linked, 0, "the removed player is detached from every game");
        let names: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM games WHERE white_name = 'Alice' OR black_name = 'Alice'",
                [],
                |row| row.get(0),
            )
            .expect("names");
        assert_eq!(names, 4, "denormalized names survive the removal");
    }

    #[test]
    fn removing_a_player_with_games_keeps_games_shared_with_another_player() {
        let conn = seed_players_fixture();
        let alice = find_by_norm(&conn, "alice").expect("find").expect("row");
        let bob = find_by_norm(&conn, "bob").expect("find").expect("row");
        // An Alice game whose opponent is not a player: this one belongs to
        // Alice alone and must go with her.
        add_game(&conn, Some(&alice.id), None, "Alice", "Unknown", "1-0", None);

        delete_with_mode(&conn, &alice.id, PLAYER_REMOVE_REMOVE_GAMES).expect("remove");

        assert!(get(&conn, &alice.id).is_err(), "the player row is gone");
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .expect("games");
        assert_eq!(remaining, 5, "four shared games and Carol's remain");
        // The shared games are still Bob's history: his side stays linked and
        // only Alice's side was detached by ON DELETE SET NULL.
        let bob_games: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM games WHERE white_id = ?1 OR black_id = ?1",
                params![bob.id],
                |row| row.get(0),
            )
            .expect("bob games");
        assert_eq!(bob_games, 4);
        let unlinked: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM games
                  WHERE white_name = 'Alice' AND black_name = 'Unknown'",
                [],
                |row| row.get(0),
            )
            .expect("unlinked");
        assert_eq!(unlinked, 0, "Alice-only games were deleted");
    }

    #[test]
    fn removing_a_player_rejects_an_unknown_mode() {
        let conn = seed_players_fixture();
        let alice = find_by_norm(&conn, "alice").expect("find").expect("row");
        assert!(delete_with_mode(&conn, &alice.id, "everything").is_err());
        assert!(get(&conn, &alice.id).is_ok(), "a bad mode changes nothing");
    }

    #[test]
    fn statistics_compute_perspective_records_for_one_player() {
        let conn = seed_players_fixture();
        let alice = find_by_norm(&conn, "alice").expect("find").expect("row");
        let stats = statistics(&conn, &alice.id).expect("stats");
        assert_eq!(stats.total_games, 4);
        assert_eq!(stats.white_games, 2);
        assert_eq!(stats.black_games, 2);
        assert_eq!(stats.wins, 2, "1-0 as white, 0-1 as black");
        assert_eq!(stats.losses, 0);
        assert_eq!(stats.draws, 1);
        assert_eq!(stats.unknown_games, 1);
        // Dates: lexicographic min/max over known-year dates; "2024" (year
        // only) sorts before "2024.03.15"; the undated game is ignored.
        assert_eq!(stats.first_game_date.as_deref(), Some("2024"));
        assert_eq!(stats.last_game_date.as_deref(), Some("2024.06.01"));

        // Carol: one unfinished game, both date bounds NULL.
        let carol = find_by_norm(&conn, "carol").expect("find").expect("row");
        let carol_stats = statistics(&conn, &carol.id).expect("carol");
        assert_eq!(carol_stats.total_games, 1);
        assert_eq!(carol_stats.white_games, 1);
        assert_eq!(carol_stats.black_games, 0);
        assert_eq!(carol_stats.wins, 0);
        assert_eq!(carol_stats.losses, 0);
        assert_eq!(carol_stats.draws, 0);
        assert_eq!(carol_stats.unknown_games, 1);
        assert_eq!(carol_stats.first_game_date, None);
        assert_eq!(carol_stats.last_game_date, None);

        // Unknown player errors.
        assert!(statistics(&conn, "missing").is_err());
    }
}

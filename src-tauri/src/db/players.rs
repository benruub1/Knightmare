// Player repository. A player is one real person: its name is the canonical
// display name and `name_norm` is unique. Additional human identities (OTB
// names, aliases) live in `player_identities`; online usernames stay in
// `online_accounts`. Games reference players only through
// `game_participants`, and a player that appeared in a game is removed once
// it loses its last association (`has_been_in_game`).

use rusqlite::{params, params_from_iter, Connection, OptionalExtension};

use super::types::{
    DuplicatePlayerName, Player, PlayerIdentity, PlayerIdentityInput, PlayerMergeResult,
    PlayerQueryInput, PlayerQueryResult, PlayerStatistics, PlayerWithStats,
};
use super::{escape_like, now_ms};

const PLAYER_COLS: &str =
    "id, name, name_norm, notes, has_been_in_game, created_at, modified_at";

/// Per-player aggregates as correlated subqueries (alias `p`), shared by
/// `query` and `statistics` so a search row and a profile can never
/// disagree. Every count starts from the player's link on the game; win
/// and loss additionally depend on which side they sat on. Dates only
/// count games whose date starts with a 4-digit year — NULL and
/// "????.??.??" are skipped, and a partial date like "2024" is reported
/// as-is (lexicographic min/max in PGN format, never expanded).
const STATS_SELECT: &str = "
  (SELECT COUNT(*) FROM game_participants gp WHERE gp.player_id = p.id) AS total_games,
  (SELECT COUNT(*) FROM game_participants gp
    WHERE gp.player_id = p.id AND gp.color = 'white') AS white_games,
  (SELECT COUNT(*) FROM game_participants gp
    WHERE gp.player_id = p.id AND gp.color = 'black') AS black_games,
  (SELECT COUNT(*) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id
      AND ((gp.color = 'white' AND g.result = '1-0')
        OR (gp.color = 'black' AND g.result = '0-1'))) AS wins,
  (SELECT COUNT(*) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id
      AND ((gp.color = 'white' AND g.result = '0-1')
        OR (gp.color = 'black' AND g.result = '1-0'))) AS losses,
  (SELECT COUNT(*) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id AND g.result = '1/2-1/2') AS draws,
  (SELECT COUNT(*) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id AND g.result = '*') AS unknown_games,
  (SELECT MIN(g.date) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id
      AND g.date GLOB '[0-9][0-9][0-9][0-9]*') AS first_game_date,
  (SELECT MAX(g.date) FROM game_participants gp JOIN games g ON g.id = gp.game_id
    WHERE gp.player_id = p.id
      AND g.date GLOB '[0-9][0-9][0-9][0-9]*') AS last_game_date";

fn row_to_player(row: &rusqlite::Row<'_>) -> rusqlite::Result<Player> {
    Ok(Player {
        id: row.get(0)?,
        name: row.get(1)?,
        name_norm: row.get(2)?,
        notes: row.get(3)?,
        has_been_in_game: row.get(4)?,
        created_at: row.get(5)?,
        modified_at: row.get(6)?,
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
    let taken: Option<String> = conn
        .query_row(
            "SELECT id FROM players WHERE name_norm = ?1 LIMIT 1",
            params![norm],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if taken.is_some() {
        return Err(format!("a player named '{name}' already exists"));
    }
    conn.query_row(
        &format!(
            "INSERT INTO players (name, name_norm, notes, has_been_in_game, created_at, modified_at)
       VALUES (?1, ?2, ?3, 0, ?4, ?4) RETURNING {PLAYER_COLS}"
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
    // The search is applied before this page limit and the total is returned,
    // so a caller pages through the whole result set instead of raising it.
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
                stats: row_to_statistics(row, 7)?,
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

/// What a participant name resolved to: at most one player and one of its
/// non-online identities. Ambiguous names resolve to nothing.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ResolvedIdentity {
    pub player_id: Option<String>,
    pub identity_id: Option<String>,
}

/// Resolve a PGN participant name to an existing player without ever creating
/// one. Canonical player names and non-online identities are consulted; an
/// online account only matches when its platform is known. Several possible
/// people leave the participant unassigned for the user to resolve.
pub fn find_by_identity(
    conn: &Connection,
    name: &str,
    platform: Option<&str>,
) -> Result<ResolvedIdentity, String> {
    let norm = super::normalize_name(name);
    if norm.is_empty() {
        return Ok(ResolvedIdentity::default());
    }
    let mut player_ids: Vec<String> = Vec::new();
    let mut push = |id: String, ids: &mut Vec<String>| {
        if !ids.contains(&id) {
            ids.push(id);
        }
    };
    {
        let mut stmt = conn
            .prepare("SELECT id FROM players WHERE name_norm = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![norm], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            push(row.map_err(|e| e.to_string())?, &mut player_ids);
        }
    }
    let mut identities: Vec<(String, String)> = Vec::new();
    {
        let mut stmt = conn
            .prepare("SELECT id, player_id FROM player_identities WHERE name_norm = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![norm], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (identity, player) = row.map_err(|e| e.to_string())?;
            identities.push((identity, player.clone()));
            push(player, &mut player_ids);
        }
    }
    if let Some(platform) = platform {
        let mut stmt = conn
            .prepare("SELECT player_id FROM online_accounts
                       WHERE platform = ?1 AND username_norm = ?2")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![platform, norm], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            push(row.map_err(|e| e.to_string())?, &mut player_ids);
        }
    }
    if player_ids.len() != 1 {
        return Ok(ResolvedIdentity::default());
    }
    let player_id = player_ids.remove(0);
    let matching: Vec<&(String, String)> = identities
        .iter()
        .filter(|(_, owner)| owner == &player_id)
        .collect();
    Ok(ResolvedIdentity {
        identity_id: if matching.len() == 1 {
            Some(matching[0].0.clone())
        } else {
            None
        },
        player_id: Some(player_id),
    })
}

/// Outcome of resolving a participant name for a manual entry.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct NameResolution {
    pub player_id: Option<String>,
    pub identity_id: Option<String>,
    /// True when a new player profile was created from the name.
    pub created: bool,
}

/// Resolve a manually entered participant name, creating the person when the
/// name is new. A name shared by several existing players is ambiguous and
/// stays unassigned (never a third duplicate). Online usernames are not
/// consulted: this path carries actual names.
pub fn resolve_or_create(conn: &Connection, name: &str) -> Result<NameResolution, String> {
    let name = name.trim();
    if name.is_empty() || !name.chars().any(char::is_alphanumeric) {
        return Ok(NameResolution::default());
    }
    let norm = super::normalize_name(name);
    let canonical: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM players WHERE name_norm = ?1",
            params![norm],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if canonical > 1 {
        return Ok(NameResolution::default());
    }
    let resolved = find_by_identity(conn, name, None)?;
    if resolved.player_id.is_some() {
        return Ok(NameResolution {
            player_id: resolved.player_id,
            identity_id: resolved.identity_id,
            created: false,
        });
    }
    let identity_owners: i64 = conn
        .query_row(
            "SELECT COUNT(DISTINCT player_id) FROM player_identities WHERE name_norm = ?1",
            params![norm],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if identity_owners > 1 {
        return Ok(NameResolution::default());
    }
    let player = create(conn, name, None)?;
    Ok(NameResolution {
        player_id: Some(player.id),
        identity_id: None,
        created: true,
    })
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
        let norm = super::normalize_name(new_name);
        let taken: Option<String> = conn
            .query_row(
                "SELECT id FROM players WHERE name_norm = ?1 AND id <> ?2 LIMIT 1",
                params![norm, id],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| e.to_string())?;
        if taken.is_some() {
            return Err(format!("a player named '{new_name}' already exists"));
        }
        player.name = new_name.to_string();
        player.name_norm = norm;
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
            // Same rule as before: a game is only removed when the other side
            // has no player of its own to keep it for.
            tx.execute(
                "DELETE FROM games
                  WHERE id IN (
                    SELECT mine.game_id FROM game_participants mine
                     WHERE mine.player_id = ?1
                       AND NOT EXISTS (
                         SELECT 1 FROM game_participants other
                          WHERE other.game_id = mine.game_id
                            AND other.player_id IS NOT NULL
                            AND other.player_id <> ?1
                       )
                  )",
                params![id],
            )
            .map_err(|e| e.to_string())?;
            prune_players_without_games(&tx)?;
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
        .prepare("SELECT player_id FROM game_participants WHERE game_id = ?1")
        .map_err(|e| e.to_string())?;
    for game_id in game_ids {
        let rows = stmt
            .query_map(params![game_id.as_ref()], |row| row.get::<_, Option<String>>(0))
            .map_err(|e| e.to_string())?;
        for row in rows {
            if let Some(id) = row.map_err(|e| e.to_string())? {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
    }
    Ok(ids)
}

/// Centralized lifecycle cleanup: a player that has appeared in a game and
/// lost its last association is removed. Manually created players keep their
/// zero-game row (`has_been_in_game = 0`). Returns how many were removed.
pub fn prune_players_without_games(conn: &Connection) -> Result<usize, String> {
    conn.execute(
        "DELETE FROM players
          WHERE has_been_in_game = 1
            AND NOT EXISTS (SELECT 1 FROM game_participants gp WHERE gp.player_id = players.id)",
        [],
    )
    .map_err(|e| e.to_string())
}

/// Record that a player appeared in a game, making it eligible for cleanup.
pub fn mark_has_been_in_game(conn: &Connection, id: &str) -> Result<(), String> {
    conn.execute(
        "UPDATE players SET has_been_in_game = 1 WHERE id = ?1 AND has_been_in_game = 0",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

/// Player rows sharing a normalized name. They cannot be merged
/// automatically; the user resolves them through the player interface.
pub fn duplicate_name_groups(conn: &Connection) -> Result<Vec<DuplicatePlayerName>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {PLAYER_COLS} FROM players
              WHERE name_norm IN (
                SELECT name_norm FROM players GROUP BY name_norm HAVING COUNT(*) > 1
              )
              ORDER BY name_norm, created_at, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_player)
        .map_err(|e| e.to_string())?;
    let mut groups: Vec<DuplicatePlayerName> = Vec::new();
    for player in rows {
        let player = player.map_err(|e| e.to_string())?;
        match groups.last_mut() {
            Some(group) if group.name_norm == player.name_norm => group.players.push(player),
            _ => groups.push(DuplicatePlayerName {
                name_norm: player.name_norm.clone(),
                players: vec![player],
            }),
        }
    }
    Ok(groups)
}

/// Try to enforce the unique normalized-name constraint. It is deferred
/// while legacy duplicates exist; this is re-run after every rename or
/// merge, and the index itself records whether the constraint is applied.
pub fn ensure_name_uniqueness(conn: &Connection) -> Result<bool, String> {
    let exists: bool = conn
        .query_row(
            "SELECT COUNT(*) > 0 FROM sqlite_master
              WHERE type = 'index' AND name = 'players_norm_unique_idx'",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if exists {
        return Ok(true);
    }
    let duplicates: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM (
               SELECT name_norm FROM players GROUP BY name_norm HAVING COUNT(*) > 1
             )",
            [],
            |row| row.get(0),
        )
        .map_err(|e| e.to_string())?;
    if duplicates > 0 {
        return Ok(false);
    }
    conn.execute_batch("CREATE UNIQUE INDEX players_norm_unique_idx ON players(name_norm);")
        .map_err(|e| e.to_string())?;
    Ok(true)
}

// ------------------------------------------------------------- identities

const IDENTITY_COLS: &str =
    "id, player_id, identity_type, name, name_norm, created_at, modified_at";

fn row_to_identity(row: &rusqlite::Row<'_>) -> rusqlite::Result<PlayerIdentity> {
    Ok(PlayerIdentity {
        id: row.get(0)?,
        player_id: row.get(1)?,
        identity_type: row.get(2)?,
        name: row.get(3)?,
        name_norm: row.get(4)?,
        created_at: row.get(5)?,
        modified_at: row.get(6)?,
    })
}

pub fn list_identities(
    conn: &Connection,
    player_id: &str,
) -> Result<Vec<PlayerIdentity>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {IDENTITY_COLS} FROM player_identities
              WHERE player_id = ?1 ORDER BY name_norm, name, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![player_id], row_to_identity)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn create_identity(
    conn: &Connection,
    input: &PlayerIdentityInput,
) -> Result<PlayerIdentity, String> {
    get(conn, &input.player_id)?;
    let name = input.name.trim();
    if name.is_empty() {
        return Err("identity name cannot be empty".into());
    }
    if input.identity_type != "otb" && input.identity_type != "alias" {
        return Err(format!("unsupported identity type '{}'", input.identity_type));
    }
    let norm = super::normalize_name(name);
    conn.query_row(
        &format!(
            "INSERT INTO player_identities
               (player_id, identity_type, name, name_norm, created_at, modified_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5) RETURNING {IDENTITY_COLS}"
        ),
        params![input.player_id, input.identity_type, name, norm, now_ms()],
        row_to_identity,
    )
    .map_err(|e| e.to_string())
}

pub fn delete_identity(conn: &Connection, id: &str) -> Result<(), String> {
    let changed = conn
        .execute("DELETE FROM player_identities WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("player identity not found: {id}"));
    }
    Ok(())
}

/// Merge one player profile into another in a single transaction. Games,
/// identities and accounts move to the target; the source row is removed only
/// after everything succeeded. Any error rolls the whole merge back.
pub fn merge_players(
    conn: &Connection,
    source_id: &str,
    target_id: &str,
) -> Result<PlayerMergeResult, String> {
    if source_id == target_id {
        return Err("cannot merge a player into itself".into());
    }
    let source = get(conn, source_id)?;
    get(conn, target_id)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start player merge: {e}"))?;
    let now = now_ms();
    let affected_games: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT DISTINCT game_id FROM game_participants WHERE player_id = ?1")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![source_id], |row| row.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?
    };
    // Identities move first: a participant references (identity_id,
    // player_id) together, so the identity must already belong to the target
    // when the participant follows.
    let identities = tx
        .execute(
            "UPDATE player_identities SET player_id = ?2, modified_at = ?3
              WHERE player_id = ?1",
            params![source_id, target_id, now],
        )
        .map_err(|e| e.to_string())? as i64;
    let participants = tx
        .execute(
            "UPDATE game_participants SET player_id = ?2, modified_at = ?3
              WHERE player_id = ?1",
            params![source_id, target_id, now],
        )
        .map_err(|e| e.to_string())? as i64;
    // Accounts keep their platform uniqueness: a conflicting account makes
    // the merge fail with the constraint message instead of dropping data.
    let accounts = tx
        .execute(
            "UPDATE online_accounts SET player_id = ?2, modified_at = ?3
              WHERE player_id = ?1",
            params![source_id, target_id, now],
        )
        .map_err(|e| format!("cannot move online accounts: {e}"))? as i64;
    if source.has_been_in_game {
        tx.execute(
            "UPDATE players SET has_been_in_game = 1, modified_at = ?2 WHERE id = ?1",
            params![target_id, now],
        )
        .map_err(|e| e.to_string())?;
    }
    // The legacy mirror still names the ids of the moved participants; it
    // must be updated before the source row goes away, or its deletion would
    // clear the freshly moved links.
    for game_id in affected_games {
        super::participants::sync_legacy_columns(&tx, &game_id)?;
    }
    tx.execute("DELETE FROM players WHERE id = ?1", params![source_id])
        .map_err(|e| e.to_string())?;
    tx.commit()
        .map_err(|e| format!("cannot commit player merge: {e}"))?;
    Ok(PlayerMergeResult {
        player: get(conn, target_id)?,
        participants,
        identities,
        accounts,
    })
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
    fn duplicate_normalized_names_are_rejected() {
        let conn = open_test_db();
        create(&conn, "Magnus Carlsen", None).expect("a");
        // Same person after normalization: never a second profile.
        assert!(create(&conn, "  magnus   CARLSEN ", None).is_err());
        // A distinguishable canonical name is the way to record namesakes.
        create(&conn, "Magnus Carlsen (Norway)", None).expect("namesake");
        assert_eq!(list(&conn, 10, 0).unwrap().len(), 2);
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

    /// Insert a minimal game; the database keeps its participants in step
    /// with the legacy columns (one linked side, one opponent).
    fn game_with(conn: &Connection, id: &str, player_id: Option<&str>, name: &str) {
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, result,
                                white_id, white_name, black_name, created_at, modified_at)
             VALUES (?1, '1. e4 *', 'provider-system-otb', 'otb', '*', ?2, ?3, 'Opponent', 1, 1)",
            params![id, player_id, name],
        )
        .unwrap();
    }

    #[test]
    fn the_whole_player_library_is_reachable_by_paging() {
        let conn = open_test_db();
        for i in 0..1200 {
            create(&conn, &format!("Player {i:04}"), None).expect("player");
        }
        create(&conn, "Zoe Zebra", None).expect("late alphabet");

        // Walk every page with the backend's own cap; the union is complete,
        // sorted and duplicate-free.
        let mut ids: Vec<String> = Vec::new();
        let mut names: Vec<String> = Vec::new();
        let mut offset = 0i64;
        loop {
            let page = query(
                &conn,
                &PlayerQueryInput {
                    limit: Some(500),
                    offset: Some(offset),
                    ..Default::default()
                },
            )
            .unwrap();
            if page.items.is_empty() {
                break;
            }
            offset += page.items.len() as i64;
            names.extend(page.items.iter().map(|p| p.player.name.clone()));
            ids.extend(page.items.iter().map(|p| p.player.id.clone()));
            if offset >= page.total {
                break;
            }
        }
        assert_eq!(ids.len(), 1201);
        let unique: std::collections::HashSet<&String> = ids.iter().collect();
        assert_eq!(unique.len(), 1201, "no page repeats a player");
        let mut sorted = names.clone();
        sorted.sort();
        assert_eq!(names, sorted, "sorting holds across pages");
        assert_eq!(names.last(), Some(&"Zoe Zebra".to_string()));

        // The search term reaches the end of the alphabet from any page.
        for term in ["zebra", "player 1199", "player 0"] {
            let found = query(
                &conn,
                &PlayerQueryInput {
                    search: Some(term.into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(found.total >= 1, "search {term} finds a player");
        }
        assert_eq!(
            query(
                &conn,
                &PlayerQueryInput {
                    search: Some("zebra".into()),
                    ..Default::default()
                },
            )
            .unwrap()
            .total,
            1
        );
    }

    #[test]
    fn a_profile_counts_otb_and_online_games_of_every_linked_account() {
        let conn = open_test_db();
        let klaas = create(&conn, "Klaas de Vries", None).expect("klaas");
        for i in 0..8 {
            game_with(&conn, &format!("otb-{i}"), Some(&klaas.id), "Klaas de Vries");
        }
        // A manually linked online account and the games imported from it.
        conn.execute(
            "INSERT INTO online_accounts
               (id, player_id, platform, username, username_norm, platform_user_id,
                enabled, created_at, modified_at)
             VALUES ('acc-1', ?1, 'lichess', 'chess_master', 'chess_master', 'ext-1',
                     1, 1, 1)",
            params![klaas.id],
        )
        .unwrap();
        conn.execute_batch("BEGIN");
        for i in 0..1000 {
            let game = format!("online-{i}");
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification,
                                    source_platform, external_game_id, white_id,
                                    white_name, created_at, modified_at)
                 VALUES (?1, '1. e4 *', 'provider-system-lichess', 'online', 'lichess',
                         ?1, ?2, 'chess_master', 1, 1)",
                params![game, klaas.id],
            )
            .unwrap();
        }
        conn.execute_batch("COMMIT");

        let stats = statistics(&conn, &klaas.id).unwrap();
        assert_eq!(stats.total_games, 1008, "8 OTB + 1000 online");
        assert_eq!(stats.white_games, 1008);
        // The profile's game list and the library filter agree.
        let listed = crate::db::collections::query(
            &conn,
            &crate::db::types::GameQueryInput {
                player_id: Some(klaas.id.clone()),
                limit: Some(5),
                offset: Some(0),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(listed.total, 1008);
    }

    #[test]
    fn a_manual_zero_game_player_is_never_pruned() {
        let conn = open_test_db();
        let manual = create(&conn, "Manual", None).expect("player");
        assert_eq!(prune_players_without_games(&conn).unwrap(), 0);
        assert!(get(&conn, &manual.id).is_ok());
    }

    #[test]
    fn a_player_that_appeared_in_a_game_leaves_with_its_last_game() {
        let conn = open_test_db();
        let alice = create(&conn, "Alice", None).expect("alice");
        game_with(&conn, "g1", Some(&alice.id), "Alice");
        assert!(get(&conn, &alice.id).unwrap().has_been_in_game);

        // One of two games deleted: the player stays.
        game_with(&conn, "g2", Some(&alice.id), "Alice");
        conn.execute("DELETE FROM games WHERE id = 'g1'", []).unwrap();
        assert_eq!(prune_players_without_games(&conn).unwrap(), 0);
        assert!(get(&conn, &alice.id).is_ok());

        // Last game deleted: the player goes too, but a manual row stays.
        let manual = create(&conn, "Manual", None).expect("manual");
        conn.execute("DELETE FROM games WHERE id = 'g2'", []).unwrap();
        assert_eq!(prune_players_without_games(&conn).unwrap(), 1);
        assert!(get(&conn, &alice.id).is_err());
        assert!(get(&conn, &manual.id).is_ok());
    }

    #[test]
    fn merging_moves_games_identities_and_accounts() {
        let conn = open_test_db();
        let source = create(&conn, "Klaas de Vries", None).expect("source");
        let target = create(&conn, "Klaas de Vries (Amsterdam)", None).expect("target");
        game_with(&conn, "g1", Some(&source.id), "Klaas de Vries");
        conn.execute(
            "INSERT INTO player_identities
               (player_id, identity_type, name, name_norm, created_at, modified_at)
             VALUES (?1, 'otb', 'K. de Vries', 'k. de vries', 1, 1)",
            params![source.id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO online_accounts
               (player_id, platform, username, username_norm, platform_user_id,
                enabled, created_at, modified_at)
             VALUES (?1, 'lichess', 'klaas_master', 'klaas_master', 'ext-9', 1, 1, 1)",
            params![source.id],
        )
        .unwrap();

        let result = merge_players(&conn, &source.id, &target.id).expect("merge");
        assert_eq!(result.player.id, target.id);
        assert_eq!((result.participants, result.identities, result.accounts), (1, 1, 1));
        assert!(get(&conn, &source.id).is_err(), "the source row is gone");
        assert_eq!(statistics(&conn, &target.id).unwrap().total_games, 1);
        let legacy: Option<String> = conn
            .query_row("SELECT white_id FROM games WHERE id = 'g1'", [], |row| row.get(0))
            .unwrap();
        assert_eq!(legacy.as_deref(), Some(target.id.as_str()), "legacy mirror follows");
        let owners: Vec<String> = {
            let mut stmt = conn
                .prepare(
                    "SELECT player_id FROM online_accounts
                     UNION ALL SELECT player_id FROM player_identities",
                )
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(owners, vec![target.id.clone(), target.id.clone()]);
    }

    #[test]
    fn a_failed_merge_rolls_back_completely() {
        let conn = open_test_db();
        let source = create(&conn, "Source", None).expect("source");
        let target = create(&conn, "Target", None).expect("target");
        game_with(&conn, "g1", Some(&source.id), "Source");
        // The last step (deleting the source row) is refused: every earlier
        // transfer must roll back with it.
        conn.execute_batch(&format!(
            "CREATE TRIGGER refuse_source_delete BEFORE DELETE ON players
               WHEN OLD.id = '{}'
               BEGIN SELECT RAISE(ABORT, 'merge refused'); END;",
            source.id
        ))
        .expect("trigger");

        let error = merge_players(&conn, &source.id, &target.id).unwrap_err();
        assert!(error.contains("merge refused"), "{error}");
        assert!(get(&conn, &source.id).is_ok(), "the source survives");
        assert!(get(&conn, &target.id).is_ok());
        let owner: Option<String> = conn
            .query_row(
                "SELECT player_id FROM game_participants WHERE game_id = 'g1'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(owner.as_deref(), Some(source.id.as_str()), "no transfer leaked");
        assert_eq!(statistics(&conn, &target.id).unwrap().total_games, 0);
    }
}

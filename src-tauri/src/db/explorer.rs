// Read-only opening explorer.
//
// Historical games are stored as full PGN text (`games.pgn`) with no
// per-move tables, so an explorer query replays the mainline of every
// in-scope game and aggregates the continuations of one position. Scope
// filters reuse the game browser's single WHERE builder
// (`collections::pgns_matching`), so the explorer can never disagree with
// the library about which games match.
//
// Position identity is an EPD key (placement + side to move + castling
// rights + en-passant square only when a legal en-passant capture exists).
// That matches chessops' `makeFen(setup, { epd: true })` behavior in the
// frontend, drops the irrelevant move clocks, and avoids raw-FEN string
// comparisons.
//
// Statistical rules:
// - `total_games` counts distinct games whose mainline reaches the position.
// - A game contributes to a move at most once, using the first occurrence
//   of the position in its mainline. This keeps move percentages <= 100%
//   even when a game repeats a position (for example after a knight tour).
// - Results come from the stored game result, from the game's perspective:
//   1-0 is a White win, 0-1 a Black win, 1/2-1/2 a draw. `*` is reported as
//   `unknown` and is never folded into draws.
// - Mainline only: PGN variations are annotations, not separate games.
// - Malformed PGNs and unsupported variants (anything but standard chess)
//   are excluded and counted in `skipped_games` instead of being silently
//   miscounted.
// - Games that end at the position count in `total_games` but have no next
//   move, so move percentages can total less than 100%.

use std::collections::HashMap;
use std::io::Cursor;
use std::ops::ControlFlow;

use pgn_reader::{RawTag, Reader, SanPlus, Visitor};
use rusqlite::Connection;
use shakmaty::fen::{Epd, Fen};
use shakmaty::{CastlingMode, Chess, EnPassantMode, Position};

use super::collections;
use super::types::{ExplorerMove, ExplorerQueryInput, ExplorerResponse};

/// Result classes, always from the game's perspective.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum GameResult {
    WhiteWin,
    Draw,
    BlackWin,
    Unknown,
}

impl GameResult {
    fn from_stored(result: &str) -> Self {
        match result {
            "1-0" => GameResult::WhiteWin,
            "0-1" => GameResult::BlackWin,
            "1/2-1/2" => GameResult::Draw,
            _ => GameResult::Unknown,
        }
    }
}

struct NextMove {
    uci: String,
    san: String,
    fen_after: String,
}

struct GameOutcome {
    reached: bool,
    next: Option<NextMove>,
}

/// Next-move accumulator for one UCI continuation.
struct MoveAccum {
    san: String,
    fen_after: String,
    games: i64,
    white_wins: i64,
    draws: i64,
    black_wins: i64,
    unknown: i64,
}

#[derive(Default)]
struct Tags {
    fen: Option<String>,
    variant: Option<String>,
}

struct GameState {
    pos: Chess,
    reached: bool,
    next: Option<NextMove>,
}

struct ExplorerVisitor {
    target: Epd,
}

impl Visitor for ExplorerVisitor {
    type Tags = Tags;
    type Movetext = GameState;
    type Output = Result<GameOutcome, String>;

    fn begin_tags(&mut self) -> ControlFlow<Self::Output, Self::Tags> {
        ControlFlow::Continue(Tags::default())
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
        let pos = match tags.fen {
            Some(fen) => match parse_position(&fen) {
                Ok(pos) => pos,
                Err(error) => return ControlFlow::Break(Err(error)),
            },
            None => Chess::default(),
        };
        ControlFlow::Continue(GameState {
            pos,
            reached: false,
            next: None,
        })
    }

    fn san(&mut self, state: &mut Self::Movetext, san_plus: SanPlus) -> ControlFlow<Self::Output> {
        let is_target = Epd::from_position(&state.pos, EnPassantMode::Legal) == self.target;
        let mv = match san_plus.san.to_move(&state.pos) {
            Ok(mv) => mv,
            Err(error) => return ControlFlow::Break(Err(format!("illegal move: {error}"))),
        };
        state.pos.play_unchecked(mv);
        if is_target {
            state.reached = true;
            // First occurrence only: later repeats of the same position must not
            // count the game twice or add a second next move.
            if state.next.is_none() {
                state.next = Some(NextMove {
                    uci: mv.to_uci(CastlingMode::Standard).to_string(),
                    san: san_plus.san.to_string(),
                    fen_after: Fen::from_position(&state.pos, EnPassantMode::Legal).to_string(),
                });
            }
        }
        ControlFlow::Continue(())
    }

    fn end_game(&mut self, state: Self::Movetext) -> Self::Output {
        Ok(GameOutcome {
            reached: state.reached,
            next: state.next,
        })
    }
}

/// Parse and validate a FEN using the same standard-chess rules used for
/// every stored game. Errors are returned to the caller verbatim.
pub(crate) fn parse_position(fen: &str) -> Result<Chess, String> {
    let fen = Fen::from_ascii(fen.trim().as_bytes()).map_err(|e| format!("invalid FEN: {e}"))?;
    fen.into_position(CastlingMode::Standard)
        .map_err(|e| format!("illegal position: {e}"))
}

/// Canonical position identity shared by the explorer and position-filtered
/// library queries.
pub(crate) fn position_key(fen: &str) -> Result<Epd, String> {
    let position = parse_position(fen)?;
    Ok(Epd::from_position(&position, EnPassantMode::Legal))
}

/// Whether one stored PGN's mainline reaches `target`. Malformed or
/// unsupported-variant games are skipped rather than reported as matches.
pub(crate) fn reaches_position(pgn: &str, target: &Epd) -> bool {
    matches!(scan_game(pgn, target), Ok(outcome) if outcome.reached)
}

/// Byte index where movetext begins: after the tag block and its separating
/// blank line, or the start of the text when there are no tags. `renderFullPgn`
/// (the only writer in the app) always emits the standard blank line.
fn movetext_start(pgn: &str) -> usize {
    let mut pos = 0;
    let mut saw_tag = false;
    for line in pgn.split_inclusive('\n') {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if saw_tag {
                return pos + line.len();
            }
        } else if trimmed.starts_with('[') {
            saw_tag = true;
        } else if saw_tag {
            return pos;
        } else {
            return 0;
        }
        pos += line.len();
    }
    pgn.len()
}

fn skip_brace(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut i = start + 1;
    while i < bytes.len() {
        if bytes[i] == b'}' {
            return Ok(i + 1);
        }
        i += 1;
    }
    Err("unterminated PGN comment".into())
}

fn skip_line(bytes: &[u8], start: usize) -> usize {
    let mut i = start;
    while i < bytes.len() && bytes[i] != b'\n' {
        i += 1;
    }
    i
}

fn skip_variation(bytes: &[u8], start: usize) -> Result<usize, String> {
    let mut depth = 0usize;
    let mut i = start;
    while i < bytes.len() {
        match bytes[i] {
            b'{' => {
                i = skip_brace(bytes, i)?;
                continue;
            }
            b';' => {
                i = skip_line(bytes, i + 1);
                continue;
            }
            b'(' => {
                depth += 1;
                i += 1;
                continue;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                i += 1;
                if depth == 0 {
                    return Ok(i);
                }
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    Err("unterminated PGN variation".into())
}

/// `pgn-reader` silently skips tokens it cannot parse, which would let a
/// malformed game's remaining moves replay as a different game. Validate the
/// token stream first (delegating SAN syntax to shakmaty) so such games are
/// reported as skipped instead. This is a guard, not a second PGN parser:
/// comments, variations, NAGs, move numbers, and results are skipped exactly
/// like the reader does; the mainline replay still comes from `pgn-reader`.
fn validate_movetext(pgn: &str) -> Result<(), String> {
    let text = &pgn[movetext_start(pgn)..];
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let mut line_start = true;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => {
                line_start = true;
                i += 1;
            }
            b' ' | b'\t' | b'\r' => i += 1,
            b'{' => {
                i = skip_brace(bytes, i)?;
                line_start = false;
            }
            b';' => {
                i = skip_line(bytes, i + 1);
                line_start = true;
            }
            b'%' if line_start => {
                i = skip_line(bytes, i + 1);
                line_start = true;
            }
            b'(' => {
                i = skip_variation(bytes, i)?;
                line_start = false;
            }
            b')' => return Err("unbalanced ')' in PGN movetext".into()),
            b'}' => return Err("unbalanced '}' in PGN movetext".into()),
            b'$' => {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                line_start = false;
            }
            b'*' => {
                i += 1;
                line_start = false;
            }
            _ => {
                let start = i;
                while i < bytes.len()
                    && !matches!(
                        bytes[i],
                        b' ' | b'\t' | b'\r' | b'\n' | b'{' | b'}' | b'(' | b')' | b';'
                    )
                {
                    i += 1;
                }
                validate_token(&text[start..i])?;
                line_start = false;
            }
        }
    }
    Ok(())
}

fn validate_token(token: &str) -> Result<(), String> {
    super::game_metadata::validate_san_token(token)
}

/// Replay one stored PGN and report whether its mainline reaches `target`
/// and, if so, its first continuation. The strict token guard runs first so
/// malformed games cannot slip through `pgn-reader`'s tolerant lexer.
fn scan_game(pgn: &str, target: &Epd) -> Result<GameOutcome, String> {
    validate_movetext(pgn)?;
    let mut reader = Reader::new(Cursor::new(pgn.as_bytes()));
    let mut visitor = ExplorerVisitor {
        target: target.clone(),
    };
    match reader.read_game(&mut visitor) {
        Ok(Some(outcome)) => outcome,
        Ok(None) => Err("empty PGN".into()),
        Err(error) => Err(format!("cannot parse PGN: {error}")),
    }
}

/// Aggregate the openings explorer at `input.fen` over the games matching
/// the library scope filters. Read-only: never writes to the database.
pub fn query(conn: &Connection, input: &ExplorerQueryInput) -> Result<ExplorerResponse, String> {
    let target = position_key(&input.fen)?;
    let games = collections::pgns_matching(conn, &input.game_query())?;

    let mut total_games = 0i64;
    let mut skipped_games = 0i64;
    let mut accum: HashMap<String, MoveAccum> = HashMap::new();

    for (_id, pgn, result) in games {
        let outcome = match scan_game(&pgn, &target) {
            Ok(outcome) => outcome,
            Err(_) => {
                // Malformed or unsupported-variant game: visible in the report,
                // never partially folded into the statistics.
                skipped_games += 1;
                continue;
            }
        };
        if !outcome.reached {
            continue;
        }
        total_games += 1;
        let Some(next) = outcome.next else { continue };
        let entry = accum.entry(next.uci).or_insert_with(|| MoveAccum {
            san: next.san,
            fen_after: next.fen_after,
            games: 0,
            white_wins: 0,
            draws: 0,
            black_wins: 0,
            unknown: 0,
        });
        entry.games += 1;
        match GameResult::from_stored(&result) {
            GameResult::WhiteWin => entry.white_wins += 1,
            GameResult::Draw => entry.draws += 1,
            GameResult::BlackWin => entry.black_wins += 1,
            GameResult::Unknown => entry.unknown += 1,
        }
    }

    let mut moves: Vec<ExplorerMove> = accum
        .into_iter()
        .map(|(uci, move_accum)| ExplorerMove {
            uci,
            san: move_accum.san,
            fen_after: move_accum.fen_after,
            games: move_accum.games,
            white_wins: move_accum.white_wins,
            draws: move_accum.draws,
            black_wins: move_accum.black_wins,
            unknown: move_accum.unknown,
            percentage: if total_games > 0 {
                move_accum.games as f64 * 100.0 / total_games as f64
            } else {
                0.0
            },
        })
        .collect();
    // Frequency first, then SAN/UCI so the order is stable across queries.
    moves.sort_by(|a, b| {
        b.games
            .cmp(&a.games)
            .then_with(|| a.san.cmp(&b.san))
            .then_with(|| a.uci.cmp(&b.uci))
    });

    Ok(ExplorerResponse {
        position: target.to_string(),
        total_games,
        skipped_games,
        moves,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::types::{GameInput, GameQueryInput};
    use crate::db::{collections, folders, open_test_db, players};

    const INITIAL_FEN: &str = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
    const AFTER_E4_FEN: &str = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";
    const AFTER_E4_E5_FEN: &str = "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2";
    const AFTER_E4_E5_NF3_FEN: &str =
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2";
    /// After 1.e4 Nf6 2.e5 d5: White to move, d6 is a legal en-passant capture.
    const AFTER_E5_D5_FEN: &str = "rnbqkb1r/ppp1pppp/5n2/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq d6 0 3";

    fn game_input(moves: &str, result: &str) -> GameInput {
        GameInput {
      white_id: None,
      black_id: None,
      white_name: Some("White".into()),
      black_name: Some("Black".into()),
      white_elo: None,
      black_elo: None,
      result: Some(result.into()),
      date: None,
      event: None,
      site: None,
      round: None,
      comments: None,
      pgn: format!(
        "[Event \"Test\"]\n[White \"White\"]\n[Black \"Black\"]\n[Result \"{result}\"]\n\n{moves} {result}\n"
      ),
    }
    }

    fn add(conn: &Connection, moves: &str, result: &str) -> String {
        collections::create_game(conn, None, &game_input(moves, result))
            .expect("insert game")
            .id
    }

    fn add_variant(conn: &Connection, moves: &str, result: &str, variant: &str) -> String {
        // Raw insert on purpose: variant games can only exist in older
        // libraries now (the Stage 3 gate rejects them at every ingestion
        // path), and the explorer must still skip them gracefully.
        let pgn = format!(
      "[Event \"Test\"]\n[White \"White\"]\n[Black \"Black\"]\n[Result \"{result}\"]\n[Variant \"{variant}\"]\n\n{moves} {result}\n"
    );
        conn.query_row(
            "INSERT INTO games (id, white_name, black_name, result, pgn, provider_id, \
             classification, created_at, modified_at) \
             VALUES (lower(hex(randomblob(16))), 'White', 'Black', ?1, ?2, \
             'provider-system-otb', 'otb', 1, 1) RETURNING id",
            rusqlite::params![result, pgn],
            |row| row.get(0),
        )
        .expect("insert variant game")
    }

    fn query_at(conn: &Connection, fen: &str) -> ExplorerResponse {
        query(
            conn,
            &ExplorerQueryInput {
                fen: fen.into(),
                ..Default::default()
            },
        )
        .expect("explorer query")
    }

    fn scoped(
        conn: &Connection,
        fen: &str,
        patch: impl FnOnce(&mut ExplorerQueryInput),
    ) -> ExplorerResponse {
        let mut input = ExplorerQueryInput {
            fen: fen.into(),
            ..Default::default()
        };
        patch(&mut input);
        query(conn, &input).expect("scoped explorer query")
    }

    fn find<'a>(response: &'a ExplorerResponse, san: &str) -> &'a ExplorerMove {
        response
            .moves
            .iter()
            .find(|m| m.san == san)
            .unwrap_or_else(|| panic!("move {san} missing from {:?}", response.moves))
    }

    #[test]
    fn game_ids_scope_the_explorer_to_explicit_games() {
        let conn = open_test_db();
        let selected = add(&conn, "1. e4 e5 2. Nf3 Nc6", "1-0");
        add(&conn, "1. d4 d5 2. c4 e6", "0-1");
        assert_eq!(query_at(&conn, INITIAL_FEN).total_games, 2);

        let scoped = scoped(&conn, INITIAL_FEN, |input| {
            input.game_ids = Some(vec![selected]);
        });
        assert_eq!(scoped.total_games, 1, "only the chosen game is replayed");
        assert_eq!(find(&scoped, "e4").games, 1);
        assert!(scoped.moves.iter().all(|move_| move_.san != "d4"));
    }

    #[test]
    fn aggregates_moves_percentages_and_results() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5 2. Nf3 Nc6", "1-0");
        add(&conn, "1. e4 c5 2. Nf3 d6", "1/2-1/2");
        add(&conn, "1. e4 e6 2. d4 d5", "0-1");
        add(&conn, "1. d4 d5 2. c4 e6", "1-0");
        add(&conn, "1. d4 Nf6 2. c4 g6", "*");

        let response = query_at(&conn, INITIAL_FEN);
        assert_eq!(response.total_games, 5);
        assert_eq!(response.skipped_games, 0);
        assert_eq!(response.moves.len(), 2);

        let e4 = find(&response, "e4");
        assert_eq!(e4.uci, "e2e4");
        assert_eq!(e4.games, 3);
        assert_eq!(e4.white_wins, 1);
        assert_eq!(e4.draws, 1);
        assert_eq!(e4.black_wins, 1);
        assert_eq!(e4.unknown, 0);
        assert!((e4.percentage - 60.0).abs() < 1e-9);
        assert_eq!(
            e4.fen_after,
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"
        );

        let d4 = find(&response, "d4");
        assert_eq!(d4.games, 2);
        assert_eq!(d4.white_wins, 1);
        assert_eq!(d4.draws, 0);
        assert_eq!(d4.black_wins, 0);
        assert_eq!(d4.unknown, 1, "unfinished games are not draws");
        assert!((d4.percentage - 40.0).abs() < 1e-9);

        // Sorted by frequency descending.
        assert_eq!(response.moves[0].san, "e4");
        assert_eq!(response.moves[1].san, "d4");
    }

    #[test]
    fn navigates_through_returned_fens() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5 2. Nf3 Nc6", "1-0");
        add(&conn, "1. e4 c5 2. Nf3 d6", "0-1");

        let root = query_at(&conn, INITIAL_FEN);
        let e4 = find(&root, "e4");
        assert_eq!(e4.fen_after, AFTER_E4_FEN);

        let after_e4 = query_at(&conn, &e4.fen_after);
        assert_eq!(after_e4.total_games, 2);
        assert_eq!(find(&after_e4, "e5").games, 1);
        assert_eq!(find(&after_e4, "c5").games, 1);

        let after_e5 = query_at(&conn, AFTER_E4_E5_FEN);
        let nf3 = find(&after_e5, "Nf3");
        assert_eq!(nf3.games, 1);
        assert_eq!(nf3.fen_after, AFTER_E4_E5_NF3_FEN);
        assert_eq!(query_at(&conn, AFTER_E4_E5_NF3_FEN).total_games, 1);
    }

    #[test]
    fn en_passant_matters_only_when_legal() {
        let conn = open_test_db();
        add(&conn, "1. e4 Nf6 2. e5 d5 3. exd6 exd6", "1-0");
        // After 1.e4: no legal en-passant capture, so the keys match even when
        // the input FEN carries a stale "e3" square.
        add(&conn, "1. e4 e5", "1-0");
        // Both games start 1.e4, so the position is reached twice; the stale ep
        // square must not split it into a different key.
        let stale = query_at(
            &conn,
            "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1",
        );
        assert_eq!(
            stale.total_games, 2,
            "illegal ep squares are not part of identity"
        );
        assert_eq!(find(&stale, "e5").games, 1);
        assert_eq!(find(&stale, "Nf6").games, 1);

        let with_ep = query_at(&conn, AFTER_E5_D5_FEN);
        assert_eq!(with_ep.total_games, 1);
        assert_eq!(find(&with_ep, "exd6").uci, "e5d6");

        let without_ep = query_at(
            &conn,
            "rnbqkb1r/ppp1pppp/5n2/3pP3/8/8/PPPP1PPP/RNBQKBNR w KQkq - 0 3",
        );
        assert_eq!(
            without_ep.total_games, 0,
            "a missing legal ep square is a different position"
        );
    }

    #[test]
    fn castling_rights_and_side_to_move_are_part_of_identity() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5", "1-0");

        assert_eq!(query_at(&conn, AFTER_E4_FEN).total_games, 1);
        assert_eq!(
            query_at(
                &conn,
                "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 1"
            )
            .total_games,
            0,
            "side to move matters"
        );
        assert_eq!(
            query_at(
                &conn,
                "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b - - 0 1"
            )
            .total_games,
            0,
            "castling rights matter"
        );
    }

    #[test]
    fn a_game_counts_once_via_its_first_occurrence() {
        let conn = open_test_db();
        // The initial position occurs again after 3...Ng8; the later e4 must
        // not be credited as a second continuation of the same game.
        add(&conn, "1. Nf3 Nf6 2. Ng1 Ng8 3. e4 e5", "1-0");

        let response = query_at(&conn, INITIAL_FEN);
        assert_eq!(response.total_games, 1);
        assert_eq!(response.moves.len(), 1);
        assert_eq!(find(&response, "Nf3").games, 1);
        assert!(response.moves.iter().all(|m| m.san != "e4"));
    }

    #[test]
    fn variations_are_not_counted_as_games() {
        let conn = open_test_db();
        add(&conn, "1. e4 (1. d4 d5) 1... e5 2. Nf3", "1-0");

        let response = query_at(&conn, INITIAL_FEN);
        assert_eq!(response.total_games, 1);
        assert_eq!(response.moves.len(), 1);
        assert_eq!(response.moves[0].san, "e4");
    }

    #[test]
    fn malformed_and_variant_games_are_skipped_and_reported() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5", "1-0");
        // Structurally storable (the browser only validates FEN structure), but
        // not replayable: this must be excluded, not miscounted.
        add(&conn, "1. e4 e5 2. Qh9", "*");
        add_variant(&conn, "1. e4 e5", "*", "Crazyhouse");

        let response = query_at(&conn, INITIAL_FEN);
        assert_eq!(response.total_games, 1);
        assert_eq!(response.skipped_games, 2);
        assert_eq!(find(&response, "e4").games, 1);
    }

    #[test]
    fn location_and_player_filters_scope_the_statistics() {
        let conn = open_test_db();
        let folder = folders::create(&conn, "Openings", None, None).expect("folder");
        let collection = collections::create_collection(&conn, "Mine", Some(&folder.id), None)
            .expect("collection");
        let alice = players::create(&conn, "Alice", None).expect("player");

        let mut in_collection = game_input("1. e4 e5", "1-0");
        in_collection.white_id = Some(alice.id.clone());
        collections::create_game(&conn, Some(&collection.id), &in_collection)
            .expect("collection game");
        add(&conn, "1. d4 d5", "1-0");

        let by_folder = scoped(&conn, INITIAL_FEN, |input| {
            input.folder_id = Some(folder.id.clone());
        });
        assert_eq!(by_folder.total_games, 1);
        assert_eq!(find(&by_folder, "e4").games, 1);
        assert!(by_folder.moves.iter().all(|m| m.san != "d4"));

        let unfiled = scoped(&conn, INITIAL_FEN, |input| input.unfiled = Some(true));
        assert_eq!(unfiled.total_games, 1);
        assert_eq!(find(&unfiled, "d4").games, 1);

        let by_player = scoped(&conn, INITIAL_FEN, |input| {
            input.player_id = Some(alice.id.clone());
            input.color = Some("white".into());
        });
        assert_eq!(by_player.total_games, 1);
        assert_eq!(find(&by_player, "e4").games, 1);

        // The reused browser filters reject a color without a player.
        let error = query(
            &conn,
            &ExplorerQueryInput {
                fen: INITIAL_FEN.into(),
                color: Some("white".into()),
                ..Default::default()
            },
        )
        .expect_err("color without player must fail");
        assert!(error.contains("requires a player"), "{error}");
    }

    #[test]
    fn partial_player_name_search_matches_either_side_without_a_player_id() {
        let conn = open_test_db();
        let mut first = game_input("1. e4 e5", "1-0");
        first.white_name = Some("Pim".into());
        first.black_name = Some("Tim".into());
        collections::create_game(&conn, None, &first).expect("first game");
        let mut second = game_input("1. d4 d5", "0-1");
        second.white_name = Some("Jim".into());
        second.black_name = Some("Ann".into());
        collections::create_game(&conn, None, &second).expect("second game");

        let all = scoped(&conn, INITIAL_FEN, |input| input.search = Some("im".into()));
        assert_eq!(all.total_games, 2, "Pim/Tim and Jim all match");
        assert_eq!(find(&all, "e4").games, 1);
        assert_eq!(find(&all, "d4").games, 1);

        let only_jim = scoped(&conn, INITIAL_FEN, |input| input.search = Some("jim".into()));
        assert_eq!(only_jim.total_games, 1);
        assert_eq!(find(&only_jim, "d4").games, 1);
        assert!(only_jim.moves.iter().all(|m| m.san != "e4"));
    }

    #[test]
    fn advanced_filters_scope_the_statistics() {
        let conn = open_test_db();
        let alice = players::create(&conn, "Alice", None).expect("alice");
        let bob = players::create(&conn, "Bob", None).expect("bob");

        let rich_input = |moves: &str,
                          result: &str,
                          date: &str,
                          eco: &str,
                          opening: &str,
                          white: &str,
                          black: &str| {
            let mut input = game_input(moves, result);
            input.date = Some(date.into());
            input.white_id = Some(white.into());
            input.black_id = Some(black.into());
            input.pgn = format!(
        "[Event \"Test\"]\n[White \"Alice\"]\n[Black \"Bob\"]\n[Result \"{result}\"]\n[Date \"{date}\"]\n[ECO \"{eco}\"]\n[Opening \"{opening}\"]\n\n{moves} {result}\n"
      );
            input
        };

        collections::create_game(
            &conn,
            None,
            &rich_input(
                "1. e4 e5",
                "1-0",
                "2024.03.15",
                "C20",
                "King's Pawn Game",
                &alice.id,
                &bob.id,
            ),
        )
        .expect("game 1");
        collections::create_game(
            &conn,
            None,
            &rich_input(
                "1. d4 d5",
                "0-1",
                "2023.01.01",
                "D00",
                "Queen's Pawn Game",
                &bob.id,
                &alice.id,
            ),
        )
        .expect("game 2");
        collections::create_game(&conn, None, &game_input("1. e4 c5", "1/2-1/2")).expect("game 3");

        let by_opening = scoped(&conn, INITIAL_FEN, |input| {
            input.opening = Some("king's pawn".into());
        });
        assert_eq!(by_opening.total_games, 1);
        assert_eq!(find(&by_opening, "e4").games, 1);

        let by_eco = scoped(&conn, INITIAL_FEN, |input| input.eco = Some("d0".into()));
        assert_eq!(by_eco.total_games, 1);
        assert_eq!(find(&by_eco, "d4").games, 1);

        let by_date = scoped(&conn, INITIAL_FEN, |input| {
            input.date_from = Some("2024-01-01".into());
            input.date_to = Some("2024-12-31".into());
            input.include_undated = Some(false);
        });
        assert_eq!(by_date.total_games, 1);
        assert_eq!(find(&by_date, "e4").games, 1);

        let by_opponent = scoped(&conn, INITIAL_FEN, |input| {
            input.opponent_player_id = Some(bob.id.clone());
        });
        assert_eq!(by_opponent.total_games, 2);

        let by_result = scoped(&conn, INITIAL_FEN, |input| {
            input.player_id = Some(alice.id.clone());
            input.color = Some("white".into());
            input.result = Some("win".into());
        });
        assert_eq!(by_result.total_games, 1);
        assert_eq!(find(&by_result, "e4").games, 1);

        let bad_date = query(
            &conn,
            &ExplorerQueryInput {
                fen: INITIAL_FEN.into(),
                date_from: Some("not-a-date".into()),
                ..Default::default()
            },
        )
        .expect_err("invalid date must fail");
        assert!(bad_date.contains("invalid date bound"), "{bad_date}");
    }

    #[test]
    fn empty_scope_and_invalid_fen_are_reported() {
        let conn = open_test_db();
        let empty = query_at(&conn, INITIAL_FEN);
        assert_eq!(empty.total_games, 0);
        assert_eq!(
            empty.position,
            INITIAL_FEN.split(' ').take(4).collect::<Vec<_>>().join(" ")
        );
        assert!(empty.moves.is_empty());

        let error = query(
            &conn,
            &ExplorerQueryInput {
                fen: "not a fen".into(),
                ..Default::default()
            },
        )
        .expect_err("invalid FEN must fail");
        assert!(error.contains("invalid FEN"), "{error}");
    }

    #[test]
    fn explorer_queries_are_read_only() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5", "1-0");
        let before: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, pgn FROM games ORDER BY id")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        let _ = query_at(&conn, INITIAL_FEN);
        let after: Vec<(String, String)> = {
            let mut stmt = conn
                .prepare("SELECT id, pgn FROM games ORDER BY id")
                .unwrap();
            stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap()
        };
        assert_eq!(before, after);
    }

    #[test]
    fn match_none_scope_matches_no_games() {
        let conn = open_test_db();
        add(&conn, "1. e4 e5 2. Nf3 Nc6", "1-0");
        assert_eq!(query_at(&conn, INITIAL_FEN).total_games, 1);

        let empty = scoped(&conn, INITIAL_FEN, |input| {
            input.match_none = Some(true);
        });
        assert_eq!(empty.total_games, 0, "an empty folder selection is a filter");
        assert!(empty.moves.is_empty());
        assert_eq!(
            scoped(&conn, INITIAL_FEN, |input| input.match_none = Some(false)).total_games,
            1,
            "explicit false keeps the unfiltered scope"
        );
    }

    #[test]
    fn game_query_scope_only_carries_explorer_filters() {
        let input = ExplorerQueryInput {
            fen: INITIAL_FEN.into(),
            game_ids: Some(vec!["g-1".into(), "g-2".into()]),
            folder_id: Some("f".into()),
            unfiled: Some(true),
            source: Some("games.pgn".into()),
            source_label: Some("Extern.pgn".into()),
            source_kind: Some("online".into()),
            classification: Some("online".into()),
            classifications: Some(vec!["online".into()]),
            provider: Some("lichess".into()),
            providers: Some(vec!["lichess".into()]),
            provider_ids: Some(vec![crate::db::providers::PROVIDER_LICHESS.into()]),
            custom: Some(false),
            online_account_id: Some("acc-1".into()),
            online_account_ids: Some(vec!["acc-1".into()]),
            online_account_key: Some("lichess:john".into()),
            online_account_keys: Some(vec!["lichess:john".into()]),
            player_id: Some("p".into()),
            search: Some("Ali".into()),
            color: Some("white".into()),
            opponent_player_id: Some("o".into()),
            result: Some("win".into()),
            opening: Some("Italian".into()),
            eco: Some("C50".into()),
            date_from: Some("2024-01-01".into()),
            date_to: Some("2024-12-31".into()),
            include_undated: Some(false),
            match_none: Some(true),
            collection_id: Some("c".into()),
            collection_ids: Some(vec!["c".into(), "d".into()]),
            top_level: Some(true),
        };
        let scope: GameQueryInput = input.game_query();
        assert_eq!(scope.game_ids, Some(vec!["g-1".into(), "g-2".into()]));
        assert_eq!(scope.folder_id.as_deref(), Some("f"));
        assert_eq!(scope.unfiled, Some(true));
        assert_eq!(scope.player_id.as_deref(), Some("p"));
        assert_eq!(scope.search.as_deref(), Some("Ali"));
        assert_eq!(scope.color.as_deref(), Some("white"));
        assert_eq!(scope.opponent_player_id.as_deref(), Some("o"));
        assert_eq!(scope.result.as_deref(), Some("win"));
        assert_eq!(scope.opening.as_deref(), Some("Italian"));
        assert_eq!(scope.eco.as_deref(), Some("C50"));
        assert_eq!(scope.date_from.as_deref(), Some("2024-01-01"));
        assert_eq!(scope.date_to.as_deref(), Some("2024-12-31"));
        assert_eq!(scope.include_undated, Some(false));
        assert_eq!(scope.match_none, Some(true));
        assert_eq!(scope.collection_id.as_deref(), Some("c"));
        assert_eq!(scope.collection_ids, Some(vec!["c".into(), "d".into()]));
        assert_eq!(scope.top_level, Some(true));
        assert_eq!(scope.source_kind.as_deref(), Some("online"));
        assert_eq!(scope.provider.as_deref(), Some("lichess"));
        assert_eq!(scope.online_account_id.as_deref(), Some("acc-1"));
        assert_eq!(scope.online_account_key.as_deref(), Some("lichess:john"));
        assert_eq!(scope.limit, None);
    }
}

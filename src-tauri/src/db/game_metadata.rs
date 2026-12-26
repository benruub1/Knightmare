// Shared metadata extraction from PGN text.
//
// Shared metadata extraction for every ingestion path (PGN import via
// `collections::insert_game`, online import via `db::sync::normalize`, manual
// saves via `insert_game`/`update_game_in_tx`, and the platform adapters'
// header reads via `sync::pgn`), so the rules cannot drift between paths.
// Stage 1 centralized the existing header lifts with no stored-behaviour
// change. Stage 2 adds ply counting: `ply_count` is the mainline half-move
// count; `move_count` is derived as `(ply_count + 1) / 2` in the DTOs.
// Stage 3 adds variant detection: the library accepts standard chess only
// (custom starting positions included) and rejects Chess960 and every other
// variant at every ingestion path, before anything is inserted. No variant
// column is stored; detection is a validation gate over the PGN (plus an
// optional provider hint), designed so Chess960 can become a stored,
// supported format later without restructuring the import paths.

/// Extractor output version stamped on every row `extract` processes.
/// 0 in the database means "legacy row, never extracted". Bumped in each
/// later stage that teaches the extractor a new field, so backfill can
/// find rows a previous version already processed. Rows are marked
/// processed at the current version even when a field could not be
/// extracted (the reason lands in `ExtractedMetadata::errors` /
/// `games.metadata_extraction_error`); NULL fields alone never mean
/// "unprocessed".
pub(crate) const METADATA_EXTRACTED_VERSION: i64 = 5;

/// The header-derived metadata of one PGN document, exactly as previously
/// lifted per call site: raw quoted tag values, with Elo and OpeningPly
/// already parsed (unparseable values are `None`, never an error).
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub struct ExtractedMetadata {
    pub white_name: Option<String>,
    pub black_name: Option<String>,
    pub white_elo: Option<i64>,
    pub black_elo: Option<i64>,
    pub result: Option<String>,
    pub date: Option<String>,
    pub event: Option<String>,
    pub site: Option<String>,
    pub round: Option<String>,
    pub eco: Option<String>,
    pub opening: Option<String>,
    pub opening_ply: Option<i64>,
    /// Game-level comment: leading movetext `{ ... }` comment(s) (shape
    /// directives stripped), or a `[comments "..."]` / `[comment "..."]`
    /// header when no leading comment is present.
    pub comments: Option<String>,
    /// Mainline half-moves (depth-0 SAN tokens). `None` when the PGN has
    /// no countable movetext; a movetext containing only a result token
    /// counts as 0.
    pub ply_count: Option<i64>,
    /// Trimmed original `TimeControl` header (`Some("-")` untimed,
    /// `Some("?")` unknown, `None` when the header is absent).
    pub time_control_raw: Option<String>,
    /// Parsed stages: `Some(vec![])` for `-`/`?`, `None` when absent or
    /// malformed (see `errors`).
    pub time_control: Option<Vec<super::types::TimeControlStage>>,
    /// First-stage summaries of the parsed stages.
    pub time_control_base_seconds: Option<i64>,
    pub time_control_increment_seconds: Option<i64>,
    /// Canonical category from `classify_time_control` (always set after
    /// extraction, including `unknown`/`untimed`).
    pub time_control_category: Option<String>,
    /// Non-fatal extraction problems, prefixed by field (`ply_count: …`,
    /// `time_control: …`) so both survive together in one stored string
    /// without duplication.
    pub errors: Vec<String>,
}

/// Pull a quoted tag value (`[Key "Value"]`) out of a PGN. Keys must be
/// followed by whitespace so `[FEN` never matches `[FENExtra`. The value is
/// taken up to the **last** quote on the line, so values containing quotes
/// survive. Returns `None` for a malformed or absent line.
pub(crate) fn extract_header(pgn: &str, key: &str) -> Option<String> {
    let prefix = format!("[{key}");
    for line in pgn.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix(&prefix) else {
            continue;
        };
        let rest = rest.trim_start();
        if !rest.starts_with([' ', '\t', '"']) {
            continue;
        }
        let Some(rest) = rest.trim_start().strip_prefix('"') else {
            continue;
        };
        if let Some(end) = rest.rfind('"') {
            return Some(rest[..end].to_string());
        }
    }
    None
}

/// Parse one tag line into its key and raw quoted value. Tolerant of stray
/// whitespace; returns `None` for lines that are not tag pairs.
fn parse_tag_line(line: &str) -> Option<(&str, &str)> {
    let rest = line.trim().strip_prefix('[')?.trim_start();
    let key_end = rest.find(|c: char| c.is_whitespace() || c == '"' || c == ']')?;
    if key_end == 0 {
        return None;
    }
    let key = &rest[..key_end];
    let rest = rest[key_end..].trim_start().strip_prefix('"')?;
    let end = rest.rfind('"')?;
    Some((key, &rest[..end]))
}

/// Decode the standard PGN tag escapes (`\"`, `\\`, `\n`, `\r`).
fn unescape_tag_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

/// Locate a `[comments "…"]` / `[comment "…"]` header (case-insensitive).
/// The outer `Some` means such a header line exists; the inner value is its
/// decoded, trimmed text (empty -> `None`).
pub(crate) fn comment_header(pgn: &str) -> Option<Option<String>> {
    let mut saw_tag = false;
    for line in pgn.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            if saw_tag {
                break;
            }
            continue;
        }
        let Some((key, raw)) = parse_tag_line(trimmed) else {
            if saw_tag {
                break;
            }
            continue;
        };
        saw_tag = true;
        if !key.eq_ignore_ascii_case("comments") && !key.eq_ignore_ascii_case("comment") {
            continue;
        }
        let value = unescape_tag_value(raw);
        let trimmed = value.trim();
        return Some(if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        });
    }
    None
}

/// Read a `[comments "…"]` / `[comment "…"]` header (case-insensitive).
fn extract_comments_header(pgn: &str) -> Option<String> {
    comment_header(pgn).flatten()
}

/// Remove `[%csl ...]` / `[%cal ...]` shape directives from a comment text,
/// mirroring the frontend parser (malformed directives stay in the text).
pub(crate) fn strip_shape_directives(text: &str) -> String {
    fn valid_directive(directive: &str) -> bool {
        let Some(rest) = directive
            .strip_prefix("[%csl")
            .or_else(|| directive.strip_prefix("[%cal"))
        else {
            return false;
        };
        let Some(rest) = rest.strip_suffix(']') else {
            return false;
        };
        let Some(rest) = rest.strip_prefix(' ') else {
            return false;
        };
        if rest.is_empty() {
            return false;
        }
        for spec in rest.split(',') {
            let bytes = spec.as_bytes();
            if bytes.len() != 3 && bytes.len() != 5 {
                return false;
            }
            if !matches!(bytes[0], b'R' | b'G' | b'Y' | b'B') {
                return false;
            }
            if !(b'a'..=b'h').contains(&bytes[1]) || !(b'1'..=b'8').contains(&bytes[2]) {
                return false;
            }
            if bytes.len() == 5
                && (!(b'a'..=b'h').contains(&bytes[3]) || !(b'1'..=b'8').contains(&bytes[4]))
            {
                return false;
            }
        }
        true
    }

    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("[%") {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        if let Some(end) = tail.find(']') {
            let directive = &tail[..=end];
            if valid_directive(directive) {
                rest = &tail[end + 1..];
                continue;
            }
        }
        out.push_str("[%");
        rest = &tail[2..];
    }
    out.push_str(rest);
    out.trim().to_string()
}

/// Extract the leading root brace comment(s) of the movetext, if any.
pub(crate) fn extract_root_comment(pgn: &str) -> Option<String> {
    let movetext = &pgn[movetext_start(pgn)..];
    let bytes = movetext.as_bytes();
    let mut index = 0usize;
    let mut texts = Vec::new();
    while index < bytes.len() {
        while index < bytes.len() && bytes[index].is_ascii_whitespace() {
            index += 1;
        }
        if index < bytes.len() && bytes[index] == b'%' {
            index = skip_line(bytes, index + 1);
            continue;
        }
        if index >= bytes.len() || bytes[index] != b'{' {
            break;
        }
        let Some(end) = bytes[index + 1..].iter().position(|&b| b == b'}') else {
            break;
        };
        let raw = &movetext[index + 1..index + 1 + end];
        let text = strip_shape_directives(raw);
        if !text.is_empty() {
            texts.push(text);
        }
        index += end + 2;
    }
    if texts.is_empty() {
        None
    } else {
        Some(texts.join("\n"))
    }
}

/// Extract the game-level comment from leading root brace comments, falling
/// back to a `[comments "…"]` / `[comment "…"]` header.
pub(crate) fn extract_game_comment(pgn: &str) -> Option<String> {
    extract_root_comment(pgn).or_else(|| extract_comments_header(pgn))
}

/// Parse an Elo rating header. Empty, non-numeric and out-of-range values are
/// "not recorded" rather than errors: imported PGNs commonly carry `?` or `-`.
pub(crate) fn parse_elo(value: &str) -> Option<i64> {
    let rating: i64 = value.trim().parse().ok()?;
    (1..=4000).contains(&rating).then_some(rating)
}

/// Extract every header-derived field the library stores from one PGN text.
pub(crate) fn extract(pgn: &str) -> ExtractedMetadata {
    let mut extracted = ExtractedMetadata {
        white_name: extract_header(pgn, "White"),
        black_name: extract_header(pgn, "Black"),
        white_elo: extract_header(pgn, "WhiteElo").and_then(|v| parse_elo(&v)),
        black_elo: extract_header(pgn, "BlackElo").and_then(|v| parse_elo(&v)),
        result: extract_header(pgn, "Result"),
        date: extract_header(pgn, "Date"),
        event: extract_header(pgn, "Event"),
        site: extract_header(pgn, "Site"),
        round: extract_header(pgn, "Round"),
        eco: extract_header(pgn, "ECO"),
        opening: extract_header(pgn, "Opening"),
        opening_ply: extract_header(pgn, "OpeningPly")
            .and_then(|value| value.trim().parse::<i64>().ok()),
        comments: extract_game_comment(pgn),
        ply_count: None,
        time_control_raw: None,
        time_control: None,
        time_control_base_seconds: None,
        time_control_increment_seconds: None,
        time_control_category: None,
        errors: Vec::new(),
    };
    match mainline_length(pgn) {
        Ok(length) => extracted.ply_count = Some(length.ply_count),
        Err(error) => extracted.errors.push(format!("ply_count: {error}")),
    }
    if let Some(raw) = extract_header(pgn, "TimeControl") {
        let raw = raw.trim().to_string();
        match parse_time_control(&raw) {
            Ok(stages) => {
                if let Some(first) = stages.first() {
                    extracted.time_control_base_seconds = Some(i64::from(first.base_seconds));
                    extracted.time_control_increment_seconds =
                        Some(i64::from(first.increment_seconds));
                }
                extracted.time_control = Some(stages);
            }
            Err(error) => extracted.errors.push(format!("time_control: {error}")),
        }
        extracted.time_control_raw = Some(raw);
    }
    extracted.time_control_category = Some(
        classify_time_control(
            extracted.time_control_raw.as_deref(),
            extracted.time_control.as_deref(),
        )
        .to_string(),
    );
    extracted
}

/// Classify a parsed time control into its canonical category.
///
/// Rules (approved Stage 5 policy):
/// - `-` (untimed) ⇒ `untimed`; missing header, `?`, and malformed values
///   ⇒ `unknown`. The three unknown cases stay distinguishable via the
///   raw/stages/error fields; they share only this category.
/// - Correspondence takes precedence: first stage with `moves = 1` and
///   `base_seconds >= 86400` (>= 1 day per move) ⇒ `correspondence`. A
///   merely long base never implies correspondence.
/// - Otherwise the **first stage only** is classified (later stages are
///   conditional on reaching their move limit, which is not assumed),
///   using `effective = base + 40 * increment` computed in u64:
///   `< 180` bullet, `< 600` blitz, `< 1800` rapid, otherwise classical.
///   Examples: `1+0`/`2+1` bullet; `3+0`/`5+3` blitz; `10+0`/`15+10`
///   rapid; `30+0`/`30+20` classical.
pub(crate) fn classify_time_control(
    raw: Option<&str>,
    stages: Option<&[super::types::TimeControlStage]>,
) -> &'static str {
    let Some(stages) = stages else {
        return "unknown";
    };
    let Some(first) = stages.first() else {
        // Empty stage list: `-` is untimed, `?` (and anything else that
        // parsed empty) is unknown.
        return if raw == Some("-") { "untimed" } else { "unknown" };
    };
    if first.moves == Some(1) && first.base_seconds >= 86_400 {
        return "correspondence";
    }
    let effective = u64::from(first.base_seconds) + 40 * u64::from(first.increment_seconds);
    if effective < 180 {
        "bullet"
    } else if effective < 600 {
        "blitz"
    } else if effective < 1800 {
        "rapid"
    } else {
        "classical"
    }
}

/// Parse a PGN `TimeControl` value into stages. Grammar: stages separated
/// by `:`; each stage is `[moves/]base[+increment]`. `-` (no time control)
/// and `?` (unknown) both parse to an empty stage list — callers
/// distinguish them via the preserved raw value. Errors are specific;
/// nothing is guessed. Only the final stage may omit its move limit.
pub(crate) fn parse_time_control(
    raw: &str,
) -> Result<Vec<super::types::TimeControlStage>, String> {
    use super::types::TimeControlStage;
    let raw = raw.trim();
    if raw.is_empty() {
        return Err("empty time control value".into());
    }
    if raw == "-" || raw == "?" {
        return Ok(Vec::new());
    }
    let parse_seconds = |text: &str, what: &str| -> Result<u32, String> {
        if text.is_empty() || !text.chars().all(|c| c.is_ascii_digit()) {
            return Err(format!("invalid {what} in time control: {text:?}"));
        }
        text.parse::<u32>()
            .map_err(|_| format!("{what} out of range in time control: {text:?}"))
    };
    let mut stages = Vec::new();
    for (index, stage_text) in raw.split(':').enumerate() {
        let stage_text = stage_text.trim();
        if stage_text.is_empty() {
            return Err(format!("empty stage {} in time control", index + 1));
        }
        let mut parts = stage_text.split('+');
        let base_part = parts.next().unwrap_or("");
        let increment_part = parts.next();
        if parts.next().is_some() {
            return Err(format!("malformed stage {stage_text:?} in time control"));
        }
        let (moves, base_text) = match base_part.split('/').collect::<Vec<_>>().as_slice() {
            [base] => (None, *base),
            [moves, base] => {
                let moves = parse_seconds(moves, "move limit")?;
                if moves == 0 {
                    return Err("move limit must be positive in time control".into());
                }
                (Some(moves), *base)
            }
            _ => return Err(format!("malformed stage {stage_text:?} in time control")),
        };
        let base_seconds = parse_seconds(base_text, "base seconds")?;
        let increment_seconds = match increment_part {
            None => 0,
            Some(text) => parse_seconds(text, "increment")?,
        };
        stages.push(TimeControlStage {
            moves,
            base_seconds,
            increment_seconds,
        });
    }
    for (index, stage) in stages.iter().enumerate() {
        if stage.moves.is_none() && index + 1 != stages.len() {
            return Err(
                "only the final time-control stage may omit a move limit".into(),
            );
        }
    }
    Ok(stages)
}

/// Serialize parsed stages for `games.time_control_json` (`None` stays
/// NULL in the database).
pub(crate) fn time_control_json(
    stages: &Option<Vec<super::types::TimeControlStage>>,
) -> Option<String> {
    stages
        .as_ref()
        .map(|stages| serde_json::to_string(stages).unwrap_or_else(|_| "[]".into()))
}

// ---------------------------------------------------------- variant gate

/// What the variant signals in a game add up to. `Other` carries a display
/// name (canonical for known variants, the original header value for
/// unrecognized ones); `Unknown` carries the raw value when the signal
/// itself is malformed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum DetectedVariant {
    Standard,
    Chess960,
    Other(String),
    Unknown(String),
}

/// Reduce a variant label to lowercase alphanumerics for comparison:
/// `"King of the Hill"`, `"king-of-the-hill"` and `"kingOfTheHill"` all
/// become `"kingofthehill"`.
fn variant_slug(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

/// Classify one variant label (a `Variant`/`Rules` header value or a
/// provider-supplied key). Absent/empty and the standard synonyms are
/// `Standard`; a recognised label keeps its canonical display name.
fn classify_variant_label(raw: &str) -> DetectedVariant {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DetectedVariant::Standard;
    }
    match variant_slug(trimmed).as_str() {
        "" => DetectedVariant::Unknown(trimmed.to_string()),
        "standard" | "chess" | "normal" | "default" => DetectedVariant::Standard,
        // A position is not a variant: some writers label a custom-FEN
        // standard game "fromPosition". Standard rules remain standard.
        "fromposition" => DetectedVariant::Standard,
        "chess960" | "fischerrandom" | "fischerandom" | "fischer960" | "960" | "frc" => {
            DetectedVariant::Chess960
        }
        "antichess" | "loserschess" => DetectedVariant::Other("Antichess".into()),
        "crazyhouse" => DetectedVariant::Other("Crazyhouse".into()),
        "atomic" => DetectedVariant::Other("Atomic".into()),
        "horde" => DetectedVariant::Other("Horde".into()),
        "kingofthehill" | "koth" => DetectedVariant::Other("King of the Hill".into()),
        "threecheck" | "3check" => DetectedVariant::Other("Three-check".into()),
        "racingkings" => DetectedVariant::Other("Racing Kings".into()),
        _ => DetectedVariant::Other(trimmed.to_string()),
    }
}

/// Does the `[FEN]` header use Shredder-FEN castling (file letters such as
/// `HAha` instead of `KQkq`)? That encoding is only produced for Chess960,
/// so it establishes Chess960 even when no header says so. An unusual
/// piece placement alone proves nothing and is never treated as a variant.
fn fen_implies_chess960(pgn: &str) -> bool {
    let Some(fen) = extract_header(pgn, "FEN") else {
        return false;
    };
    let mut fields = fen.split_whitespace();
    let _placement = fields.next();
    let _stm = fields.next();
    let Some(castling) = fields.next() else {
        return false;
    };
    castling
        .chars()
        .any(|c| matches!(c, 'A'..='H' | 'a'..='h'))
}

/// Combine every variant signal available for a game — provider hint, the
/// `[Variant]` and `[Rules]` PGN headers, and the FEN encoding — into one
/// detection. A non-standard signal anywhere rejects: Chess960 first, then
/// the other/unknown signals in header order (`Variant` before `Rules`),
/// then the FEN, then the provider hint. An absent signal establishes
/// nothing either way; standard is the outcome only when no signal says
/// otherwise. A custom starting position (`[SetUp "1"]`/`[FEN]`) with
/// standard rules is `Standard`, never a variant.
pub(crate) fn detect_variant(pgn: &str, provider_hint: Option<&str>) -> DetectedVariant {
    let mut signals: Vec<DetectedVariant> = Vec::new();
    for key in ["Variant", "Rules"] {
        if let Some(raw) = extract_header(pgn, key) {
            signals.push(classify_variant_label(&raw));
        }
    }
    if signals.iter().any(|d| *d == DetectedVariant::Chess960) {
        return DetectedVariant::Chess960;
    }
    if let Some(found) = signals
        .iter()
        .find(|d| **d != DetectedVariant::Standard)
        .cloned()
    {
        return found;
    }
    if fen_implies_chess960(pgn) {
        return DetectedVariant::Chess960;
    }
    if let Some(hint) = provider_hint {
        let detected = classify_variant_label(hint);
        if detected != DetectedVariant::Standard {
            return detected;
        }
    }
    DetectedVariant::Standard
}

/// The Stage 3 ingestion gate: standard chess (custom starting positions
/// included) passes; Chess960, every other recognised variant, and
/// malformed variant information are rejected with a specific reason.
/// Callers invoke this before any INSERT, so a rejected game never leaves
/// a partial row; batch importers surface the error per game.
pub(crate) fn validate_supported_variant(
    pgn: &str,
    provider_hint: Option<&str>,
) -> Result<(), String> {
    match detect_variant(pgn, provider_hint) {
        DetectedVariant::Standard => Ok(()),
        DetectedVariant::Chess960 => Err(
            "Chess960 (Fischer Random) games are not currently supported".into(),
        ),
        DetectedVariant::Other(name) => {
            Err(format!("unsupported chess variant: {name}"))
        }
        DetectedVariant::Unknown(raw) => Err(format!(
            "unrecognized variant information ({raw:?}); standard chess cannot be established"
        )),
    }
}

// ------------------------------------------------------- backfill plan

/// The stored metadata fields backfill may read (and, for eligible rows,
/// write). `result` is select-only: it is never proposed for change.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct StoredBackfillRow {
    pub id: String,
    pub pgn: String,
    pub ply_count: Option<i64>,
    pub eco: Option<String>,
    pub opening: Option<String>,
    pub opening_ply: Option<i64>,
    pub white_elo: Option<i64>,
    pub black_elo: Option<i64>,
    pub date: Option<String>,
    pub event: Option<String>,
    pub site: Option<String>,
    pub round: Option<String>,
    pub result: Option<String>,
    pub comments: Option<String>,
    pub time_control_raw: Option<String>,
    pub time_control_json: Option<String>,
    pub time_control_base_seconds: Option<i64>,
    pub time_control_increment_seconds: Option<i64>,
    pub time_control_category: Option<String>,
    pub metadata_extraction_error: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) enum ProposedValue {
    Int(Option<i64>),
    Text(Option<String>),
}

impl ProposedValue {
    fn shown(&self) -> Option<String> {
        match self {
            ProposedValue::Int(v) => v.map(|n| n.to_string()),
            ProposedValue::Text(v) => v.clone(),
        }
    }
}

/// The single ownership/precedence application shared by the dry run and
/// the production backfill. Pure-derived fields refresh from extraction
/// but never to NULL over a stored value; user-editable fields fill NULLs
/// only. Unsupported variants propose no field changes at all.
pub(crate) struct RecordPlan {
    pub unsupported_reason: Option<String>,
    pub proposed_error: Option<String>,
    /// Proposed values in fixed write order (excludes version/result).
    pub values: Vec<(&'static str, ProposedValue)>,
    pub extracted: ExtractedMetadata,
}

fn plan_record(stored: &StoredBackfillRow) -> RecordPlan {
    if let Err(reason) = validate_supported_variant(&stored.pgn, None) {
        return RecordPlan {
            unsupported_reason: Some(reason.clone()),
            proposed_error: Some(format!("variant: {reason}")),
            values: Vec::new(),
            extracted: ExtractedMetadata::default(),
        };
    }
    let extracted = extract(&stored.pgn);
    let derived_int = |stored_v: &Option<i64>, new: Option<i64>| ProposedValue::Int(match new {
        Some(v) => Some(v),
        None => *stored_v,
    });
    let derived_text = |stored_v: &Option<String>, new: &Option<String>| {
        ProposedValue::Text(match new {
            Some(v) => Some(v.clone()),
            None => stored_v.clone(),
        })
    };
    let user_int = |stored_v: &Option<i64>, new: Option<i64>| {
        ProposedValue::Int(stored_v.or(new))
    };
    let user_text = |stored_v: &Option<String>, new: &Option<String>| {
        ProposedValue::Text(stored_v.clone().or_else(|| new.clone()))
    };
    let stored_comments = stored
        .comments
        .as_deref()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_string);
    let values = vec![
        ("ply_count", derived_int(&stored.ply_count, extracted.ply_count)),
        ("eco", derived_text(&stored.eco, &extracted.eco)),
        ("opening", derived_text(&stored.opening, &extracted.opening)),
        (
            "opening_ply",
            derived_int(&stored.opening_ply, extracted.opening_ply),
        ),
        ("white_elo", user_int(&stored.white_elo, extracted.white_elo)),
        ("black_elo", user_int(&stored.black_elo, extracted.black_elo)),
        ("date", user_text(&stored.date, &extracted.date)),
        ("event", user_text(&stored.event, &extracted.event)),
        ("site", user_text(&stored.site, &extracted.site)),
        ("round", user_text(&stored.round, &extracted.round)),
        ("comments", user_text(&stored_comments, &extracted.comments)),
        (
            "time_control_raw",
            derived_text(&stored.time_control_raw, &extracted.time_control_raw),
        ),
        (
            "time_control_json",
            derived_text(
                &stored.time_control_json,
                &time_control_json(&extracted.time_control),
            ),
        ),
        (
            "time_control_base_seconds",
            derived_int(
                &stored.time_control_base_seconds,
                extracted.time_control_base_seconds,
            ),
        ),
        (
            "time_control_increment_seconds",
            derived_int(
                &stored.time_control_increment_seconds,
                extracted.time_control_increment_seconds,
            ),
        ),
        (
            "time_control_category",
            derived_text(&stored.time_control_category, &extracted.time_control_category),
        ),
    ];
    let proposed_error = if extracted.errors.is_empty() {
        None
    } else {
        Some(extracted.errors.join("; "))
    };
    RecordPlan {
        unsupported_reason: None,
        proposed_error,
        values,
        extracted,
    }
}

fn stored_value<'a>(stored: &'a StoredBackfillRow, field: &str) -> ProposedValue {
    match field {
        "ply_count" => ProposedValue::Int(stored.ply_count),
        "move_count" => ProposedValue::Int(stored.ply_count.map(|ply| (ply + 1) / 2)),
        "result" => ProposedValue::Text(stored.result.clone()),
        "eco" => ProposedValue::Text(stored.eco.clone()),
        "opening" => ProposedValue::Text(stored.opening.clone()),
        "opening_ply" => ProposedValue::Int(stored.opening_ply),
        "white_elo" => ProposedValue::Int(stored.white_elo),
        "black_elo" => ProposedValue::Int(stored.black_elo),
        "date" => ProposedValue::Text(stored.date.clone()),
        "event" => ProposedValue::Text(stored.event.clone()),
        "site" => ProposedValue::Text(stored.site.clone()),
        "round" => ProposedValue::Text(stored.round.clone()),
        "comments" => ProposedValue::Text(
            stored
                .comments
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string),
        ),
        "time_control_raw" => ProposedValue::Text(stored.time_control_raw.clone()),
        "time_control_json" => ProposedValue::Text(stored.time_control_json.clone()),
        "time_control_base_seconds" => ProposedValue::Int(stored.time_control_base_seconds),
        "time_control_increment_seconds" => {
            ProposedValue::Int(stored.time_control_increment_seconds)
        }
        "time_control_category" => {
            ProposedValue::Text(stored.time_control_category.clone())
        }
        _ => unreachable!("unknown backfill field {field}"),
    }
}

fn select_backfill_batch(
    conn: &rusqlite::Connection,
    after_id: Option<&str>,
    limit: i64,
) -> Result<Vec<StoredBackfillRow>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT id, pgn, ply_count, eco, opening, opening_ply, white_elo, black_elo, \
             date, event, site, round, result, time_control_raw, time_control_json, \
             time_control_base_seconds, time_control_increment_seconds, \
             time_control_category, metadata_extraction_error, comments FROM games \
             WHERE metadata_extracted_version < ?1 AND (?2 IS NULL OR id > ?2) \
             ORDER BY id LIMIT ?3",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(
            rusqlite::params![METADATA_EXTRACTED_VERSION, after_id, limit],
            |row| {
                Ok(StoredBackfillRow {
                    id: row.get(0)?,
                    pgn: row.get(1)?,
                    ply_count: row.get(2)?,
                    eco: row.get(3)?,
                    opening: row.get(4)?,
                    opening_ply: row.get(5)?,
                    white_elo: row.get(6)?,
                    black_elo: row.get(7)?,
                    date: row.get(8)?,
                    event: row.get(9)?,
                    site: row.get(10)?,
                    round: row.get(11)?,
                    result: row.get(12)?,
                    time_control_raw: row.get(13)?,
                    time_control_json: row.get(14)?,
                    time_control_base_seconds: row.get(15)?,
                    time_control_increment_seconds: row.get(16)?,
                    time_control_category: row.get(17)?,
                    metadata_extraction_error: row.get(18)?,
                    comments: row.get(19)?,
                })
            },
        )
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(rows)
}

// ------------------------------------------------------- dry-run report

/// How one field of one eligible record would be treated by a production
/// backfill, under the Stage 6 ownership rules + approved Stage 7 policy.
#[derive(Clone, Copy, PartialEq, Eq)]
enum FieldAction {
    Populate,
    Change,
    Preserve,
    Undeterminable,
}

fn classify_action(
    stored: &ProposedValue,
    proposed: &ProposedValue,
    undeterminable: bool,
) -> FieldAction {
    match (stored, proposed) {
        (ProposedValue::Int(None), ProposedValue::Int(Some(_)))
        | (ProposedValue::Text(None), ProposedValue::Text(Some(_))) => {
            if undeterminable {
                FieldAction::Undeterminable
            } else {
                FieldAction::Populate
            }
        }
        _ if stored != proposed => FieldAction::Change,
        _ => {
            if undeterminable
                && matches!(
                    (stored, proposed),
                    (ProposedValue::Int(None), ProposedValue::Int(None))
                        | (ProposedValue::Text(None), ProposedValue::Text(None))
                ) {
                FieldAction::Undeterminable
            } else {
                FieldAction::Preserve
            }
        }
    }
}

fn tally(
    fields: &mut Vec<super::types::MetadataBackfillFieldReport>,
    field: &str,
    action: FieldAction,
) {
    let report = fields
        .iter_mut()
        .find(|entry| entry.field == field)
        .expect("field pre-registered");
    match action {
        FieldAction::Populate => report.populated += 1,
        FieldAction::Change => report.changed += 1,
        FieldAction::Preserve => report.preserved += 1,
        FieldAction::Undeterminable => report.undeterminable += 1,
    }
}

fn truncate_shown(text: String) -> String {
    if text.len() > 80 {
        format!("{}…", &text[..77])
    } else {
        text
    }
}

/// Stage 7 Phase B dry run: select records below the current extraction
/// version, run the shared extraction + ownership rules in memory, and
/// report exactly what a production backfill would do. Performs **no**
/// writes. Deterministic for an unchanged database: id-ordered scan,
/// fixed field order, capped examples.
pub(crate) fn metadata_backfill_dry_run(
    conn: &rusqlite::Connection,
) -> Result<super::types::MetadataBackfillDryRunReport, String> {
    use super::types::{
        MetadataBackfillDryRunReport, MetadataBackfillExample, MetadataBackfillFieldReport,
    };
    let field_names = [
        "ply_count",
        "move_count",
        "eco",
        "opening",
        "opening_ply",
        "white_elo",
        "black_elo",
        "date",
        "event",
        "site",
        "round",
        "result",
        "comments",
        "time_control_raw",
        "time_control_json",
        "time_control_base_seconds",
        "time_control_increment_seconds",
        "time_control_category",
    ];
    let mut report = MetadataBackfillDryRunReport {
        field_reports: field_names
            .iter()
            .map(|field| MetadataBackfillFieldReport {
                field: field.to_string(),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    report.total_games = conn
        .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;

    // Stream eligible rows in id order (bounded by the select, no writes).
    let rows = select_backfill_batch(conn, None, i64::MAX)?;
    report.eligible_games = rows.len() as i64;
    report.already_current_games = report.total_games - report.eligible_games;

    let push_example = |report: &mut MetadataBackfillDryRunReport,
                            id: &str,
                            field: &str,
                            existing: Option<String>,
                            proposed: Option<String>| {
        if report.examples.len() < 20 {
            report.examples.push(MetadataBackfillExample {
                game_id: id.to_string(),
                field: field.to_string(),
                existing: existing.map(truncate_shown),
                proposed: proposed.map(truncate_shown),
            });
        }
    };

    for stored in &rows {
        let plan = plan_record(stored);
        if let Some(reason) = &plan.unsupported_reason {
            report.unsupported_variant_games += 1;
            report.games_with_critical_failures += 1;
            report.records_with_extraction_errors += 1;
            for field in &field_names {
                let is_some = match stored_value(stored, field) {
                    ProposedValue::Int(Some(_)) | ProposedValue::Text(Some(_)) => true,
                    _ => field == &"result" && stored.result.is_some(),
                };
                tally(
                    &mut report.field_reports,
                    field,
                    if is_some {
                        FieldAction::Preserve
                    } else {
                        FieldAction::Undeterminable
                    },
                );
            }
            push_example(
                &mut report,
                &stored.id,
                "variant",
                None,
                Some(format!("variant: {reason}")),
            );
            continue;
        }

        report.extractable_games += 1;
        let extracted = &plan.extracted;
        let ply_failed = extracted
            .errors
            .iter()
            .any(|e| e.starts_with("ply_count:"));
        let tc_failed = extracted
            .errors
            .iter()
            .any(|e| e.starts_with("time_control:"));
        if !extracted.errors.is_empty() {
            report.games_with_noncritical_errors += 1;
            report.records_with_extraction_errors += 1;
        }
        let mut disagreed = false;

        for (field, proposed) in &plan.values {
            let undeterminable = (*field == "ply_count" && ply_failed)
                || (field.starts_with("time_control") && tc_failed);
            let current = stored_value(stored, field);
            let action = classify_action(&current, proposed, undeterminable);
            tally(&mut report.field_reports, field, action);
            match action {
                FieldAction::Change => {
                    disagreed = true;
                    push_example(
                        &mut report,
                        &stored.id,
                        field,
                        current.shown(),
                        proposed.shown(),
                    );
                }
                FieldAction::Populate => push_example(
                    &mut report,
                    &stored.id,
                    field,
                    current.shown(),
                    proposed.shown(),
                ),
                _ => {}
            }
        }
        // move_count mirrors ply_count's action (derived, never stored).
        {
            let undeterminable = ply_failed;
            let current = ProposedValue::Int(stored.ply_count.map(|ply| (ply + 1) / 2));
            let proposed =
                ProposedValue::Int(extracted.ply_count.map(|ply| (ply + 1) / 2));
            // Extraction never nulls ply over a stored value (plan rule):
            // mirror the ply action for the derived field.
            let action = if stored.ply_count.is_none() && extracted.ply_count.is_some() {
                if undeterminable {
                    FieldAction::Undeterminable
                } else {
                    FieldAction::Populate
                }
            } else if stored.ply_count.is_some() && current != proposed {
                FieldAction::Change
            } else if stored.ply_count.is_none() && undeterminable {
                FieldAction::Undeterminable
            } else {
                FieldAction::Preserve
            };
            tally(&mut report.field_reports, "move_count", action);
        }

        // User-protected values: stored user fields differing from headers.
        let protected = [
            (
                "white_elo",
                stored.white_elo.map(|v| v.to_string()),
                extracted.white_elo.map(|v| v.to_string()),
            ),
            (
                "black_elo",
                stored.black_elo.map(|v| v.to_string()),
                extracted.black_elo.map(|v| v.to_string()),
            ),
            ("date", stored.date.clone(), extracted.date.clone()),
            ("event", stored.event.clone(), extracted.event.clone()),
            ("site", stored.site.clone(), extracted.site.clone()),
            ("round", stored.round.clone(), extracted.round.clone()),
            (
                "result",
                stored.result.clone(),
                extracted.result.clone(),
            ),
            (
                "comments",
                stored
                    .comments
                    .as_deref()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string),
                extracted.comments.clone(),
            ),
        ];
        for (field, existing, header) in &protected {
            if let (Some(existing), Some(header)) = (existing, header) {
                if existing != header {
                    report.protected_user_values += 1;
                    disagreed = true;
                    push_example(
                        &mut report,
                        &stored.id,
                        field,
                        Some(existing.clone()),
                        Some(header.clone()),
                    );
                }
            }
        }
        tally(
            &mut report.field_reports,
            "result",
            FieldAction::Preserve,
        );

        if disagreed {
            report.records_with_disagreements += 1;
        }
    }
    Ok(report)
}

// -------------------------------------------------- production backfill

/// Create and verify the pre-backfill backup. Refuses if the target
/// already exists (never overwrites an earlier backup), and verifies the
/// copy opens cleanly with the same schema version and game count before
/// returning. No game writes have happened yet when this runs.
fn verified_pre_backfill_backup(
    conn: &rusqlite::Connection,
    db_path: &std::path::Path,
) -> Result<std::path::PathBuf, String> {
    let schema_version = super::migrate::MIGRATIONS.len() as u32;
    let dest = std::path::PathBuf::from(format!(
        "{}.backup-v{}",
        db_path.display(),
        schema_version
    ));
    if dest.exists() {
        return Err(format!(
            "backup already exists at {}; refusing to overwrite it (rename or remove it first)",
            dest.display()
        ));
    }
    let backup = super::migrate::backup_db_file(conn, db_path, schema_version)?;
    let backup_conn = rusqlite::Connection::open(&backup)
        .map_err(|e| format!("cannot open backup {}: {e}", backup.display()))?;
    let integrity: String = backup_conn
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .map_err(|e| format!("backup integrity check failed: {e}"))?;
    if integrity != "ok" {
        return Err(format!(
            "backup integrity check reported {integrity:?}; refusing to continue"
        ));
    }
    let backup_version: i64 = backup_conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .map_err(|e| format!("cannot read backup schema version: {e}"))?;
    if backup_version != i64::from(schema_version) {
        return Err(format!(
            "backup schema version {backup_version} != {schema_version}; refusing to continue"
        ));
    }
    let source_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
        .map_err(|e| e.to_string())?;
    let backup_count: i64 = backup_conn
        .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
        .map_err(|e| format!("cannot count backup games: {e}"))?;
    if backup_count != source_count {
        return Err(format!(
            "backup game count {backup_count} != source {source_count}; refusing to continue"
        ));
    }
    Ok(backup)
}

/// Stage 7 Phase C production backfill. Explicit invocation only (a
/// command; never startup/migration/import side effects). Verifies a
/// backup first, then processes eligible rows in bounded id-ordered
/// batches. Each record is read, rechecked (version + PGN unchanged),
/// planned through the shared rules, and written conditionally in its own
/// transaction, so a failure or interruption can never leave a
/// half-updated record and a rerun resumes by the version predicate.
/// Unsupported variants receive only the variant error (version held).
/// Returns the run report including the verified backup path.
pub(crate) fn metadata_backfill_run(
    conn: &rusqlite::Connection,
    db_path: &std::path::Path,
    batch_size: i64,
) -> Result<super::types::MetadataBackfillRunReport, String> {
    use super::types::{MetadataBackfillErrorSample, MetadataBackfillRunReport};
    let backup = verified_pre_backfill_backup(conn, db_path)?;
    let schema_version = super::migrate::MIGRATIONS.len() as i64;
    let mut report = MetadataBackfillRunReport {
        backup_path: backup.display().to_string(),
        schema_version,
        total_games: conn
            .query_row("SELECT COUNT(*) FROM games", [], |row| row.get(0))
            .map_err(|e| e.to_string())?,
        ..Default::default()
    };
    let batch_size = batch_size.clamp(1, 1000);
    let mut cursor: Option<String> = None;
    loop {
        let rows = select_backfill_batch(conn, cursor.as_deref(), batch_size)?;
        if rows.is_empty() {
            break;
        }
        for stored in &rows {
            report.eligible_games += 1;
            let plan = plan_record(stored);
            let tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
            // Recheck inside the transaction: a concurrent edit (or an
            // already-processed row) is skipped, never overwritten.
            let current: Option<(String, i64)> = tx
                .query_row(
                    "SELECT pgn, metadata_extracted_version FROM games WHERE id = ?1",
                    rusqlite::params![stored.id],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some((current_pgn, current_version)) = current else {
                report.skipped += 1;
                continue;
            };
            if current_version >= METADATA_EXTRACTED_VERSION || current_pgn != stored.pgn {
                report.skipped += 1;
                continue;
            }
            use rusqlite::OptionalExtension;
    let outcome = if plan.unsupported_reason.is_some() {
                tx.execute(
                    "UPDATE games SET metadata_extraction_error = ?1 \
                     WHERE id = ?2 AND metadata_extracted_version < ?3 AND pgn = ?4",
                    rusqlite::params![
                        plan.proposed_error,
                        stored.id,
                        METADATA_EXTRACTED_VERSION,
                        stored.pgn
                    ],
                )
                .map(|n| {
                    if n == 1 {
                        report.unsupported_variant_games += 1;
                    } else {
                        report.skipped += 1;
                    }
                })
            } else {
                let mut changed = stored.metadata_extraction_error != plan.proposed_error;
                for (field, proposed) in &plan.values {
                    if &stored_value(stored, field) != proposed {
                        changed = true;
                        break;
                    }
                }
                let mut params: Vec<Box<dyn rusqlite::ToSql>> = Vec::new();
                let mut assignments = String::new();
                for (field, proposed) in &plan.values {
                    if !assignments.is_empty() {
                        assignments.push_str(", ");
                    }
                    assignments.push_str(&format!("{field} = ?{}", params.len() + 1));
                    match proposed {
                        ProposedValue::Int(v) => params.push(Box::new(*v)),
                        ProposedValue::Text(v) => params.push(Box::new(v.clone())),
                    }
                }
                assignments.push_str(&format!(
                    ", metadata_extraction_error = ?{}, metadata_extracted_version = ?{}",
                    params.len() + 1,
                    params.len() + 2
                ));
                params.push(Box::new(plan.proposed_error.clone()));
                params.push(Box::new(METADATA_EXTRACTED_VERSION));
                params.push(Box::new(stored.id.clone()));
                params.push(Box::new(METADATA_EXTRACTED_VERSION));
                params.push(Box::new(stored.pgn.clone()));
                let sql = format!(
                    "UPDATE games SET {assignments} \
                     WHERE id = ?{} AND metadata_extracted_version < ?{} AND pgn = ?{}",
                    params.len() - 2,
                    params.len() - 1,
                    params.len()
                );
                tx.execute(
                    &sql,
                    rusqlite::params_from_iter(params.iter().map(|b| b.as_ref())),
                )
                .map(|n| {
                    if n == 1 {
                        report.processed += 1;
                        if changed {
                            report.updated += 1;
                        } else {
                            report.unchanged += 1;
                        }
                    } else {
                        report.skipped += 1;
                    }
                })
            };
            match outcome {
                Ok(()) => tx.commit().map_err(|e| e.to_string())?,
                Err(e) => {
                    drop(tx);
                    report.failed += 1;
                    if report.errors.len() < 100 {
                        report.errors.push(MetadataBackfillErrorSample {
                            game_id: stored.id.clone(),
                            error: e.to_string(),
                        });
                    }
                }
            }
        }
        cursor = rows.last().map(|row| row.id.clone());
        if (rows.len() as i64) < batch_size {
            break;
        }
    }
    Ok(report)
}

/// `move_count` derived from a ply count: move-pairs played from the
/// starting position. The single definition used everywhere (the database's
/// generated `games.move_count` column mirrors the same formula).
pub(crate) fn move_count_for(ply_count: Option<i64>) -> Option<i64> {
    ply_count.map(|ply| (ply + 1) / 2)
}

/// Length of one game's mainline: half-moves and the derived move count.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct MainlineLength {
    pub ply_count: i64,
    pub move_count: i64,
}

/// The shared length extraction used for every game source (online, PGN
/// import, manual entry, edits): counts the mainline of the stored PGN and
/// derives the move count from it. Custom starting positions count the moves
/// actually played, exactly like games from the standard position.
pub(crate) fn mainline_length(pgn: &str) -> Result<MainlineLength, String> {
    let ply_count = count_mainline_ply(pgn)?;
    Ok(MainlineLength {
        ply_count,
        move_count: move_count_for(Some(ply_count)).unwrap_or(0),
    })
}

/// Validate one movetext token's SAN syntax (move numbers and annotations
/// already stripped). Shared with the explorer's replay guard, which must not
/// let `pgn-reader`'s tolerant lexer reinterpret a malformed game.
pub(crate) fn validate_san_token(token: &str) -> Result<(), String> {
    if matches!(token, "1-0" | "0-1" | "1/2-1/2" | "*") {
        return Ok(());
    }
    let mut rest = token;
    let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
    if digits > 0 {
        rest = &rest[digits..];
        if rest.starts_with('.') {
            rest = rest.trim_start_matches('.');
        }
    } else {
        rest = rest.trim_start_matches('.');
    }
    let rest = rest.trim_end_matches(['!', '?']);
    if rest.is_empty() || rest == "e.p." || rest == "ep" {
        return Ok(());
    }
    pgn_reader::SanPlus::from_ascii(rest.as_bytes())
        .map(|_| ())
        .map_err(|_| format!("unrecognized PGN token {token:?}"))
}

/// Byte index where movetext begins: after the tag block and its separating
/// blank line, or the start of the text when there are no tags. (Same rule
/// the explorer's replay uses.)
pub(crate) fn movetext_start(pgn: &str) -> usize {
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

/// Count mainline (variation-depth 0) SAN tokens structurally — no legality
/// replay, so an illegal SAN still counts as the half-move it claims to be,
/// and provider PGNs that were never chessops-validated are countable too.
/// Comments, line comments, %-escape lines, NAGs, move numbers and result
/// tokens are skipped. `Err` only when there is no movetext at all or the
/// token stream is unterminated.
pub(crate) fn count_mainline_ply(pgn: &str) -> Result<i64, String> {
    let text = &pgn[movetext_start(pgn)..];
    let bytes = text.as_bytes();
    let mut count: i64 = 0;
    let mut saw_token = false;
    let mut depth: usize = 0;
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
                depth += 1;
                saw_token = true;
                line_start = false;
                i += 1;
            }
            b')' => {
                depth = depth.saturating_sub(1);
                saw_token = true;
                line_start = false;
                i += 1;
            }
            b'$' => {
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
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
                let token = &text[start..i];
                line_start = false;
                if matches!(token, "1-0" | "0-1" | "1/2-1/2" | "*") {
                    saw_token = true;
                    continue;
                }
                // Strip a move-number prefix ("1.", "1...", "23.") and any
                // annotation suffix; what remains is the SAN (possibly
                // empty for a bare move number).
                let rest = token.trim_start_matches(|c: char| c.is_ascii_digit() || c == '.');
                let rest = rest.trim_end_matches(['!', '?']);
                if rest.is_empty() || rest == "e.p." || rest == "ep" {
                    continue;
                }
                // Garbage tokens are an extraction error, not a bogus count.
                validate_san_token(rest)?;
                saw_token = true;
                if depth == 0 {
                    count += 1;
                }
            }
        }
    }
    if depth != 0 {
        return Err("unterminated variation in PGN movetext".into());
    }
    if !saw_token {
        return Err("PGN has no movetext".into());
    }
    Ok(count)
}

/// Outcome of one `backfill_metadata` pass (the versioned startup data
/// migration): how many rows were processed, changed, left unchanged or
/// failed, with a capped failure sample.
#[derive(Clone, Debug, PartialEq, Eq, Default)]
pub(crate) struct BackfillReport {
    /// Rows whose extraction version was below the current one.
    pub processed: usize,
    /// Processed rows where at least one stored value changed.
    pub updated: usize,
    /// Processed rows that needed no value change (version stamp only).
    pub unchanged: usize,
    /// Rows that failed even the tolerant extraction (version left behind
    /// so a later run retries them).
    pub failed: usize,
    /// First few failures, sampled like the sync import reports.
    pub errors: Vec<(String, String)>,
}

/// Versioned one-time data migration, run automatically at database open
/// (and directly by migration tests): rows below the current extraction
/// version are reprocessed until none remain. The explicit, backed-up
/// production backfill command is `metadata_backfill_run` (which uses
/// `select_backfill_batch` and `plan_record`).
///
/// Extract metadata for legacy rows (`metadata_extracted_version` below
/// the current version), in id-cursor batches. Idempotent: processed rows
/// carry the current version afterwards, values are only written when they
/// differ (otherwise just the version stamp), and already-processed rows
/// are never selected again. A failed ply extraction keeps the stored
/// count, and existing user data (non-empty comments, memberships,
/// participants) is preserved; an empty comments column recovers the PGN's
/// game comment once.
pub(crate) fn backfill_metadata(
    conn: &rusqlite::Connection,
) -> Result<BackfillReport, String> {
    use rusqlite::params;
    let mut report = BackfillReport::default();
    let mut cursor: Option<String> = None;
    loop {
        let mut stmt = conn
            .prepare(
                "SELECT id, pgn, ply_count, metadata_extraction_error, \
                 time_control_raw, time_control_json, time_control_base_seconds, \
                 time_control_increment_seconds, time_control_category, comments \
                 FROM games WHERE metadata_extracted_version < ?1 AND (?2 IS NULL OR id > ?2) \
                 ORDER BY id LIMIT 500",
            )
            .map_err(|e| e.to_string())?;
        #[allow(clippy::type_complexity)]
        let rows: Vec<(
            String,
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
            Option<String>,
            Option<i64>,
            Option<i64>,
            Option<String>,
            Option<String>,
        )> = stmt
            .query_map(
                params![METADATA_EXTRACTED_VERSION, cursor],
                |row| {
                    Ok((
                        row.get(0)?,
                        row.get(1)?,
                        row.get(2)?,
                        row.get(3)?,
                        row.get(4)?,
                        row.get(5)?,
                        row.get(6)?,
                        row.get(7)?,
                        row.get(8)?,
                        row.get(9)?,
                    ))
                },
            )
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        drop(stmt);
        if rows.is_empty() {
            break;
        }
        let mut tx = conn.unchecked_transaction().map_err(|e| e.to_string())?;
        for (id, pgn, stored_ply, stored_error, stored_raw, stored_json, stored_base, stored_inc, stored_category, stored_comments) in
            &rows
        {
            report.processed += 1;
            let extracted = extract(pgn);
            let error: Option<String> = if extracted.errors.is_empty() {
                None
            } else {
                Some(extracted.errors.join("; "))
            };
            let json = time_control_json(&extracted.time_control);
            // A failed ply extraction never erases a stored valid count.
            let new_ply = extracted.ply_count.or(*stored_ply);
            // Existing user comments always win; only null/empty comments
            // are recovered from the PGN's game comment.
            let new_comments = stored_comments
                .as_deref()
                .map(str::trim)
                .filter(|text| !text.is_empty())
                .map(str::to_string)
                .or_else(|| extracted.comments.clone());
            let changed = *stored_ply != new_ply
                || *stored_error != error
                || *stored_raw != extracted.time_control_raw
                || *stored_json != json
                || *stored_base != extracted.time_control_base_seconds
                || *stored_inc != extracted.time_control_increment_seconds
                || *stored_category != extracted.time_control_category
                || *stored_comments != new_comments;
            // One savepoint per row so a single bad row cannot abort the pass.
            let mut savepoint = tx.savepoint().map_err(|e| e.to_string())?;
            // Unchanged metadata gets the version stamp only, so a data
            // migration never rewrites unrelated columns.
            let outcome = if changed {
                savepoint.execute(
                    "UPDATE games SET ply_count = ?1, metadata_extracted_version = ?2, \
                     metadata_extraction_error = ?3, time_control_raw = ?4, \
                     time_control_json = ?5, time_control_base_seconds = ?6, \
                     time_control_increment_seconds = ?7, time_control_category = ?8, \
                     comments = ?9 \
                     WHERE id = ?10",
                    params![
                        new_ply,
                        METADATA_EXTRACTED_VERSION,
                        error,
                        extracted.time_control_raw,
                        json,
                        extracted.time_control_base_seconds,
                        extracted.time_control_increment_seconds,
                        extracted.time_control_category,
                        new_comments,
                        id
                    ],
                )
            } else {
                savepoint.execute(
                    "UPDATE games SET metadata_extracted_version = ?1 WHERE id = ?2",
                    params![METADATA_EXTRACTED_VERSION, id],
                )
            };
            match outcome {
                Ok(_) => {
                    savepoint.commit().map_err(|e| e.to_string())?;
                    if changed {
                        report.updated += 1;
                    } else {
                        report.unchanged += 1;
                    }
                }
                Err(e) => {
                    savepoint.rollback().ok();
                    report.failed += 1;
                    if report.errors.len() < 100 {
                        report.errors.push((id.clone(), e.to_string()));
                    }
                }
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        cursor = rows.last().map(|row| row.0.clone());
        if rows.len() < 500 {
            break;
        }
    }
    Ok(report)
}

/// Stage 2 name for the same legacy test-only pass (ply counts were its only
/// output then); kept as a thin wrapper for migration tests.
#[cfg(test)]
pub(crate) fn backfill_ply_counts(
    conn: &rusqlite::Connection,
) -> Result<BackfillReport, String> {
    backfill_metadata(conn)
}

#[cfg(test)]
mod tests {
    use super::*;

    const FULL_PGN: &str = "[Event \"Vlissingen\"]\n[Site \"Netherlands\"]\n\
        [Date \"2024.03.15\"]\n[Round \"4\"]\n[White \"Alpha\"]\n[Black \"Beta\"]\n\
        [Result \"1-0\"]\n[ECO \"C50\"]\n[Opening \"Italian Game\"]\n[OpeningPly \"6\"]\n\
        [WhiteElo \"2450\"]\n[BlackElo \"2380\"]\n\n1. e4 e5 1-0";

    #[test]
    fn extract_header_matches_the_previous_line_reader() {
        assert_eq!(extract_header(FULL_PGN, "White").as_deref(), Some("Alpha"));
        assert_eq!(extract_header(FULL_PGN, "Missing"), None);
        // A longer tag sharing the prefix never matches.
        assert_eq!(extract_header("[FENExtra \"x\"]\n\n1. e4 *", "FEN"), None);
        // Values containing quotes are read to the last quote on the line.
        assert_eq!(
            extract_header("[Black \"O'Brien \\\"The Wall\\\"\"]\n\n1. e4 *", "Black").as_deref(),
            Some("O'Brien \\\"The Wall\\\"")
        );
        // Leading whitespace before the tag is tolerated (line is trimmed).
        assert_eq!(
            extract_header("  [White \"Spaced\"]\n\n1. e4 *", "White").as_deref(),
            Some("Spaced")
        );
        // A tag without a quoted value does not match.
        assert_eq!(extract_header("[White ]\n\n1. e4 *", "White"), None);
        assert_eq!(extract_header("[White \"Unterminated]\n\n1. e4 *", "White"), None);
    }

    #[test]
    fn parse_elo_rejects_placeholders_and_out_of_range_values() {
        assert_eq!(parse_elo("2810"), Some(2810));
        assert_eq!(parse_elo(" 2450 "), Some(2450));
        assert_eq!(parse_elo("?"), None);
        assert_eq!(parse_elo("-"), None);
        assert_eq!(parse_elo(""), None);
        assert_eq!(parse_elo("0"), None);
        assert_eq!(parse_elo("4001"), None);
        assert_eq!(parse_elo("12.5"), None);
        assert_eq!(parse_elo("abc"), None);
    }

    #[test]
    fn extract_lifts_the_same_fields_insert_and_online_paths_used() {
        let extracted = extract(FULL_PGN);
        assert_eq!(extracted.white_name.as_deref(), Some("Alpha"));
        assert_eq!(extracted.black_name.as_deref(), Some("Beta"));
        assert_eq!(extracted.white_elo, Some(2450));
        assert_eq!(extracted.black_elo, Some(2380));
        assert_eq!(extracted.result.as_deref(), Some("1-0"));
        assert_eq!(extracted.date.as_deref(), Some("2024.03.15"));
        assert_eq!(extracted.event.as_deref(), Some("Vlissingen"));
        assert_eq!(extracted.site.as_deref(), Some("Netherlands"));
        assert_eq!(extracted.round.as_deref(), Some("4"));
        assert_eq!(extracted.eco.as_deref(), Some("C50"));
        assert_eq!(extracted.opening.as_deref(), Some("Italian Game"));
        assert_eq!(extracted.opening_ply, Some(6));
    }

    #[test]
    fn extract_reads_game_comments_from_root_braces_and_comment_headers() {
        let root = extract("[White \"A\"]\n\n{ opening note } 1. e4 { move note } e5 *");
        assert_eq!(root.comments.as_deref(), Some("opening note"));
        let multiple = extract("{ first idea } { second idea } 1. e4 *");
        assert_eq!(multiple.comments.as_deref(), Some("first idea\nsecond idea"));
        let shape_only = extract("{ [%cal Ge2e4] } 1. e4 *");
        assert_eq!(shape_only.comments, None);
        let header = extract("[comments \"Header note\"]\n\n1. e4 *");
        assert_eq!(header.comments.as_deref(), Some("Header note"));
        let mixed_case = extract("[Comment \"Case note\"]\n\n1. e4 *");
        assert_eq!(mixed_case.comments.as_deref(), Some("Case note"));
        let escaped = extract("[comments \"say \\\"hi\\\"\"]\n\n1. e4 *");
        assert_eq!(escaped.comments.as_deref(), Some("say \"hi\""));
        let both = extract("[comments \"Header\"]\n\n{ Root } 1. e4 *");
        assert_eq!(both.comments.as_deref(), Some("Root"));
        assert_eq!(extract("1. e4 *").comments, None);
    }

    #[test]
    fn extract_treats_absent_and_garbage_headers_as_not_recorded() {
        let extracted = extract("[White \"?\"]\n[WhiteElo \"-\"]\n[OpeningPly \"soon\"]\n\n1. e4 *");
        assert_eq!(extracted.white_name.as_deref(), Some("?"));
        assert_eq!(extracted.white_elo, None);
        assert_eq!(extracted.black_elo, None);
        assert_eq!(extracted.opening_ply, None);
        assert_eq!(extracted.result, None);
        assert_eq!(extracted.eco, None);
        let bare = extract("1. e4 *");
        assert_eq!(bare.ply_count, Some(1));
        assert_eq!(bare.white_name, None);
        assert_eq!(bare.errors, Vec::<String>::new());
        assert_eq!(extract(""), ExtractedMetadata {
            ply_count: None,
            time_control_category: Some("unknown".to_string()),
            errors: vec!["ply_count: PGN has no movetext".to_string()],
            ..Default::default()
        });
    }

    #[test]
    fn ply_count_counts_mainline_only() {
        // Variations, comments (even with parens), NAGs and results excluded.
        let pgn = "[White \"A\"]\n\n1. e4 {attacking (idea)} e5 $1 2. Nf3 (2. Bc4 Bc5) Nc6 1-0";
        assert_eq!(count_mainline_ply(pgn), Ok(4));
        assert_eq!(move_count_for(Some(4)), Some(2));
        // Black-to-move fragment: moves played from the start, not fullmoves.
        assert_eq!(count_mainline_ply("1... e5 2. Nf3 *"), Ok(2));
        // Semicolon comments and %-escape lines are skipped.
        assert_eq!(count_mainline_ply("1. e4 ; note\n%escape\ne5 *"), Ok(2));
    }

    #[test]
    fn ply_count_edge_cases() {
        // Movetext with only a result token is a legitimately empty game.
        assert_eq!(count_mainline_ply("[White \"A\"]\n\n*"), Ok(0));
        assert_eq!(move_count_for(Some(0)), Some(0));
        assert_eq!(move_count_for(Some(41)), Some(21));
        assert_eq!(move_count_for(None), None);
        // No movetext at all is unknown, not zero.
        assert!(count_mainline_ply("[White \"A\"]\n").is_err());
        assert!(count_mainline_ply("").is_err());
        // Unterminated variation / comment surface as errors, not counts.
        assert!(count_mainline_ply("1. e4 (1... c5 *").is_err());
        assert!(count_mainline_ply("1. e4 {open *").is_err());
    }

    #[test]
    fn backfill_is_idempotent_and_preserves_existing_values() {
        let conn = crate::db::open_test_db();
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, comments, created_at, modified_at) \
             VALUES ('g-legacy', '[White \"A\"]\n\n1. e4 e5 2. Nf3 *', 'provider-system-otb', 'otb', 'keep me', 1, 1)",
            [],
        )
        .expect("legacy game");
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, ply_count, metadata_extracted_version, created_at, modified_at) \
             VALUES ('g-done', '1. d4 *', 'provider-system-otb', 'otb', 1, 5, 1, 1)",
            [],
        )
        .expect("processed game");

        let first = backfill_ply_counts(&conn).expect("backfill");
        assert_eq!(first.processed, 1, "only the legacy row is unprocessed");
        assert_eq!(first.updated, 1);
        assert_eq!(first.failed, 0);
        let (ply, version, comments): (Option<i64>, i64, Option<String>) = conn
            .query_row(
                "SELECT ply_count, metadata_extracted_version, comments FROM games WHERE id = 'g-legacy'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(ply, Some(3));
        assert_eq!(version, METADATA_EXTRACTED_VERSION);
        assert_eq!(comments.as_deref(), Some("keep me"));

        let second = backfill_ply_counts(&conn).expect("backfill again");
        assert_eq!(second.processed, 0, "processed rows are never selected again");
        assert_eq!(second.updated, 0);
    }

    #[test]
    fn backfill_recovers_pgn_comments_without_overwriting_existing_ones() {
        let conn = crate::db::open_test_db();
        for (id, pgn, comments, version) in [
            (
                "g-root",
                "{ recovered from root } 1. e4 *",
                None::<&str>,
                0,
            ),
            (
                "g-header",
                "[comments \"recovered from header\"]\n\n1. d4 *",
                None,
                4,
            ),
            ("g-empty", "{ recovered from empty } 1. b3 *", Some(""), 4),
            ("g-keep", "{ from pgn } 1. c4 *", Some("keep me"), 4),
        ] {
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, comments, \
                 metadata_extracted_version, created_at, modified_at) \
                 VALUES (?1, ?2, 'provider-system-otb', 'otb', ?3, ?4, 1, 1)",
                rusqlite::params![id, pgn, comments, version],
            )
            .expect("legacy game");
        }

        let report = backfill_metadata(&conn).expect("backfill");
        assert_eq!(report.processed, 4);
        assert_eq!(report.failed, 0);
        let comments = |id: &str| -> (Option<String>, i64) {
            conn.query_row(
                "SELECT comments, metadata_extracted_version FROM games WHERE id = ?1",
                rusqlite::params![id],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .unwrap()
        };
        assert_eq!(
            comments("g-root"),
            (Some("recovered from root".into()), METADATA_EXTRACTED_VERSION)
        );
        assert_eq!(
            comments("g-header"),
            (Some("recovered from header".into()), METADATA_EXTRACTED_VERSION)
        );
        assert_eq!(
            comments("g-empty"),
            (Some("recovered from empty".into()), METADATA_EXTRACTED_VERSION)
        );
        assert_eq!(
            comments("g-keep"),
            (Some("keep me".into()), METADATA_EXTRACTED_VERSION)
        );
        assert_eq!(backfill_metadata(&conn).expect("again").processed, 0);
    }

    #[test]
    fn variant_detection_covers_headers_fen_and_hints() {
        let std = |pgn: &str| detect_variant(pgn, None);
        // Ordinary standard PGNs, with or without explicit headers.
        assert_eq!(std("1. e4 e5 *"), DetectedVariant::Standard);
        assert_eq!(std("[Variant \"standard\"]\n\n1. e4 *"), DetectedVariant::Standard);
        assert_eq!(std("[Variant \"\"]\n\n1. e4 *"), DetectedVariant::Standard);
        // Custom starting position with standard rules is not a variant.
        let custom = "[SetUp \"1\"]\n[FEN \"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2\"]\n\n2. Nf3 *";
        assert_eq!(std(custom), DetectedVariant::Standard);
        // Chess960: explicit header, Fischer Random spelling, Shredder-FEN.
        assert_eq!(std("[Variant \"chess960\"]\n\n1. e4 *"), DetectedVariant::Chess960);
        assert_eq!(std("[Variant \"Fischer Random\"]\n\n1. e4 *"), DetectedVariant::Chess960);
        let shredder = "[FEN \"rnbbkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBBKBNR w HAha - 0 1\"]\n\n1. e4 *";
        assert_eq!(std(shredder), DetectedVariant::Chess960);
        // Other known variants, by header and by display name.
        assert_eq!(std("[Variant \"Crazyhouse\"]\n\n1. e4 *"), DetectedVariant::Other("Crazyhouse".into()));
        assert_eq!(std("[Variant \"King of the Hill\"]\n\n1. e4 *"), DetectedVariant::Other("King of the Hill".into()));
        assert_eq!(std("[Rules \"atomic\"]\n\n1. e4 *"), DetectedVariant::Other("Atomic".into()));
        // Unknown declared variant keeps its name; garbage is Unknown.
        assert_eq!(std("[Variant \"Martian Chess\"]\n\n1. e4 *"), DetectedVariant::Other("Martian Chess".into()));
        assert_eq!(std("[Variant \"!!!\"]\n\n1. e4 *"), DetectedVariant::Unknown("!!!".into()));
        // A non-standard Rules signal wins over a standard Variant header.
        assert_eq!(std("[Variant \"standard\"]\n[Rules \"crazyhouse\"]\n\n1. e4 *"), DetectedVariant::Other("Crazyhouse".into()));
        // Provider hints fill gaps but never override a standard PGN signal
        // into ambiguity: a non-standard hint with no PGN signal rejects.
        assert_eq!(detect_variant("1. e4 *", Some("chess960")), DetectedVariant::Chess960);
        assert_eq!(detect_variant("1. e4 *", Some("standard")), DetectedVariant::Standard);
        assert_eq!(detect_variant("[Variant \"Atomic\"]\n\n1. e4 *", Some("standard")), DetectedVariant::Other("Atomic".into()));
    }

    #[test]
    fn variant_gate_messages_are_specific() {
        assert!(validate_supported_variant("1. e4 *", None).is_ok());
        let e = validate_supported_variant("[Variant \"chess960\"]\n\n1. e4 *", None).unwrap_err();
        assert!(e.contains("Chess960") && e.contains("not currently supported"), "{e}");
        let e = validate_supported_variant("[Variant \"Horde\"]\n\n1. e4 *", None).unwrap_err();
        assert!(e.contains("unsupported") && e.contains("Horde"), "{e}");
    }

    #[test]
    fn time_control_parser_covers_the_supported_formats() {
        use super::super::types::TimeControlStage;
        let stage = |moves: Option<u32>, base_seconds: u32, increment_seconds: u32| TimeControlStage {
            moves,
            base_seconds,
            increment_seconds,
        };
        assert_eq!(parse_time_control("300+3").unwrap(), vec![stage(None, 300, 3)]);
        assert_eq!(parse_time_control("600").unwrap(), vec![stage(None, 600, 0)]);
        assert_eq!(parse_time_control("40/7200").unwrap(), vec![stage(Some(40), 7200, 0)]);
        assert_eq!(
            parse_time_control("40/7200:3600").unwrap(),
            vec![stage(Some(40), 7200, 0), stage(None, 3600, 0)]
        );
        assert_eq!(
            parse_time_control("40/7200:3600+10").unwrap(),
            vec![stage(Some(40), 7200, 0), stage(None, 3600, 10)]
        );
        assert_eq!(parse_time_control("1/604800").unwrap(), vec![stage(Some(1), 604800, 0)]);
        // Untimed and unknown are empty stage lists, distinguished by raw.
        assert_eq!(parse_time_control("-").unwrap(), Vec::new());
        assert_eq!(parse_time_control("?").unwrap(), Vec::new());
        // Whitespace around the value and stages is tolerated.
        assert_eq!(parse_time_control("  300+3  ").unwrap(), vec![stage(None, 300, 3)]);
        assert_eq!(
            parse_time_control("40/7200 : 3600+10").unwrap(),
            vec![stage(Some(40), 7200, 0), stage(None, 3600, 10)]
        );
    }

    #[test]
    fn time_control_parser_rejects_malformed_values() {
        for raw in [
            "",
            "abc",
            "300+abc",
            "300++3",
            "300+",
            "+3",
            "40/7200:3600:600", // unlimited stage followed by another
            "300:600",          // same, single-stage form
            "0/300",            // move limit must be positive
            "40/",              // missing base
            "/300",             // missing move limit digits
            "300:",             // trailing empty stage
            ":300",             // leading empty stage
            "40/7200/300",      // too many slashes
            "9999999999999999999999", // overflow
            "300+9999999999999999999999",
            "-300",             // negative is not a number here
            "3.5",              // fractional seconds unsupported
        ] {
            assert!(parse_time_control(raw).is_err(), "expected rejection: {raw:?}");
        }
    }

    #[test]
    fn extract_distinguishes_missing_untimed_unknown_and_malformed() {
        // Missing header: everything NULL, no error.
        let missing = extract("1. e4 *");
        assert_eq!(missing.time_control_raw, None);
        assert_eq!(missing.time_control, None);
        assert_eq!(missing.time_control_base_seconds, None);
        assert!(missing.errors.is_empty());

        // Untimed / unknown: raw preserved, empty stages, no summary, no error.
        for raw in ["-", "?"] {
            let e = extract(&format!("[TimeControl \"{raw}\"]\n\n1. e4 *"));
            assert_eq!(e.time_control_raw.as_deref(), Some(raw));
            assert_eq!(e.time_control, Some(Vec::new()));
            assert_eq!(e.time_control_base_seconds, None);
            assert_eq!(e.time_control_increment_seconds, None);
            assert!(e.errors.is_empty(), "{raw}: {:?}", e.errors);
        }

        // Malformed: raw preserved, structured NULL, specific error.
        let bad = extract("[TimeControl \"soon\"]\n\n1. e4 *");
        assert_eq!(bad.time_control_raw.as_deref(), Some("soon"));
        assert_eq!(bad.time_control, None);
        assert_eq!(bad.time_control_base_seconds, None);
        assert_eq!(bad.errors.len(), 1);
        assert!(bad.errors[0].starts_with("time_control:"), "{:?}", bad.errors);

        // Parsed: first-stage summaries ride along.
        let ok = extract("[TimeControl \"40/7200:3600+10\"]\n\n1. e4 *");
        assert_eq!(ok.time_control_base_seconds, Some(7200));
        assert_eq!(ok.time_control_increment_seconds, Some(0));
        assert_eq!(ok.time_control.as_ref().unwrap().len(), 2);
    }

    #[test]
    fn time_category_threshold_boundaries() {
        let cat = |raw: &str| {
            let stages = parse_time_control(raw).unwrap();
            classify_time_control(Some(raw), Some(&stages)).to_string()
        };
        // Every agreed boundary: 179/180, 599/600, 1799/1800.
        assert_eq!(cat("179+0"), "bullet");
        assert_eq!(cat("180+0"), "blitz");
        assert_eq!(cat("599+0"), "blitz");
        assert_eq!(cat("600+0"), "rapid");
        assert_eq!(cat("1799+0"), "rapid");
        assert_eq!(cat("1800+0"), "classical");
        // Increment formula: base + 40 * increment. (Values are seconds,
        // as in PGN; the minute-style examples 1+0, 3+2, 15+10, 30+20 map
        // to 60+0, 180+2, 900+10, 1800+20 here.)
        assert_eq!(cat("60+0"), "bullet");
        assert_eq!(cat("120+1"), "bullet"); // 120 + 40 = 160
        assert_eq!(cat("60+3"), "blitz"); // exactly 180
        assert_eq!(cat("180+0"), "blitz");
        assert_eq!(cat("180+2"), "blitz"); // 260
        assert_eq!(cat("300+0"), "blitz");
        assert_eq!(cat("300+3"), "blitz"); // 420
        assert_eq!(cat("600+0"), "rapid");
        assert_eq!(cat("600+5"), "rapid"); // 800
        assert_eq!(cat("900+10"), "rapid"); // 1300
        assert_eq!(cat("1800+0"), "classical");
        assert_eq!(cat("1800+20"), "classical"); // 2600
        // Staged controls classify by the first stage only.
        assert_eq!(cat("40/7200:3600+10"), "classical");
        assert_eq!(cat("20/300:60+2"), "blitz");
    }

    #[test]
    fn time_category_special_and_absent_controls() {
        // Correspondence requires one move per >= 1 day, and wins outright.
        let corr = parse_time_control("1/604800").unwrap();
        assert_eq!(classify_time_control(Some("1/604800"), Some(&corr)), "correspondence");
        let day = parse_time_control("1/86400").unwrap();
        assert_eq!(classify_time_control(Some("1/86400"), Some(&day)), "correspondence");
        // Just under a day per move is not correspondence (long, but ended
        // by the clock bands instead).
        let nearly = parse_time_control("1/86399").unwrap();
        assert_eq!(classify_time_control(Some("1/86399"), Some(&nearly)), "classical");
        // A long ordinary base is classical by threshold, never correspondence.
        let long = parse_time_control("7200").unwrap();
        assert_eq!(classify_time_control(Some("7200"), Some(&long)), "classical");
        // Untimed vs unknown vs missing vs malformed.
        assert_eq!(classify_time_control(Some("-"), Some(&[])), "untimed");
        assert_eq!(classify_time_control(Some("?"), Some(&[])), "unknown");
        assert_eq!(classify_time_control(None, None), "unknown");
        assert_eq!(classify_time_control(Some("soon"), None), "unknown");
    }

    #[test]
    fn extract_sets_the_category_on_every_path() {
        let e = extract("[TimeControl \"300+3\"]\n\n1. e4 *");
        assert_eq!(e.time_control_category.as_deref(), Some("blitz"));
        let e = extract("[TimeControl \"-\"]\n\n1. e4 *");
        assert_eq!(e.time_control_category.as_deref(), Some("untimed"));
        let e = extract("1. e4 *");
        assert_eq!(e.time_control_category.as_deref(), Some("unknown"));
    }

    #[test]
    fn dry_run_reports_proposed_changes_without_writing() {
        let conn = crate::db::open_test_db();
        let insert = |id: &str, pgn: &str, extra: &str, version: i64| {
            conn.execute(
                &format!(
                    "INSERT INTO games (id, pgn, provider_id, classification, \
                     metadata_extracted_version, created_at, modified_at) \
                     VALUES ('{id}', ?1, 'provider-system-otb', 'otb', {version}, 1, 1) {extra}"
                ),
                rusqlite::params![pgn],
            )
            .unwrap_or_else(|e| panic!("insert {id}: {e}"));
        };
        // Legacy standard game: header metadata present, columns empty.
        insert(
            "g-legacy",
            "[White \"A\"]\n[ECO \"C50\"]\n[WhiteElo \"2450\"]\n[TimeControl \"300+3\"]\n\n1. e4 e5 *",
            "",
            0,
        );
        // Legacy game with user-edited Elo/date differing from headers and a
        // stale (wrong) stored ECO.
        conn.execute(
            "INSERT INTO games (id, pgn, provider_id, classification, white_elo, date, eco, \
             metadata_extracted_version, created_at, modified_at) \
             VALUES ('g-user', '[White \"A\"]\n[ECO \"C50\"]\n[WhiteElo \"2450\"]\n[Date \"2020.01.01\"]\n\n1. e4 *', \
             'provider-system-otb', 'otb', 2500, '2021.05.05', 'A00', 1, 1, 1)",
            [],
        )
        .unwrap();
        // Unsupported variant legacy row.
        insert(
            "g-variant",
            "[Variant \"Crazyhouse\"]\n\n1. e4 *",
            "",
            0,
        );
        // Already-current row with missing TC (must be skipped entirely).
        insert(
            "g-current",
            "1. e4 *",
            "",
            METADATA_EXTRACTED_VERSION,
        );

        let snapshot = |conn: &rusqlite::Connection| -> Vec<String> {
            let mut stmt = conn
                .prepare(
                    "SELECT id, ply_count, eco, opening, opening_ply, white_elo, black_elo, \
                     date, event, site, round, result, time_control_raw, time_control_json, \
                     time_control_base_seconds, time_control_increment_seconds, \
                     time_control_category, metadata_extracted_version, \
                     metadata_extraction_error FROM games ORDER BY id",
                )
                .unwrap();
            let rows = stmt
                .query_map([], |row| {
                    Ok(format!(
                        "{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}|{:?}",
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<i64>>(1)?,
                        row.get::<_, Option<String>>(2)?,
                        row.get::<_, Option<String>>(3)?,
                        row.get::<_, Option<i64>>(4)?,
                        row.get::<_, Option<i64>>(5)?,
                        row.get::<_, Option<i64>>(6)?,
                        row.get::<_, Option<String>>(7)?,
                        row.get::<_, Option<String>>(8)?,
                        row.get::<_, Option<String>>(9)?,
                        row.get::<_, Option<String>>(10)?,
                        row.get::<_, Option<String>>(11)?,
                        row.get::<_, Option<String>>(12)?,
                        row.get::<_, Option<String>>(13)?,
                        row.get::<_, Option<i64>>(14)?,
                        row.get::<_, Option<i64>>(15)?,
                        row.get::<_, Option<String>>(16)?,
                        row.get::<_, i64>(17)?,
                        row.get::<_, Option<String>>(18)?,
                    ))
                })
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            rows
        };
        let before = snapshot(&conn);

        let report = metadata_backfill_dry_run(&conn).expect("dry run");
        assert_eq!(report.total_games, 4);
        assert_eq!(report.eligible_games, 3);
        assert_eq!(report.already_current_games, 1);
        assert_eq!(report.extractable_games, 2);
        assert_eq!(report.unsupported_variant_games, 1);
        assert_eq!(report.games_with_critical_failures, 1);
        assert_eq!(report.records_would_receive_null, 0);
        // User Elo (2500 vs header 2450) and user Date differ: protected.
        assert_eq!(report.protected_user_values, 2);
        assert!(report.records_with_disagreements >= 1);
        assert!(report.examples.iter().any(|e| e.game_id == "g-variant"));

        let field = |name: &str| {
            report
                .field_reports
                .iter()
                .find(|f| f.field == name)
                .unwrap()
                .clone()
        };
        // Every eligible record contributes exactly one action per field.
        for entry in &report.field_reports {
            assert_eq!(
                entry.populated + entry.changed + entry.preserved + entry.undeterminable,
                3,
                "{}",
                entry.field
            );
        }
        // g-legacy populates ply/eco/elo/tc; g-user refreshes stale ECO.
        assert_eq!(field("ply_count").populated, 2);
        assert_eq!(field("eco").populated, 1);
        assert_eq!(field("eco").changed, 1);
        assert_eq!(field("white_elo").populated, 1);
        assert_eq!(field("white_elo").preserved, 1, "the user-entered value");
        assert_eq!(field("white_elo").undeterminable, 1, "the variant row");
        // g-legacy TC populates; g-user has no TC header (raw stays absent)
        // but its category still populates as "unknown".
        assert_eq!(field("time_control_raw").populated, 1);
        assert_eq!(field("time_control_category").populated, 2);

        // Deterministic and write-free.
        let second = metadata_backfill_dry_run(&conn).expect("dry run again");
        assert_eq!(report, second);
        assert_eq!(snapshot(&conn), before, "dry run must not write");
    }

    #[test]
    fn production_backfill_updates_backs_up_and_is_resumable() {
        let dir = std::env::temp_dir().join(format!(
            "knightmare-backfill-test-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("chess.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;",
        )
        .unwrap();
        crate::db::migrate::init_schema(&conn, &db_path).unwrap();
        let insert = |id: &str, pgn: &str, white_elo: Option<i64>, version: i64| {
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, white_elo, \
                 metadata_extracted_version, created_at, modified_at) \
                 VALUES (?1, ?2, 'provider-system-otb', 'otb', ?3, ?4, 1, 1)",
                rusqlite::params![id, pgn, white_elo, version],
            )
            .unwrap();
        };
        insert(
            "g-legacy",
            "[White \"A\"]\n[ECO \"C50\"]\n[WhiteElo \"2450\"]\n[TimeControl \"300+3\"]\n\n1. e4 e5 *",
            None,
            0,
        );
        // User-edited Elo (2500) differs from the header (2450): protected.
        insert(
            "g-user",
            "[White \"A\"]\n[WhiteElo \"2450\"]\n\n1. e4 *",
            Some(2500),
            1,
        );
        insert("g-variant", "[Variant \"Crazyhouse\"]\n\n1. e4 *", None, 0);
        insert("g-current", "1. e4 *", None, METADATA_EXTRACTED_VERSION);

        let report = metadata_backfill_run(&conn, &db_path, 2).expect("run");
        assert_eq!(report.total_games, 4);
        assert_eq!(report.eligible_games, 3);
        assert_eq!(report.processed, 2);
        assert_eq!(report.updated, 2);
        assert_eq!(report.unsupported_variant_games, 1);
        assert_eq!(report.failed, 0);
        assert!(
            report
                .backup_path
                .ends_with(&format!(".backup-v{}", crate::db::migrate::MIGRATIONS.len())),
            "{}",
            report.backup_path
        );
        assert!(std::path::Path::new(&report.backup_path).exists());

        let row = |id: &str| -> (Option<i64>, Option<String>, Option<i64>, Option<String>, i64, Option<String>) {
            conn.query_row(
                "SELECT ply_count, eco, white_elo, time_control_category, \
                 metadata_extracted_version, metadata_extraction_error                  FROM games WHERE id = ?1",
                rusqlite::params![id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)),
            )
            .unwrap()
        };
        let legacy = row("g-legacy");
        assert_eq!(legacy.0, Some(2));
        assert_eq!(legacy.1.as_deref(), Some("C50"));
        assert_eq!(legacy.2, Some(2450), "NULL Elo filled from header");
        assert_eq!(legacy.3.as_deref(), Some("blitz"));
        assert_eq!(legacy.4, METADATA_EXTRACTED_VERSION);
        let user = row("g-user");
        assert_eq!(user.2, Some(2500), "user Elo preserved");
        assert_eq!(user.4, METADATA_EXTRACTED_VERSION);
        let variant = row("g-variant");
        assert_eq!(variant.0, None, "no standard-derived ply for variants");
        assert_eq!(variant.4, 0, "variant rows are not marked processed");
        assert!(
            variant.5.as_deref().unwrap_or("").starts_with("variant:"),
            "{:?}",
            variant.5
        );

        // Second run refuses to overwrite the verified backup.
        let refused = metadata_backfill_run(&conn, &db_path, 2).unwrap_err();
        assert!(refused.contains("already exists"), "{refused}");

        // After removing the backup, a rerun is a no-op for processed rows
        // and re-reports the variant row without touching it further.
        std::fs::remove_file(&report.backup_path).unwrap();
        let second = metadata_backfill_run(&conn, &db_path, 2).expect("rerun");
        assert_eq!(second.processed, 0);
        assert_eq!(second.updated, 0);
        assert_eq!(second.unsupported_variant_games, 1);
        assert_eq!(row("g-legacy").2, Some(2450));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn production_backfill_rolls_back_a_failed_record_and_resumes() {
        let dir = std::env::temp_dir().join(format!(
            "knightmare-backfill-fail-{}-{}.db",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("chess.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
        crate::db::migrate::init_schema(&conn, &db_path).unwrap();
        for id in ["g-a", "g-b"] {
            conn.execute(
                "INSERT INTO games (id, pgn, provider_id, classification, \
                 metadata_extracted_version, created_at, modified_at) \
                 VALUES (?1, '1. e4 e5 *', 'provider-system-otb', 'otb', 0, 1, 1)",
                rusqlite::params![id],
            )
            .unwrap();
        }
        // Fail the UPDATE for g-a only; g-b must still succeed.
        conn.execute_batch(
            "CREATE TRIGGER fail_ga BEFORE UPDATE ON games WHEN OLD.id = 'g-a' \
             BEGIN SELECT RAISE(ABORT, 'injected failure'); END;",
        )
        .unwrap();
        let report = metadata_backfill_run(&conn, &db_path, 100).expect("run");
        assert_eq!(report.failed, 1);
        assert_eq!(report.processed, 1);
        assert_eq!(report.errors[0].game_id, "g-a");
        let version = |id: &str| -> i64 {
            conn.query_row(
                "SELECT metadata_extracted_version FROM games WHERE id = ?1",
                rusqlite::params![id],
                |r| r.get(0),
            )
            .unwrap()
        };
        assert_eq!(version("g-a"), 0, "failed record keeps its old version");
        assert_eq!(version("g-b"), METADATA_EXTRACTED_VERSION);

        conn.execute_batch("DROP TRIGGER fail_ga;").unwrap();
        std::fs::remove_file(&report.backup_path).unwrap();
        let resumed = metadata_backfill_run(&conn, &db_path, 100).expect("resume");
        assert_eq!(resumed.failed, 0);
        assert_eq!(resumed.processed, 1);
        assert_eq!(version("g-a"), METADATA_EXTRACTED_VERSION);

        let _ = std::fs::remove_dir_all(&dir);
    }





    #[test]
    fn mainline_length_is_shared_and_handles_edge_cases() {
        // One function returns both values for every source.
        assert_eq!(
            mainline_length("1. e4 e5 2. Nf3 *"),
            Ok(MainlineLength { ply_count: 3, move_count: 2 })
        );
        // Custom starting position counts the moves actually played.
        let custom = "[SetUp \"1\"]\n[FEN \"rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2\"]\n\n2. Nf3 Nc6 *";
        assert_eq!(
            mainline_length(custom),
            Ok(MainlineLength { ply_count: 2, move_count: 1 })
        );
        // Empty game: a result-only movetext is zero moves, not unknown.
        assert_eq!(
            mainline_length("[White \"A\"]\n\n*"),
            Ok(MainlineLength { ply_count: 0, move_count: 0 })
        );
        // Garbage tokens are rejected instead of being counted as moves.
        assert!(mainline_length("1. hello world *").is_err());
        assert!(mainline_length("1. e4 e5 (1... c5").is_err());
        // Incomplete game: a trailing unfinished move number is not a move.
        assert_eq!(
            mainline_length("1. e4 e5 2."),
            Ok(MainlineLength { ply_count: 2, move_count: 1 })
        );
    }
}

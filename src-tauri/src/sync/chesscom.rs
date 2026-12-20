// Chess.com adapter.
//
// Chess.com's published-data API has no timestamp query: a player's history is
// a list of monthly archives, and each archive is a JSON document containing
// every game of that month.
//
//   GET /pub/player/{username}
//   GET /pub/player/{username}/games/archives
//   GET /pub/player/{username}/games/{YYYY}/{MM}
//
// The adapter therefore has two jobs:
//
//   • `fetch_games` answers the preview question ("latest N games") by walking
//     archives from the newest month and stopping once enough games match the
//     requested window.
//   • `archives` + `fetch_archive` expose the month granularity to the
//     synchroniser, whose durable cursor is the next `YYYY-MM` to process.
//
// Each archive response carries `ETag` and `Last-Modified`. When the caller
// supplies the validators stored after a previous successful import, the
// request becomes conditional (`If-None-Match` / `If-Modified-Since`) and a
// `304 Not Modified` means the month is already stored. That saves a large
// response on every incremental run, where the overlap month is re-requested
// even though it usually has not changed.
//
// Requests are spaced out because Chess.com asks clients to be polite; the
// delay is zero in tests.

use std::fmt;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;

use super::http::{HttpClient, HttpRequest, HttpResponse};
use super::pgn;
use super::time;
use super::{AccountIdentity, GameSort, GameWindow, Platform, PlatformError, PlatformErrorKind};
use crate::db::sync::ArchiveValidators;
use crate::db::OnlineGameInput;

pub const BASE_URL: &str = "https://api.chess.com";

/// Minimum gap between requests. Chess.com's public API asks clients not to
/// hammer it; a quarter second is polite without making a long history crawl.
const REQUEST_INTERVAL: Duration = Duration::from_millis(250);

/// Ceiling for a preview walk. A preview wants a couple of dozen games, so a
/// month or two is normally enough; this protects a brand-new or very inactive
/// account from walking hundreds of empty months.
const PREVIEW_MAX_ARCHIVES: usize = 24;

pub struct ChessComClient<'a> {
    http: &'a dyn HttpClient,
    base_url: String,
    interval: Duration,
    last_request: Mutex<Option<Instant>>,
}

impl<'a> ChessComClient<'a> {
    pub fn new(http: &'a dyn HttpClient) -> Self {
        Self {
            http,
            base_url: BASE_URL.to_string(),
            interval: REQUEST_INTERVAL,
            last_request: Mutex::new(None),
        }
    }

    /// Used by fixtures to exercise request construction without a live host.
    #[cfg(test)]
    pub fn with_base_url(http: &'a dyn HttpClient, base_url: &str) -> Self {
        Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
            interval: Duration::ZERO,
            last_request: Mutex::new(None),
        }
    }

    /// Resolve a username to the platform's canonical identity. Chess.com's
    /// numeric `player_id` is stable across renames; the username is only the
    /// current spelling.
    pub fn verify(&self, username: &str) -> Result<AccountIdentity, PlatformError> {
        let username = validate_username(username)?;
        let request = HttpRequest::get(format!(
            "{}/pub/player/{}",
            self.base_url,
            encode_path_segment(&username)
        ))
        .header("Accept", "application/json");
        let response = self.send(request, &username)?;
        let player: PlayerJson = serde_json::from_str(&response.body).map_err(|error| {
            PlatformError::new(
                PlatformErrorKind::Parse,
                format!("Chess.com returned an unreadable account: {error}"),
            )
        })?;
        if player
            .status
            .as_deref()
            .is_some_and(|status| status.trim().to_ascii_lowercase().starts_with("closed"))
        {
            return Err(PlatformError::new(
                PlatformErrorKind::Unavailable,
                format!("the Chess.com account '{username}' is closed"),
            ));
        }
        let canonical = player
            .username
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(username);
        let platform_user_id = player
            .player_id
            .map(|id| id.to_string())
            .filter(|id| !id.is_empty())
            .unwrap_or_else(|| canonical.to_ascii_lowercase());
        Ok(AccountIdentity {
            platform: Platform::ChessCom,
            username: canonical,
            platform_user_id,
        })
    }

    /// The months that contain at least one game, oldest first.
    pub fn archives(&self, identity: &AccountIdentity) -> Result<Vec<ArchiveMonth>, PlatformError> {
        let username = validate_username(&identity.username)?;
        let request = HttpRequest::get(format!(
            "{}/pub/player/{}/games/archives",
            self.base_url,
            encode_path_segment(&username)
        ))
        .header("Accept", "application/json");
        let response = self.send(request, &username)?;
        let parsed: ArchivesJson = serde_json::from_str(&response.body).map_err(|error| {
            PlatformError::new(
                PlatformErrorKind::Parse,
                format!("Chess.com returned an unreadable archive list: {error}"),
            )
        })?;
        let mut months: Vec<ArchiveMonth> = parsed
            .archives
            .iter()
            .filter_map(|url| month_from_archive_url(url))
            .collect();
        months.sort_unstable();
        months.dedup();
        Ok(months)
    }

    /// Fetch one monthly archive. `validators` are the `ETag`/`Last-Modified`
    /// values saved after the month was last stored; when the platform answers
    /// `304 Not Modified`, `games` is empty and `not_modified` is true.
    pub fn fetch_archive(
        &self,
        identity: &AccountIdentity,
        month: ArchiveMonth,
        validators: Option<&ArchiveValidators>,
    ) -> Result<ArchiveFetch, PlatformError> {
        let username = validate_username(&identity.username)?;
        let mut request = HttpRequest::get(format!(
            "{}/pub/player/{}/games/{:04}/{:02}",
            self.base_url,
            encode_path_segment(&username),
            month.year,
            month.month
        ))
        .header("Accept", "application/json");
        if let Some(validators) = validators {
            if let Some(etag) = validators
                .etag
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                request = request.header("If-None-Match", etag);
            }
            if let Some(last_modified) = validators
                .last_modified
                .as_deref()
                .filter(|value| !value.trim().is_empty())
            {
                request = request.header("If-Modified-Since", last_modified);
            }
        }

        let response = self.send(request, &username)?;
        if response.status == 304 {
            return Ok(ArchiveFetch {
                games: Vec::new(),
                validators: validators.cloned().unwrap_or_default(),
            });
        }

        let parsed: ArchiveJson = serde_json::from_str(&response.body).map_err(|error| {
            PlatformError::new(
                PlatformErrorKind::Parse,
                format!(
                    "Chess.com returned an unreadable archive for {}: {error}",
                    month.key()
                ),
            )
        })?;
        let games = parsed
            .games
            .iter()
            .filter_map(|game| convert_game(game, identity))
            .collect();
        Ok(ArchiveFetch {
            games,
            validators: ArchiveValidators {
                etag: response.header("etag").map(str::to_string),
                last_modified: response.header("last-modified").map(str::to_string),
            },
        })
    }

    /// Fetch a preview window. The newest months are walked first for a
    /// newest-first window (the preview default); the oldest first otherwise.
    /// Games are filtered against the window and the result is capped at
    /// `window.max`.
    pub fn fetch_games(
        &self,
        identity: &AccountIdentity,
        window: GameWindow,
    ) -> Result<Vec<OnlineGameInput>, PlatformError> {
        let mut months = self.archives(identity)?;
        if months.is_empty() {
            return Ok(Vec::new());
        }
        let newest_first = window.sort != GameSort::OldestFirst;
        if newest_first {
            months.reverse();
        }

        let mut collected = Vec::new();
        for month in months.into_iter().take(PREVIEW_MAX_ARCHIVES) {
            if !window_within_month(month, &window) {
                if newest_first && window.since.is_some_and(|since| month.end_epoch() < since) {
                    // Older months are further before `since`.
                    break;
                }
                continue;
            }
            if !newest_first
                && window
                    .until
                    .is_some_and(|until| month.start_epoch() > until)
            {
                break;
            }
            let fetched = self.fetch_archive(identity, month, None)?;
            for game in fetched.games {
                if game_in_window(&game, &window) {
                    collected.push(game);
                }
            }
            if collected.len() >= window.max as usize {
                break;
            }
        }

        collected.sort_by_key(|game| game.played_at);
        if newest_first {
            collected.reverse();
        }
        collected.truncate(window.max as usize);
        Ok(collected)
    }

    fn send(&self, request: HttpRequest, username: &str) -> Result<HttpResponse, PlatformError> {
        self.wait();
        let response = self
            .http
            .get(&request)
            .map_err(|message| PlatformError::new(PlatformErrorKind::Network, message))?;
        check_status(response.status, &response.headers, &username)?;
        Ok(response)
    }

    /// Keep consecutive requests apart. The first request of a client is not
    /// delayed, and a poisoned lock is treated as "no delay" rather than an
    /// error: politeness must never break an import.
    fn wait(&self) {
        if self.interval.is_zero() {
            return;
        }
        let Ok(mut last) = self.last_request.lock() else {
            return;
        };
        if let Some(previous) = *last {
            let elapsed = previous.elapsed();
            if elapsed < self.interval {
                std::thread::sleep(self.interval - elapsed);
            }
        }
        *last = Some(Instant::now());
    }
}

/// Shared status mapping for the blocking preview client and the async queue.
pub fn check_status(
    status: u16,
    headers: &[(String, String)],
    username: &str,
) -> Result<(), PlatformError> {
    match status {
        200..=299 | 304 => Ok(()),
        404 => Err(PlatformError::new(
            PlatformErrorKind::NotFound,
            format!("Chess.com has no account named '{username}'"),
        )),
        401 | 403 => Err(PlatformError::new(
            PlatformErrorKind::Unavailable,
            format!("Chess.com refused access to '{username}'"),
        )),
        429 => {
            let wait = headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
                .and_then(|(_, value)| value.trim().parse::<u64>().ok())
                .filter(|seconds| *seconds > 0);
            let message = match wait {
                Some(seconds) => format!(
                    "Chess.com rate limit reached; try again in {seconds} second{}",
                    if seconds == 1 { "" } else { "s" }
                ),
                None => "Chess.com rate limit reached; try again later".to_string(),
            };
            Err(PlatformError::new(PlatformErrorKind::RateLimited, message))
        }
        status if status >= 500 => Err(PlatformError::new(
            PlatformErrorKind::Provider,
            format!("Chess.com is unavailable (HTTP {status}); try again later"),
        )),
        status => Err(PlatformError::new(
            PlatformErrorKind::Provider,
            format!("Chess.com returned HTTP {status}"),
        )),
    }
}

/// Build the conditional request for one archive. Used by the bounded queue
/// so request construction and caching stay in the adapter.
pub fn archive_request(
    base_url: &str,
    identity: &AccountIdentity,
    month: ArchiveMonth,
    validators: Option<&ArchiveValidators>,
) -> Result<HttpRequest, PlatformError> {
    let username = validate_username(&identity.username)?;
    let mut request = HttpRequest::get(format!(
        "{}/pub/player/{}/games/{:04}/{:02}",
        base_url,
        encode_path_segment(&username),
        month.year,
        month.month
    ))
    .header("Accept", "application/json");
    if let Some(validators) = validators {
        if let Some(etag) = validators
            .etag
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            request = request.header("If-None-Match", etag);
        }
        if let Some(last_modified) = validators
            .last_modified
            .as_deref()
            .filter(|value| !value.trim().is_empty())
        {
            request = request.header("If-Modified-Since", last_modified);
        }
    }
    Ok(request)
}

/// Parse an archive response, preserving cached validators for a `304`.
pub fn parse_archive_response(
    response: HttpResponse,
    identity: &AccountIdentity,
    month: ArchiveMonth,
    validators: Option<&ArchiveValidators>,
) -> Result<ArchiveFetch, PlatformError> {
    if response.status == 304 {
        return Ok(ArchiveFetch {
            games: Vec::new(),
            validators: validators.cloned().unwrap_or_default(),
        });
    }
    let parsed: ArchiveJson = serde_json::from_str(&response.body).map_err(|error| {
        PlatformError::new(
            PlatformErrorKind::Parse,
            format!(
                "Chess.com returned an unreadable archive for {}: {error}",
                month.key()
            ),
        )
    })?;
    let games = parsed
        .games
        .iter()
        .filter_map(|game| convert_game(game, identity))
        .collect();
    Ok(ArchiveFetch {
        games,
        validators: ArchiveValidators {
            etag: response.header("etag").map(str::to_string),
            last_modified: response.header("last-modified").map(str::to_string),
        },
    })
}

/// One month of a player's history. `year`/`month` order lexicographically and
/// chronologically, which is what lets the synchroniser keep a simple cursor.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ArchiveMonth {
    pub year: i64,
    pub month: u32,
}

impl ArchiveMonth {
    pub fn new(year: i64, month: u32) -> Option<Self> {
        (1..=12).contains(&month).then_some(Self { year, month })
    }

    pub fn from_epoch(seconds: i64) -> Self {
        let (year, month) = time::month_of_epoch(seconds);
        Self { year, month }
    }

    /// Parse the cursor format (`2026-09`) and Chess.com's URL format
    /// (`2026/09`). Anything else is not a month cursor.
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim();
        let (year, month) = trimmed
            .split_once('-')
            .or_else(|| trimmed.split_once('/'))?;
        let year = year.parse().ok()?;
        let month = month.parse().ok()?;
        Self::new(year, month)
    }

    pub fn key(self) -> String {
        format!("{:04}-{:02}", self.year, self.month)
    }

    pub fn next(self) -> Self {
        if self.month == 12 {
            Self {
                year: self.year + 1,
                month: 1,
            }
        } else {
            Self {
                year: self.year,
                month: self.month + 1,
            }
        }
    }

    /// First second of the month (UTC).
    pub fn start_epoch(self) -> i64 {
        time::month_start_epoch(self.year, self.month)
    }

    /// Last second of the month (UTC).
    pub fn end_epoch(self) -> i64 {
        self.next().start_epoch() - 1
    }
}

impl fmt::Display for ArchiveMonth {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.key())
    }
}

/// The result of one archive request. A `304 Not Modified` is represented by
/// an empty `games` list, which the synchroniser stores as a normal page: the
/// cursor still advances and the run can finish cleanly.
#[derive(Clone, Debug)]
pub struct ArchiveFetch {
    pub games: Vec<OnlineGameInput>,
    /// Validators to store for the next incremental run.
    pub validators: ArchiveValidators,
}

#[derive(Debug, Default, Deserialize)]
struct PlayerJson {
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    player_id: Option<i64>,
    #[serde(default)]
    status: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ArchivesJson {
    #[serde(default)]
    archives: Vec<String>,
}

#[derive(Debug, Default, Deserialize)]
struct ArchiveJson {
    #[serde(default)]
    games: Vec<ArchiveGameJson>,
}

#[derive(Debug, Default, Deserialize)]
struct ArchiveGameJson {
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    uuid: Option<String>,
    /// Variant/rules label when the archive payload carries one.
    #[serde(default)]
    rules: Option<String>,
    #[serde(default)]
    pgn: Option<String>,
    #[serde(default)]
    end_time: Option<i64>,
    #[serde(default)]
    white: SideJson,
    #[serde(default)]
    black: SideJson,
}

#[derive(Debug, Default, Deserialize)]
struct SideJson {
    #[serde(default)]
    username: Option<String>,
}

fn month_from_archive_url(url: &str) -> Option<ArchiveMonth> {
    let mut segments = url.trim().trim_end_matches('/').rsplit('/');
    let month = segments.next()?.trim().parse().ok()?;
    let year = segments.next()?.trim().parse().ok()?;
    ArchiveMonth::new(year, month)
}

fn convert_game(game: &ArchiveGameJson, identity: &AccountIdentity) -> Option<OnlineGameInput> {
    let pgn = game
        .pgn
        .as_deref()
        .map(str::trim)
        .filter(|pgn| !pgn.is_empty())?;
    let external_game_id = external_game_id(game, pgn)?;
    let white_name = game
        .white
        .username
        .clone()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| pgn::header(pgn, "White"));
    let black_name = game
        .black
        .username
        .clone()
        .filter(|name| !name.trim().is_empty())
        .or_else(|| pgn::header(pgn, "Black"));
    let owner_side = owner_side_from_names(identity, white_name.as_deref(), black_name.as_deref());
    let played_at = game
        .end_time
        .filter(|seconds| *seconds > 0)
        .or_else(|| pgn::played_at(pgn));

    let variant = game.rules.clone().or_else(|| {
        pgn::header(pgn, "Variant").or_else(|| pgn::header(pgn, "Rules"))
    });
    Some(OnlineGameInput {
        external_game_id,
        pgn: pgn.to_string(),
        white_name,
        black_name,
        owner_side,
        played_at,
        variant,
    })
}

/// Prefer the per-game uuid (globally unique), then the URL's game id. The
/// preceding path segment (`live`/`daily`) is kept when the URL is used so a
/// live game and a daily game cannot share an id by accident.
fn external_game_id(game: &ArchiveGameJson, pgn: &str) -> Option<String> {
    if let Some(uuid) = game
        .uuid
        .as_deref()
        .map(str::trim)
        .filter(|uuid| !uuid.is_empty())
    {
        return Some(uuid.to_string());
    }
    game.url
        .as_deref()
        .and_then(game_id_from_url)
        .or_else(|| {
            pgn::header(pgn, "Link")
                .as_deref()
                .and_then(game_id_from_url)
        })
        .or_else(|| {
            pgn::header(pgn, "Site").as_deref().and_then(|site| {
                if site.trim().eq_ignore_ascii_case("chess.com") {
                    None
                } else {
                    game_id_from_url(site)
                }
            })
        })
}

fn game_id_from_url(url: &str) -> Option<String> {
    let mut segments = url.trim().trim_end_matches('/').rsplit('/');
    let last = segments.next()?.trim();
    if last.is_empty() {
        return None;
    }
    let previous = segments.next().unwrap_or("").trim();
    // A bare id (`https://lichess.org/abcd`) keeps its last segment; a
    // Chess.com game URL keeps `live/123` or `daily/42`.
    if previous.is_empty() || previous.contains('.') {
        Some(last.to_string())
    } else {
        Some(format!("{previous}/{last}"))
    }
}

fn owner_side_from_names(
    identity: &AccountIdentity,
    white_name: Option<&str>,
    black_name: Option<&str>,
) -> Option<String> {
    let mine = identity.username.trim();
    if white_name.is_some_and(|name| name.trim().eq_ignore_ascii_case(mine)) {
        return Some("white".to_string());
    }
    if black_name.is_some_and(|name| name.trim().eq_ignore_ascii_case(mine)) {
        return Some("black".to_string());
    }
    None
}

/// Whether a month can contain a game inside the window. This only avoids
/// requests for months that are wholly outside the range; the per-game filter
/// still runs afterwards.
fn window_within_month(month: ArchiveMonth, window: &GameWindow) -> bool {
    if let Some(since) = window.since {
        if month.end_epoch() < since {
            return false;
        }
    }
    if let Some(until) = window.until {
        if month.start_epoch() > until {
            return false;
        }
    }
    true
}

fn game_in_window(game: &OnlineGameInput, window: &GameWindow) -> bool {
    match game.played_at {
        Some(seconds) => {
            window.since.map_or(true, |since| seconds >= since)
                && window.until.map_or(true, |until| seconds <= until)
        }
        // A game without a timestamp cannot be placed in a bounded window.
        None => window.since.is_none() && window.until.is_none(),
    }
}

/// Chess.com usernames are ASCII letters, digits, `_`, `-` and `.`. Rejecting
/// anything else gives a clearer message than an HTTP 404 and keeps the path
/// segment unambiguous.
fn validate_username(username: &str) -> Result<String, PlatformError> {
    let username = username.trim();
    if username.is_empty() {
        return Err(PlatformError::new(
            PlatformErrorKind::InvalidUsername,
            "enter a Chess.com username",
        ));
    }
    if !username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-' | '.'))
    {
        return Err(PlatformError::new(
            PlatformErrorKind::InvalidUsername,
            "Chess.com usernames contain only letters, digits, '_', '-' and '.'",
        ));
    }
    Ok(username.to_string())
}

fn encode_path_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::http::tests::FakeHttp;
    use crate::sync::http::HttpResponse;

    fn identity() -> AccountIdentity {
        AccountIdentity {
            platform: Platform::ChessCom,
            username: "Erik".into(),
            platform_user_id: "41".into(),
        }
    }

    fn json_response(body: &str) -> HttpResponse {
        HttpResponse {
            status: 200,
            body: body.into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
        }
    }

    const ARCHIVES: &str = r#"{"archives":[
        "https://api.chess.com/pub/player/erik/games/2007/07",
        "https://api.chess.com/pub/player/erik/games/2007/08",
        "https://api.chess.com/pub/player/erik/games/2026/09"
    ]}"#;

    fn archive(games: &str) -> HttpResponse {
        HttpResponse {
            status: 200,
            body: format!(r#"{{"games":[{games}]}}"#),
            headers: vec![
                ("Content-Type".into(), "application/json".into()),
                ("ETag".into(), r#"W/"abc""#.into()),
                (
                    "Last-Modified".into(),
                    "Tue, 15 Nov 2026 13:42:40 GMT".into(),
                ),
            ],
        }
    }

    fn game_json(
        uuid: &str,
        url: &str,
        white: &str,
        black: &str,
        end_time: i64,
        pgn: &str,
    ) -> String {
        format!(
            r#"{{"url":"{url}","uuid":"{uuid}","end_time":{end_time},"white":{{"username":"{white}"}},"black":{{"username":"{black}"}},"pgn":{pgn}}}"#
        )
    }

    fn esc(pgn: &str) -> String {
        serde_json::to_string(pgn).unwrap()
    }

    #[test]
    fn verify_returns_the_numeric_id_and_canonical_username() {
        let http = FakeHttp::with_responses(vec![json_response(
            r#"{"player_id":41,"username":"erik","status":"staff"}"#,
        )]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let account = client.verify(" Erik ").unwrap();
        assert_eq!(account.platform, Platform::ChessCom);
        assert_eq!(account.username, "erik");
        assert_eq!(account.platform_user_id, "41");

        let requests = http.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].url, "https://chess.test/pub/player/Erik");
        assert_eq!(requests[0].header_value("accept"), Some("application/json"));
    }

    #[test]
    fn verify_falls_back_to_the_lowercase_username_without_an_id() {
        let http = FakeHttp::with_responses(vec![json_response(r#"{"username":"Erik"}"#)]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        assert_eq!(client.verify("Erik").unwrap().platform_user_id, "erik");
    }

    #[test]
    fn an_unknown_username_is_reported_as_not_found() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 404,
            ..Default::default()
        }]);
        let client = ChessComClient::new(&http);
        let error = client.verify("nobody").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::NotFound);
        assert!(error.to_string().contains("no account named 'nobody'"));
    }

    #[test]
    fn a_closed_account_is_unavailable() {
        let http = FakeHttp::with_responses(vec![json_response(
            r#"{"player_id":1,"username":"gone","status":"closed:fair_play_violations"}"#,
        )]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let error = client.verify("gone").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Unavailable);
        assert!(error.to_string().contains("closed"));
    }

    #[test]
    fn a_rate_limit_names_the_wait_time() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 429,
            headers: vec![("Retry-After".into(), "7".into())],
            ..Default::default()
        }]);
        let client = ChessComClient::new(&http);
        let error = client.verify("erik").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::RateLimited);
        assert!(error.to_string().contains("7 seconds"), "{}", error);
    }

    #[test]
    fn a_server_error_is_a_provider_error() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 502,
            ..Default::default()
        }]);
        let client = ChessComClient::new(&http);
        let error = client.verify("erik").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Provider);
        assert!(error.to_string().contains("HTTP 502"));
    }

    #[test]
    fn an_invalid_username_never_reaches_the_network() {
        let http = FakeHttp::default();
        let client = ChessComClient::new(&http);
        for username in ["", "   ", "erik/41", "erik 41", "erïk", "erik?x"] {
            let error = client.verify(username).unwrap_err();
            assert_eq!(error.kind, PlatformErrorKind::InvalidUsername, "{username}");
        }
        assert!(http.requests().is_empty());
    }

    #[test]
    fn malformed_account_json_is_a_parse_error() {
        let http = FakeHttp::with_responses(vec![json_response("not json")]);
        let client = ChessComClient::new(&http);
        let error = client.verify("erik").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Parse);
        assert!(error.to_string().contains("unreadable account"));
    }

    #[test]
    fn archives_are_sorted_and_deduplicated() {
        let http = FakeHttp::with_responses(vec![json_response(
            r#"{"archives":[
                "https://api.chess.com/pub/player/erik/games/2026/09",
                "https://api.chess.com/pub/player/erik/games/2007/07/",
                "https://api.chess.com/pub/player/erik/games/2007/07",
                "https://api.chess.com/pub/player/erik/games/nonsense"
            ]}"#,
        )]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let months = client.archives(&identity()).unwrap();
        assert_eq!(
            months,
            vec![
                ArchiveMonth::new(2007, 7).unwrap(),
                ArchiveMonth::new(2026, 9).unwrap()
            ]
        );
        assert_eq!(
            http.requests()[0].url,
            "https://chess.test/pub/player/Erik/games/archives"
        );
    }

    #[test]
    fn an_archive_is_converted_with_the_owner_side_and_end_time() {
        let pgn = "[Event \"Let's Play!\"]\n[Site \"Chess.com\"]\n[Date \"2007.07.09\"]\n\
                   [White \"erik\"]\n[Black \"vernon\"]\n[Result \"1-0\"]\n\
                   [Link \"https://www.chess.com/game/daily/42\"]\n\n1. e4 e5 1-0";
        let body = format!(
            r#"{{"games":[{}]}}"#,
            game_json(
                "83582b00-2dbb-11dc-802a-00000001000b",
                "https://www.chess.com/game/daily/42",
                "erik",
                "vernon",
                1_183_957_872,
                &esc(pgn)
            )
        );
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body,
            headers: vec![
                ("Content-Type".into(), "application/json".into()),
                ("ETag".into(), r#"W/"abc""#.into()),
                (
                    "Last-Modified".into(),
                    "Sun, 15 Nov 2026 13:42:40 GMT".into(),
                ),
            ],
        }]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let fetched = client
            .fetch_archive(&identity(), ArchiveMonth::new(2007, 7).unwrap(), None)
            .unwrap();

        assert_eq!(fetched.games.len(), 1);
        assert_eq!(
            fetched.validators.etag.as_deref(),
            Some(r#"W/"abc""#),
            "the response validators are captured"
        );
        let game = &fetched.games[0];
        assert_eq!(
            game.external_game_id,
            "83582b00-2dbb-11dc-802a-00000001000b"
        );
        assert_eq!(game.owner_side.as_deref(), Some("white"));
        assert_eq!(game.white_name.as_deref(), Some("erik"));
        assert_eq!(game.black_name.as_deref(), Some("vernon"));
        assert_eq!(game.played_at, Some(1_183_957_872));
        assert!(game.pgn.contains("1. e4 e5"));
        assert_eq!(
            http.requests()[0].url,
            "https://chess.test/pub/player/Erik/games/2007/07"
        );
    }

    #[test]
    fn the_archive_rules_label_is_captured_as_a_variant_hint() {
        let pgn = "[White \"erik\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\n1. e4 1-0";
        let body = format!(
            r#"{{"games":[{{"uuid":"u960","url":"https://www.chess.com/game/live/960","rules":"chess960","end_time":1788000000,"white":{{"username":"erik"}},"black":{{"username":"opponent"}},"pgn":{}}}]}}"#,
            esc(pgn)
        );
        let http = FakeHttp::with_responses(vec![json_response(&body)]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let fetched = client
            .fetch_archive(&identity(), ArchiveMonth::new(2026, 9).unwrap(), None)
            .unwrap();
        assert_eq!(fetched.games.len(), 1);
        assert_eq!(fetched.games[0].variant.as_deref(), Some("chess960"));
    }

    #[test]
    fn the_url_id_is_used_when_the_uuid_is_missing() {
        let pgn = "[White \"erik\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\n1. e4 1-0";
        let body = format!(
            r#"{{"games":[{}]}}"#,
            game_json(
                "",
                "https://www.chess.com/game/live/123456789",
                "erik",
                "opponent",
                1_788_000_000,
                &esc(pgn)
            )
        );
        let http = FakeHttp::with_responses(vec![json_response(&body)]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let fetched = client
            .fetch_archive(&identity(), ArchiveMonth::new(2026, 9).unwrap(), None)
            .unwrap();
        assert_eq!(fetched.games[0].external_game_id, "live/123456789");
    }

    #[test]
    fn conditional_headers_are_sent_and_a_304_reports_nothing_new() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 304,
            ..Default::default()
        }]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let validators = ArchiveValidators {
            etag: Some(r#"W/"abc""#.into()),
            last_modified: Some("Tue, 15 Nov 2026 13:42:40 GMT".into()),
        };
        let fetched = client
            .fetch_archive(
                &identity(),
                ArchiveMonth::new(2026, 9).unwrap(),
                Some(&validators),
            )
            .unwrap();

        assert!(fetched.games.is_empty());
        assert_eq!(fetched.validators, validators);

        let request = &http.requests()[0];
        assert_eq!(
            request.header_value("if-none-match"),
            validators.etag.as_deref()
        );
        assert_eq!(
            request.header_value("if-modified-since"),
            validators.last_modified.as_deref()
        );
    }

    #[test]
    fn games_without_an_id_or_pgn_are_skipped() {
        let body = format!(
            r#"{{"games":[
                {{"uuid":"","url":"","pgn":{}}},
                {{"uuid":"u1","url":"https://www.chess.com/game/live/1","pgn":""}}
            ]}}"#,
            esc("[White \"a\"]\n\n1. e4")
        );
        let http = FakeHttp::with_responses(vec![json_response(&body)]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let fetched = client
            .fetch_archive(&identity(), ArchiveMonth::new(2026, 9).unwrap(), None)
            .unwrap();
        assert!(fetched.games.is_empty());
    }

    #[test]
    fn a_preview_walks_newest_months_and_respects_the_window() {
        let pgn = |id: &str| {
            format!(
                "[White \"erik\"]\n[Black \"opponent\"]\n[Result \"1-0\"]\n\
                 [Link \"https://www.chess.com/game/live/{id}\"]\n\n1. e4 1-0"
            )
        };
        let september = archive(&format!(
            "{},{}",
            game_json(
                "",
                "https://www.chess.com/game/live/3",
                "erik",
                "o",
                1_788_300_000,
                &esc(&pgn("3"))
            ),
            game_json(
                "",
                "https://www.chess.com/game/live/2",
                "erik",
                "o",
                1_788_200_000,
                &esc(&pgn("2"))
            )
        ));
        let august = archive(&format!(
            "{}",
            game_json(
                "",
                "https://www.chess.com/game/live/1",
                "erik",
                "o",
                1_788_100_000,
                &esc(&pgn("1"))
            )
        ));

        // The archives answer, then the two monthly archives, newest first.
        let http = FakeHttp::with_responses(vec![
            json_response(ARCHIVES),
            september.clone(),
            august.clone(),
        ]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let games = client
            .fetch_games(
                &identity(),
                GameWindow::new(Some(1_788_150_000), None, Some(2)).unwrap(),
            )
            .unwrap();

        assert_eq!(games.len(), 2);
        assert_eq!(games[0].played_at, Some(1_788_300_000), "newest first");
        assert_eq!(games[1].played_at, Some(1_788_200_000));
        let requests = http.requests();
        let urls: Vec<&str> = requests
            .iter()
            .map(|request| request.url.as_str())
            .collect();
        assert_eq!(urls[0], "https://chess.test/pub/player/Erik/games/archives");
        assert_eq!(urls[1], "https://chess.test/pub/player/Erik/games/2026/09");
        assert!(
            !urls.iter().any(|url| url.ends_with("/2007/07")),
            "months before `since` are not requested"
        );

        // A window that needs the older month walks back to it. Each archive
        // in the list is requested, so the earliest month still needs a body.
        let http = FakeHttp::with_responses(vec![
            json_response(ARCHIVES),
            september,
            august,
            json_response(r#"{"games":[]}"#),
        ]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        let games = client
            .fetch_games(&identity(), GameWindow::new(None, None, Some(20)).unwrap())
            .unwrap();
        assert_eq!(games.len(), 3);
        assert_eq!(games[2].played_at, Some(1_788_100_000));
    }

    #[test]
    fn an_empty_archive_list_is_not_an_error() {
        // `archives` and `fetch_games` each ask for the list.
        let http = FakeHttp::with_responses(vec![
            json_response(r#"{"archives":[]}"#),
            json_response(r#"{"archives":[]}"#),
        ]);
        let client = ChessComClient::with_base_url(&http, "https://chess.test");
        assert!(client.archives(&identity()).unwrap().is_empty());
        assert!(client
            .fetch_games(&identity(), GameWindow::new(None, None, None).unwrap())
            .unwrap()
            .is_empty());
    }

    #[test]
    fn months_parse_and_step_across_year_boundaries() {
        assert_eq!(ArchiveMonth::parse("2026-09"), ArchiveMonth::new(2026, 9));
        assert_eq!(ArchiveMonth::parse(" 2026/09 "), ArchiveMonth::new(2026, 9));
        assert_eq!(ArchiveMonth::parse("2026-13"), None);
        assert_eq!(ArchiveMonth::parse("1788000123"), None);

        let december = ArchiveMonth::new(2026, 12).unwrap();
        assert_eq!(december.next(), ArchiveMonth::new(2027, 1).unwrap());
        assert_eq!(december.key(), "2026-12");
        assert_eq!(december.end_epoch() + 1, december.next().start_epoch());
    }
}

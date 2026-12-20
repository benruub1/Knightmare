// Lichess adapter.
//
// Two endpoints are used:
//
//   GET /api/user/{username}                 → stable user id, canonical name
//   GET /api/games/user/{username}?since=…   → NDJSON export of games
//
// The game export is requested with `pgnInJson=true`, so every JSON object
// carries the complete PGN (headers, moves, clocks/comments as Lichess wrote
// them) plus the player ids needed to decide which side the account owner
// played. The adapter asks for `finished=true`; in-progress games are skipped
// defensively as well.
//
// The fallback parser accepts the plain PGN export (`Accept:
// application/x-chess-pgn`). It is useful for recorded fixtures and for
// formats where JSON is unavailable; owner side is then matched by username,
// because PGN carries no user ids.

use serde::Deserialize;

use super::http::{HttpClient, HttpRequest, HttpResponse};
use super::pgn;
use super::{AccountIdentity, GameSort, GameWindow, Platform, PlatformError, PlatformErrorKind};
use crate::db::OnlineGameInput;

pub const BASE_URL: &str = "https://lichess.org";
/// The streaming synchroniser consumes newline-delimited JSON, one game per
/// line, with `pgnInJson=true` in the export URL.
pub const LICHESS_EXPORT_ACCEPT: &str = "application/x-ndjson";

pub struct LichessClient<'a> {
    http: &'a dyn HttpClient,
    base_url: String,
}

impl<'a> LichessClient<'a> {
    pub fn new(http: &'a dyn HttpClient) -> Self {
        Self {
            http,
            base_url: BASE_URL.to_string(),
        }
    }

    /// Used by fixtures to exercise request construction without a live host.
    #[cfg(test)]
    pub fn with_base_url(http: &'a dyn HttpClient, base_url: &str) -> Self {
        Self {
            http,
            base_url: base_url.trim_end_matches('/').to_string(),
        }
    }

    /// Resolve a username to the platform's canonical identity.
    pub fn verify(&self, username: &str) -> Result<AccountIdentity, PlatformError> {
        let username = validate_username(username)?;
        let request = HttpRequest::get(format!(
            "{}/api/user/{}",
            self.base_url,
            encode_path_segment(&username)
        ))
        .header("Accept", "application/json");
        let response = self.send(request, &username)?;
        let user: UserJson = serde_json::from_str(&response.body).map_err(|error| {
            PlatformError::new(
                PlatformErrorKind::Parse,
                format!("Lichess returned an unreadable account: {error}"),
            )
        })?;
        if user.closed || user.disabled {
            return Err(PlatformError::new(
                PlatformErrorKind::Unavailable,
                format!("the Lichess account '{username}' is closed"),
            ));
        }
        let platform_user_id = user.id.trim();
        if platform_user_id.is_empty() {
            return Err(PlatformError::new(
                PlatformErrorKind::Parse,
                "Lichess returned an account without an id",
            ));
        }
        let canonical = user
            .username
            .filter(|name| !name.trim().is_empty())
            .unwrap_or(username);
        Ok(AccountIdentity {
            platform: Platform::Lichess,
            username: canonical,
            platform_user_id: platform_user_id.to_string(),
        })
    }

    /// Fetch a window of the account's games and convert them to the
    /// importer's input type. The default order is newest-first (the
    /// platform's default); a synchroniser asks for oldest-first so its
    /// cursor can advance through the history.
    pub fn fetch_games(
        &self,
        identity: &AccountIdentity,
        window: GameWindow,
    ) -> Result<Vec<OnlineGameInput>, PlatformError> {
        let username = validate_username(&identity.username)?;
        let mut url = format!(
            "{}/api/games/user/{}?max={}&pgnInJson=true&finished=true&clocks=false&evals=false&opening=false",
            self.base_url,
            encode_path_segment(&username),
            window.max
        );
        if window.sort == GameSort::OldestFirst {
            url.push_str("&sort=dateAsc");
        }
        // `GameWindow` carries epoch seconds; Lichess expects milliseconds.
        if let Some(since) = window.since {
            url.push_str(&format!("&since={}", since.saturating_mul(1_000)));
        }
        if let Some(until) = window.until {
            url.push_str(&format!("&until={}", until.saturating_mul(1_000)));
        }
        let request = HttpRequest::get(url).header("Accept", "application/x-ndjson");
        let response = self.send(request, &username)?;
        let mut games = parse_export(&response.body, identity)?;
        if games.len() > window.max as usize {
            games.truncate(window.max as usize);
        }
        Ok(games)
    }

    fn send(&self, request: HttpRequest, username: &str) -> Result<HttpResponse, PlatformError> {
        let response = self
            .http
            .get(&request)
            .map_err(|message| PlatformError::new(PlatformErrorKind::Network, message))?;
        check_status(response.status, &response.headers, username)?;
        Ok(response)
    }
}

/// Turn a Lichess HTTP status into a message the UI can show. Shared by the
/// buffered preview and the streaming synchroniser.
pub fn check_status(
    status: u16,
    headers: &[(String, String)],
    username: &str,
) -> Result<(), PlatformError> {
    match status {
        200..=299 => Ok(()),
        404 => Err(PlatformError::new(
            PlatformErrorKind::NotFound,
            format!("Lichess has no account named '{username}'"),
        )),
        401 | 403 => Err(PlatformError::new(
            PlatformErrorKind::Unavailable,
            format!(
                "Lichess refused access to '{username}' (the account may be private or closed)"
            ),
        )),
        429 => {
            let wait = headers
                .iter()
                .find(|(name, _)| name.eq_ignore_ascii_case("retry-after"))
                .and_then(|(_, value)| value.trim().parse::<u64>().ok())
                .filter(|seconds| *seconds > 0);
            let message = match wait {
                Some(seconds) => format!(
                    "Lichess rate limit reached; try again in {seconds} second{}",
                    if seconds == 1 { "" } else { "s" }
                ),
                None => "Lichess rate limit reached; try again later".to_string(),
            };
            Err(PlatformError::new(PlatformErrorKind::RateLimited, message))
        }
        status if status >= 500 => Err(PlatformError::new(
            PlatformErrorKind::Provider,
            format!("Lichess is unavailable (HTTP {status}); try again later"),
        )),
        status => Err(PlatformError::new(
            PlatformErrorKind::Provider,
            format!("Lichess returned HTTP {status}"),
        )),
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserJson {
    #[serde(default)]
    id: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    closed: bool,
    #[serde(default)]
    disabled: bool,
}

#[derive(Debug, Default, Deserialize)]
struct PlayersJson {
    #[serde(default)]
    white: PlayerJson,
    #[serde(default)]
    black: PlayerJson,
}

#[derive(Debug, Default, Deserialize)]
struct PlayerJson {
    #[serde(default)]
    user: Option<PlayerUserJson>,
    /// Present for anonymous/AI opponents instead of `user`.
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct PlayerUserJson {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GameJson {
    id: String,
    #[serde(default)]
    status: Option<String>,
    /// Epoch milliseconds.
    #[serde(default)]
    created_at: Option<i64>,
    #[serde(default)]
    players: PlayersJson,
    #[serde(default)]
    variant: Option<VariantJson>,
    #[serde(default)]
    pgn: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
struct VariantJson {
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

/// Lichess usernames are ASCII letters, digits, `_` and `-`. Rejecting other
/// input up front gives a better message than an HTTP 404 and keeps the path
/// segment unambiguous.
fn validate_username(username: &str) -> Result<String, PlatformError> {
    let username = username.trim();
    if username.is_empty() {
        return Err(PlatformError::new(
            PlatformErrorKind::InvalidUsername,
            "enter a Lichess username",
        ));
    }
    if !username
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || character == '_' || character == '-')
    {
        return Err(PlatformError::new(
            PlatformErrorKind::InvalidUsername,
            "Lichess usernames contain only letters, digits, '_' and '-'",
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

/// Parse an export body. NDJSON is the format we request; plain PGN is the
/// fallback used by fixtures and by the export endpoint when the Accept
/// header is not honoured.
pub fn parse_export(
    body: &str,
    identity: &AccountIdentity,
) -> Result<Vec<OnlineGameInput>, PlatformError> {
    let body = body.trim_start_matches('\u{feff}').trim();
    if body.is_empty() {
        return Ok(Vec::new());
    }
    if body.starts_with('{') {
        parse_ndjson(body, identity)
    } else {
        parse_pgn(body, identity)
    }
}

fn parse_ndjson(
    body: &str,
    identity: &AccountIdentity,
) -> Result<Vec<OnlineGameInput>, PlatformError> {
    let mut games = Vec::new();
    for (line_index, line) in body.lines().enumerate() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match parse_game_json(line, identity) {
            Ok(Some(game)) => games.push(game),
            Ok(None) => {}
            Err(error) => {
                return Err(PlatformError::new(
                    error.kind,
                    format!("Lichess line {}: {}", line_index + 1, error.message),
                ));
            }
        }
    }
    Ok(games)
}

/// Convert one NDJSON line into an importable game.
///
/// `Ok(None)` means the line was a valid Lichess record that is deliberately
/// not imported (an unfinished game or one without PGN). `Err` distinguishes a
/// malformed JSON line or game from that intentional skip, so the streaming
/// reader can report rejection counts instead of silently dropping data.
pub fn parse_game_json(
    line: &str,
    identity: &AccountIdentity,
) -> Result<Option<OnlineGameInput>, PlatformError> {
    let game: GameJson = serde_json::from_str(line).map_err(|error| {
        PlatformError::new(
            PlatformErrorKind::Parse,
            format!("Lichess returned an unreadable game: {error}"),
        )
    })?;
    if matches!(game.status.as_deref(), Some("started" | "created")) {
        // The export was asked for finished games only; never import a game
        // that can still change.
        return Ok(None);
    }
    let external_game_id = game.id.trim();
    if external_game_id.is_empty() {
        return Err(PlatformError::new(
            PlatformErrorKind::Parse,
            "Lichess returned a game without an id".to_string(),
        ));
    }
    let Some(pgn) = game.pgn.filter(|pgn| !pgn.trim().is_empty()) else {
        // pgnInJson should always include it; a missing PGN is a reported skip
        // rather than a failed batch.
        return Ok(None);
    };

    let white_name = player_name(&game.players.white);
    let black_name = player_name(&game.players.black);
    let owner_side = owner_side_from_ids(
        identity,
        game.players
            .white
            .user
            .as_ref()
            .and_then(|user| user.id.as_deref()),
        game.players
            .black
            .user
            .as_ref()
            .and_then(|user| user.id.as_deref()),
    )
    .or_else(|| owner_side_from_names(identity, white_name.as_deref(), black_name.as_deref()));

    let variant = game
        .variant
        .as_ref()
        .and_then(|variant| variant.key.clone().or_else(|| variant.name.clone()));
    Ok(Some(OnlineGameInput {
        external_game_id: external_game_id.to_string(),
        pgn,
        white_name,
        black_name,
        owner_side,
        played_at: game.created_at.map(|millis| millis.div_euclid(1000)),
        variant,
    }))
}

fn player_name(player: &PlayerJson) -> Option<String> {
    player
        .user
        .as_ref()
        .and_then(|user| user.name.clone())
        .or_else(|| player.name.clone())
        .filter(|name| !name.trim().is_empty())
}

fn owner_side_from_ids(
    identity: &AccountIdentity,
    white_id: Option<&str>,
    black_id: Option<&str>,
) -> Option<String> {
    let mine = identity.platform_user_id.trim();
    if white_id.is_some_and(|id| id.trim().eq_ignore_ascii_case(mine)) {
        return Some("white".to_string());
    }
    if black_id.is_some_and(|id| id.trim().eq_ignore_ascii_case(mine)) {
        return Some("black".to_string());
    }
    None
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

/// Split a multi-game PGN export. A new game begins at an `[Event ` tag after
/// the previous document's movetext; Lichess emits exactly that shape.
fn split_pgn_games(body: &str) -> Vec<String> {
    let mut games = Vec::new();
    let mut current = String::new();
    for line in body.lines() {
        if line.starts_with("[Event ") && !current.trim().is_empty() {
            games.push(std::mem::take(&mut current));
        }
        current.push_str(line);
        current.push('\n');
    }
    if !current.trim().is_empty() {
        games.push(current);
    }
    games
}

fn parse_pgn(
    body: &str,
    identity: &AccountIdentity,
) -> Result<Vec<OnlineGameInput>, PlatformError> {
    let mut games = Vec::new();
    for document in split_pgn_games(body) {
        games.push(parse_pgn_game(&document, identity)?);
    }
    Ok(games)
}

/// Convert one complete PGN document from the export into the app's import
/// shape. The streaming reader feeds whole documents here; keeping this as a
/// single-game function is what lets the same parser serve both the buffered
/// and the incremental paths.
pub fn parse_pgn_game(
    document: &str,
    identity: &AccountIdentity,
) -> Result<OnlineGameInput, PlatformError> {
    let external_game_id = game_id_from_pgn(document).ok_or_else(|| {
        PlatformError::new(
            PlatformErrorKind::Parse,
            "Lichess returned a PGN game without a site/id header",
        )
    })?;
    let white_name = pgn::header(document, "White");
    let black_name = pgn::header(document, "Black");
    let owner_side = owner_side_from_names(identity, white_name.as_deref(), black_name.as_deref());
    let variant = pgn::header(document, "Variant")
        .or_else(|| pgn::header(document, "Rules"));
    Ok(OnlineGameInput {
        external_game_id,
        pgn: document.to_string(),
        white_name,
        black_name,
        owner_side,
        played_at: pgn::played_at(document),
        variant,
    })
}

/// Parameters of the PGN export endpoint. Epoch seconds are used throughout
/// the app; the conversion to Lichess's millisecond timestamps happens only
/// while building the URL.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LichessExport {
    pub since: Option<i64>,
    pub until: Option<i64>,
    /// `None` means the full history (no artificial cap).
    pub max: Option<u32>,
    pub oldest_first: bool,
    pub rated: Option<bool>,
    pub variant: Option<String>,
    pub opening: Option<bool>,
}

impl LichessExport {
    /// Build the PGN export URL for one account.
    pub fn url(&self, base_url: &str, identity: &AccountIdentity) -> Result<String, PlatformError> {
        let username = validate_username(&identity.username)?;
        let mut url = format!(
            "{}/api/games/user/{}?clocks=false&evals=false&finished=true&pgnInJson=true",
            base_url,
            encode_path_segment(&username)
        );
        if self.oldest_first {
            url.push_str("&sort=dateAsc");
        }
        if let Some(max) = self.max {
            url.push_str(&format!("&max={max}"));
        }
        // Lichess expects milliseconds; the rest of the app uses seconds.
        if let Some(since) = self.since {
            url.push_str(&format!("&since={}", since.saturating_mul(1_000)));
        }
        if let Some(until) = self.until {
            url.push_str(&format!("&until={}", until.saturating_mul(1_000)));
        }
        if let Some(rated) = self.rated {
            url.push_str(&format!("&rated={rated}"));
        }
        if let Some(variant) = &self.variant {
            url.push_str(&format!("&variant={}", encode_path_segment(variant)));
        }
        if let Some(opening) = self.opening {
            url.push_str(&format!("&opening={opening}"));
        }
        Ok(url)
    }
}

fn game_id_from_pgn(pgn: &str) -> Option<String> {
    let site = pgn::header(pgn, "Site").or_else(|| pgn::header(pgn, "GameId"))?;
    let id = site.trim_end_matches('/').rsplit('/').next()?.trim();
    if id.is_empty() {
        None
    } else {
        Some(id.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::http::tests::FakeHttp;

    fn identity() -> AccountIdentity {
        AccountIdentity {
            platform: Platform::Lichess,
            username: "John123".into(),
            platform_user_id: "john123".into(),
        }
    }

    fn json_response(body: &str) -> HttpResponse {
        HttpResponse {
            status: 200,
            body: body.into(),
            headers: vec![("Content-Type".into(), "application/json".into())],
        }
    }

    #[test]
    fn verify_returns_the_stable_id_and_canonical_username() {
        let http = FakeHttp::with_responses(vec![json_response(
            r#"{"id":"john123","username":"John123","closed":false}"#,
        )]);
        let client = LichessClient::with_base_url(&http, "https://lichess.test");
        let account = client.verify(" john123 ").unwrap();
        assert_eq!(account.platform, Platform::Lichess);
        assert_eq!(account.username, "John123");
        assert_eq!(account.platform_user_id, "john123");

        let requests = http.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].url, "https://lichess.test/api/user/john123");
        assert_eq!(requests[0].header_value("accept"), Some("application/json"));
    }

    #[test]
    fn an_unknown_username_is_reported_as_not_found() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 404,
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let error = client.verify("nobody").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::NotFound);
        assert!(error.to_string().contains("no account named 'nobody'"));
    }

    #[test]
    fn a_rate_limit_names_the_wait_time() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 429,
            headers: vec![("Retry-After".into(), "42".into())],
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let error = client.verify("john123").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::RateLimited);
        assert!(error.to_string().contains("42 seconds"), "{}", error);
    }

    #[test]
    fn a_server_error_is_a_provider_error() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 503,
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let error = client.verify("john123").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Provider);
        assert!(error.to_string().contains("HTTP 503"));
    }

    #[test]
    fn a_closed_account_is_reported_as_unavailable() {
        let http = FakeHttp::with_responses(vec![json_response(
            r#"{"id":"john123","username":"john123","closed":true}"#,
        )]);
        let client = LichessClient::new(&http);
        let error = client.verify("john123").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Unavailable);
        assert!(error.to_string().contains("closed"));
    }

    #[test]
    fn a_network_failure_is_reported_as_network() {
        let http = FakeHttp::with_failures(vec!["network request failed: dns".into()]);
        let client = LichessClient::new(&http);
        let error = client.verify("john123").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Network);
        assert!(error.to_string().contains("dns"));
    }

    #[test]
    fn an_invalid_username_never_reaches_the_network() {
        let http = FakeHttp::default();
        let client = LichessClient::new(&http);
        for username in ["", "   ", "john/123", "john 123", "jöhn"] {
            let error = client.verify(username).unwrap_err();
            assert_eq!(error.kind, PlatformErrorKind::InvalidUsername, "{username}");
        }
        assert!(http.requests().is_empty());
    }

    #[test]
    fn malformed_account_json_is_a_parse_error() {
        let http = FakeHttp::with_responses(vec![json_response("not json")]);
        let client = LichessClient::new(&http);
        let error = client.verify("john123").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Parse);
        assert!(error.to_string().contains("unreadable account"));
    }

    #[test]
    fn ndjson_games_are_converted_with_the_owner_side_and_timestamp() {
        let body = concat!(
            r#"{"id":"abcd1234","status":"mate","createdAt":1788000123456,"pgn":"[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/abcd1234\"]\n[Date \"2026.09.02\"]\n[White \"John123\"]\n[Black \"Opponent\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0","players":{"white":{"user":{"id":"john123","name":"John123"}},"black":{"user":{"id":"opponent","name":"Opponent"}}}}"#,
            "\n",
            r#"{"id":"efgh5678","status":"resign","createdAt":1788000000000,"pgn":"[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/efgh5678\"]\n[White \"Opponent\"]\n[Black \"John123\"]\n[Result \"0-1\"]\n\n1. d4 d5 0-1","players":{"white":{"user":{"id":"opponent","name":"Opponent"}},"black":{"user":{"id":"john123","name":"John123"}}}}"#,
        );
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: body.into(),
            ..Default::default()
        }]);
        let client = LichessClient::with_base_url(&http, "https://lichess.test");
        let games = client
            .fetch_games(
                &identity(),
                GameWindow::new(Some(100), Some(200), Some(5)).unwrap(),
            )
            .unwrap();

        assert_eq!(games.len(), 2);
        assert_eq!(games[0].external_game_id, "abcd1234");
        assert_eq!(games[0].owner_side.as_deref(), Some("white"));
        assert_eq!(games[0].white_name.as_deref(), Some("John123"));
        assert_eq!(games[0].black_name.as_deref(), Some("Opponent"));
        assert_eq!(games[0].played_at, Some(1_788_000_123));
        assert!(games[0].pgn.contains("1. e4 e5"));
        assert_eq!(games[1].external_game_id, "efgh5678");
        assert_eq!(games[1].owner_side.as_deref(), Some("black"));

        let request = &http.requests()[0];
        assert_eq!(
            request.url,
            "https://lichess.test/api/games/user/John123?max=5&pgnInJson=true&finished=true&clocks=false&evals=false&opening=false&since=100000&until=200000"
        );
        assert_eq!(request.header_value("accept"), Some("application/x-ndjson"));
    }

    #[test]
    fn an_ascending_window_requests_the_oldest_games_first() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: String::new(),
            ..Default::default()
        }]);
        let client = LichessClient::with_base_url(&http, "https://lichess.test");
        client
            .fetch_games(
                &identity(),
                GameWindow::new(Some(100), Some(200), Some(500))
                    .unwrap()
                    .oldest_first(),
            )
            .unwrap();

        let request = &http.requests()[0];
        assert_eq!(
            request.url,
            "https://lichess.test/api/games/user/John123?max=500&pgnInJson=true&finished=true&clocks=false&evals=false&opening=false&sort=dateAsc&since=100000&until=200000"
        );
    }

    #[test]
    fn an_export_url_converts_seconds_and_carries_every_supported_filter() {
        let export = LichessExport {
            since: Some(1_700_000_000),
            until: Some(1_700_000_060),
            max: Some(500),
            oldest_first: true,
            rated: Some(false),
            variant: Some("blitz".into()),
            opening: Some(true),
        };
        assert_eq!(
            export.url("https://lichess.test", &identity()).unwrap(),
            "https://lichess.test/api/games/user/John123?clocks=false&evals=false&finished=true\
             &pgnInJson=true&sort=dateAsc&max=500&since=1700000000000&until=1700000060000\
             &rated=false&variant=blitz&opening=true"
        );
    }

    #[test]
    fn the_streaming_export_contract_is_ndjson() {
        assert_eq!(LICHESS_EXPORT_ACCEPT, "application/x-ndjson");
        let url = LichessExport::default()
            .url("https://lichess.test", &identity())
            .unwrap();
        assert!(
            url.contains("pgnInJson=true"),
            "the stream must request PGN inside each JSON line: {url}"
        );
    }

    #[test]
    fn an_unbounded_export_has_no_max_or_sort() {
        let export = LichessExport {
            since: Some(1_700_000_000),
            ..LichessExport::default()
        };
        let url = export.url("https://lichess.test", &identity()).unwrap();
        assert_eq!(
            url,
            "https://lichess.test/api/games/user/John123?clocks=false&evals=false&finished=true&pgnInJson=true&since=1700000000000"
        );
        assert!(!url.contains("max="));
        assert!(!url.contains("sort="));
    }

    #[test]
    fn unfinished_and_pgn_less_games_are_skipped() {
        let body = concat!(
            r#"{"id":"started1","status":"started","createdAt":1788000000000,"pgn":"[Event \"x\"]\n\n1. e4","players":{}}"#,
            "\n",
            r#"{"id":"nopgn1","status":"mate","createdAt":1788000000000,"players":{}}"#,
        );
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: body.into(),
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let games = client
            .fetch_games(&identity(), GameWindow::new(None, None, None).unwrap())
            .unwrap();
        assert!(games.is_empty());
    }

    #[test]
    fn the_ndjson_variant_key_is_captured_as_a_hint() {
        let body = r#"{"id":"var1234","status":"mate","createdAt":1788000000000,"variant":{"key":"crazyhouse","name":"Crazyhouse"},"pgn":"[Event \"x\"]\n\n1. e4 *","players":{"white":{"user":{"id":"john123","name":"John123"}},"black":{"name":"Anonymous"}}}"#;
        let games = parse_export(body, &identity()).expect("games");
        assert_eq!(games.len(), 1);
        assert_eq!(games[0].variant.as_deref(), Some("crazyhouse"));
    }

    #[test]
    fn the_owner_side_falls_back_to_the_canonical_username() {
        let body = r#"{"id":"abcd1234","status":"mate","createdAt":1788000000000,"pgn":"[Event \"x\"]\n\n1. e4","players":{"white":{"name":"John123"},"black":{"name":"Anonymous"}}}"#;
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: body.into(),
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let games = client
            .fetch_games(&identity(), GameWindow::new(None, None, None).unwrap())
            .unwrap();
        assert_eq!(games[0].owner_side.as_deref(), Some("white"));
        assert_eq!(games[0].white_name.as_deref(), Some("John123"));
        assert_eq!(games[0].black_name.as_deref(), Some("Anonymous"));
    }

    #[test]
    fn one_ndjson_line_distinguishes_rejection_from_intentional_skip() {
        let identity = identity();
        let malformed = parse_game_json("not json", &identity).unwrap_err();
        assert_eq!(malformed.kind, PlatformErrorKind::Parse);

        let started = r#"{"id":"started1","status":"started","players":{}}"#;
        assert!(
            parse_game_json(started, &identity).unwrap().is_none(),
            "an unfinished game is an intentional skip"
        );

        let no_id = r#"{"status":"mate","pgn":"[Event \"x\"]\n\n1. e4 1-0","players":{}}"#;
        assert_eq!(
            parse_game_json(no_id, &identity).unwrap_err().kind,
            PlatformErrorKind::Parse,
            "a game without an id is malformed, not skipped"
        );
    }

    #[test]
    fn malformed_ndjson_names_the_line() {
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: "{\"id\":\"a\"}\nnot json\n".into(),
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let error = client
            .fetch_games(&identity(), GameWindow::new(None, None, None).unwrap())
            .unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Parse);
        assert!(error.to_string().contains("line 2"), "{}", error);
    }

    #[test]
    fn a_plain_pgn_export_is_parsed_as_a_fallback() {
        let body = "[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/abcd1234\"]\n[UTCDate \"2026.09.02\"]\n[UTCTime \"12:34:56\"]\n[White \"john123\"]\n[Black \"Opponent\"]\n[Result \"1-0\"]\n\n1. e4 e5 1-0\n\n[Event \"Rated Blitz game\"]\n[Site \"https://lichess.org/efgh5678\"]\n[UTCDate \"2026.09.03\"]\n[White \"Opponent\"]\n[Black \"JOHN123\"]\n[Result \"0-1\"]\n\n1. d4 d5 0-1\n";
        let http = FakeHttp::with_responses(vec![HttpResponse {
            status: 200,
            body: body.into(),
            ..Default::default()
        }]);
        let client = LichessClient::new(&http);
        let games = client
            .fetch_games(&identity(), GameWindow::new(None, None, None).unwrap())
            .unwrap();
        assert_eq!(games.len(), 2);
        assert_eq!(games[0].external_game_id, "abcd1234");
        assert_eq!(games[0].owner_side.as_deref(), Some("white"));
        assert_eq!(games[0].played_at, Some(1_788_352_496));
        assert_eq!(games[1].external_game_id, "efgh5678");
        assert_eq!(games[1].owner_side.as_deref(), Some("black"));
    }

    #[test]
    fn a_pgn_game_without_an_id_is_a_parse_error() {
        let error = parse_export("[Event \"x\"]\n\n1. e4 *\n", &identity()).unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::Parse);
        assert!(error.to_string().contains("without a site/id"));
    }

    #[test]
    fn an_empty_export_is_not_an_error() {
        assert!(parse_export("  \n", &identity()).unwrap().is_empty());
    }
}

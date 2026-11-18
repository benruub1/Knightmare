// Platform adapters for online chess accounts.
//
// This module is deliberately independent of the database and of the UI. An
// adapter answers two questions:
//
//   • who is this username on the platform?   (`verify_account`)
//   • which games did this account play?      (`fetch_games`)
//
// The result of `fetch_games` is already the app's import shape
// (`OnlineGameInput`), so the milestone-5 importer can store it without
// knowing anything about Lichess or Chess.com. Platform-specific requests,
// authentication, pagination and response parsing stay in the adapter.
//
// Milestone 4 implemented Lichess. Milestone 7 adds Chess.com, whose history
// is a list of monthly archives rather than a timestamp query; both adapters
// return the same import shape, so the importer and the UI stay provider
// agnostic.
//
// Milestone 5 adds `importer`, the UI-independent pipeline that fetches a
// window and stores it through the existing game importer. Milestone 6 adds
// `service`, the incremental, resumable synchroniser that pages through the
// history and saves a checkpoint after every page. Milestone 7 extends that
// service with archive paging for providers whose cursor is a month.

pub mod background;
pub mod cancel;
pub mod chesscom;
pub mod http;
pub mod importer;
pub mod lichess;
pub mod pgn;
pub mod service;
pub mod stream;
pub mod tasks;
pub mod time;

use std::fmt;

use crate::db::OnlineGameInput;

/// The platforms the application knows about.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    Lichess,
    ChessCom,
}

impl Platform {
    pub fn parse(value: &str) -> Result<Self, PlatformError> {
        match value.trim().to_ascii_lowercase().as_str() {
            "lichess" => Ok(Self::Lichess),
            "chesscom" | "chess.com" => Ok(Self::ChessCom),
            other => Err(PlatformError::new(
                PlatformErrorKind::InvalidRequest,
                format!("unknown online platform '{other}'"),
            )),
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Lichess => "lichess",
            Self::ChessCom => "chesscom",
        }
    }

    /// Human-readable name, used by fixture assertions and error messages.
    #[allow(dead_code)]
    pub fn label(self) -> &'static str {
        match self {
            Self::Lichess => "Lichess",
            Self::ChessCom => "Chess.com",
        }
    }
}

/// The provider's canonical answer to "who is this account?". `username` is
/// the spelling the platform reports, and `platform_user_id` is the stable
/// identity stored on the account.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AccountIdentity {
    pub platform: Platform,
    pub username: String,
    pub platform_user_id: String,
}

/// The order in which a platform returns a window. Previews want the newest
/// games first; a synchronisation run pages from oldest to newest so it can
/// save a "where I stopped" cursor and resume without gaps.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum GameSort {
    #[default]
    NewestFirst,
    OldestFirst,
}

/// The slice of an account's history to fetch.
///
/// `max` is one page, not the whole run: a synchronisation pages through the
/// history with several windows. The response is still held in memory, so the
/// cap stays bounded (1000 games per request).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct GameWindow {
    /// Only games created at or after this epoch second.
    pub since: Option<i64>,
    /// Only games created at or before this epoch second.
    pub until: Option<i64>,
    pub max: u32,
    /// Newest-first for previews (the platforms' default); oldest-first for
    /// an incremental, resumable sync.
    pub sort: GameSort,
}

impl GameWindow {
    pub const DEFAULT_MAX: u32 = 20;
    pub const HARD_MAX: u32 = 1000;

    pub fn new(
        since: Option<i64>,
        until: Option<i64>,
        max: Option<u32>,
    ) -> Result<Self, PlatformError> {
        if let (Some(since), Some(until)) = (since, until) {
            if since > until {
                return Err(PlatformError::new(
                    PlatformErrorKind::InvalidRequest,
                    "'since' must not be later than 'until'",
                ));
            }
        }
        let max = max.unwrap_or(Self::DEFAULT_MAX).clamp(1, Self::HARD_MAX);
        Ok(Self {
            since,
            until,
            max,
            sort: GameSort::NewestFirst,
        })
    }

    /// Page from the oldest game in the window towards the newest. The
    /// streaming export sets `sort=dateAsc` directly; this builder remains for
    /// the buffered adapters and their request-construction tests.
    #[allow(dead_code)]
    pub fn oldest_first(mut self) -> Self {
        self.sort = GameSort::OldestFirst;
        self
    }

    pub fn newest_first(mut self) -> Self {
        self.sort = GameSort::NewestFirst;
        self
    }
}

/// What went wrong, in terms the UI can show without translating adapter
/// internals.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PlatformErrorKind {
    InvalidUsername,
    InvalidRequest,
    NotFound,
    RateLimited,
    Unavailable,
    Network,
    Provider,
    Parse,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PlatformError {
    pub kind: PlatformErrorKind,
    pub message: String,
}

impl PlatformError {
    pub fn new(kind: PlatformErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
        }
    }
}

impl fmt::Display for PlatformError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for PlatformError {}

/// Validate a username against the platform and return its canonical
/// identity. This is the first network call a user sees; it must fail with a
/// clear message for unknown, closed and rate-limited accounts.
pub fn verify_account(
    http: &dyn http::HttpClient,
    platform: Platform,
    username: &str,
) -> Result<AccountIdentity, PlatformError> {
    match platform {
        Platform::Lichess => lichess::LichessClient::new(http).verify(username),
        Platform::ChessCom => chesscom::ChessComClient::new(http).verify(username),
    }
}

/// Fetch a window of games and convert them to the app's import shape. The
/// returned games are not stored; milestone 5 connects this to the bulk
/// importer.
pub fn fetch_games(
    http: &dyn http::HttpClient,
    identity: &AccountIdentity,
    window: GameWindow,
) -> Result<Vec<OnlineGameInput>, PlatformError> {
    match identity.platform {
        Platform::Lichess => lichess::LichessClient::new(http).fetch_games(identity, window),
        Platform::ChessCom => chesscom::ChessComClient::new(http).fetch_games(identity, window),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn platforms_parse_case_insensitively() {
        assert_eq!(Platform::parse("Lichess").unwrap(), Platform::Lichess);
        assert_eq!(Platform::parse(" chess.com ").unwrap(), Platform::ChessCom);
        assert_eq!(Platform::parse("chesscom").unwrap(), Platform::ChessCom);
        assert!(Platform::parse("chessclub").is_err());
        assert_eq!(Platform::Lichess.as_str(), "lichess");
        assert_eq!(Platform::ChessCom.label(), "Chess.com");
    }

    #[test]
    fn a_window_is_ordered_and_bounded() {
        let window = GameWindow::new(Some(10), Some(20), Some(1_000)).unwrap();
        assert_eq!(window.max, GameWindow::HARD_MAX);
        assert_eq!(window.sort, GameSort::NewestFirst);
        let window = GameWindow::new(None, None, None).unwrap();
        assert_eq!(window.max, GameWindow::DEFAULT_MAX);
        let window = GameWindow::new(None, None, Some(0)).unwrap();
        assert_eq!(window.max, 1);

        let window = GameWindow::new(None, None, Some(500))
            .unwrap()
            .oldest_first();
        assert_eq!(window.sort, GameSort::OldestFirst);
        assert_eq!(window.newest_first().sort, GameSort::NewestFirst);

        let error = GameWindow::new(Some(20), Some(10), None).unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::InvalidRequest);
        assert!(error.to_string().contains("since"));
    }

    #[test]
    fn an_unknown_platform_is_an_invalid_request() {
        let error = Platform::parse("example").unwrap_err();
        assert_eq!(error.kind, PlatformErrorKind::InvalidRequest);
        assert!(error.to_string().contains("unknown online platform"));
    }

    #[test]
    fn chesscom_is_dispatched_to_its_adapter() {
        let http = http::tests::FakeHttp::with_responses(vec![http::HttpResponse {
            status: 200,
            body: r#"{"player_id":41,"username":"erik","status":"staff"}"#.into(),
            ..Default::default()
        }]);
        let identity = verify_account(&http, Platform::ChessCom, "erik").unwrap();
        assert_eq!(identity.platform, Platform::ChessCom);
        assert_eq!(identity.username, "erik");
        assert_eq!(identity.platform_user_id, "41");
        assert_eq!(
            http.requests()[0].url,
            "https://api.chess.com/pub/player/erik"
        );
    }

    #[test]
    #[ignore = "hits the live Lichess API; run manually with --ignored"]
    fn live_lichess_round_trip() {
        let http = http::ReqwestHttpClient::new().expect("HTTP client");
        let identity = verify_account(&http, Platform::Lichess, "DrNykterstein")
            .expect("Lichess should know this account");
        assert_eq!(identity.platform_user_id, "drnykterstein");

        let games = fetch_games(
            &http,
            &identity,
            GameWindow::new(None, None, Some(1)).expect("window"),
        )
        .expect("one game");
        assert_eq!(games.len(), 1);
        assert!(!games[0].external_game_id.is_empty());
        assert!(games[0].pgn.contains("[Event "));
        assert!(games[0].played_at.is_some());
        assert!(
            games[0].owner_side.is_some(),
            "the account owner must be placed on one side"
        );
    }

    #[test]
    #[ignore = "hits the live Chess.com API; run manually with --ignored"]
    fn live_chesscom_round_trip() {
        use crate::sync::chesscom::ChessComClient;

        let http = http::ReqwestHttpClient::new().expect("HTTP client");
        let client = ChessComClient::new(&http);
        let identity = verify_account(&http, Platform::ChessCom, "erik")
            .expect("Chess.com should know this account");
        assert_eq!(identity.platform_user_id, "41");

        let months = client.archives(&identity).expect("archives");
        assert!(!months.is_empty(), "the account has monthly archives");

        // The oldest archive is a finished month, so its games all parse.
        let fetched = client
            .fetch_archive(&identity, months[0], None)
            .expect("one archive");
        assert!(!fetched.games.is_empty());
        assert!(fetched.validators.etag.is_some() || fetched.validators.last_modified.is_some());
        for game in &fetched.games {
            assert!(!game.external_game_id.is_empty());
            assert!(game.pgn.contains("[Event "));
            assert!(game.played_at.is_some());
            assert!(game.owner_side.is_some(), "the owner is on one side");
        }
    }
}

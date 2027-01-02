// Shared DTOs for the library database. All command payloads/responses
// serialize camelCase so the TypeScript layer mirrors field names one-to-one.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Serde helper for patch-style updates: a missing field stays `None`
/// (leave unchanged), `null` clears the value (`Some(None)`), and a value
/// replaces it (`Some(Some(v))`).
pub fn double_option<'de, T, D>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::deserialize(de)?))
}

/// Allowed PGN result tokens stored on games.
pub const RESULT_VALUES: &[&str] = &["1-0", "0-1", "1/2-1/2", "*"];

/// Allowed study kinds.
pub const STUDY_TYPES: &[&str] = &["opening", "endgame", "general"];

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Folder {
    pub id: String,
    pub name: String,
    pub parent_id: Option<String>,
    pub sort_order: i64,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Player {
    pub id: String,
    pub name: String,
    pub name_norm: String,
    pub notes: Option<String>,
    /// Set once the player appeared in a game; only such players are pruned
    /// when they lose their last game association.
    pub has_been_in_game: bool,
    pub created_at: i64,
    pub modified_at: i64,
}

/// Explicit folder capabilities, stored per folder/provider and never
/// inferred from whether the folder currently has subfolders: a folder may
/// contain games, subfolders, both (mixed) or neither (organizational
/// folders are subfolders-only, game folders are games-only).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderCapabilities {
    pub can_contain_games: bool,
    pub can_contain_subfolders: bool,
    pub visible: bool,
}

impl FolderCapabilities {
    /// A mixed, visible folder: the default for user folders and providers.
    pub const MIXED: Self = FolderCapabilities {
        can_contain_games: true,
        can_contain_subfolders: true,
        visible: true,
    };
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub classification: String,
    pub is_system: bool,
    pub capabilities: FolderCapabilities,
    pub game_count: i64,
    pub created_at: i64,
    pub modified_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameCollection {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub folder_id: Option<String>,
    /// Parent user collection; system locations are virtual rows.
    pub parent_id: Option<String>,
    /// Virtual scope; NULL means Custom.
    pub classification: Option<String>,
    pub provider: Option<String>,
    /// First-class provider scope for system/user provider collections.
    pub provider_id: Option<String>,
    pub capabilities: FolderCapabilities,
    pub game_count: i64,
    pub created_at: i64,
    pub modified_at: i64,
}

/// One game as stored: denormalized metadata plus the full PGN text
/// (unknown headers, variations, comments, NAGs, and shape directives all
/// live inside `pgn` — no per-move tables). `eco`/`opening` are lifted from
/// the PGN headers at insert time; `imported_at`/`source`/`content_hash`
/// are set only by the import service.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Game {
    pub id: String,
    pub collection_id: Option<String>,
    pub white_id: Option<String>,
    pub black_id: Option<String>,
    pub white_name: Option<String>,
    pub black_name: Option<String>,
    /// Optional Elo ratings. `None` means "not recorded", never zero.
    pub white_elo: Option<i64>,
    pub black_elo: Option<i64>,
    pub result: String,
    pub date: Option<String>,
    pub event: Option<String>,
    pub site: Option<String>,
    pub round: Option<String>,
    pub eco: Option<String>,
    pub opening: Option<String>,
    /// Half-moves played when the opening was identified, if any.
    pub opening_ply: Option<i64>,
    /// Mainline half-moves played in this game (`None` = not extracted or
    /// the stored PGN has no countable movetext). Distinct from
    /// `opening_ply`, which is where the opening was identified.
    pub ply_count: Option<i64>,
    /// Derived from `ply_count` as `(ply_count + 1) / 2`: move-pairs played
    /// from the starting position, regardless of who moved last. Never
    /// stored; computed when the row is built.
    pub move_count: Option<i64>,
    /// Shared-extractor version that last processed this row (0 = legacy,
    /// not yet extracted). See `game_metadata::METADATA_EXTRACTED_VERSION`.
    pub metadata_extracted_version: i64,
    /// First extraction problem for this row, if any (e.g. uncountable
    /// movetext). The row still counts as processed at its version.
    pub metadata_extraction_error: Option<String>,
    /// Trimmed original `TimeControl` header value, preserved verbatim.
    pub time_control_raw: Option<String>,
    /// Structured stages parsed from the raw value (empty for `-`/`?` and
    /// when the header is missing or malformed).
    pub time_control: Vec<TimeControlStage>,
    /// First stage's base seconds, when a structured parse exists.
    pub time_control_base_seconds: Option<i64>,
    /// First stage's increment seconds, when a structured parse exists.
    pub time_control_increment_seconds: Option<i64>,
    /// Canonical time category derived from the structured control
    /// (`bullet|blitz|rapid|classical|correspondence|untimed|unknown`);
    /// NULL only on rows not yet processed by the current extractor.
    pub time_control_category: Option<String>,
    /// Optional game-level comment (not a move annotation).
    pub comments: Option<String>,
    pub pgn: String,
    pub content_hash: Option<String>,
    pub imported_at: Option<i64>,
    pub source: Option<String>,
    /// Provenance of an imported game: which platform it came from, its id
    /// there, and the account that imported it. NULL for games added by hand.
    pub source_platform: Option<String>,
    pub external_game_id: Option<String>,
    pub imported_via_account_id: Option<String>,
    pub created_at: i64,
    pub modified_at: i64,
    /// Required logical source. Its classification is authoritative.
    pub provider_id: String,
    /// Denormalized mirror of the provider classification.
    pub classification: String,
    /// Board orientation the game was played/saved in (`white`/`black`);
    /// NULL for imported games, shown as White at the bottom.
    pub orientation: Option<String>,
    /// User collection memberships (many-to-many).
    pub collection_ids: Vec<String>,
}

/// One stage of a structured PGN time control: `moves` is the move limit
/// completing this stage (`None` only on the final stage), then
/// `base_seconds` for the stage plus `increment_seconds` per move.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeControlStage {
    pub moves: Option<u32>,
    pub base_seconds: u32,
    pub increment_seconds: u32,
}

/// One field's proposed-change tallies from a metadata backfill dry run.
/// Every eligible record contributes exactly one action per field, so the
/// four counts sum to the eligible total.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBackfillFieldReport {
    pub field: String,
    /// Stored NULL, extraction has a value: would be populated.
    pub populated: usize,
    /// Stored has a value, extraction differs: would be refreshed.
    pub changed: usize,
    /// Existing value kept as-is (equal, user-protected, or both absent).
    pub preserved: usize,
    /// Cannot safely be determined (extraction error / unsupported variant).
    pub undeterminable: usize,
}

/// One representative proposed change or conflict (values truncated).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBackfillExample {
    pub game_id: String,
    pub field: String,
    pub existing: Option<String>,
    pub proposed: Option<String>,
}

/// Deterministic dry-run report for the metadata backfill (Stage 7,
/// Phase B). Produced without writing anything.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBackfillDryRunReport {
    pub total_games: i64,
    pub eligible_games: i64,
    pub already_current_games: i64,
    /// Eligible standard-chess games the extractor can process.
    pub extractable_games: i64,
    /// Extractable games whose extraction recorded non-critical errors.
    pub games_with_noncritical_errors: i64,
    /// Games that cannot complete extraction (unsupported variants).
    pub games_with_critical_failures: i64,
    pub unsupported_variant_games: i64,
    pub field_reports: Vec<MetadataBackfillFieldReport>,
    /// User-entered values kept because they differ from the PGN header.
    pub protected_user_values: i64,
    /// Eligible records where PGN/header metadata disagrees with stored.
    pub records_with_disagreements: i64,
    /// Records that would receive a NULL over a stored value (always 0 by
    /// construction: extraction never nulls out a stored value).
    pub records_would_receive_null: i64,
    /// Eligible records whose proposed error string is non-empty.
    pub records_with_extraction_errors: i64,
    /// Capped, id-ordered representative examples.
    pub examples: Vec<MetadataBackfillExample>,
}

/// One failed record from a production metadata backfill run (capped).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBackfillErrorSample {
    pub game_id: String,
    pub error: String,
}

/// Outcome of a production metadata backfill run (Stage 7 Phase C).
/// `processed` counts standard records advanced to the current extraction
/// version (`updated` + `unchanged`); unsupported-variant records are
/// reported separately and keep their old version by design.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBackfillRunReport {
    /// Verified pre-run backup (`chess.db.backup-v{schema_version}`).
    pub backup_path: String,
    pub schema_version: i64,
    pub total_games: i64,
    pub eligible_games: i64,
    pub processed: usize,
    pub updated: usize,
    pub unchanged: usize,
    /// Records whose recheck found them already current or changed.
    pub skipped: usize,
    pub unsupported_variant_games: usize,
    pub failed: usize,
    pub errors: Vec<MetadataBackfillErrorSample>,
}

/// Insert shape for a game (create / import batch item).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameInput {
    #[serde(default)]
    pub white_id: Option<String>,
    #[serde(default)]
    pub black_id: Option<String>,
    #[serde(default)]
    pub white_name: Option<String>,
    #[serde(default)]
    pub black_name: Option<String>,
    #[serde(default)]
    pub white_elo: Option<i64>,
    #[serde(default)]
    pub black_elo: Option<i64>,
    #[serde(default)]
    pub result: Option<String>,
    #[serde(default)]
    pub date: Option<String>,
    #[serde(default)]
    pub event: Option<String>,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub round: Option<String>,
    #[serde(default)]
    pub comments: Option<String>,
    pub pgn: String,
}

/// Patch-style game update; every field except `id` is optional, and the
/// clearable columns accept null.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameUpdateInput {
    pub id: String,
    #[serde(default, deserialize_with = "double_option")]
    pub white_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub black_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub white_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub black_name: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub white_elo: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub black_elo: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub result: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub date: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub event: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub site: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub round: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub comments: Option<Option<String>>,
    pub pgn: Option<String>,
    /// New first-class provider; classification is derived from it.
    #[serde(default)]
    pub provider_id: Option<String>,
    /// Legacy classification hint.
    #[serde(default)]
    pub classification: Option<String>,
    /// Legacy online platform hint.
    #[serde(default, deserialize_with = "double_option")]
    pub provider: Option<Option<String>>,
    /// Replacement user-collection membership set; absent means unchanged.
    #[serde(default)]
    pub collection_ids: Option<Vec<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportFailure {
    pub index: usize,
    pub error: String,
}

/// Structured outcome of a PGN import batch. `errors` covers both games the
/// backend rejected and (merged in by the frontend) games the parser could
/// not convert; indices share one space — the position in the source file.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub total_games_detected: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    pub players_created: usize,
    pub players_reused: usize,
    pub imported_ids: Vec<String>,
    pub errors: Vec<ImportFailure>,
}

// ---------------------------------------------------------- online accounts

/// Supported online platforms. An account is always one of these; the
/// platform decides which adapter and which API surface it uses.
pub const PLATFORM_VALUES: &[&str] = &["lichess", "chesscom"];

/// Synchronisation states of an online account.
pub const SYNC_STATUS_VALUES: &[&str] = &["idle", "running", "complete", "partial", "error"];

/// Normal sync follows the newest-game cursor. Backfill walks towards the
/// oldest games with its own checkpoint and target.
pub const SYNC_MODE_NORMAL: &str = "normal";
pub const SYNC_MODE_BACKFILL: &str = "backfill";

/// Recommended first-run history sizes. `-1` means the whole history.
/// The desktop backend accepts any positive custom value; the presets belong
/// to the UI, so this constant is only referenced by contract tests here.
#[allow(dead_code)]
pub const INITIAL_LIMIT_PRESETS: &[i64] = &[1_000, 5_000, 10_000, 25_000, -1];
pub const BACKFILL_LIMIT_PRESETS: &[i64] = &[1_000, 5_000, 10_000, -1];
pub const DEFAULT_INITIAL_HISTORICAL_LIMIT: i64 = 10_000;

/// Validate a history limit. Positive custom values are accepted; `-1` is the
/// explicit "All" choice. Zero and other negatives are rejected at the command
/// boundary so no checkpoint can be built from a nonsensical budget.
pub fn validate_history_limit(value: i64) -> Result<i64, String> {
    if value == -1 || value > 0 {
        Ok(value)
    } else {
        Err(format!(
            "history limit must be a positive number of games or -1 for all games (got {value})"
        ))
    }
}

pub fn validate_backfill_limit(value: i64) -> Result<i64, String> {
    validate_history_limit(value)?;
    if BACKFILL_LIMIT_PRESETS.contains(&value) {
        Ok(value)
    } else {
        Err(format!(
            "backfill limit must be 1000, 5000, 10000 or -1 for all remaining games (got {value})"
        ))
    }
}

/// How an online account removal handles games imported through it.
pub const ACCOUNT_REMOVE_KEEP_GAMES: &str = "keep_games";
pub const ACCOUNT_REMOVE_REMOVE_GAMES: &str = "remove_games";

/// Explicit removal mode for an online account. The command layer passes this
/// straight to the transactional repository; it never implements deletion
/// logic itself.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountDeleteInput {
    pub id: String,
    pub mode: String,
}

/// An online identity linked to a player. Accounts are never players: they
/// carry no games of their own and never appear in the player list. A player
/// may have any number of them, including several on the same platform.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccount {
    pub id: String,
    pub player_id: String,
    pub platform: String,
    pub username: String,
    pub username_norm: String,
    /// Stable provider identifier (Lichess user id, Chess.com numeric player
    /// id). NULL
    /// until the platform confirms the account.
    pub platform_user_id: Option<String>,
    pub enabled: bool,
    /// How much history a normal first run may import. `-1` means all games.
    /// Changing this never touches a checkpoint or imports anything by itself.
    pub initial_historical_limit: i64,
    pub created_at: i64,
    pub modified_at: i64,
}

/// Per-account synchronisation checkpoint: where the last run stopped, how
/// far it got, and what went wrong. One row per account, created with it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSyncState {
    pub online_account_id: String,
    /// Epoch milliseconds of the last run that finished without error.
    pub last_successful_sync: Option<i64>,
    /// Newest game timestamp seen (epoch seconds), used as the incremental
    /// cursor.
    pub latest_game_timestamp: Option<i64>,
    /// Provider-specific checkpoint (e.g. the last processed archive month).
    pub provider_cursor: Option<String>,
    /// False while the historical import is still in progress.
    pub initial_import_complete: bool,
    /// True once the configured initial limit (or the whole history) has been
    /// scanned. Later normal runs then follow new games only.
    pub initial_limit_complete: bool,
    /// Games scanned toward `initial_historical_limit` across resumed runs.
    pub initial_limit_progress: i64,
    /// Oldest game timestamp already committed (epoch seconds). This is the
    /// backfill boundary; it is independent of the newest-game cursor.
    pub oldest_game_timestamp: Option<i64>,
    /// Provider-specific oldest checkpoint (a `YYYY-MM` month on Chess.com).
    pub oldest_provider_cursor: Option<String>,
    /// True when the provider has no older games left for this account.
    pub oldest_backfill_complete: bool,
    /// True while a backfill is in progress. Preserved across restarts so a
    /// later run with the same limit resumes its committed progress.
    pub backfill_active: bool,
    /// Target of the current or last backfill (`-1` = all remaining).
    pub backfill_target: Option<i64>,
    /// Older games committed toward `backfill_target` in this backfill.
    pub backfill_progress: i64,
    pub sync_status: String,
    pub last_error: Option<String>,
    pub games_imported: i64,
    pub updated_at: i64,
}

/// An account together with its synchronisation state.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountWithState {
    #[serde(flatten)]
    pub account: OnlineAccount,
    pub sync: OnlineSyncState,
}

/// Create an online account for a player.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountCreateInput {
    pub player_id: String,
    pub platform: String,
    pub username: String,
    #[serde(default)]
    pub platform_user_id: Option<String>,
    /// Defaults to 10,000 games; `-1` imports the whole history.
    #[serde(default)]
    pub initial_historical_limit: Option<i64>,
}

/// Patch an online account. Absent fields stay unchanged; `username` and
/// `platformUserId` accept null to clear them.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountUpdateInput {
    pub id: String,
    #[serde(default, deserialize_with = "double_option")]
    pub username: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub platform_user_id: Option<Option<String>>,
    #[serde(default)]
    pub enabled: Option<bool>,
    /// Changing the limit never imports, deletes or moves a checkpoint.
    #[serde(default)]
    pub initial_historical_limit: Option<i64>,
}

/// Patch a synchronisation checkpoint. Absent fields stay unchanged.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSyncStateUpdateInput {
    pub account_id: String,
    #[serde(default, deserialize_with = "double_option")]
    pub last_successful_sync: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub latest_game_timestamp: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub provider_cursor: Option<Option<String>>,
    #[serde(default)]
    pub initial_import_complete: Option<bool>,
    #[serde(default)]
    pub initial_limit_complete: Option<bool>,
    #[serde(default)]
    pub initial_limit_progress: Option<i64>,
    #[serde(default, deserialize_with = "double_option")]
    pub oldest_game_timestamp: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub oldest_provider_cursor: Option<Option<String>>,
    #[serde(default)]
    pub oldest_backfill_complete: Option<bool>,
    #[serde(default)]
    pub backfill_active: Option<bool>,
    #[serde(default, deserialize_with = "double_option")]
    pub backfill_target: Option<Option<i64>>,
    #[serde(default)]
    pub backfill_progress: Option<i64>,
    #[serde(default)]
    pub sync_status: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub last_error: Option<Option<String>>,
    #[serde(default)]
    pub games_imported: Option<i64>,
}

/// One game fetched from an online platform, normalised but not yet stored.
/// `pgn` is a complete PGN document (headers + movetext); the adapter builds
/// it. `owner_side` says which side the account owner played, so the game can
/// be linked to that player — the opponent is never turned into a player.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGameInput {
    pub external_game_id: String,
    pub pgn: String,
    #[serde(default)]
    pub white_name: Option<String>,
    #[serde(default)]
    pub black_name: Option<String>,
    /// "white" | "black" | null when the owner could not be placed.
    #[serde(default)]
    pub owner_side: Option<String>,
    /// Epoch seconds the game was played.
    #[serde(default)]
    pub played_at: Option<i64>,
    /// Provider-reported variant key (e.g. Lichess `variant.key`, Chess.com
    /// `rules`), when the adapter captured one. A hint only: the backend
    /// `game_metadata` variant gate combines it with the PGN headers and
    /// rejects any non-standard signal on every ingestion path.
    #[serde(default)]
    pub variant: Option<String>,
}

/// Validate a username against a platform. No account needs to exist in the
/// library yet: this is what the add form calls before creating one.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountVerifyInput {
    pub platform: String,
    pub username: String,
}

/// The provider's canonical answer to "who is this account?".
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineAccountIdentity {
    pub platform: String,
    pub username: String,
    /// Stable provider identifier (Lichess user id, Chess.com numeric player
    /// id).
    pub platform_user_id: String,
}

/// Fetch one page of an account's games for preview. No games are stored.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGamesFetchInput {
    pub account_id: String,
    /// Only games created at or after this epoch second.
    #[serde(default)]
    pub since: Option<i64>,
    /// Only games created at or before this epoch second.
    #[serde(default)]
    pub until: Option<i64>,
    /// Defaults to a small preview; the backend caps it (milestone 4 keeps
    /// the response in memory).
    #[serde(default)]
    pub max: Option<u32>,
}

/// Games fetched from a platform, converted to the import shape but not
/// stored. Milestone 5 feeds the same games to the bulk importer.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGamesPreview {
    pub account_id: String,
    pub platform: String,
    pub username: String,
    pub platform_user_id: Option<String>,
    pub since: Option<i64>,
    pub until: Option<i64>,
    pub games: Vec<OnlineGameInput>,
}

/// Start a synchronisation run (or resume one). The checkpoint decides where
/// it begins: a saved cursor continues an interrupted history import, a
/// completed account starts a couple of days before its newest game, and a
/// first run pages through the whole history. `max` is the page size, not the
/// run size; the backend defaults to 500 and caps it at 1000.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGamesSyncInput {
    pub account_id: String,
    /// Explicit lower bound (epoch seconds). Overrides the checkpoint.
    #[serde(default)]
    pub since: Option<i64>,
    /// Only games created at or before this epoch second.
    #[serde(default)]
    pub until: Option<i64>,
    /// Games per page. Defaults to 500; clamped to 1000.
    #[serde(default)]
    pub max: Option<u32>,
    /// Optional collection for the newly stored games.
    #[serde(default)]
    pub collection_id: Option<String>,
    /// Value stored in `games.source`; defaults to `<platform>:<username>`.
    #[serde(default)]
    pub source: Option<String>,
    /// `normal` (newest-game cursor) or `backfill` (oldest-game cursor).
    /// Absent means normal; player-level runs are always normal.
    #[serde(default)]
    pub mode: Option<String>,
    /// Selected only for backfill: 1,000 / 5,000 / 10,000 or `-1` = all.
    #[serde(default)]
    pub backfill_limit: Option<i64>,
}

impl OnlineGamesSyncInput {
    pub fn mode(&self) -> &str {
        self.mode.as_deref().unwrap_or(SYNC_MODE_NORMAL)
    }
}

/// Start an independent "Import older games" backfill. Its own checkpoint is
/// kept separately from the newest-game cursor, so several backfills can walk
/// further back over time without disturbing normal sync.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineBackfillInput {
    pub account_id: String,
    /// 1,000 / 5,000 / 10,000 older games, or `-1` for all remaining.
    pub limit: i64,
}

/// Outcome of a synchronisation run. `fetchedGames` counts what the adapter
/// returned (including duplicates); `import` aggregates every page. `sync` is
/// the checkpoint after the run, so `initialImportComplete` says whether the
/// whole history has been scanned.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGamesSyncReport {
    pub account_id: String,
    pub platform: String,
    pub username: String,
    pub platform_user_id: String,
    pub fetched_games: usize,
    /// Pages fetched in this run (including boundary repeats).
    pub pages: u32,
    /// True when the run continued an interrupted history import.
    pub resumed: bool,
    /// `normal` or `backfill`; lets callers distinguish the two modes.
    pub mode: String,
    /// The selected backfill limit, when this was a backfill run.
    pub backfill_limit: Option<i64>,
    pub import: OnlineImportReport,
    pub sync: OnlineSyncState,
}

/// Input for a player-level synchronisation run: every enabled account of
/// this player, one after another. Accounts of other players are never
/// touched.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePlayerSyncInput {
    pub player_id: String,
}

/// What happened to one account during a player-level run. Exactly one of
/// `report` (success) and `error` (failure) is set. A failing account does
/// not stop the others: its error is recorded here and the run continues.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePlayerSyncOutcome {
    pub account_id: String,
    pub platform: String,
    pub username: String,
    pub report: Option<OnlineGamesSyncReport>,
    pub error: Option<String>,
}

/// Outcome of a player-level run. `accounts` is ordered like the account
/// list (platform, then username) and contains only the accounts the run
/// actually visited: the player's enabled ones.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlinePlayerSyncReport {
    pub player_id: String,
    pub accounts: Vec<OnlinePlayerSyncOutcome>,
}

/// Timing and volume measurements for one retrieval run.
///
/// These are emitted with the terminal progress event so performance can be
/// compared without a separate benchmark harness. A streaming run has one
/// provider connection; an archive run has one request per archive plus the
/// archive-list request.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncMetrics {
    pub connect_ms: u64,
    pub first_game_ms: Option<u64>,
    pub download_ms: u64,
    pub parse_ms: u64,
    pub insert_ms: u64,
    pub total_ms: u64,
    /// Largest incomplete-frame buffer held by the streaming reader.
    pub peak_buffer_bytes: usize,
    pub requests: usize,
}

/// Progress event emitted while a synchronisation is running.
///
/// The event name is `online://sync` (see `ONLINE_SYNC_EVENT`). `phase` keeps
/// its original three values so existing views need no change; `stage` carries
/// the finer retrieval state (`started`, `downloading`, `receiving`,
/// `saving_batch`, `batch_completed`, `completed`, `failed`).
/// Counts are totals for the whole run.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineSyncProgressEvent {
    pub account_id: String,
    pub player_id: String,
    pub platform: String,
    pub username: String,
    pub phase: String,
    /// Current retrieval stage; see the type documentation.
    pub stage: String,
    /// 1-based page/batch number in this run; 0 before the first one.
    pub page: u32,
    pub pages: u32,
    /// Games received from the provider (including malformed records).
    pub fetched_games: usize,
    /// Games parsed and handed to the importer.
    pub processed_games: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    /// The scan reached the end of the window.
    pub finished: bool,
    /// This run continued an interrupted history import.
    pub resumed: bool,
    /// Error text for `phase = "error"`; null otherwise.
    pub message: Option<String>,
    /// Filled on the terminal event; `None` while work is in progress.
    pub metrics: Option<SyncMetrics>,
}

// ------------------------------------------------------- background tasks

/// Receipt returned when a synchronisation is accepted. The id is stable for
/// the whole lifecycle and can be polled from any view.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskReceipt {
    pub task_id: String,
    /// `account` or `player`.
    pub kind: String,
    pub account_id: Option<String>,
    pub player_id: Option<String>,
    /// `normal` or `backfill`.
    pub mode: String,
}

/// Task-owned progress. `stage` is a compact UI state; `rawStage` keeps the
/// provider/retrieval stage for diagnostics. Counts are run totals.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskProgress {
    pub stage: String,
    pub raw_stage: Option<String>,
    pub pages: u32,
    pub fetched_games: usize,
    pub processed_games: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    pub message: Option<String>,
}

/// Pollable state of one background synchronisation task.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTaskStatus {
    pub task_id: String,
    /// `account` or `player`.
    pub kind: String,
    pub account_id: Option<String>,
    pub player_id: Option<String>,
    /// `normal` or `backfill`.
    pub mode: String,
    /// `waiting`, `connecting`, `downloading`, `processing`, `saving`,
    /// `completed`, `failed` or `cancelled`.
    pub status: String,
    pub progress: SyncTaskProgress,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub finished_at: Option<i64>,
    pub error: Option<String>,
    /// Set when the account task finished successfully.
    pub report: Option<OnlineGamesSyncReport>,
    /// Set when the player task finished; contains one outcome per account.
    pub player_report: Option<OnlinePlayerSyncReport>,
    /// Child account task ids of a player task, in run order.
    pub child_task_ids: Vec<String>,
}

/// A batch of online games to store.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineGameImportInput {
    pub account_id: String,
    pub games: Vec<OnlineGameInput>,
    #[serde(default)]
    pub collection_id: Option<String>,
    /// Value stored in `games.source`; defaults to `<platform>:<username>`.
    #[serde(default)]
    pub source: Option<String>,
}

/// Outcome of an online import batch: how many games were stored, how many
/// were already known, and what failed. No player is ever created by an
/// import, so there is no `players_created` counter here.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineImportReport {
    pub total_games: usize,
    pub imported_games: usize,
    pub duplicate_games: usize,
    pub failed_games: usize,
    pub imported_ids: Vec<String>,
    pub errors: Vec<ImportFailure>,
}

/// A saved position. `tree_pgn` holds the user's annotated solution tree as
/// PGN (variations, comments, NAGs, %cal/%csl shapes); NULL means a bare
/// position with no analysis attached.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Position {
    pub id: String,
    pub name: Option<String>,
    pub fen: String,
    pub description: Option<String>,
    pub difficulty: Option<i64>,
    pub folder_id: Option<String>,
    pub tree_pgn: Option<String>,
    pub created_at: i64,
    pub modified_at: i64,
}

/// One search/browse row: the position plus the ids of its attached tags
/// (fetched in the same statement so the library never issues a query per
/// row). The order of `tag_ids` is unspecified (set semantics).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionRow {
    pub position: Position,
    pub tag_ids: Vec<String>,
}

/// A page of query results plus the total match count, so the UI can show
/// "showing X of Y" and drive incremental loading without counting twice.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionQueryResult {
    pub items: Vec<PositionRow>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

/// Server-side position search/filter/sort request. `sort` accepts
/// "name" | "created" | "modified" (default "created"), `direction`
/// accepts "asc" | "desc" (default "desc"). `tag_ids` uses match-all
/// (AND) semantics: a position must carry every listed tag.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PositionQueryInput {
    pub folder_id: Option<String>,
    pub unfiled: bool,
    pub tag_ids: Vec<String>,
    pub stm: Option<String>,
    pub search: Option<String>,
    pub sort: Option<String>,
    pub direction: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// One row of the game library browser: metadata only — never the PGN
/// text — so a page stays small no matter how long the movetext is. The
/// full game loads through `db_game_get` when the user opens it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameQueryRow {
    pub id: String,
    pub collection_id: Option<String>,
    pub collection_name: Option<String>,
    pub folder_name: Option<String>,
    pub white_id: Option<String>,
    pub black_id: Option<String>,
    pub white_name: Option<String>,
    pub black_name: Option<String>,
    /// Current canonical name of the linked player (NULL when unassigned).
    pub white_player_name: Option<String>,
    pub black_player_name: Option<String>,
    /// Username of that player's online account on this game's platform.
    pub white_account_name: Option<String>,
    pub black_account_name: Option<String>,
    pub result: String,
    pub date: Option<String>,
    pub event: Option<String>,
    pub eco: Option<String>,
    pub opening: Option<String>,
    pub source: Option<String>,
    /// Provenance of an imported game (NULL for manually added games).
    pub source_platform: Option<String>,
    pub external_game_id: Option<String>,
    pub classification: String,
    pub provider: Option<String>,
    /// Library-list summary only: raw value + first-stage base/increment.
    /// The structured stage list loads with the full game (`db_game_get`).
    pub time_control_raw: Option<String>,
    pub time_control_base_seconds: Option<i64>,
    pub time_control_increment_seconds: Option<i64>,
    pub time_control_category: Option<String>,
    pub ply_count: Option<i64>,
    /// Derived `(ply_count + 1) / 2`, computed when the row is built.
    pub move_count: Option<i64>,
    pub white_elo: Option<i64>,
    pub black_elo: Option<i64>,
    /// Primary source kind for display: `internal` (Manual), `pgn`, or
    /// `online`, resolved from `game_sources` for this game.
    pub source_kind: Option<String>,
    /// Primary source label (PGN filename or `platform:username`).
    pub source_label: Option<String>,
    /// Folder "directory", e.g. `Online/Chess.com/Team` or `OTB`.
    pub folder_path: Option<String>,
}

/// One imported PGN file and how many games currently use it as their
/// source. The Games page treats these filenames as its collections.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameSourceSummary {
    pub source: String,
    pub game_count: i64,
}

/// The exact server-side filter a library-tree node represents. The frontend
/// passes these fields straight to `db_game_query`; virtual nodes never map
/// to a fake PGN filename or collection row.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTreeFilter {
    pub source_kind: Option<String>,
    pub classification: Option<String>,
    pub provider: Option<String>,
    /// Or-group of selected first-class provider ids.
    #[serde(default)]
    pub provider_ids: Option<Vec<String>>,
    pub custom: Option<bool>,
    pub source_label: Option<String>,
    pub online_account_id: Option<String>,
    pub online_account_key: Option<String>,
    pub collection_id: Option<String>,
    pub collection_ids: Option<Vec<String>>,
}

/// Editing metadata attached to nodes that support a context menu. The UI
/// uses the stable `id`/`classification`/`platform`, never the display name,
/// so renaming a system collection or provider cannot change its behaviour.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTreeNodeMenu {
    /// `system-collection`, `provider` or `collection`.
    pub kind: String,
    pub id: String,
    pub classification: Option<String>,
    pub system: bool,
    /// Fixed platform identity for Lichess/Chess.com/OTB providers.
    pub platform: Option<String>,
}

/// One node of the virtual library tree. Children are nested, so a provider
/// owns its child collections and the classification roots own the providers.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTreeNode {
    pub key: String,
    pub label: String,
    pub node_type: String,
    pub parent_key: Option<String>,
    /// Distinct games in this node's whole subtree; games shared by
    /// several sources count once per node.
    pub game_count: i64,
    /// Games stored directly in this node (for collections: not counting
    /// descendant folders). Folder type conversion needs this to tell
    /// whether the folder itself holds games.
    pub direct_game_count: i64,
    pub filter: LibraryTreeFilter,
    /// `Some(true/false)` only for account nodes; retained games keep a
    /// disconnected node visible after account removal.
    pub connected: Option<bool>,
    /// Explicit capabilities of this logical folder. The UI must consult
    /// these instead of inferring game storage from child folders.
    pub capabilities: FolderCapabilities,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub menu: Option<LibraryTreeNodeMenu>,
    pub children: Vec<LibraryTreeNode>,
}

/// One folder edit: rename and/or capability (type) change, applied as a
/// single operation. Destinations carry the contents that a capability
/// change would otherwise strand: `games_destination_id` is the collection
/// receiving this folder's direct games when games become disallowed;
/// `subfolders_destination_id` is the collection receiving this folder's
/// subfolders when subfolders become disallowed (omitted means nothing
/// moves: subfolders stay in place, contents untouched).
#[derive(Clone, Debug, Default, PartialEq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CollectionEditInput {
    pub name: Option<String>,
    pub can_contain_games: Option<bool>,
    pub can_contain_subfolders: Option<bool>,
    pub games_destination_id: Option<String>,
    pub subfolders_destination_id: Option<String>,
}

/// The top-level library hierarchy.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTree {
    pub roots: Vec<LibraryTreeNode>,
}

/// A page of game rows plus the total match count ("showing X of Y").
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameQueryResult {
    pub items: Vec<GameQueryRow>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

/// Server-side game library search/filter/sort request. All filters are
/// combined with AND and evaluated in SQLite — the frontend never holds
/// more than one page.
///
/// - `search`: substring over the denormalized white/black names (and the
///   linked players' normalized names), case- and whitespace-tolerant.
/// - `player_id` + `color`: "white" | "black" | "either" (default) —
///   which side the selected player sat on. `color` requires `player_id`.
/// - `opponent_player_id`: with a player+color selected, the other side;
///   on its own, any game that player played in.
/// - `result`: perspective keywords "win" | "loss" | "draw" | "unknown"
///   (require `player_id`, interpreted relative to that player's color)
///   or an absolute token "1-0" | "0-1" | "1/2-1/2" | "*".
/// - `date_from` / `date_to`: inclusive bounds as "YYYY.MM.DD" (partial
///   "YYYY" / "YYYY-MM" accepted). Incomplete PGN dates are never
///   expanded — a game matches when its *possible* date range (unknown
///   parts widest) intersects the requested range.
/// - `include_undated` (default true): games with no usable date (NULL
///   or a "????.??.??" header) pass date bounds only when set; setting
///   it to false hides them entirely.
/// - `opening` / `eco`: case-insensitive substring filters over the lifted
///   `Opening` and `ECO` headers.
/// - `collection_id` / `unfiled` / `folder_id` / `top_level`: location
///   filters over the existing collection→folder model (folder matches
///   the whole subtree; top level = collections with no folder; unfiled
///   = games with no collection).
/// - `source`: exact imported PGN filename (the `games.source` column).
/// - `source_kind` / `provider` / `online_account_id` / `online_account_key`:
///   provenance filters resolved through `game_sources` by the shared SQL
///   builder, so the browser and explorer use identical semantics.
/// - `sort`: "date" | "white" | "black" | "result" (default "date"),
///   `direction`: "asc" | "desc" (default "desc"). NULL sort keys always
///   sort last; `id` breaks ties so pages never overlap.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GameQueryInput {
    pub search: Option<String>,
    pub player_id: Option<String>,
    pub color: Option<String>,
    pub opponent_player_id: Option<String>,
    pub result: Option<String>,
    pub opening: Option<String>,
    pub eco: Option<String>,
    /// Keep only games whose mainline reaches this position (canonical EPD,
    /// replayed like the opening explorer).
    pub position_fen: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub include_undated: Option<bool>,
    pub collection_id: Option<String>,
    /// Multiple explicit collections; a game matches any of them.
    #[serde(default)]
    pub collection_ids: Option<Vec<String>>,
    /// Explicit game ids, used by export of selected rows.
    #[serde(default)]
    pub game_ids: Option<Vec<String>>,
    pub unfiled: Option<bool>,
    pub folder_id: Option<String>,
    pub top_level: Option<bool>,
    pub source: Option<String>,
    /// Exact PGN source label from `game_sources.source_label`.
    pub source_label: Option<String>,
    /// Exact `game_sources.source_kind`: internal, pgn or online.
    pub source_kind: Option<String>,
    /// Primary game classification filter (`otb` / `online`).
    pub classification: Option<String>,
    /// Or-group of selected classifications from the hierarchy picker.
    #[serde(default)]
    pub classifications: Option<Vec<String>>,
    /// Online provider filter (`lichess` / `chesscom`).
    pub provider: Option<String>,
    /// Or-group of selected providers from the hierarchy picker.
    #[serde(default)]
    pub providers: Option<Vec<String>>,
    /// Or-group of selected first-class provider ids.
    #[serde(default)]
    pub provider_ids: Option<Vec<String>>,
    /// Include games without any user-collection membership (Custom).
    #[serde(default)]
    pub custom: Option<bool>,
    /// Match games whose retained source row belongs to this account.
    pub online_account_id: Option<String>,
    /// Or-group of selected account ids from the hierarchy picker.
    #[serde(default)]
    pub online_account_ids: Option<Vec<String>>,
    /// Match a disconnected account group by its `provider:username` snapshot.
    pub online_account_key: Option<String>,
    /// Or-group of disconnected account snapshots.
    #[serde(default)]
    pub online_account_keys: Option<Vec<String>>,
    /// Inclusive ply-count bounds (Stage 8 library filters). NULL ply
    /// counts never match a bound.
    pub ply_min: Option<i64>,
    pub ply_max: Option<i64>,
    /// Exact canonical time category (`bullet|blitz|rapid|classical|
    /// correspondence|untimed|unknown`); NULL categories never match.
    pub time_category: Option<String>,
    /// Per-column exact-match filters from the library filter row
    /// (Stage 8 revision): each matches the column's displayed value
    /// ignoring case and whitespace.
    #[serde(default)]
    pub column_filters: Vec<ColumnFilter>,
    /// Structured advanced conditions, AND-combined with everything else.
    #[serde(default)]
    pub advanced: Option<AdvancedFilterGroup>,
    /// Set by the folder picker when nothing is selected: matches no games.
    /// Distinct from an absent location filter, which matches every game.
    #[serde(default)]
    pub match_none: Option<bool>,
    pub sort: Option<String>,
    pub direction: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// One advanced filter condition: an allowlisted field, an operator valid
/// for that field, and an operator-dependent value (`null` when the operator
/// takes none). Validated in `db::advanced_filter`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedCondition {
    pub field: String,
    pub operator: String,
    #[serde(default)]
    pub value: Option<serde_json::Value>,
}

/// A group of advanced conditions. Only `"and"` is supported today; the
/// group shape leaves room for OR/nested groups later.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdvancedFilterGroup {
    #[serde(default)]
    pub logic: Option<String>,
    #[serde(default)]
    pub conditions: Vec<AdvancedCondition>,
}

/// One filterable field as served to the UI (`db_filter_schema`).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FilterFieldDef {
    pub id: String,
    pub label: String,
    pub data_type: String,
    pub operators: Vec<String>,
    #[serde(default)]
    pub options: Vec<String>,
    pub autocomplete: Option<String>,
}

/// One exact-match column filter value (column id as used by the library
/// table: `date|white|black|result|event|eco|opening|folder|sourceType|
/// sourceDetail|moves|whiteElo|blackElo|timeControl|category`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnFilter {
    pub column: String,
    pub value: String,
}

/// Distinct displayed values for one library column, optionally narrowed
/// by a typed suggestion search and the current library filters.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GameColumnValuesInput {
    pub column: String,
    pub search: Option<String>,
    pub query: Option<GameQueryInput>,
}

/// Scope filters for the read-only opening explorer (`db_explorer_query`).
/// Location, player, date, result, and opening/ECO filters all narrow which
/// historical games feed the aggregate; they are applied by the same SQL
/// builder as the game browser, so the two views never disagree.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExplorerQueryInput {
    pub fen: String,
    /// Explicit game ids, used when opening a selection from the library.
    #[serde(default)]
    pub game_ids: Option<Vec<String>>,
    pub collection_id: Option<String>,
    /// Multiple explicit collections; a game matches any of them.
    #[serde(default)]
    pub collection_ids: Option<Vec<String>>,
    pub unfiled: Option<bool>,
    pub folder_id: Option<String>,
    pub top_level: Option<bool>,
    pub source: Option<String>,
    pub source_label: Option<String>,
    pub source_kind: Option<String>,
    pub classification: Option<String>,
    pub classifications: Option<Vec<String>>,
    pub provider: Option<String>,
    pub providers: Option<Vec<String>>,
    pub provider_ids: Option<Vec<String>>,
    pub custom: Option<bool>,
    pub online_account_id: Option<String>,
    pub online_account_ids: Option<Vec<String>>,
    pub online_account_key: Option<String>,
    pub online_account_keys: Option<Vec<String>>,
    pub player_id: Option<String>,
    /// Substring over both sides' names (and linked player norms) when the
    /// user types a player name without picking a specific player.
    pub search: Option<String>,
    pub color: Option<String>,
    pub opponent_player_id: Option<String>,
    pub result: Option<String>,
    pub opening: Option<String>,
    pub eco: Option<String>,
    pub date_from: Option<String>,
    pub date_to: Option<String>,
    pub include_undated: Option<bool>,
    /// Explicit empty folder selection: match no games instead of all.
    pub match_none: Option<bool>,
}

impl ExplorerQueryInput {
    /// Reuse the library's single filtering implementation. Sort/pagination
    /// stay at their defaults because the explorer replays every match.
    pub fn game_query(&self) -> GameQueryInput {
        GameQueryInput {
            game_ids: self.game_ids.clone(),
            player_id: self.player_id.clone(),
            search: self.search.clone(),
            color: self.color.clone(),
            opponent_player_id: self.opponent_player_id.clone(),
            result: self.result.clone(),
            opening: self.opening.clone(),
            eco: self.eco.clone(),
            date_from: self.date_from.clone(),
            date_to: self.date_to.clone(),
            include_undated: self.include_undated,
            match_none: self.match_none,
            collection_id: self.collection_id.clone(),
            collection_ids: self.collection_ids.clone(),
            unfiled: self.unfiled,
            folder_id: self.folder_id.clone(),
            top_level: self.top_level,
            source: self.source.clone(),
            source_label: self.source_label.clone(),
            source_kind: self.source_kind.clone(),
            classification: self.classification.clone(),
            classifications: self.classifications.clone(),
            provider: self.provider.clone(),
            providers: self.providers.clone(),
            provider_ids: self.provider_ids.clone(),
            custom: self.custom,
            online_account_id: self.online_account_id.clone(),
            online_account_ids: self.online_account_ids.clone(),
            online_account_key: self.online_account_key.clone(),
            online_account_keys: self.online_account_keys.clone(),
            ..GameQueryInput::default()
        }
    }
}

/// One aggregated continuation from a position. Counts are distinct games
/// (each game contributes at most once per position, via its first
/// occurrence in the mainline). `percentage` is `games / totalGames * 100`.
/// `unknown` counts results of `*` (unfinished) and is never folded into
/// draws.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerMove {
    pub uci: String,
    pub san: String,
    /// Full FEN after this move, so the frontend can request the next level
    /// without re-implementing move legality.
    pub fen_after: String,
    pub games: i64,
    pub white_wins: i64,
    pub draws: i64,
    pub black_wins: i64,
    pub unknown: i64,
    pub percentage: f64,
}

/// Result of one explorer query. `position` is the canonical EPD key used
/// for matching (placement + side to move + castling rights + legal en
/// passant only). `total_games` counts distinct in-scope games that reached
/// the position; games that ended there add to the total but no move.
/// `skipped_games` reports malformed or unsupported-variant PGNs that were
/// excluded rather than silently miscounted.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExplorerResponse {
    pub position: String,
    pub total_games: i64,
    pub skipped_games: i64,
    pub moves: Vec<ExplorerMove>,
}

/// Per-player aggregates computed from the game records on every read —
/// never maintained counters. `unknown_games` counts results of `*`
/// (unfinished), which are deliberately *not* folded into draws or
/// losses. The date bounds only consider dates with a known year, ordered
/// lexicographically in PGN format (incomplete dates like "2024" sort
/// before "2024.01.01"; that is reported as-is, never expanded).
/// One side of one game: the name recorded in the PGN, plus the optional
/// link to a real player.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameParticipant {
    pub id: String,
    pub game_id: String,
    pub color: String,
    pub original_name: String,
    pub player_id: Option<String>,
    /// Canonical name of the linked player, for the online-account label.
    pub player_name: Option<String>,
    /// Platform the game was imported from, if any.
    pub platform: Option<String>,
    /// Username of the linked player's account on that platform.
    pub account_name: Option<String>,
    pub created_at: i64,
    pub modified_at: i64,
}

/// One normalized player name shared by several player rows.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DuplicatePlayerName {
    pub name_norm: String,
    pub players: Vec<Player>,
}

/// Result of a player merge, with the rows that moved.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerMergeResult {
    pub player: Player,
    pub participants: i64,
    pub accounts: i64,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerStatistics {
    pub total_games: i64,
    pub white_games: i64,
    pub black_games: i64,
    pub wins: i64,
    pub losses: i64,
    pub draws: i64,
    pub unknown_games: i64,
    pub first_game_date: Option<String>,
    pub last_game_date: Option<String>,
}

/// A player plus their live aggregates, for search results.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerWithStats {
    #[serde(flatten)]
    pub player: Player,
    #[serde(flatten)]
    pub stats: PlayerStatistics,
}

/// A page of player search results plus the total match count.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerQueryResult {
    pub items: Vec<PlayerWithStats>,
    pub total: i64,
    pub limit: i64,
    pub offset: i64,
}

/// Server-side player search. `search` is matched against `name_norm`
/// (trim + collapse + lowercase), so case and whitespace differences
/// never hide a match; LIKE wildcards in the input are escaped. Each
/// player row appears at most once (aggregates ride as subqueries, so
/// there is no join fan-out).
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct PlayerQueryInput {
    pub search: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

/// Folder plus the sidebar badges the library needs (direct position count
/// and subfolder count) so the UI can show hierarchy contents and decide
/// delete safety without extra round trips.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderWithCounts {
    #[serde(flatten)]
    pub folder: Folder,
    pub position_count: i64,
    pub subfolder_count: i64,
}

/// Tag plus how many positions use it (for the tag browser). Studies are
/// deliberately not counted: the library is position-centric.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagWithCount {
    #[serde(flatten)]
    pub tag: Tag,
    pub position_count: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionUpdateInput {
    pub id: String,
    #[serde(default, deserialize_with = "double_option")]
    pub name: Option<Option<String>>,
    /// Replaces the start FEN when present; never cleared (the column is NOT NULL).
    pub fen: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub difficulty: Option<Option<i64>>,
    #[serde(default, deserialize_with = "double_option")]
    pub folder_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub tree_pgn: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Study {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    #[serde(rename = "type")]
    pub study_type: String,
    pub folder_id: Option<String>,
    pub position_count: i64,
    pub created_at: i64,
    pub modified_at: i64,
}

/// One self-contained starting position inside a study. Its move tree lives
/// in `tree_pgn`; `saved_position_id` is optional provenance and never owns
/// the content (deleting the saved position only clears the link).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyPosition {
    pub id: String,
    pub study_id: String,
    pub saved_position_id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub fen: String,
    pub tree_pgn: Option<String>,
    pub sort_order: i64,
    pub created_at: i64,
    pub modified_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyWithPositions {
    #[serde(flatten)]
    pub study: Study,
    pub positions: Vec<StudyPosition>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyQueryInput {
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub unfiled: bool,
    #[serde(default)]
    pub top_level: bool,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub search: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyCreateInput {
    pub title: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub study_type: Option<String>,
    #[serde(default)]
    pub folder_id: Option<String>,
    #[serde(default)]
    pub position_name: Option<String>,
    #[serde(default)]
    pub fen: Option<String>,
    #[serde(default)]
    pub tree_pgn: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyUpdateInput {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub study_type: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub folder_id: Option<Option<String>>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyPositionCreateInput {
    pub study_id: String,
    #[serde(default)]
    pub saved_position_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub fen: Option<String>,
    #[serde(default)]
    pub tree_pgn: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyPositionUpdateInput {
    pub id: String,
    #[serde(default, deserialize_with = "double_option")]
    pub name: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub fen: Option<String>,
    #[serde(default, deserialize_with = "double_option")]
    pub tree_pgn: Option<Option<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tag {
    pub id: String,
    pub name: String,
    pub name_norm: String,
    pub created_at: i64,
    pub modified_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DbInfo {
    pub path: String,
    pub schema_version: u32,
    pub error: Option<String>,
}

// ------------------------------------------------------- analysis (M4)

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineType {
    Stockfish,
    #[serde(rename = "lc0")]
    Lc0,
    Custom,
}

impl EngineType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Stockfish => "stockfish",
            Self::Lc0 => "lc0",
            Self::Custom => "custom",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "stockfish" => Ok(Self::Stockfish),
            "lc0" => Ok(Self::Lc0),
            "custom" => Ok(Self::Custom),
            other => Err(format!("invalid engine type '{other}'")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AvailabilityStatus {
    Unknown,
    Available,
    MissingExecutable,
    MissingNetwork,
    VersionMismatch,
    ConfigurationMismatch,
    Unavailable,
}

impl AvailabilityStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Unknown => "unknown",
            Self::Available => "available",
            Self::MissingExecutable => "missing-executable",
            Self::MissingNetwork => "missing-network",
            Self::VersionMismatch => "version-mismatch",
            Self::ConfigurationMismatch => "configuration-mismatch",
            Self::Unavailable => "unavailable",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "unknown" => Ok(Self::Unknown),
            "available" => Ok(Self::Available),
            "missing-executable" => Ok(Self::MissingExecutable),
            "missing-network" => Ok(Self::MissingNetwork),
            "version-mismatch" => Ok(Self::VersionMismatch),
            "configuration-mismatch" => Ok(Self::ConfigurationMismatch),
            "unavailable" => Ok(Self::Unavailable),
            other => Err(format!("invalid availability status '{other}'")),
        }
    }
}

// --------------------------------------------- user-managed engines (M17)

/// Input for adding a user-managed external engine. The executable is only
/// referenced by path; it is never copied into Knightmare's data directory.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfigInput {
    pub display_name: String,
    pub executable_path: String,
}

/// Input for editing an engine configuration. The id is required so the
/// duplicate check can exclude the record being edited.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfigUpdate {
    pub id: String,
    pub display_name: String,
    pub executable_path: String,
}

/// Filesystem-level availability of a configured engine. A successful path
/// check does not prove the UCI handshake works; that is what the explicit
/// Test action reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineAvailabilityStatus {
    Available,
    MissingFile,
    NotExecutable,
    NotAFile,
    InvalidPath,
}

/// A user-managed engine record. `detected_*` values come from the executable's
/// UCI `id` lines and are optional: an engine that reports no version is still
/// configurable, with `version_key` = `unknown` for uniqueness.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineConfig {
    pub id: String,
    pub display_name: String,
    pub executable_path: String,
    pub detected_name: Option<String>,
    pub detected_version: Option<String>,
    pub detected_author: Option<String>,
    pub availability_status: EngineAvailabilityStatus,
    pub availability_detail: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// One saved UCI option value for a configured engine. Values are stored as
/// the exact strings the configuration window validated; schema-aware
/// validation (ranges, choices) happens at apply time against the discovered
/// options, because the database does not know the engine's current schema.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOptionValue {
    pub name: String,
    pub value: String,
}

/// Merge-upsert payload for saved option values. Names not present keep their
/// saved rows (an engine may temporarily not announce them); `reset` clears
/// every row for the engine instead.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOptionValuesInput {
    pub engine_id: String,
    #[serde(default)]
    pub values: Vec<EngineOptionValue>,
    #[serde(default)]
    pub reset: bool,
}

/// A configured engine identity. Profiles are created explicitly; nothing in
/// this model scans for or auto-registers discovered executables.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProfileInput {
    pub engine_id: String,
    pub engine_name: String,
    #[serde(default)]
    pub engine_version: Option<String>,
    pub engine_type: EngineType,
    pub executable_ref: String,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub network_identity: Option<String>,
    #[serde(default)]
    pub network_path: Option<String>,
    #[serde(default)]
    pub options: BTreeMap<String, String>,
    #[serde(default)]
    pub metadata: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProfile {
    pub id: String,
    pub engine_id: String,
    pub engine_name: String,
    pub engine_version: Option<String>,
    pub engine_type: EngineType,
    pub executable_ref: String,
    pub backend: Option<String>,
    pub network_identity: Option<String>,
    pub network_path: Option<String>,
    pub options: BTreeMap<String, String>,
    pub fingerprint: String,
    pub metadata: Value,
    pub availability_status: AvailabilityStatus,
    pub availability_detail: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineProfileMetadataInput {
    pub id: String,
    #[serde(default)]
    pub engine_name: Option<String>,
    #[serde(default)]
    pub metadata: Option<Value>,
}

/// Facts observed from the currently loaded engine. The future engine manager
/// supplies these; comparing them to the stored profile detects a binary,
/// network, or evaluation-option change without silently mutating history.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineObservation {
    #[serde(default)]
    pub engine_version: Option<String>,
    #[serde(default)]
    pub backend: Option<String>,
    #[serde(default)]
    pub network_identity: Option<String>,
    #[serde(default)]
    pub options: BTreeMap<String, String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum AnalysisStatus {
    NotStarted,
    Queued,
    Running,
    PartiallyAnalysed,
    Completed,
    Cancelled,
    Failed,
    Stale,
}

impl AnalysisStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::NotStarted => "not-started",
            Self::Queued => "queued",
            Self::Running => "running",
            Self::PartiallyAnalysed => "partially-analysed",
            Self::Completed => "completed",
            Self::Cancelled => "cancelled",
            Self::Failed => "failed",
            Self::Stale => "stale",
        }
    }

    pub fn parse(value: &str) -> Result<Self, String> {
        match value {
            "not-started" => Ok(Self::NotStarted),
            "queued" => Ok(Self::Queued),
            "running" => Ok(Self::Running),
            "partially-analysed" => Ok(Self::PartiallyAnalysed),
            "completed" => Ok(Self::Completed),
            "cancelled" => Ok(Self::Cancelled),
            "failed" => Ok(Self::Failed),
            "stale" => Ok(Self::Stale),
            other => Err(format!("invalid analysis status '{other}'")),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisPolicy {
    pub name: String,
    #[serde(default)]
    pub requested_depth: Option<u32>,
    #[serde(default)]
    pub requested_time_ms: Option<u64>,
    #[serde(default)]
    pub requested_nodes: Option<u64>,
    #[serde(default)]
    pub min_depth: Option<u32>,
}

impl AnalysisPolicy {
    #[cfg(test)]
    pub fn quick() -> Self {
        Self {
            name: "quick".into(),
            requested_depth: Some(14),
            requested_time_ms: None,
            requested_nodes: None,
            min_depth: None,
        }
    }

    #[cfg(test)]
    pub fn standard() -> Self {
        Self {
            name: "standard".into(),
            requested_depth: Some(20),
            requested_time_ms: None,
            requested_nodes: None,
            min_depth: None,
        }
    }

    #[cfg(test)]
    pub fn deep() -> Self {
        Self {
            name: "deep".into(),
            requested_depth: Some(26),
            requested_time_ms: None,
            requested_nodes: None,
            min_depth: None,
        }
    }

    pub fn validate(&self) -> Result<(), String> {
        let name = self.name.trim();
        if !matches!(name, "quick" | "standard" | "deep" | "custom") {
            return Err(format!(
                "invalid analysis policy '{}' (expected quick, standard, deep, or custom)",
                self.name
            ));
        }
        if self.requested_depth == Some(0) {
            return Err("requested depth must be greater than zero".into());
        }
        if self.requested_time_ms == Some(0) {
            return Err("requested time must be greater than zero".into());
        }
        if self.requested_nodes == Some(0) {
            return Err("requested nodes must be greater than zero".into());
        }
        if self.min_depth == Some(0) {
            return Err("minimum depth must be greater than zero".into());
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisDatasetInput {
    pub game_id: String,
    pub engine_profile_id: String,
    pub policy: AnalysisPolicy,
    #[serde(default)]
    pub label: Option<String>,
    /// Explicitly request a second dataset with the same game/profile/policy.
    /// Normal creation is idempotent and never overwrites existing analysis.
    #[serde(default)]
    pub force_new: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisDataset {
    pub id: String,
    pub game_id: String,
    pub engine_profile_id: String,
    pub label: Option<String>,
    pub policy: AnalysisPolicy,
    pub configuration_key: String,
    pub status: AnalysisStatus,
    pub created_at: i64,
    pub updated_at: i64,
    pub completed_at: Option<i64>,
    /// Occurrence-based analyses belong to a main-line revision. Legacy
    /// position-keyed datasets keep this NULL.
    pub game_revision_id: Option<String>,
    /// `legacy` for the old position-keyed tables, `occurrence` for the new
    /// per-ply architecture. The two are never merged.
    pub identity_model: String,
}

/// One exact game main-line revision: starting position plus ordered UCI moves.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameRevision {
    pub id: String,
    pub game_id: String,
    pub revision_key: String,
    pub start_fen: String,
    pub moves: Vec<String>,
    pub created_at: i64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameRevisionInput {
    pub start_fen: String,
    pub moves: Vec<String>,
}

/// One evaluation snapshot for one main-line occurrence.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceCheckpointInput {
    pub ply: u32,
    pub fen: String,
    pub position_key: String,
    #[serde(default)]
    pub cp: Option<i32>,
    #[serde(default)]
    pub mate: Option<i32>,
    pub depth: u32,
    #[serde(default)]
    pub sel_depth: Option<u32>,
    #[serde(default)]
    pub nodes: Option<u64>,
    #[serde(default)]
    pub time_ms: Option<u64>,
    #[serde(default)]
    pub multipv: Option<u32>,
    #[serde(default)]
    pub bestmove: Option<String>,
    #[serde(default)]
    pub pv: Vec<String>,
    /// False for an interrupted/partial working result. Completed results are
    /// eligible for acceptance; interrupted results are stored but not chosen.
    #[serde(default)]
    pub search_completed: bool,
}

/// A new, independently selectable analysis created by an explicit save.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewGameAnalysisInput {
    pub engine_profile_id: String,
    #[serde(default)]
    pub label: Option<String>,
    pub policy: AnalysisPolicy,
    #[serde(default)]
    pub checkpoints: Vec<OccurrenceCheckpointInput>,
}

/// Explicit save payload: the game metadata/PGN, its current revision, and the
/// working analyses to commit. Omit `game_id` to create a new game.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameAnalysisSaveInput {
    #[serde(default)]
    pub game_id: Option<String>,
    pub game: GameInput,
    /// Board orientation of the manual save (`white`/`black`). Absent leaves
    /// a stored orientation untouched; imports never set it.
    #[serde(default)]
    pub orientation: Option<String>,
    #[serde(default)]
    pub provider_id: Option<String>,
    #[serde(default)]
    pub classification: Option<String>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub collection_ids: Option<Vec<String>>,
    pub revision: GameRevisionInput,
    #[serde(default)]
    pub analyses: Vec<NewGameAnalysisInput>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameAnalysisSaveResult {
    pub game: Game,
    pub revision: GameRevision,
    pub analyses: Vec<AnalysisDataset>,
    /// Number of checkpoints copied from an unchanged prefix of an earlier
    /// compatible revision during this save.
    pub reused_checkpoints: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceEvaluationCheckpoint {
    pub id: String,
    pub analysis_id: String,
    pub position_id: String,
    pub game_id: String,
    pub engine_profile_id: String,
    pub ply: u32,
    pub fen: String,
    pub position_key: String,
    pub cp: Option<i32>,
    pub mate: Option<i32>,
    pub perspective: String,
    pub depth: u32,
    pub sel_depth: Option<u32>,
    pub nodes: Option<u64>,
    pub time_ms: Option<u64>,
    pub multipv: u32,
    pub bestmove: Option<String>,
    pub pv: Vec<String>,
    pub search_completed: bool,
    pub acceptance: String,
    pub acceptance_reason: Option<String>,
    pub reused_from_checkpoint_id: Option<String>,
    pub is_latest: bool,
    pub is_accepted: bool,
    pub created_at: i64,
}

/// One selected analysis. Legacy datasets return their old position-keyed
/// rows in `legacy_checkpoints` and leave `checkpoints` empty, so callers can
/// never mistake a position key for a ply.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectedGameAnalysis {
    pub analysis: AnalysisDataset,
    pub revision: Option<GameRevision>,
    pub checkpoints: Vec<OccurrenceEvaluationCheckpoint>,
    pub legacy_checkpoints: Vec<EvaluationCheckpoint>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GameAnalysesBundle {
    pub game: Game,
    pub revisions: Vec<GameRevision>,
    pub analyses: Vec<AnalysisDataset>,
}

/// Scope for the statistics bulk loader: one player's games (optionally one
/// colour only), with the stored-engine selection controls. `None` profile
/// selection means automatic selection over every eligible profile except the
/// explicitly excluded ones. Occurrence analyses only — legacy datasets are
/// never merged in (see `db::statistics`).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerEvaluationGamesInput {
    pub player_id: String,
    #[serde(default)]
    pub color: Option<String>,
    #[serde(default)]
    pub engine_profile_id: Option<String>,
    #[serde(default)]
    pub excluded_engine_profile_ids: Option<Vec<String>>,
    /// Restrict games to one folder (collection) and its descendants.
    #[serde(default)]
    pub collection_id: Option<String>,
    /// Hierarchy picker location filters, mirroring `GameQueryInput`.
    #[serde(default)]
    pub classifications: Option<Vec<String>>,
    #[serde(default)]
    pub providers: Option<Vec<String>>,
    #[serde(default)]
    pub provider_ids: Option<Vec<String>>,
    #[serde(default)]
    pub collection_ids: Option<Vec<String>>,
    #[serde(default)]
    pub custom: Option<bool>,
    #[serde(default)]
    pub online_account_ids: Option<Vec<String>>,
    #[serde(default)]
    pub online_account_keys: Option<Vec<String>>,
    /// Empty folder picker selection: match no games at all.
    #[serde(default)]
    pub match_none: Option<bool>,
    /// Inclusive date-range bounds in the library's bound formats
    /// (`YYYY`, `YYYY.MM`, `YYYY-MM-DD`…), with the same partial-date
    /// range-intersection semantics as the game library. Absent = no bound.
    #[serde(default)]
    pub date_from: Option<String>,
    #[serde(default)]
    pub date_to: Option<String>,
    /// Whether undated games survive an active date range. `None` means
    /// exclusion when a range is active (the statistics default) and is
    /// irrelevant when no range is active.
    #[serde(default)]
    pub include_undated: Option<bool>,
}

/// One qualifying checkpoint for statistics: the same eligibility the derived
/// single-game analysis uses (`is_latest` + `is_accepted` + completed search).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatisticsCheckpoint {
    pub ply: i64,
    pub position_key: String,
    pub fen: String,
    pub cp: Option<i32>,
    pub mate: Option<i32>,
    pub depth: i32,
}

/// One game in statistics scope with its replayed mainline, the single
/// selected occurrence analysis (if any), its qualifying checkpoints and
/// selection provenance. `start_fen`/`moves` come from replaying the stored
/// PGN and are `None`/empty when the PGN cannot be replayed; `revision_id`
/// is set only when a stored revision matches that replay exactly.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerGameEvaluation {
    pub game_id: String,
    pub color: String,
    pub result: String,
    pub date: Option<String>,
    /// Recorded ratings; `None` means not recorded, never an inferred value.
    pub white_elo: Option<i64>,
    pub black_elo: Option<i64>,
    pub start_fen: Option<String>,
    pub moves: Vec<String>,
    pub revision_id: Option<String>,
    pub selected_analysis_id: Option<String>,
    pub engine_profile_id: Option<String>,
    pub engine_name: Option<String>,
    pub engine_version: Option<String>,
    pub evaluated_plies: i64,
    pub average_depth: f64,
    pub candidate_count: i64,
    /// A legacy (position-keyed) dataset exists for this game. Reported for
    /// coverage transparency only; legacy evaluations are never selected.
    pub has_legacy_analysis: bool,
    /// Any occurrence dataset exists for this game (matched or not). Lets
    /// coverage distinguish revision-mismatch exclusions from games that
    /// were simply never analysed.
    pub has_occurrence_analysis: bool,
    pub checkpoints: Vec<StatisticsCheckpoint>,
}

/// One engine profile with at least one eligible candidate dataset in the
/// loaded scope (used to populate the statistics engine selector).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvailableEngineProfile {
    pub engine_profile_id: String,
    pub engine_name: String,
    pub engine_version: Option<String>,
}

/// Result of the statistics bulk load: the scoped games plus the scope-level
/// facts the date/engine filters removed, for coverage reporting.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerEvaluationGamesResult {
    pub games: Vec<PlayerGameEvaluation>,
    /// Player games (same colour scope) before date filtering was applied.
    pub total_games_before_date_filter: i64,
    /// Distinct profiles offering an eligible candidate in this scope,
    /// sorted by name, version and id.
    pub available_engine_profiles: Vec<AvailableEngineProfile>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReusablePrefixInput {
    pub game_id: String,
    pub engine_profile_id: String,
    pub start_fen: String,
    pub moves: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReusableAnalysisPrefix {
    pub source_analysis_id: Option<String>,
    pub source_revision_id: Option<String>,
    pub common_prefix_moves: usize,
    pub checkpoints: Vec<OccurrenceEvaluationCheckpoint>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnalysisDatasetStatusInput {
    pub id: String,
    pub status: AnalysisStatus,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluationCheckpointInput {
    pub analysis_id: String,
    pub position_key: String,
    pub fen: String,
    #[serde(default)]
    pub cp: Option<i32>,
    #[serde(default)]
    pub mate: Option<i32>,
    pub depth: u32,
    #[serde(default)]
    pub sel_depth: Option<u32>,
    #[serde(default)]
    pub nodes: Option<u64>,
    #[serde(default)]
    pub time_ms: Option<u64>,
    #[serde(default)]
    pub multipv: Option<u32>,
    #[serde(default)]
    pub pv: Vec<String>,
    /// False for cancelled, interrupted, or otherwise incomplete searches.
    #[serde(default)]
    pub search_completed: bool,
    /// Optional explicit acceptance override. `None` uses policy sufficiency.
    #[serde(default)]
    pub accept: Option<bool>,
}

/// One completed-search checkpoint. Scores are always White POV, matching the
/// existing analysis data model; the perspective column records that contract.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EvaluationCheckpoint {
    pub id: String,
    pub analysis_id: String,
    pub evaluation_id: String,
    pub game_id: String,
    pub engine_profile_id: String,
    pub position_key: String,
    pub cp: Option<i32>,
    pub mate: Option<i32>,
    pub perspective: String,
    pub depth: u32,
    pub sel_depth: Option<u32>,
    pub nodes: Option<u64>,
    pub time_ms: Option<u64>,
    pub multipv: u32,
    pub pv: Vec<String>,
    pub search_completed: bool,
    pub acceptance: String,
    pub acceptance_reason: Option<String>,
    pub is_latest: bool,
    pub is_accepted: bool,
    pub created_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionStub {
    pub position_key: String,
    pub fen: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PositionEvaluationSummary {
    pub analysis_id: String,
    pub position_key: String,
    pub fen: String,
    pub latest_checkpoint_id: Option<String>,
    pub accepted_checkpoint_id: Option<String>,
    pub latest_depth: Option<u32>,
    pub accepted_depth: Option<u32>,
    /// Policy detail: missing, below-target, or sufficient.
    pub state: String,
    /// Milestone 3 state reused for evaluation completeness.
    pub status: String,
}

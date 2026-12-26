// User-managed external UCI engines.
//
// A record is a display name plus an absolute executable path. The executable
// is never copied, bundled, or stored in the database. Identification is read
// from the engine's UCI `id` lines when possible; a failed handshake is not a
// reason to lose the user's configuration, so the record is still stored with
// an explicit `unknown` version key.
//
// Uniqueness is intentional and backend-enforced: normalized display name +
// normalized version. The same engine may be configured at two versions, and
// two display names may point at the same executable, but the same name and
// version cannot be added twice.

use std::fs;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};

use super::now_ms;
use super::types::{
    EngineAvailabilityStatus, EngineConfig, EngineConfigInput, EngineConfigUpdate,
    EngineOptionValue, EngineOptionValuesInput,
};

pub const UNKNOWN_VERSION_KEY: &str = "unknown";

const ENGINE_SELECT: &str = "SELECT id, display_name, executable_path, detected_name,
  detected_version, detected_author, created_at, updated_at FROM engines";

fn normalize_name(value: &str) -> String {
    value
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_lowercase()
}

fn validated_name(value: &str) -> Result<String, String> {
    let name = value.trim();
    if name.is_empty() {
        return Err("engine name is required".into());
    }
    if name.chars().any(char::is_control) {
        return Err("engine name must not contain control characters".into());
    }
    Ok(name.to_string())
}

/// Normalize a detected version for comparison. Whitespace is collapsed,
/// comparison is case-insensitive, and a leading `v` before a digit is
/// dropped (`v0.31.1` and `0.31.1` are the same version). A missing or empty
/// version maps to the explicit `unknown` key, never to an invented number.
pub fn version_key(value: Option<&str>) -> String {
    let Some(value) = value else {
        return UNKNOWN_VERSION_KEY.to_string();
    };
    let mut normalized = value.trim().to_lowercase();
    if let Some(rest) = normalized.strip_prefix('v') {
        if rest.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            normalized = rest.to_string();
        }
    }
    let normalized = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.is_empty() {
        UNKNOWN_VERSION_KEY.to_string()
    } else {
        normalized
    }
}

fn version_label(version: Option<&str>) -> String {
    version
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(UNKNOWN_VERSION_KEY)
        .to_string()
}

fn validate_path(raw: &str) -> Result<String, String> {
    crate::engine::validate_engine_path(raw).map(|path| path.display().to_string())
}

fn probe_metadata(path: &str) -> (Option<String>, Option<String>, Option<String>) {
    // Identification is best-effort. A failed handshake leaves the metadata
    // empty and the version key `unknown`; the explicit Test action is where
    // the user sees why it failed.
    match crate::engine::probe_engine(path) {
        Ok(probe) => (probe.name, probe.version, probe.author),
        Err(_) => (None, None, None),
    }
}

fn availability(path: &str) -> (EngineAvailabilityStatus, Option<String>) {
    let path_ref = Path::new(path);
    if !path_ref.is_absolute() {
        return (
            EngineAvailabilityStatus::InvalidPath,
            Some(crate::engine::absolute_path_error(path)),
        );
    }
    let metadata = match fs::metadata(path_ref) {
        Ok(metadata) => metadata,
        Err(_) => {
            return (
                EngineAvailabilityStatus::MissingFile,
                Some(format!("engine file not found: {path}")),
            )
        }
    };
    if !metadata.is_file() {
        return (
            EngineAvailabilityStatus::NotAFile,
            Some(format!("engine path is not a file: {path}")),
        );
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return (
                EngineAvailabilityStatus::NotExecutable,
                Some(format!("engine file is not executable: {path}")),
            );
        }
    }
    (EngineAvailabilityStatus::Available, None)
}

fn row_to_base(row: &rusqlite::Row<'_>) -> rusqlite::Result<EngineConfig> {
    Ok(EngineConfig {
        id: row.get(0)?,
        display_name: row.get(1)?,
        executable_path: row.get(2)?,
        detected_name: row.get(3)?,
        detected_version: row.get(4)?,
        detected_author: row.get(5)?,
        availability_status: EngineAvailabilityStatus::Available,
        availability_detail: None,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

fn with_availability(mut engine: EngineConfig) -> EngineConfig {
    let (status, detail) = availability(&engine.executable_path);
    engine.availability_status = status;
    engine.availability_detail = detail;
    engine
}

fn get_raw(conn: &Connection, id: &str) -> Result<EngineConfig, String> {
    conn.query_row(
        &format!("{ENGINE_SELECT} WHERE id = ?1"),
        params![id],
        row_to_base,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("engine not found: {id}"))
}

fn ensure_unique(
    conn: &Connection,
    name_norm: &str,
    version_key: &str,
    display_name: &str,
    version: Option<&str>,
    exclude_id: Option<&str>,
) -> Result<(), String> {
    let existing: Option<String> = conn
        .query_row(
            "SELECT id FROM engines
             WHERE name_norm = ?1 AND version_key = ?2
               AND (?3 IS NULL OR id != ?3)
             LIMIT 1",
            params![name_norm, version_key, exclude_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if existing.is_some() {
        return Err(format!(
            "an engine with the name '{}' and version '{}' already exists",
            display_name,
            version_label(version)
        ));
    }
    Ok(())
}

fn unique_error(error: rusqlite::Error, display_name: &str, version: Option<&str>) -> String {
    let text = error.to_string();
    if text.contains("UNIQUE constraint failed: engines.name_norm") {
        format!(
            "an engine with the name '{}' and version '{}' already exists",
            display_name,
            version_label(version)
        )
    } else {
        text
    }
}

pub fn list(conn: &Connection) -> Result<Vec<EngineConfig>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{ENGINE_SELECT} ORDER BY display_name COLLATE NOCASE, version_key, created_at, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_base).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map(|engines| engines.into_iter().map(with_availability).collect())
        .map_err(|e| e.to_string())
}

pub fn get(conn: &Connection, id: &str) -> Result<EngineConfig, String> {
    get_raw(conn, id).map(with_availability)
}

pub fn create(conn: &Connection, input: &EngineConfigInput) -> Result<EngineConfig, String> {
    let display_name = validated_name(&input.display_name)?;
    let name_norm = normalize_name(&display_name);
    let executable_path = validate_path(&input.executable_path)?;
    let (detected_name, detected_version, detected_author) = probe_metadata(&executable_path);
    let key = version_key(detected_version.as_deref());
    ensure_unique(
        conn,
        &name_norm,
        &key,
        &display_name,
        detected_version.as_deref(),
        None,
    )?;
    let now = now_ms();
    let engine = conn
        .query_row(
            "INSERT INTO engines
               (display_name, name_norm, executable_path, detected_name,
                detected_version, detected_author, version_key, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
             RETURNING id, display_name, executable_path, detected_name,
                       detected_version, detected_author, created_at, updated_at",
            params![
                display_name,
                name_norm,
                executable_path,
                detected_name,
                detected_version,
                detected_author,
                key,
                now,
            ],
            row_to_base,
        )
        .map_err(|e| unique_error(e, &input.display_name, detected_version.as_deref()))?;
    Ok(with_availability(engine))
}

pub fn update(conn: &Connection, input: &EngineConfigUpdate) -> Result<EngineConfig, String> {
    let current = get_raw(conn, &input.id)?;
    let display_name = validated_name(&input.display_name)?;
    let name_norm = normalize_name(&display_name);
    let executable_path = validate_path(&input.executable_path)?;

    let (detected_name, detected_version, detected_author) =
        if executable_path == current.executable_path {
            (
                current.detected_name,
                current.detected_version,
                current.detected_author,
            )
        } else {
            // A changed executable invalidates the old identification. Re-run the
            // handshake and clear stale values if it fails.
            probe_metadata(&executable_path)
        };
    let key = version_key(detected_version.as_deref());
    ensure_unique(
        conn,
        &name_norm,
        &key,
        &display_name,
        detected_version.as_deref(),
        Some(&input.id),
    )?;
    conn.execute(
        "UPDATE engines SET
           display_name = ?2, name_norm = ?3, executable_path = ?4,
           detected_name = ?5, detected_version = ?6, detected_author = ?7,
           version_key = ?8, updated_at = ?9
         WHERE id = ?1",
        params![
            input.id,
            display_name,
            name_norm,
            executable_path,
            detected_name,
            detected_version,
            detected_author,
            key,
            now_ms(),
        ],
    )
    .map_err(|e| unique_error(e, &input.display_name, detected_version.as_deref()))?;
    get(conn, &input.id)
}

/// Remove a configuration. The executable is never touched.
/// Engine profiles of configured engines carry this prefix on their
/// `engine_id` (the frontend's engine namespace).
const CONFIGURED_PROFILE_PREFIX: &str = "configured:";

/// Remove a configured engine. Its saved analyses go with it: once the engine
/// is gone they can never be selected again, and keeping them would only leave
/// orphaned datasets behind. Other engines' analyses are untouched.
pub fn delete(conn: &Connection, id: &str) -> Result<(), String> {
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start engine delete: {e}"))?;
    tx.execute(
        "DELETE FROM analysis_datasets
          WHERE engine_profile_id IN
                (SELECT id FROM engine_profiles WHERE engine_id = ?1)",
        params![format!("{CONFIGURED_PROFILE_PREFIX}{id}")],
    )
    .map_err(|e| e.to_string())?;
    // Saved option values go with the engine (the FK cascade would also take
    // them; deleting explicitly keeps this true even on connections where
    // foreign-key enforcement is off, e.g. in tests).
    tx.execute(
        "DELETE FROM engine_option_values WHERE engine_id = ?1",
        params![id],
    )
    .map_err(|e| e.to_string())?;
    let changed = tx
        .execute("DELETE FROM engines WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err(format!("engine not found: {id}"));
    }
    tx.commit()
        .map_err(|e| format!("cannot commit engine delete: {e}"))?;
    Ok(())
}

pub fn check(conn: &Connection, id: &str) -> Result<EngineConfig, String> {
    get(conn, id)
}

// ------------------------------------------------- saved UCI option values
//
// Explicit user preferences per configured engine, keyed by option name as
// the engine announced it. Only shape is validated here (names/values that
// could inject UCI lines are rejected); range/choice validation belongs to
// the apply path, which knows the discovered schema.

const MAX_OPTION_VALUES: usize = 512;
const MAX_OPTION_VALUE_LEN: usize = 4096;

fn validated_option_values(
    values: &[EngineOptionValue],
) -> Result<std::collections::BTreeMap<String, String>, String> {
    if values.len() > MAX_OPTION_VALUES {
        return Err(format!(
            "too many engine option values (max {MAX_OPTION_VALUES})"
        ));
    }
    let mut out = std::collections::BTreeMap::new();
    for entry in values {
        let name = entry.name.trim();
        if name.is_empty() {
            return Err("engine option name is required".into());
        }
        if name.chars().any(char::is_control) {
            return Err("engine option name must not contain control characters".into());
        }
        if entry.value.chars().any(char::is_control) {
            return Err("engine option value must not contain control characters".into());
        }
        if entry.value.len() > MAX_OPTION_VALUE_LEN {
            return Err("engine option value is too long".into());
        }
        out.insert(name.to_string(), entry.value.clone());
    }
    Ok(out)
}

fn option_values_query(
    conn: &Connection,
    engine_id: &str,
) -> Result<Vec<EngineOptionValue>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT option_name, value FROM engine_option_values
              WHERE engine_id = ?1 ORDER BY option_name",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![engine_id], |row| {
            Ok(EngineOptionValue {
                name: row.get(0)?,
                value: row.get(1)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// Every saved option value for a configured engine, including ones for
/// options the engine does not currently announce.
pub fn option_values(
    conn: &Connection,
    engine_id: &str,
) -> Result<Vec<EngineOptionValue>, String> {
    get_raw(conn, engine_id)?;
    option_values_query(conn, engine_id)
}

/// Merge-upsert saved option values, or clear them all when `reset` is set.
/// Returns the full saved set afterwards.
pub fn set_option_values(
    conn: &Connection,
    input: &EngineOptionValuesInput,
) -> Result<Vec<EngineOptionValue>, String> {
    get_raw(conn, &input.engine_id)?;
    let validated = validated_option_values(&input.values)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("cannot start engine options save: {e}"))?;
    if input.reset {
        tx.execute(
            "DELETE FROM engine_option_values WHERE engine_id = ?1",
            params![input.engine_id],
        )
        .map_err(|e| e.to_string())?;
    }
    let now = now_ms();
    for (name, value) in &validated {
        tx.execute(
            "INSERT INTO engine_option_values
               (engine_id, option_name, value, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?4)
             ON CONFLICT(engine_id, option_name)
             DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            params![input.engine_id, name, value, now],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit()
        .map_err(|e| format!("cannot commit engine options save: {e}"))?;
    option_values_query(conn, &input.engine_id)
}

/// Clear every saved option value for a configured engine.
pub fn reset_option_values(
    conn: &Connection,
    engine_id: &str,
) -> Result<Vec<EngineOptionValue>, String> {
    set_option_values(
        conn,
        &EngineOptionValuesInput {
            engine_id: engine_id.to_string(),
            values: Vec::new(),
            reset: true,
        },
    )
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use crate::db::{migrate, open_test_db};
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(tag: &str) -> PathBuf {
        let id = NEXT.fetch_add(1, Ordering::SeqCst);
        let dir = std::env::temp_dir().join(format!(
            "knightmare-engine-test-{}-{tag}-{id}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("temp dir");
        dir
    }

    /// A tiny UCI engine: enough of the protocol for probe/create tests.
    fn fake_engine(dir: &Path, tag: &str, id_name: Option<&str>, version: Option<&str>) -> String {
        let path = dir.join(format!("engine-{tag}"));
        let name_line = match (id_name, version) {
            (Some(name), Some(version)) => format!("echo 'id name {name} {version}'"),
            (Some(name), None) => format!("echo 'id name {name}'"),
            (None, _) => String::new(),
        };
        let script = format!(
            "#!/bin/sh\n\
             while IFS= read -r line; do\n\
               case \"$line\" in\n\
                 uci)\n\
                   {name_line}\n\
                   echo 'id author Test Author'\n\
                   echo 'uciok'\n\
                   ;;\n\
                 isready) echo 'readyok' ;;\n\
                 quit) exit 0 ;;\n\
               esac\n\
             done\n"
        );
        std::fs::write(&path, script).expect("write fake engine");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod fake engine");
        path.display().to_string()
    }

    fn failing_engine(dir: &Path, tag: &str) -> String {
        let path = dir.join(format!("failing-{tag}"));
        std::fs::write(&path, "#!/bin/sh\nexit 1\n").expect("write failing engine");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
            .expect("chmod failing engine");
        path.display().to_string()
    }

    fn input(name: &str, path: &str) -> EngineConfigInput {
        EngineConfigInput {
            display_name: name.into(),
            executable_path: path.into(),
        }
    }

    #[test]
    fn create_validates_name_and_executable() {
        let conn = open_test_db();
        let dir = temp_dir("validate");
        let engine = fake_engine(&dir, "ok", Some("TestFish"), Some("1.2"));
        assert!(create(&conn, &input("", &engine))
            .unwrap_err()
            .contains("name"));
        assert!(create(&conn, &input("Test", ""))
            .unwrap_err()
            .contains("required"));
        assert!(create(&conn, &input("Test", "/definitely/missing/engine"))
            .unwrap_err()
            .contains("not found"));
        let plain = dir.join("plain.txt");
        std::fs::write(&plain, "not executable").unwrap();
        assert!(create(&conn, &input("Test", &plain.display().to_string()))
            .unwrap_err()
            .contains("not executable"));
    }

    #[test]
    fn duplicate_name_and_version_is_rejected_case_and_space_insensitively() {
        let conn = open_test_db();
        let dir = temp_dir("duplicate");
        let a = fake_engine(&dir, "a", Some("TestFish"), Some("1.2"));
        let b = fake_engine(&dir, "b", Some("TestFish"), Some("1.2"));
        create(&conn, &input("  TestFish  ", &a)).unwrap();
        let error = create(&conn, &input("testfish", &b)).unwrap_err();
        assert!(error.contains("already exists"), "{error}");
        assert!(error.contains("TestFish") || error.contains("testfish"));
    }

    #[test]
    fn same_name_with_different_version_and_different_names_are_allowed() {
        let conn = open_test_db();
        let dir = temp_dir("versions");
        let v12 = fake_engine(&dir, "v12", Some("TestFish"), Some("1.2"));
        let v13 = fake_engine(&dir, "v13", Some("TestFish"), Some("1.3"));
        create(&conn, &input("TestFish", &v12)).unwrap();
        create(&conn, &input("TestFish", &v13)).unwrap();

        let other = fake_engine(&dir, "other", Some("OtherFish"), Some("1.2"));
        create(&conn, &input("OtherFish", &other)).unwrap();
        assert_eq!(list(&conn).unwrap().len(), 3);
    }

    #[test]
    fn unknown_version_uses_one_consistent_key() {
        let conn = open_test_db();
        let dir = temp_dir("unknown");
        let a = fake_engine(&dir, "a", Some("Mystery"), None);
        let b = fake_engine(&dir, "b", Some("Mystery"), None);
        let first = create(&conn, &input("Mystery", &a)).unwrap();
        assert_eq!(first.detected_version, None);
        assert_eq!(version_key(None), UNKNOWN_VERSION_KEY);
        assert!(create(&conn, &input("mystery", &b))
            .unwrap_err()
            .contains("unknown"));

        // Same name with a real version is a different engine configuration.
        let versioned = fake_engine(&dir, "versioned", Some("Mystery"), Some("2.0"));
        create(&conn, &input("Mystery", &versioned)).unwrap();
    }

    #[test]
    fn editing_does_not_conflict_with_itself_and_reruns_identification() {
        let conn = open_test_db();
        let dir = temp_dir("edit");
        let v12 = fake_engine(&dir, "v12", Some("TestFish"), Some("1.2"));
        let v13 = fake_engine(&dir, "v13", Some("TestFish"), Some("1.3"));
        let created = create(&conn, &input("TestFish", &v12)).unwrap();
        let same = update(
            &conn,
            &EngineConfigUpdate {
                id: created.id.clone(),
                display_name: "  TestFish  ".into(),
                executable_path: v12.clone(),
            },
        )
        .unwrap();
        assert_eq!(same.id, created.id);
        assert_eq!(same.detected_version.as_deref(), Some("1.2"));

        let changed = update(
            &conn,
            &EngineConfigUpdate {
                id: created.id.clone(),
                display_name: "TestFish".into(),
                executable_path: v13,
            },
        )
        .unwrap();
        assert_eq!(changed.detected_version.as_deref(), Some("1.3"));
    }

    #[test]
    fn failed_handshake_is_still_configurable_with_unknown_version() {
        let conn = open_test_db();
        let dir = temp_dir("failed");
        let failing = failing_engine(&dir, "a");
        let created = create(&conn, &input("Broken", &failing)).unwrap();
        assert_eq!(created.detected_name, None);
        assert_eq!(created.detected_version, None);
        assert_eq!(
            created.availability_status,
            EngineAvailabilityStatus::Available
        );
        assert!(create(&conn, &input("Broken", &failing))
            .unwrap_err()
            .contains("unknown"));
    }

    #[test]
    fn removing_an_engine_removes_only_its_own_analyses() {
        let conn = open_test_db();
        let dir = temp_dir("remove-analyses");
        let gone = create(
            &conn,
            &input("Gone", &fake_engine(&dir, "gone", Some("GoneFish"), Some("1"))),
        )
        .unwrap();
        let kept = create(
            &conn,
            &input("Kept", &fake_engine(&dir, "kept", Some("KeptFish"), Some("1"))),
        )
        .unwrap();
        let profile = |engine_id: &str, tag: &str, fp: u8| -> String {
            conn.query_row(
                "INSERT INTO engine_profiles
                   (id, engine_id, engine_name, engine_version, engine_type,
                    executable_ref, options_json, fingerprint, metadata_json,
                    availability_status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, '1', 'stockfish', '/tmp/x', '{}', ?4, '{}',
                         'available', 1, 1)
                 RETURNING id",
                params![format!("ep_{tag}"), engine_id, tag, format!("{fp:02x}").repeat(32)],
                |row| row.get(0),
            )
            .unwrap()
        };
        let gone_profile = profile(&format!("configured:{}", gone.id), "gone", 1);
        let kept_profile = profile(&format!("configured:{}", kept.id), "kept", 2);
        let game = crate::db::collections::create_game(
            &conn,
            None,
            &crate::db::types::GameInput {
                white_id: None,
                black_id: None,
                white_name: None,
                black_name: None,
                white_elo: None,
                black_elo: None,
                result: None,
                date: None,
                event: None,
                site: None,
                round: None,
                comments: None,
                pgn: "[Event \"x\"]\n\n*".into(),
            },
        )
        .unwrap();
        let dataset = |profile_id: &str, tag: &str| {
            conn.execute(
                "INSERT INTO analysis_datasets
                   (id, game_id, engine_profile_id, policy_name, policy_json,
                    configuration_key, dedupe_key, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'custom', '{}', ?1, ?1, 1, 1)",
                params![format!("ad_{tag}"), game.id, profile_id],
            )
            .unwrap();
        };
        dataset(&gone_profile, "gone");
        dataset(&kept_profile, "kept");

        delete(&conn, &gone.id).unwrap();

        let remaining: Vec<String> = {
            let mut stmt = conn
                .prepare("SELECT id FROM analysis_datasets ORDER BY id")
                .unwrap();
            stmt.query_map([], |row| row.get(0))
                .unwrap()
                .collect::<Result<_, _>>()
                .unwrap()
        };
        assert_eq!(remaining, vec!["ad_kept"], "only the removed engine's analysis goes");
    }

    #[test]
    fn remove_never_deletes_the_executable() {
        let conn = open_test_db();
        let dir = temp_dir("remove");
        let engine = fake_engine(&dir, "a", Some("TestFish"), Some("1.2"));
        let created = create(&conn, &input("TestFish", &engine)).unwrap();
        delete(&conn, &created.id).unwrap();
        assert!(
            Path::new(&engine).exists(),
            "engine executable must survive"
        );
        assert!(get(&conn, &created.id).is_err());
    }

    #[test]
    fn configurations_persist_across_reopen() {
        let dir = temp_dir("persist");
        let db_path = dir.join("chess.db");
        let engine = fake_engine(&dir, "a", Some("TestFish"), Some("1.2"));
        {
            let conn = Connection::open(&db_path).unwrap();
            migrate::run_app_migrations(&conn, &db_path).unwrap();
            create(&conn, &input("TestFish", &engine)).unwrap();
        }
        {
            let conn = Connection::open(&db_path).unwrap();
            migrate::run_app_migrations(&conn, &db_path).unwrap();
            let listed = list(&conn).unwrap();
            assert_eq!(listed.len(), 1);
            assert_eq!(listed[0].display_name, "TestFish");
            assert_eq!(listed[0].executable_path, engine);
        }
    }

    #[test]
    fn saved_option_values_merge_reset_and_validate() {
        let conn = open_test_db();
        let dir = temp_dir("options");
        let engine = fake_engine(&dir, "a", Some("TestFish"), Some("1.2"));
        let created = create(&conn, &input("TestFish", &engine)).unwrap();
        let value = |name: &str, value: &str| EngineOptionValue {
            name: name.into(),
            value: value.into(),
        };
        let set = |values: Vec<EngineOptionValue>| EngineOptionValuesInput {
            engine_id: created.id.clone(),
            values,
            reset: false,
        };

        assert!(option_values(&conn, &created.id).unwrap().is_empty());

        let saved = set_option_values(
            &conn,
            &set(vec![value("Threads", "4"), value("Hash", "256")]),
        )
        .unwrap();
        assert_eq!(
            saved,
            vec![value("Hash", "256"), value("Threads", "4")],
            "returned ordered by option name"
        );

        // Merge: updating one option keeps the others (including ones an
        // engine may temporarily not announce).
        let saved = set_option_values(&conn, &set(vec![value("Threads", "8")])).unwrap();
        assert_eq!(saved, vec![value("Hash", "256"), value("Threads", "8")]);

        // Duplicates in one payload: last wins.
        let saved =
            set_option_values(&conn, &set(vec![value("Hash", "64"), value("Hash", "128")])).unwrap();
        assert_eq!(saved[0], value("Hash", "128"));

        // Validation: control characters would inject UCI lines.
        assert!(set_option_values(&conn, &set(vec![value("Threads", "4\nquit")]))
            .unwrap_err()
            .contains("control"));
        assert!(set_option_values(&conn, &set(vec![value("", "1")]))
            .unwrap_err()
            .contains("required"));
        assert!(option_values(&conn, "missing").unwrap_err().contains("not found"));

        // Reset clears everything.
        assert!(reset_option_values(&conn, &created.id).unwrap().is_empty());

        // Deleting the engine removes its saved values with it.
        set_option_values(&conn, &set(vec![value("Threads", "2")])).unwrap();
        delete(&conn, &created.id).unwrap();
        assert!(option_values(&conn, &created.id).is_err());
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM engine_option_values WHERE engine_id = ?1",
                params![created.id],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(count, 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn version_normalization_is_consistent() {
        assert_eq!(version_key(Some(" v1.2 ")), "1.2");
        assert_eq!(version_key(Some("1.2")), "1.2");
        assert_eq!(version_key(Some("V2.0")), "2.0");
        assert_eq!(version_key(Some("  ")), UNKNOWN_VERSION_KEY);
        assert_eq!(version_key(None), UNKNOWN_VERSION_KEY);
    }
}

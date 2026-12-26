// Engine profile registry. Profiles are created only by explicit
// registration; this module never scans for executables. The fingerprint is
// deterministic over everything that can materially change evaluations, while
// presentation-only settings are deliberately absent.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

use super::now_ms;
use super::types::{
    AvailabilityStatus, EngineObservation, EngineProfile, EngineProfileInput,
    EngineProfileMetadataInput, EngineType,
};

const PROFILE_SELECT: &str = "SELECT id, engine_id, engine_name, engine_version, engine_type,
  executable_ref, backend, network_identity, network_path, options_json, fingerprint,
  metadata_json, availability_status, availability_detail, created_at, updated_at
  FROM engine_profiles";

fn trim_opt(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn is_presentation_or_search_limit_option(key: &str) -> bool {
    matches!(
        key,
        "multipv"
            | "multiplelines"
            | "multiplearrows"
            | "showlines"
            | "showarrows"
            | "lines"
            | "arrows"
            | "depth"
            | "movetime"
            | "nodes"
            | "searchmoves"
            | "wtime"
            | "btime"
            | "winc"
            | "binc"
            | "movestogo"
            | "infinite"
            | "ponder"
    )
}

fn normalize_options(
    options: &BTreeMap<String, String>,
) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    for (key, value) in options {
        let key = key.trim().to_lowercase();
        if key.is_empty() {
            return Err("engine option name cannot be empty".into());
        }
        // Presentation preferences and per-search limits do not belong to an
        // engine's evaluation identity; search limits live in the dataset
        // policy instead, so they must not fork profiles.
        if is_presentation_or_search_limit_option(&key) {
            continue;
        }
        out.insert(key, value.trim().to_string());
    }
    Ok(out)
}

fn is_resource_option(key: &str) -> bool {
    matches!(
        key,
        "threads"
            | "threadcount"
            | "hash"
            | "hashsize"
            | "ramlimit"
            | "ramlimitmb"
            | "memory"
            | "memorymb"
            | "ram"
            | "ramsize"
            | "cpucores"
            | "cores"
    )
}

/// Options that can materially change which analysis identity owns a result.
/// Threads/hash and other resource settings are deliberately excluded: they
/// tune how a search runs, not which installed engine produced it.
fn identity_options(options: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    options
        .iter()
        .filter(|(key, _)| !is_resource_option(key))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

fn normalized_input(mut input: EngineProfileInput) -> Result<EngineProfileInput, String> {
    input.engine_id = input.engine_id.trim().to_string();
    input.engine_name = input.engine_name.trim().to_string();
    input.executable_ref = input.executable_ref.trim().to_string();
    input.engine_version = trim_opt(input.engine_version.as_deref());
    input.backend = trim_opt(input.backend.as_deref());
    input.network_identity = trim_opt(input.network_identity.as_deref());
    input.network_path = trim_opt(input.network_path.as_deref());
    input.options = normalize_options(&input.options)?;
    if input.engine_id.is_empty() {
        return Err("engine id cannot be empty".into());
    }
    if input.engine_name.is_empty() {
        return Err("engine name cannot be empty".into());
    }
    if input.executable_ref.is_empty() {
        return Err("configured engine reference cannot be empty".into());
    }
    Ok(input)
}

fn options_hash(options: &BTreeMap<String, String>) -> String {
    let canonical = serde_json::to_string(options).unwrap_or_else(|_| "{}".into());
    hash_hex(canonical.as_bytes())
}

fn hash_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Deterministic profile fingerprint.
///
/// Included: engine identity/version/type, configured executable reference,
/// backend, Lc0 network identity, and every supplied evaluation-affecting
/// option. Excluded: display preferences (lines/arrows), transient availability,
/// and search limits (those belong to the analysis policy/dataset).
pub fn profile_fingerprint(input: &EngineProfileInput) -> Result<String, String> {
    let normalized = normalized_input(input.clone())?;
    let canonical = json!({
        "version": 2,
        "engineId": normalized.engine_id,
        "engineVersion": normalized.engine_version,
        "engineType": normalized.engine_type.as_str(),
        "executableRef": normalized.executable_ref,
        "backend": normalized.backend,
        "networkIdentity": normalized.network_identity,
        "options": identity_options(&normalized.options),
    });
    Ok(hash_hex(canonical.to_string().as_bytes()))
}

/// Hash of the identity-affecting options only (used when comparing an
/// observed running engine with the stored profile). Resource settings such as
/// threads and hash are excluded.
pub fn options_fingerprint(options: &BTreeMap<String, String>) -> Result<String, String> {
    Ok(options_hash(&identity_options(&normalize_options(
        options,
    )?)))
}

fn parse_options(raw: &str) -> Result<BTreeMap<String, String>, String> {
    serde_json::from_str(raw).map_err(|e| format!("invalid engine profile options: {e}"))
}

fn parse_metadata(raw: &str) -> Value {
    serde_json::from_str(raw).unwrap_or(Value::Null)
}

fn row_to_profile(row: &rusqlite::Row<'_>) -> rusqlite::Result<EngineProfile> {
    let engine_type: String = row.get(4)?;
    let options_json: String = row.get(9)?;
    let metadata_json: String = row.get(11)?;
    let availability: String = row.get(12)?;
    Ok(EngineProfile {
        id: row.get(0)?,
        engine_id: row.get(1)?,
        engine_name: row.get(2)?,
        engine_version: row.get(3)?,
        engine_type: EngineType::parse(&engine_type).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                4,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        executable_ref: row.get(5)?,
        backend: row.get(6)?,
        network_identity: row.get(7)?,
        network_path: row.get(8)?,
        options: parse_options(&options_json).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                9,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        fingerprint: row.get(10)?,
        metadata: parse_metadata(&metadata_json),
        availability_status: AvailabilityStatus::parse(&availability).map_err(|e| {
            rusqlite::Error::FromSqlConversionFailure(
                12,
                rusqlite::types::Type::Text,
                Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e)),
            )
        })?,
        availability_detail: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
    })
}

fn get_by_fingerprint(
    conn: &Connection,
    fingerprint: &str,
) -> Result<Option<EngineProfile>, String> {
    conn.query_row(
        &format!("{PROFILE_SELECT} WHERE fingerprint = ?1"),
        params![fingerprint],
        row_to_profile,
    )
    .optional()
    .map_err(|e| e.to_string())
}

pub fn get(conn: &Connection, id: &str) -> Result<EngineProfile, String> {
    conn.query_row(
        &format!("{PROFILE_SELECT} WHERE id = ?1"),
        params![id],
        row_to_profile,
    )
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| format!("engine profile not found: {id}"))
}

/// Register an explicitly configured engine. Re-registering the same
/// fingerprint is idempotent and returns the existing stable profile id.
/// Resource-only changes (threads/hash) update the stored runtime tuning
/// without changing that identity.
pub fn register(conn: &Connection, input: &EngineProfileInput) -> Result<EngineProfile, String> {
    let normalized = normalized_input(input.clone())?;
    let fingerprint = profile_fingerprint(&normalized)?;
    if let Some(existing) = get_by_fingerprint(conn, &fingerprint)? {
        if existing.options != normalized.options {
            let options_json = serde_json::to_string(&normalized.options)
                .map_err(|e| format!("cannot serialize engine options: {e}"))?;
            conn.execute(
                "UPDATE engine_profiles
                    SET options_json = ?1, updated_at = ?2
                  WHERE id = ?3",
                params![options_json, now_ms(), existing.id],
            )
            .map_err(|e| e.to_string())?;
            return get(conn, &existing.id);
        }
        return Ok(existing);
    }
    let id = format!("ep_{fingerprint}");
    let options_json = serde_json::to_string(&normalized.options)
        .map_err(|e| format!("cannot serialize engine options: {e}"))?;
    let metadata_json = serde_json::to_string(normalized.metadata.as_ref().unwrap_or(&json!({})))
        .map_err(|e| format!("cannot serialize profile metadata: {e}"))?;
    let now = now_ms();
    conn.execute(
        "INSERT INTO engine_profiles
           (id, engine_id, engine_name, engine_version, engine_type, executable_ref,
            backend, network_identity, network_path, options_json, fingerprint,
            metadata_json, availability_status, availability_detail, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'unknown', NULL, ?13, ?13)",
        params![
            id,
            normalized.engine_id,
            normalized.engine_name,
            normalized.engine_version,
            normalized.engine_type.as_str(),
            normalized.executable_ref,
            normalized.backend,
            normalized.network_identity,
            normalized.network_path,
            options_json,
            fingerprint,
            metadata_json,
            now,
        ],
    )
    .map_err(|e| e.to_string())?;
    get(conn, &id)
}

pub fn list(conn: &Connection) -> Result<Vec<EngineProfile>, String> {
    let mut stmt = conn
        .prepare(&format!(
            "{PROFILE_SELECT} ORDER BY engine_name, engine_type, created_at, id"
        ))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_profile)
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())
}

pub fn update_metadata(
    conn: &Connection,
    input: &EngineProfileMetadataInput,
) -> Result<EngineProfile, String> {
    let current = get(conn, &input.id)?;
    let name = match input.engine_name.as_deref() {
        Some(name) if name.trim().is_empty() => {
            return Err("engine name cannot be empty".into());
        }
        Some(name) => name.trim().to_string(),
        None => current.engine_name,
    };
    let metadata = match input.metadata.as_ref() {
        Some(value) => serde_json::to_string(value)
            .map_err(|e| format!("cannot serialize profile metadata: {e}"))?,
        None => serde_json::to_string(&current.metadata)
            .map_err(|e| format!("cannot serialize profile metadata: {e}"))?,
    };
    conn.execute(
        "UPDATE engine_profiles SET engine_name = ?2, metadata_json = ?3, updated_at = ?4
         WHERE id = ?1",
        params![input.id, name, metadata, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    get(conn, &input.id)
}

fn executable_available(path: &str) -> Result<(bool, String), String> {
    let meta = match std::fs::metadata(path) {
        Ok(meta) => meta,
        Err(_) => return Ok((false, format!("configured engine not found: {path}"))),
    };
    if !meta.is_file() {
        return Ok((false, format!("configured engine is not a file: {path}")));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return Ok((
                false,
                format!("configured engine is not executable: {path}"),
            ));
        }
    }
    Ok((true, String::new()))
}

fn network_available(path: Option<&str>) -> (bool, String) {
    match path {
        Some(path) if !path.trim().is_empty() => match std::fs::metadata(path) {
            Ok(meta) if meta.is_file() => (true, String::new()),
            _ => (false, format!("configured network not found: {path}")),
        },
        _ => (true, String::new()),
    }
}

fn set_availability(
    conn: &Connection,
    id: &str,
    status: AvailabilityStatus,
    detail: Option<&str>,
) -> Result<EngineProfile, String> {
    conn.execute(
        "UPDATE engine_profiles
         SET availability_status = ?2, availability_detail = ?3, updated_at = ?4
         WHERE id = ?1",
        params![id, status.as_str(), detail, now_ms()],
    )
    .map_err(|e| e.to_string())?;
    get(conn, id)
}

/// Filesystem-only availability check. Stored version/configuration identity is
/// not trusted as availability; a changed running engine is reported through
/// `observe` by the engine manager.
pub fn check_availability(conn: &Connection, id: &str) -> Result<EngineProfile, String> {
    let profile = get(conn, id)?;
    let (exe_ok, exe_detail) = executable_available(&profile.executable_ref)?;
    if !exe_ok {
        return set_availability(
            conn,
            id,
            AvailabilityStatus::MissingExecutable,
            Some(&exe_detail),
        );
    }
    let (network_ok, network_detail) = network_available(profile.network_path.as_deref());
    if !network_ok {
        return set_availability(
            conn,
            id,
            AvailabilityStatus::MissingNetwork,
            Some(&network_detail),
        );
    }
    set_availability(conn, id, AvailabilityStatus::Available, None)
}

/// Compare facts from the currently loaded engine with the stored profile. A
/// changed version, backend, network, or option set marks the profile
/// unavailable instead of silently substituting another engine.
pub fn observe(
    conn: &Connection,
    id: &str,
    observation: &EngineObservation,
) -> Result<EngineProfile, String> {
    let profile = get(conn, id)?;
    let (exe_ok, exe_detail) = executable_available(&profile.executable_ref)?;
    if !exe_ok {
        return set_availability(
            conn,
            id,
            AvailabilityStatus::MissingExecutable,
            Some(&exe_detail),
        );
    }
    let (network_ok, network_detail) = network_available(profile.network_path.as_deref());
    if !network_ok {
        return set_availability(
            conn,
            id,
            AvailabilityStatus::MissingNetwork,
            Some(&network_detail),
        );
    }

    if let (Some(expected), Some(actual)) = (&profile.engine_version, &observation.engine_version) {
        if expected != actual {
            return set_availability(
                conn,
                id,
                AvailabilityStatus::VersionMismatch,
                Some(&format!(
                    "engine version changed: stored '{expected}', running '{actual}'"
                )),
            );
        }
    }
    if let (Some(expected), Some(actual)) = (&profile.backend, &observation.backend) {
        if expected != actual {
            return set_availability(
                conn,
                id,
                AvailabilityStatus::ConfigurationMismatch,
                Some(&format!(
                    "engine backend changed: stored '{expected}', running '{actual}'"
                )),
            );
        }
    }
    if let (Some(expected), Some(actual)) =
        (&profile.network_identity, &observation.network_identity)
    {
        if expected != actual {
            return set_availability(
                conn,
                id,
                AvailabilityStatus::ConfigurationMismatch,
                Some(&format!(
                    "network identity changed: stored '{expected}', running '{actual}'"
                )),
            );
        }
    }
    let expected_options = options_fingerprint(&profile.options)?;
    let actual_options = options_fingerprint(&observation.options)?;
    if expected_options != actual_options {
        return set_availability(
            conn,
            id,
            AvailabilityStatus::ConfigurationMismatch,
            Some("evaluation-affecting engine options changed"),
        );
    }
    set_availability(conn, id, AvailabilityStatus::Available, None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_test_db;

    fn input() -> EngineProfileInput {
        EngineProfileInput {
            engine_id: "stockfish".into(),
            engine_name: "Stockfish".into(),
            engine_version: Some("17".into()),
            engine_type: EngineType::Stockfish,
            executable_ref: "/opt/stockfish".into(),
            backend: None,
            network_identity: None,
            network_path: None,
            options: BTreeMap::from([("Threads".into(), "2".into()), ("Hash".into(), "16".into())]),
            metadata: None,
        }
    }

    fn temp_executable(tag: &str) -> String {
        let path =
            std::env::temp_dir().join(format!("knightmare-engine-{}-{tag}", std::process::id()));
        std::fs::write(&path, b"#!/bin/sh\nexit 0\n").expect("write pseudo engine");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                .expect("chmod pseudo engine");
        }
        path.display().to_string()
    }

    #[test]
    fn fingerprint_is_stable_and_ignores_option_name_case() {
        let a = profile_fingerprint(&input()).unwrap();
        let mut b = input();
        b.options = BTreeMap::from([("threads".into(), "2".into()), ("hash".into(), "16".into())]);
        assert_eq!(a, profile_fingerprint(&b).unwrap());
        assert_eq!(a, profile_fingerprint(&input()).unwrap());
        assert_eq!(a.len(), 64);
    }

    #[test]
    fn materially_different_configurations_have_distinct_fingerprints() {
        let base = profile_fingerprint(&input()).unwrap();

        // Resource settings tune a search but do not create a new analysis
        // identity, even though they are kept on the profile for the runtime.
        let mut threads = input();
        threads.options.insert("threads".into(), "4".into());
        assert_eq!(base, profile_fingerprint(&threads).unwrap());
        let mut hash = input();
        hash.options.insert("hash".into(), "512".into());
        assert_eq!(base, profile_fingerprint(&hash).unwrap());
        let mut ram_limit = input();
        ram_limit.options.insert("ramlimitmb".into(), "4096".into());
        assert_eq!(base, profile_fingerprint(&ram_limit).unwrap());

        let mut version = input();
        version.engine_version = Some("18".into());
        assert_ne!(base, profile_fingerprint(&version).unwrap());

        // Two separately installed custom engines stay independent even when
        // they share type and version.
        let mut custom_a = input();
        custom_a.engine_type = EngineType::Custom;
        custom_a.engine_id = "custom".into();
        custom_a.executable_ref = "/opt/a".into();
        let mut custom_b = custom_a.clone();
        custom_b.executable_ref = "/opt/b".into();
        assert_ne!(
            profile_fingerprint(&custom_a).unwrap(),
            profile_fingerprint(&custom_b).unwrap()
        );
    }

    #[test]
    fn lc0_network_changes_change_the_fingerprint() {
        let mut a = input();
        a.engine_type = EngineType::Lc0;
        a.engine_id = "lc0".into();
        a.network_identity = Some("sha256:aaa".into());
        a.network_path = Some("/nets/a.pb.gz".into());
        let mut b = a.clone();
        b.network_identity = Some("sha256:bbb".into());
        assert_ne!(
            profile_fingerprint(&a).unwrap(),
            profile_fingerprint(&b).unwrap()
        );
    }

    #[test]
    fn registration_is_idempotent_and_listable() {
        let conn = open_test_db();
        let path = temp_executable("idempotent");
        let mut item = input();
        item.executable_ref = path.clone();
        let first = register(&conn, &item).unwrap();
        let second = register(&conn, &item).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(list(&conn).unwrap().len(), 1);
        assert_eq!(
            check_availability(&conn, &first.id)
                .unwrap()
                .availability_status,
            AvailabilityStatus::Available
        );
    }

    #[test]
    fn resource_settings_share_one_registered_profile() {
        let conn = open_test_db();
        let mut base = input();
        base.executable_ref = temp_executable("resources");
        let first = register(&conn, &base).unwrap();
        let mut tuned = base.clone();
        tuned.options = BTreeMap::from([
            ("Threads".into(), "8".into()),
            ("Hash".into(), "512".into()),
        ]);
        let second = register(&conn, &tuned).unwrap();
        assert_eq!(first.id, second.id);
        assert_eq!(list(&conn).unwrap().len(), 1);
        // Resource tuning is updated on the same identity rather than forking it.
        assert_eq!(second.options.get("threads").map(String::as_str), Some("8"));
        assert_eq!(second.options.get("hash").map(String::as_str), Some("512"));

        // A different installed executable with the same engine/version/type
        // remains a separate analysis identity.
        let mut other_install = base.clone();
        other_install.executable_ref = temp_executable("resources-other");
        let third = register(&conn, &other_install).unwrap();
        assert_ne!(first.id, third.id);
    }

    #[test]
    fn missing_executable_and_network_are_detected() {
        let conn = open_test_db();
        let mut item = input();
        item.executable_ref = "/definitely/missing/knightmare-engine".into();
        let profile = register(&conn, &item).unwrap();
        let checked = check_availability(&conn, &profile.id).unwrap();
        assert_eq!(
            checked.availability_status,
            AvailabilityStatus::MissingExecutable
        );

        let mut lc0 = input();
        lc0.engine_type = EngineType::Lc0;
        lc0.engine_id = "lc0".into();
        lc0.executable_ref = temp_executable("network");
        lc0.network_identity = Some("sha256:net".into());
        lc0.network_path = Some("/definitely/missing/network.pb.gz".into());
        let lc0 = register(&conn, &lc0).unwrap();
        let checked = check_availability(&conn, &lc0.id).unwrap();
        assert_eq!(
            checked.availability_status,
            AvailabilityStatus::MissingNetwork
        );
    }

    #[test]
    fn changed_version_or_options_are_detected_without_mutating_identity() {
        let conn = open_test_db();
        let mut item = input();
        item.executable_ref = temp_executable("observed");
        let profile = register(&conn, &item).unwrap();
        let observed = observe(
            &conn,
            &profile.id,
            &EngineObservation {
                engine_version: Some("18".into()),
                backend: None,
                network_identity: None,
                options: item.options.clone(),
            },
        )
        .unwrap();
        assert_eq!(
            observed.availability_status,
            AvailabilityStatus::VersionMismatch
        );
        assert_eq!(observed.id, profile.id);
        assert_eq!(observed.fingerprint, profile.fingerprint);

        let observed = observe(
            &conn,
            &profile.id,
            &EngineObservation {
                engine_version: item.engine_version.clone(),
                backend: None,
                network_identity: None,
                options: BTreeMap::from([("threads".into(), "8".into())]),
            },
        )
        .unwrap();
        assert_eq!(
            observed.availability_status,
            AvailabilityStatus::Available,
            "resource settings do not change analysis identity"
        );

        let observed = observe(
            &conn,
            &profile.id,
            &EngineObservation {
                engine_version: item.engine_version.clone(),
                backend: None,
                network_identity: None,
                options: BTreeMap::from([("Skill Level".into(), "20".into())]),
            },
        )
        .unwrap();
        assert_eq!(
            observed.availability_status,
            AvailabilityStatus::ConfigurationMismatch
        );
    }

    #[test]
    fn presentation_and_search_limit_options_do_not_fork_profiles() {
        let conn = open_test_db();
        let mut base = input();
        base.executable_ref = temp_executable("option-filter");
        let baseline = register(&conn, &base).unwrap();
        let mut display = base.clone();
        display.options.extend(BTreeMap::from([
            ("MultiPV".into(), "4".into()),
            ("multipleLines".into(), "5".into()),
            ("multipleArrows".into(), "3".into()),
            ("Depth".into(), "30".into()),
            ("MoveTime".into(), "1000".into()),
        ]));
        let again = register(&conn, &display).unwrap();
        assert_eq!(again.id, baseline.id);
        assert!(!again.options.contains_key("multipv"));
        assert!(!again.options.contains_key("depth"));
        assert!(!again.options.contains_key("movetime"));
    }

    #[test]
    fn metadata_updates_do_not_change_profile_identity() {
        let conn = open_test_db();
        let mut item = input();
        item.executable_ref = temp_executable("metadata");
        let profile = register(&conn, &item).unwrap();
        let updated = update_metadata(
            &conn,
            &EngineProfileMetadataInput {
                id: profile.id.clone(),
                engine_name: Some("My Stockfish".into()),
                metadata: Some(json!({"note": "test"})),
            },
        )
        .unwrap();
        assert_eq!(updated.engine_name, "My Stockfish");
        assert_eq!(updated.fingerprint, profile.fingerprint);
        assert_eq!(updated.id, profile.id);
    }
}

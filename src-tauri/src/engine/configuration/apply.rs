//! Applying configuration changes to a running engine.
//!
//! The lifecycle distinguishes three values per option: the engine default
//! (announced at `uci`), the user value (saved in Knightmare), and the active
//! value (actually applied to the current process). This module holds the
//! pure parts — validating a desired map against the discovered schema and
//! deciding which changes need a process restart. The process-driving part
//! lives with the engine manager, which owns the locks and handshake.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::models::{UciOption, UciOptionKind};

/// One option the engine did not accept, with the reason.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectedOption {
    pub name: String,
    pub reason: String,
}

/// One named value from the frontend (a value-bearing option).
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfiguredValue {
    pub name: String,
    pub value: String,
}

/// Input for `engine_configure`: persist these explicit user values for one
/// configured engine and, when that engine is the live one, apply them.
///
/// `values` merges by name (options not listed keep their saved rows);
/// `reset` instead clears every saved row for the engine. `actions` are
/// button option names to execute after the values.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureOptionsInput {
    pub engine_id: String,
    #[serde(default)]
    pub expected_path: Option<String>,
    #[serde(default)]
    pub values: Vec<ConfiguredValue>,
    #[serde(default)]
    pub actions: Vec<String>,
    #[serde(default)]
    pub reset: bool,
}

/// Outcome of a configure request, returned to the frontend so it can show
/// saved vs active honestly.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureOptionsResult {
    /// The full saved map for the engine after this request.
    pub saved: BTreeMap<String, String>,
    /// Values the live process has confirmed, when it is this engine.
    pub active: BTreeMap<String, String>,
    /// True when the values were sent to (and synced with) the process.
    pub applied: bool,
    /// True when the process was replaced to apply the changes.
    pub restarted: bool,
    pub rejected: Vec<RejectedOption>,
    pub path: Option<String>,
    pub path_matches: bool,
}

#[derive(Debug, Default, PartialEq)]
pub struct ValidatedValues {
    pub accepted: BTreeMap<String, String>,
    pub rejected: Vec<RejectedOption>,
}

/// Validate desired user values against the discovered schema. Unknown
/// options, buttons (actions, not values), out-of-range spins, unknown
/// combo choices, and control characters are rejected individually; the rest
/// are accepted with canonical spellings (checks lowercased).
pub fn validate_values(
    schema: &[UciOption],
    values: &BTreeMap<String, String>,
) -> ValidatedValues {
    let mut validated = ValidatedValues::default();
    for (name, raw) in values {
        let reject = |reason: &str, validated: &mut ValidatedValues| {
            validated.rejected.push(RejectedOption {
                name: name.clone(),
                reason: reason.to_string(),
            });
        };
        let Some(option) = schema.iter().find(|option| &option.name == name) else {
            reject("unknown option", &mut validated);
            continue;
        };
        match &option.kind {
            UciOptionKind::Button => reject("button options are actions, not values", &mut validated),
            UciOptionKind::Spin { min, max, .. } => {
                match raw.trim().parse::<i64>() {
                    Ok(value) if value >= *min && value <= *max => {
                        validated.accepted.insert(name.clone(), value.to_string());
                    }
                    Ok(_) => reject("value out of range", &mut validated),
                    Err(_) => reject("value is not an integer", &mut validated),
                }
            }
            UciOptionKind::Check { .. } => {
                if raw.eq_ignore_ascii_case("true") {
                    validated.accepted.insert(name.clone(), "true".into());
                } else if raw.eq_ignore_ascii_case("false") {
                    validated.accepted.insert(name.clone(), "false".into());
                } else {
                    reject("value is not a boolean", &mut validated);
                }
            }
            UciOptionKind::Combo { default, vars } => {
                if vars.iter().any(|choice| choice == raw) || raw == default {
                    validated.accepted.insert(name.clone(), raw.clone());
                } else {
                    reject("value is not an announced choice", &mut validated);
                }
            }
            UciOptionKind::String { .. } => {
                if raw.chars().any(char::is_control) {
                    reject("value contains control characters", &mut validated);
                } else {
                    validated.accepted.insert(name.clone(), raw.clone());
                }
            }
        }
    }
    validated
}

/// Validate button action names against the schema (must be announced
/// buttons). Returns the accepted names in request order.
pub fn validate_actions(schema: &[UciOption], actions: &[String]) -> (Vec<String>, Vec<RejectedOption>) {
    let mut accepted = Vec::new();
    let mut rejected = Vec::new();
    for name in actions {
        match schema.iter().find(|option| &option.name == name) {
            Some(option) if option.kind == UciOptionKind::Button => accepted.push(name.clone()),
            Some(_) => rejected.push(RejectedOption {
                name: name.clone(),
                reason: "not a button option".into(),
            }),
            None => rejected.push(RejectedOption {
                name: name.clone(),
                reason: "unknown option".into(),
            }),
        }
    }
    (accepted, rejected)
}

fn normalized_name(name: &str) -> String {
    name.chars()
        .filter(|ch| ch.is_ascii_alphanumeric())
        .map(|ch| ch.to_ascii_lowercase())
        .collect()
}

/// Options whose change may require a fresh process in the first
/// implementation (Lc0's backend/network reinitialization). Everything else
/// is applied live; a failed sync falls back to a restart anyway. This list
/// is deliberately small — Phase 5's metadata layer will own it properly.
pub fn restart_required(name: &str) -> bool {
    matches!(
        normalized_name(name).as_str(),
        "backend" | "backendoptions" | "weightsfile" | "networkfile"
    )
}

/// Restart-required options whose accepted value differs from the value the
/// current process is running (`current` should include engine defaults for
/// options never applied).
pub fn changed_restart_options(
    accepted: &BTreeMap<String, String>,
    current: &BTreeMap<String, String>,
) -> Vec<String> {
    accepted
        .iter()
        .filter(|(name, value)| {
            restart_required(name) && current.get(*name) != Some(*value)
        })
        .map(|(name, _)| name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::configuration::models::UciOptionKind;

    fn schema() -> Vec<UciOption> {
        vec![
            UciOption {
                name: "Threads".into(),
                kind: UciOptionKind::Spin {
                    default: 1,
                    min: 1,
                    max: 1024,
                },
            },
            UciOption {
                name: "Ponder".into(),
                kind: UciOptionKind::Check { default: false },
            },
            UciOption {
                name: "Backend".into(),
                kind: UciOptionKind::Combo {
                    default: "cpu".into(),
                    vars: vec!["cpu".into(), "gpu".into()],
                },
            },
            UciOption {
                name: "SyzygyPath".into(),
                kind: UciOptionKind::String {
                    default: String::new(),
                },
            },
            UciOption {
                name: "Clear Hash".into(),
                kind: UciOptionKind::Button,
            },
        ]
    }

    fn map(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
        entries
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    #[test]
    fn accepts_valid_values_and_rejects_the_rest_individually() {
        let validated = validate_values(
            &schema(),
            &map(&[
                ("Threads", "8"),
                ("Ponder", "TRUE"),
                ("Backend", "gpu"),
                ("SyzygyPath", "/nets/syzygy"),
                ("Hash", "16"),
                ("Clear Hash", "run"),
            ]),
        );
        assert_eq!(
            validated.accepted,
            map(&[
                ("Threads", "8"),
                ("Ponder", "true"),
                ("Backend", "gpu"),
                ("SyzygyPath", "/nets/syzygy"),
            ])
        );
        let rejected: Vec<&str> = validated
            .rejected
            .iter()
            .map(|r| r.name.as_str())
            .collect();
        assert_eq!(rejected, ["Clear Hash", "Hash"]);
    }

    #[test]
    fn rejects_out_of_range_and_unknown_choices() {
        let validated = validate_values(
            &schema(),
            &map(&[
                ("Threads", "0"),
                ("Threads2", "x"),
                ("Backend", "npu"),
                ("Ponder", "yes"),
            ]),
        );
        assert!(validated.accepted.is_empty());
        assert_eq!(validated.rejected.len(), 4);
        // Threads2 is unknown rather than a duplicate name.
        assert!(validated
            .rejected
            .iter()
            .any(|r| r.name == "Threads2" && r.reason.contains("unknown")));
    }

    #[test]
    fn actions_must_be_announced_buttons() {
        let (accepted, rejected) =
            validate_actions(&schema(), &[&"Clear Hash".to_string(), &"Threads".to_string(), &"Nope".to_string()]
                .iter()
                .map(|s| s.to_string())
                .collect::<Vec<_>>());
        assert_eq!(accepted, ["Clear Hash"]);
        assert_eq!(rejected.len(), 2);
    }

    #[test]
    fn restart_detection_compares_against_current_values() {
        assert!(restart_required("Backend"));
        assert!(restart_required("WeightsFile"));
        assert!(!restart_required("Threads"));
        let current = map(&[("Backend", "cpu"), ("Threads", "1")]);
        assert_eq!(
            changed_restart_options(&map(&[("Backend", "gpu"), ("Threads", "4")]), &current),
            ["Backend"]
        );
        assert!(changed_restart_options(&map(&[("Backend", "cpu")]), &current).is_empty());
    }
}

//! Option discovery bookkeeping.
//!
//! Engines announce their supported options in response to `uci`; the set can
//! change between runs (backend, GPU, network, engine build), so it is
//! rediscovered on every process start and never cached across spawns. This
//! module holds the in-memory collector shared by the probe and the live
//! process, plus the snapshot handed to the frontend.

use serde::Serialize;
use std::collections::BTreeMap;

use super::models::UciOption;

/// Options announced by one engine process, in announcement order.
///
/// Engines normally announce each name once. If one repeats a name, the last
/// declaration is authoritative (that is what `setoption` would resolve to)
/// while the original position is kept so the interface order stays stable.
#[derive(Clone, Debug, Default)]
pub struct DiscoveredOptions {
    options: Vec<UciOption>,
}

impl DiscoveredOptions {
    pub fn clear(&mut self) {
        self.options.clear();
    }

    pub fn push(&mut self, option: UciOption) {
        if let Some(existing) = self.options.iter_mut().find(|o| o.name == option.name) {
            *existing = option;
        } else {
            self.options.push(option);
        }
    }

    /// A copy of the announced schema, safe to hand to the frontend.
    pub fn snapshot(&self) -> Vec<UciOption> {
        self.options.clone()
    }
}

/// What the frontend needs to render an engine's configuration: the identity
/// of the process the options came from plus the option schema itself.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOptionsSnapshot {
    pub path: String,
    pub name: Option<String>,
    pub author: Option<String>,
    /// Extracted from `id name`; `None` when the engine reports no version.
    pub version: Option<String>,
    /// False when the running process is not the executable the caller
    /// expected (for example after the selection changed underneath it).
    pub path_matches: bool,
    pub options: Vec<UciOption>,
    /// Values confirmed applied to the running process (empty until the
    /// first successful apply on this spawn; absent options run defaults).
    pub active: BTreeMap<String, String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::configuration::models::UciOptionKind;

    fn spin(name: &str, default: i64) -> UciOption {
        UciOption {
            name: name.into(),
            kind: UciOptionKind::Spin {
                default,
                min: 0,
                max: 100,
            },
        }
    }

    #[test]
    fn preserves_announcement_order_and_replaces_duplicates_in_place() {
        let mut discovered = DiscoveredOptions::default();
        discovered.push(spin("Threads", 1));
        discovered.push(spin("Hash", 16));
        discovered.push(spin("Threads", 8));

        let snapshot = discovered.snapshot();
        assert_eq!(snapshot.len(), 2);
        assert_eq!(snapshot[0].name, "Threads");
        assert_eq!(snapshot[1].name, "Hash");
    }

    #[test]
    fn clear_resets_the_collection() {
        let mut discovered = DiscoveredOptions::default();
        discovered.push(spin("Threads", 1));
        assert!(!discovered.snapshot().is_empty());
        discovered.clear();
        assert!(discovered.snapshot().is_empty());
    }

    #[test]
    fn snapshot_serializes_the_frontend_contract() {
        let snapshot = EngineOptionsSnapshot {
            path: "/opt/engine".into(),
            name: Some("TestFish 1.0".into()),
            author: Some("Test Author".into()),
            version: Some("1.0".into()),
            path_matches: true,
            options: vec![spin("Threads", 1)],
            active: BTreeMap::from([("Threads".to_string(), "4".to_string())]),
        };
        let value = serde_json::to_value(&snapshot).unwrap();
        assert_eq!(value["path"], "/opt/engine");
        assert_eq!(value["pathMatches"], true);
        assert_eq!(value["options"][0]["name"], "Threads");
        assert_eq!(value["options"][0]["type"], "spin");
        assert_eq!(value["options"][0]["default"], 1);
        assert_eq!(value["active"]["Threads"], "4");
    }
}

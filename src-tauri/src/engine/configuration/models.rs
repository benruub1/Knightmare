//! Structured representation of the configuration options an engine
//! announces over UCI.
//!
//! [`UciOption`] is the engine-announced *schema*: what the engine supports and
//! the bounds it reports. It deliberately carries no user preference and no
//! live value; those are layered on later by the configuration lifecycle
//! (`default`, `user`, `active`), so a discovered schema never has to change
//! shape when user values arrive.

use serde::Serialize;

/// One option declaration from the engine's `uci` output.
///
/// Serialized flat with a `type` tag, e.g.
/// `{ "name": "Threads", "type": "spin", "default": 1, "min": 1, "max": 1024 }`.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct UciOption {
    pub name: String,
    #[serde(flatten)]
    pub kind: UciOptionKind,
}

/// The five standard UCI option types with the fields the engine announced
/// for each. Values stay exactly as the engine reported them; interpretation
/// (units, presentation) belongs to the metadata layer, not here.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UciOptionKind {
    /// A bounded integer (`option name Threads type spin default 1 min 1 max 1024`).
    Spin { default: i64, min: i64, max: i64 },
    /// A boolean (`option name Ponder type check default false`).
    Check { default: bool },
    /// One of a fixed list of strings (`option name Backend type combo default cudnn var cudnn var blas`).
    Combo { default: String, vars: Vec<String> },
    /// Free-form text (`option name SyzygyPath type string default <empty>`).
    String { default: String },
    /// An action, not a value (`option name Clear Hash type button`).
    Button,
}

impl UciOption {
    /// The UCI keyword for this option's type, as it appears in `setoption`.
    pub fn type_name(&self) -> &'static str {
        match self.kind {
            UciOptionKind::Spin { .. } => "spin",
            UciOptionKind::Check { .. } => "check",
            UciOptionKind::Combo { .. } => "combo",
            UciOptionKind::String { .. } => "string",
            UciOptionKind::Button => "button",
        }
    }

    /// The engine's announced default as the string a `setoption` would carry,
    /// or None for buttons (actions have no value). This is the *engine*
    /// default — never a saved user value or an active one.
    pub fn default_value(&self) -> Option<String> {
        match &self.kind {
            UciOptionKind::Spin { default, .. } => Some(default.to_string()),
            UciOptionKind::Check { default } => Some(default.to_string()),
            UciOptionKind::Combo { default, .. } | UciOptionKind::String { default } => {
                Some(default.clone())
            }
            UciOptionKind::Button => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn serializes_the_frontend_contract() {
        let option = UciOption {
            name: "Threads".into(),
            kind: UciOptionKind::Spin {
                default: 1,
                min: 1,
                max: 1024,
            },
        };
        assert_eq!(
            serde_json::to_value(&option).unwrap(),
            serde_json::json!({
                "name": "Threads",
                "type": "spin",
                "default": 1,
                "min": 1,
                "max": 1024,
            })
        );

        let combo = UciOption {
            name: "Backend".into(),
            kind: UciOptionKind::Combo {
                default: "cudnn".into(),
                vars: vec!["cudnn".into(), "blas".into()],
            },
        };
        assert_eq!(
            serde_json::to_value(&combo).unwrap(),
            serde_json::json!({
                "name": "Backend",
                "type": "combo",
                "default": "cudnn",
                "vars": ["cudnn", "blas"],
            })
        );

        let button = UciOption {
            name: "Clear Hash".into(),
            kind: UciOptionKind::Button,
        };
        assert_eq!(
            serde_json::to_value(&button).unwrap(),
            serde_json::json!({ "name": "Clear Hash", "type": "button" })
        );
    }

    #[test]
    fn type_names_match_the_uci_keywords() {
        let cases = [
            (
                UciOptionKind::Spin {
                    default: 0,
                    min: 0,
                    max: 0,
                },
                "spin",
            ),
            (UciOptionKind::Check { default: false }, "check"),
            (
                UciOptionKind::Combo {
                    default: String::new(),
                    vars: vec![],
                },
                "combo",
            ),
            (
                UciOptionKind::String {
                    default: String::new(),
                },
                "string",
            ),
            (UciOptionKind::Button, "button"),
        ];
        for (kind, expected) in cases {
            let option = UciOption {
                name: "x".into(),
                kind,
            };
            assert_eq!(option.type_name(), expected);
        }
    }
}

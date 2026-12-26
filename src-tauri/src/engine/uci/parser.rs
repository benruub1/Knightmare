//! UCI stdout line parsing.
//!
//! Engines answer `uci` with `id` lines, one `option name ...` line per
//! supported option, and finally `uciok`; searches stream `info` lines and end
//! with `bestmove`. Everything else is ignored.
//!
//! Option lines are the only place an engine describes its own configuration,
//! and UCI lets every field contain spaces, so the parser works from keyword
//! boundaries (` type `, ` default `, ` min `, ` max `, ` var `) rather than
//! whitespace token counts. Where the format is inherently ambiguous (a string
//! default that itself contains ` var `), the first keyword occurrence wins,
//! which is how engines emit their declarations in practice.

use serde::Serialize;

use crate::engine::configuration::models::{UciOption, UciOptionKind};

/// UCI score, side-to-move perspective as the engine reports it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Score {
    Cp { cp: i32 },
    Mate { mate: i32 },
}

#[derive(Debug, PartialEq)]
pub struct InfoLine {
    pub depth: u32,
    pub multipv: u32,
    pub score: Score,
    pub nodes: u64,
    pub millis: u64,
    pub pv: Vec<String>,
}

#[derive(Debug, PartialEq)]
pub enum ParsedLine {
    UciOk,
    ReadyOk,
    Id {
        kind: String,
        value: String,
    },
    /// One engine-announced configuration option.
    Option(UciOption),
    Info(InfoLine),
    InfoString(String),
    Bestmove {
        bestmove: Option<String>,
        ponder: Option<String>,
    },
}

/// Parse one stdout line. Returns None for anything uninteresting
/// (unknown noise, option lines with an unsupported type, info lines without
/// a score).
pub fn parse_line(line: &str) -> Option<ParsedLine> {
    let line = line.trim_end();
    if line == "uciok" {
        return Some(ParsedLine::UciOk);
    }
    if line == "readyok" {
        return Some(ParsedLine::ReadyOk);
    }
    if let Some(rest) = line.strip_prefix("id ") {
        if let Some((kind, value)) = rest.split_once(' ') {
            if !value.trim().is_empty() {
                return Some(ParsedLine::Id {
                    kind: kind.to_string(),
                    value: value.trim().to_string(),
                });
            }
        }
    }
    if line.starts_with("option name ") {
        return parse_option(line).map(ParsedLine::Option);
    }
    if let Some(rest) = line.strip_prefix("info string ") {
        return Some(ParsedLine::InfoString(rest.to_string()));
    }
    if let Some(rest) = line.strip_prefix("info ") {
        return parse_info(rest);
    }
    if let Some(rest) = line.strip_prefix("bestmove ") {
        let mut tokens = rest.split_whitespace();
        let first = tokens.next().unwrap_or("");
        let bestmove = if first == "(none)" {
            None
        } else {
            Some(first.to_string())
        };
        let ponder = if tokens.next() == Some("ponder") {
            tokens.next().map(|s| s.to_string())
        } else {
            None
        };
        return Some(ParsedLine::Bestmove { bestmove, ponder });
    }
    None
}

fn parse_info(rest: &str) -> Option<ParsedLine> {
    let tokens: Vec<&str> = rest.split_whitespace().collect();
    let mut depth = None;
    let mut multipv = 1u32;
    let mut nodes = 0u64;
    let mut millis = 0u64;
    let mut score = None;
    let mut pv: Vec<String> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        match tokens[i] {
            "depth" if i + 1 < tokens.len() => {
                depth = tokens[i + 1].parse().ok();
                i += 2;
            }
            "multipv" if i + 1 < tokens.len() => {
                multipv = tokens[i + 1].parse().unwrap_or(1);
                i += 2;
            }
            "nodes" if i + 1 < tokens.len() => {
                nodes = tokens[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "time" if i + 1 < tokens.len() => {
                millis = tokens[i + 1].parse().unwrap_or(0);
                i += 2;
            }
            "score" if i + 2 < tokens.len() => {
                let kind = tokens[i + 1];
                let value: i32 = tokens[i + 2].parse().ok()?;
                score = match kind {
                    "cp" => Some(Score::Cp { cp: value }),
                    "mate" => Some(Score::Mate { mate: value }),
                    _ => None,
                };
                i += 3;
                // skip an optional lowerbound/upperbound token
                if i < tokens.len() && (tokens[i] == "lowerbound" || tokens[i] == "upperbound") {
                    i += 1;
                }
            }
            "pv" => {
                pv = tokens[i + 1..].iter().map(|s| s.to_string()).collect();
                break;
            }
            _ => i += 1,
        }
    }
    Some(ParsedLine::Info(InfoLine {
        depth: depth?,
        multipv,
        score: score?,
        nodes,
        millis,
        pv,
    }))
}

/// Parse `option name <name> type <type> ...` into the structured model.
///
/// Malformed declarations (unknown type, missing or non-numeric bounds) are
/// skipped: one bad option must never fail the whole handshake.
pub fn parse_option(line: &str) -> Option<UciOption> {
    let rest = line.strip_prefix("option name ")?;
    let (name, rest) = split_keyword(rest, "type")?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    let rest = rest.trim_start();
    let (type_name, rest) = match rest.split_once(' ') {
        Some((type_name, rest)) => (type_name, rest),
        None => (rest, ""),
    };
    let kind = match type_name {
        "spin" => UciOptionKind::Spin {
            default: field_i64(rest, "default")?,
            min: field_i64(rest, "min")?,
            max: field_i64(rest, "max")?,
        },
        "check" => UciOptionKind::Check {
            default: field(rest, "default").map(parse_bool).unwrap_or(false),
        },
        "combo" => UciOptionKind::Combo {
            default: field(rest, "default").unwrap_or_default().to_string(),
            vars: var_values(rest),
        },
        "string" => UciOptionKind::String {
            default: field(rest, "default").unwrap_or_default().to_string(),
        },
        "button" => UciOptionKind::Button,
        _ => return None,
    };
    Some(UciOption {
        name: name.to_string(),
        kind,
    })
}

fn parse_bool(raw: &str) -> bool {
    raw.trim().eq_ignore_ascii_case("true")
}

fn field_i64(text: &str, keyword: &str) -> Option<i64> {
    field(text, keyword)?.trim().parse().ok()
}

/// Value of `keyword` in `text`: everything after the keyword up to the next
/// known keyword (or the end of the line), trimmed at both ends.
fn field<'a>(text: &'a str, keyword: &str) -> Option<&'a str> {
    let (_, after) = split_keyword(text, keyword)?;
    let end = next_keyword_start(after);
    Some(after[..end].trim_end())
}

/// Every `var` value, in announcement order.
fn var_values(text: &str) -> Vec<String> {
    let mut vars = Vec::new();
    let mut tail = text;
    while let Some((_, after)) = split_keyword(tail, "var") {
        let end = next_keyword_start(after);
        vars.push(after[..end].trim_end().to_string());
        tail = &after[end..];
    }
    vars
}

/// Index at which the next option keyword begins in `text`, or its length.
fn next_keyword_start(text: &str) -> usize {
    ["default", "min", "max", "var"]
        .iter()
        .filter_map(|keyword| split_keyword(text, keyword).map(|(before, _)| before.len()))
        .min()
        .unwrap_or(text.len())
}

/// Split `text` at the first whole-word occurrence of `keyword`, returning
/// the text before it and the trimmed text after it.
fn split_keyword<'a>(text: &'a str, keyword: &str) -> Option<(&'a str, &'a str)> {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(offset) = text[from..].find(keyword) {
        let at = from + offset;
        let before_ok = at == 0 || bytes[at - 1] == b' ';
        let end = at + keyword.len();
        let after_ok = end == text.len() || bytes[end] == b' ';
        if before_ok && after_ok {
            return Some((&text[..at], text[end..].trim_start()));
        }
        from = at + keyword.len();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_verified_info_lines() {
        let line = "info depth 10 seldepth 19 multipv 1 score cp 22 nodes 36561 nps 1218700 hashfull 10 tbhits 0 time 30 pv g1f3 b8c6 b1c3 g8f6 f1b5 f8b4 c3d5 f6d5 e4d5 c6d4 f3d4 e5d4 e1g1";
        assert_eq!(
            parse_line(line),
            Some(ParsedLine::Info(InfoLine {
                depth: 10,
                multipv: 1,
                score: Score::Cp { cp: 22 },
                nodes: 36561,
                millis: 30,
                pv: "g1f3 b8c6 b1c3 g8f6 f1b5 f8b4 c3d5 f6d5 e4d5 c6d4 f3d4 e5d4 e1g1"
                    .split_whitespace()
                    .map(String::from)
                    .collect(),
            }))
        );
    }

    #[test]
    fn parses_negative_mate_and_bounds() {
        let line = "info depth 7 multipv 2 score mate -3 upperbound nodes 9671 time 7 pv e2e4 e7e5";
        assert_eq!(
            parse_line(line),
            Some(ParsedLine::Info(InfoLine {
                depth: 7,
                multipv: 2,
                score: Score::Mate { mate: -3 },
                nodes: 9671,
                millis: 7,
                pv: vec!["e2e4".into(), "e7e5".into()],
            }))
        );
    }

    #[test]
    fn skips_scoreless_info_and_defaults_multipv() {
        // currmove lines carry no score and must be dropped entirely
        assert_eq!(
            parse_line("info depth 5 seldepth 8 currmove e2e4 currmovenumber 1"),
            None
        );
        assert_eq!(
            parse_line("info depth 4 score cp 13 nodes 100 time 1 pv e2e4"),
            Some(ParsedLine::Info(InfoLine {
                depth: 4,
                multipv: 1,
                score: Score::Cp { cp: 13 },
                nodes: 100,
                millis: 1,
                pv: vec!["e2e4".into()],
            }))
        );
    }

    #[test]
    fn parses_bestmove_with_and_without_ponder_and_none() {
        assert_eq!(
            parse_line("bestmove g1f3 ponder b8c6"),
            Some(ParsedLine::Bestmove {
                bestmove: Some("g1f3".into()),
                ponder: Some("b8c6".into()),
            })
        );
        assert_eq!(
            parse_line("bestmove (none)"),
            Some(ParsedLine::Bestmove {
                bestmove: None,
                ponder: None,
            })
        );
    }

    #[test]
    fn recognizes_handshake_and_info_string() {
        assert_eq!(parse_line("uciok"), Some(ParsedLine::UciOk));
        assert_eq!(parse_line("readyok"), Some(ParsedLine::ReadyOk));
        assert_eq!(
            parse_line("info string Available processors: 0-15"),
            Some(ParsedLine::InfoString("Available processors: 0-15".into()))
        );
        assert_eq!(
            parse_line("id name Stockfish 19"),
            Some(ParsedLine::Id {
                kind: "name".into(),
                value: "Stockfish 19".into(),
            })
        );
        assert_eq!(
            parse_line("id author the Stockfish developers"),
            Some(ParsedLine::Id {
                kind: "author".into(),
                value: "the Stockfish developers".into(),
            })
        );
    }

    // ---------------------------------------------------- option parsing

    fn option(line: &str) -> UciOption {
        parse_option(line).unwrap_or_else(|| panic!("option was not parsed: {line}"))
    }

    #[test]
    fn parses_spin_options_with_ranges() {
        assert_eq!(
            option("option name Threads type spin default 1 min 1 max 1024"),
            UciOption {
                name: "Threads".into(),
                kind: UciOptionKind::Spin {
                    default: 1,
                    min: 1,
                    max: 1024,
                },
            }
        );
        // Stockfish's Hash range exceeds i32.
        assert_eq!(
            option("option name Hash type spin default 16 min 1 max 33554432"),
            UciOption {
                name: "Hash".into(),
                kind: UciOptionKind::Spin {
                    default: 16,
                    min: 1,
                    max: 33554432,
                },
            }
        );
        // Lc0 allows zero and negative values.
        assert_eq!(
            option("option name TaskWorkers type spin default -1 min -1 max 128"),
            UciOption {
                name: "TaskWorkers".into(),
                kind: UciOptionKind::Spin {
                    default: -1,
                    min: -1,
                    max: 128,
                },
            }
        );
    }

    #[test]
    fn parses_check_options() {
        assert_eq!(
            option("option name Ponder type check default false"),
            UciOption {
                name: "Ponder".into(),
                kind: UciOptionKind::Check { default: false },
            }
        );
        assert_eq!(
            option("option name UCI_Chess960 type check default true"),
            UciOption {
                name: "UCI_Chess960".into(),
                kind: UciOptionKind::Check { default: true },
            }
        );
    }

    #[test]
    fn parses_combo_options_with_every_variant() {
        assert_eq!(
            option("option name Backend type combo default cudnn var cudnn var blas var \"onnx (CPU)\""),
            UciOption {
                name: "Backend".into(),
                kind: UciOptionKind::Combo {
                    default: "cudnn".into(),
                    vars: vec!["cudnn".into(), "blas".into(), "\"onnx (CPU)\"".into()],
                },
            }
        );
        assert_eq!(
            option("option name ScoreType type combo default WDL_mu var centipawn var WDL_mu"),
            UciOption {
                name: "ScoreType".into(),
                kind: UciOptionKind::Combo {
                    default: "WDL_mu".into(),
                    vars: vec!["centipawn".into(), "WDL_mu".into()],
                },
            }
        );
    }

    #[test]
    fn parses_string_options_including_empty_and_spaced_defaults() {
        assert_eq!(
            option("option name Debug Log File type string default <empty>"),
            UciOption {
                name: "Debug Log File".into(),
                kind: UciOptionKind::String {
                    default: "<empty>".into(),
                },
            }
        );
        // Lc0 emits an empty default with a trailing space.
        assert_eq!(
            option("option name LogFile type string default "),
            UciOption {
                name: "LogFile".into(),
                kind: UciOptionKind::String {
                    default: String::new(),
                },
            }
        );
        assert_eq!(
            option("option name WeightsFile type string default /nets/BT4 weights.pb.gz"),
            UciOption {
                name: "WeightsFile".into(),
                kind: UciOptionKind::String {
                    default: "/nets/BT4 weights.pb.gz".into(),
                },
            }
        );
        // A string option may have no default at all.
        assert_eq!(
            option("option name SyzygyPath type string"),
            UciOption {
                name: "SyzygyPath".into(),
                kind: UciOptionKind::String {
                    default: String::new(),
                },
            }
        );
    }

    #[test]
    fn parses_button_options_as_actions() {
        assert_eq!(
            option("option name Clear Hash type button"),
            UciOption {
                name: "Clear Hash".into(),
                kind: UciOptionKind::Button,
            }
        );
    }

    #[test]
    fn names_may_contain_spaces() {
        assert_eq!(
            option("option name Move Overhead type spin default 10 min 0 max 5000").name,
            "Move Overhead"
        );
        assert_eq!(
            option("option name Skill Level type spin default 20 min 0 max 20").name,
            "Skill Level"
        );
    }

    #[test]
    fn malformed_and_unknown_options_are_skipped() {
        // Unknown type: ignored, the handshake continues.
        assert_eq!(
            parse_option("option name Weird type frobnicator default x"),
            None
        );
        // Missing required bounds.
        assert_eq!(parse_option("option name Broken type spin default 1"), None);
        assert_eq!(
            parse_option("option name Broken type spin default 1 min 1"),
            None
        );
        // Non-numeric bounds.
        assert_eq!(
            parse_option("option name Broken type spin default x min 1 max 2"),
            None
        );
        // Empty name.
        assert_eq!(
            parse_option("option name  type spin default 1 min 1 max 2"),
            None
        );
        // Not an option line at all.
        assert_eq!(parse_option("info depth 3 score cp 1"), None);
        // parse_line simply drops them as noise.
        assert_eq!(
            parse_line("option name Weird type frobnicator default x"),
            None
        );
    }

    #[test]
    fn option_lines_reach_the_line_parser() {
        assert_eq!(
            parse_line("option name Ponder type check default false"),
            Some(ParsedLine::Option(UciOption {
                name: "Ponder".into(),
                kind: UciOptionKind::Check { default: false },
            }))
        );
    }
}

//! UCI command formatting.
//!
//! Pure functions that turn structured intent into protocol lines. They never
//! touch a process; the caller owns writing and locking. Keeping the format
//! here makes every command the application can send reviewable in one place.

/// `go movetime N` for a positive limit, plain `go` (infinite) otherwise.
/// `None` (the frontend's Infinite) and `Some(0)` both mean unlimited.
pub fn go_command(movetime_ms: Option<u64>) -> String {
    match movetime_ms {
        Some(ms) if ms > 0 => format!("go movetime {ms}"),
        _ => "go".to_string(),
    }
}

/// `go` limits for batch analysis. Depth takes precedence over nodes, which
/// takes precedence over movetime, matching the analysis policy acceptance
/// order. A non-positive limit is ignored.
pub fn go_command_limits(
    movetime_ms: Option<u64>,
    depth: Option<u32>,
    nodes: Option<u64>,
) -> String {
    if let Some(depth) = depth.filter(|depth| *depth > 0) {
        return format!("go depth {depth}");
    }
    if let Some(nodes) = nodes.filter(|nodes| *nodes > 0) {
        return format!("go nodes {nodes}");
    }
    go_command(movetime_ms)
}

/// `setoption name <name> value <value>` for value-bearing options.
///
/// The name must be the engine's own announced spelling (option names are
/// case-sensitive in UCI) and the value must already be validated against the
/// discovered schema. Control characters are rejected so a value can never
/// smuggle in an extra protocol line.
pub fn setoption(name: &str, value: &str) -> Result<String, String> {
    validate_name(name)?;
    if value.chars().any(char::is_control) {
        return Err("engine option value must not contain control characters".into());
    }
    Ok(format!("setoption name {name} value {value}"))
}

/// `setoption name <name>` for button options, which are actions without a
/// value (e.g. `setoption name Clear Hash`).
pub fn setoption_button(name: &str) -> Result<String, String> {
    validate_name(name)?;
    Ok(format!("setoption name {name}"))
}

fn validate_name(name: &str) -> Result<(), String> {
    if name.trim().is_empty() {
        return Err("engine option name is required".into());
    }
    if name.chars().any(char::is_control) {
        return Err("engine option name must not contain control characters".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn go_command_maps_movetime_to_correct_go() {
        assert_eq!(go_command(None), "go");
        assert_eq!(go_command(Some(0)), "go");
        assert_eq!(go_command(Some(2000)), "go movetime 2000");
    }

    #[test]
    fn go_command_limits_prefer_depth_then_nodes_then_movetime() {
        assert_eq!(go_command_limits(None, None, None), "go");
        assert_eq!(
            go_command_limits(Some(2000), None, None),
            "go movetime 2000"
        );
        assert_eq!(go_command_limits(Some(2000), Some(20), None), "go depth 20");
        assert_eq!(
            go_command_limits(None, None, Some(500000)),
            "go nodes 500000"
        );
        assert_eq!(
            go_command_limits(Some(2000), Some(0), None),
            "go movetime 2000"
        );
    }

    #[test]
    fn setoption_formats_value_commands() {
        assert_eq!(
            setoption("Threads", "8").unwrap(),
            "setoption name Threads value 8"
        );
        assert_eq!(
            setoption("Move Overhead", "10").unwrap(),
            "setoption name Move Overhead value 10"
        );
        assert_eq!(
            setoption("SyzygyPath", "/nets/syzygy 7men").unwrap(),
            "setoption name SyzygyPath value /nets/syzygy 7men"
        );
        assert_eq!(
            setoption_button("Clear Hash").unwrap(),
            "setoption name Clear Hash"
        );
    }

    #[test]
    fn setoption_rejects_empty_or_multiline_input() {
        assert!(setoption("", "1").unwrap_err().contains("required"));
        assert!(setoption("Threads", "8\nquit")
            .unwrap_err()
            .contains("control"));
        assert!(setoption_button("Clear\nHash")
            .unwrap_err()
            .contains("control"));
    }
}

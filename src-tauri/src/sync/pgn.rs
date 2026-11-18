// Small PGN-header helpers shared by the platform adapters.
//
// The adapters normally get the names and the play time from the platform's
// JSON. PGN is the fallback and the source of the external game id on Lichess,
// so both adapters need to read a header without parsing the movetext.

use super::time;

/// The value of a PGN header (`[White "…"]`), including headers whose value
/// contains a quote. Returns `None` for a malformed line.
pub fn header(pgn: &str, key: &str) -> Option<String> {
    let prefix = format!("[{key}");
    for line in pgn.lines() {
        let line = line.trim();
        let Some(rest) = line.strip_prefix(&prefix) else {
            continue;
        };
        let rest = rest.trim_start();
        if !rest.starts_with([' ', '\t', '"']) {
            continue;
        }
        let Some(rest) = rest.trim_start().strip_prefix('"') else {
            continue;
        };
        if let Some(end) = rest.rfind('"') {
            return Some(rest[..end].to_string());
        }
    }
    None
}

/// The game's UTC start time from `UTCDate`/`UTCTime`, falling back to
/// `Date` when the UTC headers are absent. `None` means the PGN has no usable
/// date (for example a game that has not been played yet).
pub fn played_at(pgn: &str) -> Option<i64> {
    let date = header(pgn, "UTCDate").or_else(|| header(pgn, "Date"))?;
    let seconds = date_to_epoch(&date)?;
    let time = header(pgn, "UTCTime")
        .and_then(|time| time_to_seconds(&time))
        .unwrap_or(0);
    Some(seconds + time)
}

fn date_to_epoch(date: &str) -> Option<i64> {
    let mut parts = date.split('.');
    let year: i64 = parts.next()?.parse().ok()?;
    let month: u32 = parts.next()?.parse().ok()?;
    let day: u32 = parts.next()?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(time::days_from_civil(year, month, day) * 86_400)
}

fn time_to_seconds(time: &str) -> Option<i64> {
    let mut parts = time.split(':');
    let hours: i64 = parts.next()?.parse().ok()?;
    let minutes: i64 = parts.next()?.parse().ok()?;
    let seconds: i64 = parts.next()?.parse().ok()?;
    if hours > 23 || minutes > 59 || seconds > 59 {
        return None;
    }
    Some(hours * 3600 + minutes * 60 + seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn headers_are_read_without_parsing_movetext() {
        let pgn = "[Event \"Let's Play!\"]\n[White \"erik\"]\n[Black \"O'Brien\"]\n\n1. e4 1-0";
        assert_eq!(header(pgn, "Event").as_deref(), Some("Let's Play!"));
        assert_eq!(header(pgn, "White").as_deref(), Some("erik"));
        assert_eq!(header(pgn, "Black").as_deref(), Some("O'Brien"));
        assert_eq!(header(pgn, "Missing"), None);
    }

    #[test]
    fn a_played_at_prefers_utc_and_falls_back_to_the_date() {
        assert_eq!(
            played_at("[UTCDate \"2026.09.02\"]\n[UTCTime \"12:34:56\"]\n\n1. e4"),
            Some(1_788_352_496)
        );
        assert_eq!(
            played_at("[Date \"2026.09.02\"]\n\n1. e4"),
            Some(1_788_307_200)
        );
        assert_eq!(played_at("[Date \"2026.13.02\"]\n\n1. e4"), None);
        assert_eq!(played_at("1. e4"), None);
    }
}

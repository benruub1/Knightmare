// UTC calendar helpers shared by the platform adapters.
//
// Chess.com returns games in monthly archives, so the synchroniser needs a
// month as both a cursor (`2026-09`) and a time range. Lichess returns epoch
// seconds and the PGN fallback needs to turn `UTCDate`/`UTCTime` into a
// timestamp. The date arithmetic is Howard Hinnant's civil-calendar algorithm;
// it is exact for every date the app can encounter and needs no date crate.

/// Days since 1970-01-01 for a civil date. `month` is 1-based.
pub fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = year - i64::from(month <= 2);
    let era = if year >= 0 { year } else { year - 399 } / 400;
    let year_of_era = year - era * 400;
    let day_of_year = (153 * i64::from(if month > 2 { month - 3 } else { month + 9 }) + 2) / 5
        + i64::from(day)
        - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    era * 146_097 + day_of_era - 719_468
}

/// Civil date `(year, month, day)` for a number of days since 1970-01-01.
pub fn civil_from_days(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_index = (5 * day_of_year + 2) / 153;
    let day = (day_of_year - (153 * month_index + 2) / 5 + 1) as u32;
    let month = if month_index < 10 {
        month_index + 3
    } else {
        month_index - 9
    } as u32;
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// The UTC year and month containing an epoch second.
pub fn month_of_epoch(seconds: i64) -> (i64, u32) {
    let (year, month, _) = civil_from_days(seconds.div_euclid(86_400));
    (year, month)
}

/// The first second of a month.
pub fn month_start_epoch(year: i64, month: u32) -> i64 {
    days_from_civil(year, month, 1) * 86_400
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_dates_round_trip() {
        for &(year, month, day) in &[
            (1970, 1, 1),
            (2000, 2, 29),
            (2007, 7, 9),
            (2026, 9, 2),
            (2026, 12, 31),
            (1969, 12, 31),
        ] {
            let days = days_from_civil(year, month, day);
            assert_eq!(civil_from_days(days), (year, month, day));
        }
    }

    #[test]
    fn epoch_seconds_map_to_their_utc_month() {
        // 2007-07-09T05:11:12Z, the first Chess.com daily game's end time.
        assert_eq!(month_of_epoch(1_183_957_872), (2007, 7));
        assert_eq!(month_of_epoch(0), (1970, 1));
        // 1969-12-31T23:59:59Z is still December 1969.
        assert_eq!(month_of_epoch(-1), (1969, 12));
    }

    #[test]
    fn a_month_starts_at_its_first_second() {
        assert_eq!(month_start_epoch(1970, 1), 0);
        assert_eq!(month_start_epoch(2026, 9), 1_788_220_800);
        assert_eq!(month_of_epoch(month_start_epoch(2026, 9)), (2026, 9));
        assert_eq!(month_of_epoch(month_start_epoch(2026, 9) - 1), (2026, 8));
    }
}

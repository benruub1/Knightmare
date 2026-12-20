// Advanced game filters: a structured, validated condition list compiled to
// parameterized SQL.
//
// The frontend never sends SQL. Each condition names one allowlisted field and
// one operator that is valid for that field's data type; every value is
// validated here (the frontend validates too, for UX, but this module is the
// authority) and bound as a query parameter. Field definitions are also
// served to the UI by `db_filter_schema`, so labels/operators/options come
// from this single source instead of being duplicated in TypeScript.
//
// Representation (AND-only today, group-shaped for future AND/OR support):
//
//   { "logic": "and",
//     "conditions": [
//       { "field": "whiteRating", "operator": "greaterThan", "value": 1800 },
//       { "field": "opening", "operator": "startsWith", "value": "Sicilian" },
//       { "field": "whitePlayer", "operator": "is", "value": { "playerId": "…" } } ] }

use rusqlite::ToSql;
use serde_json::Value;

use super::types::{AdvancedCondition, AdvancedFilterGroup, FilterFieldDef};
use super::{escape_like, normalize_name};

pub const TYPE_TEXT: &str = "text";
pub const TYPE_NUMBER: &str = "number";
pub const TYPE_DATE: &str = "date";
pub const TYPE_SELECT: &str = "select";
pub const TYPE_ENTITY: &str = "entity";

const TEXT_OPS: &[&str] = &[
    "is",
    "isNot",
    "contains",
    "notContains",
    "startsWith",
    "endsWith",
    "isEmpty",
    "isNotEmpty",
];
const NUMBER_OPS: &[&str] = &[
    "equals",
    "notEquals",
    "greaterThan",
    "greaterThanOrEqual",
    "lessThan",
    "lessThanOrEqual",
    "between",
    "isEven",
    "isOdd",
    "divisibleBy",
    "notDivisibleBy",
    "isEmpty",
    "isNotEmpty",
];
const DATE_OPS: &[&str] = &["on", "before", "after", "between"];
const SELECT_OPS: &[&str] = &["is", "isNot", "isOneOf", "isNotOneOf", "isEmpty", "isNotEmpty"];
const ENTITY_OPS: &[&str] = &[
    "is",
    "isNot",
    "contains",
    "notContains",
    "startsWith",
    "endsWith",
    "isEmpty",
    "isNotEmpty",
];

const RESULT_OPTIONS: &[&str] = &["1-0", "0-1", "1/2-1/2", "*"];
const TIME_CATEGORY_OPTIONS: &[&str] = &[
    "bullet",
    "blitz",
    "rapid",
    "classical",
    "correspondence",
    "untimed",
    "unknown",
];
const SOURCE_TYPE_OPTIONS: &[&str] = &["internal", "pgn", "online"];
const PLATFORM_OPTIONS: &[&str] = &["lichess", "chesscom"];
const CLASSIFICATION_OPTIONS: &[&str] = &["otb", "online"];

struct FieldSpec {
    id: &'static str,
    label: &'static str,
    data_type: &'static str,
    operators: &'static [&'static str],
    options: &'static [&'static str],
    /// Value source for the UI's suggestion list: a library column id
    /// served by `db_game_column_values`, or "player" for the player index.
    autocomplete: Option<&'static str>,
    /// Minimum / maximum for numeric values.
    range: Option<(i64, i64)>,
}

const FIELDS: &[FieldSpec] = &[
    FieldSpec { id: "whitePlayer", label: "White player", data_type: TYPE_ENTITY, operators: ENTITY_OPS, options: &[], autocomplete: Some("player"), range: None },
    FieldSpec { id: "blackPlayer", label: "Black player", data_type: TYPE_ENTITY, operators: ENTITY_OPS, options: &[], autocomplete: Some("player"), range: None },
    FieldSpec { id: "whiteName", label: "White name (PGN)", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: None, range: None },
    FieldSpec { id: "blackName", label: "Black name (PGN)", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: None, range: None },
    FieldSpec { id: "whiteRating", label: "White rating", data_type: TYPE_NUMBER, operators: NUMBER_OPS, options: &[], autocomplete: None, range: Some((0, 4000)) },
    FieldSpec { id: "blackRating", label: "Black rating", data_type: TYPE_NUMBER, operators: NUMBER_OPS, options: &[], autocomplete: None, range: Some((0, 4000)) },
    FieldSpec { id: "result", label: "Result", data_type: TYPE_SELECT, operators: SELECT_OPS, options: RESULT_OPTIONS, autocomplete: None, range: None },
    FieldSpec { id: "date", label: "Date", data_type: TYPE_DATE, operators: DATE_OPS, options: &[], autocomplete: None, range: None },
    FieldSpec { id: "event", label: "Event", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: Some("event"), range: None },
    FieldSpec { id: "site", label: "Site", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: None, range: None },
    FieldSpec { id: "round", label: "Round", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: None, range: None },
    FieldSpec { id: "eco", label: "ECO", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: Some("eco"), range: None },
    FieldSpec { id: "opening", label: "Opening", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: Some("opening"), range: None },
    FieldSpec { id: "plies", label: "Plies", data_type: TYPE_NUMBER, operators: NUMBER_OPS, options: &[], autocomplete: None, range: Some((0, 100_000)) },
    FieldSpec { id: "moves", label: "Moves", data_type: TYPE_NUMBER, operators: NUMBER_OPS, options: &[], autocomplete: None, range: Some((0, 100_000)) },
    FieldSpec { id: "openingPly", label: "Opening ply", data_type: TYPE_NUMBER, operators: NUMBER_OPS, options: &[], autocomplete: None, range: Some((0, 100_000)) },
    FieldSpec { id: "timeControl", label: "Time control", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: Some("timeControl"), range: None },
    FieldSpec { id: "timeCategory", label: "Time category", data_type: TYPE_SELECT, operators: SELECT_OPS, options: TIME_CATEGORY_OPTIONS, autocomplete: None, range: None },
    FieldSpec { id: "sourceType", label: "Source type", data_type: TYPE_SELECT, operators: SELECT_OPS, options: SOURCE_TYPE_OPTIONS, autocomplete: None, range: None },
    FieldSpec { id: "sourceLabel", label: "Source detail", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: Some("sourceDetail"), range: None },
    FieldSpec { id: "sourcePlatform", label: "Online platform", data_type: TYPE_SELECT, operators: SELECT_OPS, options: PLATFORM_OPTIONS, autocomplete: None, range: None },
    FieldSpec { id: "classification", label: "Game classification", data_type: TYPE_SELECT, operators: SELECT_OPS, options: CLASSIFICATION_OPTIONS, autocomplete: None, range: None },
    FieldSpec { id: "comments", label: "Game comment", data_type: TYPE_TEXT, operators: TEXT_OPS, options: &[], autocomplete: None, range: None },
];

fn spec(field: &str) -> Option<&'static FieldSpec> {
    FIELDS.iter().find(|spec| spec.id == field)
}

/// The field/operator schema served to the frontend.
pub fn schema() -> Vec<FilterFieldDef> {
    FIELDS
        .iter()
        .map(|spec| FilterFieldDef {
            id: spec.id.to_string(),
            label: spec.label.to_string(),
            data_type: spec.data_type.to_string(),
            operators: spec.operators.iter().map(|op| op.to_string()).collect(),
            options: spec.options.iter().map(|op| op.to_string()).collect(),
            autocomplete: spec.autocomplete.map(str::to_string),
        })
        .collect()
}

/// Base SQL expression of a plain (non-entity) field.
fn base_expr(field: &str) -> Option<&'static str> {
    Some(match field {
        "whiteName" => "(SELECT gp.original_name FROM game_participants gp \
                        WHERE gp.game_id = g.id AND gp.color = 'white')",
        "blackName" => "(SELECT gp.original_name FROM game_participants gp \
                        WHERE gp.game_id = g.id AND gp.color = 'black')",
        "whiteRating" => "g.white_elo",
        "blackRating" => "g.black_elo",
        "result" => "g.result",
        "date" => "g.date",
        "event" => "g.event",
        "site" => "g.site",
        "round" => "g.round",
        "eco" => "g.eco",
        "opening" => "g.opening",
        "plies" => "g.ply_count",
        "moves" => "((g.ply_count + 1) / 2)",
        "openingPly" => "g.opening_ply",
        "timeControl" => "g.time_control_raw",
        "timeCategory" => "g.time_control_category",
        "sourceType" => "(SELECT gs.source_kind FROM game_sources gs \
                          WHERE gs.game_id = g.id \
                          ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 \
                                   WHEN 'pgn' THEN 1 ELSE 2 END, gs.created_at, gs.id LIMIT 1)",
        "sourceLabel" => "(SELECT gs.source_label FROM game_sources gs \
                          WHERE gs.game_id = g.id \
                          ORDER BY CASE gs.source_kind WHEN 'online' THEN 0 \
                                   WHEN 'pgn' THEN 1 ELSE 2 END, gs.created_at, gs.id LIMIT 1)",
        "sourcePlatform" => "g.source_platform",
        "classification" => "g.classification",
        "comments" => "g.comments",
        _ => return None,
    })
}

fn as_i64(value: &Value) -> Option<i64> {
    match value {
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().filter(|f| f.fract() == 0.0).map(|f| f as i64)),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn as_text(value: &Value) -> Option<&str> {
    value.as_str().map(str::trim).filter(|s| !s.is_empty())
}

fn as_list(value: &Value) -> Option<Vec<String>> {
    value
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_string))
                .filter(|item| !item.trim().is_empty())
                .collect()
        })
        .filter(|items: &Vec<String>| !items.is_empty())
}

fn bound<'a>(value: &'a Value, key: &str) -> Option<&'a Value> {
    value.get(key)
}

fn checked_number(spec: &FieldSpec, value: &Value) -> Result<i64, String> {
    let number = as_i64(value)
        .ok_or_else(|| format!("{} needs a whole number", spec.label))?;
    if let Some((min, max)) = spec.range {
        if number < min || number > max {
            return Err(format!(
                "{} must be between {min} and {max}",
                spec.label
            ));
        }
    }
    Ok(number)
}

fn require_text(value: &Value, what: &str) -> Result<String, String> {
    as_text(value)
        .map(str::to_string)
        .ok_or_else(|| format!("{what} requires a value"))
}

fn normalized(expr: &str) -> String {
    super::collections::sql_normalized(expr)
}

fn push_text(
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
    expr: &str,
    op: &str,
    value: &Value,
) -> Result<(), String> {
    let norm = normalized(expr);
    match op {
        "isEmpty" => {
            sql.push_str(&format!(" AND ({expr} IS NULL OR TRIM(CAST({expr} AS TEXT)) = '')"));
            Ok(())
        }
        "isNotEmpty" => {
            sql.push_str(&format!(
                " AND ({expr} IS NOT NULL AND TRIM(CAST({expr} AS TEXT)) <> '')"
            ));
            Ok(())
        }
        _ => {
            let text = normalize_name(&require_text(value, "text filter")?);
            match op {
                "is" | "isNot" => {
                    let cmp = if op == "is" { "=" } else { "<>" };
                    sql.push_str(&format!(" AND COALESCE({norm}, '') {cmp} ?"));
                    params.push(Box::new(text));
                }
                "contains" | "notContains" | "startsWith" | "endsWith" => {
                    let pattern = match op {
                        "startsWith" => format!("{}%", escape_like(&text)),
                        "endsWith" => format!("%{}", escape_like(&text)),
                        _ => format!("%{}%", escape_like(&text)),
                    };
                    let not = if op == "notContains" { "NOT " } else { "" };
                    sql.push_str(&format!(
                        " AND COALESCE({norm}, '') {not}LIKE ? ESCAPE '\\'"
                    ));
                    params.push(Box::new(pattern));
                }
                other => return Err(format!("unsupported text operator '{other}'")),
            }
            Ok(())
        }
    }
}

fn push_number(
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
    spec: &FieldSpec,
    expr: &str,
    op: &str,
    value: &Value,
) -> Result<(), String> {
    let cast = format!("CAST({expr} AS INTEGER)");
    match op {
        "isEmpty" => {
            sql.push_str(&format!(" AND {expr} IS NULL"));
            Ok(())
        }
        "isNotEmpty" => {
            sql.push_str(&format!(" AND {expr} IS NOT NULL"));
            Ok(())
        }
        "isEven" => {
            sql.push_str(&format!(" AND {expr} IS NOT NULL AND {cast} % 2 = 0"));
            Ok(())
        }
        "isOdd" => {
            sql.push_str(&format!(" AND {expr} IS NOT NULL AND {cast} % 2 <> 0"));
            Ok(())
        }
        "divisibleBy" | "notDivisibleBy" => {
            let divisor = checked_number(spec, value)?;
            if divisor == 0 {
                return Err("the divisor cannot be zero".into());
            }
            let cmp = if op == "divisibleBy" { "=" } else { "<>" };
            sql.push_str(&format!(
                " AND {expr} IS NOT NULL AND {cast} % ? {cmp} 0"
            ));
            params.push(Box::new(divisor));
            Ok(())
        }
        "between" => {
            let from = bound(value, "from")
                .ok_or_else(|| format!("{} between needs a minimum", spec.label))?;
            let to = bound(value, "to")
                .ok_or_else(|| format!("{} between needs a maximum", spec.label))?;
            let from = checked_number(spec, from)?;
            let to = checked_number(spec, to)?;
            if from > to {
                return Err(format!("{}: the minimum exceeds the maximum", spec.label));
            }
            sql.push_str(&format!(" AND {cast} BETWEEN ? AND ?"));
            params.push(Box::new(from));
            params.push(Box::new(to));
            Ok(())
        }
        "equals" | "notEquals" | "greaterThan" | "greaterThanOrEqual" | "lessThan"
        | "lessThanOrEqual" => {
            let number = checked_number(spec, value)?;
            let cmp = match op {
                "equals" => "=",
                "notEquals" => "<>",
                "greaterThan" => ">",
                "greaterThanOrEqual" => ">=",
                "lessThan" => "<",
                _ => "<=",
            };
            sql.push_str(&format!(" AND {cast} {cmp} ?"));
            params.push(Box::new(number));
            Ok(())
        }
        other => Err(format!("unsupported numeric operator '{other}'")),
    }
}

fn push_date(
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
    spec: &FieldSpec,
    op: &str,
    value: &Value,
) -> Result<(), String> {
    // Same possible-range semantics as the basic date bounds: a partial PGN
    // date ("2024", "2024.??.??") matches when its possible range intersects
    // the requested range, and undated games never match a date condition.
    let parse = |text: &str| {
        super::collections::parse_date_bound(text)
            .map_err(|_| format!("{} needs a valid date (YYYY.MM.DD)", spec.label))
    };
    let date_lo = super::collections::DATE_LO;
    let date_hi = super::collections::DATE_HI;
    match op {
        "on" => {
            let (from, to) = parse(&require_text(value, "date")?)?;
            sql.push_str(&format!(" AND {date_hi} >= ? AND {date_lo} <= ?"));
            params.push(Box::new(from));
            params.push(Box::new(to));
        }
        "before" => {
            let (from, _) = parse(&require_text(value, "date")?)?;
            sql.push_str(&format!(" AND {date_lo} < ?"));
            params.push(Box::new(from));
        }
        "after" => {
            let (_, to) = parse(&require_text(value, "date")?)?;
            sql.push_str(&format!(" AND {date_hi} > ?"));
            params.push(Box::new(to));
        }
        "between" => {
            let from_text = bound(value, "from")
                .and_then(|v| v.as_str())
                .ok_or("date between needs a start date")?;
            let to_text = bound(value, "to")
                .and_then(|v| v.as_str())
                .ok_or("date between needs an end date")?;
            let (from, _) = parse(from_text)?;
            let (_, to) = parse(to_text)?;
            if from > to {
                return Err("the start date is after the end date".into());
            }
            sql.push_str(&format!(" AND {date_hi} >= ? AND {date_lo} <= ?"));
            params.push(Box::new(from));
            params.push(Box::new(to));
        }
        other => return Err(format!("unsupported date operator '{other}'")),
    }
    Ok(())
}

fn push_select(
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
    spec: &FieldSpec,
    expr: &str,
    op: &str,
    value: &Value,
) -> Result<(), String> {
    let known = |text: &str| spec.options.contains(&text);
    match op {
        "isEmpty" => {
            sql.push_str(&format!(" AND ({expr} IS NULL OR TRIM(CAST({expr} AS TEXT)) = '')"));
        }
        "isNotEmpty" => {
            sql.push_str(&format!(
                " AND ({expr} IS NOT NULL AND TRIM(CAST({expr} AS TEXT)) <> '')"
            ));
        }
        "is" | "isNot" => {
            let text = require_text(value, spec.label)?;
            if !known(&text) {
                return Err(format!("unknown {} option '{text}'", spec.label));
            }
            let cmp = if op == "is" { "=" } else { "<>" };
            sql.push_str(&format!(" AND COALESCE({expr}, '') {cmp} ?"));
            params.push(Box::new(text));
        }
        "isOneOf" | "isNotOneOf" => {
            let items = as_list(value)
                .ok_or_else(|| format!("{} needs at least one selected option", spec.label))?;
            for item in &items {
                if !known(item) {
                    return Err(format!("unknown {} option '{item}'", spec.label));
                }
            }
            let placeholders = vec!["?"; items.len()].join(", ");
            let not = if op == "isNotOneOf" { "NOT " } else { "" };
            sql.push_str(&format!(
                " AND COALESCE({expr}, '') {not}IN ({placeholders})"
            ));
            for item in items {
                params.push(Box::new(item));
            }
        }
        other => return Err(format!("unsupported option operator '{other}'")),
    }
    Ok(())
}

fn push_entity(
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
    spec: &FieldSpec,
    op: &str,
    value: &Value,
) -> Result<(), String> {
    let color = if spec.id == "whitePlayer" { "white" } else { "black" };
    let name_norm = "LOWER(TRIM(gp.original_name))";
    let matches = |pattern_op: &str| -> String {
        let _ = pattern_op;
        format!(
            "EXISTS (SELECT 1 FROM game_participants gp \
               LEFT JOIN players p ON p.id = gp.player_id \
              WHERE gp.game_id = g.id AND gp.color = '{color}' AND ( \
                {name_norm} LIKE ? ESCAPE '\\' \
                OR LOWER(TRIM(COALESCE(p.name, ''))) LIKE ? ESCAPE '\\' \
                OR EXISTS (SELECT 1 FROM player_identities pi \
                            WHERE pi.player_id = gp.player_id \
                              AND pi.name_norm LIKE ? ESCAPE '\\')))"
        )
    };
    match op {
        "is" | "isNot" => {
            let player_id = value
                .get("playerId")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|id| !id.is_empty())
                .ok_or_else(|| format!("{} needs a selected player", spec.label))?;
            let not = if op == "isNot" { "NOT " } else { "" };
            sql.push_str(&format!(
                " AND {not}EXISTS (SELECT 1 FROM game_participants gp \
                  WHERE gp.game_id = g.id AND gp.color = '{color}' AND gp.player_id = ?)"
            ));
            params.push(Box::new(player_id.to_string()));
        }
        "isEmpty" | "isNotEmpty" => {
            let predicate = format!(
                "EXISTS (SELECT 1 FROM game_participants gp \
                  WHERE gp.game_id = g.id AND gp.color = '{color}' \
                    AND (gp.player_id IS NOT NULL OR TRIM(gp.original_name) <> ''))"
            );
            if op == "isEmpty" {
                sql.push_str(&format!(" AND NOT {predicate}"));
            } else {
                sql.push_str(&format!(" AND {predicate}"));
            }
        }
        "contains" | "notContains" | "startsWith" | "endsWith" => {
            let text = normalize_name(&require_text(value, "player text")?);
            let pattern = match op {
                "startsWith" => format!("{}%", escape_like(&text)),
                "endsWith" => format!("%{}", escape_like(&text)),
                _ => format!("%{}%", escape_like(&text)),
            };
            let clause = matches(op);
            if op == "notContains" {
                sql.push_str(&format!(" AND NOT {clause}"));
            } else {
                sql.push_str(&format!(" AND {clause}"));
            }
            for _ in 0..3 {
                params.push(Box::new(pattern.clone()));
            }
        }
        other => return Err(format!("unsupported player operator '{other}'")),
    }
    Ok(())
}

/// Validate one condition and append its SQL. Validation and generation are
/// deliberately one pass so an operator can never be accepted without a
/// well-defined clause.
fn apply_condition(
    condition: &AdvancedCondition,
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
) -> Result<(), String> {
    let spec = spec(&condition.field)
        .ok_or_else(|| format!("unsupported filter field '{}'", condition.field))?;
    if !spec.operators.contains(&condition.operator.as_str()) {
        return Err(format!(
            "operator '{}' is not valid for {}",
            condition.operator, spec.label
        ));
    }
    let value = condition.value.clone().unwrap_or(Value::Null);
    match spec.data_type {
        TYPE_ENTITY => push_entity(sql, params, spec, &condition.operator, &value),
        _ => {
            let expr = base_expr(spec.id)
                .ok_or_else(|| format!("unsupported filter field '{}'", spec.id))?;
            match spec.data_type {
                TYPE_TEXT => push_text(sql, params, expr, &condition.operator, &value),
                TYPE_NUMBER => push_number(sql, params, spec, expr, &condition.operator, &value),
                TYPE_DATE => push_date(sql, params, spec, &condition.operator, &value),
                TYPE_SELECT => push_select(sql, params, spec, expr, &condition.operator, &value),
                other => Err(format!("unsupported filter type '{other}'")),
            }
        }
    }
}

/// Append every condition of the group with AND. Only "and" logic is
/// accepted today; the group shape leaves room for OR later.
pub fn apply(
    group: &AdvancedFilterGroup,
    sql: &mut String,
    params: &mut Vec<Box<dyn ToSql>>,
) -> Result<(), String> {
    if let Some(logic) = &group.logic {
        if !logic.eq_ignore_ascii_case("and") {
            return Err(format!("unsupported filter logic '{logic}'"));
        }
    }
    for condition in &group.conditions {
        apply_condition(condition, sql, params)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_schema_is_complete_and_consistent() {
        let fields = schema();
        let ids: Vec<&str> = fields.iter().map(|f| f.id.as_str()).collect();
        let unique: std::collections::HashSet<&str> = ids.iter().copied().collect();
        assert_eq!(unique.len(), ids.len(), "field ids are unique");
        for field in &fields {
            assert!(!field.operators.is_empty(), "{} has operators", field.id);
            if field.data_type == TYPE_SELECT {
                assert!(!field.options.is_empty(), "{} has options", field.id);
            }
            if field.data_type == TYPE_ENTITY {
                assert_eq!(field.autocomplete.as_deref(), Some("player"));
            }
            // Every field has a SQL clause (entity fields have their own).
            if field.data_type != TYPE_ENTITY {
                assert!(base_expr(&field.id).is_some(), "{} has an expression", field.id);
            }
        }
    }
}

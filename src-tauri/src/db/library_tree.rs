// Virtual library hierarchy built from game metadata and user collections.
//
// All counts are SQL aggregates; no game bodies (or game lists) are loaded
// into Rust just to render counts. OTB/Online/provider nodes are virtual and
// derived from `games.classification` and `games.source_platform`. User
// collections come from `game_collections.parent_id` and never become PGN
// files or synthetic game records.

use rusqlite::{params, Connection};

use super::providers;
use super::system_collections;
use super::types::{
    FolderCapabilities, LibraryTree, LibraryTreeFilter, LibraryTreeNode, LibraryTreeNodeMenu,
};

fn node(
    key: &str,
    label: impl Into<String>,
    node_type: &str,
    parent_key: Option<&str>,
    game_count: i64,
    direct_game_count: i64,
    filter: LibraryTreeFilter,
    connected: Option<bool>,
    capabilities: FolderCapabilities,
    children: Vec<LibraryTreeNode>,
) -> LibraryTreeNode {
    LibraryTreeNode {
        key: key.to_string(),
        label: label.into(),
        node_type: node_type.to_string(),
        parent_key: parent_key.map(str::to_string),
        game_count,
        direct_game_count,
        filter,
        connected,
        capabilities,
        menu: None,
        children,
    }
}

#[derive(Clone)]
struct RawCollection {
    id: String,
    name: String,
    parent_id: Option<String>,
    provider_id: Option<String>,
    classification: Option<String>,
    /// Games stored directly in this collection.
    count: i64,
    /// Direct games plus all descendant folders' direct games.
    subtree_count: i64,
    capabilities: FolderCapabilities,
}

fn count(conn: &Connection, sql: &str, params: &[&dyn rusqlite::ToSql]) -> Result<i64, String> {
    conn.query_row(sql, params, |row| row.get(0))
        .map_err(|e| e.to_string())
}

fn count_all(conn: &Connection) -> Result<i64, String> {
    count(conn, "SELECT COUNT(*) FROM games", &[])
}

fn count_classification(conn: &Connection, classification: &str) -> Result<i64, String> {
    count(
        conn,
        "SELECT COUNT(*) FROM games WHERE classification = ?1",
        &[&classification],
    )
}

fn collection_children(
    parent: Option<&str>,
    provider_id: Option<&str>,
    parent_key: Option<&str>,
    raw: &[RawCollection],
) -> Vec<LibraryTreeNode> {
    raw.iter()
        .filter(|item| {
            // Only visible folders appear in the logical UI hierarchy;
            // hidden internal storage never becomes a selectable node.
            item.capabilities.visible
                && item.parent_id.as_deref() == parent
                && item.provider_id.as_deref() == provider_id
        })
        .map(|item| {
            let key = format!("collection:{}", item.id);
            let mut result = node(
                &key,
                item.name.clone(),
                "collection",
                parent_key,
                item.subtree_count,
                item.count,
                LibraryTreeFilter {
                    collection_ids: Some(vec![item.id.clone()]),
                    classification: item.classification.clone(),
                    provider_ids: item.provider_id.as_ref().map(|id| vec![id.clone()]),
                    ..LibraryTreeFilter::default()
                },
                None,
                item.capabilities.clone(),
                // Nested folders keep the parent's provider scope, so the
                // recursion must pass it through instead of assuming Custom.
                collection_children(
                    Some(&item.id),
                    item.provider_id.as_deref(),
                    Some(&key),
                    raw,
                ),
            );
            result.menu = Some(LibraryTreeNodeMenu {
                kind: "collection".into(),
                id: item.id.clone(),
                classification: None,
                system: false,
                platform: None,
            });
            result
        })
        .collect()
}

fn provider_nodes(
    conn: &Connection,
    classification: &str,
    raw: &[RawCollection],
) -> Result<Vec<LibraryTreeNode>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT p.id, p.name, p.is_system,
               (SELECT COUNT(*) FROM games g WHERE g.provider_id = p.id),
               p.can_contain_games, p.can_contain_subfolders, p.visible
               FROM providers p
              WHERE p.classification = ?1 AND p.id <> ?2
              ORDER BY p.is_system DESC,
                       CASE p.id WHEN 'provider-system-lichess' THEN 0
                                 WHEN 'provider-system-chesscom' THEN 1 ELSE 2 END,
                       p.created_at, p.name COLLATE NOCASE, p.id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![classification, providers::PROVIDER_OTB], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
                row.get::<_, i64>(3)?,
                FolderCapabilities {
                    can_contain_games: row.get::<_, i64>(4)? != 0,
                    can_contain_subfolders: row.get::<_, i64>(5)? != 0,
                    visible: row.get::<_, i64>(6)? != 0,
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut nodes = Vec::new();
    for row in rows {
        let (id, name, is_system, total, capabilities) = row.map_err(|e| e.to_string())?;
        if !capabilities.visible {
            continue;
        }
        let provider_key = format!("provider:{id}");
        let mut result = node(
            &provider_key,
            name,
            "provider",
            Some(classification),
            total,
            total,
            LibraryTreeFilter {
                classification: Some(classification.into()),
                provider_ids: Some(vec![id.clone()]),
                ..LibraryTreeFilter::default()
            },
            None,
            capabilities,
            collection_children(None, Some(&id), Some(&provider_key), raw),
        );
        result.menu = Some(LibraryTreeNodeMenu {
            kind: "provider".into(),
            id: id.clone(),
            classification: Some(classification.into()),
            system: is_system,
            platform: providers::platform_of(&id).map(str::to_string),
        });
        nodes.push(result);
    }
    Ok(nodes)
}

fn classification_root(
    conn: &Connection,
    classification: &str,
    raw: &[RawCollection],
) -> Result<LibraryTreeNode, String> {
    // The system collection name is persistent and renamable; the node key and
    // filter stay classification-based so renames never change behaviour.
    let system_id = if classification == "otb" {
        system_collections::SYSTEM_COLLECTION_OTB
    } else {
        system_collections::SYSTEM_COLLECTION_ONLINE
    };
    let label = conn
        .query_row(
            "SELECT name FROM system_collections WHERE id = ?1",
            params![system_id],
            |row| row.get::<_, String>(0),
        )
        .map_err(|e| e.to_string())?;
    let mut children = provider_nodes(conn, classification, raw)?;
    // Collections scoped to the classification itself (no provider) belong
    // under the OTB/Online heading rather than at the document root.
    for mut item in collection_children(None, None, Some(classification), raw) {
        if item.filter.classification.as_deref() == Some(classification) {
            item.parent_key = Some(classification.to_string());
            children.push(item);
        }
    }
    // The OTB provider node is hidden (the group is the destination), so its
    // folders are promoted to direct children of the OTB group.
    if classification == "otb" {
        children.extend(collection_children(
            None,
            Some(providers::PROVIDER_OTB),
            Some(classification),
            raw,
        ));
    }
    let mut result = node(
        classification,
        label,
        "group",
        None,
        count_classification(conn, classification)?,
        count_classification(conn, classification)?,
        LibraryTreeFilter {
            // The OTB group itself is the default OTB destination: the extra
            // provider node is hidden from the visible hierarchy.
            provider_ids: if classification == "otb" {
                Some(vec![providers::PROVIDER_OTB.into()])
            } else {
                None
            },
            ..LibraryTreeFilter::default()
        },
        None,
        // Group capabilities are explicit: OTB mirrors its (hidden) system
        // provider; Online is an organizational heading above its providers
        // and never a destination itself.
        if classification == "otb" {
            providers::get(conn, providers::PROVIDER_OTB)
                .map(|p| p.capabilities)
                .unwrap_or(FolderCapabilities::MIXED)
        } else {
            FolderCapabilities {
                can_contain_games: false,
                can_contain_subfolders: true,
                visible: true,
            }
        },
        children,
    );
    result.menu = Some(LibraryTreeNodeMenu {
        kind: "system-collection".into(),
        id: system_id.into(),
        classification: Some(classification.into()),
        system: true,
        platform: None,
    });
    Ok(result)
}

fn collections_raw(conn: &Connection) -> Result<Vec<RawCollection>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT c.id, c.name, c.parent_id, c.provider_id, c.classification,
               (SELECT COUNT(DISTINCT g.id) FROM games g
                 LEFT JOIN game_collection_games m ON m.game_id = g.id
                 WHERE g.collection_id = c.id OR m.collection_id = c.id),
               c.can_contain_games, c.can_contain_subfolders, c.visible
               FROM game_collections c
              ORDER BY c.name COLLATE NOCASE, c.id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<String>>(3)?,
                row.get::<_, Option<String>>(4)?,
                row.get::<_, i64>(5)?,
                FolderCapabilities {
                    can_contain_games: row.get::<_, i64>(6)? != 0,
                    can_contain_subfolders: row.get::<_, i64>(7)? != 0,
                    visible: row.get::<_, i64>(8)? != 0,
                },
            ))
        })
        .map_err(|e| e.to_string())?;
    let mut raw = Vec::new();
    for row in rows {
        let (id, name, parent_id, provider_id, classification, count, capabilities) =
            row.map_err(|e| e.to_string())?;
        raw.push(RawCollection {
            id,
            name,
            parent_id,
            provider_id,
            classification,
            count,
            subtree_count: count,
            capabilities,
        });
    }
    // Subtree totals: a folder's displayed count is its direct games plus
    // every descendant folder's direct games. Memoized DFS over the actual
    // parent links (any depth); a visiting guard keeps a corrupt cycle
    // from looping forever.
    fn subtree_total(
        raw: &[RawCollection],
        memo: &mut [Option<i64>],
        visiting: &mut [bool],
        index: usize,
    ) -> i64 {
        if let Some(total) = memo[index] {
            return total;
        }
        if visiting[index] {
            return raw[index].count;
        }
        visiting[index] = true;
        let mut total = raw[index].count;
        for (child_index, child) in raw.iter().enumerate() {
            if child.parent_id.as_deref() == Some(raw[index].id.as_str()) {
                total += subtree_total(raw, memo, visiting, child_index);
            }
        }
        visiting[index] = false;
        memo[index] = Some(total);
        total
    }
    let mut memo = vec![None; raw.len()];
    let mut visiting = vec![false; raw.len()];
    for index in 0..raw.len() {
        let total = subtree_total(&raw, &mut memo, &mut visiting, index);
        raw[index].subtree_count = total;
    }
    Ok(raw)
}

/// Build the complete library hierarchy. All counts are SQL aggregates over
/// distinct game ids, so shared games are not double-counted.
pub fn build(conn: &Connection) -> Result<LibraryTree, String> {
    let raw = collections_raw(conn)?;
    let mut roots = vec![node(
        "all",
        "All games",
        "all",
        None,
        count_all(conn)?,
        count_all(conn)?,
        LibraryTreeFilter::default(),
        None,
        FolderCapabilities {
            can_contain_games: false,
            can_contain_subfolders: false,
            visible: true,
        },
        Vec::new(),
    )];
    roots.push(classification_root(conn, "otb", &raw)?);
    roots.push(classification_root(conn, "online", &raw)?);
    // Only unscoped custom folders are document roots; classification-scoped
    // folders live under the OTB/Online headings.
    roots.extend(
        collection_children(None, None, None, &raw)
            .into_iter()
            .filter(|item| item.filter.classification.is_none()),
    );
    Ok(LibraryTree { roots })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::game_sources::PROVIDER_LICHESS as LICHESS_PLATFORM;
    use crate::db::providers::PROVIDER_LICHESS;
    use crate::db::types::OnlineAccountCreateInput;
    use crate::db::{collections, game_sources, open_test_db, players, OnlineAccountWithState};

    fn game(conn: &Connection, name: &str) -> String {
        conn.query_row(
            "INSERT INTO games (id, white_name, black_name, result, pgn, created_at, modified_at)
             VALUES (?1, 'White', 'Black', '1-0', '1. e4 1-0', 1, 1)
             RETURNING id",
            params![format!("g-{name}")],
            |row| row.get(0),
        )
        .unwrap()
    }

    fn account(conn: &Connection, platform: &str, username: &str) -> String {
        let player_id = players::create(conn, username, None).unwrap().id;
        crate::db::online_accounts::create(
            conn,
            &OnlineAccountCreateInput {
                player_id,
                platform: platform.into(),
                username: username.into(),
                platform_user_id: Some(format!("stable-{username}")),
                initial_historical_limit: None,
            },
        )
        .unwrap()
        .id
    }

    #[test]
    fn the_tree_groups_classification_provider_and_nested_collections() {
        let conn = open_test_db();
        let game_id = game(&conn, "one");
        conn.execute(
            "UPDATE games SET classification = 'online', source_platform = 'lichess', provider_id = 'provider-system-lichess' WHERE id = ?1",
            params![game_id],
        )
        .unwrap();
        let parent =
            collections::create_collection_with_parent(&conn, "Club", None, None, None).unwrap();
        let child = collections::create_collection_with_parent(
            &conn,
            "Team matches",
            None,
            None,
            Some(&parent.id),
        )
        .unwrap();
        collections::add_games_to_collection(&conn, &child.id, &[game_id.clone()]).unwrap();

        let tree = build(&conn).unwrap();
        let find = |key: &str| -> LibraryTreeNode {
            fn walk<'a>(key: &str, nodes: &'a [LibraryTreeNode]) -> Option<&'a LibraryTreeNode> {
                for node in nodes {
                    if node.key == key {
                        return Some(node);
                    }
                    if let Some(found) = walk(key, &node.children) {
                        return Some(found);
                    }
                }
                None
            }
            walk(key, &tree.roots)
                .unwrap_or_else(|| panic!("missing {key}"))
                .clone()
        };
        assert_eq!(find("all").game_count, 1);
        assert_eq!(find("otb").game_count, 0);
        assert_eq!(find("online").game_count, 1);
        assert_eq!(find(&format!("provider:{PROVIDER_LICHESS}")).game_count, 1);
        assert_eq!(find(&format!("collection:{}", child.id)).game_count, 1);
        assert_eq!(find(&format!("collection:{}", parent.id)).children.len(), 1);
        assert_eq!(tree.roots.len(), 4, "root-level collection is a root node");
    }

    #[test]
    fn tree_nodes_carry_explicit_capabilities_and_hidden_folders_are_excluded() {
        let conn = open_test_db();
        let org = collections::create_collection_scoped_with_capabilities(
            &conn,
            "Organizational",
            None,
            None,
            None,
            Some("online"),
            None,
            Some(PROVIDER_LICHESS),
            crate::db::types::FolderCapabilities {
                can_contain_games: false,
                can_contain_subfolders: true,
                visible: true,
            },
        )
        .unwrap();
        let leaf = collections::create_collection_scoped_with_capabilities(
            &conn,
            "Leaf games",
            None,
            None,
            Some(&org.id),
            Some("online"),
            None,
            Some(PROVIDER_LICHESS),
            crate::db::types::FolderCapabilities {
                can_contain_games: true,
                can_contain_subfolders: false,
                visible: true,
            },
        )
        .unwrap();
        let hidden = collections::create_collection_scoped_with_capabilities(
            &conn,
            "chess.com:alice",
            None,
            None,
            None,
            Some("online"),
            None,
            Some(PROVIDER_LICHESS),
            crate::db::types::FolderCapabilities {
                can_contain_games: true,
                can_contain_subfolders: true,
                visible: false,
            },
        )
        .unwrap();

        let tree = build(&conn).unwrap();
        let find = |key: &str| -> Option<LibraryTreeNode> {
            fn walk(key: &str, nodes: &[LibraryTreeNode]) -> Option<LibraryTreeNode> {
                for node in nodes {
                    if node.key == key {
                        return Some(node.clone());
                    }
                    if let Some(found) = walk(key, &node.children) {
                        return Some(found);
                    }
                }
                None
            }
            walk(key, &tree.roots)
        };

        // Online provider folders are mixed even with subfolders: games may
        // be stored directly in them and subfolders created beneath them.
        let lichess = find(&format!("provider:{PROVIDER_LICHESS}")).expect("lichess node");
        assert!(lichess.capabilities.can_contain_games);
        assert!(lichess.capabilities.can_contain_subfolders);
        assert!(lichess.capabilities.visible);

        let online = find("online").expect("online group");
        assert!(!online.capabilities.can_contain_games);
        assert!(online.capabilities.can_contain_subfolders);

        let otb = find("otb").expect("otb group");
        assert!(otb.capabilities.can_contain_games);
        assert!(otb.capabilities.can_contain_subfolders);

        let org_node = find(&format!("collection:{}", org.id)).expect("org folder");
        assert!(!org_node.capabilities.can_contain_games);
        assert!(org_node.capabilities.can_contain_subfolders);
        let leaf_node = find(&format!("collection:{}", leaf.id)).expect("leaf folder");
        assert!(leaf_node.capabilities.can_contain_games);
        assert!(!leaf_node.capabilities.can_contain_subfolders);

        assert!(
            find(&format!("collection:{}", hidden.id)).is_none(),
            "hidden internal storage never appears in the logical hierarchy"
        );

        // Displayed counts aggregate the subtree: the organizational folder
        // shows its descendant's games, its direct count stays 0.
        let game_id = game(&conn, "counted");
        conn.execute(
            "INSERT INTO game_collection_games (game_id, collection_id, added_at) VALUES (?1, ?2, 1)",
            params![game_id, leaf.id],
        )
        .unwrap();
        let rebuilt = build(&conn).unwrap();
        let find_rebuilt = |key: &str| -> LibraryTreeNode {
            fn walk(key: &str, nodes: &[LibraryTreeNode]) -> Option<LibraryTreeNode> {
                for node in nodes {
                    if node.key == key {
                        return Some(node.clone());
                    }
                    if let Some(found) = walk(key, &node.children) {
                        return Some(found);
                    }
                }
                None
            }
            walk(key, &rebuilt.roots).unwrap()
        };
        let org_rebuilt = find_rebuilt(&format!("collection:{}", org.id));
        assert_eq!(org_rebuilt.game_count, 1, "organizational shows descendant games");
        assert_eq!(org_rebuilt.direct_game_count, 0);
        let leaf_rebuilt = find_rebuilt(&format!("collection:{}", leaf.id));
        assert_eq!(leaf_rebuilt.game_count, 1);
        assert_eq!(leaf_rebuilt.direct_game_count, 1);
    }

    #[test]
    fn an_empty_library_still_exposes_the_virtual_hierarchy() {
        let conn = open_test_db();
        let tree = build(&conn).unwrap();
        assert_eq!(tree.roots.len(), 3);
        assert_eq!(tree.roots[0].key, "all");
        assert_eq!(tree.roots[1].label, "OTB");
        assert_eq!(tree.roots[2].label, "Online");
        assert!(!format!("{tree:?}").contains("Custom"));
        assert!(!format!("{tree:?}").contains("\"account\""));
    }

    #[test]
    fn classification_scoped_folders_nest_under_their_heading() {
        let conn = open_test_db();
        // Created from the OTB / Online headings: no provider scope, so the
        // heading (not a provider) is the parent.
        let otb = collections::create_collection_scoped(
            &conn,
            "Club night",
            None,
            None,
            None,
            Some("otb"),
            None,
            None,
        )
        .unwrap();
        let online = collections::create_collection_scoped(
            &conn,
            "Blitz prep",
            None,
            None,
            None,
            Some("online"),
            None,
            None,
        )
        .unwrap();
        let nested = collections::create_collection_scoped(
            &conn,
            "Team",
            None,
            None,
            Some(&otb.id),
            Some("otb"),
            None,
            None,
        )
        .unwrap();

        let tree = build(&conn).unwrap();
        let find = |key: &str| -> Option<LibraryTreeNode> {
            fn walk(key: &str, nodes: &[LibraryTreeNode]) -> Option<LibraryTreeNode> {
                for node in nodes {
                    if node.key == key {
                        return Some(node.clone());
                    }
                    if let Some(found) = walk(key, &node.children) {
                        return Some(found);
                    }
                }
                None
            }
            walk(key, &tree.roots)
        };
        let otb_key = format!("collection:{}", otb.id);
        let online_key = format!("collection:{}", online.id);
        assert!(
            !tree.roots.iter().any(|node| node.key == otb_key),
            "classification folders are not document roots"
        );
        let otb_node = tree.roots.iter().find(|node| node.key == "otb").unwrap();
        let parent = otb_node
            .children
            .iter()
            .find(|node| node.key == otb_key)
            .expect("OTB-scoped folder sits under OTB");
        assert!(
            parent
                .children
                .iter()
                .any(|node| node.key == format!("collection:{}", nested.id)),
            "nested folders keep their parent"
        );
        let online_node = tree.roots.iter().find(|node| node.key == "online").unwrap();
        assert!(
            online_node.children.iter().any(|node| node.key == online_key),
            "Online-scoped folder sits under Online"
        );
        assert!(find(&online_key).is_some());
    }

    #[test]
    fn tree_filters_resolve_through_the_shared_query_builder() {
        let conn = open_test_db();
        let account_id = account(&conn, LICHESS_PLATFORM, "alice");
        let game_id = game(&conn, "online");
        conn.execute(
            "UPDATE games SET classification = 'online', source_platform = 'lichess', provider_id = 'provider-system-lichess' WHERE id = ?1",
            params![game_id],
        )
        .unwrap();
        game_sources::insert(
            &conn,
            &game_sources::GameSourceInput {
                game_id: game_id.clone(),
                source_kind: game_sources::SOURCE_ONLINE.into(),
                provider: Some(LICHESS_PLATFORM.into()),
                provider_game_id: Some("online-1".into()),
                account_id: Some(account_id.clone()),
                account_provider_id: None,
                account_username: None,
                source_label: None,
            },
        )
        .unwrap();

        let tree = build(&conn).unwrap();
        let find = |key: &str| -> LibraryTreeNode {
            fn walk<'a>(key: &str, nodes: &'a [LibraryTreeNode]) -> Option<&'a LibraryTreeNode> {
                for node in nodes {
                    if node.key == key {
                        return Some(node);
                    }
                    if let Some(found) = walk(key, &node.children) {
                        return Some(found);
                    }
                }
                None
            }
            walk(key, &tree.roots).unwrap().clone()
        };
        let query = |filter: LibraryTreeFilter| -> Vec<String> {
            collections::query(
                &conn,
                &crate::db::types::GameQueryInput {
                    classification: filter.classification,
                    collection_ids: filter.collection_ids,
                    provider_ids: filter.provider_ids,
                    online_account_id: filter.online_account_id,
                    online_account_key: filter.online_account_key,
                    ..crate::db::types::GameQueryInput::default()
                },
            )
            .unwrap()
            .items
            .into_iter()
            .map(|row| row.id)
            .collect()
        };
        assert_eq!(query(find("online").filter).len(), 1);
        assert_eq!(
            query(find(&format!("provider:{PROVIDER_LICHESS}")).filter),
            vec![game_id]
        );
        assert!(
            !format!("{tree:?}").contains("alice"),
            "accounts are not collection nodes"
        );
        let _: Option<OnlineAccountWithState> = None;
    }
}

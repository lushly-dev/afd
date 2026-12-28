//! Packed `app-manifest.json` validation for manifest v5/v6 UI extensions:
//! `ui.menus` (v6, D245) and connected-app `ui.documents` keys (v5/v6, D263, D271).

use std::collections::{HashMap, HashSet};

use crate::js_json::Json;

use super::says_shell_name;

/// Matches TypeScript's `CONTROL = /[\p{Cc}\p{Bidi_Control}]/u` so ZWJ/ZWNJ joiners in
/// emoji sequences and Persian/Arabic text are accepted alongside `loam-rules.ts`.
pub(super) fn has_control_or_bidi(text: &str) -> bool {
    text.chars().any(|ch| {
        ch.is_control()
            || matches!(
                ch,
                '\u{061C}'
                    | '\u{200E}'..='\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

pub(super) fn validate_packed_menus(
    menus_val: &Json,
    root: &Json,
    ui: &Json,
) -> Result<(), &'static str> {
    let Json::Arr(menus) = menus_val else {
        return Err("ui.menus must be an array");
    };
    let mut commands: HashMap<&str, Option<&str>> = HashMap::new();
    if let Some(Json::Arr(items)) = root.get("commands") {
        for item in items {
            if let Some(name) = item.get("name").and_then(Json::as_str) {
                commands.insert(name, item.get("title").and_then(Json::as_str));
            }
        }
    }
    let mut doc_commands: HashMap<&str, HashSet<&str>> = HashMap::new();
    if let Some(Json::Arr(docs)) = ui.get("documents") {
        for doc in docs {
            if let Some(id) = doc.get("id").and_then(Json::as_str) {
                let set = doc
                    .get("instance_commands")
                    .and_then(|v| match v {
                        Json::Arr(arr) => Some(arr.iter().filter_map(Json::as_str).collect()),
                        _ => None,
                    })
                    .unwrap_or_default();
                doc_commands.insert(id, set);
            }
        }
    }
    let mut count_by_place: HashMap<&str, usize> = HashMap::new();
    let mut seen_by_place: HashSet<(&str, &str)> = HashSet::new();
    for entry in menus {
        let Json::Obj(fields) = entry else {
            return Err("ui.menus entry must be an object");
        };
        for (key, _) in fields {
            if !matches!(
                key.as_str(),
                "place" | "command" | "label" | "types" | "when"
            ) {
                return Err("unknown key in ui.menus entry");
            }
        }
        let place = entry
            .get("place")
            .and_then(Json::as_str)
            .filter(|p| *p == "document")
            .ok_or("invalid ui.menus[].place")?;
        if let Some(when_val) = entry.get("when") {
            let valid = when_val
                .as_str()
                .is_some_and(|w| matches!(w, "project" | "!project"));
            if !valid {
                return Err("invalid ui.menus[].when");
            }
        }
        let count = count_by_place.entry(place).or_insert(0);
        *count += 1;
        if *count > 5 {
            return Err("ui.menus exceeds maximum of 5 entries per place");
        }
        let command = entry
            .get("command")
            .and_then(Json::as_str)
            .ok_or("missing ui.menus[].command")?;
        if !seen_by_place.insert((place, command)) {
            return Err("duplicate ui.menus[].command for place");
        }
        let Some(&cmd_title) = commands.get(command) else {
            return Err("ui.menus[].command is not declared");
        };
        if let Some(types_val) = entry.get("types") {
            let Json::Arr(types) = types_val else {
                return Err("ui.menus[].types must be an array");
            };
            if types.is_empty() {
                return Err("ui.menus[].types must not be empty");
            }
            let mut seen_types = HashSet::new();
            for t in types {
                let type_id = t.as_str().ok_or("invalid ui.menus[].types entry")?;
                if !seen_types.insert(type_id) {
                    return Err("duplicate ui.menus[].types entry");
                }
                let Some(inst_cmds) = doc_commands.get(type_id) else {
                    return Err("ui.menus[].types names an unknown document type");
                };
                if !inst_cmds.contains(command) {
                    return Err("ui.menus[].command is not in type's instance_commands");
                }
            }
        } else if !doc_commands.values().any(|cmds| cmds.contains(command)) {
            return Err("ui.menus[].command is not an instance command of any document type");
        }
        let label = match entry.get("label") {
            Some(v) => v.as_str().ok_or("invalid ui.menus[].label")?,
            None => cmd_title.ok_or("ui.menus entry missing label and command title")?,
        };
        let char_len = label.chars().count();
        if !(1..=40).contains(&char_len) || has_control_or_bidi(label) {
            return Err("invalid ui.menus[].label");
        }
        if says_shell_name(label) {
            return Err("ui.menus[].label contains reserved shell name");
        }
    }
    Ok(())
}

/// Validate connected-app `ui.documents` keys (`list`, `open`, `create`, `rename`, `remove`,
/// `restore`, `kinds`; D263, D271) in manifest versions 5 and 6.
pub(super) fn validate_packed_connected_documents(
    docs: &[Json],
    manifest_version: i64,
    kind: &str,
) -> Result<(), &'static str> {
    const CONNECTED_KEYS: &[&str] = &[
        "list", "open", "create", "rename", "remove", "restore", "kinds",
    ];
    let is_ident = |s: &str, allow_leading_digit: bool| {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 64
            && (b[0].is_ascii_alphabetic() || (allow_leading_digit && b[0].is_ascii_digit()))
            && b.iter()
                .all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    };
    let check_cmd = |obj: &Json, allowed: &[&str], req: &[&str]| -> Result<(), &'static str> {
        let Json::Obj(fields) = obj else {
            return Err("ui.documents connected command must be an object");
        };
        for (k, v) in fields {
            if k == "command" {
                v.as_str()
                    .filter(|s| (1..=128).contains(&s.chars().count()))
                    .ok_or("invalid ui.documents connected command name")?;
            } else if allowed.contains(&k.as_str()) {
                v.as_str()
                    .filter(|s| is_ident(s, false))
                    .ok_or("invalid ui.documents field name")?;
            } else {
                return Err("unknown key in ui.documents connected command");
            }
        }
        if obj.get("command").is_none() {
            return Err("missing command in ui.documents connected command");
        }
        if req.iter().any(|key| obj.get(key).is_none()) {
            return Err("missing required key in ui.documents connected command");
        }
        Ok(())
    };
    if kind == "mounted" && manifest_version < 5 {
        return Err("mounted app ui.documents requires manifest_version >= 5");
    }
    const OPTIONAL_CMDS: &[(&str, &[&str])] = &[
        ("open", &["id", "summary"]),
        ("create", &["title", "id", "kind", "request"]),
        ("rename", &["id", "title"]),
        ("remove", &["id"]),
        ("restore", &["id"]),
    ];
    for doc in docs {
        let has_connected = CONNECTED_KEYS.iter().any(|k| doc.get(k).is_some());
        if has_connected && manifest_version < 5 {
            return Err("ui.documents connected keys require manifest_version >= 5");
        }
        if has_connected && kind != "mounted" {
            return Err("ui.documents connected keys are only valid on mounted apps");
        }
        if kind != "mounted" {
            continue;
        }
        let Json::Obj(doc_fields) = doc else {
            return Err("ui.documents entry must be an object");
        };
        if doc_fields.iter().any(|(k, _)| {
            !matches!(
                k.as_str(),
                "id" | "title"
                    | "icon"
                    | "list"
                    | "open"
                    | "create"
                    | "rename"
                    | "remove"
                    | "restore"
                    | "kinds"
            )
        }) {
            return Err("unknown key in mounted ui.documents entry");
        }
        let list = doc
            .get("list")
            .ok_or("mounted app ui.documents entry requires list")?;
        check_cmd(
            list,
            &["items", "id", "title", "updated", "kind"],
            &["items"],
        )?;
        for &(key, allowed) in OPTIONAL_CMDS {
            if let Some(val) = doc.get(key) {
                check_cmd(val, allowed, &[])?;
            }
        }
        if doc.get("restore").is_some() && doc.get("remove").is_none() {
            return Err("ui.documents[].restore requires remove");
        }
        let has_kinds = doc.get("kinds").is_some();
        if list.get("kind").is_some() != has_kinds {
            return Err("ui.documents[].list.kind must pair with kinds");
        }
        if let Some(create) = doc.get("create")
            && create.get("kind").is_some() != has_kinds
        {
            return Err("ui.documents[].create.kind must pair with kinds");
        }
        if let Some(kinds_val) = doc.get("kinds") {
            let Json::Arr(kinds) = kinds_val else {
                return Err("ui.documents[].kinds must be an array");
            };
            if !(1..=20).contains(&kinds.len()) {
                return Err("ui.documents[].kinds must have 1 to 20 entries");
            }
            let mut seen_kinds = HashSet::new();
            for item in kinds {
                let Json::Obj(fields) = item else {
                    return Err("ui.documents[].kinds entry must be an object");
                };
                if fields
                    .iter()
                    .any(|(k, _)| !matches!(k.as_str(), "id" | "title" | "icon"))
                {
                    return Err("unknown key in ui.documents[].kinds entry");
                }
                let id = item
                    .get("id")
                    .and_then(Json::as_str)
                    .ok_or("missing ui.documents[].kinds[].id")?;
                if !is_ident(id, true) {
                    return Err("invalid ui.documents[].kinds[].id");
                }
                if !seen_kinds.insert(id) {
                    return Err("duplicate ui.documents[].kinds[].id");
                }
                let title = item
                    .get("title")
                    .and_then(Json::as_str)
                    .ok_or("missing ui.documents[].kinds[].title")?;
                if !(1..=80).contains(&title.chars().count()) || has_control_or_bidi(title) {
                    return Err("invalid ui.documents[].kinds[].title");
                }
            }
        }
    }
    Ok(())
}

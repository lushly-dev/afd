//! Component entry formatting and item-level shedding transforms for `components-brief`
//! (specification, sections 5.2 and 5.4).

use std::collections::BTreeMap;

use serde_json::{Value, json};

use crate::entry::SECTIONS;
use crate::{basis_rank, scan};

/// An event item with its `detail` removed and its D153 `flags` recomputed on what remains.
pub(crate) fn event_without_detail(item: &Value) -> Value {
    let Some(map) = item.as_object() else {
        return item.clone();
    };
    if !map.contains_key("detail") {
        return item.clone();
    }
    let mut map = map.clone();
    map.remove("detail");
    // The flags were the whole item's; the detail may have been what the scan hit.
    map.remove("flags");
    scan::flag_item(&mut map);
    Value::Object(map)
}

/// Whether an attribute item has `basis: "declared"` and no finite `values` list.
pub(crate) fn is_declared_only(item: &Value) -> bool {
    item.get("basis").and_then(Value::as_str) == Some("declared") && item.get("values").is_none()
}

/// An attribute without its rule ids, flagged again on what is left.
pub(crate) fn attribute_without_rules(item: &Value) -> Value {
    let Some(map) = item.as_object() else {
        return item.clone();
    };
    if !map.contains_key("rules") {
        return item.clone();
    }
    let mut map = map.clone();
    map.remove("rules");
    map.remove("flags");
    scan::flag_item(&mut map);
    Value::Object(map)
}

/// The basis most of `items` share; a tie goes to the stronger.
fn majority(items: &[Value]) -> Option<String> {
    let mut counts: BTreeMap<(u8, &str), usize> = BTreeMap::new();
    for basis in items
        .iter()
        .filter_map(|item| item.get("basis").and_then(Value::as_str))
    {
        *counts.entry((basis_rank(basis), basis)).or_default() += 1;
    }
    let most = counts.values().copied().max()?;
    // In rank order, so the first with the most is the strongest of them.
    counts
        .into_iter()
        .find(|(_, count)| *count == most)
        .map(|((_, basis), _)| basis.to_owned())
}

fn remove_basis_if(item: &mut Value, basis: &str) {
    if let Some(map) = item.as_object_mut()
        && map.get("basis").and_then(Value::as_str) == Some(basis)
    {
        map.remove("basis");
    }
}

pub(crate) fn qualified(library: &str, id: &Value) -> Value {
    id.as_str()
        .map_or_else(|| id.clone(), |id| Value::from(format!("{library}/{id}")))
}

fn qualify_ids(ids: &mut Value, library: &str) {
    if let Some(ids) = ids.as_array_mut() {
        for id in ids {
            *id = qualified(library, id);
        }
    }
}

/// An entry in the brief's form (section 5.2): each section states its basis once and only an
/// item that differs carries its own; an attribute's values carry one only when it differs from
/// the attribute's. With `library`, rule ids are written `<library>/<id>` (section 5.4).
pub(crate) fn brief_form(mut component: Value, library: Option<&str>) -> Value {
    let Some(map) = component.as_object_mut() else {
        return component;
    };
    for name in SECTIONS {
        let Some(section) = map.get_mut(name) else {
            continue;
        };
        let Some(items) = section.get_mut("items").and_then(Value::as_array_mut) else {
            continue;
        };
        for item in items.iter_mut() {
            if name == "attributes"
                && let Some(map) = item.as_object_mut()
                && map.get("property").is_some()
                && map.get("property") == map.get("name")
            {
                map.remove("property");
            }
            let own = item.get("basis").and_then(Value::as_str).map(str::to_owned);
            if let (Some(own), Some(values)) =
                (own, item.get_mut("values").and_then(Value::as_array_mut))
            {
                values
                    .iter_mut()
                    .for_each(|value| remove_basis_if(value, &own));
            }
            if let Some(library) = library
                && let Some(ids) = item.get_mut("rules")
            {
                qualify_ids(ids, library);
            }
        }
        if let Some(basis) = majority(items) {
            items
                .iter_mut()
                .for_each(|item| remove_basis_if(item, &basis));
            *section = json!({ "basis": basis, "items": items });
        }
    }
    if let Some(library) = library
        && let Some(ids) = map.get_mut("rules")
    {
        qualify_ids(ids, library);
    }
    component
}

//! Which records are the knowledge plugin's proposals (`schemas/proposal.v5.json`), for the
//! collapse of versions 1 to 4 (`collapse::proposal`, embedded stores) and for `store-restore`'s
//! refusal of an archive that holds one (`archive::restore`, either store).

use std::collections::BTreeSet;

use serde_json::Value;

use crate::workspace::PluginsConfig;

/// The record kind.
const KIND: &str = "proposal";
/// The plugin that writes it, and the namespace of its default instance.
const KNOWLEDGE: &str = "knowledge";
/// Keys only a knowledge proposal holds together, which tell it from another plugin's kind of the
/// same name.
const SHAPE: [&str; 5] = [
    "idempotencyKey",
    "changeHash",
    "change",
    "proposer",
    "provenance",
];

/// The records namespaces the knowledge plugin writes under `plugins`: `knowledge`, unless the
/// instance of that id loads another plugin, and every instance whose source is
/// `compiled:knowledge`.
pub(crate) fn knowledge_namespaces(plugins: &PluginsConfig) -> BTreeSet<String> {
    namespaces_of(
        plugins
            .instances
            .iter()
            .map(|instance| (instance.id.as_str(), instance.source.as_deref())),
    )
}

/// [`knowledge_namespaces`] of the instances' ids and sources.
fn namespaces_of<'a>(
    instances: impl Iterator<Item = (&'a str, Option<&'a str>)> + Clone,
) -> BTreeSet<String> {
    let compiled = format!("compiled:{KNOWLEDGE}");
    let mut namespaces = BTreeSet::new();
    if !instances
        .clone()
        .any(|(id, source)| id == KNOWLEDGE && source.is_some_and(|source| source != compiled))
    {
        namespaces.insert(KNOWLEDGE.to_owned());
    }
    namespaces.extend(
        instances
            .filter(|(_, source)| *source == Some(compiled.as_str()))
            .map(|(id, _)| id.to_owned()),
    );
    namespaces
}

/// The version `body` holds when it is a knowledge proposal: a `proposal` record of one of
/// `namespaces` with the keys only a knowledge proposal holds together. `None` for any other
/// record, which the migration leaves alone.
pub(crate) fn proposal_version<'a>(
    namespaces: &BTreeSet<String>,
    ns: &str,
    kind: &str,
    body: &'a Value,
) -> Option<Option<&'a Value>> {
    let map = body.as_object()?;
    (kind == KIND && namespaces.contains(ns) && SHAPE.iter().all(|key| map.contains_key(*key)))
        .then(|| map.get("version"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_renamed_instance_of_knowledge_is_its_namespace_and_another_plugin_named_knowledge_is_not()
    {
        assert_eq!(
            namespaces_of(std::iter::empty()),
            BTreeSet::from(["knowledge".to_owned()])
        );
        let renamed = [("wiki", Some("compiled:knowledge")), ("ideas", None)];
        assert_eq!(
            namespaces_of(renamed.into_iter()),
            BTreeSet::from(["knowledge".to_owned(), "wiki".to_owned()])
        );
        let other = [("knowledge", Some("plugins/mine"))];
        assert_eq!(namespaces_of(other.into_iter()), BTreeSet::new());
    }
}

//! Plugin events written before the host bounded a lane writer's access (#3415).
//!
//! From #3296's fix on, the plugin gate sets the access of a lane writer's event (a plugin that
//! declares a record kind) from the records its call put or decided. The events a host writes
//! from #3415's fix on are version 4 ([`EVENT_VERSION`](crate::versions::EVENT_VERSION)); a line of version 1 to 3 was written
//! before, and a lane writer's such line may carry the plugin's access, `space` for every ideas
//! event, which a rebuild projects again from its journal entry. A local workspace moved to a
//! hosted mode (phase 5, owner decision 16) would then show every reader of the space the events
//! of a person's private ideas.
//!
//! A line does not say whether its plugin was a lane writer, and nothing else the host holds says
//! so for certain: the configuration, the binary's plugins and the instance that now holds an id
//! are today's, not the line's. So the host reads every plugin line of version 1 to 3 as its
//! writer's: its access becomes `principal:<its provenance principal>` when the line admitted that
//! principal (by `space` or by name), the one reader #3296's bound always leaves, and no one
//! otherwise. The rule only narrows. A line with no plugin (the host's own commands) and a version
//! 0 line (written before event version 1 and access sets, and before any lane writer; it carries
//! neither `access` nor `plugin`) are not touched, and neither the stored lines nor the journal
//! are changed. In every workspace read by more than one principal, a local one included (the
//! command line, stdio, loopback and an embedder's actors are different principals), an earlier
//! plugin event, shared or not, is then its writer's alone, and an erasure notice written before
//! is no one's unless its subject erased their own records.

use super::event::Event;

/// The last event version a host wrote before #3415's fix: the rule reads lines of version 1 to
/// this one, and a later version, 4 on, is a fixed host's.
const BEFORE_THE_FIX: u32 = 3;

/// What the access the host reads a line with depends on beyond the line ([`bound`]): nothing,
/// but it differs from what a host before #3415's fix read, so the event log's visibility index
/// built by such a host is not used.
pub(crate) const EPOCH: &str = "events-3415";

/// Read `event` by the rule: a plugin line of version 1 to 3 is its writer's.
pub(crate) fn bound(event: &mut Event) {
    if !(1..=BEFORE_THE_FIX).contains(&event.version) || event.provenance.plugin.is_none() {
        return;
    }
    let writer = event
        .provenance
        .principal
        .as_deref()
        .map(|principal| format!("principal:{principal}"));
    let access = &mut event.provenance.access;
    *access = match writer {
        Some(writer)
            if access
                .iter()
                .any(|token| token == "space" || *token == writer) =>
        {
            vec![writer]
        }
        _ => Vec::new(),
    };
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provenance::Envelope;
    use serde_json::json;

    fn event(version: u32, plugin: Option<&str>, command: &str, access: &[&str]) -> Event {
        let mut provenance: Envelope = serde_json::from_value(json!({
            "version": version.min(3),
            "origin": "unspecified",
            "space": "alpha",
            "principal": "human:ada",
            "observedAt": "2026-11-01T00:00:00Z",
            "access": access,
        }))
        .unwrap();
        provenance.plugin = plugin.map(str::to_owned);
        Event {
            version,
            id: "alpha:1".to_owned(),
            space: "alpha".to_owned(),
            seq: 1,
            cursor: "v0:alpha:1".to_owned(),
            journal_seq: 1,
            command: command.to_owned(),
            timestamp: "2026-11-01T00:00:00Z".to_owned(),
            trace_id: None,
            actor: None,
            record: None,
            changes: None,
            provenance,
        }
    }

    fn access_after(mut event: Event) -> Vec<String> {
        bound(&mut event);
        event.provenance.access
    }

    #[test]
    fn a_plugin_line_before_the_fix_is_its_writers() {
        for version in 1..=3 {
            assert_eq!(
                access_after(event(version, Some("ideas"), "ideas-capture", &["space"])),
                ["principal:human:ada"],
                "version {version}"
            );
        }
        assert_eq!(
            access_after(event(3, Some("sources"), "sources-sync", &["space"])),
            ["principal:human:ada"],
            "whatever the plugin: a line does not say it was not a lane writer's"
        );
        assert_eq!(
            access_after(event(
                3,
                Some("ideas"),
                "ideas-capture",
                &["group:eng", "space"]
            )),
            ["principal:human:ada"],
            "a group the plugin supplied is not vouched for by a record"
        );
        assert_eq!(
            access_after(event(
                3,
                Some("memory"),
                "memory-remember",
                &["principal:human:ada"]
            )),
            ["principal:human:ada"]
        );
        let mut nameless = event(3, Some("ideas"), "ideas-capture", &["space"]);
        nameless.provenance.principal = None;
        assert!(access_after(nameless).is_empty(), "no one");
    }

    #[test]
    fn the_rule_never_widens_a_line() {
        // ada's line addressed to bo alone (an erasure notice), or to a group she is not named in.
        assert!(
            access_after(event(
                3,
                Some("memory"),
                "memory-erase",
                &["principal:human:bo"]
            ))
            .is_empty()
        );
        assert!(
            access_after(event(3, Some("ideas"), "ideas-capture", &["group:growers"])).is_empty()
        );
    }

    #[test]
    fn a_newer_line_the_hosts_own_and_version_0_are_untouched() {
        assert_eq!(
            access_after(event(4, Some("ideas"), "ideas-capture", &["space"])),
            ["space"],
            "version 4: written by a host that bounds a lane writer's event"
        );
        assert_eq!(
            access_after(event(3, None, "space-create", &["space"])),
            ["space"],
            "the host's own command"
        );
        assert_eq!(
            access_after(event(0, Some("ideas"), "ideas-capture", &["space"])),
            ["space"],
            "version 0 carries no access set"
        );
    }
}

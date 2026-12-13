//! Host skills shipped inside the Umbel binary (phase 7 specification, section 6; D254).
//!
//! Both skills hold no workspace data, so every caller sees them in every space and every
//! `auth.mode` unless `[skills] host = false` turns them off. Their names are reserved: no
//! plugin may ship a skill with either name (`SKILL_NAME_RESERVED`), even when host skills are
//! turned off.

use afd::server::{Skill, SkillCatalog};

use crate::plugins::{LoadedSkill, PluginError, SkillFile, SkillOrigin, digest};

/// Skill names reserved by the host.
pub const HOST_SKILL_NAMES: &[&str] = &["setup-umbel", "build-umbel-plugins"];

const SETUP_UMBEL_MD: &str = include_str!("setup-umbel/SKILL.md");
const BUILD_UMBEL_PLUGINS_MD: &str = include_str!("build-umbel-plugins/SKILL.md");

const GUIDE_MAIN_PREFIX: &str =
    "https://github.com/lushly-dev/afd/blob/main/endpoints/umbel/docs/guides/";
const SETUP_README_REL: &str = "](../../../README.md";
const SETUP_IDEAS_README_REL: &str = "](../../../plugins/ideas/README.md";

/// Whether `name` is reserved for a host skill.
#[must_use]
pub fn is_reserved_name(name: &str) -> bool {
    HOST_SKILL_NAMES.contains(&name)
}

fn build_host_skill(name: &str, markdown: &str, version: &str) -> Result<LoadedSkill, PluginError> {
    let bytes = markdown.as_bytes().to_vec();
    let file = SkillFile {
        path: "SKILL.md".to_owned(),
        digest: digest(&bytes),
        bytes: bytes.clone(),
    };
    let skill = Skill::new(name).with_file("SKILL.md", bytes);
    let catalog = SkillCatalog::new(vec![skill])
        .map_err(|problem| PluginError::load_failed("skills", problem.to_string()))?;
    let entry = catalog.entries().into_iter().next().ok_or_else(|| {
        PluginError::load_failed("skills", format!("host skill `{name}` omitted"))
    })?;
    Ok(LoadedSkill {
        name: name.to_owned(),
        origin: SkillOrigin::Host,
        version: version.to_owned(),
        files: vec![file],
        entry,
    })
}

/// Build the host's own skills stamped with the binary's `version` and `release_tag`.
///
/// Repository links in both skills are rewritten to `release_tag` so every served or exported
/// copy resolves outside a repository checkout and pins guide/README links to the binary's own
/// release tag (phase 7 section 6.3).
pub(crate) fn load_host_skills(
    version: &str,
    release_tag: &str,
) -> Result<Vec<LoadedSkill>, PluginError> {
    let umbel_blob =
        format!("https://github.com/lushly-dev/afd/blob/{release_tag}/endpoints/umbel");
    let setup_md = SETUP_UMBEL_MD
        .replace(SETUP_README_REL, &format!("]({umbel_blob}/README.md"))
        .replace(
            SETUP_IDEAS_README_REL,
            &format!("]({umbel_blob}/plugins/ideas/README.md"),
        );
    let build_plugins_md =
        BUILD_UMBEL_PLUGINS_MD.replace(GUIDE_MAIN_PREFIX, &format!("{umbel_blob}/docs/guides/"));
    Ok(vec![
        build_host_skill("setup-umbel", &setup_md, version)?,
        build_host_skill("build-umbel-plugins", &build_plugins_md, version)?,
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_skills_validate_and_pin_all_links_to_release_tag() {
        let skills = load_host_skills("0.1.0-preview.0", "umbel-v0.1.0-preview.0").unwrap();
        let names: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, HOST_SKILL_NAMES);
        assert!(skills.iter().all(|s| s.origin == SkillOrigin::Host));
        assert!(skills.iter().all(|s| s.version == "0.1.0-preview.0"));
        assert!(skills.iter().all(|s| !s.description().is_empty()));

        // Served `setup-umbel` has no dangling relative links; every repo link is tag-pinned.
        let setup_text = std::str::from_utf8(&skills[0].files[0].bytes).unwrap();
        assert!(!setup_text.contains("](../"), "{setup_text}");
        assert!(
            setup_text.contains(
                "https://github.com/lushly-dev/afd/blob/umbel-v0.1.0-preview.0/endpoints/umbel/README.md#capture-sessions-with-umbel-hook"
            ),
            "{setup_text}"
        );
        assert!(
            setup_text.contains(
                "https://github.com/lushly-dev/afd/blob/umbel-v0.1.0-preview.0/endpoints/umbel/plugins/ideas/README.md"
            ),
            "{setup_text}"
        );

        // Served `build-umbel-plugins` pins every guide/reference link to `release_tag`.
        let builder_text = std::str::from_utf8(&skills[1].files[0].bytes).unwrap();
        assert!(!builder_text.contains("](../"), "{builder_text}");
        assert!(!builder_text.contains(GUIDE_MAIN_PREFIX), "{builder_text}");
        for page in [
            "README.md",
            "quickstart.md",
            "component-plugins.md",
            "compiled-plugins.md",
            "mounted-servers.md",
            "packs-and-skills.md",
            "connectors.md",
            "reference/manifest.md",
            "reference/grants.md",
            "reference/errors.md",
        ] {
            let expected = format!(
                "https://github.com/lushly-dev/afd/blob/umbel-v0.1.0-preview.0/endpoints/umbel/docs/guides/{page}"
            );
            assert!(builder_text.contains(&expected), "missing {expected}");
        }
    }
}

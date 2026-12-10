//! The configuration's version: the one the host reads, and the retired ones
//! `workspace-migrate` reads (phase 7 specification section 1, D259, #1931).

/// The configuration version this build reads and writes (`umbel init`): version 9's keys under
/// the number after it (phase 7 specification section 1.2, D259). Versions 1 to 9 are retired:
/// the host refuses them with `WORKSPACE_MIGRATION_REQUIRED`, and `workspace-migrate` moves them
/// here. Each reads as version 10 with no change of meaning: version 1 is version 2 with no
/// plugins, version 2 is version 3 with no collections, version 3 is version 4 with no memory
/// policy, version 4 is version 5 with `auth.mode = "none"`, version 5 is version 6 with no
/// person, no own collection and no model, version 6 is version 7 with the default decision
/// lifetime, no local page and the default `verified_levels`, version 7 is version 8 with the
/// default records write quota (D212), and version 8 is version 9 with every space on the
/// embedded backend (D142).
pub const CONFIG_VERSION: u32 = 10;
/// Every configuration version this build reads: [`CONFIG_VERSION`] alone (D200, D259).
pub const CONFIG_VERSIONS: &[u32] = &[CONFIG_VERSION];
/// The retired configuration versions `workspace-migrate` reads (phase 7 specification section
/// 1.4): their schema files stay in `schemas/` as its inputs.
pub const RETIRED_CONFIG_VERSIONS: &[u32] = &[1, 2, 3, 4, 5, 6, 7, 8, 9];

/// `version` as a configuration version some reader knows: [`CONFIG_VERSION`] or a retired one.
pub(super) fn known(version: i64) -> Option<u32> {
    u32::try_from(version)
        .ok()
        .filter(|version| *version == CONFIG_VERSION || RETIRED_CONFIG_VERSIONS.contains(version))
}

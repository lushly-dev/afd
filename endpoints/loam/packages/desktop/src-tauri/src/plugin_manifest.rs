//! An installed plugin's `plugin-manifest.json` (`loam-plugin.v1.json`; phase 5 no-terminal amendment, 4.2), read
//! by the headless materializer (9.2) from `<app data>/plugins/<id>/<bundleSha256>/`. The shape is the schema's,
//! closed at every depth, and the file is read twice: typed, so the shape is checked, and as [`Json`], so the mount
//! policy the projection repeats keeps the manifest's key order, as the CLI's does.
//!
//! This is the shape alone. The rules beyond it (4.4) are checked on staged bytes when a bundle is inspected (9c),
//! before anything is installed; the materializer checks only what it builds on.
use crate::js_json::Json;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct PluginManifest {
    pub plugin_manifest_version: u32,
    pub plugin: PluginInfo,
    pub apps: Vec<AppRef>,
    pub engine: Option<Engine>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct PluginInfo {
    pub id: String,
    pub title: String,
    pub version: String,
    pub description: String,
    pub license: Option<String>,
    pub homepage: Option<String>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct AppRef {
    pub id: String,
    pub path: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Engine {
    pub id: String,
    pub kind: EngineKind,
    pub mount_app: String,
    pub service_mode: ServiceMode,
    pub artifacts: BTreeMap<Target, Artifact>,
    pub auth: Auth,
    pub mount: Option<Mount>,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum EngineKind {
    HttpService,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum ServiceMode {
    Login,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Target {
    #[serde(rename = "darwin-arm64")]
    DarwinArm64,
    #[serde(rename = "darwin-x64")]
    DarwinX64,
    #[serde(rename = "windows-x64")]
    WindowsX64,
    #[serde(rename = "windows-arm64")]
    WindowsArm64,
    #[serde(rename = "linux-x64")]
    LinuxX64,
    #[serde(rename = "linux-arm64")]
    LinuxArm64,
}

impl Target {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::DarwinArm64 => "darwin-arm64",
            Self::DarwinX64 => "darwin-x64",
            Self::WindowsX64 => "windows-x64",
            Self::WindowsArm64 => "windows-arm64",
            Self::LinuxX64 => "linux-x64",
            Self::LinuxArm64 => "linux-arm64",
        }
    }

    pub fn from_str_exact(value: &str) -> Option<Self> {
        match value {
            "darwin-arm64" => Some(Self::DarwinArm64),
            "darwin-x64" => Some(Self::DarwinX64),
            "windows-x64" => Some(Self::WindowsX64),
            "windows-arm64" => Some(Self::WindowsArm64),
            "linux-x64" => Some(Self::LinuxX64),
            "linux-arm64" => Some(Self::LinuxArm64),
            _ => None,
        }
    }

    pub fn is_windows(self) -> bool {
        matches!(self, Self::WindowsX64 | Self::WindowsArm64)
    }

    /// The current OS/architecture target supported by `loam-plugin.v1.json`, or `None` on an
    /// unsupported platform.
    pub fn current() -> Option<Self> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("macos", "aarch64") => Some(Self::DarwinArm64),
            ("macos", "x86_64") => Some(Self::DarwinX64),
            ("windows", "x86_64") => Some(Self::WindowsX64),
            ("windows", "aarch64") => Some(Self::WindowsArm64),
            ("linux", "x86_64") => Some(Self::LinuxX64),
            ("linux", "aarch64") => Some(Self::LinuxArm64),
            _ => None,
        }
    }
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Artifact {
    pub path: String,
    pub sha256: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Auth {
    pub mode: AuthMode,
}

#[derive(Deserialize, Debug, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum AuthMode {
    Approver,
    Agent,
    None,
}

impl AuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Approver => "approver",
            Self::Agent => "agent",
            Self::None => "none",
        }
    }
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Mount {
    pub audience: Option<Audience>,
    pub labels: Option<Labels>,
    pub approvals: Option<Approvals>,
    /// Whether `shell-open` may render the instance's `ui://` views (phase 5 specification, 9.3; D169).
    pub views: Option<bool>,
    /// Whether this instance's commands may run as MCP tasks (Mail F8, spec §7.4).
    pub tasks: Option<bool>,
    /// Which facts about each call Loam tells the engine (#5639), as the manifest lists them.
    pub caller_identity: Option<Vec<CallerIdentity>>,
    pub expose: Option<MountExpose>,
    pub commands: Option<BTreeMap<String, CommandOverride>>,
}

/// One fact about a call (#5639). The variants' order is the one Loam writes and shows.
#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "kebab-case")]
pub enum CallerIdentity {
    Account,
    CallingApp,
}

impl CallerIdentity {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Account => "account",
            Self::CallingApp => "calling-app",
        }
    }
}

impl Mount {
    /// `caller_identity` in its one order, so a reordered list is the same policy. Empty: the engine is told neither.
    pub fn caller_identity(&self) -> Vec<CallerIdentity> {
        let mut named = self.caller_identity.clone().unwrap_or_default();
        named.sort_unstable();
        named
    }
}

/// At least one value, none twice; serde has refused an unknown one.
fn caller_identity_valid(named: &[CallerIdentity]) -> bool {
    matches!(named, [_]) || matches!(named, [a, b] if a != b)
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Audience {
    Person,
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Labels {
    Whole,
    PerPart,
}

impl Labels {
    pub fn as_str(self) -> &'static str {
        match self {
            Labels::Whole => "whole",
            Labels::PerPart => "per-part",
        }
    }
}

#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum Approvals {
    None,
    Shell,
}

impl Approvals {
    pub fn as_str(self) -> &'static str {
        match self {
            Approvals::None => "none",
            Approvals::Shell => "shell",
        }
    }
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct MountExpose {
    pub agent: Option<bool>,
    pub palette: Option<bool>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct CommandOverride {
    pub expose: Option<CommandExpose>,
    pub effects: Option<Vec<Effect>>,
    pub destructive: Option<bool>,
    pub preview: Option<Preview>,
    /// Read-only command on the same instance that reports this command's work state (Mail F8, spec §7.4).
    pub task_state: Option<String>,
}

/// What a command may change (`plugin-manifest.core.v1.json`'s `effects`).
#[derive(Deserialize, Debug, PartialEq, Eq, Hash, Clone, Copy)]
#[serde(rename_all = "kebab-case")]
pub enum Effect {
    Inspect,
    PluginState,
    External,
    StoreWrite,
    WorkspaceWrite,
}

/// The core schema's `effects` rules: at least one, none twice, and `inspect` alone.
pub(crate) fn effects_valid(effects: &[Effect]) -> bool {
    let unique: std::collections::HashSet<_> = effects.iter().collect();
    !effects.is_empty()
        && unique.len() == effects.len()
        && (!effects.contains(&Effect::Inspect) || effects.len() == 1)
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct CommandExpose {
    pub agent: Option<bool>,
    pub palette: Option<bool>,
    pub apps: Option<bool>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct Preview {
    pub command: String,
    pub input: Vec<String>,
    /// Keys of `input` a held call may leave out (N6); the kernel then leaves each out of the preview's input.
    #[serde(default)]
    pub optional: Option<Vec<String>>,
}

/// `^[a-z][a-z0-9-]{0,31}$`: a plugin's or an engine's id.
pub fn plugin_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && value.len() <= 32
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// `^[a-z][a-z0-9]{0,31}$`: an app's id, its default instance id.
pub fn app_id(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(b'a'..=b'z'))
        && value.len() <= 32
        && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9'))
}

/// A bundle path the materializer may join to the bundle's directory: `/`-separated normal segments only, never
/// empty, `.`, `..`, absolute, or holding a backslash, a colon or a NUL (4.4's rule 3 is wider, at inspect). At most
/// 512 characters, as the schema's `maxLength` counts them.
pub fn bundle_path(value: &str) -> bool {
    !value.is_empty()
        && value.chars().count() <= 512
        && !value.contains(['\\', ':', '\0'])
        && value
            .split('/')
            .all(|segment| !segment.is_empty() && segment != "." && segment != "..")
}

/// `^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)+$`: AFD's domain-action command name, at least two segments.
pub(crate) fn command_name(value: &str) -> bool {
    let segments: Vec<&str> = value.split('-').collect();
    segments.len() >= 2
        && segments.iter().all(|segment| {
            let mut bytes = segment.bytes();
            matches!(bytes.next(), Some(b'a'..=b'z'))
                && bytes.all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9'))
        })
}

pub(crate) fn holds_null(value: &Json) -> bool {
    match value {
        Json::Null => true,
        Json::Arr(items) => items.iter().any(holds_null),
        Json::Obj(entries) => entries.iter().any(|(_, item)| holds_null(item)),
        _ => false,
    }
}

/// `^[A-Za-z_][A-Za-z0-9_]{0,63}$`: a preview's input field.
pub(crate) fn input_name(value: &str) -> bool {
    let mut bytes = value.bytes();
    matches!(bytes.next(), Some(byte) if byte.is_ascii_alphabetic() || byte == b'_')
        && value.len() <= 64
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

/// N6's rules beyond the schema, in `approvals-rules.ts`'s words: each key of a preview's `optional` out of place,
/// keyed by its index (`Some`), and a list that names every key of `input`, keyed by the list (`None`). The install
/// check (`plugin_validate.rs`) refuses each; [`read`] refuses a manifest with any, so neither path materializes one.
pub(crate) fn optional_faults(
    input: &[String],
    optional: &[String],
) -> Vec<(Option<usize>, String)> {
    let mut seen = std::collections::HashSet::new();
    let mut faults = Vec::new();
    for (index, key) in optional.iter().enumerate() {
        if !seen.insert(key.as_str()) {
            faults.push((
                Some(index),
                format!("`preview.optional` lists `{key}` more than once."),
            ));
        } else if !input.contains(key) {
            faults.push((
                Some(index),
                format!(
                    "`preview.optional` lists `{key}`, which `preview.input` does not, so the preview never reads by it."
                ),
            ));
        }
    }
    if !optional.is_empty() && input.iter().all(|key| seen.contains(key.as_str())) {
        faults.push((
            None,
            "`preview.optional` lists every key of `preview.input`, so a call that gives none of them would read a preview tied to nothing it names.".to_owned(),
        ));
    }
    faults
}

/// The manifest, typed and as read, or `None` when it is not version 1's shape or names an id or path the
/// materializer cannot build on.
pub fn read(bytes: &[u8]) -> Option<(PluginManifest, Json)> {
    read_or_reason(bytes).ok()
}

/// Like [`read`], with why the manifest is refused, in Loam's own words (#5670). Of the manifest's own text only a key or
/// value this Loam does not know is repeated, and only when it is a plain short name.
pub fn read_or_reason(bytes: &[u8]) -> Result<(PluginManifest, Json), String> {
    let ordered = Json::parse(bytes).ok_or("its manifest is not valid JSON")?;
    let manifest: PluginManifest =
        serde_json::from_slice(bytes).map_err(|error| refused_shape(&error.to_string()))?;
    if manifest.plugin_manifest_version > 1 {
        return Err("its manifest is for a newer version of Loam".into());
    }
    if !follows_rules(&manifest, &ordered) {
        return Err("its manifest breaks a rule this Loam checks".into());
    }
    Ok((manifest, ordered))
}

fn refused_shape(message: &str) -> String {
    for (kind, noun) in [("unknown field `", "key"), ("unknown variant `", "value")] {
        let named = message
            .strip_prefix(kind)
            .and_then(|rest| rest.split('`').next())
            .filter(|name| {
                (1..=64).contains(&name.len())
                    && name
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
            });
        if let Some(name) = named {
            return format!("its manifest has the {noun} `{name}`, which this Loam does not know");
        }
        if message.starts_with(kind) {
            return format!("its manifest has a {noun} this Loam does not know");
        }
    }
    "its manifest does not have the shape this Loam reads".into()
}

fn follows_rules(manifest: &PluginManifest, ordered: &Json) -> bool {
    // The schema has no `null` anywhere; an `Option` field would read one as absent.
    if holds_null(ordered) {
        return false;
    }
    let apps_valid = (1..=8).contains(&manifest.apps.len())
        && manifest
            .apps
            .iter()
            .all(|app| app_id(&app.id) && bundle_path(&app.path));
    // The policy the projection repeats is closed here as the schema closes it, so nothing else reaches
    // `deployment.json`: each command override's `effects` and `preview` as well as its shape.
    let commands_valid = |commands: &BTreeMap<String, CommandOverride>| {
        commands.len() <= 256
            && commands.iter().all(|(name, command)| {
                command_name(name)
                    && command.effects.as_deref().is_none_or(effects_valid)
                    && command
                        .task_state
                        .as_deref()
                        .is_none_or(|state| command_name(state) && state != name)
                    && command.preview.as_ref().is_none_or(|preview| {
                        command_name(&preview.command)
                            && {
                                let unique: std::collections::HashSet<_> =
                                    preview.input.iter().collect();
                                (1..=16).contains(&preview.input.len())
                                    && unique.len() == preview.input.len()
                                    && preview.input.iter().all(|input| input_name(input))
                            }
                            && preview.optional.as_deref().is_none_or(|optional| {
                                (1..=16).contains(&optional.len())
                                    && optional.iter().all(|key| input_name(key))
                                    && optional_faults(&preview.input, optional).is_empty()
                            })
                    })
            })
    };
    let engine_valid = manifest.engine.as_ref().is_none_or(|engine| {
        plugin_id(&engine.id)
            && !engine.artifacts.is_empty()
            && engine
                .mount
                .as_ref()
                .and_then(|mount| mount.commands.as_ref())
                .is_none_or(commands_valid)
            && engine
                .mount
                .as_ref()
                .and_then(|mount| mount.caller_identity.as_deref())
                .is_none_or(caller_identity_valid)
    });
    manifest.plugin_manifest_version == 1
        && plugin_id(&manifest.plugin.id)
        && apps_valid
        && engine_valid
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINIMAL: &str = r#"{"plugin_manifest_version":1,"plugin":{"id":"board","title":"Board","version":"0.1.0","description":"A board."},"apps":[{"id":"board","path":"apps/board"}]}"#;

    #[test]
    fn reads_the_schema_shape_and_nothing_else() {
        let (manifest, ordered) = read(MINIMAL.as_bytes()).unwrap();
        assert_eq!(manifest.plugin.id, "board");
        assert!(manifest.engine.is_none());
        assert_eq!(ordered.get("plugin_manifest_version"), Some(&Json::Int(1)));

        // A key the schema does not name, at any depth, as `loam-plugin.v1.json` refuses one.
        for refused in [
            MINIMAL.replace(r#""apps":["#, r#""command":"x","apps":["#),
            MINIMAL.replace(r#""path":"apps/board""#, r#""path":"apps/board","url":"x""#),
            MINIMAL.replace(
                r#""plugin_manifest_version":1"#,
                r#""plugin_manifest_version":2"#,
            ),
            MINIMAL.replace(r#""id":"board","path""#, r#""id":"Board","path""#),
            MINIMAL.replace("apps/board", "apps/../board"),
            MINIMAL.replace("apps/board", "/apps/board"),
            MINIMAL.replace("apps/board", "apps\\\\board"),
            MINIMAL.replace(r#""title":"Board""#, r#""title":"Board","title":"Again""#),
            ENGINE.replace(r#"["inspect"]"#, r#"{"nested":"anything"}"#),
            ENGINE.replace(r#"["inspect"]"#, "[]"),
            ENGINE.replace(r#"["inspect"]"#, r#"["inspect","external"]"#),
            ENGINE.replace(r#"["inspect"]"#, r#"["external","external"]"#),
            ENGINE.replace(r#"["inspect"]"#, r#"["delete-everything"]"#),
            ENGINE.replace(r#"["draft"]"#, r#"["draft","draft"]"#),
            ENGINE.replace(r#"["draft"]"#, r#"["1draft"]"#),
            ENGINE.replace(r#""mail-draft-send":"#, r#""Mail-Send":"#),
            MINIMAL.replace(
                r#""description":"A board.""#,
                r#""description":"A board.","license":null"#,
            ),
            ENGINE.replace(r#""command":"mail-draft-show""#, r#""command":"show""#),
        ] {
            assert!(read(refused.as_bytes()).is_none(), "{refused}");
        }
    }

    const ENGINE: &str = r#"{"plugin_manifest_version":1,"plugin":{"id":"mail","title":"Mail","version":"0.1.0","description":"Mail."},"apps":[{"id":"mail","path":"apps/mail"}],"engine":{"id":"loam-mail","kind":"http-service","mount_app":"mail","service_mode":"login","artifacts":{"linux-x64":{"path":"engines/linux-x64/loam-mail","sha256":"0000000000000000000000000000000000000000000000000000000000000000"}},"auth":{"mode":"approver"},"mount":{"approvals":"shell","commands":{"mail-draft-show":{"effects":["inspect"]},"mail-draft-send":{"preview":{"command":"mail-draft-show","input":["draft"]}}}}}}"#;

    #[test]
    fn reads_an_engine_and_closes_its_policy() {
        let (manifest, _) = read(ENGINE.as_bytes()).unwrap();
        let commands = manifest.engine.unwrap().mount.unwrap().commands.unwrap();
        assert_eq!(
            commands["mail-draft-show"].effects,
            Some(vec![Effect::Inspect])
        );
    }

    #[test]
    fn ids_and_paths() {
        // The schema's `maxLength` counts characters, as the CLI's reader does: 272 of them in 542 bytes pass.
        let long = format!("apps/{}", "é".repeat(267));
        assert!(long.len() > 512 && bundle_path(&long));
        assert!(!bundle_path(&format!("apps/{}", "é".repeat(508))));
        assert!(
            plugin_id("loam-mail")
                && !plugin_id("Mail")
                && !plugin_id("-mail")
                && !plugin_id(&"a".repeat(33))
        );
        assert!(app_id("mailapp") && !app_id("mail-app") && !app_id("1mail"));
        assert!(
            bundle_path("apps/mail")
                && !bundle_path("apps//mail")
                && !bundle_path("apps/./mail")
                && !bundle_path("c:/x")
        );
    }

    /// RFC 7386's merge patch, as `loam-plugin-cases.json` states each case: `null` removes a key, an object merges.
    fn merge(target: Json, patch: &Json) -> Json {
        let Json::Obj(entries) = patch else {
            return patch.clone();
        };
        let mut merged = match target {
            Json::Obj(existing) => existing,
            _ => Vec::new(),
        };
        for (key, value) in entries {
            let at = merged.iter().position(|(name, _)| name == key);
            if *value == Json::Null {
                if let Some(at) = at {
                    merged.remove(at);
                }
                continue;
            }
            match at {
                Some(at) => {
                    let old = std::mem::replace(&mut merged[at].1, Json::Null);
                    merged[at].1 = merge(old, value);
                }
                None => merged.push((key.clone(), merge(Json::Null, value))),
            }
        }
        Json::Obj(merged)
    }

    /// `loam-plugin-cases.json`'s case named `name` in `list` (`valid` or `refused`), applied to its `base`.
    fn shared_case(list: &str, name: &str) -> String {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../manifest/test/fixtures/loam-plugin-cases.json");
        let cases = Json::parse(&std::fs::read(path).expect("the shared cases")).expect("JSON");
        let Some(Json::Arr(listed)) = cases.get(list) else {
            panic!("the cases' {list}")
        };
        let case = listed
            .iter()
            .find(|case| case.get("name") == Some(&Json::str(name)))
            .unwrap_or_else(|| panic!("the case {name:?}"));
        crate::js_json::pretty(&merge(
            cases.get("base").unwrap().clone(),
            case.get("patch").unwrap(),
        ))
    }

    #[test]
    fn reads_a_previews_optional_keys_and_refuses_every_shared_n6_refusal() {
        // N6 on a managed desktop: the installed manifest the materializer reads holds the install check's rules, so
        // it never copies into `deployment.json` an `optional` that `loam-plugin-cases.json` refuses.
        let (manifest, _) =
            read(shared_case("valid", "a preview with a key a call may leave out (N6)").as_bytes())
                .expect("the accepted case");
        let commands = manifest.engine.unwrap().mount.unwrap().commands.unwrap();
        let preview = commands["mail-draft-send"].preview.as_ref().unwrap();
        assert_eq!(
            preview.optional.as_deref(),
            Some(&["revision".to_owned()][..])
        );
        for name in [
            "an optional preview key that is not in input (N6)",
            "an optional preview key listed twice (N6)",
            "an empty optional list (N6)",
            "an optional preview key that is not a key name (N6)",
            "an optional preview key that is not a string (N6)",
            "an optional list of 17 keys (N6)",
            "every preview key optional (N6)",
        ] {
            assert!(
                read(shared_case("refused", name).as_bytes()).is_none(),
                "{name}"
            );
        }
    }

    #[test]
    fn reads_the_views_opt_in_as_a_boolean_and_refuses_any_other_value() {
        // D169 on a managed desktop: `engine.mount.views`, the shared cases' accepted and refused manifests.
        let (manifest, _) = read(
            shared_case(
                "valid",
                "a mount that lets the shell render its views (D169)",
            )
            .as_bytes(),
        )
        .expect("the accepted case");
        assert_eq!(
            manifest
                .engine
                .and_then(|engine| engine.mount)
                .and_then(|mount| mount.views),
            Some(true)
        );
        let (base, _) = read(shared_case("valid", "a homepage with a query and a port").as_bytes())
            .expect("a case without views");
        assert_eq!(
            base.engine
                .and_then(|engine| engine.mount)
                .and_then(|mount| mount.views),
            None
        );
        assert!(
            read(shared_case("refused", "a views opt-in that is not a boolean").as_bytes())
                .is_none()
        );
    }

    #[test]
    fn reads_caller_identity_in_one_order_and_refuses_every_other_list() {
        let (manifest, _) = read(
            shared_case(
                "valid",
                "an engine told the account and the calling app (#5639)",
            )
            .as_bytes(),
        )
        .expect("the accepted case");
        assert_eq!(
            manifest.engine.unwrap().mount.unwrap().caller_identity(),
            [CallerIdentity::Account, CallerIdentity::CallingApp]
        );
        for name in [
            "an empty caller identity (#5639)",
            "a caller identity named twice (#5639)",
            "an unknown caller identity (#5639)",
        ] {
            assert!(
                read(shared_case("refused", name).as_bytes()).is_none(),
                "{name}"
            );
        }
    }

    #[test]
    fn reads_tasks_opt_in_and_command_task_state_for_f8c_t_d3() {
        let base_case = shared_case("valid", "a homepage with a query and a port");
        let parsed = Json::parse(base_case.as_bytes()).expect("base JSON");
        let with_tasks = merge(
            parsed.clone(),
            &Json::parse(
                br#"{
                    "engine": {
                        "mount": {
                            "tasks": true,
                            "commands": {
                                "mail-sync": {
                                    "expose": { "agent": true, "palette": true },
                                    "task_state": "mail-status"
                                }
                            }
                        }
                    }
                }"#,
            )
            .expect("patch"),
        );
        let (manifest, _) =
            read(crate::js_json::pretty(&with_tasks).as_bytes()).expect("valid tasks manifest");
        let mount = manifest.engine.unwrap().mount.unwrap();
        assert_eq!(mount.tasks, Some(true));
        let commands = mount.commands.unwrap();
        assert_eq!(
            commands["mail-sync"].task_state.as_deref(),
            Some("mail-status")
        );

        // Non-boolean `tasks` is refused.
        let bad_tasks = merge(
            parsed,
            &Json::parse(br#"{ "engine": { "mount": { "tasks": "yes" } } }"#).expect("patch"),
        );
        assert!(read(crate::js_json::pretty(&bad_tasks).as_bytes()).is_none());
    }
}

//! Proving a person (phase 5 specification, sections 7.1 to 7.5; D115, D116; owner decisions 6
//! and 7).
//!
//! A `confirm = "require-human"` command names, per surface, the least assurance it accepts
//! (manifest version 5's `person`): `terminal`, the CLI's check (unchanged, and not an
//! attestation), or `verified`, a decision made on the **person page** after a fresh login at the
//! namespace's identity provider with user verification, by the person the call is for. This
//! module holds what every build needs: the shape of a decision's `for`, the host-owned context
//! field a decided call carries ([`PERSON_DECISION_KEY`]), and the plugin gate's check of it
//! ([`admit`]). With the `auth` feature, [`service`] begins, decides and resumes decisions,
//! [`oidc`] is the relying party, [`page`] serves the routes, and [`relay`] is Umbel's
//! `HumanRelay`.
//!
//! **What a verified call carries.** After a decision is spent (once, in the shared nonce store,
//! by the relay's `resume` or the CLI), the call runs with two host-owned `extra` fields: the
//! principal with `humanPresent` set (`verified`, `person-page`, the decision's time, the login's
//! `auth_time` and `acr`), and [`PERSON_DECISION_KEY`], naming the decision, its command, its
//! input digest and its surface. Over MCP the relay sets them through AFD's
//! `HumanRelay::approved_context`; at the CLI the CLI sets them. No request can: the context hook
//! builds an MCP call's `extra` from nothing, and every other surface sets its own.
//!
//! **The plugin gate's check** ([`admit`]) accepts a `verified` surface only on such a mark that
//! names this command, this surface and the digest of this validated input, on a caller whose
//! `for` it can build, and then asks the ledger, which reads the decision back (approved, for
//! this `for`, this command and digest) and spends `person-run:<id>` once, so one decision runs
//! one call even if a handler runs the command again in process with the same context.
//!
//! **The local page** (the Ideas host-review specification, section 6; #4672). In mode `none`
//! with `[person.local]` enabled ([`crate::plugins::loader::local_page_served`]), a command whose
//! `person.mcp` is `verified` is registered for MCP without `HostVerified`, and the plugin gate's
//! local arm ([`LocalGate`]) decides it for the workspace's stdio caller and the mode-`none`
//! token-authenticated HTTP caller (`agent:loopback`, [`for_of_local`]): it begins a decision and
//! refuses the call with the page's address, and once the person decided on the loopback page
//! served by `umbel person page-serve`, spends it for the same call sent again and hands the
//! handler a mark of level `local` ([`LocalMarks`]). A `local` decision proves that something on
//! this machine (or reaching `person.local.public_origin`) posted the page's form, not that a
//! person clicked (6.5): it is recorded as `local`, never `verified`.

#[cfg(feature = "auth")]
macro_rules! page_now {
    ($self:expr) => {
        match $self.service.now().await {
            Ok(now) => now,
            Err(_) => return $self.unavailable_now(),
        }
    };
}

#[cfg(feature = "auth")]
pub(crate) mod oidc;
#[cfg(feature = "auth")]
pub(crate) mod page;
#[cfg(feature = "auth")]
pub(crate) mod relay;
#[cfg(feature = "auth")]
pub(crate) mod service;

use afd::{ActorKind, CommandContext, CommandError, CommandInterface, error_codes};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::principal::{Authentication, Principal, Transport};
use crate::workspace::Config;

/// The `CommandContext.extra` key a call decided on the person page carries ([`PersonMark`]).
/// Only the host sets it.
pub(crate) const PERSON_DECISION_KEY: &str = "dev.umbel/person-decision";

/// The `CommandContext.extra` key of the host's own run of a gated command's `confirm_preview`,
/// as the caller, before a decision is begun (step 6): `{ "command", "preview", "surface" }`. The
/// plugin sees it as `CallContext::person_check` ([`check_of`]) and answers a failure for a call
/// it would refuse, so no person is asked about it. It only ever adds refusals; even so, only the
/// host sets it (the context hook clears it on every MCP call).
pub(crate) const PERSON_CHECK_KEY: &str = "dev.umbel/person-check";

/// The `CommandContext.extra` key of the person page's own run of a gated command's
/// `confirm_preview` to render one page of it (the Ideas host-review specification, section 2):
/// `{ "preview", "page" }`. The plugin sees it as `CallContext::preview_page` ([`page_of`]). It
/// carries no authority, and only the host sets it (the context hook clears it on every MCP
/// call).
pub(crate) const PREVIEW_PAGE_KEY: &str = "dev.umbel/preview-page";

/// The namespace of every decision made on the local page: the local person has no identity
/// namespace, and no issuer or client binds it (the Ideas host-review specification, section 6.2;
/// A1).
pub(crate) const LOCAL_NAMESPACE: &str = "local";
/// The level and method of a decision made on the local page (section 6.4).
pub(crate) const LOCAL_LEVEL: &str = "local";
pub(crate) const LOCAL_METHOD: &str = "local-page";
/// Transport binding persisted in `Decision.binding` for local decisions begun over mode-`none`
/// HTTP (`agent:loopback`, #4672). Stdio local decisions (including pre-change rows) keep `None`,
/// so stdio and HTTP remain distinct even if a workspace sets `principal.local_id = "loopback"`
/// without `on_behalf_of`.
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) const LOCAL_HTTP_BINDING: &str = "local:http";
/// The level of a decision on the hosted person page proven by a declared assurance rule
/// (the auth profiles specification, section 6.3).
pub(crate) const DECLARED_LEVEL: &str = "declared";

/// The CLI's decision expired before it was decided (section 10.5): retryable.
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) const PERSON_DECISION_EXPIRED: &str = "PERSON_DECISION_EXPIRED";
/// The login's ID token lacks a configured `acr` or a user-verification `amr` (section 10.5):
/// retryable, by logging in again with user verification.
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) const PERSON_VERIFICATION_INSUFFICIENT: &str = "PERSON_VERIFICATION_INSUFFICIENT";

/// ISO 8601 UTC with milliseconds, as Umbel's records write times (amendment from step 1).
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) fn iso(ms: i64) -> String {
    chrono::DateTime::<chrono::Utc>::from_timestamp_millis(ms)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:%M:%S%.3fZ")
        .to_string()
}

/// The actor a decision is for: AFD's actor without its `label`, the members the principal binding
/// holds (`spec/authorization.md`, M8).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ActorRef {
    pub(crate) kind: ActorKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) on_behalf_of: Option<String>,
}

impl ActorRef {
    /// The members of `actor` a decision binds.
    pub(crate) fn of(actor: &afd::Actor) -> Self {
        Self {
            kind: actor.kind,
            id: actor.id.clone(),
            on_behalf_of: actor.on_behalf_of.clone(),
        }
    }
}

/// `for`: who a decision is for (section 7.2, step 1). Over MCP from the verified call (the
/// issuer alias and the client id); at the CLI from the namespaced `principal.local_id`, with
/// `issuer` and `clientId` `null`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DecisionFor {
    pub(crate) actor: ActorRef,
    pub(crate) client_id: Option<String>,
    pub(crate) issuer: Option<String>,
    pub(crate) namespace: String,
    /// The namespaced id's subject part, as section 4.1 maps it (literal or hashed).
    pub(crate) subject: String,
}

/// Where a person decided for a call: the surface whose `person` assurance it meets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Surface {
    Mcp,
    Cli,
}

/// What a call decided on the person page carries under [`PERSON_DECISION_KEY`]: ids and the
/// assurance, never content.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PersonMark {
    pub(crate) id: String,
    pub(crate) command: String,
    pub(crate) input_digest: String,
    pub(crate) surface: Surface,
    /// `verified`, `declared` (a hosted person-page login proven by a declared rule), or `local`
    /// for a decision on the local page.
    pub(crate) level: String,
    /// `person-page`, or `local-page`.
    pub(crate) method: String,
    /// The login's namespace; [`LOCAL_NAMESPACE`] on the local page.
    pub(crate) namespace: String,
    /// The login's `auth_time`, ISO 8601 UTC; empty on the local page, which has no login.
    pub(crate) auth_time: String,
    /// The login's `acr` (or matched `acrs` value); empty on the local page.
    pub(crate) acr: String,
    /// How a declared assurance rule proved the person; present only when `level == "declared"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) evidence: Option<umbel_store::Evidence>,
    /// When the person decided, ISO 8601 UTC.
    pub(crate) at: String,
    /// The ids of the preview's items the person pulled out (the Ideas host-review
    /// specification, section 3); empty, and then absent, when there were none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) excluded: Vec<String>,
}

impl PersonMark {
    /// The mark on `context`, if a well-formed one is there.
    pub(crate) fn of(context: &CommandContext) -> Option<Self> {
        serde_json::from_value(context.extra.get(PERSON_DECISION_KEY)?.clone()).ok()
    }

    /// Whether this mark carries a consistent hosted person-page assurance: `method ==
    /// "person-page"` with either `level == "verified"` and no evidence, or `level == "declared"`
    /// with valid evidence (the auth profiles specification, section 6.3).
    pub(crate) fn is_hosted(&self) -> bool {
        if self.method != "person-page" {
            return false;
        }
        match (self.level.as_str(), self.evidence.as_ref()) {
            ("verified", None) => true,
            (DECLARED_LEVEL, Some(evidence)) => evidence.is_valid(),
            _ => false,
        }
    }
}

/// `PERSON_VERIFICATION_UNAVAILABLE` (section 10.5): the call names a `verified` command and no
/// person can be proven for it here: no namespaced caller, no person login, or a login that
/// fails `auth.person` (7.1).
#[cfg_attr(not(any(feature = "auth", feature = "cli")), allow(dead_code))]
pub(crate) fn unavailable(command: &str, why: &str) -> CommandError {
    CommandError::new(
        crate::auth::PERSON_VERIFICATION_UNAVAILABLE,
        format!("'{command}' needs a person verified on the person page, and {why}"),
    )
    .with_suggestion(
        "A person-verified command needs a hosted workspace (auth.mode oauth or gateway), a caller in a namespace whose person login passes the doctor's auth.person, and at the CLI a namespaced principal.local_id. Ask the operator to fix the configuration; do not retry until then.",
    )
    .with_retryable(false)
}

/// The refusal of a call to a `verified` surface that no decision on the person page covers.
pub(crate) fn not_decided(command: &str) -> CommandError {
    CommandError::new(
        error_codes::CONFIRMATION_REQUIRED,
        format!("'{command}' must be decided by a person on the person page"),
    )
    .with_suggestion(
        "Call it on its own (over MCP from a client that supports URL-mode elicitation, or with the umbel command at a terminal) and have the person open the link it gives and decide there.",
    )
    .with_retryable(false)
}

/// `for` of a verified MCP caller (section 7.2, step 1): a namespaced agent acting for a
/// namespaced person, from a verified token or a gateway assertion, with the issuer (or the
/// gateway's) alias and the client id the credentials carry. A service has no person, and a
/// caller without credentials (stdio, the library) has none to bind.
pub(crate) fn for_of_mcp(context: &CommandContext) -> Result<DecisionFor, &'static str> {
    let principal = Principal::from_context(context).ok_or("no principal")?;
    if !matches!(
        principal.authentication,
        Authentication::Verified | Authentication::Gateway
    ) || principal.transport != Transport::Http
    {
        return Err("the caller is not a verified caller over HTTP");
    }
    let credentials = context.credentials.as_deref().ok_or("no credentials")?;
    let namespace = principal.namespace.clone().ok_or("no namespace")?;
    let issuer = principal.issuer.clone().ok_or("no issuer")?;
    if principal.actor.kind != ActorKind::Agent {
        return Err("the caller acts for no person");
    }
    let person = principal
        .actor
        .on_behalf_of
        .as_deref()
        .ok_or("the caller acts for no person")?;
    let subject = person
        .strip_prefix(&format!("{namespace}/"))
        .filter(|subject| !subject.is_empty())
        .ok_or("the person is not in the caller's namespace")?;
    if credentials.client_id.is_empty() {
        return Err("no client id");
    }
    Ok(DecisionFor {
        actor: ActorRef::of(&principal.actor),
        client_id: Some(credentials.client_id.clone()),
        issuer: Some(issuer),
        namespace,
        subject: subject.to_owned(),
    })
}

/// `for` of the person at the CLI (section 7.1): the operator's namespaced `principal.local_id`,
/// in a namespace with a person login, with `issuer` and `clientId` `null`.
pub(crate) fn for_of_cli(
    config: &Config,
    context: &CommandContext,
) -> Result<DecisionFor, &'static str> {
    if !crate::access::is_operator(context) {
        return Err("not the CLI's caller");
    }
    let principal = Principal::from_context(context).ok_or("no principal")?;
    if principal.actor.kind != ActorKind::Human {
        return Err("the CLI's caller is not a person");
    }
    let local = principal.actor.id.as_deref().ok_or("no local_id")?;
    let (namespace, subject) = local
        .split_once('/')
        .filter(|(namespace, subject)| !namespace.is_empty() && !subject.is_empty())
        .ok_or("principal.local_id is not namespaced")?;
    let declared = config
        .auth
        .namespaces
        .iter()
        .any(|declared| declared.id == namespace && declared.person.is_some());
    if !declared {
        return Err("principal.local_id's namespace has no person login");
    }
    Ok(DecisionFor {
        actor: ActorRef::of(&principal.actor),
        client_id: None,
        issuer: None,
        namespace: namespace.to_owned(),
        subject: subject.to_owned(),
    })
}

/// The local person's subject: the effective principal of the workspace's stdio caller, the
/// agent `principal.local_id` acting for `principal.on_behalf_of` when set (phase 5 section 4.2).
pub(crate) fn local_subject(config: &Config) -> Option<String> {
    let mut actor = afd::Actor::new(ActorKind::Agent).with_id(&config.principal.local_id);
    if let Some(person) = &config.principal.on_behalf_of {
        actor = actor.with_on_behalf_of(person);
    }
    crate::provenance::effective_principal(&actor)
}

/// Whether `principal` is a mode-`none` stdio caller (`Transport::Stdio`,
/// `Authentication::Process`, `ActorKind::Agent`, with no namespace, issuer, delegation or token
/// fields).
fn is_local_stdio(principal: &Principal) -> bool {
    principal.transport == Transport::Stdio
        && principal.authentication == Authentication::Process
        && principal.actor.kind == ActorKind::Agent
        && principal.namespace.is_none()
        && principal.issuer.is_none()
        && principal.delegation_chain.is_empty()
        && principal.token_binding.is_none()
        && principal.scopes.is_none()
        && principal.spaces.is_none()
}

/// Whether `principal` is the mode-`none` token-authenticated HTTP caller (`Transport::Http`,
/// `Authentication::None`, `agent:loopback`, with no namespace, issuer, delegation or token
/// fields; #4672).
fn is_local_http(principal: &Principal) -> bool {
    principal.transport == Transport::Http
        && principal.authentication == Authentication::None
        && principal.namespace.is_none()
        && principal.issuer.is_none()
        && principal.delegation_chain.is_empty()
        && principal.token_binding.is_none()
        && principal.scopes.is_none()
        && principal.spaces.is_none()
        && principal.actor.kind == ActorKind::Agent
        && principal.actor.id.as_deref() == Some(crate::principal::LOOPBACK_ID)
        && principal.actor.on_behalf_of.is_none()
}

/// `for` and transport binding of a caller the local page decides for (the Ideas host-review
/// specification, section 6.2; #4672): the workspace's stdio caller (`Transport::Stdio`,
/// `Authentication::Process`, binding `None`) or the mode-`none` HTTP caller validated by
/// `require_bearer` (`Transport::Http`, `Authentication::None`, `agent:loopback`, sealed by
/// [`crate::authority::is_loopback_bearer`], binding `Some("local:http")`), in a workspace whose
/// local page is served (`auth.mode = "none"` and `person.local.enabled = true`). Each caller
/// keeps its own `actor` and transport binding, so stdio and HTTP callers cannot spend each
/// other's decisions (even if `principal.local_id = "loopback"` without `on_behalf_of`), while
/// both share the local person's subject so pending decisions from either appear on `/d/`.
pub(crate) fn for_of_local_with_binding(
    config: &Config,
    context: &CommandContext,
) -> Result<(DecisionFor, Option<&'static str>), &'static str> {
    if !crate::plugins::loader::local_page_served(config) {
        return Err("the local person page is not served");
    }
    if context.interface != Some(CommandInterface::Mcp) {
        return Err("the caller is not an MCP caller");
    }
    let principal = Principal::from_context(context).ok_or("no principal")?;
    let (subject, binding) = if is_local_stdio(&principal) {
        let subject = crate::provenance::effective_principal(&principal.actor)
            .ok_or("the caller has no effective principal")?;
        (subject, None)
    } else if is_local_http(&principal) {
        if !crate::authority::is_loopback_bearer(context) {
            return Err("the HTTP caller was not authenticated with the workspace bearer token");
        }
        let subject = local_subject(config).ok_or("the workspace has no local person")?;
        (subject, Some(LOCAL_HTTP_BINDING))
    } else {
        return Err("the caller is not the workspace's stdio or mode-none HTTP caller");
    };
    Ok((
        DecisionFor {
            actor: ActorRef::of(&principal.actor),
            client_id: None,
            issuer: None,
            namespace: LOCAL_NAMESPACE.to_owned(),
            subject,
        },
        binding,
    ))
}

/// [`for_of_local_with_binding`] without the transport binding.
pub(crate) fn for_of_local(
    config: &Config,
    context: &CommandContext,
) -> Result<DecisionFor, &'static str> {
    for_of_local_with_binding(config, context).map(|(who, _)| who)
}

/// Whether `context` carries `humanPresent` of `level` and `method`.
fn present_as(context: &CommandContext, level: &str, method: &str) -> bool {
    Principal::from_context(context)
        .and_then(|principal| principal.human_present)
        .is_some_and(|present| present.level == level && present.method == method)
}

/// The person decision `context` carries for a run of `command` with the validated `input`, as
/// the host attests it to the plugin (`CallContext::person_decision`, step 6): the mark the relay
/// (or the CLI) set names this command, the surface the call came on and the digest of this
/// input, `humanPresent` says the same, and the person the caller acts for is in the mark's
/// namespace. The plugin gate has already admitted (and spent) the decision for this call; this
/// repeats its checks without the ledger, so that no other call (a command the handler runs in
/// process with the same context, another input) is told a person decided it.
pub(crate) fn attested(
    config: &Config,
    command: &str,
    input: &Value,
    context: &CommandContext,
) -> Option<umbel_sdk::PersonDecision> {
    let mark = PersonMark::of(context)?;
    if mark.level == LOCAL_LEVEL {
        return attested_local(config, command, input, context, mark);
    }
    let (surface, interface) = match mark.surface {
        Surface::Mcp => ("mcp", CommandInterface::Mcp),
        Surface::Cli => ("cli", CommandInterface::Cli),
    };
    let digest = afd::input_digest(input).ok()?;
    // At the CLI, only the host's own command line (sealed, step 10).
    if mark.surface == Surface::Cli && !crate::authority::is_cli(context) {
        return None;
    }
    if mark.command != command
        || context.interface != Some(interface)
        || mark.input_digest != digest
        || !mark.is_hosted()
    {
        return None;
    }
    let present = Principal::from_context(context)
        .and_then(|principal| principal.human_present)
        .is_some_and(|present| present.level == mark.level && present.method == "person-page");
    if !present {
        return None;
    }
    let who = match mark.surface {
        Surface::Mcp => for_of_mcp(context),
        Surface::Cli => for_of_cli(config, context),
    }
    .ok()?;
    if who.namespace != mark.namespace {
        return None;
    }
    Some(umbel_sdk::PersonDecision {
        surface: surface.to_owned(),
        person: format!("{}/{}", who.namespace, who.subject),
        namespace: mark.namespace,
        auth_time: mark.auth_time,
        acr: mark.acr,
        level: mark.level,
        evidence: mark.evidence.map(Box::new),
        excluded: mark.excluded,
    })
}

/// [`attested`] for a mark of level `local` (the Ideas host-review specification, section 6.2):
/// only over MCP, only where the local page is served, for this command and the digest of this
/// input, with `humanPresent` saying the same, on a caller whose `for` is the local person's
/// ([`for_of_local`]). The decision is told with an empty namespace, `auth_time` and `acr`, and
/// the local person's subject as its person.
fn attested_local(
    config: &Config,
    command: &str,
    input: &Value,
    context: &CommandContext,
    mark: PersonMark,
) -> Option<umbel_sdk::PersonDecision> {
    let digest = afd::input_digest(input).ok()?;
    if mark.command != command
        || mark.surface != Surface::Mcp
        || context.interface != Some(CommandInterface::Mcp)
        || mark.input_digest != digest
        || mark.method != LOCAL_METHOD
        || mark.namespace != LOCAL_NAMESPACE
        || mark.evidence.is_some()
        || !present_as(context, LOCAL_LEVEL, LOCAL_METHOD)
    {
        return None;
    }
    let who = for_of_local(config, context).ok()?;
    Some(umbel_sdk::PersonDecision {
        surface: "mcp".to_owned(),
        person: who.subject,
        namespace: String::new(),
        auth_time: String::new(),
        acr: String::new(),
        level: LOCAL_LEVEL.to_owned(),
        evidence: None,
        excluded: mark.excluded,
    })
}

/// The proof the plugin gate's person gate accepted for this run of `command` with the validated
/// `input`, as the assurance a standing fact records (the records host specification, section
/// 6.1, check 2; D115, D161): `None` when the call carries none. `person` is the least assurance
/// the command's manifest names for each surface.
///
/// It has the person gate's own arms (`middleware::person_gate`), with [`attested`] in place of
/// [`admit`]: the same checks, without spending the decision again, which the gate did for this
/// call before the handler ran, and at a terminal one check more than the gate makes. So it
/// answers by surface and never by what a call says of itself:
///
/// - at the CLI, for a command whose `person.cli` is `verified`: a decision on the person page
///   for this command, this surface and the digest of this input, by the person the caller is;
/// - at the CLI otherwise: the mark the CLI set after its prompt was answered, naming this
///   command, **and** the CLI's human-present mark naming it (`authority::cli_mark`), which
///   the CLI withholds when an agent variable is set. Standing is at least as strict as
///   memory's `person` (D86): a process at a terminal that carries an agent variable passes
///   the plugin gate and still has no proof;
/// - over MCP, for a command whose `person.mcp` is `verified`: a decision on the person page, as
///   at the CLI; or, where the local page is served, a decision on it for the workspace's stdio
///   or mode-`none` HTTP (`agent:loopback`) caller, which gives `Assurance::local()` (the Ideas
///   host-review specification, section 6.2; #4672);
/// - anywhere else (a batch, an in-process agent, the library, a surface the command names no
///   assurance for): nothing. The terminal mark never stands in for `verified`.
///
/// Both marks are host-owned context fields: the CLI's single-command path and the relay set
/// them, the context hook clears them on every MCP call, and `umbel batch` drops a request's
/// context. A mark names one command, so a call made under another command's context (a
/// pipeline's step, a command a handler runs in process) carries none for its own name, and a
/// decision's mark names one input, so the same command with another input carries none either.
///
/// Only the caller decides which command and input it asks about: the host asks for the command
/// it is running and the input it validated (`Services::build`), and gives a call that names no
/// command no proof at all.
pub(crate) fn gate_proof(
    config: &Config,
    command: &str,
    person: crate::plugins::PersonDecl,
    input: &Value,
    context: &CommandContext,
) -> Option<umbel_store::Assurance> {
    use crate::plugins::Assurance as Level;
    let verified = |surface: &str| {
        attested(config, command, input, context)
            .filter(|decision| decision.surface == surface)
            .and_then(|decision| {
                // A decision on the local page is `local`, never `verified` (section 6.5);
                // a declared decision records its rule's evidence (auth profiles 6.3).
                if decision.level == LOCAL_LEVEL {
                    Some(umbel_store::Assurance::local())
                } else if decision.level == DECLARED_LEVEL {
                    let evidence = decision
                        .evidence
                        .map(|ev| *ev)
                        .filter(umbel_store::Evidence::is_valid)?;
                    Some(umbel_store::Assurance::declared(
                        &decision.namespace,
                        &decision.auth_time,
                        &decision.acr,
                        evidence,
                    ))
                } else {
                    Some(umbel_store::Assurance::verified(
                        &decision.namespace,
                        &decision.auth_time,
                        &decision.acr,
                    ))
                }
            })
    };
    match context.interface {
        Some(CommandInterface::Cli) if person.cli == Level::Verified => verified("cli"),
        Some(CommandInterface::Cli) => (crate::middleware::confirmed_by_a_person(command, context)
            && crate::authority::cli_mark(context) == Some(command))
        .then(umbel_store::Assurance::terminal),
        Some(CommandInterface::Mcp) if person.mcp == Some(Level::Verified) => verified("mcp"),
        _ => None,
    }
}

/// The call a person is about to be asked to decide, when this run of `command` is that call's
/// preview run by the host before begin ([`PERSON_CHECK_KEY`]); `None` otherwise.
pub(crate) fn check_of(command: &str, context: &CommandContext) -> Option<umbel_sdk::PersonCheck> {
    let value = context.extra.get(PERSON_CHECK_KEY)?;
    let preview = value.get("preview").and_then(Value::as_str)?;
    let gated = value.get("command").and_then(Value::as_str)?;
    let surface = value
        .get("surface")
        .and_then(Value::as_str)
        .filter(|surface| matches!(*surface, "mcp" | "cli"))?;
    (preview == command && !gated.is_empty()).then(|| umbel_sdk::PersonCheck {
        command: gated.to_owned(),
        surface: surface.to_owned(),
    })
}

/// The page of its preview the person page asks `command` for, when this run is that page's
/// rendering ([`PREVIEW_PAGE_KEY`]): `Some(n)` from 1; `None` otherwise, where the preview answers
/// exactly `{ preview }`.
pub(crate) fn page_of(command: &str, context: &CommandContext) -> Option<u32> {
    let value = context.extra.get(PREVIEW_PAGE_KEY)?;
    let preview = value.get("preview").and_then(Value::as_str)?;
    let page = value.get("page").and_then(Value::as_u64)?;
    let page = u32::try_from(page).ok().filter(|page| *page >= 1)?;
    (preview == command).then_some(page)
}

/// What the plugin gate asks of the shared stores for a person-decided call: the decision, read
/// back, is approved, for `who`, for `command` with `input_digest`; and it is spent for this run
/// (`person-run:<id>`), once.
pub(crate) trait DecisionLedger: Send + Sync {
    /// # Errors
    /// [`not_decided`] when the decision does not cover the call or was already run, or the
    /// shared store's failure.
    fn admit(
        &self,
        mark: &PersonMark,
        who: &DecisionFor,
        command: &str,
        input_digest: &str,
    ) -> Result<(), CommandError>;
}

/// The plugin gate's check of a `verified` surface (section 7.2, step 5): the call carries a mark
/// for this command, surface and validated input, on a caller whose `for` the decision names, and
/// the ledger admits it once. `None` for `ledger` (a build without the `auth` feature, or mode
/// `none`) admits nothing.
pub(crate) async fn admit(
    config: &Config,
    command: &str,
    input: &Value,
    context: &CommandContext,
    surface: Surface,
    ledger: Option<std::sync::Arc<dyn DecisionLedger>>,
) -> Result<(), CommandError> {
    let refuse = || not_decided(command);
    let interface = match surface {
        Surface::Mcp => CommandInterface::Mcp,
        Surface::Cli => CommandInterface::Cli,
    };
    if context.interface != Some(interface)
        || (surface == Surface::Cli && !crate::authority::is_cli(context))
    {
        return Err(refuse());
    }
    let Some(mark) = PersonMark::of(context) else {
        return Err(refuse());
    };
    let digest = afd::input_digest(input).map_err(|_| refuse())?;
    if mark.command != command
        || mark.surface != surface
        || mark.input_digest != digest
        || !mark.is_hosted()
    {
        return Err(refuse());
    }
    let present = Principal::from_context(context)
        .and_then(|principal| principal.human_present)
        .is_some_and(|present| present.level == mark.level && present.method == "person-page");
    if !present {
        return Err(refuse());
    }
    let who = match surface {
        Surface::Mcp => for_of_mcp(context),
        Surface::Cli => for_of_cli(config, context),
    }
    .map_err(|_| refuse())?;
    if who.namespace != mark.namespace {
        return Err(refuse());
    }
    let Some(ledger) = ledger else {
        return Err(refuse());
    };
    let command_owned = command.to_owned();
    crate::store::store_blocking(move || ledger.admit(&mark, &who, &command_owned, &digest))
        .await
        .map_err(|_| {
            CommandError::new(
                "INTERNAL_ERROR",
                "the decision ledger task did not complete",
            )
            .with_suggestion("Retry the command.")
            .with_retryable(true)
        })?
}

/// The plugin gate's local arm (the Ideas host-review specification, section 6.2): for a call
/// of a command whose `person.mcp` is `verified`, over MCP, where the local page is served. The
/// person service implements it; it is set once the service is built.
pub(crate) trait LocalGate: Send + Sync {
    /// Look in the decisions for one decided, unexpired and unspent for this command, this input
    /// digest and this caller's `for` ([`for_of_local`]). Approved: spend it once
    /// (`person:<id>`, then `person-run:<id>`) and answer the mark the handler is to carry.
    /// Pending and live: refuse again with it. None: run the preview as the caller, begin one,
    /// and refuse with the page's address.
    fn decide<'a>(
        &'a self,
        command: &'a str,
        input: &'a Value,
        context: &'a CommandContext,
    ) -> afd::BoxFuture<'a, Result<PersonMark, CommandError>>;
}

/// Where the plugin gate finds its local arm, set once the person service is built.
pub(crate) type LocalGateSlot = std::sync::Arc<std::sync::OnceLock<std::sync::Arc<dyn LocalGate>>>;

/// The marks the plugin gate's local arm hands to the handler of the call it admitted, by the
/// call's dispatch id (`CommandContext::dispatch_id`) and command (the Ideas host-review
/// specification, section 6.2). AFD's middleware cannot change the context the handler sees, so
/// the gate leaves the mark here while the call runs, and the host's wrapper around each plugin
/// handler takes it, once, and puts it and `humanPresent` into the context it hands the plugin.
/// AFD draws the dispatch id afresh for every dispatch and no caller chooses it, unlike the trace
/// id, which a caller in process sets for its own call (`CommandContext::trace_id`; #3590): so no
/// call can hold, refuse or take another's slot. Over MCP the server draws every call's trace id
/// itself (#3430), so the trace id alone would hold there; the dispatch id also holds for an
/// embedder. A command the handler runs in process is a dispatch of its own and finds none; the
/// gate removes what is left when the call returns.
#[derive(Debug, Default)]
pub(crate) struct LocalMarks {
    held: std::sync::Mutex<std::collections::HashMap<String, Option<PersonMark>>>,
}

impl LocalMarks {
    fn lock(
        &self,
    ) -> std::sync::MutexGuard<'_, std::collections::HashMap<String, Option<PersonMark>>> {
        self.held
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Reserve the slot of the call under its dispatch id `call` until the guard is dropped,
    /// before anything is spent, so a decision is spent only for a call that can be handed its
    /// mark. `None` when the call has no dispatch id or a slot is already held under it: two
    /// calls never share one.
    pub(crate) fn reserve(self: &std::sync::Arc<Self>, call: &str) -> Option<HeldMark> {
        let mut held = self.lock();
        if call.is_empty() || held.contains_key(call) {
            return None;
        }
        held.insert(call.to_owned(), None);
        Some(HeldMark {
            marks: std::sync::Arc::clone(self),
            call: call.to_owned(),
        })
    }

    /// Hold `mark` for the call under its dispatch id `call`: [`Self::reserve`], then
    /// [`HeldMark::fill`].
    #[cfg(all(test, feature = "auth"))]
    fn hold(self: &std::sync::Arc<Self>, call: &str, mark: PersonMark) -> Option<HeldMark> {
        let held = self.reserve(call)?;
        held.fill(mark);
        Some(held)
    }

    /// The mark held for `command` under `context`'s dispatch id, taken once, with the context
    /// the handler is to run with: `context` with the mark under [`PERSON_DECISION_KEY`] and
    /// `humanPresent` `{ level: "local", method: "local-page" }`. `None` when none is held for
    /// that command.
    pub(crate) fn take(&self, command: &str, context: &CommandContext) -> Option<CommandContext> {
        self.take_for(command, context.dispatch_id()?, context)
    }

    /// [`Self::take`] for the call under its dispatch id `call`.
    fn take_for(
        &self,
        command: &str,
        call: &str,
        context: &CommandContext,
    ) -> Option<CommandContext> {
        let mark = {
            let mut held = self.lock();
            if held.get(call)?.as_ref()?.command != command {
                return None;
            }
            held.remove(call)??
        };
        let mut principal = Principal::from_context(context)?;
        principal.human_present = Some(crate::principal::HumanPresent {
            level: LOCAL_LEVEL.to_owned(),
            method: LOCAL_METHOD.to_owned(),
            at: mark.at.clone(),
            auth_time: None,
            acr: None,
        });
        let mut context = context.clone();
        principal.apply(&mut context);
        context.extra.insert(
            PERSON_DECISION_KEY.to_owned(),
            serde_json::to_value(&mark).ok()?,
        );
        Some(context)
    }

    /// How many marks are held.
    #[cfg(all(test, feature = "auth"))]
    fn len(&self) -> usize {
        self.lock().len()
    }
}

/// A mark held for one call; dropping it removes whatever the handler did not take.
pub(crate) struct HeldMark {
    marks: std::sync::Arc<LocalMarks>,
    call: String,
}

impl HeldMark {
    /// Put the admitted call's mark in the slot reserved for it.
    pub(crate) fn fill(&self, mark: PersonMark) {
        self.marks.lock().insert(self.call.clone(), Some(mark));
    }
}

impl Drop for HeldMark {
    fn drop(&mut self) {
        self.marks.lock().remove(&self.call);
    }
}

/// `CONFIRMATION_REQUIRED` for a call the local page has not decided (the Ideas host-review
/// specification, section 7): retryable, with the decision, its page and the list. `public` is
/// `person.local.public_origin` when set, which the suggestion then names (A48).
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) fn local_required(
    command: &str,
    decision: &str,
    base: &str,
    public: Option<&str>,
) -> CommandError {
    let mut details = std::collections::HashMap::new();
    details.insert("decision".to_owned(), Value::from(decision));
    details.insert(
        "url".to_owned(),
        Value::from(format!("{base}/d/{decision}")),
    );
    details.insert("list".to_owned(), Value::from(format!("{base}/d/")));
    CommandError::new(
        error_codes::CONFIRMATION_REQUIRED,
        format!("'{command}' must be confirmed by a person on the local person page: {base}/d/{decision}"),
    )
    .with_suggestion(match public {
        None => "Ask the person to open the url (or the list) in a browser on this machine and confirm; then send the same call again. If nothing answers there, the person runs umbel person page-serve".to_owned(),
        Some(origin) => format!(
            "Ask the person to open the url (or the list) in a browser that reaches {origin} and confirm; then send the same call again. If nothing answers there, the person runs umbel person page-serve"
        ),
    })
    .with_retryable(true)
    .with_details(details)
}

/// `CONFIRMATION_DECLINED`: the person declined the call on the local page.
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) fn local_declined(command: &str) -> CommandError {
    CommandError::new(
        error_codes::CONFIRMATION_DECLINED,
        format!("The person declined '{command}' on the local person page"),
    )
    .with_suggestion("Ask the person what to change, and stage it again")
    .with_retryable(false)
}

/// `PERSON_DECISION_EXPIRED`: the local decision expired before it was decided.
#[cfg_attr(not(feature = "auth"), allow(dead_code))]
pub(crate) fn local_expired(command: &str) -> CommandError {
    CommandError::new(
        PERSON_DECISION_EXPIRED,
        format!("The person decision for '{command}' expired before it was decided"),
    )
    .with_suggestion("Send the call again: a new decision is begun")
    .with_retryable(true)
}

#[cfg(test)]
mod tests;

#![allow(clippy::unwrap_used)]

use super::*;
use afd::{Actor, Credentials};
use std::sync::Mutex;

/// A ledger that admits what it is told and records what it was asked.
struct Fake {
    admit: bool,
    asked: Mutex<Vec<(DecisionFor, String, String)>>,
}

impl DecisionLedger for Fake {
    fn admit(
        &self,
        _mark: &PersonMark,
        who: &DecisionFor,
        command: &str,
        input_digest: &str,
    ) -> Result<(), CommandError> {
        self.asked
            .lock()
            .unwrap()
            .push((who.clone(), command.to_owned(), input_digest.to_owned()));
        if self.admit {
            Ok(())
        } else {
            Err(not_decided(command))
        }
    }
}

fn config() -> Config {
    crate::workspace::ConfigFile::parse("config_version = 10\n")
        .and_then(|file| file.into_config(std::path::Path::new("/w")))
        .expect("a valid configuration")
}

fn input() -> Value {
    serde_json::json!({ "proposal": "p-1" })
}

/// An MCP context of a verified agent `corp/client` acting for `corp/ada`, decided for
/// `command` with `input`'s digest, with `humanPresent` when `present`.
fn context(command: &str, input: &Value, present: bool) -> CommandContext {
    let mut context = CommandContext::new();
    context.interface = Some(CommandInterface::Mcp);
    context.credentials = Some(std::sync::Arc::new(Credentials::new(
        "https://as.example.com",
        "ada",
        "client",
        "https://umbel.example.com/mcp",
        0,
        60,
    )));
    let mut principal = Principal::new(
        Actor::new(ActorKind::Agent)
            .with_id("corp/client")
            .with_on_behalf_of("corp/ada"),
        Transport::Http,
        Authentication::Verified,
    );
    principal.namespace = Some("corp".into());
    principal.issuer = Some("as".into());
    if present {
        principal.human_present = Some(crate::principal::HumanPresent {
            level: "verified".into(),
            method: "person-page".into(),
            at: "2026-11-08T00:00:00.000Z".into(),
            auth_time: Some("2026-11-08T00:00:00.000Z".into()),
            acr: Some("phr".into()),
        });
    }
    principal.apply(&mut context);
    let mark = PersonMark {
        id: "a".repeat(26),
        command: command.into(),
        input_digest: afd::input_digest(input).unwrap(),
        surface: Surface::Mcp,
        level: "verified".into(),
        method: "person-page".into(),
        namespace: "corp".into(),
        auth_time: "2026-11-08T00:00:00.000Z".into(),
        acr: "phr".into(),
        evidence: None,
        at: "2026-11-08T00:00:00.000Z".into(),
        excluded: Vec::new(),
    };
    context.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    context
}

fn fake(admit: bool) -> Fake {
    Fake {
        admit,
        asked: Mutex::new(Vec::new()),
    }
}

#[tokio::test]
async fn a_mark_admits_only_its_command_input_surface_and_caller_once_the_ledger_agrees() {
    let config = config();
    let ledger = std::sync::Arc::new(fake(true));
    let shared: std::sync::Arc<dyn DecisionLedger> = ledger.clone();
    let admitted = |context: &CommandContext, command: &str, input: &Value, surface| {
        let (config, context, command, input, ledger) = (
            config.clone(),
            context.clone(),
            command.to_owned(),
            input.clone(),
            std::sync::Arc::clone(&shared),
        );
        async move {
            admit(&config, &command, &input, &context, surface, Some(ledger))
                .await
                .is_ok()
        }
    };
    let good = context("gate-approve", &input(), true);
    assert!(admitted(&good, "gate-approve", &input(), Surface::Mcp).await);
    let asked = ledger.asked.lock().unwrap().pop().unwrap();
    assert_eq!(asked.0.subject, "ada");
    assert_eq!(asked.0.client_id.as_deref(), Some("client"));
    // Another command, another input, another surface: refused before the ledger.
    assert!(!admitted(&good, "gate-reject", &input(), Surface::Mcp).await);
    assert!(
        !admitted(
            &good,
            "gate-approve",
            &serde_json::json!({ "proposal": "p-2" }),
            Surface::Mcp
        )
        .await
    );
    assert!(!admitted(&good, "gate-approve", &input(), Surface::Cli).await);
    // No humanPresent, no mark, or the CLI interface: refused.
    assert!(
        !admitted(
            &context("gate-approve", &input(), false),
            "gate-approve",
            &input(),
            Surface::Mcp
        )
        .await
    );
    let mut unmarked = good.clone();
    unmarked.extra.remove(PERSON_DECISION_KEY);
    assert!(!admitted(&unmarked, "gate-approve", &input(), Surface::Mcp).await);
    let mut cli = good.clone();
    cli.interface = Some(CommandInterface::Cli);
    assert!(!admitted(&cli, "gate-approve", &input(), Surface::Mcp).await);
    assert!(ledger.asked.lock().unwrap().is_empty());
    // A ledger that refuses (another for, not approved, already run), or none: refused.
    let refusing: std::sync::Arc<dyn DecisionLedger> = std::sync::Arc::new(fake(false));
    assert!(
        admit(
            &config,
            "gate-approve",
            &input(),
            &good,
            Surface::Mcp,
            Some(refusing)
        )
        .await
        .is_err()
    );
    assert!(
        admit(&config, "gate-approve", &input(), &good, Surface::Mcp, None)
            .await
            .is_err()
    );
}

#[test]
fn the_plugin_is_told_of_a_decision_for_its_own_call_only() {
    let config = config();
    let good = context("gate-approve", &input(), true);
    let decided = attested(&config, "gate-approve", &input(), &good).unwrap();
    assert_eq!(decided.person, "corp/ada");
    assert_eq!(decided.surface, "mcp");
    assert_eq!(decided.namespace, "corp");
    assert_eq!(decided.acr, "phr");
    assert_eq!(decided.auth_time, "2026-11-08T00:00:00.000Z");
    // Another command (one the handler runs in process with the same context), another
    // input, no humanPresent, another interface or no mark: not told.
    assert!(attested(&config, "gate-reject", &input(), &good).is_none());
    assert!(
        attested(
            &config,
            "gate-approve",
            &serde_json::json!({ "proposal": "p-2" }),
            &good
        )
        .is_none()
    );
    let absent = context("gate-approve", &input(), false);
    assert!(attested(&config, "gate-approve", &input(), &absent).is_none());
    let mut cli = good.clone();
    cli.interface = Some(CommandInterface::Cli);
    assert!(attested(&config, "gate-approve", &input(), &cli).is_none());
    let mut unmarked = good.clone();
    unmarked.extra.remove(PERSON_DECISION_KEY);
    assert!(attested(&config, "gate-approve", &input(), &unmarked).is_none());
    // A mark of another namespace than the person the caller acts for.
    let mut elsewhere = good.clone();
    let mut mark = PersonMark::of(&good).unwrap();
    mark.namespace = "else".into();
    elsewhere.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(attested(&config, "gate-approve", &input(), &elsewhere).is_none());
}

/// The records host specification, section 6.1, check 2: the proof a standing fact is
/// written under is the one the person gate accepted for this command, on this surface, for
/// this input, by this caller. Every other call gets none.
#[test]
fn the_gate_proof_is_for_this_command_surface_input_and_caller() {
    use crate::plugins::{Assurance as Level, PersonDecl};
    let config = config();
    let terminal = PersonDecl::default();
    let over_mcp = PersonDecl {
        mcp: Some(Level::Verified),
        ..terminal
    };
    let at_page = PersonDecl {
        cli: Level::Verified,
        ..terminal
    };
    let proof = |command: &str, person: PersonDecl, input: &Value, context: &CommandContext| {
        gate_proof(&config, command, person, input, context)
    };

    // Over MCP: a decision on the person page for this very call.
    let good = context("notes-review", &input(), true);
    let assurance = proof("notes-review", over_mcp, &input(), &good).unwrap();
    assert_eq!(
        assurance,
        umbel_store::Assurance::verified("corp", "2026-11-08T00:00:00.000Z", "phr")
    );
    assert!(assurance.is_valid());
    // A decision for another command: one the handler runs in process, or a pipeline's
    // step, under the decided call's context.
    assert!(proof("notes-capture", over_mcp, &input(), &good).is_none());
    // For another input.
    let other = serde_json::json!({ "proposal": "p-2" });
    assert!(proof("notes-review", over_mcp, &other, &good).is_none());
    // For another person: a mark of a namespace the caller is not in, and a caller with no
    // person behind it.
    let mut elsewhere = good.clone();
    let mut mark = PersonMark::of(&good).unwrap();
    mark.namespace = "else".into();
    elsewhere.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(proof("notes-review", over_mcp, &input(), &elsewhere).is_none());
    let mut service = good.clone();
    let mut principal = Principal::from_context(&good).unwrap();
    principal.actor = Actor::new(ActorKind::Service).with_id("corp/sync");
    principal.apply(&mut service);
    assert!(proof("notes-review", over_mcp, &input(), &service).is_none());
    // Without `humanPresent`, without the mark, or with a mark that is not the page's.
    let absent = context("notes-review", &input(), false);
    assert!(proof("notes-review", over_mcp, &input(), &absent).is_none());
    let mut unmarked = good.clone();
    unmarked.extra.remove(PERSON_DECISION_KEY);
    assert!(proof("notes-review", over_mcp, &input(), &unmarked).is_none());
    let mut forged = good.clone();
    forged.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::json!({ "command": "notes-review", "level": "verified" }),
    );
    assert!(proof("notes-review", over_mcp, &input(), &forged).is_none());
    // A command that names no assurance over MCP takes none there, whatever the call
    // carries; nor does a decision made for MCP stand at the CLI, or the other way.
    assert!(proof("notes-review", terminal, &input(), &good).is_none());
    assert!(proof("notes-review", at_page, &input(), &good).is_none());
    let mut moved = good.clone();
    moved.interface = Some(CommandInterface::Cli);
    assert!(proof("notes-review", at_page, &input(), &moved).is_none());
    assert!(proof("notes-review", over_mcp, &input(), &moved).is_none());

    // At a terminal: the mark the CLI set after its prompt, naming this command.
    // What the CLI sets for a person at a terminal who answered the prompt of `confirmed`:
    // the confirmed mark and the human-present mark, both naming the command it ran.
    let cli = |confirmed: Option<&str>| {
        let mut context = CommandContext::new();
        context.interface = Some(CommandInterface::Cli);
        Principal::new(
            Actor::new(ActorKind::Human).with_id("local"),
            Transport::Cli,
            Authentication::Process,
        )
        .apply(&mut context);
        if let Some(confirmed) = confirmed {
            context.extra.insert(
                crate::middleware::HUMAN_CONFIRMED_KEY.to_owned(),
                Value::from(confirmed),
            );
            context.extra.insert(
                crate::authority::HUMAN_PRESENT_KEY.to_owned(),
                Value::from(confirmed),
            );
        }
        crate::authority::seal_cli(&mut context);
        context
    };
    let confirmed = cli(Some("notes-review"));
    let mut unsealed = confirmed.clone();
    unsealed.extra.remove(crate::authority::CLI_SEAL_KEY);
    assert!(proof("notes-review", terminal, &input(), &unsealed).is_none());
    assert_eq!(
        proof("notes-review", terminal, &input(), &confirmed),
        Some(umbel_store::Assurance::terminal())
    );
    // The terminal's mark is not bound to an input: one confirmation is one command.
    assert!(proof("notes-review", terminal, &other, &confirmed).is_some());
    // No mark; a mark naming another command, as a pipeline's step runs under its
    // pipeline's; and a mark that is not a command's name.
    assert!(proof("notes-review", terminal, &input(), &cli(None)).is_none());
    assert!(proof("notes-review", terminal, &input(), &cli(Some("notes-pipe"))).is_none());
    let mut truthy = cli(None);
    truthy.extra.insert(
        crate::middleware::HUMAN_CONFIRMED_KEY.to_owned(),
        Value::Bool(true),
    );
    assert!(proof("notes-review", terminal, &input(), &truthy).is_none());
    // An agent variable: the CLI asks and marks the confirmation, and withholds the
    // human-present mark. The plugin gate passes such a call; it carries no proof.
    let mut agent_variable = confirmed.clone();
    agent_variable
        .extra
        .remove(crate::authority::HUMAN_PRESENT_KEY);
    assert!(proof("notes-review", terminal, &input(), &agent_variable).is_none());
    // Nor does a human-present mark for another command, a caller that is not a human, or
    // one that did not come through the CLI's own transport.
    let mut elsewhere_present = confirmed.clone();
    elsewhere_present.extra.insert(
        crate::authority::HUMAN_PRESENT_KEY.to_owned(),
        Value::from("notes-pipe"),
    );
    assert!(proof("notes-review", terminal, &input(), &elsewhere_present).is_none());
    for (kind, transport) in [
        (ActorKind::Agent, Transport::Cli),
        (ActorKind::Human, Transport::Library),
    ] {
        let mut other = confirmed.clone();
        let authentication = if transport == Transport::Cli {
            Authentication::Process
        } else {
            Authentication::Embedder
        };
        Principal::new(Actor::new(kind).with_id("local"), transport, authentication)
            .apply(&mut other);
        assert!(proof("notes-review", terminal, &input(), &other).is_none());
    }
    // The terminal mark never stands in for `verified`, at the CLI or over MCP.
    assert!(proof("notes-review", at_page, &input(), &confirmed).is_none());
    let mut over = confirmed.clone();
    over.interface = Some(CommandInterface::Mcp);
    assert!(proof("notes-review", over_mcp, &input(), &over).is_none());
    assert!(proof("notes-review", terminal, &input(), &over).is_none());
    // Anything that is neither the CLI nor MCP (a batch, an in-process agent, the library)
    // has no proof, whatever marks it carries.
    for interface in [None, Some(CommandInterface::Agent)] {
        let mut context = confirmed.clone();
        context.interface = interface;
        for person in [terminal, at_page, over_mcp] {
            assert!(proof("notes-review", person, &input(), &context).is_none());
        }
        let mut decided = good.clone();
        decided.interface = interface;
        for person in [terminal, at_page, over_mcp] {
            assert!(proof("notes-review", person, &input(), &decided).is_none());
        }
    }
}

#[test]
fn the_page_asked_for_is_named_only_to_the_preview_it_runs() {
    let mut context = CommandContext::new();
    assert!(page_of("gate-preview", &context).is_none());
    context.extra.insert(
        PREVIEW_PAGE_KEY.to_owned(),
        serde_json::json!({ "preview": "gate-preview", "page": 3 }),
    );
    assert_eq!(page_of("gate-preview", &context), Some(3));
    assert!(page_of("gate-approve", &context).is_none());
    for value in [
        serde_json::json!({ "preview": "gate-preview", "page": 0 }),
        serde_json::json!({ "preview": "gate-preview", "page": "2" }),
        Value::Null,
    ] {
        context.extra.insert(PREVIEW_PAGE_KEY.to_owned(), value);
        assert!(page_of("gate-preview", &context).is_none());
    }
}

#[test]
fn the_hosts_check_is_named_only_to_the_preview_it_runs() {
    let mut context = CommandContext::new();
    assert!(check_of("gate-preview", &context).is_none());
    context.extra.insert(
        PERSON_CHECK_KEY.to_owned(),
        serde_json::json!({ "command": "gate-approve", "preview": "gate-preview", "surface": "mcp" }),
    );
    let check = check_of("gate-preview", &context).unwrap();
    assert_eq!(check.command, "gate-approve");
    assert_eq!(check.surface, "mcp");
    // Any other command run with the context, or a surface that is not one: none.
    assert!(check_of("gate-approve", &context).is_none());
    context.extra.insert(
        PERSON_CHECK_KEY.to_owned(),
        serde_json::json!({ "command": "gate-approve", "preview": "gate-preview", "surface": "web" }),
    );
    assert!(check_of("gate-preview", &context).is_none());
    context
        .extra
        .insert(PERSON_CHECK_KEY.to_owned(), Value::Null);
    assert!(check_of("gate-preview", &context).is_none());
}

/// A workspace in mode `none` whose local page is served, the stdio caller acting for `ada`.
#[cfg(feature = "auth")]
fn local_config() -> Config {
    crate::workspace::ConfigFile::parse(
        "config_version = 10\n[principal]\nlocal_id = \"local\"\non_behalf_of = \"ada\"\n[person.local]\nenabled = true\n",
    )
    .and_then(|file| file.into_config(std::path::Path::new("/w")))
    .expect("a valid configuration")
}

/// An MCP context of the stdio caller, marked `local` for `command` with `input`'s digest
/// when `marked`, as the plugin gate's wrapper hands it to the handler.
#[cfg(feature = "auth")]
fn stdio(command: &str, input: &Value, marked: bool) -> CommandContext {
    let mut context = CommandContext::new().with_trace_id("trace-1");
    context.interface = Some(CommandInterface::Mcp);
    Principal::new(
        Actor::new(ActorKind::Agent)
            .with_id("local")
            .with_on_behalf_of("ada"),
        Transport::Stdio,
        Authentication::Process,
    )
    .apply(&mut context);
    if !marked {
        return context;
    }
    let marks = std::sync::Arc::new(LocalMarks::default());
    let _held = marks.hold("call-1", local_mark(command, input)).unwrap();
    marks.take_for(command, "call-1", &context).unwrap()
}

#[cfg(feature = "auth")]
fn local_mark(command: &str, input: &Value) -> PersonMark {
    PersonMark {
        id: "b".repeat(26),
        command: command.into(),
        input_digest: afd::input_digest(input).unwrap(),
        surface: Surface::Mcp,
        level: LOCAL_LEVEL.into(),
        method: LOCAL_METHOD.into(),
        namespace: LOCAL_NAMESPACE.into(),
        auth_time: String::new(),
        acr: String::new(),
        evidence: None,
        at: "2026-11-13T00:00:00.000Z".into(),
        excluded: vec!["bed-1-a".into()],
    }
}

/// The Ideas host-review specification, section 6.2 (#4672): the local page decides for the
/// workspace's stdio caller and the bearer-authenticated mode-`none` HTTP caller
/// (`agent:loopback`), and its mark is told as `local` to that call alone.
#[cfg(feature = "auth")]
#[test]
fn a_local_mark_is_local_for_the_stdio_callers_own_call_only() {
    use crate::plugins::{Assurance as Level, PersonDecl};
    let config = local_config();
    let over_mcp = PersonDecl {
        mcp: Some(Level::Verified),
        ..PersonDecl::default()
    };
    let marked = stdio("notes-verify", &input(), true);
    let who = for_of_local(&config, &marked).unwrap();
    assert_eq!(who.namespace, LOCAL_NAMESPACE);
    assert_eq!(who.subject, "human:ada");
    assert!(who.issuer.is_none() && who.client_id.is_none());
    let decided = attested(&config, "notes-verify", &input(), &marked).unwrap();
    assert_eq!(decided.level, "local");
    assert_eq!(decided.person, "human:ada");
    assert!(decided.namespace.is_empty() && decided.auth_time.is_empty());
    assert_eq!(decided.excluded, vec!["bed-1-a".to_owned()]);
    // Recorded as `local`, never `verified`.
    let proof = gate_proof(&config, "notes-verify", over_mcp, &input(), &marked).unwrap();
    assert_eq!(proof, umbel_store::Assurance::local());
    assert!(proof.is_valid());
    // Another command, another input, the CLI, or no `humanPresent`: nothing.
    assert!(attested(&config, "notes-other", &input(), &marked).is_none());
    let other = serde_json::json!({ "proposal": "p-2" });
    assert!(attested(&config, "notes-verify", &other, &marked).is_none());
    let mut cli = marked.clone();
    cli.interface = Some(CommandInterface::Cli);
    assert!(attested(&config, "notes-verify", &input(), &cli).is_none());
    let mut absent = marked.clone();
    let mut principal = Principal::from_context(&absent).unwrap();
    principal.human_present = None;
    principal.apply(&mut absent);
    assert!(attested(&config, "notes-verify", &input(), &absent).is_none());
    // A mark claiming `verified` on the local page's decision is no verified decision.
    let mut claimed = marked.clone();
    let mut mark = PersonMark::of(&marked).unwrap();
    mark.level = "verified".into();
    mark.method = "person-page".into();
    claimed.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(attested(&config, "notes-verify", &input(), &claimed).is_none());
    // A `local` mark carrying `evidence` is refused too.
    let mut padded_local = marked.clone();
    let mut mark = PersonMark::of(&marked).unwrap();
    mark.evidence = Some(umbel_store::Evidence {
        rule: "entra-passkey".into(),
        acr_claim: "acrs".into(),
        amr: vec!["fido".into()],
    });
    padded_local.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(attested(&config, "notes-verify", &input(), &padded_local).is_none());
    assert!(gate_proof(&config, "notes-verify", over_mcp, &input(), &padded_local).is_none());
    // The loopback HTTP agent of mode `none` IS admitted when `person.local.enabled` is true
    // and Umbel's bearer layer sealed the request (#4672), with its own distinct `actor`
    // (`agent:loopback`), transport binding `Some("local:http")`, and the workspace's local
    // subject (`human:ada`), and its mark attests at level `local`.
    let loopback_unsealed = {
        let mut context = CommandContext::new().with_trace_id("trace-http");
        context.interface = Some(CommandInterface::Mcp);
        Principal::new(
            Actor::new(ActorKind::Agent).with_id("loopback"),
            Transport::Http,
            Authentication::None,
        )
        .apply(&mut context);
        let marks = std::sync::Arc::new(LocalMarks::default());
        let _held = marks
            .hold("call-http-unsealed", local_mark("notes-verify", &input()))
            .unwrap();
        marks
            .take_for("notes-verify", "call-http-unsealed", &context)
            .unwrap()
    };
    // Without the host's bearer seal (e.g. direct `Host::mcp_server()` without `require_bearer`),
    // HTTP loopback is refused.
    assert!(for_of_local(&config, &loopback_unsealed).is_err());
    assert!(attested(&config, "notes-verify", &input(), &loopback_unsealed).is_none());
    assert!(
        gate_proof(
            &config,
            "notes-verify",
            over_mcp,
            &input(),
            &loopback_unsealed
        )
        .is_none()
    );

    let loopback = {
        let mut context = loopback_unsealed.clone();
        crate::authority::seal_loopback_bearer(&mut context);
        context
    };
    let (http_who, http_binding) = for_of_local_with_binding(&config, &loopback).unwrap();
    let (stdio_who, stdio_binding) = for_of_local_with_binding(&config, &marked).unwrap();
    assert_eq!(stdio_who, who);
    assert_eq!(stdio_binding, None);
    assert_eq!(http_binding, Some(LOCAL_HTTP_BINDING));
    assert_eq!(http_who.namespace, LOCAL_NAMESPACE);
    assert_eq!(http_who.subject, "human:ada");
    assert_eq!(http_who.actor.kind, ActorKind::Agent);
    assert_eq!(http_who.actor.id.as_deref(), Some("loopback"));
    assert!(http_who.actor.on_behalf_of.is_none());
    assert!(http_who.issuer.is_none() && http_who.client_id.is_none());
    // Distinct actor and transport binding from stdio so neither can spend the other's decisions.
    assert_ne!(http_who.actor, who.actor);
    assert_ne!(http_who, who);
    let http_decided = attested(&config, "notes-verify", &input(), &loopback).unwrap();
    assert_eq!(http_decided.level, "local");
    assert_eq!(http_decided.person, "human:ada");
    assert!(http_decided.namespace.is_empty() && http_decided.auth_time.is_empty());
    assert_eq!(http_decided.excluded, vec!["bed-1-a".to_owned()]);
    assert_eq!(
        gate_proof(&config, "notes-verify", over_mcp, &input(), &loopback),
        Some(umbel_store::Assurance::local())
    );
    // Mode `none` with `person.local.enabled = false` refuses both stdio and HTTP loopback.
    let disabled = crate::workspace::ConfigFile::parse(
        "config_version = 10\n\n[principal]\non_behalf_of = \"ada\"\n",
    )
    .and_then(|file| file.into_config(std::path::Path::new("/w")))
    .unwrap();
    assert!(for_of_local(&disabled, &marked).is_err());
    assert!(for_of_local(&disabled, &loopback).is_err());
    assert!(attested(&disabled, "notes-verify", &input(), &loopback).is_none());
    assert!(gate_proof(&disabled, "notes-verify", over_mcp, &input(), &loopback).is_none());
    // Non-agent stdio principal is refused (`principal.v2.json` requires `kind: "agent"`).
    let mut human_stdio = marked.clone();
    Principal::new(
        Actor::new(ActorKind::Human).with_id("ada"),
        Transport::Stdio,
        Authentication::Process,
    )
    .apply(&mut human_stdio);
    assert!(for_of_local(&config, &human_stdio).is_err());
    // Non-loopback or tampered HTTP `Authentication::None` principals are refused.
    for bad_actor in [
        Actor::new(ActorKind::Agent).with_id("other"),
        Actor::new(ActorKind::Human).with_id("loopback"),
        Actor::new(ActorKind::Agent)
            .with_id("loopback")
            .with_on_behalf_of("ada"),
        Actor::new(ActorKind::Service).with_id("loopback"),
    ] {
        let mut bad = CommandContext::new().with_trace_id("trace-bad");
        bad.interface = Some(CommandInterface::Mcp);
        crate::authority::seal_loopback_bearer(&mut bad);
        Principal::new(bad_actor, Transport::Http, Authentication::None).apply(&mut bad);
        assert!(for_of_local(&config, &bad).is_err());
    }
    // An HTTP loopback principal carrying namespace, issuer, token_binding, delegation_chain,
    // scopes, or spaces is refused.
    for mutate in [
        (|p: &mut Principal| p.namespace = Some("corp".into())) as fn(&mut Principal),
        |p| p.issuer = Some("idp".into()),
        |p| p.token_binding = Some(crate::auth::TokenBinding::Bearer),
        |p| {
            p.delegation_chain.push(crate::auth::ChainEntry {
                kind: ActorKind::Agent,
                id: "corp/bot".into(),
            })
        },
        |p| p.scopes = Some(vec!["umbel:read".into()]),
        |p| {
            p.spaces = Some(std::collections::BTreeMap::from([(
                "main".into(),
                vec!["read".into()],
            )]))
        },
    ] {
        let mut mutated = loopback.clone();
        let mut principal = Principal::from_context(&mutated).unwrap();
        mutate(&mut principal);
        principal.apply(&mut mutated);
        assert!(for_of_local(&config, &mutated).is_err());
        assert!(attested(&config, "notes-verify", &input(), &mutated).is_none());
    }
    // HTTP loopback without `humanPresent` or with a forged `verified` mark is refused.
    let mut http_no_present = loopback.clone();
    let mut principal = Principal::from_context(&http_no_present).unwrap();
    principal.human_present = None;
    principal.apply(&mut http_no_present);
    assert!(attested(&config, "notes-verify", &input(), &http_no_present).is_none());
    let mut http_forged_verified = loopback.clone();
    let mut mark = PersonMark::of(&loopback).unwrap();
    mark.level = "verified".into();
    mark.method = "person-page".into();
    http_forged_verified.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(attested(&config, "notes-verify", &input(), &http_forged_verified).is_none());
    // Library and hosted callers are refused.
    let library = {
        let mut context = marked.clone();
        Principal::new(
            Actor::new(ActorKind::Human).with_id("ada"),
            Transport::Library,
            Authentication::Embedder,
        )
        .apply(&mut context);
        context
    };
    assert!(for_of_local(&config, &library).is_err());
    assert!(for_of_local(&config, &context("notes-verify", &input(), true)).is_err());
    // Hosted modes (`oauth` and `gateway`): the local page is never served and no local mark counts.
    let oauth_config = crate::workspace::ConfigFile::parse(
        "config_version = 10\n\n[principal]\nlocal_id = \"corp/ada\"\n\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"oauth\"\n\n[auth.namespaces.corp]\n\n[auth.issuers.corp-idp]\nissuer = \"https://idp.example.com\"\naccess_tokens = true\nnamespace = \"corp\"\n",
    )
    .and_then(|file| file.into_config(std::path::Path::new("/w")))
    .unwrap();
    let gateway_config = crate::workspace::ConfigFile::parse(
        "config_version = 10\n\n[principal]\nlocal_id = \"corp/ada\"\n\n[http]\nbind = \"127.0.0.1:8443\"\npublic_url = \"https://umbel.example.com/mcp\"\nallowed_hosts = [\"umbel.example.com\"]\n\n[auth]\nmode = \"gateway\"\n\n[auth.namespaces.corp]\n\n[auth.gateway]\nalias = \"edge\"\nnamespace = \"corp\"\nissuer = \"https://gateway.example.com\"\nkeys = \"secrets/gateway/jwks.json\"\nmax_scopes = [\"umbel:read\"]\n",
    )
    .and_then(|file| file.into_config(std::path::Path::new("/w")))
    .unwrap();
    for hosted in [&oauth_config, &gateway_config] {
        assert!(for_of_local(hosted, &marked).is_err());
        assert!(for_of_local(hosted, &loopback).is_err());
        assert!(attested(hosted, "notes-verify", &input(), &marked).is_none());
        assert!(attested(hosted, "notes-verify", &input(), &loopback).is_none());
        assert!(gate_proof(hosted, "notes-verify", over_mcp, &input(), &marked).is_none());
        assert!(gate_proof(hosted, "notes-verify", over_mcp, &input(), &loopback).is_none());
    }
}

#[cfg(feature = "auth")]
#[test]
fn a_held_mark_is_taken_once_for_its_command_and_dropped_with_its_call() {
    let marks = std::sync::Arc::new(LocalMarks::default());
    let context = stdio("notes-verify", &input(), false);
    let held = marks
        .hold("call-1", local_mark("notes-verify", &input()))
        .unwrap();
    // One mark a dispatch, and none for a call with no dispatch id.
    assert!(
        marks
            .hold("call-1", local_mark("notes-verify", &input()))
            .is_none()
    );
    assert!(
        marks
            .hold("", local_mark("notes-verify", &input()))
            .is_none()
    );
    // Not by trace id, which a caller chooses (#3590): a context with no dispatch id, or
    // whose trace id is the slot's key, takes nothing.
    let under_trace = marks.hold("trace-1", local_mark("notes-verify", &input()));
    assert!(marks.take("notes-verify", &context).is_none());
    drop(under_trace);
    // Another command of the same dispatch gets nothing.
    assert!(marks.take_for("notes-other", "call-1", &context).is_none());
    let taken = marks.take_for("notes-verify", "call-1", &context).unwrap();
    assert!(PersonMark::of(&taken).is_some());
    let present = Principal::from_context(&taken)
        .unwrap()
        .human_present
        .unwrap();
    assert_eq!(
        (present.level.as_str(), present.method.as_str()),
        ("local", "local-page")
    );
    // Taken once.
    assert!(marks.take_for("notes-verify", "call-1", &context).is_none());
    drop(held);
    // A mark the handler never took goes with its call.
    let held = marks
        .hold("call-1", local_mark("notes-verify", &input()))
        .unwrap();
    assert_eq!(marks.len(), 1);
    drop(held);
    assert_eq!(marks.len(), 0);
}

#[test]
fn a_service_or_a_caller_without_credentials_has_no_person() {
    let mut service = context("gate-approve", &input(), true);
    let mut principal = Principal::from_context(&service).unwrap();
    principal.actor = Actor::new(ActorKind::Service).with_id("corp/bot");
    principal.apply(&mut service);
    assert!(for_of_mcp(&service).is_err());
    let mut bare = context("gate-approve", &input(), true);
    bare.credentials = None;
    assert!(for_of_mcp(&bare).is_err());
    // A person outside the caller's namespace.
    let mut other = context("gate-approve", &input(), true);
    let mut principal = Principal::from_context(&other).unwrap();
    principal.actor = Actor::new(ActorKind::Agent)
        .with_id("corp/client")
        .with_on_behalf_of("else/ada");
    principal.apply(&mut other);
    assert!(for_of_mcp(&other).is_err());
}

#[tokio::test]
async fn a_declared_mark_is_admitted_only_with_person_page_and_valid_evidence() {
    use crate::plugins::{Assurance as Level, PersonDecl};
    let config = config();
    let evidence = umbel_store::Evidence {
        rule: "entra-passkey".into(),
        acr_claim: "acrs".into(),
        amr: vec!["fido".into(), "mfa".into()],
    };
    let make_declared = |method: &str,
                         present_level: &str,
                         present_method: &str,
                         ev: Option<umbel_store::Evidence>| {
        let mut ctx = context("gate-approve", &input(), false);
        let mut principal = Principal::from_context(&ctx).unwrap();
        principal.human_present = Some(crate::principal::HumanPresent {
            level: present_level.into(),
            method: present_method.into(),
            at: "2026-12-03T08:00:00.000Z".into(),
            auth_time: Some("2026-12-03T08:00:00.000Z".into()),
            acr: Some("c1".into()),
        });
        principal.apply(&mut ctx);
        let mut mark = PersonMark::of(&ctx).unwrap();
        mark.level = DECLARED_LEVEL.into();
        mark.method = method.into();
        mark.acr = "c1".into();
        mark.evidence = ev;
        ctx.extra.insert(
            PERSON_DECISION_KEY.to_owned(),
            serde_json::to_value(mark).unwrap(),
        );
        ctx
    };
    let over_mcp = PersonDecl {
        mcp: Some(Level::Verified),
        ..PersonDecl::default()
    };
    let good = make_declared(
        "person-page",
        "declared",
        "person-page",
        Some(evidence.clone()),
    );
    let decided = attested(&config, "gate-approve", &input(), &good).unwrap();
    assert_eq!(decided.level, "declared");
    assert_eq!(decided.acr, "c1");
    assert_eq!(decided.evidence.as_deref(), Some(&evidence));
    let proof = gate_proof(&config, "gate-approve", over_mcp, &input(), &good).unwrap();
    assert_eq!(
        proof,
        umbel_store::Assurance::declared(
            "corp",
            "2026-11-08T00:00:00.000Z",
            "c1",
            evidence.clone()
        )
    );
    let ledger: std::sync::Arc<dyn DecisionLedger> = std::sync::Arc::new(fake(true));
    assert!(
        admit(
            &config,
            "gate-approve",
            &input(),
            &good,
            Surface::Mcp,
            Some(std::sync::Arc::clone(&ledger)),
        )
        .await
        .is_ok()
    );
    // Any method other than `person-page`, missing/invalid evidence, or mismatched
    // `humanPresent` is refused at every resume gate.
    let bad_cases = [
        make_declared(
            "local-page",
            "declared",
            "person-page",
            Some(evidence.clone()),
        ),
        make_declared(
            "cli-terminal",
            "declared",
            "person-page",
            Some(evidence.clone()),
        ),
        make_declared(
            "person-page",
            "declared",
            "local-page",
            Some(evidence.clone()),
        ),
        make_declared(
            "person-page",
            "verified",
            "person-page",
            Some(evidence.clone()),
        ),
        make_declared("person-page", "declared", "person-page", None),
        make_declared(
            "person-page",
            "declared",
            "person-page",
            Some(umbel_store::Evidence {
                rule: "standard".into(),
                ..evidence.clone()
            }),
        ),
    ];
    for bad in &bad_cases {
        assert!(attested(&config, "gate-approve", &input(), bad).is_none());
        assert!(gate_proof(&config, "gate-approve", over_mcp, &input(), bad).is_none());
        assert!(
            admit(
                &config,
                "gate-approve",
                &input(),
                bad,
                Surface::Mcp,
                Some(std::sync::Arc::clone(&ledger)),
            )
            .await
            .is_err()
        );
    }
    // A `verified` mark carrying evidence is refused too.
    let mut padded_verified = context("gate-approve", &input(), true);
    let mut mark = PersonMark::of(&padded_verified).unwrap();
    mark.evidence = Some(evidence);
    padded_verified.extra.insert(
        PERSON_DECISION_KEY.to_owned(),
        serde_json::to_value(mark).unwrap(),
    );
    assert!(attested(&config, "gate-approve", &input(), &padded_verified).is_none());
    assert!(
        admit(
            &config,
            "gate-approve",
            &input(),
            &padded_verified,
            Surface::Mcp,
            Some(ledger),
        )
        .await
        .is_err()
    );
}

//! Proposals and the verification lifecycle (specification section 9, decisions D62, D63 and
//! D17): the knowledge base changes only by proposal. A proposal is a decision trace kept as a
//! record; a person at a terminal approves or rejects it; applying one writes the file through
//! the `content_write` grant and puts the document with the proposal as its lineage. Before
//! approve's and reject's prompts the command line shows `knowledge-proposal-preview` (phase 4
//! section 8.1). A drafter's pipeline step submits and withdraws through
//! `knowledge-propose-batch` and reads its decisions with `knowledge-proposal-feed` (phase 4
//! sections 3.2, 7.1 and 9.1). `knowledge-auto-approve` applies what an area's opted-in rule
//! holds for, as the policy's decision (section 8.3).

mod apply;
mod area;
mod attest;
mod auto;
mod batch;
mod checks;
mod common;
mod diff;
mod document;
mod feed;
mod model;
mod preview;
mod propose;
mod redact;
mod review;
mod sources;
mod verify;

use serde_json::Value;
use umbel_sdk::{Cx, Outcome};

/// Run one of the proposal commands, or `None` when `name` is not one.
pub(crate) fn dispatch(name: &str, input: &Value, cx: &mut Cx) -> Option<Outcome> {
    Some(match name {
        "knowledge-propose" => propose::run(input, cx),
        "knowledge-propose-batch" => batch::run(input, cx),
        "knowledge-proposal-feed" => feed::run(input, cx),
        "knowledge-proposal-list" => review::list(input, cx),
        "knowledge-proposal-show" => review::show(input, cx),
        "knowledge-proposal-preview" | "knowledge-rejection-preview" => preview::run(input, cx),
        "knowledge-withdraw" => review::withdraw(input, cx),
        "knowledge-approve" => apply::approve(input, cx),
        "knowledge-auto-approve" => auto::run(input, cx),
        "knowledge-reject" => apply::reject(input, cx),
        "knowledge-verify" => verify::run(input, cx),
        _ => return None,
    })
}

/// `knowledge-erasure-sweep` (phase 5 section 8.5): the host's own task, reached through
/// [`umbel_sdk::Plugin::erasure_sweep`] and never by name.
pub(crate) fn erasure_sweep(cx: &Cx) -> Outcome {
    redact::host_sweep(cx)
}

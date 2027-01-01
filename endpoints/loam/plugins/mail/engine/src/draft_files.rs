//! App-only attachment windows and the MIME representation measured before upload.
use super::{draft_not_found, invalid, refusal, result_of, unsafe_in_subject};
use crate::commands::store_failure;
use crate::engine::Engine;
use crate::log::BlobId;
use crate::provider::{
    sends_by_api,
    smtp::{OutgoingMessage, build_parts, new_message_id},
};
use crate::read::{base64, parameter, required};
use crate::store::{AccountRow, DraftRefusal, DraftRow, Store};
use afd::{
    CommandContext, CommandDefinition, CommandError, CommandHandler, CommandResult, ExposeOptions,
    JsonSchemaType, failure, success,
};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

const WINDOW: usize = 700 * 1024;
const UNKNOWN: &str = "application/octet-stream";

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileInfo {
    pub(crate) name: String,
    #[serde(rename = "type")]
    kind: String,
    pub(crate) size: usize,
    type_differs: bool,
    pub(crate) sha256: String,
}

fn header(file: &FileInfo, boundary: &str) -> String {
    // RFC 2231: encode every byte so quotes, delimiters and non-ASCII
    // never acquire header syntax. The name is bounded to 255 UTF-8 bytes.
    let encoded: String = file.name.bytes().map(|b| format!("%{b:02X}")).collect();
    format!(
        "--{boundary}\r\nContent-Type: {}\r\nContent-Disposition: attachment;\r\n filename*=UTF-8''{encoded}\r\nContent-Transfer-Encoding: base64\r\n\r\n",
        file.kind
    )
}

fn encoded_size(size: usize) -> usize {
    size.div_ceil(3) * 4 + size.div_ceil(57) * 2
}

/// With no payloads this counts exactly the same headers, boundaries and
/// wrapped base64 as the wire writer, without allocating a file of that size.
pub(super) fn message(
    msg: &OutgoingMessage<'_>,
    files: &[FileInfo],
    payloads: Option<&[Vec<u8>]>,
) -> (Vec<u8>, usize) {
    // "=_" cannot occur in quoted-printable output or in base64.
    let boundary = format!(
        "=_loam_{}",
        msg.message_id.split('@').next().unwrap_or_default()
    );
    let mut out = build_parts(msg, (!files.is_empty()).then_some(&boundary));
    let mut extra = 0;
    if !files.is_empty() {
        if !out.ends_with("\r\n") {
            out.push_str("\r\n");
        }
        for (index, file) in files.iter().enumerate() {
            out.push_str(&header(file, &boundary));
            if let Some(payloads) = payloads {
                for line in payloads[index].chunks(57) {
                    out.push_str(&base64(line));
                    out.push_str("\r\n");
                }
            } else {
                extra += encoded_size(file.size);
            }
        }
        out.push_str(&format!("--{boundary}--\r\n"));
    }
    let length = out.len() + extra;
    (out.into_bytes(), length)
}

fn too_large(left: usize) -> CommandError {
    CommandError::new(
        "DRAFT_TOO_LARGE",
        format!("There are {left} bytes left for the encoded file in this message."),
    )
    .with_suggestion("Choose a smaller file or remove another attachment.")
}
fn provider_limit(account: &AccountRow) -> usize {
    if sends_by_api(&account.provider) {
        25_000_000
    } else {
        20_000_000
    }
}

pub(super) fn check_size(
    store: &Store,
    row: &DraftRow,
    account: &AccountRow,
    now: i64,
) -> Checked<()> {
    if row.files.is_empty() {
        return Ok(());
    }
    let id = new_message_id(&account.address)
        .map_err(|_| store_failure(&crate::store::StoreError::Random))?;
    let reply = row
        .answers
        .map(|id| store.reply_headers(id, account.id))
        .transpose()
        .map_err(|e| store_failure(&e))?
        .flatten()
        .unwrap_or_default();
    let msg = OutgoingMessage {
        from: &account.address,
        to: &row.recipients.to,
        cc: &row.recipients.cc,
        bcc: &row.recipients.bcc,
        subject: &row.subject,
        body: &row.body,
        date_ms: now,
        message_id: &id,
        in_reply_to: reply.in_reply_to.as_deref(),
        references: &reply.references,
        include_bcc: sends_by_api(&account.provider),
    };
    let limit = row
        .size_limit
        .unwrap_or(usize::MAX)
        .min(provider_limit(account));
    let (_, size) = message(&msg, &row.files, None);
    if size > limit {
        let last = row.files.last().map_or(0, |f| encoded_size(f.size));
        return Err(Box::new(too_large(limit.saturating_sub(size - last))));
    }
    Ok(())
}

struct Change {
    engine: Arc<Engine>,
    add: bool,
}
type Checked<T> = Result<T, Box<CommandError>>;
fn bad() -> Box<CommandError> {
    invalid(
        "The file or its next part is invalid.",
        "Choose a file with a plain name and send its parts in order.",
    )
}
fn checked_row(store: &Store, id: i64, revision: i64) -> Checked<DraftRow> {
    let row = store
        .draft(id)
        .map_err(|e| Box::new(store_failure(&e)))?
        .ok_or_else(|| Box::new(draft_not_found(id)))?;
    if row.revision != revision {
        return Err(Box::new(refusal(
            id,
            DraftRefusal::Changed {
                revision: row.revision,
            },
        )));
    }
    if row.state() != "open" {
        return Err(invalid(
            "Only an open draft can be changed.",
            "Open a draft in Mail and try again.",
        ));
    }
    Ok(row)
}

struct Window<'a> {
    name: &'a str,
    declared: &'a str,
    size: usize,
    from: usize,
    bytes: &'a str,
}
impl<'a> Window<'a> {
    fn parse(input: &'a Value) -> Checked<Self> {
        let name = input["name"].as_str().ok_or_else(bad)?;
        let declared = input["type"].as_str().ok_or_else(bad)?;
        if name.len() > 255
            || matches!(name.trim(), "" | "." | "..")
            || name.contains(['/', '\\', ':'])
            || name.chars().any(|c| c.is_control() || unsafe_in_subject(c))
            || declared.len() > 255
        {
            return Err(bad());
        }
        let size = usize::try_from(required(input, "size")?).map_err(|_| bad())?;
        let from = usize::try_from(required(input, "from")?).map_err(|_| bad())?;
        if from > size {
            return Err(bad());
        }
        Ok(Self {
            name,
            declared,
            size,
            from,
            bytes: input["bytes"].as_str().ok_or_else(bad)?,
        })
    }

    fn key(&self, row: &DraftRow) -> BlobId {
        BlobId::of(
            json!([row.id, row.revision, self.name, self.declared, self.size])
                .to_string()
                .as_bytes(),
        )
    }

    fn candidate(
        &self,
        store: &Store,
        row: &mut DraftRow,
        account: &AccountRow,
        now: i64,
    ) -> Checked<FileInfo> {
        if row.files.len() >= 10
            || 43 + 2 * row.recipients.count() + 6 * (row.files.len() + 1) > 200
        {
            return Err(invalid(
                "Mail can show up to ten files and fewer recipients with each file.",
                "Remove a file or some recipients before attaching another.",
            ));
        }
        // Reserve the longest detected type until the bytes identify it.
        let info = FileInfo {
            name: self.name.into(),
            kind: "application/x-7z-compressed".into(),
            size: self.size.min(25_000_001),
            type_differs: false,
            sha256: "0".repeat(64),
        };
        row.files.push(info.clone());
        check_size(store, row, account, now)?;
        if self.from == 0 {
            let tokens = store.tokens().map_err(|e| Box::new(store_failure(&e)))?;
            let bases = store
                .recipient_bases(row)
                .map_err(|e| Box::new(store_failure(&e)))?;
            let mut preview =
                super::draft_json(row, Some(&account.address), &tokens, Some(&bases), true);
            preview["revision"] = json!(row.revision + 1);
            preview["updatedAt"] = json!(now);
            if preview.to_string().len() > 64 * 1024 {
                return Err(invalid(
                    "This message is too long to show its files in the send question.",
                    "Shorten the message or remove a file and try again.",
                ));
            }
        }
        row.files.pop();
        Ok(info)
    }

    fn append(
        &self,
        store: &Store,
        row: &mut DraftRow,
        account: &AccountRow,
        now: i64,
    ) -> Checked<bool> {
        let mut info = self.candidate(store, row, account, now)?;
        if self.bytes.is_empty() && self.size > 0 && self.from == 0 {
            return Ok(false);
        }
        if self.bytes.len() > WINDOW.div_ceil(3) * 4 {
            return Err(bad());
        }
        let bytes = crate::provider::gmail::base64url_decode(self.bytes).ok_or_else(bad)?;
        if bytes.len() > WINDOW
            || self.from + bytes.len() > self.size
            || (bytes.is_empty() && self.size != 0)
            || base64(&bytes) != self.bytes
        {
            return Err(bad());
        }
        let key = self.key(row);
        let Some(data) = store
            .stage_file(key, self.from, &bytes, self.size)
            .map_err(|_| bad())?
        else {
            return Ok(false);
        };
        let id = BlobId::of(&data);
        info.sha256 = id.to_hex();
        if row.files.iter().any(|f| f.sha256 == info.sha256) {
            return Err(invalid(
                "That file is already attached.",
                "Remove the existing file first to change its name.",
            ));
        }
        let detected = crate::derive::sniff(&data);
        info.kind = detected.unwrap_or(UNKNOWN).into();
        info.type_differs = detected
            .is_some_and(|kind| crate::derive::upload_differs(kind, self.declared, self.name));
        row.files.push(info);
        check_size(store, row, account, now)?;
        store
            .keep_file(id, &data)
            .map_err(|e| Box::new(store_failure(&e)))?;
        Ok(true)
    }
}

impl Change {
    async fn apply(&self, input: &Value, now: i64) -> Checked<Value> {
        let id = required(input, "draft")?;
        let revision = required(input, "revision")?;
        let window = self.add.then(|| Window::parse(input)).transpose()?;
        let map_store = |e| Box::new(store_failure(&e));
        // An empty first window refreshes the advertised limit. The first data
        // window then uses that answer, including the provider cap if SIZE was absent.
        let mut limit = None;
        if let Some(first) = window.as_ref().filter(|w| w.from == 0) {
            let (account, known) = self
                .engine
                .with_store(|store| {
                    let check = || -> Checked<_> {
                        let mut row = checked_row(store, id, revision)?;
                        let account = store
                            .accounts()
                            .map_err(map_store)?
                            .into_iter()
                            .find(|a| a.id == row.account)
                            .ok_or_else(bad)?;
                        let known = row.size_limit.take();
                        first.candidate(store, &mut row, &account, now)?;
                        Ok((account, known))
                    };
                    Ok(check())
                })
                .map_err(map_store)??;
            limit = if !first.bytes.is_empty() && known.is_some() {
                known
            } else if let Some(sender) = self.engine.sender() {
                let cap = provider_limit(&account);
                let advertised = sender
                    .size_limit(&account)
                    .await
                    .map_err(|e| Box::new(crate::commands::provider_failure(&e)))?;
                Some(advertised.unwrap_or(cap).min(cap))
            } else {
                None
            };
        }
        let mut progress = json!({"draft":id,"revision":revision,"complete":false});
        let row = self
            .engine
            .with_store(|store| {
                store.purge_drafts(now)?;
                let change = || -> Checked<Option<DraftRow>> {
                    let mut row = checked_row(store, id, revision)?;
                    if let Some(window) = window {
                        let account = store
                            .accounts()
                            .map_err(map_store)?
                            .into_iter()
                            .find(|a| a.id == row.account)
                            .ok_or_else(bad)?;
                        if window.from == 0 {
                            row.size_limit = limit;
                        }
                        if !window.append(store, &mut row, &account, now)? {
                            if window.from == 0 {
                                store
                                    .remember_size_limit(id, row.size_limit)
                                    .map_err(map_store)?;
                                if window.bytes.is_empty()
                                    && let Some((offset, hash)) = store
                                        .staged_prefix(window.key(&row), window.size)
                                        .map_err(|_| bad())?
                                {
                                    progress["resume"] = json!({"from":offset,"sha256":hash});
                                }
                            }
                            return Ok(None);
                        }
                    } else {
                        let hash = input["file"].as_str().ok_or_else(bad)?;
                        let index = row
                            .files
                            .iter()
                            .position(|f| f.sha256 == hash)
                            .ok_or_else(bad)?;
                        row.files.remove(index);
                    }
                    store.save_files(&mut row, now).map_err(map_store)?;
                    Ok(Some(row))
                };
                Ok(change())
            })
            .map_err(map_store)??;
        match row {
            Some(row) => result_of(&self.engine, &row).map_err(map_store),
            None => Ok(progress),
        }
    }
}

#[async_trait]
impl CommandHandler for Change {
    async fn execute(&self, input: Value, context: CommandContext) -> CommandResult<Value> {
        if !crate::is_approver(&self.engine, &context) {
            return failure(
                CommandError::new(
                    "PERSON_REQUIRED",
                    "Only the Mail app can change a draft’s files.",
                )
                .with_suggestion("Open the draft in Mail."),
            );
        }
        match self.apply(&input, context.clock().now()).await {
            Ok(data) => success(data),
            Err(error) => failure(*error),
        }
    }
}

pub(crate) fn file_command(engine: Arc<Engine>, add: bool) -> CommandDefinition {
    use JsonSchemaType::{Integer, String};
    let mut fields = vec![
        parameter("draft", Integer, "Draft id", true),
        parameter("revision", Integer, "The revision shown", true),
    ];
    let (name, description) = if add {
        fields.extend([
            parameter("name", String, "File name without a path", true),
            parameter("type", String, "Declared media type, or empty", true),
            parameter("size", Integer, "Total decoded bytes", true),
            parameter("from", Integer, "Next byte offset", true),
            parameter(
                "bytes",
                String,
                "Base64 window of up to 700 KiB, empty at offset zero to check room",
                true,
            ),
        ]);
        (
            "mail-draft-file-add",
            "Attach a file in order from Mail. Only the final window changes the draft.",
        )
    } else {
        fields.push(parameter(
            "file",
            String,
            "SHA-256 from the draft preview",
            true,
        ));
        (
            "mail-draft-file-remove",
            "Remove an attachment from a draft in Mail.",
        )
    };
    CommandDefinition::new(name, description, fields, Change { engine, add })
        .as_mutation()
        .with_expose(ExposeOptions::new().with_mcp(true))
}

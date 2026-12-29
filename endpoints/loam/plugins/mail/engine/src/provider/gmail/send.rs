//! Sending through the Gmail API, by `messages.send` (the specification's
//! 9.5).
//!
//! Google lists `gmail.modify` among the scopes that may send, so the
//! sign-in that changes mail sends it too, with no other scope. Gmail takes
//! the recipients from the message's own `To`, `Cc` and `Bcc` headers, and
//! files the sent copy itself, so nothing is appended.
//!
//! A request Gmail refuses (`400` to `499`) sent nothing: the send is
//! [`SendOutcome::Failed`] and the draft stays open. Once a request is
//! handed over, no answer to it, or a server error (`5xx`), leaves the send
//! [`SendOutcome::Unknown`], and it is never asked again. One message's send
//! ends before the call's own 60 seconds do, so that the caller hears which.

use std::time::Duration;

use async_trait::async_trait;

use super::oauth::BackoffConfig;
use super::{
    DAILY_LIMIT, GmailConnector, GmailProvider, base64url_encode, lacks_scope, over_daily_limit,
};
use crate::provider::ProviderError;
use crate::provider::smtp::{MailSender, SendOutcome};
use crate::store::AccountRow;

/// The longest wait between two requests of a send Gmail refuses for the
/// rate.
const RATE_CEILING: Duration = Duration::from_secs(4);

/// The longest one request of a send waits for Gmail to stop refusing it for
/// the rate. A sync beside it reads as fast as Gmail allows, so a refusal now
/// and then is expected.
const RATE_WAIT: Duration = Duration::from_secs(15);

/// The longest a send takes to sign in, before anything is handed over.
pub(super) const SESSION_LIMIT: Duration = Duration::from_secs(20);

/// The longest a send then takes to hand the message over and hear of it.
pub(super) const SEND_LIMIT: Duration = Duration::from_secs(30);

#[async_trait]
impl MailSender for GmailConnector {
    async fn send(
        &self,
        account: &AccountRow,
        _envelope_from: &str,
        _envelope_to: &[String],
        message: &[u8],
        thread: Option<&str>,
    ) -> SendOutcome {
        let backoff = BackoffConfig {
            initial: self.backoff.initial,
            ceiling: self.backoff.ceiling.min(RATE_CEILING),
            max_total: self.backoff.max_total.min(RATE_WAIT),
        };
        // The session checks that the sign-in is this account's, so that mail
        // never goes out from another.
        let (session_limit, send_limit) = self.send_limits;
        let session = self.session(account, backoff, true);
        let mut session = match tokio::time::timeout(session_limit, session).await {
            Ok(Ok(session)) => session,
            Ok(Err(error)) => return SendOutcome::Failed(for_a_send(error)),
            Err(_) => return SendOutcome::Failed(TOOK_TOO_LONG),
        };
        let sent = session.send_message(message, thread);
        match tokio::time::timeout(send_limit, sent).await {
            Ok(outcome) => outcome,
            Err(_) => session.ended_by(TOOK_TOO_LONG),
        }
    }
}

const TOOK_TOO_LONG: ProviderError = ProviderError::Unavailable("Gmail took too long to answer");

impl GmailProvider {
    /// Hands `message` to Gmail once, in Gmail's thread `thread` when it
    /// answers a message of one.
    async fn send_message(&mut self, message: &[u8], thread: Option<&str>) -> SendOutcome {
        let mut answer = self.ask_to_send(message, thread).await;
        if thread.is_some() && matches!(answer, Ok((404, _))) {
            // The thread went since the last sync, and nothing was sent.
            answer = self.ask_to_send(message, None).await;
        }
        match answer {
            Ok((200..=299, _)) => SendOutcome::Sent,
            Ok((403, answer)) if lacks_scope(&answer) => {
                SendOutcome::Failed(ProviderError::ReadOnly)
            }
            Ok((status, answer)) if over_daily_limit(status, &answer) => {
                SendOutcome::Failed(DAILY_LIMIT)
            }
            Ok((400..=499, _)) => {
                SendOutcome::Failed(ProviderError::Refused("Gmail would not send the message"))
            }
            Ok(_) => SendOutcome::Unknown(
                "Gmail answered with an error after the message was handed over; whether it was sent is not known",
            ),
            Err(error) => self.ended_by(error),
        }
    }

    async fn ask_to_send(
        &mut self,
        message: &[u8],
        thread: Option<&str>,
    ) -> Result<(u16, Vec<u8>), ProviderError> {
        let mut body = serde_json::json!({ "raw": base64url_encode(message) });
        if let Some(thread) = thread {
            body["threadId"] = thread.into();
        }
        let body = body.to_string();
        self.api_request("messages/send", Some(body.as_bytes()))
            .await
    }

    /// What `error` leaves of a send: not known once the message was handed
    /// over and no answer read.
    fn ended_by(&self, error: ProviderError) -> SendOutcome {
        if self.http.unanswered() {
            SendOutcome::Unknown(
                "no whole answer came after the message was handed over; whether it was sent is not known",
            )
        } else {
            SendOutcome::Failed(for_a_send(error))
        }
    }
}

/// A send Gmail kept refusing for the rate, or for the account's daily
/// sending limit, has met a limit: the network is not at fault.
fn for_a_send(error: ProviderError) -> ProviderError {
    match error {
        ProviderError::RateLimitExhausted(_) => {
            ProviderError::Limit("Gmail would not send yet, for its rate or daily sending limit")
        }
        other => other,
    }
}

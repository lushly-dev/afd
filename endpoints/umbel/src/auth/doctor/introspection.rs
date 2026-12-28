//! `auth.issuers`' question to an introspection issuer: whether its endpoint takes Umbel's
//! credentials and refuses a token it never issued.

use serde_json::Value;

use super::describe;
use crate::auth::fetch::{FetchError, Fetched, Fetcher};
use crate::auth::keys::{DiscoveryError, metadata_url};

/// Call the introspection endpoint with Umbel's credentials and a token the doctor makes up,
/// which an endpoint that authenticates the caller answers `{"active": false}`.
pub(super) async fn introspect(
    fetcher: &Fetcher,
    metadata: &Fetched,
    client_id: &str,
    secret: Option<&str>,
) -> Result<(), String> {
    let url = metadata_url(metadata, "introspection_endpoint")
        .map_err(|_| "its metadata names no https introspection_endpoint".to_owned())?;
    let Some(secret) = secret else {
        return Err(
            "its introspection endpoint was not called: Umbel's client secret is unset or empty (auth.secrets)"
                .to_owned(),
        );
    };
    let authorization = crate::auth::introspection::basic_authorization(client_id, secret)?;
    let made_up = format!("umbel-doctor-{}", crate::host::new_trace_id());
    let body = format!(
        "token={}&token_type_hint=access_token",
        crate::auth::introspection::form_encode(&made_up)
    );
    match fetcher.post_form(&url, &authorization, body).await {
        Ok(answer) => match answer.document.get("active") {
            Some(Value::Bool(false)) => Ok(()),
            Some(Value::Bool(true)) => Err(
                "its introspection endpoint called a token the doctor made up active: it cannot be trusted to introspect"
                    .to_owned(),
            ),
            _ => Err("its introspection endpoint answered without \"active\": false".to_owned()),
        },
        Err(FetchError::Status | FetchError::NotFound) => Err(
            "its introspection endpoint refused Umbel's client credentials or answered an error status (status)"
                .to_owned(),
        ),
        Err(error) => Err(format!(
            "its introspection endpoint {}",
            describe(DiscoveryError::Fetch(error))
        )),
    }
}

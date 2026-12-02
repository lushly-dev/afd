//! Gmail metadata header handling and raw header-block extraction (the
//! specification's sections 5.5 and 6.1).

use crate::derive::{HEADER_LIMIT, HeaderFields, Recipients, header_fields, recipients};

/// Extracts the raw RFC 5322 header block from a whole message: everything up
/// to (and including) the first `\r\n\r\n` or `\n\n` boundary, or the whole
/// slice when no body separator is present.
#[must_use]
pub fn extract_header_block(raw: &[u8]) -> &[u8] {
    let crlf = raw.windows(4).position(|w| w == b"\r\n\r\n").map(|i| i + 4);
    let lf = raw.windows(2).position(|w| w == b"\n\n").map(|i| i + 2);
    match (crlf, lf) {
        (Some(a), Some(b)) => &raw[..a.min(b)],
        (Some(a), None) => &raw[..a],
        (None, Some(b)) => &raw[..b],
        (None, None) => raw,
    }
}

/// One metadata header pair as returned by Gmail's `format=metadata` form
/// (the specification's section 5.5).
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MetadataHeader {
    /// Header field name.
    pub name: String,
    /// Header field value.
    pub value: String,
}

/// Encodes Gmail metadata headers as canonical JSON bytes for storage in the
/// log under `part = 'metadata'` (never as a raw header block).
#[must_use]
pub fn canonical_metadata_json(headers: &[MetadataHeader]) -> Vec<u8> {
    serde_json::to_vec(headers).unwrap_or_else(|_| b"[]".to_vec())
}

/// Synthesizes an in-memory RFC 5322 header block from Gmail's metadata
/// name/value pairs so evidence reading (section 6.1) applies the exact same
/// rules as for a raw header block. Never stored as `part = 'header'`.
#[must_use]
pub fn metadata_header_block(headers: &[MetadataHeader]) -> Vec<u8> {
    let mut out = Vec::new();
    for header in headers {
        // RFC 5322 field-name is printable US-ASCII except ':'.
        let valid_name = !header.name.is_empty()
            && header
                .name
                .bytes()
                .all(|b| (0x21..=0x7e).contains(&b) && b != b':');
        if !valid_name {
            continue;
        }
        // Reserve 4 bytes for ": " + "\r\n" plus 2 bytes for the terminating "\r\n".
        if out.len() + header.name.len() + header.value.len() + 6 > HEADER_LIMIT {
            break;
        }
        out.extend_from_slice(header.name.as_bytes());
        out.extend_from_slice(b": ");
        // Unfold any embedded CR/LF in a metadata value so a header value
        // cannot inject a second header field.
        for b in header.value.bytes() {
            if b == b'\r' || b == b'\n' {
                out.push(b' ');
            } else {
                out.push(b);
            }
        }
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(b"\r\n");
    out
}

/// Reads evidence fields (section 6.1) from a canonical metadata JSON blob
/// stored for a header-only Gmail message (section 5.5). Never fails or panics.
#[must_use]
pub fn metadata_header_fields(json_bytes: &[u8]) -> HeaderFields {
    if json_bytes.len() > HEADER_LIMIT {
        return HeaderFields {
            unparsed: Some("the metadata headers are over 1 MiB, the most the engine reads"),
            ..HeaderFields::default()
        };
    }
    let Ok(headers) = serde_json::from_slice::<Vec<MetadataHeader>>(json_bytes) else {
        return HeaderFields {
            unparsed: Some("the metadata headers could not be read"),
            ..HeaderFields::default()
        };
    };
    if headers.is_empty() {
        return HeaderFields {
            unparsed: Some("no metadata headers"),
            ..HeaderFields::default()
        };
    }
    let block = metadata_header_block(&headers);
    header_fields(&block)
}

/// Reads recipient addresses from a canonical metadata JSON blob. Never fails
/// or panics.
#[must_use]
pub fn metadata_recipients(json_bytes: &[u8]) -> Recipients {
    if json_bytes.len() > HEADER_LIMIT {
        return Recipients::default();
    }
    let Ok(headers) = serde_json::from_slice::<Vec<MetadataHeader>>(json_bytes) else {
        return Recipients::default();
    };
    let block = metadata_header_block(&headers);
    recipients(&block)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_header_block_never_exceeds_header_limit() {
        // Choose value length so `name.len() + value.len() + 4 == HEADER_LIMIT`:
        // a naive `+ 4` guard lets this header in and then appends the trailing
        // `\r\n`, reaching `HEADER_LIMIT + 2` and triggering `unparsed`.
        let name = "X-Pad";
        let value = "x".repeat(HEADER_LIMIT - name.len() - 4);
        let headers = vec![MetadataHeader {
            name: name.to_string(),
            value,
        }];
        let block = metadata_header_block(&headers);
        assert!(block.len() <= HEADER_LIMIT);
        let fields = header_fields(&block);
        assert_eq!(fields.unparsed, None);
    }
}

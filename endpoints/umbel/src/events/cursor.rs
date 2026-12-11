//! The cursor, version 2 (`schemas/cursor.v2.json`; the phase 7 specification, section 1; D259):
//! its plain form `v2:<space>:<seq>`, which this type is. The sealed form, `v2.<token>`, is
//! `crate::positions`'s.
//!
//! A cursor is opaque to consumers. `seq` is the event's, and `v2:<space>:0` is the cursor before
//! the first event. Versions 0 (`v0:<space>:<seq>`) and 1 (`v1.<token>`) were collapsed into it:
//! the host reads neither from a caller, which holds them where the migrator cannot reach, and
//! refuses one with `INVALID_CURSOR` saying it predates the upgrade (section 1 item 6). The
//! host's own cursor files and event streams held version 0's plain form, which
//! `umbel workspace migrate` rewrites; [`Cursor::parse_retired`] is its reader.

use super::error::{invalid_cursor, retired_cursor};
use crate::workspace::SpaceId;
use afd::CommandError;
use std::fmt;

/// The plain form's prefix.
const PREFIX: &str = "v2:";
/// Version 0's prefix, the plain form before the collapse.
const RETIRED_PLAIN_PREFIX: &str = "v0:";
/// Version 1's prefix, the sealed form before the collapse.
const RETIRED_SEALED_PREFIX: &str = "v1.";

/// A position in one space's event stream.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct Cursor {
    space: SpaceId,
    seq: u64,
}

impl Cursor {
    /// The cursor after event `seq` of `space`.
    pub fn new(space: SpaceId, seq: u64) -> Self {
        Self { space, seq }
    }

    /// The cursor before the first event of `space`.
    pub fn zero(space: SpaceId) -> Self {
        Self::new(space, 0)
    }

    /// Parse a cursor string in the plain form.
    ///
    /// # Errors
    /// A message naming the rule when `text` is not `v2:<space>:<seq>` with `seq` `0` or a
    /// number without a leading zero.
    pub fn parse(text: &str) -> Result<Self, String> {
        Self::parse_prefixed(text, PREFIX)
    }

    /// Parse a version 0 cursor string, `v0:<space>:<seq>`: what the host's own cursor files and
    /// event streams held before the collapse, and what `umbel workspace migrate` rewrites.
    ///
    /// # Errors
    /// A message naming the rule when `text` is not one.
    pub fn parse_retired(text: &str) -> Result<Self, String> {
        Self::parse_prefixed(text, RETIRED_PLAIN_PREFIX)
    }

    /// Whether `text` has the prefix of a cursor version the collapse retired, either form: what
    /// a client may still hold from before the upgrade.
    pub fn is_retired(text: &str) -> bool {
        text.starts_with(RETIRED_PLAIN_PREFIX) || text.starts_with(RETIRED_SEALED_PREFIX)
    }

    /// The version of a cursor `text` names when it is newer than this umbel's, `v<N>:` or
    /// `v<N>.` with `N` above [`crate::versions::CURSOR_VERSION`]: what a newer umbel wrote, which
    /// an upgrade reads.
    pub fn newer_version(text: &str) -> Option<u64> {
        let rest = text.strip_prefix('v')?;
        let end = rest.find([':', '.'])?;
        let digits = &rest[..end];
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        digits
            .parse::<u64>()
            .ok()
            .filter(|version| *version > u64::from(crate::versions::CURSOR_VERSION))
    }

    fn parse_prefixed(text: &str, prefix: &str) -> Result<Self, String> {
        let malformed = || {
            format!(
                "`{}` is not a cursor of the form {prefix}<space>:<seq>",
                shown(text)
            )
        };
        let rest = text.strip_prefix(prefix).ok_or_else(malformed)?;
        let (space, seq) = rest.rsplit_once(':').ok_or_else(malformed)?;
        let space = SpaceId::parse(space).map_err(|_| malformed())?;
        let digits = !seq.is_empty()
            && seq.bytes().all(|byte| byte.is_ascii_digit())
            && (seq == "0" || !seq.starts_with('0'));
        let seq = digits
            .then(|| seq.parse::<u64>().ok())
            .flatten()
            .ok_or_else(malformed)?;
        Ok(Self { space, seq })
    }

    /// Parse `text` as a cursor of `space` that is not past `head`, the `seq` of the stream's last
    /// event: what `event-list` and `event-ack` accept from a caller whose positions are plain.
    ///
    /// # Errors
    /// `INVALID_CURSOR`, naming which rule the cursor breaks, and saying a cursor of a retired
    /// version predates the upgrade.
    pub(crate) fn within(text: &str, space: &SpaceId, head: u64) -> Result<Self, CommandError> {
        if Self::is_retired(text) {
            return Err(retired_cursor());
        }
        let cursor = Self::parse(text).map_err(invalid_cursor)?;
        if cursor.space() != space {
            return Err(invalid_cursor(format!(
                "Cursor {cursor} belongs to space {}, not {space}",
                cursor.space()
            )));
        }
        if cursor.seq() > head {
            return Err(invalid_cursor(format!(
                "Cursor {cursor} is past the head of space {space}, {}",
                Self::new(space.clone(), head)
            )));
        }
        Ok(cursor)
    }

    /// The space.
    pub fn space(&self) -> &SpaceId {
        &self.space
    }

    /// The `seq` of the last event before the position: 0 before the first.
    pub fn seq(&self) -> u64 {
        self.seq
    }
}

impl fmt::Display for Cursor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{PREFIX}{}:{}", self.space, self.seq)
    }
}

fn shown(text: &str) -> String {
    text.chars().take(64).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_zero_is_the_start() {
        let cursor = Cursor::parse("v2:main:42").unwrap();
        assert_eq!((cursor.space().as_str(), cursor.seq()), ("main", 42));
        assert_eq!(cursor.to_string(), "v2:main:42");
        let zero = Cursor::zero(SpaceId::parse("notes-2").unwrap());
        assert_eq!(zero.to_string(), "v2:notes-2:0");
        assert_eq!(Cursor::parse("v2:notes-2:0").unwrap(), zero);
    }

    #[test]
    fn refuses_everything_the_schema_pattern_refuses() {
        for text in [
            "",
            "v2:main",
            "v2:main:",
            "v2:main:01",
            "v2:main:+1",
            "v2:main:-1",
            "v2:main:1.5",
            "v2::1",
            "v2:Main:1",
            "v1:main:3",
            "v0:main:3",
            "v2.main:3",
            "main:3",
            "v2:main:1:2",
            "v2:main:99999999999999999999999",
            " v2:main:1",
        ] {
            assert!(Cursor::parse(text).is_err(), "{text:?}");
        }
    }

    #[test]
    fn a_newer_cursor_names_its_version() {
        assert_eq!(Cursor::newer_version("v3:main:1"), Some(3));
        assert_eq!(Cursor::newer_version("v12.AAAA"), Some(12));
        for text in [
            "v2:main:1",
            "v2.AAAA",
            "v0:main:1",
            "v1.AAAA",
            "v:main:1",
            "x3:main:1",
            "v3",
        ] {
            assert_eq!(Cursor::newer_version(text), None, "{text}");
        }
    }

    #[test]
    fn a_retired_cursor_is_read_only_by_the_migrator_and_refused_as_predating_the_upgrade() {
        let old = Cursor::parse_retired("v0:main:42").unwrap();
        assert_eq!(old.to_string(), "v2:main:42");
        assert!(Cursor::parse_retired("v2:main:42").is_err());
        let main = SpaceId::parse("main").unwrap();
        for text in ["v0:main:1", "v1.AAAA", "v0:", "v1."] {
            assert!(Cursor::is_retired(text), "{text}");
            let refused = Cursor::within(text, &main, 9).unwrap_err();
            assert_eq!(refused.code, "INVALID_CURSOR");
            assert!(
                refused
                    .suggestion
                    .as_deref()
                    .is_some_and(|s| s.contains("predates")),
                "{refused:?}"
            );
        }
        for text in ["v2:main:1", "v2.AAAA", "x"] {
            assert!(!Cursor::is_retired(text), "{text}");
        }
    }
}

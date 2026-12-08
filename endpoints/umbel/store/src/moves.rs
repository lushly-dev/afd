//! A move record's state and which state may follow which (D248, #4539 row 25).
//!
//! Both backends store a `store-move.v1` record for a move target and replace it by
//! compare-and-set as the move goes on. Whether a replacement's state may follow the stored one
//! does not depend on the engine, so it is written once here and both backends call
//! [`MoveRecordState::check_step`] before they commit a replacement (D245). Signing, locking and
//! durability stay with each backend (D240).

use crate::error::{Result, StoreError};

/// The `state` of a `store-move.v1` record.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MoveRecordState {
    /// The target is being filled.
    Copying,
    /// The target's content matches the source's digest.
    Verified,
    /// The target serves the space.
    Switched,
    /// The source is retired after the switch: the move is complete.
    Retired,
    /// The move was given up before the switch.
    Aborted,
}

impl MoveRecordState {
    /// The state a `store-move.v1` record names, or `None` for a name it does not know.
    #[must_use]
    pub fn parse_str(raw: &str) -> Option<Self> {
        match raw {
            "copying" => Some(Self::Copying),
            "verified" => Some(Self::Verified),
            "switched" => Some(Self::Switched),
            "retired" => Some(Self::Retired),
            "aborted" => Some(Self::Aborted),
            _ => None,
        }
    }

    /// Parse the state names a move caller passes.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] for a name that is not a move state.
    pub fn parse_slice(states: &[&str]) -> Result<Vec<Self>> {
        states
            .iter()
            .map(|s| {
                Self::parse_str(s)
                    .ok_or_else(|| StoreError::invalid(format!("unknown move record state `{s}`")))
            })
            .collect()
    }

    /// The state's name in a `store-move.v1` record.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Copying => "copying",
            Self::Verified => "verified",
            Self::Switched => "switched",
            Self::Retired => "retired",
            Self::Aborted => "aborted",
        }
    }

    /// Whether the state comes before the switch, so ordinary readers and writers must not see
    /// the target.
    #[must_use]
    pub const fn is_pre_switch(self) -> bool {
        matches!(self, Self::Copying | Self::Verified | Self::Aborted)
    }

    /// Whether a record in this state may be replaced by one in `next`: `copying` by `verified`
    /// or `aborted`, `verified` by `switched` or `aborted`, `switched` by `retired`. Nothing
    /// follows `retired` or `aborted`, and no state follows itself.
    #[must_use]
    pub const fn may_precede(self, next: Self) -> bool {
        matches!(
            (self, next),
            (Self::Copying, Self::Verified | Self::Aborted)
                | (Self::Verified, Self::Switched | Self::Aborted)
                | (Self::Switched, Self::Retired)
        )
    }

    /// Refuse replacing a record in this state by one in `next` unless
    /// [`may_precede`](Self::may_precede) allows it.
    ///
    /// # Errors
    /// [`StoreError::Invalid`] naming both states.
    pub fn check_step(self, next: Self) -> Result<()> {
        if self.may_precede(next) {
            Ok(())
        } else {
            Err(StoreError::invalid(format!(
                "illegal move record state transition: {} -> {}",
                self.as_str(),
                next.as_str()
            )))
        }
    }
}

/// [`MoveRecordState::check_step`] for the state names a backend stores.
///
/// # Errors
/// [`StoreError::Corrupt`] when either name is not a move state; otherwise as
/// [`MoveRecordState::check_step`].
pub fn check_move_record_step(current: &str, next: &str) -> Result<()> {
    let parse = |raw: &str, which: &str| {
        MoveRecordState::parse_str(raw).ok_or_else(|| {
            StoreError::Corrupt(format!("{which} move record has an unknown state `{raw}`"))
        })
    };
    parse(current, "the stored")?.check_step(parse(next, "the replacement")?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL: [MoveRecordState; 5] = [
        MoveRecordState::Copying,
        MoveRecordState::Verified,
        MoveRecordState::Switched,
        MoveRecordState::Retired,
        MoveRecordState::Aborted,
    ];

    #[test]
    fn exactly_five_steps_are_legal() {
        let legal: Vec<(&str, &str)> = ALL
            .iter()
            .flat_map(|a| ALL.iter().map(move |b| (*a, *b)))
            .filter(|(a, b)| a.may_precede(*b))
            .map(|(a, b)| (a.as_str(), b.as_str()))
            .collect();
        assert_eq!(
            legal,
            [
                ("copying", "verified"),
                ("copying", "aborted"),
                ("verified", "switched"),
                ("verified", "aborted"),
                ("switched", "retired"),
            ]
        );
    }

    #[test]
    fn every_state_name_round_trips() {
        for s in ALL {
            assert_eq!(MoveRecordState::parse_str(s.as_str()), Some(s));
        }
        assert_eq!(MoveRecordState::parse_str("retiring"), None);
    }

    #[test]
    fn an_illegal_step_is_invalid_and_an_unknown_name_corrupt() {
        assert!(check_move_record_step("copying", "verified").is_ok());
        assert_eq!(
            check_move_record_step("copying", "switched")
                .unwrap_err()
                .to_string(),
            MoveRecordState::Copying
                .check_step(MoveRecordState::Switched)
                .unwrap_err()
                .to_string()
        );
        assert!(matches!(
            check_move_record_step("copying", "switched"),
            Err(StoreError::Invalid(_))
        ));
        assert!(matches!(
            check_move_record_step("copying", "done"),
            Err(StoreError::Corrupt(_))
        ));
        assert!(matches!(
            check_move_record_step("retired", "copying"),
            Err(StoreError::Invalid(_))
        ));
    }
}

//! How a change is planned at a provider whose mailboxes are labels (Gmail,
//! the specification's 9.2, step D1's Gmail half): a message has one id in
//! every label it carries, so a move or a copy acts on one place of each
//! message, and a change the message already carries changes nothing.

use std::collections::{HashMap, HashSet};

use afd::CommandError;

use crate::store::{AccountId, Action, MailboxRow, NewItem, Role, Step, Store, StoreError};

/// The accounts whose provider gives a message one id in every mailbox it
/// is in, as Gmail's labels do.
pub(crate) fn labelled(store: &Store) -> Result<HashSet<AccountId>, StoreError> {
    Ok(store
        .accounts()?
        .into_iter()
        .filter(|account| crate::provider::labels_are_mailboxes(&account.provider))
        .map(|account| account.id)
        .collect())
}

/// Why a copy into `mailbox` is refused: Gmail takes a message out of the
/// inbox when it adds `TRASH`, so a copy into its trash or spam would be a
/// move its undo could not take back; and All Mail is no label, so a copy
/// into it adds nothing, or would take a message out of trash or spam.
pub(crate) fn copy_refused(
    all: &[(AccountId, MailboxRow)],
    labelled: &HashSet<AccountId>,
    mailbox: i64,
) -> Option<CommandError> {
    let (_, row) = all
        .iter()
        .find(|(account, row)| row.id.0 == mailbox && labelled.contains(account))?;
    match row.role {
        Role::Trash | Role::Junk => Some(
            CommandError::new(
                "INVALID_INPUT",
                "Gmail moves mail into its trash or spam; it cannot copy it there",
            )
            .with_suggestion(
                "Use mail-trash, or mail-label without `copy`, to move the mail there.",
            ),
        ),
        Role::All => Some(
            CommandError::new(
                "INVALID_INPUT",
                "All Mail is no label in Gmail: a copy into it adds nothing",
            )
            .with_suggestion("Use mail-archive to take mail out of the inbox."),
        ),
        _ => None,
    }
}

/// At a provider whose mailboxes are labels, a change acts on one place of
/// each message, and every other place of it is unchanged. A mark changes
/// the message's flags wherever it is, and the store shows them so in every
/// place. Two places of a message moved to one label would be one place
/// there, and an undo could put it back in only one of them.
///
/// - A message the store shows in the target already keeps that label, and
///   an undo never takes it off: a copy, or a move into trash or junk, is
///   unchanged in every place, and a move takes only its source's label off,
///   which is a move into All Mail, so that its undo puts back only that;
///   from sent, whose label cannot be taken off, it is unchanged.
///   All Mail, which every message out of trash and spam is in, is no
///   label, so an archive into it still acts.
/// - A move into trash or junk acts on the message's inbox place when the
///   store shows one, whichever place the change named: Gmail takes `INBOX`
///   off when it adds `TRASH`, and the undo must put it back.
/// - Otherwise the inbox's place, or else the first the plan would change.
///
/// # Errors
/// When the database refuses.
pub(crate) fn one_place_each(
    store: &Store,
    all: &[(AccountId, MailboxRow)],
    labelled: &HashSet<AccountId>,
    action: Action,
    items: &mut [NewItem],
) -> Result<(), StoreError> {
    if labelled.is_empty() {
        return Ok(());
    }
    let of = |mailbox: i64| all.iter().find(|(_, row)| row.id.0 == mailbox);
    // Each labelled message's waiting places, by account and id.
    let mut groups: HashMap<(AccountId, String), Vec<usize>> = HashMap::new();
    for (index, item) in items.iter().enumerate() {
        if item.step != Step::Waiting {
            continue;
        }
        if let Some((account, _)) = of(item.mailbox)
            && labelled.contains(account)
        {
            groups
                .entry((*account, item.provider_id.clone()))
                .or_default()
                .push(index);
        }
    }
    for indexes in groups.values() {
        let first = indexes[0];
        let target = items[first].to_mailbox;
        let shown = match items[first].message {
            Some(message) => store.current_places(message)?,
            None => Vec::new(),
        };
        let role = |mailbox: i64| of(mailbox).map(|(_, row)| row.role);
        // All Mail holds every message out of trash and spam: an archive
        // into it still takes the inbox label off.
        let held = target.is_some_and(|to| {
            role(to) != Some(Role::All) && shown.iter().any(|place| place.mailbox == to)
        });
        let inbox_here = indexes
            .iter()
            .copied()
            .find(|&index| role(items[index].mailbox) == Some(Role::Inbox));
        let kept = inbox_here.unwrap_or(first);
        if held {
            // A move onto a label the message has takes only its source's
            // label off: a move into All Mail.
            let account = of(items[kept].mailbox).map(|(account, _)| *account);
            let all_mail = all
                .iter()
                .find(|(owner, row)| Some(*owner) == account && row.role == Role::All && !row.gone)
                .map(|(_, row)| row.id.0);
            let into_trash = target
                .and_then(role)
                .is_some_and(|role| matches!(role, Role::Trash | Role::Junk));
            let source = role(items[kept].mailbox);
            // Gmail lets no one take the sent label off.
            let moves = action == Action::Move
                && !into_trash
                && !matches!(source, Some(Role::All | Role::Sent));
            for &index in indexes {
                if index == kept
                    && moves
                    && let Some(all_mail) = all_mail
                {
                    items[index].to_mailbox = Some(all_mail);
                } else {
                    items[index].step = Step::Unchanged;
                }
            }
            continue;
        }
        let into_trash = target
            .and_then(role)
            .is_some_and(|role| matches!(role, Role::Trash | Role::Junk));
        if into_trash
            && inbox_here.is_none()
            && let Some(inbox) = shown
                .iter()
                .find(|place| role(place.mailbox) == Some(Role::Inbox))
        {
            let item = &mut items[kept];
            item.mailbox = inbox.mailbox;
            item.validity.clone_from(&inbox.validity);
            item.provider_id.clone_from(&inbox.provider_id);
        }
        for &index in indexes {
            if index != kept {
                items[index].step = Step::Unchanged;
            }
        }
    }
    Ok(())
}

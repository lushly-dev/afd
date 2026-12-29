# A long question keeps its words and its answers in sight (#6485)

- Date: 2026-12-29
- Area: phase 4, confirmations in the slot
- Pull request: the one that adds this file, on `lush/loam-long-question`

When a command that asks has a long input, Loam's dialog opened at its end. The whole dialog scrolled as one, and the
browser scrolled it to the answer that has the focus. The person saw the last lines of the input, and neither the
command's name nor the question. An app chooses its input, so it could put any words where the question should be.

The input now scrolls by itself, from its start, between the question and its answers. It is a region named "Details"
that Tab reaches and the arrow keys scroll, when it has more than fits. The focus is on Decline as before. In a window too low for everything the
dialog itself still scrolls, and starts with what is asked.

Checked in Chromium by `confirmations.test.ts`, with an input of 200 lines at 1440 by 900, the size that window has at
200% zoom, and the size of a phone, and with the longest name and question a manifest allows down to 568 by 320. Both
tests fail with the dialog from before. Loam's type has fixed sizes, so a browser's own setting for larger text changes
nothing here, only its zoom does.

Two reviews found that a long word in a command's name ran out of the dialog, that the longest names and questions still
pushed the answers out of sight in low windows, that a short input got an empty box and a stop for Tab, that prompts
with fields got taller, and that a dialog's parts stood side by side while it faded out. Each is fixed. What an app can
hide with the characters of its input is #6490.

What is left: an app's own modal still scrolls as one when its text is long. There all the words are the app's, except
the line that says which app is asking.

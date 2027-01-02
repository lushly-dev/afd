# Moving an open dialog

Chromium with synthetic draft settings. The modal and alert variants look identical.

1. Focus **Review changes**, open the dialog, move it to a second container, then try to focus **Edit draft**. In each moved screenshot, the page stays dimmed and focus remains inside the dialog.
2. Press Escape. In each closed screenshot, focus has returned to **Review changes**.

The capture checked native modality, background focus exclusion, the opener and one open followed by one keyboard close. The browser tests also resize slotted content and exercise non-modal Escape.

# Saving a mounted page's file on the desktop (#6544)

- Date: 2027-01-01
- Area: phase 5, bus, copilot and mounted servers
- Pull request: the one adding this file on `t3/ready-lushly-dev-afd-6544`

Chromium reproduced the missing `downloadFile` capability with a desktop bridge stand-in.
D281 connects the existing D277 checks to the shell's save window. The page gets
`{}` only after a successful write. The journal records the request before the
window opens and replay leaves the file alone.

The kernel's `page-save.test.ts` exercises changes of visibility, lifetime, trust and
workspace access during a save. Chromium's `page-saves.test.ts` checks the bytes,
the two questions, cancellations, failures and the desktop limit. Rust's `origin`
and `file_save` tests use synthetic files and a stand-in for the chooser.
The real Windows, macOS and Linux save windows remain unchecked.

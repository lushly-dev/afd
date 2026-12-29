# A file for the person from a native app (Mail's N3)

- Date: 2026-12-28
- Area: phase 1, app platform; phase 6, the desktop; Mail's thread view
- Pull request: [#6459](https://github.com/lushly-dev/afd/pull/6459), for [#6082](https://github.com/lushly-dev/afd/issues/6082)

A native app can give the person a file to save with `context.files.save({ name, read })` (D275, SDK
0.4.0). Mail's thread view is its first user: each of a message's files has Save.

- **The port** goes from the web package's `ports.ts` through the kernel's `AppPort` to the native
  app's context in the chrome. It is no command, so no agent, view or worker app has it.
  `packages/web/src/save-file.ts` is a chunk that loads with the first save.
- **The desktop's `file_save`** (`packages/desktop/src-tauri/src/file_save.rs`) is the twelfth command
  of the main window. It asks with the system's dialog, cleans the name, marks the file as downloaded
  and writes it whole beside its place first. A debug build saves in `LOAM_DESKTOP_TEST_SAVE_DIR`
  when it is set, since no test can answer the dialog on every platform.
- **Mail** reads a file in windows with `mail-attachment-open`, now in its grant and its entry.

Windows' own dialog, driven by a script in the real app on Windows 11, changed two things. It opened in
the folder Loam was started from, so it is now given Downloads, then the last folder used. It leaves a
name's ending out, so `invoice.pdf.exe` read as `invoice.pdf`: it is now given the ending as the file's
type. Cancel wrote nothing, and a name typed there held the whole file with its mark.

Three models reviewed the first version. All found that a save outlived leaving Mail, so Loam's dialog
could open over another app, and that letters which show nothing could hide a file's ending; both are
fixed, with the rest they found that was right. One of them read the fixes again. No drive without marks was at hand, so what Windows
answers there is from its documentation, not from a run.

A file of 64 MiB crosses to the desktop in about a second in a release build, and in about 12 in a debug
build. Native apps do not start in Playwright's WebKit on Windows, which has no scoped registries, so
`save-file.test.ts` runs in WebKit only in `loam.yml`'s macOS job.

Left: the builder's `.zip` export on the desktop can use the same port (phase 7's follow-up), and
sending a file with a draft is designed in [#6441](https://github.com/lushly-dev/afd/issues/6441).

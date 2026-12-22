# A tab's close keeps what is typed while it saves, and the caret where it is

- Date: 2026-12-22
- Area: every other area
- Pull request: on `t3/preserve-editor-close-drafts`, for [#5557](https://github.com/lushly-dev/afd/issues/5557)

Two faults in the person's own close of a document tab, both in the chrome's `editor.ts`. No kernel change.

- **Typing during the save was lost.** The close waited for one save, then dropped the editor. It now compares
  the editor's count of edits before and after each save, its own and the prompt's Save, and saves again when it
  changed, up to three saves in all. A draft still newer after that keeps its tab, unsaved. A rejected save counts
  towards the three, but the prompt's Save always runs once. A close whose editor leaves with newer typing, as in a
  change of scope during the save, discards nothing: the editor's leave saves it and the tab stays.
- **Closing an inactive tab took focus from the open note.** Focus now moves only when the closed tab or its
  editor held it, or when it fell to the page during the close.

Verified on 2026-12-22 on Linux in Chromium, by `packages/web/test/browser/documents/editor-close.test.ts`: the
tests of both faults failed on the code before the change and pass after it. The `editor` chunk is 42,580 bytes of
42,620, so its limit is unchanged; 40 bytes are left for the next changes to it.

Left: after the prompt's Discard of the note that held focus, focus goes to main and not the next tab, as before.
The shell's modal sends it there when what opened it has gone, which 5.8 allows. What happens when the signed-in
person changes during a close is [#5560](https://github.com/lushly-dev/afd/issues/5560).

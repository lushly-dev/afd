# People add their own AI keys, and apps use them without seeing them (#6509, step 1)

- Date: 2026-12-29
- Area: phase 5, bus, copilot and mounted servers
- Pull request: the one that adds this file, on `lush/loam-app-keys`

A person can add a key for Anthropic, Google Gemini and OpenAI in Settings, then Keys. The host keeps it in the
computer's password store. A mounted app says in `[mount.keys]` which services it works with, and its server sends
its requests to the host, which puts the key in and passes them on. The app is told which service it uses, never the
key ([the amendment](../phases/5-copilot/app-keys.amendment.md), D279).

The amendment was written and reviewed before the code. The review moved the key's field out of the shell's page, to a
window with an address of its own, since native apps run in that page. It also took away every request that reads or
deletes what a service keeps: one key opens a whole account, so with files or stored answers let through, one app
could read another's.

What building it changed:

- A refused request has to have its body read to the end before the connection closes. Closing sooner lost the answer
  on Windows, so the app saw a broken connection in place of the reason.
- An owner may have taken trust from an app before a host kept keys. The host doesn't hear of that, and would have
  given a reviewed app the first key added. The section now tells it before anybody can add one there.
- The first load had 5 bytes left. So no capability says that a page may ask for Keys, the code that opens it loads on
  the first request, and the members of the kernel's facade stand in the order that compresses best.
- Two instances of one app both read as "Umbel" in the section. It uses the titles that tell instances apart now.

What the two reviews of the code changed:

- On Linux `secret-tool` says the same of a locked entry as of one that is not there, so a key could be "removed" and
  come back. The host now looks with `search`, which lists locked ones too.
- An app an owner no longer trusts kept a key that Loam itself had picked for it. The host now says which picks are its
  own, and the section takes those away. A key the person chose stays.
- None is written down without asking the password store, so a locked store can't keep a key with an app. The switch for
  trust sends it without reading the list first. An earlier choice that still waits for the store changes nothing then.
- A damaged list is replaced with one where every app has None, and a copy is put aside. Before, it stopped every app
  until somebody corrected the file.
- The window says why a key was not kept, the store or the list, where it blamed the store for both.
- A request whose app went away while its key was looked up is not sent.
- A key chosen for an app at the moment it was removed was written down, and came back with the next key. The choice is
  now checked against the store in the same turn that writes it.
- A screen reader heard nothing when a browser stopped the window, or when the key was saved. The buttons are described
  by the note beside them, and the window says "Saved" in the place that has said everything else.
- The rule for a window that was left open was held by reading its script. It is now held in Chromium, with another
  server at the port.

A short page of Settings was as high as the list of sections beside it, and shared the room out between its lines. Its
lines now stay together at the top (`.section` in `settings/parts.ts`).

The sandbox's proxy vouches for `dev.loam/open-keys` as it does for a file to save, and counts the two apart, so saving
a file doesn't use up the press that opens Keys.

Checked with `keys.test.ts` and `password-store.test.ts` in the deployment package (a service that records what it
gets, and a canary key looked for in every answer, header, log line, environment and file), `model-key-cases.json` in
both readers of a manifest, `keys.test.ts` in the chrome, `model-keys.test.ts` in the web package, and
`apps/model-keys.test.ts` in Chromium, from the window to an app's request. The password store was also tried by hand
on Windows, with an entry made for the test and removed after it. macOS and Linux are held by tests of the commands Loam
runs there, not by a real store. No real key was used, and no paid request was sent.

Left: the desktop (step 2), whose own agent and apps will share a key, and a total across apps (#5671).

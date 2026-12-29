# A page saves a file for the person (#6471)

- Date: 2026-12-29
- Area: phase 5, bus, copilot and mounted servers
- Pull request: the one that adds this file, on `lush/loam-page-saves`

A mounted app's page could make a file and had no way to give it to the person. It now sends the file to
Loam with `ui/download-file`, from MCP Apps' draft, and the browser saves it. A press in a trusted app's page
saves it at once. Everything else asks the person first. The frames and their policies are as they were.

The browser tells the sandbox's proxy of the person's press, and the proxy passes the request on under a name
that no page can send. Playwright's `evaluate` counts as such a press for five seconds, so the browser test's
page acts by its own buttons and timers.

The first request of a page loads the code that saves. Two loads at once finished in the wrong order in the
built page, so a page's second request overtook its first. The slot now loads it once.

The buttons of Loam's questions stood so close that one's focus ring touched the next. Every question's
buttons now have the next larger space of Violet's scale between them.

Two reviews changed four things that matter most. The look for code in an SVG was a row of patterns, one of
which took hours on a file made for it: it is now one pass over the file, tested with 10 MB of the worst text
for each thing it looks for. MathML runs code too, tried in three browsers. A press in one app's page counted
for every app's page in Chromium, so the proxy also asks where the focus is. And a second click meant for the
page answered the question that had just opened under it, so no question of Loam's takes a pointer for its
first half second (D277).

A second round found that a file can hide a script behind the name of a character. With the document type of
XHTML or MathML every browser reads `&colon;` as a colon, so `http&colon;//www.w3.org/1999/xhtml` is the
namespace of a page, and the look for code took it for another. A name that XML doesn't have itself is now a
reason to refuse the file. Files with other endings were tried as well: Firefox opens many of them by what
they begin with, `.gltf` and `.mov` among them, so a file that begins with a tag is looked through whatever
its ending is. Markdown is left as it is, since it may begin with a tag. A third look found that `<<<` and bytes
that happen to start with `<` were refused too, so a name has to be able to follow.

The first try at passing the focus on to the page, in the proxy's own focus event, lost it: Tab then left both
frames. A moment later it works.

Checked with `saved-name.test.ts`, `code-in-xml.test.ts`, `page-save.test.ts` and `page-saves.test.ts` in
Chromium, which fails with the press check, the one file for each press, the reserved name or the whole
feature taken out. `page-saves.test.ts` was also run once in Firefox and WebKit, where it passes; CI runs it in
Chromium alone. A 100 MB file was measured in Chrome 159 (phase 5's 9.3). What is left: the desktop, whose
`file_save` (D275) takes less and asks by itself, and the pages of `kind = "view"` apps.

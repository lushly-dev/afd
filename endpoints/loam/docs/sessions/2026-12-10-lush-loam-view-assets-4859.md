# A mounted view reads its instance's images

- Date: 2026-12-10
- Area: phase 5, the mounted `ui://` slot (9.3, T32)
- Issue: [#4859](https://github.com/lushly-dev/afd/issues/4859)
- Branch: `lush/loam-view-assets-4859`

The owner decided how an app with its own page (a canvas, pointer tools) runs in Loam (D239):
through its mounted server's own `ui://` view, which grows into a fuller MCP Apps host in three
steps. This is the first: the view reads the images its instance holds, by an id the instance
gives it. The slot still calls no tool; that is #4860, and hearing changes is #4861.

What was built (9.3's amendment for #4859):

- **The gate.** An asset URI must match a resource template its instance advertises in
  `resources/templates/list`. A template counts only if it starts with a literal scheme other
  than `ui` and uses only simple expressions; each expression matches 1 to 128 unreserved
  characters and never `.` or `..`. So a URI is never a path, and the kernel reads nothing but
  the instance. The template list is held for at most a minute per connection.
- **The answer.** One base64 `blob` of PNG, JPEG, WebP, GIF or AVIF, whose first bytes match
  its type, at most 8 MiB decoded, read within 10 seconds. Refusals say why, with a suggestion.
- **The rate.** 60 asset reads in 10 seconds per slot, counted apart from views; at most four
  reads of either kind in flight.
- **The lanes.** `resources/read` answers may be 12 MiB on the local lane (`web/src/mount.ts`),
  and on the desktop's http, verified-http and stdio lanes (`RESOURCE_RESPONSE_MAX`); every other
  method keeps 4 MiB. The hosted relay forwards `resources/templates/list`, keeping only the
  templates the kernel counts, and still refuses an image read, suggesting the desktop or a
  local relay. AFD's own client passes `resources/templates/list` through (a changeset).
- **Drawing.** The view's inner frame already allows `img-src data:` and a canvas; a Chromium
  test draws an asset both ways and checks a pixel.

Follow-ups:

- [#4892](https://github.com/lushly-dev/afd/issues/4892): AFD's own server cannot declare a
  resource template yet (`spec/mcp-resources.md` R5), so an app built on AFD cannot use this
  route until it can.
- The hosted relay's image reads wait until it carries answers of 12 MiB.
- `desktop/test/mounted-view.test.ts` (the WebDriver half) was updated but not run here.

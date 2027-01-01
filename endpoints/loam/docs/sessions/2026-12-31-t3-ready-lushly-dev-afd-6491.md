# A long input is read in parts, and holds nothing up (#6491)

- Date: 2026-12-31
- Area: phase 4, settings, experiments, notifications, overlays
- Pull requests: [#6580](https://github.com/lushly-dev/afd/pull/6580) for the slot, and the one that adds "The second pull request" below, both on `t3/ready-lushly-dev-afd-6491`

A question showed its whole input as one text. An app chooses that text, and WebKit took 7.6 s to lay out `אa` 4,000 times.
Now the slot's confirmation, and its prompt for what a copilot suggested, lay out at most 24 blocks at a time, for the input and for a preview each. What fits
shows as before. Otherwise the first part shows and says what follows, and Confirm or Run waits until the person
presses "Show full input", which opens a reader that reaches every part. The rules are in the phase 4 specification, 7.2.
The kernel refuses a suggested input over 1,000 characters, which nearly always fits in one part, so the prompt's reader is rarely seen: its test puts
a longer one into what `overlay-list` answers.

`chrome/src/input-blocks.ts` cuts up the words that `preview-words.ts` gives, and reads nothing of the input itself.
`chrome/src/elements/input-reader.ts` shows them. They load with the first question about a call, and not with a toast.

**Sizes.** The plan started at 256 units a block and 24 blocks a part. 24 blocks of `אa` in a box 420 px wide took WebKit:

| Units a block | 256 | 512 | 1,024 |
|---|---|---|---|
| Time | 49 ms | 241 ms | 1.5 s |

24 blocks of 2,048 units of plain Latin text took 31 ms. In Loam, with its own fonts, 256 units of Arabic letters and digits by turns
took up to 200 ms a part. So the length alone was the wrong measure. A block has a budget of 2,048, a unit costs 1, a
change of direction 32 and a mark 12, and in a word written right to left each unit past the 64th costs 8. That leaves about 60
units of `אa`, several hundred of ordinary mixed prose, and a plain message is hardly cut at all.

**Times** in Loam, from the question reaching the page to the frame after it shows, formatting included, and for the change to another
part (median of three to five, on a shared computer with a load of 36 to 44 on 12 cores for Firefox and WebKit):

| Input, 254 KiB unless it says otherwise | Chromium | Firefox | WebKit |
|---|---|---|---|
| `{ a: 1 }`, to compare with | 33 ms | 80 ms | 74 ms |
| `אa` 4,000 times (12 KB) | 54, 14 ms | 122, 47 ms | 68, 13 ms |
| `אa` | 62, 12 ms | 166, 40 ms | 100, 20 ms |
| 8,000 Hebrew names | 67, 15 ms | 176, 39 ms | 144, 38 ms |
| Hebrew letters, each on a line | 106, 16 ms | 230, 34 ms | 117, 20 ms |
| Arabic letters and digits by turns | 63, 13 ms | 168, 41 ms | 91, 22 ms |
| One Arabic word | 78, 28 ms | 156, 14 ms | 84, 23 ms |
| Marks alone | 153, 19 ms | 259, 37 ms | 209, 46 ms |
| Plain words | 61, 14 ms | 123, 28 ms | 103, 26 ms |

The aim was 100 and 50 ms. Changing part meets it, by the median. Opening misses it for the longest inputs, most of all where every
character is shown as a code point: that time goes to making the words (`inputWords`), not to laying them out.
These were taken before the reviews' fixes below, which changed where some blocks end. The tests hold the number of blocks and never a time.

**Sizes of the bundles,** against `f129e382b`, no limit raised: first paint 327,251 bytes and 102,324 with gzip, both unchanged; `surfaces`
105,681 to 106,501 of 107,510; `overlays` 11,571 to 11,409; the inbox unchanged; the copilot's panel 61,180 to 61,197 with gzip.
The reader is a chunk of its own, 7,480 bytes, 3,478 with gzip.

**Also fixed.** A space at the end of a line hung past the box, so Firefox cut off up to 8 px at the left of a line that mixes
Hebrew and Latin, and WebKit 7 px at the right. The slot's box keeps such a space inside (`white-space: break-spaces`).

**Given, not imported.** The reader first imported `preview-words.ts`. When that file failed to load once, WebKit kept the reader's
import failed until the page was loaded again, so no question showed any more; #6490's test of that load found it, in WebKit only. The reader
and the blocks are now given the words they use, and import them as types alone.

**What the reviews found.** A block that went on inside a value also held the fields after it, all beside the bar that says "continued", so
an app could make a recipient look like more of a note. Such a block now ends with its line. Punctuation written right to left counted as
nothing, nor did symbols such as `।` and flags. A server's preview of 64 KiB can grow to 12 million characters as words, and
cutting 8 million that change direction takes over 5 s, so it is now cut 40 ms at a time and the page answers meanwhile. In a window 320 px high the reader could push the answers out.

Checked by `chrome/src/input-blocks.test.ts`, which puts the blocks of 200 generated texts together again and looks at every cut, and in
Chromium, Firefox and WebKit by `web/test/browser/input-words.test.ts`: the first failing test, a long preview beside a long
input on a phone with axe, a suggested input, and the direction of a value where it goes on.

What is left:

- Not tried in the desktop's own web views (WebView2, WKWebView, WebKitGTK), nor with a screen reader: only its roles, names and
  descriptions are tested.
- Only Arabic letters and Indic consonants are kept from being parted where they join. A long word of another joined script,
  such as Syriac, may be cut inside, and so may an Arabic one that offers no better place.

## The second pull request: the inbox, the copilot's cards, groups and the agent log

These lists laid out all of each input at once too. They now show a long one in the same reader, kept by
`chrome/src/elements/page-reader.ts` and, for what an inbox's list leaves out, `chrome/src/inbox/long-question.ts`. The agent
log draws the copilot's cards, so it needed no change of its own.

**A list is drawn again while a person reads.** The cards are drawn every two seconds while a question waits. A reader is kept by
its question's id for as long as the question asks the same, and an item that stays is not moved, so the part, its scroll and the
keyboard's place stay. Changed details make another question, which waits again.

**Many at once.** The first draw of 20 cards of 254 KB held Chromium up for 0.7 to 2.2 s, so a drawing now makes readers for 40 ms and
leaves the rest to the next. An inbox of 50 questions, each with an input of 2 KB and a preview of 8 KB of `אa`, took WebKit up to
11.2 s to lay out. `content-visibility: auto` leaves out those far from the screen: it then held WebKit for 0.2 to 0.9 s, Firefox for 0.1 to
0.9 s and Chromium for 0.1 to 0.5 s, on a shared computer with a load of 30 to 40 on 20 cores.
Text that is not laid out yet has no width, so a suggestion's card, which shrinks its content to fit, gave it one letter a line in
Firefox. The reader now takes the card's width. The test of the cards in Firefox found it.

**Sizes of the bundles,** against `127c8edb4`, no limit raised: first paint unchanged; the inbox 13,391 to 13,393 bytes of 13,400, since
what only a long input needs moved to chunks loaded with the first one, and a question's lines to `preview-words.ts`, which the cards
share; the copilot's panel 61,205 to 62,861 with gzip, of 72,800.

**What the reviews found.** A refresh of the inbox read its first page alone, so a question on a later page lost its reader: it now reads as
far down as was shown. A preview's words repeat each value's path, so 1 KB of JSON could make 80,000 characters that were laid out at once:
the words are measured too. With many cards, comparing them used up the time a drawing has, and the last card was never made: each
drawing now makes one at least. An ended question whose input the list left out could not be read. "Changed since you looked."
came after the input in both lists. One long question whose reader did not load hid the whole inbox. The times above are from before these fixes.

Checked in Chromium, Firefox and WebKit by `web/test/browser/input-words.test.ts`: a fetched input is read to its last field and
Confirm waits, a refresh leaves a person in the part they read, "Confirm all" waits for one unopened input, a reader that did not load
is asked for again, and 20 cards and a full inbox lay out a part each. `web/test/mounted/agent-log.test.ts` reads one in the agent log.

Left as they are: the inbox's "Try again" does not say that it works or failed again, as the cards' does, since the inbox has 7 bytes left.
The desktop's own web views and a screen reader are still untried.

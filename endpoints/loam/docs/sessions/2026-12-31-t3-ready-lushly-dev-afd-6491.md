# A long input is read in parts, and holds nothing up, in the slot (#6491, 1 of 2)

- Date: 2026-12-31
- Area: phase 4, settings, experiments, notifications, overlays
- Pull request: the one that adds this file, on `t3/ready-lushly-dev-afd-6491`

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

- **The second pull request of #6491:** the inbox, the copilot's cards, grouped confirmations and the agent log still lay out all of
  an input at once. They also still have the hanging space. The inbox has 9 bytes left of its size limit.
- Not tried in the desktop's own web views (WebView2, WKWebView, WebKitGTK), nor with a screen reader: only its roles, names and
  descriptions are tested.
- Only Arabic letters and Indic consonants are kept from being parted where they join. A long word of another joined script,
  such as Syriac, may be cut inside, and so may an Arabic one that offers no better place.

# What an app asks for hides nothing in the question that shows it (#6490)

- Date: 2026-12-29
- Area: phase 4, confirmations; phase 5, the copilot's cards
- Pull request: the one that adds this file, on `lush/loam-input-words`, after `lush/loam-long-question` (#6485)

A person reads a command's input before they say yes, and an app chooses that input. A key with 60 line breaks put the
rest of the question out of sight. A character that turns text around changed how a value read, and the text after it.
A Hebrew name changed places with the one beside it.

The slot, the inbox and the copilot's cards now share one function, `inputWords` in `chrome/src/preview-words.ts`, and
the three copies are gone. Each value is one line. What breaks a line, turns text around or can't be seen is shown as
its code point, as a preview showed it already. A value is still JSON, so a letter's line breaks read `\n` as before. A
text written right to left stands by itself, between two marks that work in plain text.

Joiners were the one hard case. People need them in emoji of several characters, in Persian and in India's scripts, and
they can't be seen. So a joiner stays only in an emoji that Unicode lists, or where it changes the letters beside it:
between Arabic letters that would join, or after a virama and before a consonant of the same script. Tamil keeps it in
its three ligatures alone, and Sinhala keeps no non-joiner, since nothing else changes there. Older spellings of
Malayalam and Bengali keep theirs. Anywhere else it is shown, and so is one beside a character that is shown. Previews
follow the same rule, and show private-use and unassigned characters as code points too.

The manifest refuses controls in a command's title and `confirm_prompt`, but not the characters that turn text around,
and nothing checks the title that a connected server gives. So the titles, the owner line, the question's text, the
labels, hints and choices of the palette's prompt, a refused answer and the inbox button's announcement are shown by the
same rule. A choice is still sent as it was written.

The reviews changed these:

- **Time.** WebKit tried the whole list of emoji at every character: 256 KiB of accents took over 90 seconds, and Loam
  stood still. A cheap test of one character now comes first. The worst text of that size takes about half a second in
  WebKit, and under a quarter of a second in Chromium and Firefox.
- **Spaces.** 200 of them put `amount: 5` on a line of its own, above the real one. Three or more in a row are shown.
- **Marks.** Thirty accents on one letter painted over the lines above. A letter keeps four. Unicode calls some that pile up
  letters, such as U+FC5E, of which 40 reached 200 px up. They count as marks.
- **Choices.** A list folds spaces, so `a b` and `a  b` read alike in it, and so did `1` and `"1"`. No two do now.
- **The inbox button** lost a question that was raised just before the inbox changed again. It is said now. It is
  said again when a later notice is archived and the question is the newest unread one once more.
- **Words that don't load.** One failed load left the shell's own toasts out and the inbox empty without a word. The shell's
  own show now, the inbox says what to do, and the next read asks for the words again.
- **Previews.** Keys, values and items written right to left changed places there still. Each stands by itself now.
- **A suggested input** was JSON inside the sentence of the prompt, which the slot had to tell from prose. The kernel
  gives it apart now, as `for.input`, and the slot shows it in a box above the fields, as it shows a confirmation's. The
  box scrolls by itself, and the fields with it, so the question and both answers stay in sight at 1440 by 900, 720 by
  450 and 360 by 640 (`modal.ts`).

A list has a space after each comma now. Without one, WebKit took two seconds to lay out 500 Hebrew names that each stand
by themselves. With it, that takes 0.03 s.

The slot and the inbox load `preview-words.js` with the first question or page, so the page's surfaces are smaller than
they were, and the first load is the same.

Checked by `chrome/src/input-words.test.ts`, which also makes over 10,000 different inputs and finds no two alike, and
compares the emoji rule with the slow one on 30,000 texts; and in Chromium, Firefox and WebKit by
`web/test/browser/input-words.test.ts`, which measures where the pieces stand in each of the three places, how far the
marks reach, how long 256 KiB of each worst text takes, and that the zero width space moves nothing. Its time limits are 8
seconds, for a slow or busy computer: what they guard against took from 12 seconds to minutes.

What is left:

- **The browser's time to lay the words out** (#6491). The words for the longest input take half a second at most, but
  WebKit can take far longer to lay out text written right to left, and the marks round it make some of it slower:

  | In WebKit | Before | Now |
  |---|---|---|
  | `א"` 2,000 times | 5 ms | 0.2 s |
  | a Hebrew word and a line break, 2,000 times | over 25 s | 0.25 s |
  | `אa` 2,000 times | 1 s | 4 to 5 s |
  | 8,000 Hebrew names in a list | 19 ms | 4 to 4.5 s |

  The first two are fast because of a zero width space of the shell's own after each escape in such a text. The first took
  12 to 20 s without it. It does nothing for `אa`, wherever it stands, and after each name it makes the list slower, so it
  stands nowhere else. Chromium and Firefox take under half a second for each of the four, and 1 to 2 s for `אa` 32,000
  times, as before. The cure is a limit on how much of an input is laid out at once, which is #6491.
- An app's own modal, dialog and toast show the app's text as it is, except the line that says which app it is, and the
  labels and choices of its own prompt.
- Letters that look alike are not told apart, and a font without the flags of England, Scotland and Wales shows a black
  flag for each.
- Some ordinary writing is shown as code points: a no-break space, the wide space of Japanese, the zero width spaces
  between Thai and Khmer words, and `ه` with a joiner at a word's end.
- A question whose words did not load shows with the next change to an overlay, not by itself after a while.

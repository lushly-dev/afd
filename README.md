# Loam inbox refresh on 7a80135949faf042486534b4f8433f3372cc6a65

Chromium on Linux, synthetic notices from the two inbox scenarios in input-words.test.ts.
The reader scenario presents three preceding notices with tied timestamps and earlier IDs.
The archive scenario uses a fixed browser clock and the kernel's own IDs.

## Does the reader stay put when Nudge arrives?

The test checks part 2, 40 pixels of scroll and keyboard focus on Next before and after refresh.

![Before Nudge](3.png)
![After Nudge](2.png)

## Does refresh stop after the archived boundary?

The sixth notice changes from Notice 5 to Notice 0. The test counts six visible rows after
refresh and eight after Show more.

![Before archive](0.png)
![After archive](1.png)

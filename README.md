# Reading a streaming conversation

Chromium, 520 × 340 viewport, synthetic trail conversation. The fixture uses the built Violet thread and its default smooth scrolling. It simulates a scroll by setting the region position after the mutation observer runs and before the frame.

1. [Following](1-following.png) shows the incomplete reply at the bottom.
2. [Reading](2-reading.png) shows the reader 359 px above the bottom.
3. [More text](3-more-text.png) shows the same messages at the same position, 60 px from the top. The gap below has grown to 431 px.
4. [Return](4-return.png) shows the result of calling scrollToBottom().
5. [Following again](5-following-again.png) shows the next message at the bottom.

The capture checked the scroll flag and distance at each step. The component tests separately check a single slot change after reconnecting.

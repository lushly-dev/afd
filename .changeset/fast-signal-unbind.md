---
"@lushly-dev/fast-element": patch
---

Keep other signal subscribers active when removing an unknown subscriber. When a binding unbinds, unsubscribe from the channel it originally joined even if the signal name has changed.

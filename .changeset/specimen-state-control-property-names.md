---
'@lushly-dev/specimen': patch
---

A guide's `control` state entry is now checked for every property it names. Each `*Property` (such as `readOnlyProperty`) and an object `label.property` must be a public property of the tag in the manifest. If one isn't, the guide check reports `GUIDE_UNKNOWN_MEMBER`, because Controls' `bindControl` refuses a contract that names a property the element lacks.

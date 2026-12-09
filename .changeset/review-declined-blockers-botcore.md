---
"lushly-botcore": minor
---

### Changed

- **A review block may decline a blocker** (lushly-dev/afd#4714). The gate-outcome reader takes a finding labelled `blocker` with the disposition `declined`, as `scripts/findings.mjs` now records it: the session that owns a change takes the findings it agrees with and declines any other with its reason. A decision file that declines a blocker now settles it, without the warning. An older collector reads such a block as unreadable and keeps that reading after it upgrades (lushly-dev/afd#4715), so collecting machines move to this version together, soon after it is released.
- **The code-reviewer skill (2.3.0) calibrates blockers and re-checks** (lushly-dev/afd#4714). A blocker says what reaches it on a supported path; a failure that needs contrived input or unsupported timing is at most an edge-case improvement. The author takes the findings it agrees with, records why it declined any other, and asks for a focused re-check only where a fix could have broken something; the re-check reports new defects only in what the fixes changed, apart from security.

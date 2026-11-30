---
"@lushly-dev/afd-cli": patch
---

Harden Windows token-store DACL replacement in `restrictWindowsAcl` to atomically replace the full protected DACL (stripping pre-existing explicit grants to unauthorized trustees) and accept the Windows SDDL `LA` alias strictly when the current account SID ends with `-500` (#3178).

---
"afd-spec": patch
---

`spec/recovery.md` says why two refusals of `afd-batch` and `afd-pipe` differ: a host-verified confirmation that cannot be relayed from inside them carries `external`, since a person must still confirm through the host, and an approval whose request the caller reshapes (`input-not-known`, `too-many-approvals`) carries no recovery. Nothing changes in the wire format or in any implementation (#2613).

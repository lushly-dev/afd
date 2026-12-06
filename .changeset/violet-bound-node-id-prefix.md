---
'@lushly-dev/violet-afd': minor
---

A key bound to a node now creates nodes only under that node's id and a `.` ([#3858](https://github.com/lushly-dev/afd/issues/3858)). A key bound to `client-a` makes `client-a.web`. `violet-node-create` makes an id it is not given from the name, under the prefix (`{ name: 'Web' }` gives `client-a.web`). `violet-import-tree` needs the file name or `$extensions["dev.lushly.violet"].node` to carry the prefix already. Any other id is refused with `VALIDATION_ERROR` before it is looked up, so a bound key can no longer learn whether another branch holds an id, and two branches no longer compete for a short name.

- **Breaking for bound callers.** A bound key's create or import with an id outside the prefix, which passed before, is now refused. Unbound keys and the root key are unchanged.
- **One case remains:** a node outside the caller's branch whose id already starts with the caller's prefix still answers `NODE_ALREADY_EXISTS`. No bound key can make the first such node; it takes the root key or an unbound key, and a key later bound to such a node can extend it (proposal section 10).

# Preserve gaps in quoted lexical searches

- Date: 2027-01-01
- Area: phase 6, backends
- Pull request: on `t3/ready-lushly-dev-afd-6814` ([#6814](https://github.com/lushly-dev/afd/issues/6814))

Phrase and quoted prefix queries now use the positions the analyzer emits. A filtered
40-letter word still occupies a position, just as it does in the index. Existing
indexes need no rebuild.

On January 1, the embedded index conformance test returned the adjacent document
instead of the source on main for both searches. The same test passed after the fix,
including the adjacent phrase and the 39-letter control.

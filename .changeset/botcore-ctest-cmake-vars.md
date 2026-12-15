---
"lushly-botcore": patch
---

### Fixed

- **`check-test-discovery.mjs` (`parseCmakeTestSources`) resolves simple CMake `set()` variable lists in scope**, including inherited and shadowed variables across `add_subdirectory` scopes (skipping variable mutations inside `function()`/`macro()` definitions), while invalidating variables rewritten by computed commands (`list()`, `string()`, `file()`, `foreach()`, `cmake_path()`) and keeping generator expressions, cache/environment/indirect and unresolved variables unclaimed (lushly-dev/afd#5253).

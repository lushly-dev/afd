---
"lushly-botcore": patch
---

### Security

- **The bloat-sweeper skill's `defect-sweep.mjs file` refuses a test command that can run other code beside the test file it names** (#3179). A shell's script argument must now be the test file itself, so `bash other.sh tests/repro.test.mjs` is refused. Also refused: a `..` segment in any argument; an assignment such as `BASH_ENV=`, `ENV=`, `PATH=`, `NODE_OPTIONS=` or `LD_*=`; `env -S`, and `env -C` or `wsl --cd`; a shell's stdin or startup-file options (`-s`, `-`, `-i`, `-l`, `--login`, `--rcfile`, `--init-file`); a `-c` inside an option cluster (`bash -ec`, `python3 -Bc`); and on Windows a root-relative path, which MSYS bash reads under its own root. `env`, `timeout`, `nice`, `nohup`, `time`, `command` and `wsl` are read past their options, so `env -u X bash -c …` is caught. The test command no longer inherits `BASH_ENV`, `ENV` or `ZDOTDIR`, and `ZDOTDIR=`, ksh's `-E` and, for zsh and ksh, `HOME=` are refused. `python -m pytest -c pyproject.toml tests/x.py` is no longer refused as inline evaluation.

### Fixed

- **The factory gateway's claim and release write only the status labels they change** (#4165). `issue-claim`, `issue-release`, `pr-merge`'s release and `issue-label` (which a cell's claim at `cell-register` uses) read an issue's labels and wrote the whole set back, so a label changed on GitHub in between was undone. They now add and remove single labels through GitHub's add and remove endpoints. `status:in-progress` is removed last, so a retry after an outage finishes the swap. `issue-label` reports the labels as GitHub holds them after its write.

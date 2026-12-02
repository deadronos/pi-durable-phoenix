# Learnings: Toolchain

2026-12-02T21:53Z [worktree-tests]
Two worktree tests failed on macOS because Git returned canonical paths under `/private/var`
while the fixtures used `/var` from the temporary directory. Running
`TMPDIR="$(realpath "$TMPDIR")" pnpm test` resolved both failures.

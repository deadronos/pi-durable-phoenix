# Learnings: Runtime

2026-11-30T19:55Z [sessions, retention tests]
In retention tests, `planSessionPrune().protected` lists active, system-owned, or explicitly kept sessions. A recent session can be ineligible for pruning without appearing in that list.

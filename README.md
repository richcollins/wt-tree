# wt-tree

One always-on, user-wide page showing the Claude Code **worktree lineage of every local
project** — which sessions are live, which are archived leftovers, which branches are
merged and safe to delete — at `http://localhost:10450`.

Status: **scaffold**. `bin/wt-tree.mjs` is darksided's single-repo viewer, copied
verbatim as the starting point. See [docs/handoff.md](docs/handoff.md) for the spec,
what's already project-agnostic, what has to be generalized, and the plan to retire
darksided's copy.

```bash
node bin/wt-tree.mjs            # text tree
node bin/wt-tree.mjs --serve    # web page (:10450)
node bin/wt-tree.mjs --stop     # stop a backgrounded --serve
```

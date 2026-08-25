# wt-tree

One always-on, user-wide page showing the Claude Code **worktree lineage of every local
project** — which sessions are live, which are archived leftovers, which branches are
merged and safe to delete — at `http://localhost:10450`.

Projects are discovered, not configured: the union of every `originCwd` in Claude
Desktop's session history and every repo holding a `.claude/worktrees` under the scanned
roots, validated with git and deduped by `--git-common-dir`. The page shows one project
at a time — nav list on the left, most recently active first.

```bash
bin/wt-tree.mjs                     # text tree for the project you're standing in
bin/wt-tree.mjs --project darksided # …for a named project (path or label substring)
bin/wt-tree.mjs --all               # …for every project
bin/wt-tree.mjs --list              # projects, most recently active first
bin/wt-tree.mjs --serve [--port N]  # the page (what the LaunchAgent runs)
bin/wt-tree.mjs --stop              # stop a backgrounded --serve
bin/wt-tree.mjs --adopt <parent>    # in a worktree: guarded reset onto <parent> + lineage record
```

## Adopting a parent branch

Task chips always fork from the default branch. A session continuing side-branch work
runs this as its first act to become a real child of that branch:

```bash
wt-tree --adopt <parent>              # in the worktree
wt-tree --adopt <parent> --db prod    # …with a value passed through to the seed hook
```

What it does, in order (ported from darksided's `scripts/worktree.sh adopt`, so every
repo gets it):

1. **Guards.** Linked worktree only, never the main checkout; a real branch that isn't the
   default branch (`origin/HEAD`, else `main`, else `master`); `<parent>` is a local or
   `origin/` branch other than the current one; no tracked changes (untracked files are
   fine) when a reset is coming.
2. **Guarded reset** — only when `<parent>` isn't the default branch. Every commit on HEAD
   must already be reachable from the default branch or from `<parent>`
   (`git rev-list HEAD --not <default> <parent>` empty), then `git reset --hard <parent>`.
   Reachability, not a freshness heuristic: a fresh chip (HEAD = a default-branch commit)
   passes; a branch with commits of its own is refused with those commits listed, since the
   reset would orphan them. Re-running is safe — HEAD contained in the parent makes the
   reset a no-op. Parent = default branch ⇒ record only, the branch already forked from it.
3. **Lineage record** at `<worktree gitdir>/wt-parent.json` — untracked, dies with the
   worktree, and the first place the viewer looks (`.claude/wt-parent.json` and
   `data/wt-parent.json` are read as fallbacks). It's written before the seed hook runs, so
   lineage lands even when seeding fails. **The schema is a contract**: the user-wide
   `finish-worktree` skill (merge target) and `~/.claude-code/hooks/watch-main.sh` (the
   ancestor chain it watches for advances) both consume it.

   ```json
   { "parent": "<branch>", "branch": "<this branch>",
     "adoptedFrom": "<parent sha at adopt time>", "adoptedAt": "<ISO UTC>",
     "dbSource": "<only when the seed hook ran>" }
   ```

4. **Seed hook, opt-in.** Anything repo-specific that should follow the reset — darksided
   copies the parent worktree's SQLite db, say — lives in an executable at
   `<repo>/.claude/wt-hooks/adopt-seed`. Absent ⇒ skipped silently. It runs from the
   worktree root, output streaming through, with args `<parent> [--db <v>]` and env:

   | var | value |
   |---|---|
   | `WT_PARENT` / `WT_PARENT_REF` | the parent branch and the ref it resolved to |
   | `WT_PARENT_DIR` | the parent branch's worktree, from `git worktree list` (empty if none) |
   | `WT_DEFAULT_BRANCH` | what step 1 resolved |
   | `WT_DB` | the `--db` value, empty if absent — wt-tree attaches no meaning to it |
   | `WT_RESULT` | a file path; write `dbSource: <v>` to it to set the record's `dbSource` (else `--db`'s value) |

   Non-zero exit ⇒ `--adopt` exits non-zero; the record is already written, `dbSource`
   omitted.

## Port allocation

A repo that gives each worktree its own dev server can't assign ports safely on its own:
`10500 + cksum(branch) % 500 + 1` is scoped to one repo, so two repos collide by chance —
and identical branch names (`main`, `master`, a shared slug) collide *every* time, with
neither repo able to see it. wt-tree is user-wide, which is the only scope at which the
question can be answered:

```bash
PORT="$(wt-tree --alloc-port)"        # in the worktree; prints the port, nothing else
wt-tree --alloc-port --band 8788-9587 # …out of a range other than 10501-11000
wt-tree --alloc-port --name bridge    # …a second port for the same worktree
wt-tree --release-port [--name N]     # give it back (removing the worktree also does)
wt-tree --ports                       # every current reservation
```

Reservations live in `~/.local/state/wt-tree/ports.json`, one per `(repo, branch, name)`:
sticky, so a worktree always gets the same answer; taken under an exclusive-create lock,
so simultaneous worktree creations can't land on one slot; and reclaimed automatically
once the worktree directory is gone. A first request prefers the port the old formula
would have derived — `base + cksum(branch) % span`, which the band fully determines — so
a repo adopting the allocator keeps the ports it already uses and only moves when one is
genuinely taken. The band constrains the search, but the taken set is global: a port is a
machine-wide resource, and two repos' bands may overlap.

`--name` is what lets one worktree hold several ports (triton runs a stack *and* a bridge
admin UI, in deliberately disjoint bands). The page matches reservations by worktree
directory rather than by branch, so a repo whose worktrees run on a detached HEAD — and
which therefore reserves under a stand-in name of its own — still shows its real ports.

It's a CLI call rather than an endpoint on the daemon deliberately — worktrees get
created when the agent may be down, and that must not fail. The page marks a port
*reserved* or *derived, not reserved*, and still flags clashes either way.

## Always-on

```bash
npm run install:agent
```

Templates `launchd/com.richcollins.wt-tree.plist` into `~/Library/LaunchAgents`,
bootstraps it into `gui/$(id -u)` with `RunAtLoad` + `KeepAlive`, and waits for the port
to answer. Also symlinks `~/.local/bin/wt-tree`, since other repos' worktree scripts call
`wt-tree --alloc-port`. Logs to `~/Library/Logs/wt-tree.log`; `npm run uninstall:agent`
removes both.

The daemon binds **127.0.0.1 only**. It can mutate git in any repo it discovers, so both
mutating endpoints re-derive every guard server-side from a fresh collect, require an
`x-wt-tree` header (which forces a CORS preflight this server never grants), and refuse
any project that discovery didn't turn up.

## Dock icon

```bash
npm run install:app          # build ~/Applications/wt-tree.app
app/build-app.sh --dock      # …and pin it to the Dock
```

A one-window WKWebView shell (`app/Main.swift`, ~120 lines) around the same page, so the
viewer gets a dock icon and a window of its own instead of a browser tab. It holds no
state and starts nothing: if the daemon is down it says so and retries for ~15s, since
`KeepAlive` means unreachable usually means mid-restart. `WT_TREE_URL` overrides the
address for a non-default `port`.

The icon is `app/icon.svg` — the tree's own connectors and status colors — rasterized by
`rsvg-convert` into an iconset at build time. Building needs `librsvg` and `swiftc`; the
bundle is ad-hoc signed, so it's local-only and never leaves this machine.

## What a repo gets for free

Tree, parents by reflog, ahead/behind, Desktop session titles, live/archived state,
merged-branch and leftover-worktree cleanup. No config file, no opt-in.

Where the `dev-workflow` plugin's claim guard runs, its per-worktree claim
(`<gitdir>/claude-session-owner` + `git worktree lock`) is read as the authoritative
occupancy signal: the inspector shows who claimed a worktree and whether that session is
live (even when it stands outside the worktree — the resume-fork case), leftover removal
clears the lock and refuses a live claimant, and a recorded worktree with nothing left to
route whose claimant is gone shows as merged. Loose rows include **remote-only**
`origin/claude/*` refs (stranded auto-pushed copies), and deleting a loose branch sweeps
its origin twin too.

## Conventions a repo can follow

| Convention | Gets you |
|---|---|
| `wt-tree --adopt <parent>` in a worktree | the guarded reset onto the parent and ● authoritative lineage instead of `~` reflog inference — see above. `.claude/wt-parent.json` and `data/wt-parent.json` are read as fallbacks. |
| `.claude/wt-hooks/adopt-seed` executable | your repo-specific seeding (db copy, server state) runs after that reset, with the parent's worktree dir and any `--db` value handed in |
| `PORT="$(wt-tree --alloc-port)"` instead of deriving one | a port no other worktree in any repo can be handed — see above |
| `data/wt.pid` or `.claude/wt.pid` | the "server up" dot and a link to that worktree's dev server |
| a `wt:adopt` npm script | the inspector's fix hint uses your command instead of `wt-tree --adopt` |

## Config

`~/.config/wt-tree/config.json`, all optional — where to look, not what to enable:

```json
{
  "roots": ["~/projects", "~/Documents", "~/claude-projects"],
  "extra": ["/path/to/a/repo/outside/those/roots"],
  "hidden": ["/path/to/a/repo/to/drop/from/the/view"],
  "port": 10450
}
```

`--register [path]`, `--forget [path]` and `--unhide [path]` edit `extra`/`hidden` for
you; the `×` beside a project in the nav hides it.

darksided — the repo this was spun out of — has retired its own copy and now uses this
one for both the tree and its port allocation. See [docs/handoff.md](docs/handoff.md) for
the original spec.

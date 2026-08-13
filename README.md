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
```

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

## Conventions a repo can follow

| Convention | Gets you |
|---|---|
| `wt-tree --adopt <parent>` in a worktree | ● authoritative lineage instead of `~` reflog inference. Writes `wt-parent.json` into the worktree's git dir — untracked, so it can't be committed, and it dies with the worktree. `.claude/wt-parent.json` and `data/wt-parent.json` (darksided's `wt:adopt`) are read too. |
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

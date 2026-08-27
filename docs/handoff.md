# wt-tree — handoff

Written 2026-07-26 from the darksided session that spun this project out. Read this
first; it is the whole brief.

> **Status, later the same day: built.** Everything below is done except the darksided
> retirement (last section). `bin/wt-tree.mjs` is multi-project, discovery-driven and
> loopback-bound; the LaunchAgent is installed and serving :10450. Two departures from
> the plan as written: the per-repo `.claude/wt-tree.json` was **dropped** — everything
> in it was either inferrable or a fixed path to probe, so repos opt in by following
> conventions (`wt-tree --adopt`, a `wt.pid`) rather than by declaring them — and the
> page focuses **one project at a time** behind a recency-sorted nav instead of stacking
> a card per project. See [../README.md](../README.md) for what shipped.

## What we're building

One **always-on, user-wide** process that renders the Claude Code worktree lineage of
**every local project** at `http://localhost:10450` — not one server per repo. Today
that viewer exists only inside darksided (`npm run wt:tree -- --serve`), sees only
darksided's worktrees, and only runs while someone remembers to start it.

Rich's framing: *"make the wt server available to all claude projects so I can run it
for any of them. In fact, a single, always on user process to review project wt
hierarchy would be great."*

## Current state of this repo

- `bin/wt-tree.mjs` — **verbatim copy** of darksided `scripts/wt-tree.mjs` (557 lines,
  zero deps, node ≥24). Untouched except a provenance header. It is still single-repo:
  `ROOT` is derived from the script's own location, so running it here renders wt-tree's
  own empty worktree list.
- `package.json`, `.gitignore`, this doc, `launchd/` (empty — the plist is yours to
  write, a sketch is below).
- Nothing else. No tests, no rewrite started. Git repo initialized, one commit.

darksided still ships and uses its own copy. **Retirement of that copy is the last
milestone here, not the first** — don't touch darksided until this tool works.

## What the copied script already does (all of it project-agnostic)

- Enumerates worktrees via `git worktree list --porcelain`; nests each under its parent
  branch; `walk()` is cycle-safe and shared by the text and HTML renderers.
- Parent resolution, in order: `data/wt-parent.json` (●, darksided-specific — see
  below) → branch reflog `reset: moving to <branch>` / `Created from <ref>` (~) →
  unknown (?, shown under main).
- Ahead/behind vs the resolved parent; stale detection (0 ahead, behind).
- **Claude Desktop session titles** from
  `~/Library/Application Support/Claude/claude-code-sessions/<a>/<b>/*.json`, keyed by
  `worktreePath ?? cwd` and by `branch`; most recent unarchived wins, archived as
  fallback.
- **Live session detection** from `~/.claude/sessions/<pid>.json` (`cwd` + `pid`, alive
  check) → the Active/Inactive distinction.
- Row states: `normal` / `inactive` / `merged` (safe to archive) / `norecord` /
  `leftover` (session archived, worktree survived) / `loose` (claude/* branch ref with
  no worktree).
- HTML page with Active/Archived/Sessionless tabs, a detail inspector, copy-to-clipboard
  commands, and two mutating endpoints: `POST /remove` (guarded plain `git worktree
  remove` — never `--force`; a refusal surfaces the untracked files) and
  `POST /delete-branch` (remote twin first, backup-continuity-gated, then `git branch -d`
  with a containment-verified `-D` fallback for side-branch/merged-equivalent residuals).
  Both re-derive every guard server-side from a fresh `collect()`; the browser is
  untrusted.

## What is darksided-specific and must become per-project config

| Thing | Today | Note |
|---|---|---|
| `ROOT` | the repo the script lives in | must become N projects |
| `data/wt-parent.json` | lineage record written by darksided's `worktree.sh adopt` | other repos have none — degrade to reflog inference |
| `data/wt.pid` | that repo's worktree dev-server pidfile → "server up" | other repos have no per-worktree server |
| port | `10500 + (cksum(branch) % 500) + 1` | darksided's formula, in `worktree.sh` |
| `data/wt-tree.pid` | the `--serve` pidfile | becomes a single user-level pidfile |
| Title, `npm run wt:adopt` hints in the inspector | hardcoded darksided strings | per-project or dropped |

Proposed shape: **zero config works everywhere**, and a repo may opt into the extras
with `.claude/wt-tree.json` at its root, e.g.

```json
{
  "label": "darksided",
  "parentRecord": "data/wt-parent.json",
  "serverPidfile": "data/wt.pid",
  "port": { "base": 10501, "span": 500, "hash": "cksum" },
  "adoptHint": "npm run wt:adopt -- {parent}"
}
```

Absent that file a project still gets: tree, parents-by-reflog, ahead/behind, session
titles, live/archived state, loose-branch cleanup, leftover removal. Landing the config
file in darksided is part of the retirement milestone.

## Project discovery (facts already checked)

- Desktop worktrees live at `<repo>/.claude/worktrees/<slug>`.
- Every Desktop session JSON carries **`originCwd` = the repo root** and `cwd` = the
  worktree path (plus `branch`, `sourceBranch`, `isArchived`, `lastActivityAt`,
  `title`). Union of `originCwd` across those files is the most accurate project list,
  and it's already being parsed for titles — one pass gets both.
- Filesystem fallback/union: `find <roots> -maxdepth 5 -type d -path '*/.claude/worktrees'`.
  Today that finds 8 repos: darksided and triton among them.
- Validate each candidate with `git rev-parse --git-common-dir`; dedupe by common dir so
  a worktree path never registers as its own project.
- Roots should be configurable (`~/.config/wt-tree/config.json`), default
  `["~/projects", "~/Documents"]`, and a project should be droppable from the view.
- Rendering: project → its main branch → lineage, same `walk()`, one card per project,
  collapsed when it has no worktrees. Keep the existing tabs global.

## Always-on

`launchd/com.richcollins.wt-tree.plist` → `~/Library/LaunchAgents`, `RunAtLoad` +
`KeepAlive`, `ProgramArguments = ["/opt/homebrew/bin/node", "<repo>/bin/wt-tree.mjs",
"--serve"]`, logs to `~/Library/Logs/wt-tree.log`. Ship `launchd/install.sh` that
templates the absolute paths, `launchctl bootout` any prior label, then `bootstrap
gui/$(id -u)`. macOS 26.5.2, node 26 at `/opt/homebrew/bin/node`.

Hardening the daemon needs (it now runs unattended and can mutate git in *any* repo):

1. **Bind `127.0.0.1` explicitly** — `listen(port)` today binds all interfaces. Do this
   even before the multi-project work; it's the one real security gap.
2. Keep the `x-wt-tree: 1` header requirement on both POSTs (forces a preflight that is
   never granted cross-origin), and re-derive the project from the posted path rather
   than trusting a project id.
3. Collect per request with a short cache — 8+ repos × several `git` calls each is
   noticeably slower than one repo. Watch `--serve` startup: it must not crash on a repo
   that has gone missing or is mid-rebase; per-project try/catch, render the failure in
   its card.

## Retirement in darksided (last milestone) — done

Landed in darksided as `0cb6acb`, "chore(worktree): comply with the user-wide wt-tree,
retire our own copy". `scripts/wt-tree.mjs` is gone, `worktree.sh tree` passes through to
the installed `wt-tree` (and dies with an install hint if it is missing), and
`stack_port` goes through a new `wt_port_for` that calls `wt-tree --alloc-port` and falls
back to the old cksum formula on a machine without it. No `.claude/wt-tree.json` — that
config file was dropped, see the top. Verified: the allocator hands a pre-existing branch
exactly the port the formula derived (10827 for a probe branch, via both paths), so no
worktree moves.

The original plan for that commit follows.

In the darksided repo, in one commit: delete `scripts/wt-tree.mjs`, repoint the `tree`
subcommand in `scripts/worktree.sh` (it currently runs
`node "$REPO_ROOT/scripts/wt-tree.mjs"`) at the installed global — or drop `wt:tree` /
`wt:promote`-style npm aliases entirely and let Rich use the always-on page — add
`.claude/wt-tree.json`, and update `CLAUDE.md` (the "Worktree dev" section documents
`npm run wt:tree` and `-- --serve` on :10450 in two places). Do that only once the
user-wide tool renders darksided's tree identically to today's output; diff the text
render (`node bin/wt-tree.mjs` vs darksided's `npm run wt:tree`) as the acceptance test.

## Working conventions

- **Rich runs no commands himself.** Do the git init/commits/installs yourself; phrase
  anything for him as what he clicks or types in a browser.
- Commit to the checked-out branch; never create one, never force-push.
- Terse prose, no option-picker questions — raise open choices in the message body.
- This is a new project session, not a chip: still open by restating the task and the
  approach in a few lines and let Rich correct course before you build.

## Open for Rich — resolved

- **Port:** kept **10450**, already clear of the 10501–11000 per-worktree band. Rich's
  concern was the per-*worktree* ports, which wt-tree doesn't assign — `worktree.sh`
  does, per repo. A fix inside `worktree.sh` was the wrong answer: a per-repo script
  can't see other repos, so the most it could do is re-randomize. wt-tree is user-wide,
  so allocation moved here — `wt-tree --alloc-port`, a locked registry at
  `~/.local/state/wt-tree/ports.json`. Repointing darksided's `stack_port` at it belongs
  to the retirement milestone.
- **Mutating actions:** kept. Guards already re-derived server-side; added a
  known-project check so the daemon can't be pointed at an arbitrary path, and the
  project label now appears in the page so a row can't be actioned in the wrong repo.
- **Per-repo config file:** dropped, see the status note at the top.
- **Tabs:** stay scoped to the selected project — cleanup happens per project.

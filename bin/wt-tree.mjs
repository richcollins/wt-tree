#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// wt-tree — one always-on, user-wide viewer for the Claude Code worktree
// lineage of every local project. Served on 127.0.0.1:10450 (loopback only).
//
// Derived from darksided's scripts/wt-tree.mjs, which was single-repo: ROOT was
// the repo the script lived in. The lineage model, row states and guards here
// are the same; what is new is that projects are DISCOVERED (Claude Desktop
// session history ∪ a filesystem scan of configured roots) and the page focuses
// one project at a time — nav list on the left, most recently active first.
//
// Parent resolution per worktree, in order:
//   ● wt-parent.json  — <gitdir>/wt-parent.json (written by `wt-tree --adopt`),
//                       else a repo's own .claude/wt-parent.json or
//                       data/wt-parent.json (darksided's `wt:adopt`)
//   ~ branch reflog    — "reset: moving to <branch>" (a chip's guarded reset)
//                        or the branch-creation entry "Created from <ref>"
//   ? neither          — shown under main with an unknown marker
// Also shows ahead/behind vs the resolved parent, the dev-server port for repos
// that run one per worktree (reserved via --alloc-port, else derived from the
// branch) and whether that server is up. A side-branch child whose commits are
// all contained in its parent is "merged" (safe to archive), and loose claude/*
// branch refs with no worktree — local, or auto-pushed remote-only copies on
// origin (the post-archive leftovers) — are listed under main with a guarded
// delete that sweeps the origin twin too. The claim-guard hook's owner file
// (<gitdir>/claude-session-owner) and `git worktree lock` are read as the
// authoritative occupancy signal where present.
//
// Zero config works everywhere. A repo opts in to the extras by conforming to
// conventions — --alloc-port for its port, --adopt for lineage, a wt.pid for
// its server — never by declaring them in a config file. README.md has the
// full list.
//
// No deps, node ≥24. Usage:
//   wt-tree                     text tree for the project cwd is in, else the
//                               most recently active one
//   wt-tree --project <p>       …for a named project (path or label substring)
//   wt-tree --all               …for every project
//   wt-tree --json [--all]      machine-readable rows — one per logical
//              [--project <p>]  worktree (linked worktrees, then loose
//                               claude/* refs) with category (active/
//                               nosession/noworktree), health verdict (ok +
//                               problems[]), state, lineage, ahead/behind,
//                               dirty count, containedIn, claim and session
//                               facts. For scripts and skills (e.g.
//                               worktree-cleanup) instead of re-deriving git
//                               and session state by hand.
//   wt-tree --list              projects, most recently active first
//   wt-tree --serve [--port N]  the page (this is what the LaunchAgent runs)
//   wt-tree --stop              stop a --serve started in the background
//   wt-tree --adopt <parent>    make this worktree a child of <parent>: guarded
//              [--db <v>]       reset --hard onto it (refused if any commit on
//                               HEAD would be orphaned; parent = default
//                               branch ⇒ no reset), lineage recorded in
//                               <gitdir>/wt-parent.json, then the repo's
//                               .claude/wt-hooks/adopt-seed if it has one
//                               (--db passes through to it). Keep the word
//                               "adopt-seed" in this --help text: darksided's
//                               wt:adopt shim greps for it to detect a wt-tree
//                               that predates the hook protocol.
//   wt-tree --alloc-port [br]   reserve this worktree's dev-server port and
//                               print it — user-wide, so no two worktrees in
//                               any repo can be handed the same one.
//                               --band LOW-HIGH to allocate out of a range
//                               other than 10501-11000, --name N for a second
//                               (third…) port for the same worktree
//   wt-tree --release-port [br] give that reservation back (--name N too)
//   wt-tree --ports             every current reservation
//   wt-tree --register [path]   add a repo outside the scanned roots
//   wt-tree --forget [path]     drop a project from the view
//   wt-tree --unhide [path]     undo --forget (bare: list what's hidden)
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, unlinkSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createServer } from 'node:http'

// ── config & state ───────────────────────────────────────────────────────────
// Config is for where to LOOK and what to ignore, never for per-repo feature
// declarations: those are conventions a repo either follows or doesn't.
const CONFIG_FILE = join(homedir(), '.config', 'wt-tree', 'config.json')
const STATE_DIR = join(homedir(), '.local', 'state', 'wt-tree')
const PIDFILE = join(STATE_DIR, 'wt-tree.pid')
const PORTS_FILE = join(STATE_DIR, 'ports.json')
const PORTS_LOCK = join(STATE_DIR, 'ports.lock')
const DEFAULT_ROOTS = ['~/projects', '~/Documents', '~/claude-projects']
const DEFAULT_PORT = 10450
// The per-worktree dev-server band, unchanged from darksided's worktree.sh.
const PORT_BASE = 10501
const PORT_SPAN = 500

const untilde = (p) => (p.startsWith('~') ? join(homedir(), p.slice(1)) : p)

function loadConfig() {
  let j = {}
  try { j = JSON.parse(readFileSync(CONFIG_FILE, 'utf8')) } catch { /* absent or partial */ }
  return {
    roots: (j.roots ?? DEFAULT_ROOTS).map(untilde),
    extra: (j.extra ?? []).map(untilde),
    hidden: (j.hidden ?? []).map(untilde),
    port: j.port ?? DEFAULT_PORT,
    raw: j,
  }
}

// Write back only the keys we own, preserving anything hand-added.
function saveConfig(patch) {
  const cfg = loadConfig()
  const next = { ...cfg.raw, ...patch }
  mkdirSync(dirname(CONFIG_FILE), { recursive: true })
  writeFileSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`)
}

// ── generic helpers ──────────────────────────────────────────────────────────
const stripRef = (t) => t.replace(/^refs\/(heads|remotes\/origin)\//, '').replace(/^origin\//, '')
const isRevExpr = (t) => /^[0-9a-f]{7,40}$/.test(t) || t === 'HEAD' || t.includes('~') || t.includes('^')
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

// Every git call is scoped to a project — there is no ambient repo any more.
const gitIn = (root) => (...args) =>
  execFileSync('git', args, { encoding: 'utf8', cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()
const gitAt = (dir, ...args) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd()

// A --serve process is long-lived and re-collects per request; 8+ repos × a
// handful of git calls each is enough latency to be felt on a refresh.
const TTL = 3000
const memo = (fn) => {
  let at = -Infinity, v
  return () => {
    if (Date.now() - at > TTL) { v = fn(); at = Date.now() }
    return v
  }
}

// ── Claude Desktop session metadata ──────────────────────────────────────────
// ~/Library/Application Support/Claude/claude-code-sessions/<a>/<b>/*.json, one
// file per session: title, cwd (the worktree), originCwd (the repo it was
// spawned from), branch, lastActivityAt, isArchived. One pass gives all three
// things we need from it: titles, the project list, and project recency.
//
// Titles are keyed by worktree path, and — for loose refs whose worktree is
// gone — by branch. Branch keys are scoped to originCwd: `claude/foo` is not a
// unique name across 20 repos.
function scanSessionsUncached() {
  const byDir = new Map(), byBranch = new Map(), origins = new Map()
  const root = join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
  const dirs = (d) => { try { return readdirSync(d, { withFileTypes: true }) } catch { return [] } }
  for (const a of dirs(root)) {
    if (!a.isDirectory()) continue
    for (const b of dirs(join(root, a.name))) {
      if (!b.isDirectory()) continue
      for (const f of dirs(join(root, a.name, b.name))) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue
        let j
        try { j = JSON.parse(readFileSync(join(root, a.name, b.name, f.name), 'utf8')) } catch { continue }
        const at = j.lastActivityAt ?? 0
        if (j.originCwd) origins.set(j.originCwd, Math.max(origins.get(j.originCwd) ?? 0, at))
        if (!j.title) continue
        const cand = { title: j.title, at, archived: !!j.isArchived }
        // Most recent unarchived wins; archived only as a fallback.
        const put = (map, key) => {
          if (!key) return
          const cur = map.get(key)
          if (!cur || (cur.archived && !cand.archived)
            || (cur.archived === cand.archived && cand.at > cur.at)) map.set(key, cand)
        }
        put(byDir, j.worktreePath ?? j.cwd)
        if (j.branch) put(byBranch, `${j.originCwd ?? ''}\u0000${j.branch}`)
      }
    }
  }
  return { byDir, byBranch, origins }
}
const scanSessions = memo(scanSessionsUncached)

// Live sessions: ~/.claude/sessions/<pid>.json registers each running CLI or
// Desktop session with its cwd and sessionId. Entry present + pid alive = live.
// Rows, not a cwd set: worktree residency needs a prefix match (a session may
// stand in a subdir), and claim files are matched by sessionId.
function liveSessionsUncached() {
  const live = []
  const root = join(homedir(), '.claude', 'sessions')
  let files; try { files = readdirSync(root) } catch { return live }
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const j = JSON.parse(readFileSync(join(root, f), 'utf8'))
      if (!j.cwd || !j.pid) continue
      process.kill(j.pid, 0)
      live.push({ cwd: j.cwd, sessionId: j.sessionId ?? null })
    } catch { /* dead pid or partial write */ }
  }
  return live
}
const liveSessions = memo(liveSessionsUncached)
const inDir = (cwd, dir) => cwd === dir || cwd.startsWith(`${dir}/`)

// ── project discovery ────────────────────────────────────────────────────────
// Candidates: session originCwds ∪ dirs holding .claude/worktrees under the
// configured roots ∪ --register'd paths. Most originCwds are not repos at all
// (plain document folders), and a nested one (repo/manuals) resolves to its
// parent repo — so every candidate is validated with git and deduped by
// --git-common-dir, which also stops a worktree registering as its own project.
function scanRootsForWorktrees(roots) {
  const found = []
  const walkDir = (dir, depth) => {
    if (depth > 5) return
    let ents
    try { ents = readdirSync(dir, { withFileTypes: true }) } catch { return }
    if (ents.some((e) => e.isDirectory() && e.name === '.claude')
      && existsSync(join(dir, '.claude', 'worktrees'))) found.push(dir)
    for (const e of ents) {
      if (!e.isDirectory() || e.isSymbolicLink()) continue
      if (e.name === 'node_modules' || (e.name.startsWith('.') && e.name !== '.claude')) continue
      if (e.name === 'worktrees') continue // never descend into the worktrees themselves
      walkDir(join(dir, e.name), depth + 1)
    }
  }
  for (const r of roots) walkDir(r, 0)
  return found
}

function discoverProjectsUncached() {
  const cfg = loadConfig()
  const { origins } = scanSessions()
  const hidden = new Set(cfg.hidden.map((p) => resolve(p)))
  const candidates = new Map() // path → best known session recency
  const add = (p, at = 0) => {
    if (!p) return
    candidates.set(p, Math.max(candidates.get(p) ?? 0, at))
  }
  for (const [p, at] of origins) add(p, at)
  for (const p of scanRootsForWorktrees(cfg.roots)) add(p)
  for (const p of cfg.extra) add(p)

  // Most session origins are plain document folders, not repos. `git` costs a
  // process each; a walk up for a .git entry costs a few stats, so filter first
  // and ask git only about plausible candidates — then in one call, not two.
  const hasGitAncestor = (p) => {
    for (let d = p; ; d = dirname(d)) {
      if (existsSync(join(d, '.git'))) return true
      if (d === dirname(d) || d === homedir()) return false
    }
  }
  const byCommon = new Map()
  for (const [path, at] of candidates) {
    if (!existsSync(path) || !hasGitAncestor(path)) continue
    let common, root
    try {
      [common, root] = gitAt(path, 'rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel').split('\n')
    } catch { continue } // not a repo, or git can't read it
    if (!root || hidden.has(resolve(root))) continue
    const cur = byCommon.get(common)
    if (cur) { cur.lastAt = Math.max(cur.lastAt, at); continue }
    byCommon.set(common, { root, common, label: basename(root), lastAt: at })
  }

  const projects = [...byCommon.values()]
  // A project discovered only by the filesystem scan has no session recency;
  // fall back to its newest branch so it still sorts sensibly.
  for (const p of projects) {
    if (p.lastAt) continue
    try {
      const t = gitIn(p.root)('for-each-ref', '--sort=-committerdate', '--count=1',
        '--format=%(committerdate:unix)', 'refs/heads')
      p.lastAt = Number(t) * 1000 || 0
    } catch { /* unborn repo */ }
  }
  // Disambiguate colliding labels (…/manuals/pages vs …/site/pages).
  const seen = new Map()
  for (const p of projects) seen.set(p.label, (seen.get(p.label) ?? 0) + 1)
  for (const p of projects) {
    if (seen.get(p.label) > 1) p.label = `${basename(dirname(p.root))}/${p.label}`
  }
  projects.sort((a, b) => b.lastAt - a.lastAt || a.label.localeCompare(b.label))
  return projects
}
const discoverProjects = memo(discoverProjectsUncached)

// Cheap per-project figures for the nav: the linked-worktree count, and the
// branch names (the port formula needs them for cross-project collisions).
// One git call per project — the full collect() runs for the selected one only.
function navSummaryUncached() {
  const out = []
  for (const p of discoverProjects()) {
    try {
      const entries = []
      for (const line of gitIn(p.root)('worktree', 'list', '--porcelain').split('\n')) {
        if (line.startsWith('worktree ')) entries.push({ dir: line.slice(9), branch: null })
        else if (line.startsWith('branch ')) entries.at(-1).branch = line.slice(7).replace(/^refs\/heads\//, '')
      }
      // Drop the main checkout: its port (if it has one) is not per-worktree.
      out.push({ ...p, linked: Math.max(0, entries.length - 1), entries: entries.slice(1), error: null })
    } catch (e) {
      // Gone missing, mid-rebase, corrupt — render it, never take the daemon down.
      out.push({ ...p, linked: 0, entries: [], error: String(e?.message ?? e).split('\n')[0] })
    }
  }
  return out
}
const navSummary = memo(navSummaryUncached)

// ── the per-worktree dev-server port ─────────────────────────────────────────
// Where a repo's own script derives one: cksum of the branch name folded into
// the 10501–11000 band (darksided's worktree.sh). Shelling out to cksum rather
// than reimplementing CRC32 keeps the value identical to what that repo
// computed. The formula is scoped per-repo, which is exactly the problem: two
// worktrees in DIFFERENT repos hash to the same port and neither repo can see
// it — and identical branch names (main, master, a shared slug) collide every
// time, not by chance. A repo cannot fix this alone; the allocator below is
// user-wide, which is the only scope at which the question is answerable.
// Every such formula in the wild is `base + cksum(branch) % span`, so a band
// determines it completely: darksided's 10501-11000 is span 500, triton's
// stack band 8788-9587 and bridge band 9591-10390 are span 800 each.
const DEFAULT_BAND = `${PORT_BASE}-${PORT_BASE + PORT_SPAN - 1}`

function parseBand(s) {
  const m = /^(\d{2,5})-(\d{2,5})$/.exec(String(s ?? DEFAULT_BAND).trim())
  if (!m) throw new Error(`bad --band "${s}" — expected LOW-HIGH, e.g. ${DEFAULT_BAND}`)
  const [base, high] = [Number(m[1]), Number(m[2])]
  if (high < base) throw new Error(`bad --band "${s}" — high is below low`)
  return { base, span: high - base + 1, label: `${base}-${high}` }
}

const cksumCache = new Map()
function cksumOf(branch) {
  if (cksumCache.has(branch)) return cksumCache.get(branch)
  let sum = null
  try {
    sum = Number(execFileSync('sh', ['-c', 'printf %s "$0" | cksum', branch], { encoding: 'utf8' }).split(' ')[0])
  } catch { /* leave null */ }
  cksumCache.set(branch, sum)
  return sum
}

// What a repo's own formula would have produced for this branch in this band.
const derivedPort = (branch, band = parseBand()) => {
  const sum = cksumOf(branch)
  return sum === null ? null : band.base + (sum % band.span)
}

// ── the port registry ────────────────────────────────────────────────────────
// ~/.local/state/wt-tree/ports.json — one record per (repo, branch), so an
// assignment is stable for the life of a worktree and visible to every repo.
// Allocation is a CLI call, never an HTTP one: a worktree is created at times
// when the daemon may be down, and `wt:new` must not fail because of that.
const readPorts = () => {
  try {
    const j = JSON.parse(readFileSync(PORTS_FILE, 'utf8'))
    return Array.isArray(j.assignments) ? j.assignments : []
  } catch { return [] } // absent, or a partial write we are about to replace
}

const writePorts = (assignments) => {
  mkdirSync(STATE_DIR, { recursive: true })
  const tmp = `${PORTS_FILE}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify({ version: 1, assignments }, null, 2)}\n`)
  renameSync(tmp, PORTS_FILE) // atomic: a concurrent reader sees old or new, never half
}

const sleepSync = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

// Exclusive-create lock, so two worktrees being made at the same moment cannot
// take the same slot. A lock whose holder is dead — or that is simply older
// than any honest read-modify-write — is broken rather than waited out.
function withPortLock(fn) {
  mkdirSync(STATE_DIR, { recursive: true })
  const deadline = Date.now() + 5000
  for (;;) {
    try { writeFileSync(PORTS_LOCK, String(process.pid), { flag: 'wx' }); break }
    catch (e) {
      if (e.code !== 'EEXIST') throw e
      let stale = false
      try {
        try { process.kill(Number(readFileSync(PORTS_LOCK, 'utf8').trim()), 0) } catch { stale = true }
        if (Date.now() - statSync(PORTS_LOCK).mtimeMs > 10_000) stale = true
      } catch { stale = true } // vanished under us — try to take it
      if (stale) { try { unlinkSync(PORTS_LOCK) } catch { /* someone else won */ } continue }
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${PORTS_LOCK}`)
      sleepSync(50)
    }
  }
  try { return fn() } finally { try { unlinkSync(PORTS_LOCK) } catch { /* already gone */ } }
}

// An assignment lives as long as its worktree directory does. Removing the
// worktree — by hand, by wt:finish, or from this page — returns the port.
// (repo, branch) as one map key. NUL is the separator because it is the one
// byte that can appear in neither a path nor a git ref.
const slotKey = (repo, branch) => `${repo}${String.fromCharCode(0)}${branch}`

const liveAssignment = (a) => !!a.dir && existsSync(a.dir)

// A worktree may need more than one port (triton runs a stack AND a bridge
// admin UI, in deliberately disjoint bands), so the key is (repo, branch,
// name). Records written before names existed are the default one.
const DEFAULT_NAME = 'server'
const nameOf = (a) => a.name ?? DEFAULT_NAME
const sameSlot = (a, repo, branch, name) => a.repo === repo && a.branch === branch && nameOf(a) === name

// Sticky per slot: the same worktree always gets the same answer. A first
// request prefers the port the repo's own formula would have derived for this
// band, so a repo adopting the allocator keeps the ports it is already using;
// only when that one is spoken for does it take the next free slot in the band.
// The taken set is global, never per-band — a port is a machine-wide resource,
// and two repos' bands may overlap.
function allocPort(repo, branch, name, dir, band) {
  return withPortLock(() => {
    const kept = readPorts().filter(liveAssignment)
    const at = kept.findIndex((a) => sameSlot(a, repo, branch, name))
    const mine = at < 0 ? null : kept[at]
    const inBand = (p) => p >= band.base && p < band.base + band.span
    // Stickiness is a preference; the caller's band is a constraint. A record
    // from before a repo moved its band (or from a caller that passed none)
    // must not hand back a port outside the range being asked for.
    if (mine && inBand(mine.port)) {
      if (mine.dir !== dir) { mine.dir = dir; writePorts(kept) }
      return mine.port
    }
    if (mine) kept.splice(at, 1)
    const taken = new Set(kept.map((a) => a.port))
    const pref = derivedPort(branch, band)
    let port = pref && !taken.has(pref) ? pref : null
    for (let i = 0; !port && i < band.span; i++) {
      const c = band.base + i
      if (!taken.has(c)) port = c
    }
    if (!port) throw new Error(`no free port in ${band.label} (${taken.size} assigned)`)
    kept.push({ repo, branch, name, dir, port, band: band.label, at: new Date().toISOString() })
    writePorts(kept)
    return port
  })
}

function releasePort(repo, branch, name) {
  return withPortLock(() => {
    const kept = readPorts().filter(liveAssignment)
    const i = kept.findIndex((a) => sameSlot(a, repo, branch, name))
    if (i < 0) return null
    const [gone] = kept.splice(i, 1)
    writePorts(kept)
    return gone.port
  })
}

// Read side, for the viewer. A worktree may hold SEVERAL ports (triton runs a
// stack and a bridge admin UI), so this resolves to a list, not one number.
// Keyed by worktree directory rather than by branch: a repo whose HEAD is
// detached reserves under a stand-in name of its own devising, and the
// directory is the one identifier both sides always agree on.
const assignedPorts = memo(() => {
  const byDir = new Map(), bands = new Map()
  for (const a of readPorts()) {
    if (!liveAssignment(a)) continue
    if (!byDir.has(a.dir)) byDir.set(a.dir, [])
    byDir.get(a.dir).push({ name: nameOf(a), port: a.port })
    // A repo's band is declared nowhere, but its own reservations reveal it.
    // Without this, an unreserved worktree in a repo that uses a non-default
    // band would be shown a port out of the wrong range entirely.
    if (a.band && !bands.has(a.repo)) bands.set(a.repo, a.band)
  }
  for (const list of byDir.values()) list.sort((x, y) => x.port - y.port)
  return { byDir, bands }
})

// Reserved ports if there are any, else the single port this repo's own
// formula derives — which is what an unconverted repo is really using — within
// the band its sibling reservations imply.
function portsFor(project, branch, dir) {
  const { byDir, bands } = assignedPorts()
  const held = byDir.get(dir)
  if (held?.length) return { list: held, allocated: true }
  if (!branch) return { list: [], allocated: false }
  let band
  try { band = parseBand(bands.get(project.common)) } catch { band = parseBand() }
  const port = derivedPort(branch, band)
  return { list: port ? [{ name: null, port }] : [], allocated: false }
}

// Allocated ports cannot clash with each other by construction, but a derived
// one can still land on top of anything — so the check runs over resolved
// ports, whatever their source.
function portCollisionsUncached() {
  const byPort = new Map()
  for (const p of navSummary()) {
    for (const wt of p.entries) {
      for (const { port } of portsFor(p, wt.branch, wt.dir).list) {
        if (!byPort.has(port)) byPort.set(port, [])
        byPort.get(port).push({ label: p.label, branch: wt.branch ?? basename(wt.dir), dir: wt.dir })
      }
    }
  }
  const clashes = new Map()
  for (const [port, users] of byPort) if (users.length > 1) clashes.set(port, users)
  return clashes
}
const portCollisions = memo(portCollisionsUncached)

// ── per-worktree facts ───────────────────────────────────────────────────────
// The lineage record, in probe order. wt-tree's own convention is the
// worktree's git dir (<main>/.git/worktrees/<slug>) — never tracked, so it
// can't be committed by accident, and it dies with the worktree, which is the
// record's useful lifetime anyway. The repo-local paths are what darksided's
// `wt:adopt` already writes.
function parentRecordPaths(dir) {
  const paths = [join(dir, '.claude', 'wt-parent.json'), join(dir, 'data', 'wt-parent.json')]
  try { paths.unshift(join(gitAt(dir, 'rev-parse', '--absolute-git-dir'), 'wt-parent.json')) } catch { /* unreadable */ }
  return paths
}

function recordedParent(dir) {
  for (const p of parentRecordPaths(dir)) {
    if (!existsSync(p)) continue
    try {
      const j = JSON.parse(readFileSync(p, 'utf8'))
      if (j.parent) return { parent: j.parent, mark: '●', db: j.dbSource, adoptedAt: j.adoptedAt, adoptedFrom: j.adoptedFrom }
    } catch { /* partial write — try the next path */ }
  }
  return null
}

function reflogParent(git, branch) {
  let subjects
  try { subjects = git('log', '-g', '--format=%gs', branch).split('\n') } catch { return null }
  // newest-first: the most recent reset-to-a-branch-name wins (the adopt/chip
  // reset), else fall back to the branch-creation entry (the oldest line).
  for (const s of subjects) {
    const m = /^reset: moving to (.+)$/.exec(s)
    if (m && !isRevExpr(m[1])) return { parent: stripRef(m[1]), mark: '~' }
  }
  const created = /^branch: Created from (.+)$/.exec(subjects.at(-1) ?? '')
  if (created && !isRevExpr(created[1])) return { parent: stripRef(created[1]), mark: '~' }
  return null
}

function aheadBehind(git, parent, branch) {
  for (const ref of [parent, `origin/${parent}`]) {
    try {
      const [behind, ahead] = git('rev-list', '--left-right', '--count', `${ref}...${branch}`)
        .split('\t').map(Number)
      return { ahead, behind }
    } catch { /* parent ref may only exist in one namespace */ }
  }
  return null
}

// A per-worktree dev server, if this repo runs one: data/wt.pid is darksided's
// path, .claude/wt.pid the convention for anyone else.
function serverPidfile(dir) {
  for (const p of [join(dir, 'data', 'wt.pid'), join(dir, '.claude', 'wt.pid')]) if (existsSync(p)) return p
  return null
}

function serverUp(dir) {
  const pf = serverPidfile(dir)
  if (!pf) return false
  try { process.kill(Number(readFileSync(pf, 'utf8').trim()), 0); return true } catch { return false }
}

// The claim-guard hook's owner file: <gitdir>/claude-session-owner, key=value
// lines written by the session that claimed this worktree. Its session_id
// checked against the live registry is the authoritative "is this worktree
// still someone's?" — stronger than a cwd match, which the Desktop resume-fork
// bug can silently re-point at the launch directory.
function claimOf(dir) {
  try {
    const txt = readFileSync(join(gitAt(dir, 'rev-parse', '--absolute-git-dir'), 'claude-session-owner'), 'utf8')
    const kv = Object.fromEntries(txt.split('\n').filter((l) => l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
    return kv.session_id ? { sessionId: kv.session_id, branch: kv.branch, at: kv.claimed_at } : null
  } catch { return null }
}

// Refs (other than the branch itself and its own remote twin) whose history
// contains the branch tip — non-empty means deleting the ref orphans nothing.
function containedIn(git, branch) {
  const out = []
  for (const extra of [[], ['-r']]) {
    try {
      out.push(...git('branch', ...extra, '--contains', branch, '--format=%(refname:short)').split('\n'))
    } catch { /* unborn ref */ }
  }
  return out.filter((r) => r && r !== branch && r !== `origin/${branch}` && !r.endsWith('/HEAD'))
}

// How this repo records lineage, for the inspector's fix hint: its own npm
// script if it has one, else wt-tree's command.
function adoptHint(root) {
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
    if (pkg.scripts?.['wt:adopt']) return 'npm run wt:adopt -- {parent}'
  } catch { /* no package.json */ }
  return 'wt-tree --adopt {parent}'
}

// ── the model, for one project ───────────────────────────────────────────────
function collect(project) {
  const git = gitIn(project.root)
  const entries = []
  let cur = null
  for (const line of git('worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) { cur = { dir: line.slice(9) }; entries.push(cur) }
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'detached') cur.branch = null
    else if (line === 'locked' || line.startsWith('locked ')) cur.locked = true
  }
  const main = entries[0]
  const mainBranch = main.branch ?? 'main'
  const wts = entries.slice(1)
  const { byDir: titles, byBranch: titlesByBranch } = scanSessions()
  const live = liveSessions()
  const clashes = portCollisions()
  // The main checkout is a logical worktree too — same session lookups, so the
  // page can title it by the waterfall and inspect it like any row. Residency
  // must not count sessions standing in a LINKED worktree (they're all inside
  // the repo root).
  const sMain = titles.get(main.dir)
  main.title = sMain?.title
  main.sessionAt = sMain?.at
  main.sessionArchived = sMain?.archived
  main.sessionActive = live.some((l) => inDir(l.cwd, main.dir) && !wts.some((w) => inDir(l.cwd, w.dir)))
  for (const wt of wts) {
    const s = titles.get(wt.dir)
    wt.title = s?.title
    wt.sessionAt = s?.at
    wt.sessionArchived = s?.archived
    wt.sessionActive = live.some((l) => inDir(l.cwd, wt.dir))
    // The claim-guard's owner file, checked against the live registry. A live
    // claimant standing OUTSIDE its worktree is "astray" — usually the Desktop
    // resume-fork bug, and it may return — so it still counts as occupancy.
    wt.claim = claimOf(wt.dir)
    const claimant = wt.claim?.sessionId ? live.find((l) => l.sessionId === wt.claim.sessionId) : null
    wt.claimantLive = !!claimant
    wt.claimantAstray = !!claimant && !inDir(claimant.cwd, wt.dir)
    const rec = recordedParent(wt.dir)
    const r = rec ?? (wt.branch ? reflogParent(git, wt.branch) : null)
    wt.parent = r?.parent ?? mainBranch
    wt.mark = r?.mark ?? '?'
    wt.db = r?.db
    wt.adoptedAt = rec?.adoptedAt
    wt.adoptedFrom = rec?.adoptedFrom
    wt.counts = wt.branch ? aheadBehind(git, wt.parent, wt.branch) : null
    wt.up = wt.branch ? serverUp(wt.dir) : false
    const pf = portsFor(project, wt.branch, wt.dir)
    wt.ports = pf.list
    wt.port = pf.list[0]?.port ?? null // the link target; the rest are extras
    wt.portAllocated = pf.allocated
    wt.portClash = pf.list.flatMap(({ port }) =>
      (clashes.get(port) ?? []).filter((u) => u.dir !== wt.dir).map((u) => ({ ...u, port })))
    wt.stale = !!wt.counts && wt.counts.ahead === 0 && wt.counts.behind > 0
    // Modified tracked files, counted once — the state ladder below and the
    // health cut in the page both need it (untracked data/ stays throwaway).
    let dirty = null
    try {
      dirty = gitAt(wt.dir, 'status', '--porcelain').split('\n').filter((l) => l && !l.startsWith('??')).length
    } catch { /* unreadable tree — treat as not provably clean */ }
    wt.dirty = dirty
    const clean = dirty === 0
    // Row color state. Leftover first: an archived session whose worktree
    // survived (Desktop archive normally removes it — detached-HEAD worktrees
    // have escaped twice) is cleanup debt, not an inactive session. A recordless
    // side-branch child with NOTHING to route — every commit already in the
    // parent, tracked files clean — is a finished worktree (finish deletes the
    // record along with data/), not a hazard: merged, safe to archive. Amber
    // only where a missing record actually mis-routes the merge. A recordless
    // main fork finishes into main anyway, so it just tracks session liveness.
    const noRecordSideChild = !rec && wt.parent !== mainBranch
    // A RECORDED child can be proven finished too — the gitdir record survives
    // until worktree removal, so recordlessness no longer signals finish. The
    // tiebreaker against a fresh adoption (also ahead-0, clean) is the claim:
    // nothing to route AND the claiming session is gone ⇒ a halted cleanup.
    const finishedRecorded = rec && wt.claim && !wt.claimantLive
      && wt.counts?.ahead === 0 && clean
    wt.state = wt.sessionArchived ? 'leftover'
      : (noRecordSideChild && wt.counts?.ahead === 0 && clean) || finishedRecorded ? 'merged'
      : noRecordSideChild ? 'norecord'
      : (wt.sessionActive || wt.claimantLive ? 'normal' : 'inactive')
  }
  const byParent = new Map()
  for (const wt of wts) {
    if (!byParent.has(wt.parent)) byParent.set(wt.parent, [])
    byParent.get(wt.parent).push(wt)
  }
  // A parent that is neither main nor any worktree's branch (worktree archived,
  // branch ref possibly still around) gets a synthetic node under main.
  const branches = new Set(wts.map((w) => w.branch))
  const synthetic = [...byParent.keys()].filter((p) => p !== mainBranch && !branches.has(p))
  // Loose claude/* branch refs: no worktree and not the parent of one — the
  // post-archive leftover a finished worktree becomes (Desktop archive removes
  // the dir, the branch ref stays). Listed under main so the ref can be deleted
  // from here once nothing would be orphaned.
  // The auto-push hook mirrors every worktree branch to origin, and a halted
  // cleanup can strand the remote copy after the local ref is gone — so
  // remote-only origin/claude/* refs are loose rows too, or they'd accumulate
  // where nothing lists them.
  const parentKeys = new Set(byParent.keys())
  let looseRefs = []
  try { looseRefs = git('branch', '--list', 'claude/*', '--format=%(refname:short)').split('\n') } catch { /* unborn */ }
  let remoteRefs = []
  try {
    remoteRefs = git('branch', '-r', '--list', 'origin/claude/*', '--format=%(refname:short)')
      .split('\n').map((r) => r.replace(/^origin\//, ''))
  } catch { /* no remote */ }
  const localLoose = new Set(looseRefs.filter(Boolean))
  const loose = [...new Set([...looseRefs, ...remoteRefs])]
    .filter((b) => b && !branches.has(b) && !parentKeys.has(b))
    .sort()
    .map((b) => {
      const remoteOnly = !localLoose.has(b)
      const s = titlesByBranch.get(`${project.root}\u0000${b}`)
      return { loose: true, remoteOnly, branch: b, title: s?.title, sessionAt: s?.at,
               sessionArchived: s?.archived,
               containedIn: containedIn(git, remoteOnly ? `origin/${b}` : b), state: 'loose' }
    })
  const model = { project, main, mainBranch, wts, byParent, synthetic, loose, adoptHint: adoptHint(project.root) }
  // A bad record (self-parent, cycle) leaves nodes unreachable from main —
  // surface them rather than silently dropping whole subtrees.
  const emitted = new Set()
  walk(model, (kind, node) => { if (kind === 'wt') emitted.add(node) })
  model.unreachable = wts.filter((w) => !emitted.has(w))
  return model
}

// ── the two cuts over a row ──────────────────────────────────────────────────
// The decay ladder: a logical worktree loses its properties in order (live
// session, then the dir, then the branch), so most-alive-wins partitions every
// row exactly once.
const catOf = (n) => (n.sessionActive || n.claimantLive) ? 'active' : n.dir ? 'nosession' : 'noworktree'
// The health cut: "working as expected" vs "something is wrong". Wrong means
// ignoring the row loses something (stranded commits, orphaned edits), a
// record would mis-route or hide work (norecord, cycle), or a bug symptom is
// showing (astray claimant, port clash). Everything else — live, paused,
// finished-awaiting-sweep, a contained loose ref — is the lifecycle working
// as designed, however far it has decayed. Shared by the page and --json.
// The problem strings are API: the dev-workflow worktree-cleanup skill
// (claude-plugins ≥0.6.0) matches them verbatim — reword only in step with it.
function probsOf(model, n) {
  const out = []
  if (n.loose && !(n.containedIn?.length)) out.push('commits reachable from no other ref — work stranded')
  if (n.state === 'leftover') out.push('session archived but the worktree survived')
  if (n.state === 'norecord') out.push('unmerged side-branch work with no wt-parent record — finish would mis-route')
  if (n.claimantAstray) out.push('claimant is live but standing outside this worktree')
  if (n.dirty > 0 && !n.sessionActive && !n.claimantLive) out.push(`${n.dirty} modified tracked file(s), no live session to own them`)
  if (n.portClash?.length) out.push('port clash on ' + [...new Set(n.portClash.map((u) => ':' + u.port))].join(' '))
  if (model.unreachable.includes(n)) out.push('unreachable — parent record forms a cycle')
  return out
}

// ── machine-readable model (wt-tree --json) ──────────────────────────────────
// One row per logical worktree — linked worktrees first, then loose claude/*
// refs — carrying the same category and health verdict the page shows, so a
// consumer (the worktree-cleanup skill, scripts) reads this instead of
// re-deriving git and session state by hand. Note containedIn is ancestry-
// based: a rebase/cherry-pick landing still reads as stranded here; patch-id
// equivalence (git cherry) is the consumer's own deeper test.
// Field names are API: the dev-workflow worktree-cleanup skill (≥0.6.0)
// depends on them verbatim — renames must move in step with that skill.
function jsonModel(model) {
  const row = (n) => {
    const problems = probsOf(model, n)
    return {
      title: n.title ?? null, branch: n.branch ?? null, dir: n.dir ?? null,
      category: catOf(n), ok: problems.length === 0, problems,
      state: n.state, parent: n.parent ?? null, parentRecorded: n.mark === '●',
      aheadBehind: n.counts ?? null, dirtyTracked: n.dirty ?? null,
      loose: n.loose ?? false, remoteOnly: n.remoteOnly ?? false,
      containedIn: n.containedIn ?? null,
      claimedBy: n.claim?.sessionId ?? null,
      claimantLive: n.claimantLive ?? false, claimantAstray: n.claimantAstray ?? false,
      sessionActive: n.sessionActive ?? false, sessionArchived: n.sessionArchived ?? null,
      lastSessionActivity: n.sessionAt ?? null,
    }
  }
  return { project: model.project.root, label: model.project.label,
           mainBranch: model.mainBranch, rows: [...model.wts, ...model.loose].map(row) }
}

const collectCache = new Map()
function collectCached(project) {
  const hit = collectCache.get(project.root)
  if (hit && Date.now() - hit.at <= TTL) return hit.model
  const model = collect(project)
  collectCache.set(project.root, { at: Date.now(), model })
  return model
}

// Depth-first over the model, calling emit(kind, node, depth, last[]) — shared
// by the text and HTML renderers so they can't drift. Cycle-safe: a parent key
// is descended into once; a repeat (A→B→A) stops the recursion there.
function walk({ mainBranch, byParent, synthetic, loose }, emit) {
  const descended = new Set([mainBranch])
  const rec = (parentKey, depth, trail) => {
    // Siblings by session recency, newest first; sessionless sink to the
    // bottom (alphabetical among themselves).
    const kids = [...(byParent.get(parentKey) ?? [])].sort((a, b) =>
      ((b.sessionAt ?? 0) - (a.sessionAt ?? 0)) || (a.branch ?? '').localeCompare(b.branch ?? ''))
    const syn = parentKey === mainBranch ? [...synthetic].sort() : []
    const lb = parentKey === mainBranch ? (loose ?? []) : []
    const rows = [...kids.map((k) => ['wt', k]), ...syn.map((s) => ['syn', s]), ...lb.map((l) => ['loose', l])]
    rows.forEach(([kind, node], i) => {
      const last = i === rows.length - 1
      emit(kind, node, depth, [...trail, last])
      const key = kind === 'wt' ? node.branch : kind === 'syn' ? node : null
      if (key && !descended.has(key)) {
        descended.add(key)
        rec(key, depth + 1, [...trail, last])
      }
    })
  }
  rec(mainBranch, 0, [])
}

function renderText(model) {
  const out = [`${model.project.label}: ${model.mainBranch}  [${basename(model.main.dir)}]`]
  walk(model, (kind, node, _depth, trail) => {
    const prefix = trail.slice(0, -1).map((l) => (l ? '   ' : '│  ')).join('')
    const tee = trail.at(-1) ? '└─' : '├─'
    if (kind === 'syn') { out.push(`${prefix}${tee} ${node} (no worktree)`); return }
    if (kind === 'loose') {
      out.push(`${prefix}${tee} ${node.branch} (${node.remoteOnly ? 'remote branch only' : 'branch only'}${node.containedIn.length ? ' — merged, deletable' : ' — has unmerged commits'})`)
      return
    }
    const c = node.counts
    const bits = [
      `${node.title ?? node.branch ?? '(detached)'} ${node.mark}`,
      `[${basename(node.dir)}]`,
      c ? `+${c.ahead}/-${c.behind} vs ${node.parent === model.mainBranch ? model.mainBranch : 'parent'}` : '',
    ]
    if (node.state === 'merged') bits.push('✓ merged into parent')
    if (node.db) bits.push(`db:${node.db}`)
    if (node.up) bits.push(`:${node.port} up`)
    if (node.portAllocated) bits.push(node.ports.map((p) => `:${p.port}${p.name ? ` ${p.name}` : ''}`).join(' '))
    for (const u of node.portClash) bits.push(`⚠ :${u.port} also ${u.label}:${u.branch}`)
    out.push(`${prefix}${tee} ${bits.filter(Boolean).join('  ')}`)
  })
  for (const w of model.unreachable) {
    const self = w.parent === w.branch
    out.push(`⚠  ${w.branch}  [${basename(w.dir)}]  UNREACHABLE — parent "${w.parent}" ${self ? 'is itself' : 'forms a cycle'}; fix its wt-parent.json`)
  }
  out.push('\nparent link: ● recorded (wt-parent.json) · ~ inferred (reflog) · ? unknown → shown under main · ✓ merged = safe to archive')
  return out.join('\n')
}

// ── the page ─────────────────────────────────────────────────────────────────
function renderHtml(model, projects) {
  const p = model.project
  const hiddenCount = loadConfig().hidden.length
  const nav = projects.map((n) => {
    const on = n.root === p.root
    const count = n.error ? '<span class="err">!</span>' : n.linked || ''
    return `<a class="proj${on ? ' on' : ''}" href="/?project=${encodeURIComponent(n.root)}" title="${esc(n.root)}${n.error ? ` — ${esc(n.error)}` : ''}"><span class="pn">${esc(n.label)}</span><span class="pc">${count}</span></a>`
      + `<button class="hide" data-hide="${esc(n.root)}" title="drop ${esc(n.label)} from this view">×</button>`
  }).join('\n')
  const nodes = []
  const rows = []
  // Filter pills come from catOf (decay ladder) and probsOf (health cut)
  // above. Synthetic connectors and the root row carry no category — they're
  // structure, never filtered.
  // A row is a LOGICAL worktree — the work item, whatever physical shape it's
  // in — so its title waterfalls: session name, else the worktree dir name,
  // else the branch (all a loose ref has left).
  const titleOf = (node) => node.title ?? (node.dir ? basename(node.dir) : node.branch)
  const rowFor = (node, depth) => {
    const i = nodes.length
    const probs = probsOf(model, node)
    nodes.push(node)
    rows.push(`<div class="row s-${node.state}" data-i="${i}" data-cat="${catOf(node)}" data-ok="${probs.length ? 0 : 1}" style="padding-left:${22 * (depth + 1)}px">${probs.length ? '<span class="pmark" title="' + esc(probs.join('; ')) + '">!</span> ' : ''}${esc(titleOf(node))}</div>`)
  }
  // The main checkout leads the tree as a row of its own — waterfall-titled
  // like the rest, full path in the inspector, and no data-cat so no pill ever
  // hides the tree's anchor.
  const mainNode = { ...model.main, branch: model.mainBranch, root: true, state: 'root' }
  nodes.push(mainNode)
  rows.push(`<div class="row root" data-i="0">${esc(titleOf(mainNode))}</div>`)
  walk(model, (kind, node, depth) => {
    if (kind === 'syn') {
      rows.push(`<div class="row syn" style="padding-left:${22 * (depth + 1)}px">${esc(node)}</div>`)
      return
    }
    rowFor(node, depth)
  })
  for (const w of model.unreachable) rowFor(w, 0)
  const data = nodes.map((n) => ({
    title: n.title ?? null, dir: n.dir ?? null, slug: n.dir ? basename(n.dir) : n.branch, branch: n.branch,
    parent: n.parent ?? null, mark: n.mark ?? null, db: n.db ?? null, counts: n.counts ?? null,
    up: n.up ?? false, port: n.port ?? null, ports: n.ports ?? [], portAllocated: n.portAllocated ?? false,
    portClash: n.portClash ?? [], stale: n.stale ?? false, state: n.state, dirty: n.dirty ?? null,
    loose: n.loose ?? false, remoteOnly: n.remoteOnly ?? false, containedIn: n.containedIn ?? null,
    root: n.root ?? false,
    adoptedAt: n.adoptedAt ?? null, adoptedFrom: n.adoptedFrom ?? null,
    sessionAt: n.sessionAt ?? null, sessionArchived: n.sessionArchived ?? null,
    sessionActive: n.sessionActive ?? false, unreachable: model.unreachable.includes(n),
    claim: n.claim ?? null, claimantLive: n.claimantLive ?? false, claimantAstray: n.claimantAstray ?? false,
    problems: probsOf(model, n),
    mainBranch: model.mainBranch, mainDir: model.main.dir,
  }))
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.label)} worktrees</title>
<style>
  :root { color-scheme: light dark; --fg:#1a1a18; --muted:#8f8e85; --border:#e3e1d9; --card:#fff; --bg:#f5f4ef;
          --ok:#3b6d11; --bad:#a32d2d; --warn:#ba7517; --accent:#185fa5; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e8e6df; --muted:#77766f; --border:#3a3a37; --card:#232320; --bg:#191917;
            --ok:#97c459; --bad:#f09595; --warn:#fac775; --accent:#85b7eb; }
  }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg); font: 14px/2 system-ui, sans-serif; }
  .wrap { max-width: 1360px; margin: 0 auto; display: grid; grid-template-columns: 220px fit-content(560px) minmax(0,1fr); gap: 16px; align-items: start; }
  @media (max-width: 1080px) { .wrap { grid-template-columns: 220px minmax(0,1fr); } #insp { grid-column: 1 / -1; position: static; } }
  @media (max-width: 720px) { .wrap { grid-template-columns: minmax(0,1fr); } #insp { grid-column: auto; } }
  nav { background: var(--card); border: 0.5px solid var(--border); border-radius: 12px; padding: 10px 8px; position: sticky; top: 24px; }
  nav h2 { font: 11px/2 system-ui, sans-serif; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); margin: 0 0 4px 10px; font-weight: 500; }
  nav .r { display: flex; align-items: center; }
  a.proj { flex: 1; min-width: 0; display: flex; justify-content: space-between; gap: 6px; color: var(--muted); text-decoration: none; padding: 1px 4px 1px 10px; border-radius: 8px; font-size: 13px; line-height: 1.9; }
  a.proj .pn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  a.proj .pc { color: var(--muted); font-size: 11px; font-variant-numeric: tabular-nums; }
  a.proj:hover { color: var(--fg); background: var(--bg); }
  a.proj.on { color: var(--fg); background: var(--bg); }
  nav .err { color: var(--bad); }
  button.hide { visibility: hidden; font: 12px system-ui, sans-serif; color: var(--muted); background: none; border: 0; cursor: pointer; padding: 0 6px; }
  nav .r:hover button.hide { visibility: visible; }
  button.hide:hover { color: var(--bad); }
  nav .foot { font-size: 11px; color: var(--muted); margin: 6px 0 0 10px; }
  .card { background: var(--card); border: 0.5px solid var(--border); border-radius: 12px; padding: 16px 20px; box-sizing: border-box; min-width: 380px; }
  h1 { font-size: 16px; font-weight: 500; margin: 0; }
  .row.root { margin-top:6px; margin-left:0; border-left:0; font-weight:500; }
  .tabs { display:flex; flex-wrap:wrap; gap:4px; margin:10px 0 4px; }
  .tabs button { font: 12px system-ui, sans-serif; color:var(--muted); background:none; border:0.5px solid transparent; border-radius:8px; padding:2px 10px; cursor:pointer; }
  .tabs button.on { color:var(--fg); border-color:var(--border); background:var(--bg); }
  #none { color:var(--muted); font-size:12px; padding-left:22px; }
  .row { border-left: 0.5px solid var(--border); margin-left:6px; cursor: pointer; overflow-wrap: break-word; }
  .row:hover { color: var(--accent); }
  .row.sel { color: var(--accent); }
  .row.syn { cursor: default; color: var(--muted); font-family: ui-monospace, Menlo, monospace; font-size:13px; }
  .s-inactive { color: var(--muted); }
  .s-norecord { color: var(--warn); }
  .s-merged { color: var(--ok); }
  .s-loose { color: var(--muted); font-family: ui-monospace, Menlo, monospace; font-size:13px; }
  .s-leftover { color: var(--muted); text-decoration: line-through; }
  .pmark { color:var(--warn); font-weight:600; }
  .dim2 { color:var(--muted); font-size:12px; }
  #insp { background: var(--card); border: 0.5px solid var(--border); border-radius: 12px; padding: 14px 20px; font-size: 13px; position: sticky; top: 24px; }
  #insp .empty { color: var(--muted); }
  #insp h2 { font-size: 14px; font-weight: 500; margin: 0 0 6px; }
  #insp table { border-collapse: collapse; width: 100%; }
  #insp td { padding: 3px 0; vertical-align: top; overflow-wrap: anywhere; }
  #insp td:first-child { color: var(--muted); width: 92px; overflow-wrap: normal; }
  #insp code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
  #insp a { color: var(--accent); }
  #insp .warn { color: var(--warn); }
  #insp .ok { color: var(--ok); } #insp .bad { color: var(--bad); }
  #insp button.act { font: 11px system-ui, sans-serif; color: var(--muted); background: none; border: 0.5px solid var(--border); border-radius: 8px; padding: 1px 8px; cursor: pointer; margin-left: 2px; }
  #insp button.act:hover { color: var(--fg); border-color: var(--muted); }
  #insp button.act[data-rm] { color: var(--bad); }
</style>
<div class="wrap">
<nav>
  <h2>projects</h2>
  ${nav.split('\n').map((r) => `<div class="r">${r}</div>`).join('\n  ')}
  ${hiddenCount ? `<div class="foot">${hiddenCount} hidden — <code>wt-tree --unhide</code></div>` : ''}
</nav>
<div class="card">
  <h1>${esc(p.label)}</h1>
  <div class="tabs">
    <button data-tab="all">All</button>
    <button data-tab="ok">OK</button>
    <button data-tab="attention">Attention</button>
    <button data-tab="active">Active</button>
    <button data-tab="nosession">No Session</button>
    <button data-tab="noworktree">No Worktree</button>
  </div>
  ${rows.join('\n')}
  <div id="none" style="display:none">none</div>
</div>
<div id="insp"><span class="empty">click a worktree for details</span></div>
</div>
<script>
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')}
const PROJECT = ${JSON.stringify(p.root).replace(/</g, '\\u003c')}
const ADOPT = ${JSON.stringify(model.adoptHint).replace(/</g, '\\u003c')}
const insp = document.getElementById('insp')
const fmt = (ms) => ms ? new Date(ms).toLocaleString() : null
const attr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
const cmd = (c) => '<code>' + attr(c) + '</code> <button class="act" data-copy="' + attr(c) + '">copy</button>'
// Every POST carries the project explicitly and re-derives its guards there.
async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'x-wt-tree': '1' }, body: JSON.stringify({ project: PROJECT, ...body }) })
  return r.json()
}
document.querySelectorAll('button.hide').forEach((b) => b.addEventListener('click', async () => {
  const j = await post('/hide', { hide: b.dataset.hide })
  if (j.error) alert(j.error); else location.href = '/'
}))
insp.addEventListener('click', async (e) => {
  const b = e.target
  if (b.dataset.copy) {
    await navigator.clipboard.writeText(b.dataset.copy)
    b.textContent = 'copied'
    setTimeout(() => { b.textContent = 'copy' }, 1500)
  } else if (b.dataset.rm) {
    b.textContent = 'removing…'; b.disabled = true
    const j = await post('/remove', { dir: b.dataset.rm })
    if (j.error) { b.textContent = 'remove worktree'; b.disabled = false; b.insertAdjacentHTML('afterend', ' <span class="warn">' + attr(j.error) + '</span>') }
    else location.reload()
  } else if (b.dataset.delbr) {
    b.textContent = 'deleting…'; b.disabled = true
    const j = await post('/delete-branch', { branch: b.dataset.delbr })
    if (j.error) { b.textContent = 'delete branch'; b.disabled = false; b.insertAdjacentHTML('afterend', ' <span class="warn">' + attr(j.error) + '</span>') }
    else location.reload()
  }
})
function show(i) {
  document.querySelectorAll('.row.sel').forEach((el) => el.classList.remove('sel'))
  document.querySelector('.row[data-i="' + i + '"]').classList.add('sel')
  const d = DATA[i]
  if (d.root) {
    const rows = [
      ['session', d.title ? d.title + (d.sessionActive ? ' — active' : d.sessionArchived ? ' — archived' : ' — inactive') : 'none found for the main checkout'],
      d.sessionAt ? ['last activity', fmt(d.sessionAt)] : null,
      ['branch', '<code>' + d.branch + '</code> — default branch'],
      ['worktree', '<code>' + d.dir + '</code> — main checkout, the project root'],
    ].filter(Boolean)
    insp.innerHTML = '<h2>' + (d.title ?? d.slug) + '</h2><table>' +
      rows.map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') + '</table>'
    return
  }
  if (d.loose) {
    const safe = d.containedIn && d.containedIn.length
    const refs = safe ? d.containedIn.slice(0, 3).map((c) => '<code>' + c + '</code>').join(', ')
      + (d.containedIn.length > 3 ? ' +' + (d.containedIn.length - 3) + ' more' : '') : ''
    const rows = [
      ['session', d.title ? d.title + (d.sessionArchived ? ' — archived' : '') : 'none found for this branch'],
      d.sessionAt ? ['last activity', fmt(d.sessionAt)] : null,
      ['branch', '<code>' + (d.remoteOnly ? 'origin/' : '') + d.branch + '</code>'
        + (d.remoteOnly ? ' <span class="dim2">— auto-pushed copy; the local ref is already gone</span>' : '')],
      ['worktree', 'none — already removed'],
      safe ? ['status', '<span class="ok">fully contained in ' + refs + '</span> — deleting orphans nothing '
        + '<button class="act" data-delbr="' + attr(d.branch) + '">delete branch</button>']
        : ['status', '<span class="warn">has commits reachable from no other ref — not safe to delete</span>'],
    ].filter(Boolean)
    insp.innerHTML = '<h2>' + (d.title ?? d.branch) + '</h2><table>' +
      rows.map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') + '</table>'
    return
  }
  const vs = d.parent === d.mainBranch ? d.mainBranch : 'parent (' + d.parent + ')'
  const clash = (d.portClash || []).map((u) =>
    '<br><span class="warn">:' + u.port + ' is also ' + u.label + ':' + u.branch + '</span>').join('')
  // A derived port is nobody's reservation — it is just what this repo's own
  // formula happens to produce, which is how two repos end up on one port.
  const held = d.portAllocated ? ' <span class="dim2">reserved</span>'
    : ' <span class="dim2">(derived, not reserved — ' + attr('wt-tree --alloc-port') + ')</span>'
  // A worktree can hold more than one (a stack and a bridge admin UI, say).
  const extras = (d.ports || []).slice(1).map((p) =>
    '<br>:' + p.port + (p.name ? ' <span class="dim2">' + attr(p.name) + '</span>' : '')).join('')
  const rows = [
    ['session', d.title ? d.title + (d.sessionActive ? ' — active' : d.sessionArchived ? ' — archived' : ' — inactive') : '<span class="warn">none found for this worktree</span>'],
    d.claim ? ['claimed by', 'session <code>' + attr(d.claim.sessionId) + '</code>' + (d.claimantLive
      ? (d.claimantAstray ? ' — <span class="warn">live but standing outside this worktree (resume-fork? it may return)</span>' : ' — live, resident')
      : ' — not running')] : null,
    d.sessionAt ? ['last activity', fmt(d.sessionAt)] : null,
    ['branch', '<code>' + (d.branch ?? '(detached)') + '</code>'],
    ['worktree', '<code>' + d.dir + '</code>'],
    d.dirty > 0 ? ['tree', (d.sessionActive || d.claimantLive
      ? '<span class="dim2">' + d.dirty + ' modified tracked file(s) — its session’s work in progress</span>'
      : '<span class="warn">' + d.dirty + ' modified tracked file(s), no live session to own them</span>')] : null,
    ['parent', '<code>' + d.parent + '</code> — ' + (d.mark === '●' ? 'recorded in wt-parent.json'
      : d.mark === '~' ? (d.state === 'merged' ? 'inferred from reflog — record cleaned up on finish' : '<span class="warn">inferred from reflog (no wt-parent.json)</span>')
      : '<span class="warn">unknown (no record, no reflog hint)</span>')],
    d.counts ? ['vs ' + vs, '<span class="ok">+' + d.counts.ahead + '</span> / <span class="bad">−' + d.counts.behind + '</span>' + (d.stale ? ' <span class="warn">— stale: no own commits, behind main</span>' : '')] : null,
    d.db ? ['db seed', d.db] : null,
    d.adoptedAt ? ['adopted', d.adoptedAt + (d.adoptedFrom ? ' at <code>' + d.adoptedFrom.slice(0, 7) + '</code>' : '')] : null,
    d.up ? ['server', '<a href="http://localhost:' + d.port + '" target="_blank" rel="noopener">http://localhost:' + d.port + '</a> — up'
      + (d.ports[0] && d.ports[0].name ? ' <span class="dim2">' + attr(d.ports[0].name) + '</span>' : '') + held + extras + clash]
      : (d.port ? ['server', 'down (:' + d.port + (d.ports[0] && d.ports[0].name ? ' ' + attr(d.ports[0].name) : '') + ')'
        + held + extras + clash] : null),
    d.unreachable ? ['warning', '<span class="warn">unreachable: parent record forms a cycle — fix its wt-parent.json</span>'] : null,
    d.state === 'merged' ? ['finished', '<span class="ok">merged — every commit on this branch is in the parent</span>; '
      + (d.sessionActive || d.claimantLive
        ? 'run <code>/finish-worktree</code> in that session — it cleans up branch (local + auto-pushed remote), worktree and session in one flow. Manual backstop: '
        : 'its session is gone — clean up manually: ')
      + cmd('git -C ' + d.mainDir + ' worktree unlock "' + d.dir + '" ; git -C ' + d.mainDir + ' worktree remove "' + d.dir + '" ; git -C ' + d.mainDir + ' push origin --delete ' + d.branch + ' ; git -C ' + d.mainDir + ' branch ' + (d.parent === d.mainBranch ? '-d' : '-D') + ' ' + d.branch)
      + ' <span class="dim2">(remote copy before the local ref — a synced upstream redirects -d’s check; skip the push-delete while ' + d.mainBranch + ' is unpushed (the copy is the only off-machine backup — it shows here as a remote-only loose row)'
      + (d.parent === d.mainBranch ? '' : '; -D because it landed in <code>' + d.parent + '</code>, which -d can’t measure from the main checkout') + ')</span>'] : null,
    d.state === 'norecord' && d.branch ? ['fix', cmd(ADOPT.replace('{parent}', d.parent)) + ' in this worktree records the lineage'] : null,
    d.state === 'leftover' ? ['fix', 'session archived but the worktree survived — '
      + cmd('git -C ' + d.mainDir + ' worktree unlock "' + d.dir + '" ; git -C ' + d.mainDir + ' worktree remove "' + d.dir + '"')
      + ' <button class="act" data-rm="' + d.dir + '">remove worktree</button>'
      + ' <span class="dim2">(plain remove — a refusal means untracked non-ignored files: inspect, never --force)</span>'
      + (d.branch ? ' <span class="warn">(branch <code>' + d.branch + '</code> still exists — check it merged first)</span>' : '')] : null,
  ].filter(Boolean)
  insp.innerHTML = '<h2>' + (d.title ?? d.slug) + '</h2><table>' +
    rows.map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') + '</table>'
}
document.querySelectorAll('.row[data-i]').forEach((el) =>
  el.addEventListener('click', () => show(el.dataset.i)))
const counts = { all: 0, ok: 0, attention: 0, active: 0, nosession: 0, noworktree: 0 }
document.querySelectorAll('.row[data-cat]').forEach((r) => {
  counts[r.dataset.cat]++; counts.all++; counts[r.dataset.ok === '1' ? 'ok' : 'attention']++
})
document.querySelectorAll('.tabs button').forEach((b) => {
  b.textContent += ' ' + counts[b.dataset.tab]
  b.addEventListener('click', () => setTab(b.dataset.tab))
})
function setTab(t) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t))
  let n = 0
  document.querySelectorAll('.row[data-cat]').forEach((r) => {
    const show = t === 'all' || (t === 'ok' ? r.dataset.ok === '1'
      : t === 'attention' ? r.dataset.ok === '0' : r.dataset.cat === t)
    r.style.display = show ? '' : 'none'
    if (show) n++
  })
  document.getElementById('none').style.display = n ? 'none' : ''
}
setTab('all')
</script>`
}

// ── mutations ────────────────────────────────────────────────────────────────
// One daemon can now reach every repo on disk, so a mutating POST must first
// prove its target is a project wt-tree actually discovered — not any path the
// browser cares to name. The x-wt-tree header requirement stays: it forces a
// CORS preflight cross-origin, which this server never grants, so a foreign
// page can't fire these blind.
function knownProject(root) {
  if (!root) return null
  const want = resolve(root)
  return discoverProjects().find((p) => resolve(p.root) === want) ?? null
}

// POST /remove {project, dir}: remove an archived-session leftover worktree.
// Every guard re-derives server-side — the browser is untrusted input:
//   - the project is one we discovered
//   - the dir is one of its linked worktrees, whose best session is archived
//   - no live claimant (the claim-guard's owner file vs the live registry —
//     an archived Desktop record can coexist with a live resume-fork)
//   - no modified tracked files
//   - every commit on its HEAD is reachable from some branch (nothing orphaned)
// Then stop its per-worktree server if one runs, clear the claim-guard's
// `git worktree lock` (a locked worktree refuses removal), and PLAIN
// `git worktree remove` — never --force. Gitignored files (data/, node_modules)
// don't block a plain remove; only non-ignored untracked files do, and those
// are exactly what a human should look at before they're destroyed, so a
// refusal is surfaced with the file list instead of forced past.
function removeLeftover(root, dir) {
  const project = knownProject(root)
  if (!project) return 'unknown project'
  const wt = collect(project).wts.find((w) => w.dir === dir)
  if (!wt) return 'not a linked worktree of this project'
  if (!wt.sessionArchived) return 'refused: its session is not archived'
  if (wt.claimantLive) return `refused: claimed by a live session (${wt.claim.sessionId})`
  const dirty = gitAt(dir, 'status', '--porcelain').split('\n').filter((l) => l && !l.startsWith('??'))
  if (dirty.length) return `refused: ${dirty.length} modified tracked file(s)`
  const orphans = gitAt(dir, 'log', '--format=%h', 'HEAD', '--not', '--branches')
  if (orphans) return `refused: HEAD has commits reachable from no branch (${orphans.split('\n').join(', ')})`
  const pf = serverPidfile(dir)
  if (pf) { try { process.kill(Number(readFileSync(pf, 'utf8').trim())) } catch { /* already dead */ } }
  try { gitIn(project.root)('worktree', 'unlock', dir) } catch { /* not locked */ }
  try { gitIn(project.root)('worktree', 'remove', dir) } catch {
    const stray = gitAt(dir, 'status', '--porcelain').split('\n')
      .filter((l) => l.startsWith('??')).map((l) => l.slice(3))
    return `refused: ${stray.length} untracked non-ignored file(s) — inspect before removal: `
      + stray.slice(0, 5).join(', ') + (stray.length > 5 ? ', …' : '')
  }
  collectCache.delete(project.root)
  return null
}

// POST /delete-branch {project, branch}: delete a loose claude/* branch ref.
// Guards re-derive server-side: the branch must be in that project's current
// loose set (no worktree, not the parent of one) and fully contained in other
// refs, so deleting orphans nothing. Plain-deletes doctrine:
//   - Remote twin goes FIRST — a synced upstream redirects `-d`'s check to the
//     origin mirror (passing unmerged branches, refusing safe ones); with the
//     twin/upstream gone, `-d` measures this checkout's HEAD.
//   - Backup continuity: the twin is deleted only when origin/<mainBranch>
//     also holds the commits — otherwise it's the only off-machine backup
//     (push main first); a local row then keeps its twin (upstream unset) and
//     reappears remote-only, keeping the debt visible.
//   - Local delete tries `-d`; the fallback `-D` covers the two residuals a
//     containment-verified card can't express to `-d` (side-branch-only
//     containment, rebased/squashed merged-equivalents) — the non-empty
//     containedIn guard above is what makes that fallback safe.
function deleteRemoteBranch(root, branch) {
  // Needs the network; never let a dead one wedge the daemon.
  try {
    execFileSync('git', ['push', 'origin', '--delete', branch],
      { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 })
    return true
  } catch { return false }
}

function deleteLooseBranch(root, branch) {
  const project = knownProject(root)
  if (!project) return 'unknown project'
  const model = collect(project)
  const b = model.loose.find((l) => l.branch === branch)
  if (!b) return 'not a loose claude/* branch of this project'
  if (!b.containedIn.length) return 'refused: has commits reachable from no other ref'
  const ref = b.remoteOnly ? `origin/${branch}` : branch
  let originHasIt = false
  try {
    gitIn(project.root)('merge-base', '--is-ancestor', ref, `refs/remotes/origin/${model.mainBranch}`)
    originHasIt = true
  } catch { /* no origin/<main>, or it doesn't contain the commits */ }
  if (b.remoteOnly && !originHasIt)
    return `refused: origin/${branch} is the only origin ref holding these commits — push ${model.mainBranch} first`
  let hasTwin = b.remoteOnly
  if (!hasTwin) {
    try { gitIn(project.root)('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`); hasTwin = true }
    catch { /* never pushed */ }
  }
  let remoteGone = true
  if (hasTwin) {
    remoteGone = originHasIt ? deleteRemoteBranch(project.root, branch) : false
    if (!remoteGone && !b.remoteOnly) {
      try { gitIn(project.root)('branch', '--unset-upstream', branch) } catch { /* no upstream */ }
    }
  }
  if (!b.remoteOnly) {
    try { gitIn(project.root)('branch', '-d', branch) }
    catch { gitIn(project.root)('branch', '-D', branch) }
  }
  collectCache.delete(project.root)
  if (b.remoteOnly && !remoteGone) return `could not delete origin/${branch} (offline, or no permission)`
  return null
}

// POST /hide {hide}: drop a project from the view. Touches only our own config
// — never the repo — so the guard is just that we know the project.
function hideProject(root) {
  const project = knownProject(root)
  if (!project) return 'unknown project'
  const cfg = loadConfig()
  const hidden = [...new Set([...cfg.hidden, project.root])]
  saveConfig({ hidden, extra: cfg.extra.filter((e) => resolve(e) !== resolve(project.root)) })
  return null
}

// ── CLI ──────────────────────────────────────────────────────────────────────
// useCwd is for the CLI, where "the project I'm standing in" is the obvious
// default. The daemon has no meaningful cwd (launchd starts it at /), so it
// falls through to the most recently active project instead.
function pickProject(sel, useCwd = true) {
  const projects = discoverProjects()
  if (!projects.length) return null
  if (sel) {
    const want = resolve(untilde(sel))
    return projects.find((p) => resolve(p.root) === want)
      ?? projects.find((p) => p.label === sel)
      ?? projects.find((p) => p.label.includes(sel) || p.root.includes(sel))
      ?? null
  }
  // No selection: the project cwd sits in (main checkout or any worktree),
  // else the most recently active one.
  if (!useCwd) return projects[0]
  try {
    const common = gitAt(process.cwd(), 'rev-parse', '--path-format=absolute', '--git-common-dir')
    const hit = projects.find((p) => p.common === common)
    if (hit) return hit
  } catch { /* not in a repo */ }
  return projects[0]
}

function stopServe() {
  if (!existsSync(PIDFILE)) { console.log(`wt-tree --serve is not running (no ${PIDFILE})`); return }
  const pid = Number(readFileSync(PIDFILE, 'utf8').trim())
  try {
    process.kill(pid)
    console.log(`wt-tree --serve stopped (pid ${pid})`)
  } catch (e) {
    console.log(e.code === 'ESRCH' ? `wt-tree --serve not running (stale pid ${pid})` : String(e?.message ?? e))
  }
  try { unlinkSync(PIDFILE) } catch { /* already gone */ }
}

// The repo's default branch: origin/HEAD if the remote says, else main, else
// master. Used by --adopt as the "already forked from it" case and as the
// second root of the orphan check.
function defaultBranch(dir) {
  try { return gitAt(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD').replace(/^origin\//, '') } catch { /* no origin/HEAD */ }
  for (const b of ['main', 'master']) {
    try { gitAt(dir, 'rev-parse', '--verify', '-q', `refs/heads/${b}`); return b } catch { /* absent */ }
  }
  return 'main'
}

// `--adopt <parent> [--db <v>]`: make this worktree a child of <parent>. Task
// chips always fork from the default branch, so a session continuing side-
// branch work runs this as its first act. Ported from darksided's
// scripts/worktree.sh `adopt`, minus the db seeding — that is repo-specific and
// lives behind the adopt-seed hook below.
//
//   1. guards: linked worktree only; a real branch that isn't the default one;
//      <parent> is a local or origin branch other than this one.
//   2. reset (parent ≠ default only): every commit on HEAD must already be
//      reachable from the default branch or from <parent> — reachability, not a
//      freshness heuristic — so `reset --hard <parent>` can never orphan work.
//      A fresh chip (HEAD = a default-branch commit) passes; a branch with its
//      own commits refuses and lists them. Re-running is safe: HEAD ⊆ parent ⇒
//      the reset is a no-op. Parent = default ⇒ record only.
//   3. record: <gitdir>/wt-parent.json — untracked, dies with the worktree, and
//      the first place wt-tree, finish-worktree and watch-main.sh look. Schema:
//        { parent, branch, adoptedFrom: <parent sha>, adoptedAt: <ISO UTC>,
//          dbSource?: <only when the seed hook ran> }
//      Written before the hook, so lineage lands even if seeding fails.
//   4. seed hook (opt-in): an executable at <repo>/.claude/wt-hooks/adopt-seed,
//      run after the reset with env WT_PARENT, WT_PARENT_REF, WT_PARENT_DIR
//      (the parent branch's worktree, empty if none), WT_DEFAULT_BRANCH, WT_DB
//      (the --db value, empty if absent), WT_RESULT (a file path) and args
//      `<parent> [--db <v>]`. Absent ⇒ skipped silently. Its output streams
//      through; writing `dbSource: <v>` to $WT_RESULT sets the record's
//      dbSource (else --db's value). Non-zero exit ⇒ adopt exits non-zero,
//      record already written.
function adopt(parent, db) {
  const dir = process.cwd()
  const refuse = (msg) => { console.error(`refused: ${msg}`); process.exitCode = 1 }
  let gitDir, top, branch
  try {
    gitDir = gitAt(dir, 'rev-parse', '--absolute-git-dir')
    top = gitAt(dir, 'rev-parse', '--show-toplevel')
    branch = gitAt(dir, 'rev-parse', '--abbrev-ref', 'HEAD')
  } catch { return refuse('not inside a git worktree') }
  if (!/\/worktrees\//.test(gitDir)) return refuse('this is the main checkout, not a linked worktree')
  const dflt = defaultBranch(top)
  if (branch === 'HEAD') return refuse('detached HEAD — adopt needs a branch')
  if (branch === dflt) return refuse(`on '${branch}' — adopt runs on a worktree branch, not the default branch`)
  if (parent === branch) return refuse(`'${branch}' cannot be its own parent`)
  let pref
  for (const r of [`refs/heads/${parent}`, `refs/remotes/origin/${parent}`]) {
    try { gitAt(top, 'rev-parse', '--verify', '-q', r); pref = r; break } catch { /* try next */ }
  }
  if (!pref) return refuse(`no such branch: ${parent} (local or origin)`)
  const psha = gitAt(top, 'rev-parse', pref)

  if (parent !== dflt) {
    const dirty = gitAt(top, 'status', '--porcelain').split('\n').filter((l) => l && !l.startsWith('??'))
    if (dirty.length) return refuse('tracked changes present — commit or stash before adopt (reset --hard would lose them)')
    const orphans = gitAt(top, 'log', '--oneline', 'HEAD', '--not', dflt, pref).split('\n').filter(Boolean)
    if (orphans.length) {
      console.error(orphans.map((l) => `     ${l}`).join('\n'))
      return refuse(`${orphans.length} commit(s) on '${branch}' reachable from neither ${dflt} nor '${parent}' — reset would orphan them`)
    }
    console.log(`resetting '${branch}' onto ${pref}`)
    gitAt(top, 'reset', '--hard', pref)
  } else {
    console.log(`parent is ${dflt} — branch already forked from it, no reset`)
  }

  const file = join(gitDir, 'wt-parent.json')
  const rec = { parent, branch, adoptedFrom: psha, adoptedAt: new Date().toISOString() }
  writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`)
  console.log(`lineage recorded: ${file} (finish-worktree merges back into '${parent}')`)

  const hook = join(top, '.claude', 'wt-hooks', 'adopt-seed')
  if (existsSync(hook)) {
    const pdir = gitAt(top, 'worktree', 'list', '--porcelain').split('\n\n')
      .map((blk) => blk.split('\n'))
      .find((ls) => ls.includes(`branch refs/heads/${parent}`))?.[0]?.replace(/^worktree /, '') ?? ''
    const result = join(gitDir, 'wt-adopt-seed.result')
    try { unlinkSync(result) } catch { /* none */ }
    const env = { ...process.env, WT_PARENT: parent, WT_PARENT_REF: pref, WT_PARENT_DIR: pdir, WT_DEFAULT_BRANCH: dflt, WT_DB: db ?? '', WT_RESULT: result }
    const hargs = db ? [parent, '--db', db] : [parent]
    console.log(`seed hook: .claude/wt-hooks/adopt-seed ${hargs.join(' ')}`)
    const r = spawnSync(hook, hargs, { cwd: top, env, stdio: 'inherit' })
    if (r.error) return refuse(`seed hook failed to run: ${r.error.message}`)
    let src = db
    try { src = readFileSync(result, 'utf8').match(/^dbSource:\s*(\S+)/m)?.[1] ?? src; unlinkSync(result) } catch { /* hook wrote none */ }
    if (r.status !== 0) return refuse(`seed hook exited ${r.status} — lineage is recorded, seeding is not`)
    if (src) { rec.dbSource = src; writeFileSync(file, `${JSON.stringify(rec, null, 2)}\n`) }
  }
  console.log('   tree: wt-tree')
}

// `--alloc-port [branch]` / `--release-port [branch]`, run from inside the
// worktree: this is the entry point a repo's own worktree script calls in place
// of deriving a port itself. Prints the port and nothing else, so it drops
// straight into PORT="$(wt-tree --alloc-port)".
function portCommand(mode, branchArg, nameArg, bandArg) {
  let repo, branch, dir, band
  try {
    repo = gitAt(process.cwd(), 'rev-parse', '--path-format=absolute', '--git-common-dir')
    dir = gitAt(process.cwd(), 'rev-parse', '--show-toplevel')
    branch = branchArg ?? gitAt(process.cwd(), 'rev-parse', '--abbrev-ref', 'HEAD')
  } catch { console.error('not inside a git repo'); process.exitCode = 1; return }
  if (!branch || branch === 'HEAD') { console.error('detached HEAD — pass a branch name'); process.exitCode = 1; return }
  const name = nameArg ?? DEFAULT_NAME
  if (mode === 'release') {
    const freed = releasePort(repo, branch, name)
    console.error(freed ? `released :${freed} (${branch}, ${name})` : `no ${name} assignment for ${branch}`)
    return
  }
  try { band = parseBand(bandArg) } catch (e) { console.error(String(e.message)); process.exitCode = 1; return }
  console.log(allocPort(repo, branch, name, dir, band))
}

const args = process.argv.slice(2)
const flag = (name) => args.includes(name)
// A bare flag whose next token is another flag has no value (`--alloc-port`
// alone means "this worktree's branch").
const val = (name) => {
  if (!args.includes(name)) return undefined
  const v = args[args.indexOf(name) + 1]
  return v && !v.startsWith('--') ? v : undefined
}

if (flag('--help') || flag('-h')) {
  // The header block only — everything down to the first line that isn't a
  // comment. (Filtering the whole file for `//` prints every comment in it.)
  const lines = []
  for (const l of readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(1)) {
    if (!l.startsWith('//')) break
    if (!/^\/\/ ?[─]+$/.test(l)) lines.push(l.replace(/^\/\/ ?/, ''))
  }
  console.log(lines.join('\n'))
} else if (flag('--stop')) {
  stopServe()
} else if (flag('--adopt')) {
  const parent = val('--adopt')
  if (!parent) { console.error('usage: wt-tree --adopt <parent-branch> [--db <value>]'); process.exitCode = 1 }
  else adopt(parent, val('--db'))
} else if (flag('--register') || flag('--forget') || flag('--unhide')) {
  const cfg = loadConfig()
  if (flag('--unhide') && !val('--unhide')) {
    console.log(cfg.hidden.length ? cfg.hidden.join('\n') : 'nothing hidden')
  } else if (flag('--unhide')) {
    const target = resolve(untilde(val('--unhide')))
    saveConfig({ hidden: cfg.hidden.filter((h) => resolve(h) !== target) })
    console.log(`unhidden ${target}`)
  } else if (flag('--forget')) {
    const target = resolve(untilde(val('--forget') ?? process.cwd()))
    saveConfig({ hidden: [...new Set([...cfg.hidden, target])], extra: cfg.extra.filter((e) => resolve(e) !== target) })
    console.log(`hidden ${target} — undo with: wt-tree --unhide ${target}`)
  } else {
    const target = resolve(untilde(val('--register') ?? process.cwd()))
    let root
    try { root = gitAt(target, 'rev-parse', '--show-toplevel') }
    catch { console.error(`not a git repo: ${target}`); process.exitCode = 1; root = null }
    if (root) {
      saveConfig({ extra: [...new Set([...cfg.extra, root])], hidden: cfg.hidden.filter((h) => resolve(h) !== resolve(root)) })
      console.log(`registered ${root}`)
    }
  }
} else if (flag('--alloc-port') || flag('--release-port')) {
  portCommand(flag('--release-port') ? 'release' : 'alloc',
    val('--alloc-port') ?? val('--release-port'), val('--name'), val('--band'))
} else if (flag('--ports')) {
  const live = readPorts().filter(liveAssignment)
  if (!live.length) console.log('no ports assigned')
  for (const a of live.sort((x, y) => x.port - y.port)) {
    console.log(`${a.port}  ${basename(dirname(a.repo)).padEnd(14)} ${nameOf(a).padEnd(8)} ${(a.band ?? DEFAULT_BAND).padEnd(11)} ${a.branch}`)
  }
} else if (flag('--list')) {
  for (const p of navSummary()) {
    const when = p.lastAt ? new Date(p.lastAt).toISOString().slice(0, 16).replace('T', ' ') : '        —      '
    console.log(`${when}  ${String(p.linked).padStart(2)} wt  ${p.label.padEnd(24)} ${p.root}${p.error ? `  ⚠ ${p.error}` : ''}`)
  }
} else if (flag('--serve')) {
  const port = Number(val('--port')) || Number(process.env.WT_TREE_PORT) || loadConfig().port
  mkdirSync(STATE_DIR, { recursive: true })
  writeFileSync(PIDFILE, String(process.pid))
  process.on('exit', () => { try { unlinkSync(PIDFILE) } catch { /* already gone */ } })
  createServer((req, res) => {
    try {
      if (req.method === 'POST' && ['/remove', '/delete-branch', '/hide'].includes(req.url)) {
        if (req.headers['x-wt-tree'] !== '1') { res.writeHead(403); res.end(); return }
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
          let err
          try {
            const j = JSON.parse(body)
            err = req.url === '/remove' ? removeLeftover(j.project, j.dir)
              : req.url === '/delete-branch' ? deleteLooseBranch(j.project, j.branch)
              : hideProject(j.hide)
          } catch (e) { err = String(e?.message ?? e) }
          res.writeHead(err ? 409 : 200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err ?? null }))
        })
        return
      }
      // Render BEFORE writeHead — a collect() failure after a 200 header would
      // hit the catch below and die on ERR_HTTP_HEADERS_SENT.
      const url = new URL(req.url, 'http://localhost')
      const projects = navSummary()
      // A stale bookmark (project hidden, repo moved) falls back to the default
      // rather than reporting the whole machine empty.
      const sel = url.searchParams.get('project') ?? undefined
      const project = pickProject(sel, false) ?? (sel ? pickProject(undefined, false) : null)
      let page
      if (!project) page = '<!doctype html><meta charset="utf-8"><title>wt-tree</title><p style="font:14px system-ui;padding:24px">No projects found. Register one with <code>wt-tree --register &lt;path&gt;</code>.'
      else {
        try { page = renderHtml(collectCached(project), projects) }
        catch (e) {
          // One broken repo must not blank the page — say so and keep the nav.
          page = `<!doctype html><meta charset="utf-8"><title>wt-tree</title><p style="font:14px system-ui;padding:24px">`
            + `<b>${esc(project.label)}</b> could not be read: <code>${esc(String(e?.message ?? e).split('\n')[0])}</code><br>`
            + projects.filter((n) => n.root !== project.root)
              .map((n) => `<a href="/?project=${encodeURIComponent(n.root)}">${esc(n.label)}</a>`).join(' · ')
        }
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(e?.stack ?? e))
    }
  // Loopback only: this daemon runs unattended and can mutate git in any
  // discovered repo — it has no business being reachable off the machine.
  }).listen(port, '127.0.0.1', () => console.log(`wt-tree → http://localhost:${port}  (refresh re-reads git; ctrl-c or 'wt-tree --stop' to stop)`))
} else if (flag('--json')) {
  if (flag('--all')) {
    const out = []
    for (const p of discoverProjects()) {
      try { out.push(jsonModel(collect(p))) }
      catch (e) { out.push({ project: p.root, label: p.label, error: String(e?.message ?? e).split('\n')[0] }) }
    }
    console.log(JSON.stringify(out, null, 2))
  } else {
    const project = pickProject(val('--project'))
    if (!project) { console.error('no projects found — register one with: wt-tree --register <path>'); process.exitCode = 1 }
    else console.log(JSON.stringify(jsonModel(collect(project)), null, 2))
  }
} else if (flag('--all')) {
  const out = []
  for (const p of discoverProjects()) {
    try { out.push(renderText(collect(p)).split('\n\nparent link:')[0]) }
    catch (e) { out.push(`${p.label}: ⚠ ${String(e?.message ?? e).split('\n')[0]}`) }
  }
  console.log(out.join('\n\n'))
} else {
  const project = pickProject(val('--project'))
  if (!project) { console.error('no projects found — register one with: wt-tree --register <path>'); process.exitCode = 1 }
  else console.log(renderText(collect(project)))
}

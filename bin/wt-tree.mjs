#!/usr/bin/env node
// ─────────────────────────────────────────────────────────────────────────────
// PROVENANCE: verbatim copy of darksided's scripts/wt-tree.mjs (npm run wt:tree)
// as of 2026-07-26. It is still SINGLE-REPO: ROOT is the repo this file lives
// in, so as-is it renders wt-tree's own (empty) worktree list. Generalizing it
// to every local project — and running it as one always-on LaunchAgent — is the
// task; the spec is docs/handoff.md. Nothing outside bin/ is built yet, and
// darksided keeps its copy until this one replaces it.
// ─────────────────────────────────────────────────────────────────────────────
//
// Worktree lineage tree: main at the root, every linked worktree nested under
// its parent branch. Parent resolution per worktree, in order:
//   ● data/wt-parent.json  — recorded by `worktree.sh adopt`
//   ~ branch reflog        — "reset: moving to <branch>" (a chip's guarded
//                            reset) or the creation entry "Created from <ref>"
//   ? neither              — shown under main with an unknown marker
// Also shows ahead/behind vs the resolved parent, the branch-derived port, and
// whether the worktree's server is up (data/wt.pid). A side-branch child whose
// commits are all contained in its parent is "merged" (wt:finish wiped data/
// including the record — teardown, not a mis-route hazard), and loose claude/*
// branch refs with no worktree (the post-archive leftover) are listed under
// main with a guarded delete. No deps — safe to run before npm ci. Invoked as
// `npm run wt:tree`.
//
// `--serve [--port N]` renders the same model as a web page on :10450 (clear
// of main's 8787 and the 10501–11000 worktree band), re-collected on every
// request — refresh the browser to update. No SSE, no build step. Its pid
// lives at data/wt-tree.pid (ROOT-anchored, not per-worktree); `--stop` reads
// it and kills the process — the counterpart to ctrl-c for a backgrounded run.
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync, existsSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createServer } from 'node:http'

// Anchor git to the repo this script lives in — the server may be launched
// from any cwd (e.g. nohup'd from / so it doesn't hold a worktree dir open).
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', cwd: ROOT }).trimEnd()

const stripRef = (t) => t.replace(/^refs\/(heads|remotes\/origin)\//, '').replace(/^origin\//, '')
const isRevExpr = (t) => /^[0-9a-f]{7,40}$/.test(t) || t === 'HEAD' || t.includes('~') || t.includes('^')

function recordedParent(dir) {
  const p = join(dir, 'data', 'wt-parent.json')
  if (!existsSync(p)) return null
  try {
    const j = JSON.parse(readFileSync(p, 'utf8'))
    return j.parent ? { parent: j.parent, mark: '●', db: j.dbSource, adoptedAt: j.adoptedAt, adoptedFrom: j.adoptedFrom } : null
  } catch { return null }
}

// Live Claude sessions: ~/.claude/sessions/<pid>.json registers each running
// CLI/Desktop session with its cwd. Entry present + pid alive = active.
function activeSessionDirs() {
  const active = new Set()
  const root = join(homedir(), '.claude', 'sessions')
  let files; try { files = readdirSync(root) } catch { return active }
  for (const f of files) {
    if (!f.endsWith('.json')) continue
    try {
      const j = JSON.parse(readFileSync(join(root, f), 'utf8'))
      if (!j.cwd || !j.pid) continue
      process.kill(j.pid, 0)
      active.add(j.cwd)
    } catch { /* dead pid or partial write */ }
  }
  return active
}

function reflogParent(branch) {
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

function aheadBehind(parent, branch) {
  for (const ref of [parent, `origin/${parent}`]) {
    try {
      const [behind, ahead] = git('rev-list', '--left-right', '--count', `${ref}...${branch}`)
        .split('\t').map(Number)
      return { ahead, behind }
    } catch { /* parent ref may only exist in one namespace */ }
  }
  return null
}

const branchPort = (branch) => {
  const sum = Number(execFileSync('sh', ['-c', 'printf %s "$0" | cksum', branch], { encoding: 'utf8' }).split(' ')[0])
  return 10500 + (sum % 500) + 1
}

function serverUp(dir) {
  const pf = join(dir, 'data', 'wt.pid')
  if (!existsSync(pf)) return false
  try { process.kill(Number(readFileSync(pf, 'utf8').trim()), 0); return true } catch { return false }
}

// No modified tracked files (untracked data/ is throwaway by design).
function cleanTracked(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
      .split('\n').filter((l) => l && !l.startsWith('??')).length === 0
  } catch { return false }
}

// Refs (other than the branch itself and its own remote twin) whose history
// contains the branch tip — non-empty means deleting the ref orphans nothing.
function containedIn(branch) {
  const out = []
  for (const extra of [[], ['-r']]) {
    try {
      out.push(...git('branch', ...extra, '--contains', branch, '--format=%(refname:short)').split('\n'))
    } catch { /* unborn ref */ }
  }
  return out.filter((r) => r && r !== branch && r !== `origin/${branch}` && !r.endsWith('/HEAD'))
}

// Claude Desktop session titles, keyed by worktree path. Metadata lives in
// ~/Library/Application Support/Claude/claude-code-sessions/<id>/<id>/*.json
// (one file per session: title, worktreePath, lastActivityAt, isArchived).
// Per worktree (and per branch, for loose refs whose worktree is gone): the
// most recent unarchived session wins, archived as fallback.
function sessionTitles() {
  const byDir = new Map(), byBranch = new Map()
  const root = join(homedir(), 'Library', 'Application Support', 'Claude', 'claude-code-sessions')
  if (!existsSync(root)) return { byDir, byBranch }
  const dirs = (d) => { try { return readdirSync(d, { withFileTypes: true }) } catch { return [] } }
  for (const a of dirs(root)) {
    if (!a.isDirectory()) continue
    for (const b of dirs(join(root, a.name))) {
      if (!b.isDirectory()) continue
      for (const f of dirs(join(root, a.name, b.name))) {
        if (!f.isFile() || !f.name.endsWith('.json')) continue
        try {
          const j = JSON.parse(readFileSync(join(root, a.name, b.name, f.name), 'utf8'))
          if (!j.title) continue
          const cand = { title: j.title, at: j.lastActivityAt ?? 0, archived: !!j.isArchived }
          const put = (map, key) => {
            if (!key) return
            const cur = map.get(key)
            if (!cur || (cur.archived && !cand.archived)
              || (cur.archived === cand.archived && cand.at > cur.at)) map.set(key, cand)
          }
          put(byDir, j.worktreePath ?? j.cwd)
          put(byBranch, j.branch)
        } catch { /* partial write or foreign shape — skip */ }
      }
    }
  }
  return { byDir, byBranch }
}

function collect() {
  const entries = []
  let cur = null
  for (const line of git('worktree', 'list', '--porcelain').split('\n')) {
    if (line.startsWith('worktree ')) { cur = { dir: line.slice(9) }; entries.push(cur) }
    else if (line.startsWith('branch ')) cur.branch = line.slice(7).replace(/^refs\/heads\//, '')
    else if (line === 'detached') cur.branch = null
  }
  const main = entries[0]
  const mainBranch = main.branch ?? 'main'
  const wts = entries.slice(1)
  const { byDir: titles, byBranch: titlesByBranch } = sessionTitles()
  const active = activeSessionDirs()
  for (const wt of wts) {
    const s = titles.get(wt.dir)
    wt.title = s?.title
    wt.sessionAt = s?.at
    wt.sessionArchived = s?.archived
    wt.sessionActive = active.has(wt.dir)
    const rec = recordedParent(wt.dir)
    const r = rec ?? (wt.branch ? reflogParent(wt.branch) : null)
    wt.parent = r?.parent ?? mainBranch
    wt.mark = r?.mark ?? '?'
    wt.db = r?.db
    wt.adoptedAt = rec?.adoptedAt
    wt.adoptedFrom = rec?.adoptedFrom
    wt.counts = wt.branch ? aheadBehind(wt.parent, wt.branch) : null
    wt.up = wt.branch ? serverUp(wt.dir) : false
    wt.port = wt.branch ? branchPort(wt.branch) : null
    wt.stale = !!wt.counts && wt.counts.ahead === 0 && wt.counts.behind > 0
    // Row color state. Leftover first: an archived session whose worktree
    // survived (Desktop archive normally removes it — detached-HEAD worktrees
    // have escaped twice) is cleanup debt, not an inactive session. A recordless
    // side-branch child with NOTHING to route — every commit already in the
    // parent, tracked files clean — is a finished worktree (wt:finish deletes
    // data/ with the record in it), not a hazard: merged, safe to archive.
    // Amber only where a missing record actually mis-routes the merge. A
    // recordless main fork finishes into main anyway, so it just tracks
    // session liveness.
    const noRecordSideChild = !rec && wt.parent !== mainBranch
    wt.state = wt.sessionArchived ? 'leftover'
      : noRecordSideChild && wt.counts?.ahead === 0 && cleanTracked(wt.dir) ? 'merged'
      : noRecordSideChild ? 'norecord'
      : (wt.sessionActive ? 'normal' : 'inactive')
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
  // the dir, the branch ref stays). Listed under main so the ref can be
  // deleted from here once nothing would be orphaned.
  const parentKeys = new Set(byParent.keys())
  const loose = git('branch', '--list', 'claude/*', '--format=%(refname:short)')
    .split('\n')
    .filter((b) => b && !branches.has(b) && !parentKeys.has(b))
    .sort()
    .map((b) => {
      const s = titlesByBranch.get(b)
      return { loose: true, branch: b, title: s?.title, sessionAt: s?.at,
               sessionArchived: s?.archived, containedIn: containedIn(b), state: 'loose' }
    })
  const model = { main, mainBranch, wts, byParent, synthetic, loose }
  // A bad record (self-parent, cycle) leaves nodes unreachable from main —
  // surface them rather than silently dropping whole subtrees.
  const emitted = new Set()
  walk(model, (kind, node) => { if (kind === 'wt') emitted.add(node) })
  model.unreachable = wts.filter((w) => !emitted.has(w))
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
  const out = [`${model.mainBranch}  [${basename(model.main.dir)}]`]
  walk(model, (kind, node, _depth, trail) => {
    const prefix = trail.slice(0, -1).map((l) => (l ? '   ' : '│  ')).join('')
    const tee = trail.at(-1) ? '└─' : '├─'
    if (kind === 'syn') { out.push(`${prefix}${tee} ${node} (no worktree)`); return }
    if (kind === 'loose') {
      out.push(`${prefix}${tee} ${node.branch} (branch only${node.containedIn.length ? ' — merged, deletable' : ' — has unmerged commits'})`)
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
    out.push(`${prefix}${tee} ${bits.filter(Boolean).join('  ')}`)
  })
  for (const w of model.unreachable) {
    const self = w.parent === w.branch
    out.push(`⚠  ${w.branch}  [${basename(w.dir)}]  UNREACHABLE — parent "${w.parent}" ${self ? 'is itself' : 'forms a cycle'}; fix its data/wt-parent.json`)
  }
  out.push('\nparent link: ● recorded (data/wt-parent.json) · ~ inferred (reflog) · ? unknown → shown under main · ✓ merged = safe to archive')
  return out.join('\n')
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c])

function renderHtml(model) {
  const upCount = model.wts.filter((w) => w.up).length
  const nodes = []
  const rows = []
  // Filter tab: Desktop's own split — a session is in the sidebar (active)
  // or archived; no session metadata at all = sessionless.
  const catOf = (n) => n.sessionArchived ? 'archived' : n.title ? 'active' : 'sessionless'
  const rowFor = (node, depth, extra = '') => {
    const i = nodes.length
    nodes.push(node)
    rows.push(`<div class="row s-${node.state}" data-i="${i}" data-cat="${catOf(node)}" style="padding-left:${22 * (depth + 1)}px">${esc(node.title ?? (node.loose ? node.branch : basename(node.dir)))}${extra}</div>`)
  }
  walk(model, (kind, node, depth) => {
    if (kind === 'syn') {
      rows.push(`<div class="row syn" data-cat="sessionless" style="padding-left:${22 * (depth + 1)}px">${esc(node)} <span class="dim2">(no worktree)</span></div>`)
      return
    }
    if (kind === 'loose') { rowFor(node, depth, ' <span class="dim2">(branch only)</span>'); return }
    rowFor(node, depth)
  })
  for (const w of model.unreachable) rowFor(w, 0, ' <span class="dim2">(unreachable — cyclic record)</span>')
  const data = nodes.map((n) => ({
    title: n.title ?? null, dir: n.dir ?? null, slug: n.dir ? basename(n.dir) : n.branch, branch: n.branch,
    parent: n.parent ?? null, mark: n.mark ?? null, db: n.db ?? null, counts: n.counts ?? null,
    up: n.up ?? false, port: n.port ?? null, stale: n.stale ?? false, state: n.state,
    loose: n.loose ?? false, containedIn: n.containedIn ?? null,
    adoptedAt: n.adoptedAt ?? null, adoptedFrom: n.adoptedFrom ?? null,
    sessionAt: n.sessionAt ?? null, sessionArchived: n.sessionArchived ?? null,
    sessionActive: n.sessionActive ?? false, unreachable: model.unreachable.includes(n),
    mainBranch: model.mainBranch, mainDir: model.main.dir,
  }))
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>darksided worktrees</title>
<style>
  :root { color-scheme: light dark; --fg:#1a1a18; --muted:#8f8e85; --border:#e3e1d9; --card:#fff; --bg:#f5f4ef;
          --ok:#3b6d11; --bad:#a32d2d; --warn:#ba7517; --accent:#185fa5; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e8e6df; --muted:#77766f; --border:#3a3a37; --card:#232320; --bg:#191917;
            --ok:#97c459; --bad:#f09595; --warn:#fac775; --accent:#85b7eb; }
  }
  body { margin:0; padding:24px; background:var(--bg); color:var(--fg); font: 14px/2 system-ui, sans-serif; }
  .card { max-width: 720px; margin: 0 auto; background: var(--card); border: 0.5px solid var(--border); border-radius: 12px; padding: 16px 20px; }
  h1 { font-size: 16px; font-weight: 500; margin: 0; display:inline; }
  .sub { color: var(--muted); font-size: 12px; margin-left: 10px; }
  .root { margin-top:6px; font-family: ui-monospace, Menlo, monospace; font-size:13px; }
  .tabs { display:flex; gap:4px; margin:10px 0 4px; }
  .tabs button { font: 12px system-ui, sans-serif; color:var(--muted); background:none; border:0.5px solid transparent; border-radius:8px; padding:2px 10px; cursor:pointer; }
  .tabs button.on { color:var(--fg); border-color:var(--border); background:var(--bg); }
  #none { color:var(--muted); font-size:12px; padding-left:22px; }
  .row { border-left: 0.5px solid var(--border); margin-left:6px; cursor: pointer; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .row:hover { color: var(--accent); }
  .row.sel { color: var(--accent); }
  .row.syn { cursor: default; color: var(--muted); font-family: ui-monospace, Menlo, monospace; font-size:13px; }
  .s-inactive { color: var(--muted); }
  .s-norecord { color: var(--warn); }
  .s-merged { color: var(--ok); }
  .s-loose { color: var(--muted); font-family: ui-monospace, Menlo, monospace; font-size:13px; }
  .s-leftover { color: var(--muted); text-decoration: line-through; }
  .dim2 { color:var(--muted); font-size:12px; }
  .legend { margin-top:12px; padding-top:10px; border-top:0.5px solid var(--border); font-size:12px; color:var(--muted); }
  .legend b { font-weight:400; } .legend .k-normal { color:var(--fg); } .legend .k-inactive { color:var(--muted); } .legend .k-norecord { color:var(--warn); } .legend .k-merged { color:var(--ok); } .legend .k-leftover { color:var(--muted); text-decoration:line-through; }
  #insp { max-width: 720px; margin: 12px auto 0; background: var(--card); border: 0.5px solid var(--border); border-radius: 12px; padding: 14px 20px; font-size: 13px; }
  #insp .empty { color: var(--muted); }
  #insp h2 { font-size: 14px; font-weight: 500; margin: 0 0 6px; }
  #insp table { border-collapse: collapse; width: 100%; }
  #insp td { padding: 3px 0; vertical-align: top; }
  #insp td:first-child { color: var(--muted); width: 130px; }
  #insp code { font-family: ui-monospace, Menlo, monospace; font-size: 12px; }
  #insp a { color: var(--accent); }
  #insp .warn { color: var(--warn); }
  #insp .ok { color: var(--ok); } #insp .bad { color: var(--bad); }
  #insp button.act { font: 11px system-ui, sans-serif; color: var(--muted); background: none; border: 0.5px solid var(--border); border-radius: 8px; padding: 1px 8px; cursor: pointer; margin-left: 2px; }
  #insp button.act:hover { color: var(--fg); border-color: var(--muted); }
  #insp button.act[data-rm] { color: var(--bad); }
</style>
<div class="card">
  <h1>darksided worktrees</h1><span class="sub">${model.wts.length} linked · ${upCount} server${upCount === 1 ? '' : 's'} up · refresh to update</span>
  <div class="tabs">
    <button data-tab="active">Active</button>
    <button data-tab="archived">Archived</button>
    <button data-tab="sessionless">Sessionless</button>
  </div>
  <div class="root">${esc(model.mainBranch)} <span class="dim2">[${esc(basename(model.main.dir))}] deploy-staged</span></div>
  ${rows.join('\n')}
  <div id="none" style="display:none">none</div>
  <div class="legend"><b class="k-normal">normal</b> · <b class="k-inactive">inactive claude session</b> · <b class="k-merged">merged into parent — safe to archive</b> · <b class="k-norecord">side-branch child missing wt-parent.json</b> · <b class="k-leftover">archived, worktree left behind</b> — click a row for details</div>
</div>
<div id="insp"><span class="empty">click a session for details</span></div>
<script>
const DATA = ${JSON.stringify(data).replace(/</g, '\\u003c')}
const insp = document.getElementById('insp')
const fmt = (ms) => ms ? new Date(ms).toLocaleString() : null
const attr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
const cmd = (c) => '<code>' + attr(c) + '</code> <button class="act" data-copy="' + attr(c) + '">copy</button>'
insp.addEventListener('click', async (e) => {
  const b = e.target
  if (b.dataset.copy) {
    await navigator.clipboard.writeText(b.dataset.copy)
    b.textContent = 'copied'
    setTimeout(() => { b.textContent = 'copy' }, 1500)
  } else if (b.dataset.rm) {
    b.textContent = 'removing…'; b.disabled = true
    const r = await fetch('/remove', { method: 'POST', headers: { 'x-wt-tree': '1' }, body: JSON.stringify({ dir: b.dataset.rm }) })
    const j = await r.json()
    if (j.error) { b.textContent = 'remove worktree'; b.disabled = false; b.insertAdjacentHTML('afterend', ' <span class="warn">' + attr(j.error) + '</span>') }
    else location.reload()
  } else if (b.dataset.delbr) {
    b.textContent = 'deleting…'; b.disabled = true
    const r = await fetch('/delete-branch', { method: 'POST', headers: { 'x-wt-tree': '1' }, body: JSON.stringify({ branch: b.dataset.delbr }) })
    const j = await r.json()
    if (j.error) { b.textContent = 'delete branch'; b.disabled = false; b.insertAdjacentHTML('afterend', ' <span class="warn">' + attr(j.error) + '</span>') }
    else location.reload()
  }
})
function show(i) {
  document.querySelectorAll('.row.sel').forEach((el) => el.classList.remove('sel'))
  document.querySelector('.row[data-i="' + i + '"]').classList.add('sel')
  const d = DATA[i]
  if (d.loose) {
    const safe = d.containedIn && d.containedIn.length
    const refs = safe ? d.containedIn.slice(0, 3).map((c) => '<code>' + c + '</code>').join(', ')
      + (d.containedIn.length > 3 ? ' +' + (d.containedIn.length - 3) + ' more' : '') : ''
    const rows = [
      ['session', d.title ? d.title + (d.sessionArchived ? ' — archived' : '') : 'none found for this branch'],
      d.sessionAt ? ['last activity', fmt(d.sessionAt)] : null,
      ['branch', '<code>' + d.branch + '</code>'],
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
  const rows = [
    ['session', d.title ? d.title + (d.sessionActive ? ' — active' : d.sessionArchived ? ' — archived' : ' — inactive') : '<span class="warn">none found for this worktree</span>'],
    d.sessionAt ? ['last activity', fmt(d.sessionAt)] : null,
    ['branch', '<code>' + (d.branch ?? '(detached)') + '</code>'],
    ['worktree', '<code>' + d.dir + '</code>'],
    ['parent', '<code>' + d.parent + '</code> — ' + (d.mark === '●' ? 'recorded in wt-parent.json'
      : d.mark === '~' ? (d.state === 'merged' ? 'inferred from reflog — record cleaned up by wt:finish' : '<span class="warn">inferred from reflog (no wt-parent.json)</span>')
      : '<span class="warn">unknown (no record, no reflog hint)</span>')],
    d.counts ? ['vs ' + vs, '<span class="ok">+' + d.counts.ahead + '</span> / <span class="bad">−' + d.counts.behind + '</span>' + (d.stale ? ' <span class="warn">— stale: no own commits, behind main</span>' : '')] : null,
    d.db ? ['db seed', d.db] : null,
    d.adoptedAt ? ['adopted', d.adoptedAt + (d.adoptedFrom ? ' at <code>' + d.adoptedFrom.slice(0, 7) + '</code>' : '')] : null,
    ['server', d.up ? '<a href="http://localhost:' + d.port + '" target="_blank" rel="noopener">http://localhost:' + d.port + '</a> — up' : 'down' + (d.port ? ' (port :' + d.port + ')' : '')],
    d.unreachable ? ['warning', '<span class="warn">unreachable: parent record forms a cycle — fix data/wt-parent.json</span>'] : null,
    d.state === 'merged' ? ['finished', '<span class="ok">merged — every commit on this branch is in the parent</span>; archive the session in Claude Desktop, then delete the branch — from its loose row here, or: '
      + cmd('git -C ' + d.mainDir + ' branch -D ' + d.branch)] : null,
    d.state === 'norecord' && d.branch ? ['fix', cmd('npm run wt:adopt -- ' + d.parent) + ' in this worktree records the lineage'] : null,
    d.state === 'leftover' ? ['fix', 'session archived but the worktree survived — ' + cmd('git worktree remove --force "' + d.dir + '"')
      + ' <button class="act" data-rm="' + d.dir + '">remove worktree</button>'
      + (d.branch ? ' <span class="warn">(branch <code>' + d.branch + '</code> still exists — check it merged first)</span>' : '')] : null,
  ].filter(Boolean)
  insp.innerHTML = '<h2>' + (d.title ?? d.slug) + '</h2><table>' +
    rows.map((r) => '<tr><td>' + r[0] + '</td><td>' + r[1] + '</td></tr>').join('') + '</table>'
}
document.querySelectorAll('.row[data-i]').forEach((el) =>
  el.addEventListener('click', () => show(el.dataset.i)))
const counts = { active: 0, archived: 0, sessionless: 0 }
document.querySelectorAll('.row[data-cat]').forEach((r) => counts[r.dataset.cat]++)
document.querySelectorAll('.tabs button').forEach((b) => {
  b.textContent += ' ' + counts[b.dataset.tab]
  b.addEventListener('click', () => setTab(b.dataset.tab))
})
function setTab(t) {
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === t))
  let n = 0
  document.querySelectorAll('.row[data-cat]').forEach((r) => {
    const show = r.dataset.cat === t
    r.style.display = show ? '' : 'none'
    if (show) n++
  })
  document.getElementById('none').style.display = n ? 'none' : ''
}
setTab('active')
</script>`
}

// POST /remove {dir}: remove an archived-session leftover worktree. Every
// guard re-derives server-side — the browser is untrusted input:
//   - the dir is a currently linked worktree whose best session is archived
//   - no modified tracked files (untracked data/ is throwaway by design)
//   - every commit on its HEAD is reachable from some branch (nothing orphaned)
// Then stop its wt server if one runs and `git worktree remove --force` (force
// only waves through the untracked data/ dir — the guards above did the real
// checking). The custom x-wt-tree header forces a CORS preflight cross-origin,
// which this server never grants, so a foreign page can't fire this blind.
function removeLeftover(dir) {
  const wt = collect().wts.find((w) => w.dir === dir)
  if (!wt) return 'not a linked worktree'
  if (!wt.sessionArchived) return 'refused: its session is not archived'
  const dirty = execFileSync('git', ['-C', dir, 'status', '--porcelain'], { encoding: 'utf8' })
    .split('\n').filter((l) => l && !l.startsWith('??'))
  if (dirty.length) return `refused: ${dirty.length} modified tracked file(s)`
  const orphans = git('-C', dir, 'log', '--format=%h', 'HEAD', '--not', '--branches')
  if (orphans) return `refused: HEAD has commits reachable from no branch (${orphans.split('\n').join(', ')})`
  const pf = join(dir, 'data', 'wt.pid')
  if (existsSync(pf)) { try { process.kill(Number(readFileSync(pf, 'utf8').trim())) } catch { /* already dead */ } }
  execFileSync('git', ['worktree', 'remove', '--force', dir], { cwd: ROOT })
  return null
}

// POST /delete-branch {branch}: delete a loose claude/* branch ref. Guards
// re-derive server-side: the branch must be in the current loose set (no
// worktree, not the parent of one) and fully contained in other refs, so `-D`
// orphans nothing. (`-d` won't do — it measures merged-ness against the
// upstream, but a finished chip merged into a side-branch PARENT, not main.)
function deleteLooseBranch(branch) {
  const b = collect().loose.find((l) => l.branch === branch)
  if (!b) return 'not a loose claude/* branch'
  if (!b.containedIn.length) return 'refused: has commits reachable from no other ref'
  git('branch', '-D', branch)
  return null
}

const PIDFILE = join(ROOT, 'data', 'wt-tree.pid')

function stopServe() {
  if (!existsSync(PIDFILE)) { console.log('wt:tree --serve is not running (no data/wt-tree.pid)'); return }
  const pid = Number(readFileSync(PIDFILE, 'utf8').trim())
  try {
    process.kill(pid)
    console.log(`wt:tree --serve stopped (pid ${pid})`)
  } catch (e) {
    console.log(e.code === 'ESRCH' ? `wt:tree --serve not running (stale pid ${pid})` : String(e?.message ?? e))
  }
  unlinkSync(PIDFILE)
}

const args = process.argv.slice(2)
if (args.includes('--stop')) {
  stopServe()
} else if (args.includes('--serve')) {
  const port = Number(args[args.indexOf('--port') + 1]) || Number(process.env.WT_TREE_PORT) || 10450
  mkdirSync(join(ROOT, 'data'), { recursive: true })
  writeFileSync(PIDFILE, String(process.pid))
  process.on('exit', () => { try { unlinkSync(PIDFILE) } catch { /* already gone */ } })
  createServer((req, res) => {
    try {
      if (req.method === 'POST' && (req.url === '/remove' || req.url === '/delete-branch')) {
        if (req.headers['x-wt-tree'] !== '1') { res.writeHead(403); res.end(); return }
        let body = ''
        req.on('data', (c) => { body += c })
        req.on('end', () => {
          let err
          try {
            const j = JSON.parse(body)
            err = req.url === '/remove' ? removeLeftover(j.dir) : deleteLooseBranch(j.branch)
          } catch (e) { err = String(e?.message ?? e) }
          res.writeHead(err ? 409 : 200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: err ?? null }))
        })
        return
      }
      // Render BEFORE writeHead — a collect() failure after a 200 header
      // would hit the catch below and die on ERR_HTTP_HEADERS_SENT.
      const page = renderHtml(collect())
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(page)
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' })
      res.end(String(e?.stack ?? e))
    }
  }).listen(port, () => console.log(`wt:tree → http://localhost:${port}  (refresh re-reads git; ctrl-c or 'npm run wt:tree -- --stop' to stop)`))
} else {
  console.log(renderText(collect()))
}

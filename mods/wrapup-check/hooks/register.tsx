import { atom, read, update } from 'claude-code'
import type { Register } from 'claude-code'

import type { WrapupBaseline, WrapupReport, WrapupResolution, WrapupRow } from '../types'

// Wrap-up self-check. When the user says they are wrapping up (收工, 收尾, 下班, 交接, wrap up),
// run the six checks of team standard 723, open the result in a pane, and hand the same
// result to the model so its answer is grounded in what was actually found.
//
// The user-facing strings are Traditional Chinese on purpose: the team standard they
// mirror is written in it, and the AI answers the user in it (see configs/CLAUDE.md).

const PANE = 'wrapup-check'
const TITLE = 'OwnMind 收工自我檢查'
// A wrap-up is a message that says only that: 收工 / 收尾 / 下班 / 交接 / wrap up, with at most a
// short lead-in (好, 好的, OK, 那, 今天先到這) and a closing particle (了, 囉, 啦, 吧). A sentence
// that merely contains one of these words is the user talking about wrapping up, not doing it
// (2026-10-08: asking why the wrap-up pane keeps opening opened the pane, twice). /wrapup is
// the other way in. Spaces and punctuation are ignored, so 好，收工！ and "let's wrap up" count.
const TRIGGER = /^(?:好(?:的|了|啦|喔|吧)?|ok(?:ay)?|嗯|那就?|先這樣|今天(?:先|就)到這裡?|今天就這樣|可以|我要|先|今天|lets|we can)?(?:收工|收尾|下班|交接|wrapup|wrapitup)(?:收工)?(?:了|囉|嘍|啦|吧|喔){0,2}(?:謝謝|thanks|thx)?$/i
// A slash command (/wrapup) has its own handler; stripping the slash must not turn it into a typed wrap-up.
// NFKC folds full-width letters (ＯＫ); \p{M} and \p{Cf} drop the emoji style marker and joiner (收工❤️).
const isWrapUp = (text: string): boolean =>
  !text.trim().startsWith('/') && TRIGGER.test(text.normalize('NFKC').replace(/[\s\p{P}\p{S}\p{M}\p{Cf}]/gu, ''))
const NOT_THE_USER = new Set(['task-notification', 'scheduled-trigger', 'peer', 'peer-send-message', 'coordinator', 'observer', 'observer-activity'])
const TEST_CMD = /\b(pytest|vitest|jest|mocha|go test|cargo test|npm test|pnpm test|yarn test|bun test|plugin test|make test)\b/
const MAIN_CANDIDATES = ['main', 'master']
const CODE_FILE = /\.(ts|tsx|cts|mts|js|jsx|cjs|mjs|py|go|rs|vue|svelte|sql|sh|ps1|psm1|vbs|bat|cmd)$/
// Listening ports that belong to the OS or to always-on desktop apps, never to a session.
// agy is OwnMind's own reply judge on machines that pick it: every turn starts one, it listens
// while it judges and exits by itself, so a wrap-up taken mid-judge would always see it.
const PORT_NOISE = /^(ControlCe|rapportd|com\.docke|Docker|ollama|Google|Chrome|Safari|Dropbox|Nextcloud|OneDrive|Spotify|Slack|zoom|agy\s)/i

const EMPTY_BASELINE: WrapupBaseline = { containers: [], ports: [], worktrees: [], branches: [], stashes: [], head: '', dirty: [], takenAt: 0 }
const EMPTY_REPORT: WrapupReport = { at: 0, rows: [] }

const baseline = atom({ plugin: 'wrapup-check', key: 'baseline' } as const, EMPTY_BASELINE)
const report = atom({ plugin: 'wrapup-check', key: 'report' } as const, EMPTY_REPORT)
const counts = atom({ plugin: 'wrapup-check', key: 'counts' } as const, { tests: 0, background: 0 })
const openRows = atom({ plugin: 'wrapup-check', key: 'openRows' } as const, [])
const resolved = atom({ plugin: 'wrapup-check', key: 'resolved' } as const, [] as WrapupResolution[])
const RESOLVE_TOOL = 'mcp__wrapup-check__resolve'
// True from the moment the user types a wrap-up word until the AI's answer to it is complete.
// The turn that was running when the wrap-up was typed, if any.
let skipTurn = ''
const handling = atom({ plugin: 'wrapup-check', key: 'handling' } as const, false)

const pad = (n: number) => String(n).padStart(2, '0')
const clock = (ms: number) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}` }
const lines = (s: string) => s.split('\n').map(l => l.trim()).filter(Boolean)
// `git status --porcelain` with every file listed (not just an untracked folder's name) and
// non-ASCII names left as they are, so `docs/說明.md` comes back as itself.
const STATUS = ['git', '-c', 'core.quotePath=false', 'status', '--porcelain', '-uall']
// A name with a space or a quote still comes back in double quotes, with \" and \\ escaped.
const unquote = (p: string) => (/^".*"$/.test(p) ? p.slice(1, -1).replace(/\\(["\\])/g, '$1') : p)
// Each changed file as `XY path`. The two status columns are followed by one space, and the first
// column is a space for an unstaged change, so the lines must not be trimmed first (that cut the
// first letter off `docs/README.md`, issue #158). A rename shows `old -> new`; the new name counts.
const porcelainEntries = (stdout: string) =>
  stdout.split('\n').filter(l => l.length > 3).map(l => {
    const rest = l.slice(3).trim()
    return `${l.slice(0, 2)} ${unquote(rest.includes(' -> ') ? rest.split(' -> ').pop()! : rest)}`
  })
const porcelainPaths = (stdout: string) => porcelainEntries(stdout).map(e => e.slice(3))

// Run one command; a failure, a missing binary or a timeout all read as "no output".
const sh = async ($: any, argv: string[], cwd?: string) => {
  try {
    const r = await $.process.run(argv, { cwd, timeoutMs: 15000 })
    return r.exitCode === 0 ? String(r.stdout ?? '') : ''
  } catch { return '' }
}

// Read a file; a missing one reads as empty. Works on every platform, unlike `sh -c`.
const readFile = async ($: any, path: string) => {
  try { return String(await $.fs.read(path)) } catch { return '' }
}

const dockerIds = async ($: any) => lines(await sh($, ['docker', 'ps', '--format', '{{.ID}} {{.Names}} {{.Label "com.docker.compose.project.working_dir"}}']))
// A container another project started with docker compose is not this session's residue.
const isOurs = (c: string, cwd: string) => {
  const dir = c.split(' ').slice(2).join(' ')
  const under = (a: string, b: string) => a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`)
  return !dir || under(dir, cwd) || under(cwd, dir)
}
// macOS / Linux only (lsof); on Windows the list is empty and the port check is skipped.
// Each entry is `command address pid`; the pid is dropped before anything is shown.
const listenPorts = async ($: any) =>
  lines(await sh($, ['lsof', '-nP', '-iTCP', '-sTCP:LISTEN']))
    .slice(1)
    .map(l => { const c = l.split(/\s+/); return `${c[0]} ${c[8] ?? ''} ${c[1] ?? ''}` })
    .filter(p => !PORT_NOISE.test(p))
const portLabel = (p: string) => p.split(' ').slice(0, 2).join(' ')
const portPid = (p: string) => Number(p.split(' ')[2])
// A port only counts when this session opened it: its process descends from the session's own
// process (every command the session runs is a child of it), or it was left running in the
// background (adopted by pid 1) from inside this session's folder. Other windows open ports all
// the time; showing theirs as this session's residue sends the user hunting for nothing.
const sessionPorts = async ($: any, ports: string[], cwd: string) => {
  if (!ports.length) return []
  const parent = new Map<number, number>()
  const name = new Map<number, string>()
  for (const l of lines(await sh($, ['ps', '-A', '-o', 'pid=,ppid=,comm=']))) {
    const [pid, ppid, ...comm] = l.split(/\s+/)
    parent.set(Number(pid), Number(ppid))
    name.set(Number(pid), comm.join(' ').split('/').pop() ?? '')
  }
  // The session's own process: the nearest `claude` above the shell this runs, or the shell's
  // parent when none is found.
  const shellParent = Number((await sh($, ['sh', '-c', 'echo $PPID'])).trim())
  let self = shellParent
  for (let p = shellParent, hops = 0; p > 1 && hops < 64; p = parent.get(p) ?? 0, hops++) {
    if (name.get(p) === 'claude') { self = p; break }
  }
  // Ports the session process itself holds are its own plumbing, not something it left running.
  const descends = (pid: number) => {
    if (pid === self) return false
    for (let p = pid, hops = 0; p > 1 && hops < 64; p = parent.get(p) ?? 0, hops++) if (p === self) return true
    return false
  }
  const under = async (pid: number) => {
    const dir = lines(await sh($, ['lsof', '-a', '-p', String(pid), '-d', 'cwd', '-Fn'])).find(l => l.startsWith('n'))?.slice(1)
    return !!dir && (dir === cwd || dir.startsWith(`${cwd}/`))
  }
  const out: string[] = []
  for (const p of ports) {
    const pid = portPid(p)
    if (self > 1 && descends(pid)) out.push(p)
    else if (parent.get(pid) === 1 && await under(pid)) out.push(p)
  }
  return out
}
// Every local branch with the commit it points at, so a branch another window made or moved
// can be told apart from one this session made or moved.
const branchTips = async ($: any, cwd: string) =>
  lines(await sh($, ['git', 'for-each-ref', '--format=%(refname:lstrip=2) %(objectname)', 'refs/heads'], cwd))
const stashIds = async ($: any, cwd: string) => lines(await sh($, ['git', 'stash', 'list', '--format=%H'], cwd))
const headId = async ($: any, cwd: string) => (await sh($, ['git', 'rev-parse', 'HEAD'], cwd)).trim()
// The commit HEAD pointed at when the session started, when this checkout still has it. A commit
// git cannot find (another repo, pruned) would make every comparison against it come back empty.
const startCommit = async ($: any, cwd: string, b: WrapupBaseline) =>
  b.head && (await sh($, ['git', 'rev-parse', '--verify', '--quiet', `${b.head}^{commit}`], cwd)).trim() ? b.head : ''
// The worktrees `git worktree add` made. The list always starts with the main working tree, which
// is the project itself: a folder the session ran `git init` in had no list at the start, and
// counting its main tree told the user to delete the project (issue #186).
const worktrees = async ($: any, cwd: string) =>
  lines(await sh($, ['git', 'worktree', 'list', '--porcelain'], cwd)).filter(l => l.startsWith('worktree ')).map(l => l.slice(9)).slice(1)

// What the machine and the checkout look like when the session starts. Every check compares
// against it, so only what this session added or changed counts: other windows work in the same
// folders, and their branches, commits and stash entries are not this session's to wrap up.
const snapshot = async ($: any) => {
  const cwd = await $.session.cwd()
  const [containers, ports, trees, branches, stashes, head, status] = await Promise.all([
    dockerIds($), listenPorts($), worktrees($, cwd), branchTips($, cwd), stashIds($, cwd), headId($, cwd),
    sh($, STATUS, cwd),
  ])
  const takenAt = await $.clock.now()
  await update($, baseline, () => ({ containers, ports, worktrees: trees, branches, stashes, head, dirty: porcelainEntries(status), takenAt }))
}

// A baseline taken before a field was recorded knows nothing about it; the checks then fall
// back to looking at everything, as they did before.
const known = (b: WrapupBaseline) => !!b.takenAt && Array.isArray(b.branches)

// Uncommitted files this session touched: not changed when it started, changed in another way
// since (modified, then deleted), or written after it started.
const sessionDirty = async ($: any, cwd: string, b: WrapupBaseline, stdout: string) => {
  const entries = porcelainEntries(stdout)
  if (!known(b)) return entries.map(e => e.slice(3))
  const out: string[] = []
  for (const e of entries) {
    const p = e.slice(3)
    let mtime = -1
    try { mtime = Number((await $.fs.stat(`${cwd}/${p}`))?.mtimeMs ?? -1) } catch { /* deleted */ }
    if (!b.dirty?.includes(e) || mtime >= b.takenAt) out.push(p)
  }
  return out
}

// Branches this session made or moved: absent from the baseline, or pointing at another commit.
const touchedBranches = async ($: any, cwd: string, b: WrapupBaseline) => {
  const before = new Set(b.branches ?? [])
  return new Set((await branchTips($, cwd)).filter(t => !before.has(t)).map(t => t.split(' ')[0]))
}

const mainBranch = async ($: any, cwd: string) => {
  const head = await sh($, ['git', 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], cwd)
  if (head.trim()) return head.trim().replace(/^origin\//, '')
  for (const c of MAIN_CANDIDATES) {
    if ((await sh($, ['git', 'rev-parse', '--verify', '--quiet', c], cwd)).trim()) return c
  }
  return 'main'
}

// 1. Branches: the branches this session made or moved that are not merged into main, and the
// files it changed without committing.
const checkBranches = async ($: any, cwd: string): Promise<WrapupRow> => {
  const name = '分支'
  const b = await read($, baseline)
  const scoped = known(b)
  const main = await mainBranch($, cwd)
  const current = (await sh($, ['git', 'branch', '--show-current'], cwd)).trim()
  const touched = scoped ? await touchedBranches($, cwd, b) : null
  const ours = (br: string) => !touched || touched.has(br)
  const unmerged = lines(await sh($, ['git', 'branch', '--no-merged', main], cwd)).map(l => l.replace(/^[*+]?\s*/, '')).filter(br => br && br !== main && ours(br))
  const dirty = await sessionDirty($, cwd, b, await sh($, STATUS, cwd))
  const who = scoped ? '這個 session ' : ''
  const out: string[] = []
  if (current && current !== main && ours(current)) out.push(`現在在 ${current}，不在 ${main}`)
  if (unmerged.length) out.push(`${who}動過的分支還沒併進 ${main}：${unmerged.slice(0, 6).join('、')}${unmerged.length > 6 ? ` 等 ${unmerged.length} 條` : ''}`)
  if (dirty.length) out.push(`${who}改過、還沒 commit 的檔案有 ${dirty.length} 個`)
  const short = dirty.length ? `${dirty.length} 個檔沒 commit` : unmerged.length ? `${unmerged.length} 條分支沒併` : out.length ? `還在 ${current}` : '都併了，目錄乾淨'
  const clean = scoped ? `這個 session 動過的分支都併進 ${main} 了，改過的檔案也都 commit 了` : `都併進 ${main} 了，工作目錄乾淨`
  return { name, short, state: out.length ? 'dirty' : 'clean', lines: out.length ? out : [clean] }
}

// 2. Push / pull / stash: commits not pushed, commits not pulled, stash entries.
const checkSync = async ($: any, cwd: string): Promise<WrapupRow> => {
  const name = '推拉與 stash'
  // Only what this session left: its own commits that are not pushed and its own stash entries.
  // Commits waiting on the remote, or a main that fell behind, are not something it left undone.
  const b = await read($, baseline)
  const scoped = known(b)
  const out: string[] = []
  const current = (await sh($, ['git', 'branch', '--show-current'], cwd)).trim()
  const touched = scoped ? await touchedBranches($, cwd, b) : null
  const hasUpstream = !!(await sh($, ['git', 'rev-parse', '--abbrev-ref', '@{u}'], cwd)).trim()
  let noUpstream = false
  if (hasUpstream) {
    const start = scoped ? await startCommit($, cwd, b) : ''
    const argv = ['git', 'rev-list', '--count', '@{u}..HEAD', ...(start ? [`^${start}`] : [])]
    const ahead = Number((await sh($, argv, cwd)).trim() || 0)
    if (ahead > 0) out.push(`${scoped ? '這個 session 做的 commit 有' : '有'} ${ahead} 個還沒推上去`)
  } else if (current && (!touched || touched.has(current))) {
    noUpstream = true
    out.push('這條分支沒有對應的遠端分支，推不推要你決定')
  }
  const stash = (await stashIds($, cwd)).filter(id => !(scoped && b.stashes?.includes(id)))
  if (stash.length) out.push(`${scoped ? '這個 session 存進 stash 的改動有' : 'stash 裡還躺著'} ${stash.length} 份`)
  const isDirty = out.length > 0
  const onlyNoUpstream = noUpstream && out.length === 1
  const unpushed = out.find(l => /沒推上去/.test(l))
  const short = unpushed ? `${unpushed.replace(/\D+/g, ' ').trim()} 個 commit 沒推` : noUpstream ? '沒有遠端分支' : stash.length ? `stash 有 ${stash.length} 份` : '都對齊了'
  const clean = scoped ? '這個 session 做的 commit 都推上去了，也沒有留下 stash' : '推拉都對齊了，stash 是空的'
  return { name, short, state: isDirty ? (onlyNoUpstream ? 'judge' : 'dirty') : 'clean', lines: isDirty ? out : [clean] }
}

// 3. Version and deploy: the version files against the newest tag, and commits since it.
const checkVersion = async ($: any, cwd: string): Promise<WrapupRow> => {
  const name = '版號'
  const tag = (await sh($, ['git', 'describe', '--tags', '--abbrev=0'], cwd)).trim()
  const versions: string[] = []
  const pkgText = await readFile($, `${cwd}/package.json`)
  if (pkgText) { try { const v = JSON.parse(pkgText).version; if (v) versions.push(`package.json ${v}`) } catch { /* not JSON */ } }
  const pyText = await readFile($, `${cwd}/pyproject.toml`)
  const py = /^version\s*=\s*"?([^"\n]+)"?/m.exec(pyText)
  if (py) versions.push(`pyproject.toml ${py[1].trim()}`)
  const vf = (await readFile($, `${cwd}/VERSION`)).split('\n')[0].trim()
  if (vf) versions.push(`VERSION ${vf}`)
  if (!tag && versions.length === 0) return { name, short: '沒有版號，略過', state: 'clean', lines: ['這個 repo 沒有版號也沒有 tag，不用對'] }
  // A session that made no commit anywhere and left the version files alone has nothing to tag;
  // the tag state is someone else's.
  const b = await read($, baseline)
  const untouched = known(b) && !!b.head && b.head === await headId($, cwd)
    && (await touchedBranches($, cwd, b)).size === 0
    && !(await sessionDirty($, cwd, b, await sh($, STATUS, cwd))).some(f => /^(package\.json|pyproject\.toml|VERSION)$/.test(f))
  if (untouched) {
    return { name, short: '沒有新的 commit', state: 'clean', lines: ['這個 session 沒有新的 commit，版號不用動'] }
  }
  const out: string[] = []
  if (tag) {
    const since = Number((await sh($, ['git', 'rev-list', '--count', `${tag}..HEAD`], cwd)).trim() || 0)
    out.push(since > 0 ? `上一個 tag 是 ${tag}，之後還有 ${since} 個 commit 沒打 tag、沒部署` : `tag ${tag} 就是現在這一版`)
    const tagNum = tag.replace(/^[^0-9]*/, '')
    for (const v of versions) {
      const num = v.split(' ')[1]
      if (num && num !== tagNum && !tagNum.startsWith(num)) out.push(`${v} 跟 tag ${tag} 對不上`)
    }
  } else {
    out.push(`檔案裡有版號（${versions.join('、')}）但 git 沒有任何 tag`)
  }
  const isJudge = out.some(l => /沒打 tag|對不上|沒有任何 tag/.test(l))
  // This row only compares files with tags; whether the server runs this version is not known here.
  out.push('正式機有沒有上這一版，要另外查')
  const short = out.find(l => /對不上/.test(l)) ? '版號跟 tag 對不上' : out.find(l => /沒打 tag/.test(l)) ? out.find(l => /沒打 tag/.test(l))!.replace(/^.*之後還有 /, '').replace(/、沒部署$/, '') : !tag ? '有版號但沒 tag' : `tag 就是這版`
  return { name, short, state: isJudge ? 'judge' : 'clean', lines: out }
}

// 4. Verification and docs: did this session run a test command, did the docs move with the code.
const checkDocs = async ($: any, cwd: string, tests: number): Promise<WrapupRow> => {
  const name = '驗證與文件'
  // What this session changed: its commits since it started, and the files it left uncommitted.
  const b = await read($, baseline)
  const main = await mainBranch($, cwd)
  const start = known(b) ? await startCommit($, cwd, b) : ''
  // Commits this session made on any branch it moved count too, not only the one checked out now.
  const refs = start ? ['HEAD', ...(await touchedBranches($, cwd, b))] : ['HEAD']
  const base = start || (await sh($, ['git', 'merge-base', main, 'HEAD'], cwd)).trim()
  const changed = base ? (await Promise.all(refs.map(async r => lines(await sh($, ['git', 'diff', '--name-only', `${base}..${r}`], cwd))))).flat() : []
  const dirty = await sessionDirty($, cwd, b, await sh($, STATUS, cwd))
  const all = Array.from(new Set([...changed, ...dirty]))
  const code = all.filter(f => CODE_FILE.test(f) && !/\.(test|spec)\./.test(f))
  const docs = all.filter(f => /CHANGELOG|README|docs\/|openspec\//i.test(f))
  const out: string[] = []
  if (code.length === 0) return { name, short: '沒改程式', state: 'clean', lines: ['這個 session 沒改程式，不用補驗證'] }
  out.push(tests > 0 ? `這個 session 跑過 ${tests} 次測試指令` : `改了 ${code.length} 個程式檔，這個 session 沒跑過測試`)
  out.push(docs.length > 0 ? `文件有跟著動：${docs.slice(0, 4).join('、')}` : 'CHANGELOG、README、docs 都沒動，要不要補你看一下')
  const state = tests > 0 && docs.length > 0 ? 'clean' : tests === 0 ? 'dirty' : 'judge'
  const short = tests === 0 ? '沒跑過測試' : docs.length === 0 ? '文件沒跟著動' : '測試跑過、文件有動'
  return { name, short, state, lines: out }
}

// 5. Residue: containers, ports, worktrees and subagents that appeared since the session started.
const checkResidue = async ($: any, cwd: string, background: number): Promise<WrapupRow> => {
  const name = '測試環境殘留'
  const b = await read($, baseline)
  if (!b.takenAt) return { name, short: '基準還沒拍好', state: 'judge', lines: ['session 剛開始，還沒記下原本有哪些 container、port、worktree，這一項這次比不了'] }
  const out: string[] = []
  const nowContainers = await dockerIds($)
  const newContainers = nowContainers.filter(c => !b.containers.includes(c) && isOurs(c, cwd))
  if (newContainers.length) out.push(`這個 session 起的 container 還在跑：${newContainers.map(c => c.split(' ')[1] ?? c).join('、')}`)
  const nowPorts = await listenPorts($)
  const newPorts = (await sessionPorts($, nowPorts.filter(p => !b.ports.includes(p)), cwd)).map(portLabel)
  if (newPorts.length) out.push(`這個 session 開的 port 還開著：${newPorts.join('、')}`)
  const nowTrees = await worktrees($, cwd)
  const newTrees = nowTrees.filter(w => !b.worktrees.includes(w))
  if (newTrees.length) out.push(`這個 session 建的 worktree 還在：${newTrees.map(w => w.split('/').pop()).join('、')}`)
  if (background > 0) out.push(`這個 session 丟到背景跑的指令有 ${background} 條，有沒有停掉要你看一下`)
  // A container or worktree that appeared is this session's to clean; a new port may belong to
  // any app that started meanwhile, so it is only something to look at.
  const state = out.length === 0 ? 'clean' : (newContainers.length || newTrees.length) ? 'dirty' : 'judge'
  const short = newContainers.length ? `${newContainers.length} 個 container 還在跑` : newTrees.length ? `${newTrees.length} 個 worktree 還在` : newPorts.length ? `${newPorts.length} 個 port 還開著` : background > 0 ? `${background} 條背景指令要看` : '沒有殘留'
  return { name, short, state, lines: out.length ? out : ['跟 session 開始的時候比，沒有多出 container、port、worktree，也沒有 subagent 在跑'] }
}

// 6. Todo and handoff: subagents that have not reported back. The OwnMind handoff list is
// not reachable from here, so the model is told to query it (see the prompt context below).
const checkHandoff = async ($: any): Promise<WrapupRow> => {
  const name = '待辦與交接'
  const out: string[] = []
  let pending: string[] = []
  // AgentInfo.status is running | completed | failed | killed; only a running one is still owed.
  try { pending = (await $.agent.list()).filter((a: any) => /^running$/i.test(String(a.status))).map((a: any) => a.name ?? a.description ?? a.id) } catch { /* no subagents */ }
  if (pending.length) out.push(`交辦出去還沒回來的：${pending.slice(0, 4).join('、')}`)
  out.push('OwnMind 裡有沒有沒人接手的交接單，我會另外查一次再告訴你')
  const short = pending.length ? `${pending.length} 件還沒回來` : '交接單要查 OwnMind'
  return { name, short, state: pending.length ? 'dirty' : 'judge', lines: out }
}

const NAMES = ['分支', '推拉與 stash', '版號', '驗證與文件', '測試環境殘留', '待辦與交接']

// Outside a git checkout (or without git on PATH) the four git rows cannot be answered, and a
// green mark there would be the false green the proposal rules out.
const notGitRow = (name: string): WrapupRow =>
  ({ name, short: '這裡不是 git 專案', state: 'judge', lines: ['這個資料夾不是 git 專案，或是這台電腦沒有 git，這一項查不了'] })

// Each run gets a number; a run that finishes after a newer one started does not write, so a
// slow run can never put an older result (or its 查中 rows) over a newer one.
let runSeq = 0

const runChecks = async ($: any) => {
  const seq = ++runSeq
  const cwd = await $.session.cwd()
  const c = await read($, counts)
  const running: WrapupRow[] = NAMES.map(name => ({ name, short: '查中', state: 'running', lines: ['查中'] }))
  const started = await $.clock.now()
  await update($, report, () => ({ at: started, rows: running }))
  const isGit = (await sh($, ['git', 'rev-parse', '--is-inside-work-tree'], cwd)).trim() === 'true'
  const rows = await Promise.all([
    isGit ? checkBranches($, cwd) : notGitRow(NAMES[0]),
    isGit ? checkSync($, cwd) : notGitRow(NAMES[1]),
    isGit ? checkVersion($, cwd) : notGitRow(NAMES[2]),
    isGit ? checkDocs($, cwd, c.tests) : notGitRow(NAMES[3]),
    checkResidue($, cwd, c.background),
    checkHandoff($),
  ])
  // A yellow row the model already handled turns green. A red row stays red whatever the
  // model said: red is a fact the mod measured, and only fixing it makes it go away.
  const done = await read($, resolved)
  for (let i = 0; i < rows.length; i++) {
    // Only while the row still says what it said when it was handled: a new reason is new work.
    const r = done.find(d => d.name === rows[i].name && d.seen === rows[i].lines.join('\n'))
    if (r && rows[i].state === 'judge') rows[i] = { name: rows[i].name, short: r.done, state: 'clean', lines: [r.done] }
  }
  const at = await $.clock.now()
  if (seq === runSeq) await update($, report, () => ({ at, rows }))
  return { rows, at }
}

const MARK: Record<WrapupRow['state'], string> = { clean: '✓', dirty: '✗', judge: '？', running: '…' }

// The text form, for the model and for the /wrapup command: "clean" and "todo", as the
// team standard asks the report to be split.
const summary = (rows: WrapupRow[], at: number) => {
  const clean = rows.filter(r => r.state === 'clean')
  const todo = rows.filter(r => r.state !== 'clean')
  const block = (title: string, rs: WrapupRow[]) =>
    rs.length ? `${title}\n${rs.map(r => `- ${r.name}：${r.lines.join('；')}`).join('\n')}` : `${title}\n- 無`
  return `[收工自檢 ${clock(at)}]\n${block('已乾淨', clean)}\n${block('待辦', todo)}`
}

// What one line of the checklist says. A done item says what was found or done. While the AI
// is still working through a wrap-up, an open item says so; once it is done, the item says
// who has to act: yellow waits for the user, red was left undone.
const HEX: Record<WrapupRow['state'], string> = { clean: '#2e9e5b', dirty: '#d64545', judge: '#c99700', running: '#888888' }
const shown = (r: WrapupRow, handling: boolean) =>
  r.state === 'clean' ? { mark: '✓', color: HEX.clean, text: r.short }
  : r.state === 'running' ? { mark: '…', color: HEX.running, text: '查中' }
  : handling ? { mark: '…', color: HEX.running, text: 'AI 處理中' }
  : r.state === 'judge' ? { mark: '？', color: HEX.judge, text: `等你決定：${r.short}` }
  : { mark: '✗', color: HEX.dirty, text: `還沒處理：${r.short}` }

// Desktop draws no Box borders, so the checklist is drawn as one SVG. The terminal has no Svg
// element and gets one text row per item instead.
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const W = 600
// A CJK glyph is one cell, ASCII half a cell; past `max` cells the line ends in an ellipsis.
const fit = (t: string, max: number) => {
  let w = 0, out = ''
  for (const ch of t) {
    const cw = /[\x00-\x7f]/.test(ch) ? 0.5 : 1
    if (w + cw > max) return out.replace(/.$/, '…')
    out += ch; w += cw
  }
  return out
}

// The pane follows the app's light or dark theme; the picture follows the system's.
const DARK = '<style>@media (prefers-color-scheme: dark){.t{fill:#ececec}.s{fill:#a8a8a8}}</style>'

// Shown at the bottom once the wrap-up is done and every item is green.
const PASSED = '成功通過所有收工檢查，可安心關閉此對話'

// The desktop redraws the pane for every line scrolled. Once the pane has been clicked, any change
// of the content's height during that redraw throws the scroll position off, so all three stay:
// 1. This invisible 1x1 interactive picture: with it the desktop keeps the outermost Box instead of
//    replacing everything, which jumps back to the top.
// 2. The outermost Box is a row and the one inside is 100% wide: the old and the new content stand
//    side by side for a moment and the height stays (in a column one is pushed below the other).
// 3. A Box of fixed height around the checklist: the redraw moves the picture to the new content
//    first, and the old content must not get shorter then.
const KEEP = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>'

// Height of one text line on the desktop, in pixels
const LINE_PX = 20

// The checklist's size on the desktop: as wide as the pane (given in characters), at most its own width.
const checklistSize = (props: any, source: string) => {
  const [, w, h] = /viewBox="0 0 (\d+) (\d+)"/.exec(source)!
  const width = Math.min(Number(w), Math.max(200, Math.floor(((props?.bodyColumns ?? 40) + 1) * 8.36)))
  return { width, height: Math.round((width * Number(h)) / Number(w)) }
}

const checklistSvg = (rows: WrapupRow[], handling: boolean, passed = false) => {
  const done = rows.filter(r => r.state === 'clean').length
  const head = 84, rh = 80
  const banner = passed ? 100 : 0
  const h = head + rows.length * rh + banner
  const bar = Math.round((W * done) / Math.max(rows.length, 1))
  const top = `<text class="t" x="0" y="30" font-size="26" font-weight="700" fill="#333">收工檢查</text>`
    + `<text class="s" x="${W}" y="30" text-anchor="end" font-size="21" fill="#666">完成 ${done} / ${rows.length}</text>`
    + `<rect x="0" y="48" width="${W}" height="10" rx="5" fill="#888" fill-opacity="0.18"/>`
    + (bar ? `<rect x="0" y="48" width="${bar}" height="10" rx="5" fill="${HEX.clean}"/>` : '')
  const body = rows.map((r, i) => {
    const s = shown(r, handling), y = head + i * rh
    return `<circle cx="18" cy="${y + 30}" r="16" fill="${s.color}" fill-opacity="${r.state === 'clean' ? 1 : 0.15}" stroke="${s.color}" stroke-width="2"/>`
      + `<text x="18" y="${y + 37}" text-anchor="middle" font-size="19" font-weight="700" fill="${r.state === 'clean' ? '#fff' : s.color}">${s.mark}</text>`
      + `<text class="t" x="50" y="${y + 24}" font-size="22" fill="#333">${esc(r.name)}</text>`
      + `<text${r.state === 'clean' ? ' class="s"' : ''} x="50" y="${y + 53}" font-size="18" fill="${r.state === 'clean' ? '#666' : s.color}">${esc(fit(s.text, 28))}</text>`
      + (i < rows.length - 1 ? `<line x1="50" y1="${y + rh - 8}" x2="${W}" y2="${y + rh - 8}" stroke="#888" stroke-opacity="0.2"/>` : '')
  }).join('')
    + (passed ? `<rect x="0" y="${h - 84}" width="${W}" height="84" rx="12" fill="${HEX.clean}"/>`
      + `<text x="${W / 2}" y="${h - 33}" text-anchor="middle" font-size="26" font-weight="700" fill="#fff">${esc(PASSED)}</text>` : '')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${h}" width="${W}" height="${h}" font-family="-apple-system, 'PingFang TC', sans-serif">${DARK}${top}${body}</svg>`
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'wrapup', description: '收工六項自檢：分支、推拉、版號、驗證、殘留、交接' })
    await $.tool.register({
      name: 'resolve',
      description: 'Wrap-up self-check: after you have handled a yellow item of the wrap-up pane, report it here so the tile turns green. '
        + 'Give the item name exactly as the pane shows it, and one short sentence in Traditional Chinese, from the user\'s point of view, saying what you did. '
        + 'A red item cannot be resolved here: fix it, and the next check sees it gone. Leave an item unresolved only when the user has to decide it.',
      inputSchema: {
        type: 'object',
        properties: {
          item: { type: 'string', enum: NAMES },
          done: { type: 'string', description: 'What you did, one sentence, at most 40 characters' },
        },
        required: ['item', 'done'],
      },
    })
    // Taken once per session and not awaited: docker and lsof can take seconds, and a session
    // start must not wait on them. The residue check says so if it runs before this finishes.
    if (!(await read($, baseline)).takenAt) void snapshot($)
    return next(e)
  })

  // Count test commands and background commands; the wrap-up looks back at both.
  on('tool.call', { tool: 'Bash' }, async ($, e, next) => {
    if (e.agentId === undefined) {
      if (TEST_CMD.test(e.command)) await update($, counts, c => ({ ...c, tests: c.tests + 1 }))
      if ((e as any).run_in_background === true) await update($, counts, c => ({ ...c, background: c.background + 1 }))
    }
    return next(e)
  })

  // The user says they are wrapping up: run the checks, open the pane, then let the model
  // answer with the result in front of it.
  // The model reports a yellow row it handled. The checks run again first, so the answer is
  // about the machine now: a row that went red is refused, a row already green needs nothing.
  on('tool.call', { tool: RESOLVE_TOOL }, async ($, e) => {
    const input = e as any
    const item = String(input.item ?? '')
    const done = String(input.done ?? '').trim().slice(0, 60)
    if (!NAMES.includes(item)) return { deny: `面板上沒有「${item}」這一項。面板上的六項是：${NAMES.join('、')}` }
    if (!done) return { deny: '要用一句話寫出你對這一項做了什麼' }
    const before = (await runChecks($)).rows.find(r => r.name === item)!
    if (before.state === 'dirty') return { deny: `「${item}」還是紅色：${before.lines.join('；')}。處理完之後，下一次檢查就會變綠。` }
    if (before.state === 'judge') {
      const at = await $.clock.now()
      await update($, resolved, list => [...list.filter(r => r.name !== item), { name: item, done, at, seen: before.lines.join('\n') }])
    }
    const { rows } = await runChecks($)
    const left = rows.filter(r => r.state !== 'clean')
    return { result: left.length ? `「${item}」已經變綠。還沒變綠的有：${left.map(r => `${r.name}（${r.short}）`).join('、')}` : `「${item}」已經變綠，六項都是綠色。` } as any
  })

  on('prompt.submit', async ($, e, next) => {
    // Only the user's own words count. A background task's notice, another session's message
    // or a scheduled prompt can quote "wrap-up" without anyone wrapping up.
    if (NOT_THE_USER.has(String((e as any).origin?.kind ?? ''))) return next(e)
    if (!isWrapUp(e.text)) return next(e)
    // A new wrap-up starts from what the machine looks like now: whatever was handled last
    // time has to be handled again if it is still there.
    await update($, resolved, () => [])
    // Typed while another turn is running, the prompt carries that turn's id: that turn ending
    // is not the AI answering the wrap-up.
    skipTurn = e.turnId ?? ''
    await update($, handling, () => true)
    const { rows, at } = await runChecks($)
    await $.ui.open({ id: PANE, title: TITLE, focus: true, closeOnEscape: true })
    const text = summary(rows, at)
    const out = await next({ ...e, context: [...(e.context ?? []), `${text}\n（這是收工自檢剛跑完的六項結果，面板已經開給使用者看了。每一格都要處理到綠色再回話：紅色的直接處理掉；黃色的查清楚、處理完，就呼叫 ${RESOLVE_TOOL}，用一句話寫你做了什麼，那一格會變綠。只有真的要使用者決定的那一格可以留著。待辦與交接這一項，要用 ownmind 工具查過交接單。全部處理完再回報，只講兩句：東西收好了沒有；有沒有一件要他決定的事，沒有就說沒有。處理過程不要寫進回報。）`] })
    // Blocked by a hook beneath: no turn runs, so nothing would ever clear the flag.
    if ((out as any).drop) await update($, handling, () => false)
    return out
  })

  // The AI has answered the wrap-up: open items stop saying "AI 處理中" and say who acts.
  on('turn.complete', async ($, e, next) => {
    const out = await next(e)
    // A subagent finishing is not the AI's answer to the user.
    const id = String((e as any).turnId ?? '')
    if (!(e as any).agentId && !(skipTurn && id === skipTurn) && await read($, handling)) {
      await update($, handling, () => false)
      await runChecks($)
    }
    return out
  })

  on('command.run', { command: 'wrapup' }, async $ => {
    const { rows, at } = await runChecks($)
    await $.ui.open({ id: PANE, title: TITLE, focus: true, closeOnEscape: true })
    return { text: summary(rows, at) }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const ui = $.ui.resolve(e) as any
    const { Box, Button, Text } = ui
    const r = await read($, report)
    const open = await read($, openRows)
    const busy = await read($, handling)
    const cols = Math.max(30, e.props.bodyColumns ?? 60)
    const done = r.rows.filter(x => x.state === 'clean').length
    const barW = Math.min(cols - 2, 40)
    const filled = r.rows.length ? Math.round((barW * done) / r.rows.length) : 0
    const toggle = (i: number) => update($, openRows, list => list.includes(i) ? list.filter(x => x !== i) : [...list, i])
    // In progress while the checks run or the AI is still working through the wrap-up; done at
    // the time of the last check once both have finished.
    const inProgress = busy || r.rows.some(x => x.state === 'running')
    const passed = !inProgress && r.rows.length === NAMES.length && r.rows.every(x => x.state === 'clean')
    const status = !r.at ? '還沒查過' : inProgress ? '收工狀態：進行中' : `收工狀態：${clock(r.at)} 完成`
    const header = (
      <Box flexDirection="row" gap={1}>
        <Text dimColor={!inProgress} bold={inProgress}>{status}</Text>
        <Box flexGrow={1} />
        <Button key="wrapup-rerun" label="再查一次" dimColor onPress={() => { void runChecks($) }} />
        <Button key="wrapup-close" label="關閉" role="dismiss" dimColor onPress={() => $.ui.close({ id: PANE })} />
      </Box>
    )
    const progress = `完成 ${done} / ${r.rows.length}`

    // Desktop: the checklist as one picture, then the detail of the items still open once the
    // AI is done with them.
    if (e.surface !== 'terminal' && r.rows.length > 0) {
      const { Svg } = ui
      const left = busy ? [] : r.rows.filter(x => x.state === 'dirty' || x.state === 'judge')
      const source = checklistSvg(r.rows, busy, passed)
      const isDesktop = e.surface === 'desktop'
      const size = checklistSize(e.props, source)
      const alt = `收工檢查，${progress}。${r.rows.map(x => `${x.name}：${shown(x, busy).text}`).join('；')}${passed ? `。${PASSED}` : ''}`
      // Beside an interactive picture the desktop draws plain red and yellow too bright to read on
      // white, so it gets the theme colors; the other surfaces keep the plain ones.
      const tone = (state: WrapupRow['state']) => state === 'dirty' ? (isDesktop ? 'error' : 'red') : (isDesktop ? 'warning' : 'yellow')
      return (
        <Box flexDirection="row" alignItems="flex-start">
          {isDesktop && <Box position="absolute"><Svg source={KEEP} alt="" width={1} height={1} isInteractive /></Box>}
          <Box flexDirection="column" gap={1} width="100%" flexShrink={0}>
            {header}
            {isDesktop
              ? <Box height={size.height / LINE_PX} flexShrink={0}><Svg source={source} alt={alt} {...size} /></Box>
              : <Svg source={source} alt={alt} />}
            {left.length > 0 && (
              <Box flexDirection="column">
                <Text bold>還沒打勾的項目</Text>
                {left.map(x => (
                  <Box flexDirection="column">
                    <Text color={tone(x.state)}>{shown(x, busy).mark} {x.name}</Text>
                    {x.lines.map(l => <Text dimColor wrap="wrap">　{l}</Text>)}
                  </Box>
                ))}
              </Box>
            )}
          </Box>
        </Box>
      )
    }

    // Terminal: the same checklist as text rows; pressing a name expands its detail.
    const color = (row: WrapupRow) => row.state === 'clean' ? 'green' : row.state === 'running' || busy ? 'gray' : row.state === 'dirty' ? 'red' : 'yellow'
    return (
      <Box flexDirection="column" gap={1}>
        {header}
        {r.rows.length === 0 && <Text dimColor>打「收工」或 /wrapup 就會跑六項檢查</Text>}
        {r.rows.length > 0 && (
          <Box flexDirection="column">
            <Text bold>收工檢查　{progress}</Text>
            <Box flexDirection="row">
              <Text backgroundColor="green">{' '.repeat(filled)}</Text>
              <Text backgroundColor="gray">{' '.repeat(barW - filled)}</Text>
            </Box>
          </Box>
        )}
        {r.rows.map((row, i) => (
          <Box flexDirection="column">
            <Box flexDirection="row" gap={1}>
              <Text color={color(row)} bold>{shown(row, busy).mark}</Text>
              <Button key={`wrapup-row-${i}`} plain label={row.name} onPress={() => toggle(i)} />
              <Text color={color(row)} wrap="truncate-end">{shown(row, busy).text}</Text>
              <Box flexGrow={1} />
              <Button key={`wrapup-arrow-${i}`} plain dimColor label={open.includes(i) ? '⌄' : '›'} onPress={() => toggle(i)} />
            </Box>
            {open.includes(i) && row.lines.map(l => <Text dimColor wrap="wrap">　{l}</Text>)}
          </Box>
        ))}
        {passed && <Text bold color="black" backgroundColor="green">{` ${PASSED} `}</Text>}
      </Box>
    )
  })
}

import { createHash } from 'node:crypto'
// Live right-sidebar reader and controller for Orca native subagents, orchestration workers, and background commands.
import { execFile } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readSync, watch } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createTranslator, getMessages, resolveLocale } from './i18n.mjs'

const require = createRequire(import.meta.url)

function resolveOrcaDataDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(appData, 'orca')
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'orca')
  }
  const xdg = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(xdg, 'orca')
}

const ORCA_DATA = resolveOrcaDataDir()
const AGENT_DB_PATH = join(ORCA_DATA, 'agent-session-domain.db')
const ORCH_DB_PATH = join(ORCA_DATA, 'orchestration.db')
const DEFAULT_HIDDEN_SUFFIXES = '.orca/subagents'

const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

function parseSuffixes(raw) {
  if (typeof raw !== 'string') return []
  return raw
    .split(',')
    .map((entry) => norm(entry.trim()))
    .filter(Boolean)
}

let hiddenWorktreeSuffixes = parseSuffixes(DEFAULT_HIDDEN_SUFFIXES)
let languageSetting = 'auto'
let panelLocales = null
let activeLocale = resolveLocale({ setting: languageSetting })
let t = createTranslator(activeLocale)

function isHiddenWorktree(wt) {
  if (!hiddenWorktreeSuffixes.length) return false
  const normalized = norm(wt)
  if (!normalized) return false
  return hiddenWorktreeSuffixes.some((suffix) => normalized.endsWith(suffix))
}

function workspaceLabelOf(wt) {
  const clean = String(wt ?? '').replace(/[\\/]+$/, '')
  if (!clean) return t('workspace.default')
  if (isHiddenWorktree(clean)) return t('workspace.background')
  return basename(clean) || clean
}

let DatabaseSyncCtor = null
let sqliteChecked = false
function getDatabaseSync() {
  if (!sqliteChecked) {
    sqliteChecked = true
    try {
      DatabaseSyncCtor = require('node:sqlite').DatabaseSync
    } catch {
      DatabaseSyncCtor = null
    }
  }
  return DatabaseSyncCtor
}

function withReadOnlyDb(filePath, fn) {
  const DatabaseSync = getDatabaseSync()
  if (!DatabaseSync || !existsSync(filePath)) return null
  let db = null
  try {
    db = new DatabaseSync(filePath, { readOnly: true, timeout: 1500 })
    return fn(db)
  } catch {
    return null
  } finally {
    try {
      db?.close()
    } catch {
      // ignore
    }
  }
}

function runtimeClientCandidates() {
  const rel = join('resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  const macRel = join('Resources', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js')
  const execDir = dirname(process.execPath)
  const list = [join(execDir, rel), join(execDir, '..', macRel)]
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    list.push(join(localAppData, 'Programs', 'orca', rel))
  } else if (process.platform === 'darwin') {
    list.push(
      join('/Applications/Orca.app/Contents', macRel),
      join(homedir(), 'Applications', 'Orca.app', 'Contents', macRel),
    )
  } else {
    list.push(
      join('/opt/Orca', rel),
      join('/opt/orca', rel),
      join('/usr/lib/orca', rel),
      join('/usr/share/orca', rel),
    )
  }
  return list
}

let rpc = null
let RuntimeClientCtor = null
function orcaRpc() {
  if (!RuntimeClientCtor) {
    const out = runtimeClientCandidates().find((file) => existsSync(file))
    if (!out) throw new Error('orca_runtime_client_not_found')
    RuntimeClientCtor = require(out).RuntimeClient
  }
  if (!rpc) rpc = new RuntimeClientCtor(undefined, 15000)
  return rpc
}

async function rpcCall(method, params = {}) {
  try {
    return (await orcaRpc().call(method, params)).result
  } catch (error) {
    if (
      !error?.code ||
      /timeout|unavailable|closed|enoent|econn|pipe/i.test(String(error.code) + ' ' + String(error.message))
    ) {
      rpc = null
    }
    throw error
  }
}

function findOrcaCli() {
  const candidates = []
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
    candidates.push(
      join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
      join(localAppData, 'Programs', 'orca', 'resources', 'bin', 'orca.cmd'),
    )
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
    )
  } else {
    candidates.push(
      '/usr/local/bin/orca',
      '/opt/Orca/resources/bin/orca',
      '/opt/orca/resources/bin/orca',
    )
  }
  candidates.push('orca')
  return candidates.find((p) => p === 'orca' || existsSync(p)) || 'orca'
}

const DISPATCH_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]*$/
const MAX_DISPATCH_ID_LEN = 200
function isValidDispatchId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_DISPATCH_ID_LEN && DISPATCH_ID_RE.test(id)
}

function validateCliArgs(args) {
  if (!Array.isArray(args)) return
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--dispatch') {
      const value = args[i + 1]
      if (!isValidDispatchId(value)) throw new Error('invalid_dispatch_id')
      i += 1
    } else if (args[i] === '--to' && typeof args[i + 1] === 'string' && args[i + 1].startsWith('dispatch:')) {
      const value = args[i + 1].slice('dispatch:'.length)
      if (!isValidDispatchId(value)) throw new Error('invalid_dispatch_id')
      i += 1
    }
  }
}

function runOrcaCli(args, stdinText) {
  return new Promise((resolve, reject) => {
    try {
      validateCliArgs(args)
    } catch (error) {
      return reject(error)
    }
    const bin = findOrcaCli()
    const isCmd = process.platform === 'win32' && bin.toLowerCase().endsWith('.cmd')
    const cmd = isCmd ? 'cmd.exe' : bin
    const finalArgs = isCmd ? ['/c', bin, ...args] : args
    const child = execFile(
      cmd,
      finalArgs,
      { windowsHide: true, timeout: 20000, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || stdout || err.message || 'orca_cli_error').trim()))
        resolve({ stdout: stdout.trim(), stderr: stderr.trim() })
      },
    )
    if (stdinText !== undefined && child.stdin) {
      child.stdin.write(stdinText)
      child.stdin.end()
    }
  })
}

function textOf(body) {
  return (body?.blocks ?? [])
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

function cleanProtocolNoise(text) {
  let s = String(text ?? '').replace(/\r\n?/g, '\n').trim()
  if (!s) return ''
  const taskIdx = s.indexOf('=== TASK ===')
  if (taskIdx >= 0) {
    s = s.slice(taskIdx + '=== TASK ==='.length).trim()
  }
  // Remove trailing boilerplate injected by Orca orchestration mail
  s = s.replace(/\n*\[Reply:\s*orca orchestration reply[^\]]*\]/gi, '')
  s = s.replace(/\n*_{5,}\s*\n*\[Agent mail\.[\s\S]*$/i, '')
  s = s.replace(/\n*\[Agent mail\.[\s\S]*$/i, '')
  // Strip noisy envelope headers like "─── From: ORCA_SESSION_ID:... ───" or "From: ..."
  s = s.replace(/^[─—_-]{2,}\s*From:[\s\S]*?[─—_-]{2,}\s*\n+/i, '')
  s = s.replace(/^(?:From|To|Subject|Message-Id|Thread|Run|Task|Dispatch):[^\n]*\n+/gim, '')
  return s.trim()
}

const fileName = (p) => String(p ?? '').split(/[\\/]/).filter(Boolean).pop() || ''

// Commands without a description: drop the "cd folder;" and variable preamble, keep what it runs.
function commandGist(command) {
  let s = (Array.isArray(command) ? command.join(' ') : String(command ?? ''))
    .replace(/^"?[A-Za-z]:[\\/][^"]*?\.exe"?\s+(-NoProfile\s+)?(-Command\s+)?/i, '')
    .trim()
  const preamble = /^(?:cd\s+(?:"[^"]*"|\S+?)|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|[^\s;]*))\s*(?:;|&&|\n)\s*/
  while (preamble.test(s)) s = s.replace(preamble, '')
  return s.split('\n')[0]
}

// Plain-English summary of an undescribed command, or '' when nothing in it is recognized.
// Actions that change something win over the ones that only look.
const LOOK = 1
const RUN = 2
const CHANGE = 3
const ALERT = 4 // deleting or publishing must never be left out
const GIT_PHRASES = {
  status: [LOOK, 'cmd.gitStatus'],
  diff: [LOOK, 'cmd.gitDiff'],
  log: [LOOK, 'cmd.gitLog'],
  show: [LOOK, 'cmd.gitShow'],
  blame: [LOOK, 'cmd.gitLog'],
  grep: [LOOK, 'cmd.gitGrep'],
  fetch: [RUN, 'cmd.gitFetch'],
  pull: [CHANGE, 'cmd.gitPull'],
  push: [ALERT, 'cmd.gitPush'],
  add: [RUN, 'cmd.gitAdd'],
  commit: [CHANGE, 'cmd.gitCommit'],
  clone: [CHANGE, 'cmd.gitClone'],
  checkout: [CHANGE, 'cmd.gitCheckout'],
  switch: [CHANGE, 'cmd.gitSwitch'],
  restore: [CHANGE, 'cmd.gitRestore'],
  reset: [CHANGE, 'cmd.gitReset'],
  merge: [CHANGE, 'cmd.gitMerge'],
  rebase: [CHANGE, 'cmd.gitRebase'],
}

function formatTargetList(list) {
  if (!list.length) return ''
  return list.length > 1 ? t('cmd.moreFiles', { first: list[0], count: list.length - 1 }) : list[0]
}

function describeStage(words, vars) {
  const name = fileName(words[0]).replace(/\.(exe|cmd)$/i, '').toLowerCase()
  const args = words.slice(1)
  const plain = args.filter((a) => !/^-/.test(a) && !/^\d*[<>]/.test(a))
  const label = (a) => {
    const full = String(a ?? '').replace(/^\$\{?(\w+)\}?/, (m, v) => vars.get(v) ?? m)
    const base = fileName(full)
    return /^[\p{L}\w][\p{L}\w .@+-]*$/u.test(base) && base.length <= 45 ? base : ''
  }
  const redirect = args.findIndex((a) => /^>/.test(a))
  const inputs = (redirect < 0 ? args : args.slice(0, redirect)).filter((a) => !/^-/.test(a))
  // The first argument of these is the pattern, not a file.
  if (/^(sed|awk|grep|rg|findstr|select-string)$/.test(name)) inputs.shift()
  const files = inputs.map(label).filter((f) => /\.\w{1,6}$/.test(f))
  const on = (targetKey, fallbackKey, list) =>
    list.length ? t(targetKey, { target: formatTargetList(list) }) : t(fallbackKey)
  const script = plain.find((a) => /\.(py|m?js|cjs|ts|sh|ps1)$/i.test(a))
  const runScript = () => {
    const file = label(script)
    const next = args[args.indexOf(script) + 1] ?? ''
    if (!file) return null
    const target = `${file}${/^[a-z][\w-]{1,20}$/i.test(next) ? ` (${next})` : ''}`
    return [RUN, t('cmd.runTarget', { target })]
  }
  switch (name) {
    case 'git': {
      const i = args.findIndex((a, n) => !a.startsWith('-') && !/^-[Cc]$/.test(args[n - 1] ?? ''))
      const entry = GIT_PHRASES[args[i]]
      return entry ? [entry[0], t(entry[1])] : [RUN, t('cmd.gitOther')]
    }
    case 'cat': case 'type': case 'head': case 'tail': case 'get-content': case 'less':
      if (redirect >= 0) {
        const target = label(args[redirect + 1])
        return [CHANGE, target ? t('cmd.writeTarget', { target }) : t('cmd.writeAnyFile')]
      }
      return [LOOK, on('cmd.readTarget', 'cmd.readFiles', files)]
    case 'sed':
      return args.some((a) => /^(-\w*i|--in-place)/.test(a))
        ? [CHANGE, on('cmd.editTarget', 'cmd.editFiles', files)]
        : [LOOK, on('cmd.readTarget', 'cmd.readFiles', files)]
    case 'awk': return [LOOK, on('cmd.extractFrom', 'cmd.extractData', files)]
    case 'grep': case 'rg': case 'findstr': case 'select-string':
      return [LOOK, files.length === 1 ? t('cmd.searchTextIn', { target: files[0] }) : t('cmd.searchText')]
    case 'ls': case 'dir': case 'find': case 'get-childitem': case 'stat': case 'du': case 'test-path':
      return [LOOK, t('cmd.listFiles')]
    case 'wc': return [LOOK, t('cmd.measureFileSize')]
    case 'diff': case 'cmp': return [LOOK, t('cmd.compareFiles')]
    case 'df': case 'get-psdrive': return [LOOK, t('cmd.checkDiskSpace')]
    case 'which': case 'where': case 'get-command': return [LOOK, t('cmd.checkCommand')]
    case 'tasklist': case 'ps': case 'get-process': case 'get-ciminstance': return [LOOK, t('cmd.listProcesses')]
    case 'netstat': case 'ping': case 'get-nettcpconnection': return [LOOK, t('cmd.checkNetwork')]
    case 'pdftotext': return [RUN, on('cmd.readPdfTarget', 'cmd.readPdf', files.filter((f) => /\.pdf$/i.test(f)))]
    case 'rm': case 'del': case 'rmdir': case 'remove-item': return [ALERT, on('cmd.deleteTarget', 'cmd.deleteFiles', files)]
    case 'cp': case 'copy': case 'copy-item': case 'robocopy': return [CHANGE, on('cmd.copyTarget', 'cmd.copyFiles', files.slice(0, 1))]
    case 'mv': case 'move': case 'move-item': case 'rename-item': return [CHANGE, on('cmd.moveTarget', 'cmd.moveFiles', files.slice(0, 1))]
    case 'mkdir': return [RUN, t('cmd.createFolder')]
    case 'set-content': case 'out-file': case 'add-content': return [CHANGE, on('cmd.writeTarget', 'cmd.writeAnyFile', files)]
    case 'taskkill': case 'kill': case 'stop-process': return [CHANGE, t('cmd.stopProcess')]
    case 'curl': case 'wget': case 'invoke-webrequest': case 'invoke-restmethod': return [RUN, t('cmd.callWeb')]
    case 'gh': return [RUN, t('cmd.github')]
    case 'ssh': return [RUN, t('cmd.ssh')]
    case 'npm': case 'pnpm': case 'yarn': case 'pip': case 'winget': case 'brew': case 'apt': case 'apt-get': {
      const sub = plain[0] ?? ''
      if (/^(install|i|ci|add)$/.test(sub)) return [CHANGE, t('cmd.installPackages')]
      if (sub === 'test' || plain[1] === 'test') return [RUN, t('cmd.runTests')]
      return [RUN, t('cmd.runTarget', { target: sub === 'run' && plain[1] ? plain[1] : name })]
    }
    case 'pytest': case 'vitest': return [RUN, t('cmd.runTests')]
    case 'python': case 'python3': case 'py': case 'node': case 'bash': case 'sh': case 'zsh': case 'powershell': case 'pwsh': {
      if (args.includes('-m') && /^(pytest|unittest)$/.test(args[args.indexOf('-m') + 1])) return [RUN, t('cmd.runTests')]
      if (args.includes('--check') || args.includes('py_compile')) return [LOOK, t('cmd.checkSyntax')]
      if (args.some((a) => /^-(c|e|command|)$/i.test(a))) return [RUN, t('cmd.runScript')]
      return (script && runScript()) || [RUN, t('cmd.runScript')]
    }
    case 'orca': return [RUN, t('cmd.controlOrca')]
    case 'wsl': return [RUN, t('cmd.runWsl')]
    case 'sleep': case 'start-sleep': return [0, t('cmd.wait')]
    default: return /\.(py|m?js|sh|ps1)$/i.test(words[0]) ? [RUN, t('cmd.runTarget', { target: fileName(words[0]) })] : null
  }
}

function describeCommand(command) {
  // PowerShell launched with its command inside quotes: unwrap and describe the inner command.
  const wrapped = /^\s*(?:"[^"]*(?:pwsh|powershell)(?:\.exe)?"|(?:pwsh|powershell)(?:\.exe)?)\s+(?:-(?!c)\w+\s+(?:Bypass\s+)?)*-c(?:ommand)?\s+(['"])([\s\S]*)\1\s*$/i.exec(command)
  if (wrapped) return describeCommand(wrapped[2].replace(/'"'(?:"'"')?/g, "'").replace(/\\(["$])/g, '$1'))
  // Heredoc and here-string bodies are data, not commands.
  const source = command.replace(/@(['"])\r?\n?[\s\S]*?(?:\n\1@|$)\s*\|?/g, '').replace(/<<-?\s*(['"]?)(\w+)\1([^\n]*)\n[\s\S]*?\n\s*\2(?=\s|\)|$)/g, '$3')
  const quoted = []
  const masked = source.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, (q) => `\u0001${quoted.push(q.slice(1, -1)) - 1}\u0002`)
  const unmask = (w) => w.replace(/\u0001(\d+)\u0002/g, (m, n) => quoted[n])
  const vars = new Map()
  const found = []
  for (const statement of masked.split(/;|&&|\|\||\n/)) {
    statement.split('|').forEach((stage, index) => {
      let text = stage.trim().replace(/^(?:(?:(?:do|then|else|if|while|until|time)(?=\s)|[!&({])\s*)+/, '')
      let assign
      while ((assign = /^(?:export\s+)?([A-Za-z_]\w*)=(\S*)\s*/.exec(text)) && !assign[2].startsWith('$(')) {
        vars.set(assign[1], unmask(assign[2]))
        text = text.slice(assign[0].length)
      }
      text = text
        .replace(/^\w+=\$\(/, '')
        .replace(/^(?:timeout\s+(?:-\S+\s+)*\S+|nohup|xargs(?:\s+-\S+)*)\s+/, '')
        .replace(/\d?>&\d|\d>\s*\S+/g, '')
        .replace(/>+/g, ' $& ')
      const words = text.split(/\s+/).filter(Boolean).map(unmask)
      if (!words.length) return
      const variable = /^\$\{?(\w+)\}?$/.exec(words[0])
      if (variable) words.splice(0, 1, ...(vars.get(variable[1]) ?? '').split(/\s+/).filter(Boolean))
      if (!words.length) return
      const phrase = describeStage(words, vars)
      // After a pipe, readers only trim what came before.
      if (phrase && (index === 0 || phrase[0] >= CHANGE)) found.push(phrase)
    })
  }
  const best = [...new Map(found.map((f) => [f[1], f])).values()].sort((a, b) => b[0] - a[0]).slice(0, 2)
  if (!best.length) return ''
  if (best.length === 1) return best[0][1]
  const lowerSecond = ['en', 'es', 'pt-BR', 'fr', 'ru'].includes(activeLocale)
  const second = lowerSecond ? best[1][1].charAt(0).toLowerCase() + best[1][1].slice(1) : best[1][1]
  return t('cmd.join', { a: best[0][1], b: second })
}

function stepTitle(name, input) {
  const file = fileName(input.file_path ?? input.path ?? input.edits?.[0]?.file_path)
  const query = input.query ?? input.search_queries?.[0] ?? input.objective ?? input.pattern
  if (/^(Agent|Task|invoke_subagent)$/.test(name)) return t('step.launchSubagent', { name: input.description ?? input.Role ?? '' })
  if (input.description) return String(input.description)
  if (/^(Read|read_file|view_file)$/.test(name)) return t('step.read', { target: file })
  if (/^(Edit|edit_file|MultiEdit)$/.test(name)) return t('step.edit', { target: file })
  if (/^(Write|write_file)$/.test(name)) return t('step.write', { target: file })
  if (/^(Grep|Glob|grep_search)$/.test(name)) return t('step.searchInFiles', { query: query ?? '' })
  if (name === 'ToolSearch') return t('step.prepareTools')
  if (name === 'Skill') return t('step.useSkill', { name: input.skill ?? '' })
  if (/web_?search|search_web/i.test(name)) return t('step.searchWeb', { query: query ?? '' })
  const url = input.url ?? input.urls?.[0]
  if (url) return t('step.openUrl', { url: String(url).replace(/^https?:\/\/(www\.)?/, '') })
  if (input.command) {
    const command = Array.isArray(input.command) ? input.command.join(' ') : String(input.command)
    return describeCommand(command) || commandGist(command)
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name)
  if (!mcp) return name
  const server = mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')
  return `${server}: ${mcp[2].replace(`${mcp[1]}_`, '').replace(/_/g, ' ')}`
}

function stepOf(id, body) {
  const input = body?.input && typeof body.input === 'object' ? body.input : {}
  const name = String(body?.name ?? 'tool')
  const command = Array.isArray(input.command) ? input.command.join(' ') : input.command
  const detail = String(command ?? (Object.keys(input).length ? JSON.stringify(input, null, 2) : ''))
  return {
    id,
    type: 'action',
    text: stepTitle(name, input).replace(/\s+/g, ' ').trim().slice(0, 200) || name,
    detail: detail.length > 2000 ? `${detail.slice(0, 2000)}\n…` : detail,
    raw: !!command && !input.description && !describeCommand(String(command)),
    state: body?.state === 'failed' ? 'failed' : body?.state === 'running' ? 'running' : 'done',
  }
}

function normalizeState(raw) {
  const s = String(raw ?? '').toLowerCase()
  if (['working', 'running', 'starting', 'in_progress', 'dispatched', 'active'].includes(s)) return 'working'
  if (['waiting', 'blocked', 'needs_you', 'coordinator'].includes(s)) return 'waiting'
  if (['failed', 'error', 'circuit_broken', 'unexpected'].includes(s)) return 'failed'
  if (['stopped', 'cancelled', 'canceled', 'abandoned'].includes(s)) return 'stopped'
  if (['completed', 'done', 'succeeded', 'idle'].includes(s)) return 'done'
  return 'done'
}

// Read metadata for orchestration runs/workers from orchestration.db (read-only).
function readOrchestrationMeta() {
  return (
    withReadOnlyDb(ORCH_DB_PATH, (db) => {
      const byDispatch = new Map()
      const runs = new Map()
      try {
        for (const r of db
          .prepare('SELECT id, objective, coordinator_orca_session_id, updated_at FROM runs')
          .all()) {
          runs.set(r.id, r)
        }
      } catch {
        // ignore
      }
      try {
        for (const d of db
          .prepare('SELECT dispatch_id, source, state, changed_at, model, reason FROM worker_dock_facts')
          .all()) {
          byDispatch.set(d.dispatch_id, {
            parentSessionId: d.source || null,
            dockState: d.state || null,
            changedAt: Number(d.changed_at || 0),
            model: d.model || null,
            reason: d.reason || null,
          })
        }
      } catch {
        // ignore
      }
      try {
        for (const t of db.prepare('SELECT id, run_id, title, status FROM tasks').all()) {
          if (!byDispatch.has(`task:${t.id}`)) {
            byDispatch.set(`task:${t.id}`, { title: t.title, runId: t.run_id, status: t.status })
          }
        }
      } catch {
        // ignore
      }
      return { byDispatch, runs }
    }) ?? { byDispatch: new Map(), runs: new Map() }
  )
}

// Read session titles / metadata from agent_session_records (read-only).
function readSessionRecords(sessionIds) {
  if (!sessionIds.length) return new Map()
  return (
    withReadOnlyDb(AGENT_DB_PATH, (db) => {
      const out = new Map()
      const stmt = db.prepare('SELECT record_json FROM agent_session_records WHERE session_id = ?')
      for (const sid of sessionIds) {
        try {
          const row = stmt.get(sid)
          if (!row?.record_json) continue
          const rec = JSON.parse(row.record_json)
          out.set(sid, {
            title: rec.conversationName || '',
            provider: rec.provider || '',
            model: rec.options?.model || '',
            updatedAt: Number(rec.updatedAt || rec.createdAt || 0),
            createdAt: Number(rec.createdAt || 0),
            workspaceId: rec.location?.workspaceId || '',
            lastTurnState: rec.lastTurn?.state || '',
          })
        } catch {
          // ignore
        }
      }
      return out
    }) ?? new Map()
  )
}

// Read native subagents (Claude Agent / Codex / etc.) recorded in journal_items for parent sessions.
function readNativeSubagentsForSessions(parentSessionIds) {
  if (!parentSessionIds.length) return []
  return (
    withReadOnlyDb(AGENT_DB_PATH, (db) => {
      // Orca may index several names for one item. Deduplicate before applying the parent limit.
      let indexed
      try {
        indexed = db.prepare(
          `SELECT j.item_id, j.payload_json, j.sequence
           FROM (SELECT DISTINCT session_id, epoch, item_id FROM journal_item_subagent_names WHERE session_id = ?) n
           CROSS JOIN journal_items j USING (session_id, epoch, item_id)
           WHERE j.subagent_row = 1 AND (j.hidden IS NULL OR j.hidden = 0)
           ORDER BY j.sequence DESC, j.epoch, j.ordinal LIMIT 25`,
        )
      } catch {
        // Hosts without the names table still support the original journal query.
      }
      const stmt = db.prepare(
        `SELECT item_id, payload_json, sequence
         FROM journal_items
         WHERE session_id = ? AND subagent_row = 1 AND (hidden IS NULL OR hidden = 0)
         ORDER BY sequence DESC
         LIMIT 25`,
      )
      const list = []
      for (const parentSessionId of parentSessionIds) {
        let rows = []
        try {
          rows = (indexed || stmt).all(parentSessionId)
        } catch {
          rows = []
        }
        for (const r of rows) {
          try {
            const parsed = JSON.parse(r.payload_json)
            const subBlock = (parsed?.body?.blocks ?? []).find((b) => b.type === 'subagent')
            if (!subBlock?.id) continue
            list.push({
              id: `sub:${parentSessionId}:${subBlock.id}`,
              kind: 'subagent',
              parentSessionId,
              subagentId: subBlock.id,
              run: subBlock.run || '',
              sequence: r.sequence,
              title: subBlock.label || 'Subagent',
              agent: subBlock.agentType || 'subagent',
              model: subBlock.model || '',
              state: normalizeState(subBlock.state),
              tokens: Number(subBlock.tokens || 0) || null,
              startedAt: Number(subBlock.startedAt || parsed.observedAt || 0),
              updatedAt: Number(subBlock.settledAt || subBlock.startedAt || parsed.observedAt || 0),
              lastMessage: subBlock.lastMessage || '',
              isHiddenWorkspace: true,
              canReply: false,
              canStop: false,
            })
          } catch {
            // ignore
          }
        }
      }
      return list
    }) ?? []
  )
}

// The prompt lives in the parent's launch call, not in the subagent's own rows.
function remember(map, key, value, limit) {
  map.delete(key)
  map.set(key, value)
  while (map.size > limit) map.delete(map.keys().next().value)
}

const promptCache = new Map() // item id -> prompt text
function readNativeSubagentPrompt(item) {
  const cached = promptCache.get(item.id)
  if (cached) return cached
  // Codex threads use a UUID as run id and store the prompt encrypted.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(item.run)) {
    return t('prompt.codexEncrypted')
  }
  const prompt =
    withReadOnlyDb(AGENT_DB_PATH, (db) => {
      const rows = db
        .prepare(
          `SELECT payload_json
           FROM journal_items
           WHERE session_id = ? AND kind = 'tool-call' AND sequence < ?
           ORDER BY sequence DESC
           LIMIT 400`,
        )
        .all(item.parentSessionId, item.sequence)
      const calls = rows
        .map((r) => JSON.parse(r.payload_json)?.body ?? {})
        .filter((b) => b.name === 'Agent' || b.name === 'Task' || b.name === 'invoke_subagent')
      const exact = calls.find((b) => b.callId && b.callId === item.run)
      const sameName = calls.filter((b) => (b.input?.description || b.input?.Role) === item.title)
      const call = exact ?? (sameName.length === 1 ? sameName[0] : null)
      return String(call?.input?.prompt ?? call?.input?.Prompt ?? '').trim()
    }) || ''
  if (prompt) remember(promptCache, item.id, prompt, 200)
  return prompt
}

// Read detailed steps for a native subagent from journal_items.producer_agent_id.
function readNativeSubagentBlocks(parentSessionId, subagentId, summaryItem) {
  const blocks = []
  const rows =
    withReadOnlyDb(AGENT_DB_PATH, (db) => {
      return db
        .prepare(
          `SELECT item_id, kind, message_role, payload_json, sequence
           FROM journal_items
           WHERE session_id = ? AND producer_agent_id = ? AND (hidden IS NULL OR hidden = 0)
           ORDER BY sequence ASC, sequence_index ASC
           LIMIT 250`,
        )
        .all(parentSessionId, subagentId)
    }) ?? []

  for (const r of rows) {
    try {
      const parsed = JSON.parse(r.payload_json)
      const body = parsed?.body ?? {}
      if (body.kind === 'message' && body.role === 'user') {
        const t = cleanProtocolNoise(textOf(body))
        if (t) blocks.push({ id: r.item_id, type: 'prompt', text: t })
      } else if (body.kind === 'message' && body.role === 'reasoning') {
        const t = textOf(body)
        if (t) blocks.push({ id: r.item_id, type: 'reasoning', text: t })
      } else if (body.kind === 'message' && body.role === 'assistant') {
        const t = textOf(body)
        if (t) blocks.push({ id: r.item_id, type: 'assistant', text: t })
      } else if (body.kind === 'tool-call') {
        blocks.push(stepOf(r.item_id, body))
      }
    } catch {
      // ignore
    }
  }

  // Orca keeps the last message flattened and cut, so compare only its beginning.
  const flat = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const last = flat(summaryItem?.lastMessage)
  if (last && !blocks.some((b) => b.type === 'assistant' && flat(b.text) === last)) {
    blocks.push({ id: `summary:${subagentId}`, type: 'assistant', text: summaryItem.lastMessage })
  }
  return blocks
}

// Extract Antigravity invoke_subagent tool calls from parent session history.
export function sameRun(native, history) {
  if (native.run && history.subagentId) return native.run === history.subagentId
  if (native.subagentId && native.subagentId === history.subagentId) return true
  return Boolean(native.title && native.title === history.title &&
    native.startedAt && history.updatedAt && Math.abs(native.startedAt - history.updatedAt) < 120000)
}

function extractAgySubagentsFromHistory(parentSessionId, items) {
  if (!parentSessionId || !Array.isArray(items)) return []
  const byCallId = new Map()
  const resultsByCallId = new Map()

  for (const item of items) {
    const body = item?.body ?? {}
    if (body.kind === 'tool-call' && body.name === 'invoke_subagent') {
      const callId = body.callId || item.itemId
      const input = body.input ?? {}
      byCallId.set(callId, {
        id: `agy:${parentSessionId}:${callId}`,
        kind: 'subagent',
        parentSessionId,
        subagentId: callId,
        title: input.Role || input.TypeName || 'Subagent',
        agent: 'antigravity',
        model: input.Model || '',
        prompt: String(input.Prompt ?? ''),
        state: 'working',
        updatedAt: Number(item.observedAt || 0),
        isHiddenWorkspace: true,
        canReply: false,
        canStop: false,
      })
    } else if (body.kind === 'message' && body.role === 'tool') {
      for (const blk of body.blocks ?? []) {
        if (blk.type === 'tool-result' && blk.callId) {
          resultsByCallId.set(blk.callId, String(blk.output ?? blk.text ?? ''))
        }
      }
    }
  }

  const out = []
  for (const [callId, entry] of byCallId) {
    const resText = resultsByCallId.get(callId)
    if (resText !== undefined) {
      entry.resultText = resText
      entry.state = /error|failed/i.test(resText) ? 'failed' : 'done'
    }
    out.push(entry)
  }
  return out.reverse()
}

// Background commands: the live roster comes from Orca itself; the journal only adds command text and past runs.
const OUTPUT_TAIL_BYTES = 24000
const commandLaunchCache = new Map()

function commandState(raw) {
  const s = String(raw ?? '').toLowerCase()
  if (s === 'done' || s === 'completed') return 'done'
  if (s === 'blocked' || s === 'failed' || s === 'error') return 'failed'
  if (s === 'working' || s === 'monitoring' || s === 'running') return 'working'
  return 'stopped'
}

function readCommandLaunch(sessionId, toolUseId) {
  if (!toolUseId) return null
  const key = JSON.stringify([sessionId, toolUseId])
  const cached = commandLaunchCache.get(key)
  if (cached && Date.now() < cached.until) return cached.value
  const row = withReadOnlyDb(AGENT_DB_PATH, (db) =>
    db
      .prepare(
        `SELECT payload_json FROM journal_items
         WHERE session_id = ? AND epoch = (SELECT epoch FROM journal_chat_state WHERE session_id = ?)
           AND kind = 'tool-call' AND hidden = 0 AND instr(item_id, ?) > 0
         ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(sessionId, sessionId, toolUseId),
  )
  if (!row) {
    remember(commandLaunchCache, key, { value: null, until: Date.now() + 10000 }, 200)
    return null
  }
  try {
    const body = JSON.parse(row.payload_json)?.body ?? {}
    const outputFile = /Output is being written to: (.+?\.output)/.exec(String(body.output?.head ?? ''))?.[1] || ''
    const launch = { command: String(body.input?.command ?? ''), outputFile }
    remember(commandLaunchCache, key, { value: launch, until: outputFile ? Infinity : Date.now() + 10000 }, 200)
    return launch
  } catch {
    return null
  }
}

function readFinishedCommands(sessionId) {
  return (
    withReadOnlyDb(AGENT_DB_PATH, (db) =>
      db
        .prepare(
          `SELECT payload_json FROM journal_items
           WHERE session_id = ? AND epoch = (SELECT epoch FROM journal_chat_state WHERE session_id = ?)
             AND kind = 'message' AND hidden = 0 AND item_id LIKE 'orca:claude-background-task%'
           ORDER BY ordinal DESC LIMIT 15`,
        )
        .all(sessionId, sessionId)
        .map((r) => (JSON.parse(r.payload_json)?.body?.blocks ?? []).find((b) => b.type === 'background-task'))
        .filter((b) => b?.settledAt),
    ) ?? []
  )
}

function readOutputTail(file) {
  if (!file) return null
  let fd = null
  try {
    fd = openSync(file, 'r')
    const { size } = fstatSync(fd)
    const length = Math.min(size, OUTPUT_TAIL_BYTES)
    const buf = Buffer.alloc(length)
    readSync(fd, buf, 0, length, size - length)
    const text = buf
      .toString('utf8')
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/[^\n]*\r(?!\n)/g, '')
      .trim()
    return { size, text: size > length ? text.slice(text.indexOf('\n') + 1) : text }
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

export default async function activate(orca) {
  let preview = null
  function rememberList(listing, snap) {
    if (listing && listing === uiCache.data && uiCache.at && !snap.selectedId && snap.items) {
      preview = { at: Date.now(), scope: scope(listing), snap }
    }
    return snap
  }
  let stopped = false
  const waiters = new Set()
  function wake() {
    for (const fn of waiters) fn()
    waiters.clear()
  }
  function sleepOrWake(ms, signal) {
    return new Promise((resolve) => {
      if (stopped || signal?.aborted) return resolve()
      const done = () => {
        clearTimeout(timer)
        waiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  let uiCache = { at: 0, data: null }
  const transcriptCache = new Map() // key -> { at, blocks, working }
  let lastStatusKey = ''
  let statusBarInFlight = false
  let statusDebounce = null

  function invalidateUi() {
    uiCache.at = 0
  }

  function refreshLocale() {
    const next = resolveLocale({ setting: languageSetting, navigatorLanguages: panelLocales })
    if (next === activeLocale) return false
    activeLocale = next
    t = createTranslator(activeLocale)
    transcriptCache.clear()
    lastStatusKey = ''
    wake()
    scheduleStatusBar(150)
    return true
  }

  async function loadSettings() {
    if (!orca.settings?.get) return
    try {
      const raw = await orca.settings.get()
      if (typeof raw?.hiddenWorktreeSuffixes === 'string') {
        hiddenWorktreeSuffixes = parseSuffixes(raw.hiddenWorktreeSuffixes)
      }
      if (typeof raw?.language === 'string') {
        languageSetting = raw.language
      }
      refreshLocale()
    } catch (error) {
      orca.log?.(`settings.get error: ${error?.message ?? error}`)
    }
  }

  await loadSettings()
  if (orca.settings?.onDidChange) {
    try {
      orca.settings.onDidChange(async () => {
        await loadSettings()
        preview = null
        invalidateUi()
        wake()
        scheduleStatusBar(150)
      })
    } catch {
      // Optional settings change hook.
    }
  }

  async function getUiState() {
    if (uiCache.data && Date.now() - uiCache.at < 1000) return uiCache.data
    try {
      const [winRes, tabsRes] = await Promise.all([
        rpcCall('window.list', {}),
        rpcCall('session.tabs.listAll', {}),
      ])
      const windows = winRes?.windows ?? []
      const win =
        windows.find((w) => w.focused && w.live) ??
        windows.find((w) => w.windowKey === 'main' && w.live) ??
        windows.find((w) => w.live) ??
        null
      const wsKey = win?.view?.activeWorkspace?.workspaceKey ?? ''
      const snapshots = tabsRes?.snapshots ?? []
      const snap = wsKey ? snapshots.find((s) => norm(s.worktree) === norm(wsKey)) ?? null : null
      const activeGroup = snap ? (snap.tabGroups ?? []).find((g) => g.id === snap.activeGroupId) : null
      const activeTabId = activeGroup?.activeTabId ?? snap?.activeTabId ?? null
      const activeTab = snap
        ? (snap.tabs ?? []).find((t) => t.id === activeTabId) ?? (snap.tabs ?? []).find((t) => t.isActive) ?? null
        : null
      const data = {
        wsKey,
        snapshots,
        activeTab,
        activeSessionId: activeTab?.type === 'agent-session' ? activeTab.sessionId : null,
        activeTitle: activeTab?.title || '',
      }
      uiCache = { at: Date.now(), data }
      return data
    } catch (error) {
      orca.log?.(`uiState: ${error?.code ?? error}`)
      return uiCache.data
    }
  }

  if (orca.events?.on) {
    try {
      orca.events.on('workspace.changed', () => {
        invalidateUi()
        wake()
      })
      orca.events.on('agent.status.changed', () => {
        invalidateUi()
        wake()
      })
    } catch {
      // Optional event hooks; polling covers updates too.
    }
  }

  const rosterCache = new Map() // sessionId -> { at, tasks }
  async function liveCommandsOf(sessionId) {
    const cached = rosterCache.get(sessionId)
    if (cached && Date.now() - cached.at < 2000) return cached.tasks
    let tasks = []
    try {
      const { page } = await rpcCall('agentSession.history', { sessionId, direction: 'tail', limit: 1 })
      const roster = page?.backgroundTasks
      const toolUseIds = new Map((roster?.children ?? []).map((c) => [c.providerId, c.invocation?.invocationId]))
      tasks = (roster?.tasks ?? [])
        .filter((t) => !/agent/i.test(t.kind) && commandState(t.state) === 'working')
        .map((t) => ({ ...t, toolUseId: toolUseIds.get(t.id) || '' }))
    } catch {
      tasks = cached?.tasks ?? []
    }
    remember(rosterCache, sessionId, { at: Date.now(), tasks }, 80)
    return tasks
  }

  const finishedCache = new Map() // sessionId -> { liveKey, at, blocks }
  function finishedCommandsOf(sessionId, liveKey) {
    let cached = finishedCache.get(sessionId)
    if (!cached || cached.liveKey !== liveKey || Date.now() - cached.at > 5000) {
      cached = { liveKey, at: Date.now(), blocks: readFinishedCommands(sessionId) }
      remember(finishedCache, sessionId, cached, 40)
    }
    return cached.blocks
  }

  async function collectCommands(sessionIds, activeSessionId, openCommandSession, quick) {
    const out = []
    const rosters = await Promise.all(sessionIds.map(liveCommandsOf))
    sessionIds.forEach((parentSessionId, idx) => {
      const live = rosters[idx]
      const base = { kind: 'command', agent: 'command', model: '', parentSessionId, isHiddenWorkspace: true }
      for (const task of live) {
        const launch = quick ? null : readCommandLaunch(parentSessionId, task.toolUseId)
        const tail = readOutputTail(launch?.outputFile)
        out.push({
          ...base,
          id: `cmd:${parentSessionId}:${task.id}`,
          title: task.description || t('item.commandFallback'),
          state: 'working',
          toolUseId: task.toolUseId,
          updatedAt: Number(task.startedAt || 0),
          lastMessage: tail?.text.split('\n').pop().slice(0, 280) || '',
        })
      }
      if (parentSessionId !== activeSessionId && parentSessionId !== openCommandSession) return
      const liveIds = new Set(live.map((task) => task.id))
      for (const b of finishedCommandsOf(parentSessionId, [...liveIds].join())) {
        if (liveIds.has(b.taskId)) continue
        const code = /exit code (\d+)/.exec(b.summary || '')?.[1]
        out.push({
          ...base,
          id: `cmd:${parentSessionId}:${b.taskId}`,
          title: b.label || b.summary || t('item.unnamedCommand'),
          state: commandState(b.state),
          toolUseId: b.parentToolUseId || '',
          outputFile: b.outputFile || '',
          updatedAt: Number(b.settledAt),
          lastMessage: commandState(b.state) === 'failed' && code ? t('item.exitCode', { code }) : '',
        })
      }
    })
    return out
  }

  async function collectAll({ includeFinished = true, quick = false } = {}) {
    const ui = await getUiState()
    const activeSessionId = ui?.activeSessionId || null
    const snapshots = ui?.snapshots ?? []

    // Map sessionId -> tab info across all workspaces
    const tabBySession = new Map()
    const hiddenWorkspaceTabs = []
    const openChatTabs = []
    for (const snap of snapshots) {
      const hidden = isHiddenWorktree(snap.worktree)
      for (const tab of snap.tabs ?? []) {
        if (tab.type === 'agent-session' && tab.sessionId) {
          const info = { tab, worktree: snap.worktree, workspaceName: workspaceLabelOf(snap.worktree), hidden }
          tabBySession.set(tab.sessionId, info)
          if (hidden) hiddenWorkspaceTabs.push(info)
          else openChatTabs.push(info)
        }
      }
    }

    const orchMeta = readOrchestrationMeta()
    let workersRaw = []
    try {
      const wRes = await rpcCall('orchestration.workerList', {})
      workersRaw = wRes?.workers ?? []
    } catch {
      workersRaw = []
    }

    // Collect every session ID (workers + parents + open tabs) for one SQLite lookup
    const allSessionIds = new Set()
    for (const w of workersRaw) {
      const inc = String(w.resource?.endpointIncarnation ?? '')
      if (inc.startsWith('structured:')) allSessionIds.add(inc.slice('structured:'.length))
      const dock = orchMeta.byDispatch.get(w.dispatchId)
      const runMeta = orchMeta.runs.get(w.runId)
      if (dock?.parentSessionId) allSessionIds.add(dock.parentSessionId)
      if (runMeta?.coordinator_orca_session_id) allSessionIds.add(runMeta.coordinator_orca_session_id)
    }
    for (const ht of hiddenWorkspaceTabs) allSessionIds.add(ht.tab.sessionId)
    for (const ot of openChatTabs) allSessionIds.add(ot.tab.sessionId)
    if (activeSessionId) allSessionIds.add(activeSessionId)

    const recordsById = readSessionRecords([...allSessionIds])

    const parentTitleOf = (sid) => {
      if (!sid) return ''
      const t = tabBySession.get(sid)
      const r = recordsById.get(sid)
      return t?.tab?.title || r?.title || ''
    }

    const items = []
    const seenSessions = new Set()

    // 1. Orchestration workers (live & recent)
    for (const w of workersRaw) {
      const inc = String(w.resource?.endpointIncarnation ?? '')
      const sessionId = inc.startsWith('structured:') ? inc.slice('structured:'.length) : null
      if (sessionId) seenSessions.add(sessionId)
      const tabInfo = sessionId ? tabBySession.get(sessionId) : null
      const rec = sessionId ? recordsById.get(sessionId) : null
      const dock = orchMeta.byDispatch.get(w.dispatchId)
      const taskMeta = orchMeta.byDispatch.get(`task:${w.taskId}`)
      const runMeta = orchMeta.runs.get(w.runId)

      const parentSessionId = dock?.parentSessionId || runMeta?.coordinator_orca_session_id || null
      const terminalState = String(w.terminalState || w.projection?.resource?.state || '').toLowerCase()
      const outcomeRaw = String(w.projection?.outcome || w.workerState || '').toLowerCase()
      const isSettled =
        w.projection?.stage?.detail === 'settled' ||
        ['succeeded', 'completed', 'failed', 'stopped', 'cancelled', 'canceled', 'abandoned'].includes(outcomeRaw)
      const isReclaimable =
        !!w.dispatchId && (terminalState === 'reclaimable' || (isSettled && w.projection?.liveness?.verdict === 'live'))
      const activity = w.projection?.stage?.activity || w.projection?.outcome || w.workerState
      const tabState = tabInfo?.tab?.chatStatus?.state
      const state = isSettled ? normalizeState(outcomeRaw || 'done') : normalizeState(tabState || activity)
      const title =
        rec?.title ||
        tabInfo?.tab?.title ||
        taskMeta?.title ||
        runMeta?.objective ||
        t('item.workerFallback', { id: String(w.dispatchId || '').slice(0, 10) })

      const wt = w.resource?.worktreeId || tabInfo?.worktree || ''
      items.push({
        id: `worker:${w.dispatchId}`,
        kind: 'worker',
        dispatchId: w.dispatchId,
        taskId: w.taskId || null,
        runId: w.runId || null,
        runObjective: runMeta?.objective || '',
        sessionId,
        parentSessionId,
        parentTitle: parentTitleOf(parentSessionId),
        fromActiveChat: !!activeSessionId && parentSessionId === activeSessionId,
        isCurrentChat: !!activeSessionId && sessionId === activeSessionId,
        title,
        agent: w.projection?.provider?.id || rec?.provider || tabInfo?.tab?.agent || 'agent',
        model: w.projection?.provider?.model || dock?.model || rec?.model || '',
        state,
        updatedAt: Number(
          tabInfo?.tab?.chatStatus?.updatedAt ||
            w.projection?.evidence?.lastObservedAt ||
            dock?.changedAt ||
            rec?.updatedAt ||
            0,
        ),
        worktreeId: wt,
        workspaceName: workspaceLabelOf(wt),
        isHiddenWorkspace: isHiddenWorktree(wt),
        canReply: !!w.dispatchId && !isSettled,
        canStop: !isSettled && (state === 'working' || state === 'waiting'),
        canRelease: isReclaimable,
      })
    }

    // 2. Extra agent tabs living in configured background worktrees
    for (const { tab, worktree } of hiddenWorkspaceTabs) {
      if (!tab.sessionId || seenSessions.has(tab.sessionId)) continue
      seenSessions.add(tab.sessionId)
      const rec = recordsById.get(tab.sessionId)
      const state = normalizeState(tab.chatStatus?.state || 'done')
      items.push({
        id: `session:${tab.sessionId}`,
        kind: 'worker',
        dispatchId: null,
        sessionId: tab.sessionId,
        parentSessionId: null,
        parentTitle: '',
        fromActiveChat: false,
        isCurrentChat: false,
        title: tab.title || rec?.title || t('item.subagentFallback'),
        agent: tab.agent || rec?.provider || 'agent',
        model: rec?.model || '',
        state,
        updatedAt: Number(tab.chatStatus?.updatedAt || rec?.updatedAt || 0),
        worktreeId: worktree,
        workspaceName: workspaceLabelOf(worktree),
        isHiddenWorkspace: true,
        canReply: false,
        canStop: false,
      })
    }

    // 3. Open workspace chats across Orca (used to link parent chats and titles)
    for (const { tab, worktree, workspaceName } of openChatTabs) {
      if (!tab.sessionId || seenSessions.has(tab.sessionId)) continue
      seenSessions.add(tab.sessionId)
      const rec = recordsById.get(tab.sessionId)
      const state = normalizeState(tab.chatStatus?.state || rec?.lastTurnState || 'done')
      items.push({
        id: `chat:${tab.sessionId}`,
        kind: 'chat',
        dispatchId: null,
        sessionId: tab.sessionId,
        parentSessionId: null,
        parentTitle: '',
        fromActiveChat: !!activeSessionId && tab.sessionId === activeSessionId,
        isCurrentChat: !!activeSessionId && tab.sessionId === activeSessionId,
        title: tab.title || rec?.title || t('item.chatFallback'),
        agent: tab.agent || rec?.provider || 'agent',
        model: rec?.model || '',
        state,
        updatedAt: Number(tab.chatStatus?.updatedAt || rec?.updatedAt || 0),
        worktreeId: worktree,
        workspaceName,
        isHiddenWorkspace: false,
        canReply: false,
        canStop: false,
      })
    }

    // 4. Native subagents for open sessions (active + open chats)
    const subParentIds = [...new Set([activeSessionId, ...openChatTabs.map((o) => o.tab.sessionId)].filter(Boolean))]
    const nativeSubs = readNativeSubagentsForSessions(subParentIds)
    for (const s of nativeSubs) {
      const pInfo = tabBySession.get(s.parentSessionId)
      items.push({
        ...s,
        parentTitle: parentTitleOf(s.parentSessionId),
        workspaceName: pInfo?.workspaceName || t('workspace.subagents'),
        fromActiveChat: !!activeSessionId && s.parentSessionId === activeSessionId,
        isCurrentChat: false,
      })
    }

    if (activeSessionId && ui?.activeTab?.agent === 'antigravity') {
      try {
        const hist = await rpcCall('agentSession.history', {
          sessionId: activeSessionId,
          direction: 'tail',
          limit: 60,
        })
        const activeNativeSubs = nativeSubs.filter((s) => s.parentSessionId === activeSessionId)
        const agySubs = extractAgySubagentsFromHistory(activeSessionId, hist?.page?.items ?? [])
        for (const s of agySubs) {
          const alreadyTracked = activeNativeSubs.some(n => sameRun(n, s))
          if (alreadyTracked) continue
          items.push({
            ...s,
            parentTitle: parentTitleOf(activeSessionId),
            workspaceName: tabBySession.get(activeSessionId)?.workspaceName || t('workspace.currentChat'),
            fromActiveChat: true,
            isCurrentChat: false,
          })
        }
      } catch {
        // ignore
      }
    }

    // The badge counts only workers and subagents. Skip command history and output files.
    if (!includeFinished) return { allItems: items }

    // 5. Background commands: live ones from every busy chat, finished ones only from the chat on screen
    // or from the chat of the command being read, so its detail survives when it ends.
    const openCommandSession = selectedId?.startsWith('cmd:') ? selectedId.split(':')[1] : null
    const busy = [...hiddenWorkspaceTabs, ...openChatTabs]
      .filter((o) => o.tab.chatStatus?.workingMode === 'monitoring' || o.tab.chatStatus?.state === 'working')
      .map((o) => o.tab.sessionId)
    items.push(
      ...(await collectCommands([...new Set([activeSessionId, openCommandSession, ...busy].filter(Boolean))], activeSessionId, openCommandSession, quick)).map((c) => ({
        ...c,
        parentTitle: parentTitleOf(c.parentSessionId),
        workspaceName: tabBySession.get(c.parentSessionId)?.workspaceName || '',
        fromActiveChat: c.parentSessionId === activeSessionId,
        isCurrentChat: false,
      })),
    )

    for (const i of items) {
      const name = tabBySession.get(i.parentSessionId)?.workspaceName || ''
      i.parentWorkspaceName = name.startsWith('folder:') ? '' : name
    }

    // Sort: working/waiting first, then failed, then newest
    const weight = (st) => (st === 'working' ? 4 : st === 'waiting' ? 3 : st === 'failed' ? 2 : 0)
    items.sort(
      (a, b) =>
        weight(b.state) - weight(a.state) ||
        Number(!!b.fromActiveChat) - Number(!!a.fromActiveChat) ||
        (b.updatedAt || 0) - (a.updatedAt || 0),
    )

    return {
      activeSessionId,
      listing: ui,
      activeTitle: ui?.activeTitle || '',
      allItems: items,
    }
  }

  async function loadBlocksForItem(item) {
    if (!item) return { blocks: [], working: false }

    if ((item.kind === 'worker' || item.kind === 'chat') && item.sessionId) {
      const cached = transcriptCache.get(item.id)
      const ttl = item.state === 'working' || item.state === 'waiting' ? 600 : 2200
      if (cached && Date.now() - cached.at < ttl) {
        return { blocks: cached.blocks, working: cached.working }
      }
      try {
        const { page } = await rpcCall('agentSession.history', {
          sessionId: item.sessionId,
          direction: 'tail',
          limit: 160,
        })
        const rawItems = page?.items ?? []
        const working = !!page?.working || item.state === 'working'
        const blocks = []
        rawItems.forEach((entry, idx) => {
          const body = entry?.body ?? {}
          if (body.kind === 'message' && body.role === 'user') {
            const t = cleanProtocolNoise(textOf(body))
            if (t) blocks.push({ id: entry.itemId, type: 'prompt', text: t })
          } else if (body.kind === 'message' && body.role === 'reasoning') {
            const t = textOf(body)
            if (t) {
              blocks.push({
                id: entry.itemId,
                type: 'reasoning',
                text: t,
                live: working && idx === rawItems.length - 1,
              })
            }
          } else if (body.kind === 'message' && body.role === 'assistant') {
            const t = textOf(body)
            if (t) blocks.push({ id: entry.itemId, type: 'assistant', text: t })
          } else if (body.kind === 'tool-call') {
            blocks.push(stepOf(entry.itemId, body))
          }
        })
        const sliced = blocks.slice(-180)
        remember(transcriptCache, item.id, { at: Date.now(), blocks: sliced, working }, 40)
        return { blocks: sliced, working }
      } catch {
        return cached ? { blocks: cached.blocks, working: cached.working } : { blocks: [], working: false }
      }
    }

    if (item.kind === 'subagent' && item.id.startsWith('agy:')) {
      const blocks = []
      if (item.prompt) blocks.push({ id: `${item.id}:prompt`, type: 'prompt', text: cleanProtocolNoise(item.prompt) })
      if (item.resultText) blocks.push({ id: `${item.id}:res`, type: 'assistant', text: item.resultText })
      return { blocks, working: item.state === 'working' }
    }

    if (item.kind === 'subagent' && item.parentSessionId && item.subagentId) {
      const blocks = readNativeSubagentBlocks(item.parentSessionId, item.subagentId, item)
      const visible = blocks.slice(-180)
      if (!visible.some((b) => b.type === 'prompt')) {
        const prompt = readNativeSubagentPrompt(item)
        if (prompt) visible.unshift({ id: `${item.id}:prompt`, type: 'prompt', text: prompt })
      }
      return { blocks: visible, working: item.state === 'working' }
    }

    if (item.kind === 'command') {
      const launch = readCommandLaunch(item.parentSessionId, item.toolUseId)
      const tail = readOutputTail(item.outputFile || launch?.outputFile)
      const working = item.state === 'working'
      const empty = !tail
        ? t('output.unavailable')
        : working
          ? t('output.noneYet')
          : t('output.finishedEmpty')
      return {
        blocks: [
          { id: `${item.id}:prompt`, type: 'prompt', text: launch?.command || item.title },
          { id: `${item.id}:out:${tail?.size ?? 0}`, type: 'output', text: tail?.text || empty },
        ],
        working,
      }
    }

    return { blocks: [], working: false }
  }

  let selectedId = null

  function signatureOf(payload) {
    const itemsSig = payload.items
      .map((i) => {
        const msg = String(i.lastMessage || '')
        return `${i.id}:${i.state}:${i.canRelease ? 1 : 0}:${i.title}:${i.updatedAt}:${i.parentSessionId || ''}:${i.parentTitle}:${i.kind === 'command' ? msg : msg.length}`
      })
      .join('|')
    const blocksSig = payload.blocks
      .map((b) => `${b.id}:${b.text.length}:${b.live ? 1 : 0}:${b.state || ''}`)
      .join('|')
    return `${payload.locale || ''}#${payload.activeSessionId || ''}#${payload.selectedId || ''}#${itemsSig}#${blocksSig}`
  }

  function scope(ui) {
    return JSON.stringify([ui.wsKey, ui.activeSessionId, ui.snapshots.map(s =>
      [s.worktree, (s.tabs || []).map(tab => tab.sessionId)])])
  }

  async function buildSnapshot(quick = false) {
    const { listing, activeSessionId, activeTitle, allItems } = await collectAll({ quick })
    const chosen = selectedId ? allItems.find((i) => i.id === selectedId) ?? null : null
    if (selectedId && !chosen) selectedId = null

    const { blocks, working } = chosen ? await loadBlocksForItem(chosen) : { blocks: [], working: false }
    const trimmedBlocks = [...blocks]
    while (trimmedBlocks.length > 1 && JSON.stringify(trimmedBlocks).length > 750000) {
      trimmedBlocks.splice(0, Math.ceil(trimmedBlocks.length / 4))
    }

    const effectiveState = chosen
      ? chosen.canRelease
        ? chosen.state
        : working
          ? 'working'
          : chosen.state
      : 'done'

    const payload = {
      locale: activeLocale,
      i18n: getMessages(activeLocale),
      activeSessionId,
      activeTitle,
      selectedId,
      selected: chosen
        ? {
            id: chosen.id,
            kind: chosen.kind,
            title: chosen.title,
            agent: chosen.agent,
            model: chosen.model,
            state: effectiveState,
            tokens: chosen.tokens || null,
            dispatchId: chosen.dispatchId || null,
            sessionId: chosen.sessionId || null,
            parentSessionId: chosen.parentSessionId || null,
            parentTitle: chosen.parentTitle || '',
            workspaceName: chosen.workspaceName || '',
            isHiddenWorkspace: !!chosen.isHiddenWorkspace,
            fromActiveChat: !!chosen.fromActiveChat,
            isCurrentChat: !!chosen.isCurrentChat,
            canReply: !!chosen.canReply,
            canStop: !!(chosen.canStop || (!chosen.canRelease && chosen.kind === 'worker' && chosen.dispatchId && working)),
            canRelease: !!chosen.canRelease,
          }
        : null,
      items: allItems.filter((i) => i.kind !== 'chat').map((i) => ({
        id: i.id,
        kind: i.kind,
        dispatchId: i.dispatchId || null,
        title: i.title,
        agent: i.agent,
        model: i.model,
        state: i.state,
        sessionId: i.sessionId || null,
        parentSessionId: i.parentSessionId || null,
        parentTitle: i.parentTitle || '',
        workspaceName: i.workspaceName || '',
        runId: i.runId || null,
        runObjective: i.runObjective || '',
        fromActiveChat: !!i.fromActiveChat,
        isCurrentChat: !!i.isCurrentChat,
        isHiddenWorkspace: !!i.isHiddenWorkspace,
        canRelease: !!i.canRelease,
        lastMessage: String(i.lastMessage || '').slice(0, 280),
        parentWorkspaceName: i.parentWorkspaceName || '',
        updatedAt: i.updatedAt || 0,
      })),
      blocks: trimmedBlocks,
    }
    payload.sig = createHash('sha256').update(signatureOf(payload)).digest('hex')
    return rememberList(listing, payload)
  }

  orca.panels.handle('select', async (input) => {
    selectedId = input?.id || null
    if (selectedId) transcriptCache.delete(selectedId)
    wake()
    return { ok: true }
  })

  orca.panels.handle('send', async (input) => {
    const dispatchId = typeof input?.dispatchId === 'string' ? input.dispatchId : ''
    const text = String(input?.text ?? '').trim()
    if (!dispatchId || !text) return { ok: false, error: t('error.missingRecipientOrMessage') }
    if (!isValidDispatchId(dispatchId)) return { ok: false, error: t('error.invalidDispatchId') }
    try {
      await runOrcaCli(
        [
          'orchestration',
          'send',
          '--to',
          `dispatch:${dispatchId}`,
          '--subject',
          'Message from user',
          '--body-file',
          '-',
          '--type',
          'question',
          '--json',
        ],
        text,
      )
      transcriptCache.clear()
      wake()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  orca.panels.handle('stop', async (input) => {
    const dispatchId = typeof input?.dispatchId === 'string' ? input.dispatchId : ''
    if (!dispatchId) return { ok: false, error: t('error.cannotStop') }
    if (!isValidDispatchId(dispatchId)) return { ok: false, error: t('error.invalidDispatchId') }
    try {
      await runOrcaCli(['orchestration', 'worker-stop', '--dispatch', dispatchId, '--json'])
      transcriptCache.clear()
      invalidateUi()
      wake()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  orca.panels.handle('release', async (input) => {
    const dispatchId = typeof input?.dispatchId === 'string' ? input.dispatchId : ''
    if (!dispatchId) return { ok: false, error: t('error.cannotRelease') }
    if (!isValidDispatchId(dispatchId)) return { ok: false, error: t('error.invalidDispatchId') }
    try {
      await runOrcaCli(['orchestration', 'worker-release', '--dispatch', dispatchId, '--json'])
      transcriptCache.clear()
      invalidateUi()
      wake()
      scheduleStatusBar(150)
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error.message }
    }
  })

  orca.panels.handle('wait', async (input, { signal }) => {
    if (Array.isArray(input?.locales)) {
      const incoming = input.locales.filter((v) => typeof v === 'string' && v.trim())
      const prev = Array.isArray(panelLocales) ? panelLocales.join(',') : ''
      if (incoming.length && incoming.join(',') !== prev) {
        panelLocales = incoming
        refreshLocale()
      }
    }
    const lastSig = input?.sig || ''
    if (!lastSig && !selectedId && preview && Date.now() - preview.at < 15000) {
      invalidateUi()
      const ui = await getUiState()
      if (ui && uiCache.at && !selectedId && preview?.scope === scope(ui) && preview.snap.locale === activeLocale) {
        return preview.snap
      }
    }
    const until = Date.now() + 20000
    for (;;) {
      const snap = await buildSnapshot(!lastSig && !selectedId)

      if (stopped || snap.sig !== lastSig || Date.now() > until || signal?.aborted) {
        return snap
      }
      await sleepOrWake(1500, signal)
    }
  })

  // Status bar badge: visible only while >= 1 subagent/worker is actively running or waiting.
  async function updateStatusBar() {
    if (!orca.host.has('statusBar.update') || statusBarInFlight) return
    statusBarInFlight = true
    try {
      const { allItems } = await collectAll({ includeFinished: false })
      const working = allItems.filter(
        (i) => (i.kind === 'worker' || i.kind === 'subagent') && (i.state === 'working' || i.state === 'waiting'),
      )
      const count = working.length
      const text = count === 1 ? t('status.one') : t('status.many', { count })
      const key = `${activeLocale}|${count}|${text}` + JSON.stringify(working.map(w => [w.id, w.title, w.agent]))
      if (key === lastStatusKey) return
      await orca.host.call('statusBar.update', {
        id: 'activos',
        text,
        icon: 'bot',
        tone: count > 0 ? 'accent' : 'neutral',
        visible: count > 0,
        tooltip:
          count > 0
            ? working.map((w) => `${w.title} (${w.agent})`).join('\n')
            : t('status.noneActive'),
      })
      lastStatusKey = key
    } finally {
      statusBarInFlight = false
    }
  }

  function scheduleStatusBar(delayMs = 300) {
    if (!orca.host.has('statusBar.update')) return
    if (statusDebounce) return
    statusDebounce = setTimeout(() => {
      statusDebounce = null
      void updateStatusBar().catch(() => {})
    }, delayMs)
  }

  let dbWatchDebounce = null
  let dbWatcher = null
  if (existsSync(ORCA_DATA)) {
    try {
      dbWatcher = watch(ORCA_DATA, (_eventType, filename) => {
        const name = String(filename || '').toLowerCase()
        if (
          name !== 'orchestration.db' &&
          name !== 'orchestration.db-wal' &&
          name !== 'agent-session-domain.db' &&
          name !== 'agent-session-domain.db-wal'
        ) {
          return
        }
        if (dbWatchDebounce) return
        dbWatchDebounce = setTimeout(() => {
          dbWatchDebounce = null
          wake()
          scheduleStatusBar(350)
        }, 250)
      })
      dbWatcher.on('error', () => {})
    } catch {
      dbWatcher = null
    }
  }

  let statusInterval = null
  if (orca.host.has('statusBar.update')) {
    statusInterval = setInterval(() => void updateStatusBar().catch(() => {}), 5000)
    void updateStatusBar().catch(() => {})
  }

  cleanupActive = () => {
    stopped = true
    wake()
    if (statusInterval) clearInterval(statusInterval)
    if (statusDebounce) clearTimeout(statusDebounce)
    if (dbWatchDebounce) clearTimeout(dbWatchDebounce)
    try {
      dbWatcher?.close()
    } catch {
      // ignore
    }
    statusInterval = null
    statusDebounce = null
    dbWatchDebounce = null
    dbWatcher = null
  }
}

let cleanupActive = null
export function deactivate() {
  cleanupActive?.()
  commandLaunchCache.clear()
  cleanupActive = null
}

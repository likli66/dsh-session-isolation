/**
 * Session isolation — one folder per conversation, named after its title.
 *
 * Host half for DeepSeek Harness. Pure JavaScript ESM, no dependencies.
 *
 * What it does
 * - When a new top-level conversation starts, creates a folder under the
 *   isolation root and appends a `workspace-root/change` event so the
 *   conversation's working directory (projection, model context, file view)
 *   points at that folder.
 * - When the conversation title appears or changes (`session/title`), renames
 *   the folder to match the sanitized title and publishes the new path.
 * - When a managed conversation is resumed, returns to its folder and applies
 *   any pending title rename.
 *
 * What it deliberately leaves alone
 * - Forks, subagents, side conversations, rewind copies and pre-existing
 *   sessions; their working directory is inherited or historical.
 * - The conversation title itself (the folder follows the title, never the
 *   other way round).
 */
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const inject = ['workingDirectory', 'sessionTitle']

/** Default isolation root: `~/dsh-sessions` on every platform. */
export const DEFAULT_ROOT = path.join(os.homedir(), 'dsh-sessions')
export const MARKER_FILE = '.dsh-session-isolation.json'
const PLUGIN_ID = 'dsh-session-isolation'
const VERSION = 1
const MAX_BASE_CODE_POINTS = 60
const MAX_NAME_SUFFIX = 9999
const RETRY_DELAYS_MS = [1000, 3000, 8000, 20000, 45000, 90000]
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i
const WINDOWS = process.platform === 'win32'

/**
 * Turn a conversation title into one Windows-safe folder name.
 * Exported for tests and for anyone reading the rules.
 *
 * - controls and `<>:"/\|?*` become spaces, runs of whitespace collapse;
 * - trailing dots/spaces are removed (Windows silently strips them);
 * - the base is limited to 60 Unicode code points;
 * - reserved device names (CON, NUL, COM1, ...) get a leading underscore;
 * - an empty result falls back to `fallback`.
 */
export function sanitizeFolderName(title, fallback = '未命名会话') {
  let s = typeof title === 'string' ? title : ''
  s = s.normalize('NFC')
  s = s.replace(/[\u0000-\u001f\u007f]/g, ' ')
  s = s.replace(/[<>:"/\\|?*]/g, ' ')
  s = s.replace(/\s+/g, ' ').trim()
  s = s.replace(/[. ]+$/g, '')
  s = Array.from(s).slice(0, MAX_BASE_CODE_POINTS).join('')
  s = s.replace(/[. ]+$/g, '').trim()
  if (s === '' || s === '.' || s === '..') s = fallback
  if (WINDOWS_RESERVED.test(s)) s = '_' + s
  return s
}

function shortSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  const stripped = raw.replace(/^session-/i, '')
  const first = stripped.split('-')[0].slice(0, 8)
  return first || 'new'
}

function placeholderName(session) {
  return `新会话-${shortSessionId(session.id)}`
}

function normalizePath(p) {
  const resolved = path.resolve(p)
  return WINDOWS ? resolved.toLowerCase() : resolved
}

function isDirectChild(root, dir) {
  if (typeof dir !== 'string' || dir === '') return false
  const parent = normalizePath(root)
  const child = normalizePath(dir)
  return path.dirname(child) === parent && child !== parent
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** `base`, `base (2)`, `base (3)` ... all count as "already named for this title". */
function nameMatchesTitle(currentBase, base) {
  if (currentBase === base) return true
  const re = new RegExp(`^${escapeRegExp(base)}(?: \\(\\d+\\))?$`, WINDOWS ? 'i' : '')
  return re.test(currentBase)
}

async function lstatSafe(p) {
  try {
    return await fs.lstat(p)
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

async function readMarker(dir) {
  try {
    const raw = await fs.readFile(path.join(dir, MARKER_FILE), 'utf8')
    const data = JSON.parse(raw)
    if (data && data.plugin === PLUGIN_ID && typeof data.sessionId === 'string') return data
  } catch {
    // missing, unreadable or not ours — treated as "not managed"
  }
  return null
}

async function writeMarker(dir, data) {
  const target = path.join(dir, MARKER_FILE)
  const tmp = path.join(dir, `${MARKER_FILE}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`)
  try {
    await fs.writeFile(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    await fs.rename(tmp, target)
  } catch (error) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw error
  }
}

/** Create `root/base` or the first free `root/base (n)`; mkdir is the atomic reserve. */
async function createSessionDir(root, base) {
  await fs.mkdir(root, { recursive: true })
  for (let n = 1; n <= MAX_NAME_SUFFIX; n++) {
    const candidate = path.join(root, n === 1 ? base : `${base} (${n})`)
    try {
      await fs.mkdir(candidate)
      return candidate
    } catch (error) {
      if (error && error.code === 'EEXIST') continue
      throw error
    }
  }
  throw new Error(`no free folder name for "${base}"`)
}

/** Caller holds the cross-session rename gate. Returns the folder's new path. */
async function moveToFreeName(fromDir, base) {
  const parent = path.dirname(fromDir)
  for (let n = 1; n <= MAX_NAME_SUFFIX; n++) {
    const target = path.join(parent, n === 1 ? base : `${base} (${n})`)
    const targetNorm = normalizePath(target)
    const fromNorm = normalizePath(fromDir)
    if (targetNorm !== fromNorm) {
      const existing = await lstatSafe(target)
      if (existing) continue
    }
    try {
      if (target !== fromDir) await fs.rename(fromDir, target)
      return target
    } catch (error) {
      // Someone outside the plugin may have taken the name in the meantime:
      // try the next suffix only when the target really exists now.
      const existing = await lstatSafe(target).catch(() => null)
      if (existing && targetNorm !== fromNorm) continue
      throw error
    }
  }
  throw new Error(`no free folder name for "${base}"`)
}

export function apply(ctx, config) {
  const logger = ctx.logger
  const warn = (message, error) => {
    const detail = error ? `: ${error.message ?? String(error)}` : ''
    const text = `[dsh-session-isolation] ${message}${detail}`
    try {
      if (logger && typeof logger.warn === 'function') logger.warn(text)
      else console.warn(text)
    } catch {
      // logging must never break session startup
    }
  }

  let root
  try {
    const raw = typeof config?.root === 'string' && config.root.trim() !== '' ? config.root.trim() : DEFAULT_ROOT
    if (typeof config?.root === 'string' && config.root.trim() !== '' && !path.isAbsolute(raw)) {
      throw new Error('config.root must be an absolute path')
    }
    root = path.resolve(raw)
    if (path.parse(root).root === root) throw new Error('config.root must not be a drive or filesystem root')
  } catch (error) {
    warn('disabled — invalid isolation root', error)
    return
  }

  let disposed = false
  const locks = new WeakMap()
  const retryState = new WeakMap()
  const timers = new Set()
  let renameGate = Promise.resolve()

  const runGate = (fn) => {
    const result = renameGate.then(fn, fn)
    renameGate = result.then(() => undefined, () => undefined)
    return result
  }

  const runLocked = (session, fn) => {
    const previous = locks.get(session) ?? Promise.resolve()
    const result = previous.then(fn)
    const tail = result.then(() => undefined, () => undefined)
    locks.set(session, tail)
    tail.then(() => {
      if (locks.get(session) === tail) locks.delete(session)
    })
    return result
  }

  const clearRetry = (session) => {
    const state = retryState.get(session)
    if (!state) return
    if (state.timer) {
      clearTimeout(state.timer)
      timers.delete(state.timer)
    }
    retryState.delete(session)
  }

  const scheduleRetry = (session, attempt) => {
    if (disposed || attempt >= RETRY_DELAYS_MS.length) return
    clearRetry(session)
    const state = { timer: null }
    const timer = setTimeout(() => {
      timers.delete(timer)
      if (retryState.get(session) !== state) return
      retryState.delete(session)
      if (disposed) return
      runLocked(session, () => reconcileManaged(session, { retryAttempt: attempt + 1 })).catch((error) => {
        warn(`retry for session "${session.id}" failed`, error)
      })
    }, RETRY_DELAYS_MS[attempt])
    timer.unref?.()
    state.timer = timer
    retryState.set(session, state)
    timers.add(timer)
  }

  const readTitle = (session) => {
    try {
      const title = ctx.sessionTitle.get(session)?.title
      return typeof title === 'string' ? title : ''
    } catch {
      return ''
    }
  }

  /**
   * Publish a new local working directory without losing the execution host
   * selected on DSH 0.4+. `workingDirectory/change` without `host` would
   * switch tool calls back to the local machine, so carry the selection
   * forward explicitly. Older hosts do not expose `host(session)`.
   */
  const publishWorkingDirectory = (session, cwd) => {
    const host = typeof ctx.workingDirectory.host === 'function'
      ? ctx.workingDirectory.host(session)
      : undefined
    if (host) {
      session.append('workspace-root/change', { cwd, host: { id: host.id, cwd: host.cwd } })
    } else {
      session.append('workspace-root/change', { cwd })
    }
  }

  /**
   * Bring one already-managed session folder in line with its current title.
   * Caller holds the per-session lock. Never throws for filesystem failures:
   * the conversation must remain usable even when a rename is temporarily
   * blocked (for example by an open shell in the folder).
   */
  const reconcileManaged = async (session, { retryAttempt = 0 } = {}) => {
    let wd
    try {
      wd = ctx.workingDirectory.get(session)
    } catch (error) {
      warn(`could not read working directory for session "${session.id}"`, error)
      return false
    }
    if (!isDirectChild(root, wd)) return false
    const marker = await readMarker(wd)
    if (!marker || marker.sessionId !== session.id) return false

    const title = readTitle(session)
    if (!title || title === marker.title) {
      clearRetry(session)
      return true
    }
    const base = sanitizeFolderName(title, placeholderName(session))
    const fromDir = wd
    const now = new Date().toISOString()

    // Already carries this title's name (possibly with a collision suffix):
    // only refresh marker metadata, never rename `Title (2)` into `Title (3)`.
    if (nameMatchesTitle(path.basename(wd), base)) {
      try {
        await writeMarker(wd, { ...marker, title, updatedAt: now })
      } catch (error) {
        warn(`could not update marker title in "${wd}"`, error)
      }
      clearRetry(session)
      return true
    }

    let target
    try {
      target = await runGate(() => moveToFreeName(fromDir, base))
    } catch (error) {
      warn(`could not rename session folder "${fromDir}" to "${base}" — will retry`, error)
      scheduleRetry(session, retryAttempt)
      return false
    }

    // Publish the new path first. If the log rejects the event, put the folder
    // back so the projection never points at a path that does not exist.
    try {
      publishWorkingDirectory(session, target)
    } catch (error) {
      try {
        await runGate(() => fs.rename(target, fromDir))
      } catch (rollbackError) {
        warn(`session "${session.id}" folder moved to "${target}" but both publishing and rollback failed`, rollbackError)
      }
      warn(`could not publish new working directory "${target}" for session "${session.id}"`, error)
      scheduleRetry(session, retryAttempt)
      return false
    }

    try {
      await writeMarker(target, { ...marker, title, updatedAt: now })
    } catch (error) {
      // The folder already has a title-shaped name and the projection is
      // correct; a stale marker title is repaired on the next reconcile.
      warn(`could not update marker title in "${target}"`, error)
    }
    clearRetry(session)
    return true
  }

  const isolateNewSession = async (session) => {
    await runLocked(session, async () => {
      if (disposed) return
      let current
      try {
        current = ctx.workingDirectory.get(session)
      } catch (error) {
        warn(`could not read working directory for session "${session.id}"`, error)
        return
      }
      if (isDirectChild(root, current)) {
        const existing = await readMarker(current)
        if (existing && existing.sessionId === session.id) return
      }

      const title = readTitle(session)
      const base = sanitizeFolderName(title || placeholderName(session), placeholderName(session))
      let dir
      try {
        dir = await runGate(() => createSessionDir(root, base))
      } catch (error) {
        warn(`could not create an isolation folder for session "${session.id}"`, error)
        return
      }

      const now = new Date().toISOString()
      const marker = {
        plugin: PLUGIN_ID,
        version: VERSION,
        sessionId: session.id,
        title,
        createdAt: now,
        updatedAt: now,
      }
      try {
        await writeMarker(dir, marker)
      } catch (error) {
        warn(`could not write the isolation marker in "${dir}"`, error)
        await fs.rm(path.join(dir, MARKER_FILE), { force: true }).catch(() => {})
        await fs.rmdir(dir).catch(() => {})
        return
      }

      try {
        publishWorkingDirectory(session, dir)
      } catch (error) {
        warn(`could not switch session "${session.id}" to its folder "${dir}"`, error)
        await fs.rm(path.join(dir, MARKER_FILE), { force: true }).catch(() => {})
        await fs.rmdir(dir).catch(() => {})
        return
      }

      // A title may have been set while the folder was being created. That
      // title's session/event fired before the workspace pointed inside the
      // root (so it was ignored); catch up here before creation settles.
      const latestTitle = readTitle(session)
      if (latestTitle && latestTitle !== title) {
        await reconcileManaged(session)
      }
    })
  }

  const restoreResumedSession = async (session) => {
    await runLocked(session, async () => {
      if (disposed) return
      let wd
      try {
        wd = ctx.workingDirectory.get(session)
      } catch {
        return
      }
      if (!isDirectChild(root, wd)) return
      // reconcileManaged re-reads and validates the marker itself, so a
      // resume needs only one marker read rather than an extra check here.
      await reconcileManaged(session)
    })
  }

  ctx.on('agent/created', async (payload) => {
    try {
      if (disposed || !payload || !payload.agent) return
      const { agent, source } = payload
      const session = agent.session
      if (!session) return
      const header = session.header ?? {}
      // Only ordinary top-level conversations: no subagent/side/rewind origin,
      // and no inherited (fork) prefix.
      if (header.origin !== undefined) return
      if ((session.inheritedEventCount ?? 0) > 0) return
      if (source === 'startup') await isolateNewSession(session)
      else if (source === 'resume') await restoreResumedSession(session)
    } catch (error) {
      warn('unexpected failure while placing a session', error)
    }
  })

  ctx.on('session/event', (session, event) => {
    if (disposed || !event || event.type !== 'session/title') return
    let wd
    try {
      wd = ctx.workingDirectory.get(session)
    } catch {
      return
    }
    if (!isDirectChild(root, wd)) return
    clearRetry(session)
    runLocked(session, () => reconcileManaged(session)).catch((error) => {
      warn(`could not follow title change for session "${session.id}"`, error)
    })
  })

  ctx.on('session/disposed', (session) => {
    clearRetry(session)
  })

  // A title change renames the folder. Everyone else's working-directory
  // access (ensure/set, including the core prompt assembler) waits for that
  // in-flight rename before it stats the path, so it cannot observe the
  // folder missing or restore the original project directory by mistake.
  ctx.on('working-directory/access', async (request, next) => {
    const pending = request?.agent?.session ? locks.get(request.agent.session) : undefined
    if (pending) await pending
    return next()
  })

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      disposed = true
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    })
  }
}

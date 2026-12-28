import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply, sanitizeFolderName, DEFAULT_ROOT, MARKER_FILE } from '../index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TMP = path.join(HERE, '.tmp')
const DEFAULT_PROJECT = path.join(HERE, '.fake-project')
const PLUGIN_ID = 'dsh-session-isolation'
let sequence = 0

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

async function waitFor(check, { timeout = 4000, interval = 20, label = 'condition' } = {}) {
  const deadline = Date.now() + timeout
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(interval)
  }
  throw new Error(`timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`)
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function createHarness(t, { root, defaultDir = DEFAULT_PROJECT } = {}) {
  if (!root) {
    await fs.mkdir(TMP, { recursive: true })
    root = path.join(TMP, `run-${process.pid}-${++sequence}-${Date.now()}`)
  }
  const listeners = new Map()
  const warnings = []
  const states = new WeakMap()
  const hosts = new WeakMap()
  const titles = new WeakMap()
  const cleanups = []

  const ctx = {
    logger: { warn: (...args) => warnings.push(args.join(' ')) },
    workingDirectory: {
      get(session) {
        return states.has(session) ? states.get(session) : (session.header.cwd ?? defaultDir)
      },
      host(session) {
        return hosts.get(session)
      },
    },
    sessionTitle: {
      get(session) {
        const title = titles.get(session)
        return title === undefined ? undefined : { title }
      },
    },
    on(name, fn) {
      let list = listeners.get(name)
      if (!list) listeners.set(name, (list = []))
      list.push(fn)
      return () => {
        const i = list.indexOf(fn)
        if (i >= 0) list.splice(i, 1)
      }
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }

  const h = {
    root,
    defaultDir,
    ctx,
    warnings,
    listeners,
    titles,
    newSession({ id, cwd = defaultDir, inheritedEventCount = 0, origin } = {}) {
      const events = []
      const header = origin === undefined ? { cwd } : { cwd, origin }
      const session = {
        id: id ?? `session-${++sequence}aaaa-bbbb-cccc-dddd-eeeeeeeeeeee`,
        header,
        inheritedEventCount,
        events,
        failAppendTypes: new Set(),
        append(type, data) {
          if (session.failAppendTypes.has(type)) throw new Error(`append rejected: ${type}`)
          const event = { type, data }
          events.push(event)
          if (type === 'workspace-root/change') {
            states.set(session, data.cwd)
            if (data.host) hosts.set(session, data.host)
            else hosts.delete(session)
          }
          return [event]
        },
      }
      return session
    },
    getCwd(session) {
      return states.has(session) ? states.get(session) : (session.header.cwd ?? defaultDir)
    },
    setCwd(session, cwd) {
      states.set(session, cwd)
    },
    getHost(session) {
      return hosts.get(session)
    },
    setHost(session, host) {
      if (host) hosts.set(session, host)
      else hosts.delete(session)
    },
    setTitleSilently(session, title) {
      titles.set(session, title)
    },
    async emit(name, ...args) {
      for (const fn of [...(listeners.get(name) ?? [])]) await fn(...args)
    },
    async createAgent(session, source = 'startup') {
      await h.emit('agent/created', { agent: { session }, source })
    },
    async title(session, title) {
      titles.set(session, title)
      for (const fn of [...(listeners.get('session/event') ?? [])]) {
        fn(session, { type: 'session/title', data: { title, messageSeqs: [], source: { kind: 'user' } } })
      }
    },
    /** Drive our working-directory/access waterfall listener like the core does. */
    async access(session, end = async () => 'approved') {
      const chain = [...(listeners.get('working-directory/access') ?? [])]
      let index = 0
      const next = async () => {
        if (index < chain.length) {
          const fn = chain[index++]
          return await fn({ agent: { session }, path: null, signal: new AbortController().signal }, next)
        }
        return await end()
      }
      return await next()
    },
    async dispose() {
      for (const fn of cleanups.splice(0)) await fn()
    },
  }

  apply(ctx, { root })

  t.after(async () => {
    await h.dispose().catch(() => {})
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
    await fs.rmdir(TMP).catch(() => {})
  })
  return h
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

test('sanitizeFolderName: Windows-safe, readable, bounded and never empty', () => {
  assert.equal(sanitizeFolderName('项目：甲/乙?'), '项目：甲 乙')
  assert.equal(sanitizeFolderName('  a\t\nb   c  '), 'a b c')
  assert.equal(sanitizeFolderName('周报...  '), '周报')
  assert.equal(sanitizeFolderName('a<b>c:d"e|f*g\\h'), 'a b c d e f g h')
  assert.equal(sanitizeFolderName(''), '未命名会话')
  assert.equal(sanitizeFolderName('   ...  '), '未命名会话')
  assert.equal(sanitizeFolderName('..'), '未命名会话')
  assert.equal(sanitizeFolderName('CON'), '_CON')
  assert.equal(sanitizeFolderName('con'), '_con')
  assert.equal(sanitizeFolderName('nul.txt'), '_nul.txt')
  assert.equal(sanitizeFolderName('COM1'), '_COM1')
  assert.equal(sanitizeFolderName('LPT9'), '_LPT9')
  assert.equal(sanitizeFolderName('COM10'), 'COM10')
  assert.equal(sanitizeFolderName('CONSOLE'), 'CONSOLE')
  assert.equal(sanitizeFolderName('a'.repeat(200)).length, 60)
  const emoji = sanitizeFolderName('😀'.repeat(70))
  assert.equal(Array.from(emoji).length, 60)
  assert.equal(emoji, '😀'.repeat(60))
  assert.equal(sanitizeFolderName('', '新会话-abcd1234'), '新会话-abcd1234')
  assert.equal(sanitizeFolderName('normal', 'fallback'), 'normal')
  // Cutting at the 60-code-point limit must not leave trailing dots or spaces.
  assert.equal(sanitizeFolderName('x'.repeat(59) + '....y'), 'x'.repeat(59))
  assert.equal(sanitizeFolderName('x'.repeat(59) + '   y'), 'x'.repeat(59))
})

// ---------------------------------------------------------------------------
// New session lifecycle
// ---------------------------------------------------------------------------

test('new top-level session gets a placeholder folder, then follows its title', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-1234abcd-5678-90ab-cdef-1234567890ab' })

  assert.equal(h.getCwd(session), DEFAULT_PROJECT)
  await h.createAgent(session, 'startup')

  const placeholder = path.join(h.root, '新会话-1234abcd')
  assert.equal(h.getCwd(session), placeholder)
  assert.equal((await fs.stat(placeholder)).isDirectory(), true)
  assert.equal(session.events.length, 1)
  assert.deepEqual(session.events[0], { type: 'workspace-root/change', data: { cwd: placeholder } })

  const markerPath = path.join(placeholder, MARKER_FILE)
  const marker = await readJson(markerPath)
  assert.equal(marker.plugin, PLUGIN_ID)
  assert.equal(marker.version, 1)
  assert.equal(marker.sessionId, session.id)
  assert.equal(marker.title, '')
  assert.ok(marker.createdAt)
  assert.ok(marker.updatedAt)

  await h.title(session, '整理 周报/计划?')
  await h.access(session)

  const named = path.join(h.root, '整理 周报 计划')
  assert.equal(h.getCwd(session), named)
  assert.equal(await exists(placeholder), false)
  assert.equal(await exists(named), true)
  assert.equal((await fs.stat(named)).isDirectory(), true)
  assert.equal(session.events.length, 2)
  assert.deepEqual(session.events[1], { type: 'workspace-root/change', data: { cwd: named } })

  const updated = await readJson(path.join(named, MARKER_FILE))
  assert.equal(updated.title, '整理 周报/计划?')
  assert.equal(updated.sessionId, session.id)
  assert.equal(updated.createdAt, marker.createdAt)

  await h.title(session, '第二版标题')
  await h.access(session)
  const renamedAgain = path.join(h.root, '第二版标题')
  assert.equal(h.getCwd(session), renamedAgain)
  assert.equal(await exists(named), false)
  assert.equal((await readJson(path.join(renamedAgain, MARKER_FILE))).title, '第二版标题')
  assert.equal(h.warnings.length, 0)
})

test('a session that already has a title at startup is named immediately', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-titled1-0000-0000-0000-000000000001' })
  h.setTitleSilently(session, '启动前标题')

  await h.createAgent(session, 'startup')

  const dir = path.join(h.root, '启动前标题')
  assert.equal(h.getCwd(session), dir)
  assert.equal(await exists(dir), true)
  assert.equal(await exists(path.join(h.root, '新会话-titled1')), false)
  const marker = await readJson(path.join(dir, MARKER_FILE))
  assert.equal(marker.title, '启动前标题')
})

test('a title set while the folder is being created is applied before startup settles', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-race00001-0000-0000-0000-000000000001' })

  const originalWriteFile = fs.writeFile
  let injected = false
  fs.writeFile = async (file, ...rest) => {
    if (!injected && String(file).includes(MARKER_FILE)) {
      injected = true
      // Simulates the title event arriving while the marker is being written;
      // the workspace still points outside the root at this instant.
      await h.title(session, '创建期间改的标题')
    }
    return await originalWriteFile.call(fs, file, ...rest)
  }
  try {
    await h.createAgent(session, 'startup')
  } finally {
    fs.writeFile = originalWriteFile
  }

  const dir = path.join(h.root, '创建期间改的标题')
  assert.equal(injected, true)
  assert.equal(h.getCwd(session), dir)
  assert.equal(await exists(path.join(h.root, '新会话-race0000')), false)
  assert.equal((await readJson(path.join(dir, MARKER_FILE))).title, '创建期间改的标题')
  assert.equal(session.events.length, 2)
  assert.equal(h.warnings.length, 0)
})

test('a title rename preserves the selected non-local execution host on DSH 0.4+', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-remote01-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')

  const remote = { id: 'remote-dev', cwd: '/srv/workspace' }
  h.setHost(session, remote)
  await h.title(session, '远程主机上的会话')
  await h.access(session)

  const renamed = path.join(h.root, '远程主机上的会话')
  assert.equal(h.getCwd(session), renamed)
  assert.deepEqual(h.getHost(session), remote, 'publishing a local rename must not switch back to the local host')
  assert.deepEqual(session.events.at(-1), {
    type: 'workspace-root/change',
    data: { cwd: renamed, host: remote },
  })
  assert.equal(await exists(renamed), true)
  assert.equal(h.warnings.length, 0)
})

test('title changes are skipped when title is empty; the placeholder stays', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-emptyti-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  const placeholder = h.getCwd(session)
  await h.title(session, '')
  await h.access(session)
  assert.equal(h.getCwd(session), placeholder)
  assert.equal(session.events.length, 1)
  assert.equal(h.warnings.length, 0)
})

// ---------------------------------------------------------------------------
// Collisions and idempotence
// ---------------------------------------------------------------------------

test('same title gets numbered folders; renaming and re-emitting a title stays stable', async (t) => {
  const h = await createHarness(t)
  const one = h.newSession({ id: 'session-aaaa1111-0000-0000-0000-000000000001' })
  const two = h.newSession({ id: 'session-bbbb2222-0000-0000-0000-000000000002' })
  await h.createAgent(one, 'startup')
  await h.createAgent(two, 'startup')

  await h.title(one, '同名标题')
  await h.access(one)
  await h.title(two, '同名标题')
  await h.access(two)

  const first = path.join(h.root, '同名标题')
  const second = path.join(h.root, '同名标题 (2)')
  assert.equal(h.getCwd(one), first)
  assert.equal(h.getCwd(two), second)
  assert.equal((await readJson(path.join(first, MARKER_FILE))).sessionId, one.id)
  assert.equal((await readJson(path.join(second, MARKER_FILE))).sessionId, two.id)

  // Re-emitting the same title must not turn `同名标题 (2)` into `同名标题 (3)`.
  const eventCountBefore = two.events.length
  await h.title(two, '同名标题')
  await h.access(two)
  assert.equal(h.getCwd(two), second)
  assert.equal(two.events.length, eventCountBefore)
  assert.equal((await readJson(path.join(second, MARKER_FILE))).title, '同名标题')

  // Free the plain name: renaming the second session takes it instead of a suffix.
  await h.title(one, '另一个标题')
  await h.access(one)
  assert.equal(h.getCwd(one), path.join(h.root, '另一个标题'))

  await h.title(two, '另一个标题')
  await h.access(two)
  const clashAgain = path.join(h.root, '另一个标题 (2)')
  assert.equal(h.getCwd(two), clashAgain)
  assert.equal(await exists(second), false)
  assert.equal(await exists(clashAgain), true)
  assert.equal((await readJson(path.join(clashAgain, MARKER_FILE))).title, '另一个标题')

  // Back to the now-free original title.
  await h.title(two, '同名标题')
  await h.access(two)
  assert.equal(h.getCwd(two), first)
  assert.equal(await exists(clashAgain), false)
  assert.equal(await exists(first), true)
})

test('an existing unrelated folder with the title name is not touched or reused', async (t) => {
  const h = await createHarness(t)
  await fs.mkdir(h.root, { recursive: true })
  const users = path.join(h.root, '已有标题')
  await fs.mkdir(users)
  await fs.writeFile(path.join(users, 'mine.txt'), 'keep me', 'utf8')

  const session = h.newSession({ id: 'session-userfold-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  await h.title(session, '已有标题')
  await h.access(session)

  assert.equal(h.getCwd(session), path.join(h.root, '已有标题 (2)'))
  assert.deepEqual(await fs.readdir(users), ['mine.txt'])
  assert.equal(await fs.readFile(path.join(users, 'mine.txt'), 'utf8'), 'keep me')
})

// ---------------------------------------------------------------------------
// What is deliberately not managed
// ---------------------------------------------------------------------------

test('forks, subagents, side conversations and rewinds are left alone', async (t) => {
  const h = await createHarness(t)
  const cases = [
    h.newSession({ id: 'session-fork0001-0000-0000-0000-000000000001', inheritedEventCount: 3 }),
    h.newSession({ id: 'session-sub00001-0000-0000-0000-000000000001', origin: 'subagent' }),
    h.newSession({ id: 'session-side0001-0000-0000-0000-000000000001', origin: 'side' }),
    h.newSession({ id: 'session-rewind01-0000-0000-0000-000000000001', origin: 'rewind' }),
    h.newSession({ id: 'session-fork0002-0000-0000-0000-000000000001', origin: 'subagent', inheritedEventCount: 2 }),
  ]
  for (const session of cases) {
    await h.createAgent(session, 'startup')
    assert.equal(h.getCwd(session), DEFAULT_PROJECT)
    assert.equal(session.events.length, 0)
  }
  assert.equal(await exists(h.root), false)
  assert.equal(h.warnings.length, 0)

  // A title event on such a session never creates a folder either.
  for (const session of cases) await h.title(session, '不应出现')
  assert.equal(await exists(h.root), false)
})

test('unmanaged directories under the root are never renamed or adopted', async (t) => {
  const h = await createHarness(t)
  await fs.mkdir(h.root, { recursive: true })
  const manual = path.join(h.root, '我自己的目录')
  await fs.mkdir(manual)
  await fs.writeFile(path.join(manual, 'work.txt'), 'data', 'utf8')

  const session = h.newSession({ id: 'session-manual01-0000-0000-0000-000000000001' })
  h.setCwd(session, manual)
  h.setTitleSilently(session, '原来的标题')

  await h.title(session, '新标题')
  await h.access(session)
  assert.equal(h.getCwd(session), manual)
  assert.equal(await exists(manual), true)
  assert.deepEqual(await fs.readdir(manual), ['work.txt'])
  assert.equal(session.events.length, 0)

  // Resume must not adopt it either.
  await h.createAgent(session, 'resume')
  assert.equal(h.getCwd(session), manual)
  assert.equal(session.events.length, 0)

  // A marker naming a different session is equally not ours.
  await fs.writeFile(path.join(manual, MARKER_FILE), JSON.stringify({ plugin: PLUGIN_ID, sessionId: 'session-other' }), 'utf8')
  await h.title(session, '另一个新标题')
  await h.access(session)
  assert.equal(h.getCwd(session), manual)
  assert.equal(await exists(manual), true)
})

// ---------------------------------------------------------------------------
// Resume
// ---------------------------------------------------------------------------

test('resume returns to the existing folder without another move or event', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-resume01-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  await h.title(session, '恢复测试')
  await h.access(session)
  const dir = path.join(h.root, '恢复测试')
  assert.equal(h.getCwd(session), dir)
  const eventsBefore = session.events.length

  await h.createAgent(session, 'resume')
  await h.access(session)
  assert.equal(h.getCwd(session), dir)
  assert.equal(session.events.length, eventsBefore)
  assert.equal(await exists(dir), true)
  assert.equal(h.warnings.length, 0)
})

test('resume validates the ownership marker with a single read', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-resume03-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  await h.title(session, '只读一次标记')
  await h.access(session)
  const marker = path.join(h.root, '只读一次标记', MARKER_FILE)

  let markerReads = 0
  const originalReadFile = fs.readFile
  fs.readFile = async (file, ...rest) => {
    if (String(file) === marker) markerReads++
    return await originalReadFile.call(fs, file, ...rest)
  }
  try {
    await h.createAgent(session, 'resume')
  } finally {
    fs.readFile = originalReadFile
  }
  assert.equal(markerReads, 1, 'resume should read the marker once, inside reconcileManaged')
})

test('resume applies a title that changed while the conversation was closed', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-resume02-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  await h.title(session, '关闭前的标题')
  await h.access(session)
  const before = h.getCwd(session)

  h.setTitleSilently(session, '关闭期间改的标题')
  await h.createAgent(session, 'resume')
  await h.access(session)

  const after = path.join(h.root, '关闭期间改的标题')
  assert.equal(h.getCwd(session), after)
  assert.equal(await exists(before), false)
  assert.equal((await readJson(path.join(after, MARKER_FILE))).title, '关闭期间改的标题')
  assert.ok(session.events.length >= 3)
})

test('resume keeps a collision-suffixed folder as is when the title is unchanged', async (t) => {
  const h = await createHarness(t)
  const one = h.newSession({ id: 'session-keep0001-0000-0000-0000-000000000001' })
  const two = h.newSession({ id: 'session-keep0002-0000-0000-0000-000000000002' })
  await h.createAgent(one, 'startup')
  await h.createAgent(two, 'startup')
  await h.title(one, '不会变的标题')
  await h.access(one)
  await h.title(two, '不会变的标题')
  await h.access(two)
  const suffixed = path.join(h.root, '不会变的标题 (2)')
  assert.equal(h.getCwd(two), suffixed)
  const eventsBefore = two.events.length

  await h.createAgent(two, 'resume')
  await h.access(two)

  assert.equal(h.getCwd(two), suffixed)
  assert.equal(two.events.length, eventsBefore)
  assert.equal(await exists(path.join(h.root, '不会变的标题 (3)')), false)
})

test('resume outside the isolation root or without our marker changes nothing', async (t) => {
  const h = await createHarness(t)
  const outside = h.newSession({ id: 'session-outside1-0000-0000-0000-000000000001', cwd: DEFAULT_PROJECT })
  await h.createAgent(outside, 'resume')
  assert.equal(h.getCwd(outside), DEFAULT_PROJECT)
  assert.equal(outside.events.length, 0)

  await fs.mkdir(h.root, { recursive: true })
  const empty = path.join(h.root, '空目录')
  await fs.mkdir(empty)
  const inside = h.newSession({ id: 'session-inside01-0000-0000-0000-000000000001' })
  h.setCwd(inside, empty)
  await h.createAgent(inside, 'resume')
  assert.equal(h.getCwd(inside), empty)
  assert.equal(inside.events.length, 0)
  assert.deepEqual(await fs.readdir(empty), [])
})

// ---------------------------------------------------------------------------
// Failures stay contained and recoverable
// ---------------------------------------------------------------------------

test('an unwritable root is reported but never fails agent creation', async (t) => {
  await fs.mkdir(TMP, { recursive: true })
  const fileAsRoot = path.join(TMP, `not-a-directory-${process.pid}-${++sequence}.txt`)
  await fs.writeFile(fileAsRoot, 'i am a file', 'utf8')
  t.after(async () => {
    await fs.rm(fileAsRoot, { force: true }).catch(() => {})
  })
  const h = await createHarness(t, { root: fileAsRoot })
  const session = h.newSession({ id: 'session-badroot1-0000-0000-0000-000000000001' })

  await h.createAgent(session, 'startup')

  assert.equal(h.getCwd(session), DEFAULT_PROJECT)
  assert.equal(session.events.length, 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /could not create an isolation folder/)
  assert.equal(await fs.readFile(fileAsRoot, 'utf8'), 'i am a file')
})

test('a rejected working-directory event removes the freshly created folder', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-appendfail-0000-0000-0000-000000000001' })
  session.failAppendTypes.add('workspace-root/change')

  await h.createAgent(session, 'startup')

  assert.equal(h.getCwd(session), DEFAULT_PROJECT)
  assert.equal(session.events.length, 0)
  assert.equal(h.warnings.length, 1)
  assert.match(h.warnings[0], /could not switch session/)
  assert.deepEqual(await fs.readdir(h.root), [])
})

test('a temporarily blocked rename keeps the old folder and succeeds on retry', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-retry001-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  const placeholder = h.getCwd(session)

  const originalRename = fs.rename
  let failuresLeft = 1
  fs.rename = async (from, to) => {
    if (failuresLeft > 0 && path.dirname(path.resolve(from)) === path.dirname(path.resolve(placeholder))) {
      failuresLeft -= 1
      const error = new Error('simulated folder in use')
      error.code = 'EBUSY'
      throw error
    }
    return await originalRename(from, to)
  }
  try {
    await h.title(session, '重试后生效')
    await h.access(session)

    // First attempt failed: projection and folder are still the placeholder.
    assert.equal(h.getCwd(session), placeholder)
    assert.equal(session.events.length, 1)
    assert.equal(await exists(placeholder), true)
    assert.match(h.warnings.join('\n'), /will retry/)

    // The automatic retry (1s) succeeds without another title event.
    const target = path.join(h.root, '重试后生效')
    await waitFor(() => h.getCwd(session) === target, { timeout: 5000, label: 'retry rename' })
    // The path is published just before the marker title is written; wait for
    // the in-flight reconcile (and its marker write) to settle before reading.
    await h.access(session)
    assert.equal(await exists(placeholder), false)
    assert.equal((await readJson(path.join(target, MARKER_FILE))).title, '重试后生效')
    assert.equal(session.events.length, 2)
    assert.equal(failuresLeft, 0)
  } finally {
    fs.rename = originalRename
  }
})

// ---------------------------------------------------------------------------
// Coordination with the core working-directory service
// ---------------------------------------------------------------------------

test('working-directory access waits while a title rename is in flight', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-access01-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  const placeholder = h.getCwd(session)

  const originalRename = fs.rename
  let startedResolve
  const started = new Promise((resolve) => { startedResolve = resolve })
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let gated = true
  fs.rename = async (from, to) => {
    if (gated && path.dirname(path.resolve(from)) === path.dirname(path.resolve(placeholder))) {
      startedResolve()
      await gate
    }
    return await originalRename(from, to)
  }
  try {
    await h.title(session, '重命名进行中')
    await started

    let nextCalled = false
    const accessPromise = h.access(session, async () => {
      nextCalled = true
      return 'approved'
    })
    await delay(40)
    assert.equal(nextCalled, false, 'access must wait for the in-flight rename')
    gated = false
    release()
    assert.equal(await accessPromise, 'approved')
    assert.equal(nextCalled, true)

    const target = path.join(h.root, '重命名进行中')
    await waitFor(() => h.getCwd(session) === target, { label: 'rename after access waits' })
    assert.equal(await exists(target), true)
    // Once settled, later access passes straight through.
    let immediate = false
    assert.equal(await h.access(session, async () => { immediate = true; return 'ok' }), 'ok')
    assert.equal(immediate, true)
  } finally {
    fs.rename = originalRename
    release()
  }
})

test('the access waterfall still reaches the core next() when nothing is pending', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-nopending-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  assert.equal(await h.access(session, async () => 'core-result'), 'core-result')
})

test('invalid roots disable the plugin with a warning instead of throwing', async (t) => {
  const warnings = []
  const calls = []
  const ctx = {
    logger: { warn: (text) => warnings.push(text) },
    on: (name) => { calls.push(name) },
    workingDirectory: { get: () => DEFAULT_PROJECT },
    sessionTitle: { get: () => undefined },
  }
  apply(ctx, { root: 'relative/path' })
  assert.equal(calls.length, 0)
  assert.match(warnings.join('\n'), /invalid isolation root/)

  warnings.length = 0
  apply(ctx, { root: 'D:\\' })
  assert.equal(calls.length, 0)
  assert.match(warnings.join('\n'), /invalid isolation root/)
})

test('disposal clears pending retry timers', async (t) => {
  const h = await createHarness(t)
  const session = h.newSession({ id: 'session-dispose1-0000-0000-0000-000000000001' })
  await h.createAgent(session, 'startup')
  const placeholder = h.getCwd(session)

  const originalRename = fs.rename
  fs.rename = async (from, to) => {
    if (path.resolve(from) === path.resolve(placeholder)) {
      const error = new Error('simulated busy')
      error.code = 'EBUSY'
      throw error
    }
    return await originalRename(from, to)
  }
  try {
    await h.title(session, '不会成功')
    await h.access(session)
    assert.match(h.warnings.join('\n'), /will retry/)
  } finally {
    fs.rename = originalRename
  }
  await h.dispose()
  await delay(1200)
  // The 1s retry must have been cancelled by disposal.
  assert.equal(h.getCwd(session), placeholder)
  assert.equal(session.events.length, 1)
})

test('the default isolation root is a portable per-user folder, not a drive root', () => {
  assert.equal(DEFAULT_ROOT, path.join(os.homedir(), 'dsh-sessions'))
  assert.equal(path.isAbsolute(DEFAULT_ROOT), true)
  assert.notEqual(path.parse(DEFAULT_ROOT).root, DEFAULT_ROOT)
})

test('the package manifest and README declare the same DSH engine range', async () => {
  const root = path.join(HERE, '..')
  const pkg = await readJson(path.join(root, 'package.json'))
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  assert.equal(pkg.engines.dsh, pkg.dsh.engines.dsh)
  assert.match(pkg.engines.dsh, /^>=\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)? <\d+\.\d+\.\d+-0$/)
  const readme = await fs.readFile(path.join(root, 'README.md'), 'utf8')
  assert.equal(readme.split(pkg.engines.dsh).length - 1, 2, 'README should state the DSH range in both languages')
})

// Scratch harness for plugins/guard-tools.js â€?not shipped, not in package files.
//
// It reproduces the bug from session-8f1f640b: the user picked ã€ŒèŠå¤©æ¨¡å¼ã€?and then
// went back to ã€Œæ ‡å‡†æ¨¡å¼ã€?BEFORE the first turn. The mask was installed at
// agent/created from the stale `pending` set and nothing lifted it, so a standard
// session ran with the four whitelisted tools.
import assert from 'node:assert/strict'
import * as guard from './plugins/guard-tools.js'

/** A tiny stand-in for the tool registry: records what restrict() actually hid. */
function makeRegistry(names) {
  const restrictions = []
  const ctx = {
    tools: {
      definitions: () => names.map((name) => ({ name })),
      restrict(filter) {
        const entry = { filter, live: true }
        restrictions.push(entry)
        calls.change += 1
        for (const listener of listeners.change) listener()
        return () => { entry.live = false }
      },
    },
    logger: { error: (m) => errors.push(m) },
  }
  const errors = []
  const listeners = { change: [] }
  const calls = { change: 0 }
  const handler = {
    get(target, key) {
      if (key === 'tools') return ctx.tools
      if (key === 'logger') return ctx.logger
      if (key === 'get') return () => undefined
      if (key === 'on') {
        return (event, fn) => {
          if (event === 'tools/change') listeners.change.push(fn)
        }
      }
      return undefined
    },
  }
  const pluginCtx = new Proxy({}, handler)
  /** Names still callable, i.e. the intersection of every live allow list. */
  const live = () => {
    const active = restrictions.filter((r) => r.live)
    if (active.length === 0) return [...names]
    return names.filter((name) => active.every((r) => (r.filter.allow ?? names).includes(name)))
  }
  return { ctx: pluginCtx, restrictions, live, errors, listeners }
}

/** An agent whose durable log reports `preset`, as `presetOf` reads it. */
function makeAgent(sessionId, preset, registry) {
  const events = preset === undefined ? [] : [{ type: 'agent-preset/selected', data: { agentPreset: preset } }]
  const agent = {
    id: sessionId,
    // `restrict()` is installed through the agent's own scope, exactly as the
    // plugin's `narrow` does it.
    ctx: registry?.ctx,
    session: {
      id: sessionId,
      header: {},
      ownEvents: () => events,
    },
  }
  return agent
}

const ALL = ['read', 'read_image', 'web_fetch', 'web_search', 'computer', 'bash', 'todo_write']
const ALLOWED = ['read', 'read_image', 'web_fetch', 'web_search']

/** Boot the plugin over a registry, returning the hooks it registered. */
function boot(registry, config) {
  const hooks = {}
  const pluginCtx = new Proxy(registry.ctx, {
    get(target, key) {
      if (key === 'on') {
        return (event, fn) => { (hooks[event] ??= []).push(fn) }
      }
      if (key === 'get') return () => undefined
      if (key === 'tools') return target.tools
      if (key === 'logger') return target.logger
      return undefined
    },
  })
  guard.apply(pluginCtx, config)
  return hooks
}

function emit(hooks, event, ...args) {
  for (const fn of hooks[event] ?? []) fn(...args)
}

let failures = 0
function scenario(title, fn) {
  try {
    fn()
    console.log('  ok  ' + title)
  } catch (error) {
    failures += 1
    console.log('FAIL  ' + title + '\n      ' + (error?.message ?? error))
  }
}

console.log('chatmode-tool-guard')

scenario('standard â†?chatmode â†?standard before the first turn keeps every tool', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry)
  emit(hooks, 'agent-preset/selected', 's1', 'standard')
  emit(hooks, 'agent-preset/selected', 's1', 'chatmode')
  emit(hooks, 'agent-preset/selected', 's1', 'standard')
  const agent = makeAgent('s1', 'standard', registry)
  emit(hooks, 'agent/created', { agent })
  assert.deepEqual(registry.live(), ALL, 'a standard session must not keep the chat mask')
})

scenario('chatmode alone is still masked to the four tools', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry)
  emit(hooks, 'agent-preset/selected', 's2', 'chatmode')
  const agent = makeAgent('s2', 'chatmode', registry)
  emit(hooks, 'agent/created', { agent })
  assert.deepEqual(registry.live().sort(), [...ALLOWED].sort())
})

scenario('switching chatmode â†?standard after creation lifts the mask', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry)
  const agent = makeAgent('s3', 'chatmode', registry)
  emit(hooks, 'agent/created', { agent })
  assert.deepEqual(registry.live().sort(), [...ALLOWED].sort())
  // The user flips the preset; the durable log is updated, then the event fires.
  agent.session.ownEvents = () => [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }]
  emit(hooks, 'agent-preset/selected', 's3', 'standard')
  assert.deepEqual(registry.live(), ALL, 'the disposer must actually run')
})

scenario('a pre-step on a standard session lifts a mask that survived anyway', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry)
  const agent = makeAgent('s4', 'chatmode', registry)
  emit(hooks, 'agent/created', { agent })
  assert.deepEqual(registry.live().sort(), [...ALLOWED].sort())
  // Simulate a resumed session: no selection event, the log simply says standard.
  agent.session.ownEvents = () => [{ type: 'agent-preset/selected', data: { agentPreset: 'standard' } }]
  const preStep = hooks['agent/pre-step'][0]
  return preStep({ agent }, async () => ({ messages: [] }))
    .then(() => {
      assert.deepEqual(registry.live(), ALL)
    })
})

scenario('extraTools still widens the chat mask', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry, { extraTools: ['computer'] })
  const agent = makeAgent('s5', 'chatmode', registry)
  emit(hooks, 'agent/created', { agent })
  assert.deepEqual(registry.live().sort(), [...ALLOWED, 'computer'].sort())
})

scenario('the mask never stacks: repeated tool changes install one restriction', () => {
  const registry = makeRegistry(ALL)
  const hooks = boot(registry)
  const agent = makeAgent('s6', 'chatmode', registry)
  emit(hooks, 'agent/created', { agent })
  for (let i = 0; i < 100; i += 1) emit(hooks, 'tools/change')
  const active = registry.restrictions.filter((r) => r.live)
  assert.equal(active.length, 1, `expected 1 live restriction, got ${active.length}`)
})

setTimeout(() => {
  if (failures > 0) {
    console.log(`\n${failures} scenario(s) failed`)
    process.exit(1)
  }
  console.log('\nall scenarios passed')
}, 100)

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const NS = 'myreels-studio'

/** Load client.js the way the page does, without a browser. */
function loadPlugin() {
  let loaded
  const window = { __ModuleLoader__: { load: (mod) => { loaded = mod } } }
  const React = {
    createElement: () => ({}),
    useEffect: () => {},
    useReducer: () => [0, () => {}],
    useRef: () => ({ current: null }),
    useState: (value) => [value, () => {}],
  }
  const require = (name) => {
    if (name === 'react') return React
    throw new Error(`unexpected require: ${name}`)
  }
  new Function('window', 'require', SOURCE)(window, require)
  assert.equal(loaded?.id, '@myreels/myreels-studio')
  return loaded.factory(require)
}

/**
 * A page-level locale runtime with the same duplicate rule as the real one:
 * registering a locale a namespace already has throws instead of overwriting.
 */
function makeLocale() {
  const dicts = new Map()
  return {
    dicts,
    locale: {
      register(ns, localeOrDicts, dict) {
        const pairs = typeof localeOrDicts === 'string' ? [[localeOrDicts, dict]] : Object.entries(localeOrDicts)
        let owner = dicts.get(ns)
        if (!owner) { owner = new Map(); dicts.set(ns, owner) }
        for (const [id] of pairs) {
          if (owner.has(id)) throw new Error(`locale namespace "${ns}" already has locale "${id}"`)
        }
        for (const [id, entries] of pairs) owner.set(id, entries)
        return () => {
          for (const [id, entries] of pairs) if (owner.get(id) === entries) owner.delete(id)
        }
      },
      bind: () => (key) => key,
      subscribe: () => () => {},
      getSnapshot: () => ({ active: 'zh' }),
    },
  }
}

/** One client fiber: `apply` plus everything it owned, disposables included. */
function mount(plugin, locale) {
  const effects = []
  const ctx = {
    locale,
    slots: {
      inject: (_name, fn) => (typeof fn === 'function' ? fn() : undefined),
      register: () => () => {},
    },
    effect(execute, label) {
      effects.push({ label, dispose: execute() })
      return () => {}
    },
  }
  plugin.apply(ctx)
  return {
    labels: effects.map((effect) => effect.label),
    dispose() {
      for (const effect of effects.splice(0).reverse()) {
        if (typeof effect.dispose === 'function') effect.dispose()
      }
    },
  }
}

test('client dictionaries are owned as effects and removed on teardown', () => {
  const plugin = loadPlugin()
  const { dicts, locale } = makeLocale()
  const fiber = mount(plugin, locale)

  assert.deepEqual([...dicts.get(NS).keys()].sort(), ['en', 'zh'])
  assert.deepEqual(fiber.labels.sort(), [`${NS}: en dictionary`, `${NS}: zh dictionary`])

  fiber.dispose()
  assert.equal(dicts.get(NS).size, 0, 'teardown must not leave the dictionaries behind')
})

test('re-applying after teardown does not throw (HMR / graph sync / fiber restart)', () => {
  const plugin = loadPlugin()
  const { dicts, locale } = makeLocale()

  const first = mount(plugin, locale)
  first.dispose()

  const second = mount(plugin, locale) // used to throw: already has locale "en"
  assert.deepEqual([...dicts.get(NS).keys()].sort(), ['en', 'zh'])
  second.dispose()
  assert.equal(dicts.get(NS).size, 0)
})

test('a leftover registration from another fiber is tolerated and not stolen', () => {
  const plugin = loadPlugin()
  const { dicts, locale } = makeLocale()

  const stale = mount(plugin, locale) // never disposed: simulates pre-fix leftovers
  const fresh = mount(plugin, locale) // must not fail the entry

  assert.deepEqual([...dicts.get(NS).keys()].sort(), ['en', 'zh'])
  fresh.dispose()
  assert.deepEqual([...dicts.get(NS).keys()].sort(), ['en', 'zh'], 'the owner keeps its dictionaries')

  stale.dispose()
  assert.equal(dicts.get(NS).size, 0)
})

test('dictionaries stay usable through the bound translator', () => {
  const plugin = loadPlugin()
  const { locale } = makeLocale()
  const fiber = mount(plugin, locale)
  const t = locale.bind(NS)
  assert.equal(t('nav'), 'nav')
  fiber.dispose()
})

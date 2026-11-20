import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  BALANCE_SAMPLE_INTERVAL_MS,
  createBalanceMonitor,
  parseBalancePayload,
} from '../src/host/balance.mjs'

/**
 * Create a temporary data root.
 * @param {object} t - test context.
 * @returns {string} directory.
 */
function tempDataRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-balance-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

/**
 * Create a fake ledger store over one data root.
 * @param {string} dataRoot - data root.
 * @returns {object} store stub.
 */
function fakeStore(dataRoot) {
  return { getState: () => ({ dataRoot, readOnly: false }) }
}

/**
 * Build one successful official balance response body.
 * @param {number} total - CNY total.
 * @returns {string} JSON text.
 */
function balanceBody(total) {
  return JSON.stringify({
    is_available: true,
    balance_infos: [
      { currency: 'CNY', total_balance: String(total), granted_balance: '1', topped_up_balance: String(total - 1) },
      { currency: 'USD', total_balance: '2.5', granted_balance: '0', topped_up_balance: '2.5' },
    ],
  })
}

test('parseBalancePayload normalizes official balances and rejects unusable payloads', () => {
  assert.deepEqual(parseBalancePayload(JSON.parse(balanceBody(10))), {
    isAvailable: true,
    balances: [
      { currency: 'CNY', total: 10, granted: 1, toppedUp: 9 },
      { currency: 'USD', total: 2.5, granted: 0, toppedUp: 2.5 },
    ],
  })
  assert.throws(() => parseBalancePayload(null), /not an object/)
  assert.throws(() => parseBalancePayload({ balance_infos: [] }), /is_available/)
  assert.throws(() => parseBalancePayload({ is_available: true, balance_infos: [] }), /no usable currency/)
})

test('disabled balance monitor never requests and reports disabled', async (t) => {
  const dataRoot = tempDataRoot(t)
  let requests = 0
  const monitor = createBalanceMonitor({
    ctx: { get: () => ({ resolve: async () => ({ value: 'key' }) }) },
    config: { enabled: false, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    request: async () => { requests += 1; return { statusCode: 200, body: balanceBody(1) } },
  })
  assert.equal((await monitor.sample()).state, 'disabled')
  assert.equal(requests, 0)
  assert.equal(monitor.read().enabled, false)
  monitor.dispose()
})

test('balance monitor reports a missing credential without a request', async (t) => {
  const dataRoot = tempDataRoot(t)
  const monitor = createBalanceMonitor({
    ctx: { get: () => undefined },
    config: { enabled: true, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    request: async () => { throw new Error('must not request') },
  })
  const status = await monitor.sample({ force: true })
  assert.equal(status.state, 'unconfigured')
  assert.equal(status.code, 'no-credential')
  monitor.dispose()
})

test('balance monitor stores first/last snapshots, updates last, and reads currency days', async (t) => {
  const dataRoot = tempDataRoot(t)
  let clock = new Date('2026-11-20T10:00:00+08:00').getTime()
  let body = balanceBody(100)
  const monitor = createBalanceMonitor({
    ctx: { get: () => ({ resolve: async () => ({ value: 'key' }) }) },
    config: { enabled: true, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    now: () => clock,
    request: async () => ({ statusCode: 200, body }),
  })
  assert.equal((await monitor.sample({ force: true })).state, 'ok')
  body = balanceBody(97)
  clock += 60 * 60 * 1000
  assert.equal((await monitor.sample({ force: true })).state, 'ok')
  const read = monitor.read({ from: '2026-11-20', to: '2026-11-20' })
  assert.equal(read.enabled, true)
  assert.equal(read.status.state, 'ok')
  assert.equal(read.current.balances.find(entry => entry.currency === 'CNY').total, 97)
  assert.equal(read.byDay.length, 1)
  assert.equal(read.byDay[0].first.ts, new Date('2026-11-20T10:00:00+08:00').getTime())
  assert.equal(read.byDay[0].last.ts, new Date('2026-11-20T11:00:00+08:00').getTime())
  assert.equal(read.byDay[0].first.balances.find(entry => entry.currency === 'CNY').total, 100)
  assert.equal(read.byDay[0].last.balances.find(entry => entry.currency === 'CNY').total, 97)
  const stored = JSON.parse(fs.readFileSync(path.join(dataRoot, 'balance', '2026-11-20.json'), 'utf8'))
  assert.equal(Object.hasOwn(stored, 'samples'), false, 'daily files keep only first/last snapshots')
  monitor.dispose()
})

test('balance monitor prunes day files beyond the 365-day window', async (t) => {
  const dataRoot = tempDataRoot(t)
  const balanceDir = path.join(dataRoot, 'balance')
  fs.mkdirSync(balanceDir, { recursive: true })
  const oldFile = path.join(balanceDir, '2024-01-01.json')
  fs.writeFileSync(oldFile, JSON.stringify({
    v: 1,
    day: '2024-01-01',
    first: { ts: 1, isAvailable: true, balances: [{ currency: 'CNY', total: 1, granted: 0, toppedUp: 1 }] },
    last: { ts: 1, isAvailable: true, balances: [{ currency: 'CNY', total: 1, granted: 0, toppedUp: 1 }] },
  }))
  const monitor = createBalanceMonitor({
    ctx: { get: () => ({ resolve: async () => ({ value: 'key' }) }) },
    config: { enabled: true, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    now: () => new Date('2026-11-20T10:00:00+08:00').getTime(),
    request: async () => ({ statusCode: 200, body: balanceBody(5) }),
  })
  await monitor.sample({ force: true })
  assert.equal(fs.existsSync(oldFile), false, 'old balance day is pruned')
  monitor.dispose()
})

test('balance monitor records HTTP/network errors without persisting a snapshot', async (t) => {
  const dataRoot = tempDataRoot(t)
  const monitor = createBalanceMonitor({
    ctx: { get: () => ({ resolve: async () => ({ value: 'key' }) }) },
    config: { enabled: true, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    request: async () => ({ statusCode: 401, body: '{}' }),
  })
  const status = await monitor.sample({ force: true })
  assert.equal(status.state, 'error')
  assert.equal(status.code, 'http-401')
  assert.deepEqual(monitor.read().byDay, [])
  monitor.dispose()
})

test('balance monitor starts the hourly timer and samples on start', async (t) => {
  const dataRoot = tempDataRoot(t)
  let interval = null
  let cleared = null
  let requests = 0
  const monitor = createBalanceMonitor({
    ctx: { get: () => ({ resolve: async () => ({ value: 'key' }) }) },
    config: { enabled: true, endpoint: 'https://api.deepseek.com/user/balance', proxy: '' },
    store: fakeStore(dataRoot),
    request: async () => { requests += 1; return { statusCode: 200, body: balanceBody(5) } },
    setIntervalFn: (fn, ms) => { interval = { fn, ms }; return { unref() {} } },
    clearIntervalFn: handle => { cleared = handle },
  })
  monitor.start()
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(interval.ms, BALANCE_SAMPLE_INTERVAL_MS)
  assert.equal(requests, 1, 'startup sampling runs once')
  monitor.dispose()
  assert.notEqual(cleared, null)
})

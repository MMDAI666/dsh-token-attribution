/**
 * DeepSeek official balance monitor.
 *
 * The Host samples the configured account-balance endpoint at most hourly (and
 * when the panel asks for a refresh), stores one first/last pair per local day
 * under `<dataRoot>/balance/`, and exposes the range as daily snapshots. It
 * never persists the API key or response headers. All failures are contained:
 * a missing credential or a network error only changes the monitor status.
 *
 * @module dsh-token-attribution/host/balance
 */

import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import tls from 'node:tls'

import { getService, atomicWriteFileSync, dayKey, dayKeysBetween, ensureDir, isValidDayKey, nowMs, shiftDays } from './util.mjs'

/** Credential reference reused by every balance request. */
export const BALANCE_CREDENTIAL_REF = 'DEEPSEEK_API_KEY'

/** Host-side sampling interval. */
export const BALANCE_SAMPLE_INTERVAL_MS = 60 * 60 * 1000

/** Minimum spacing between two on-demand samples. */
const SAMPLE_COOLDOWN_MS = 60 * 1000

/** Maximum accepted response size. */
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024

/**
 * Resolve the DSH credential or the process environment.
 * @param {object} ctx - Cordis context.
 * @returns {Promise<{value: string, source: string}|null>} resolved secret.
 */
async function resolveApiKey(ctx) {
  try {
    const credentials = getService(ctx, 'credentials')
    if (credentials !== null && typeof credentials === 'object' && typeof credentials.resolve === 'function') {
      const resolved = await credentials.resolve(BALANCE_CREDENTIAL_REF)
      if (resolved !== null && typeof resolved === 'object' && typeof resolved.value === 'string' && resolved.value.length > 0) {
        return { value: resolved.value, source: typeof resolved.source === 'string' ? resolved.source : 'credential' }
      }
    }
  } catch {
    // A credentials-service failure falls through to the environment.
  }
  const fromEnv = process.env[BALANCE_CREDENTIAL_REF]
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return { value: fromEnv, source: 'env' }
  return null
}

/**
 * Decode one chunked HTTP body.
 * @param {Buffer} body - chunked body.
 * @returns {string} decoded text.
 */
function decodeChunked(body) {
  let offset = 0
  const chunks = []
  while (offset < body.length) {
    const lineEnd = body.indexOf('\r\n', offset)
    if (lineEnd === -1) break
    const size = Number.parseInt(body.subarray(offset, lineEnd).toString('ascii'), 16)
    if (!Number.isFinite(size) || size < 0) break
    offset = lineEnd + 2
    if (size === 0) break
    chunks.push(body.subarray(offset, Math.min(body.length, offset + size)))
    offset += size + 2
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Parse one raw HTTP/1.1 response received through a proxy tunnel.
 * @param {Buffer} raw - response bytes.
 * @returns {{statusCode: number, body: string}} status and decoded body.
 */
function parseRawResponse(raw) {
  const split = raw.indexOf('\r\n\r\n')
  if (split === -1) throw new Error('balance response has no HTTP headers')
  const headerText = raw.subarray(0, split).toString('latin1')
  const body = raw.subarray(split + 4)
  const lines = headerText.split('\r\n')
  const status = Number.parseInt(lines[0]?.split(' ')[1] ?? '', 10)
  const headers = new Map()
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  const decoded = headers.get('transfer-encoding')?.toLowerCase().includes('chunked')
    ? decodeChunked(body)
    : body.toString('utf8')
  return { statusCode: Number.isFinite(status) ? status : 0, body: decoded }
}

/**
 * GET one HTTPS URL through an HTTP CONNECT proxy.
 * @param {{endpoint: string, headers: Record<string, string>, proxy: string, timeoutMs: number}} input - request.
 * @returns {Promise<{statusCode: number, body: string}>} response.
 */
function proxyGet({ endpoint, headers, proxy, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false
    let connectSocket
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try {
        connectSocket?.destroy()
      } catch {
        // best effort
      }
      fn(value)
    }
    const timer = setTimeout(() => finish(reject, new Error('balance request timed out')), timeoutMs)
    let target
    let proxyUrl
    try {
      target = new URL(endpoint)
      proxyUrl = new URL(proxy)
    } catch {
      finish(reject, new Error('invalid balance endpoint or proxy URL'))
      return
    }
    const proxyPort = proxyUrl.port.length > 0 ? Number(proxyUrl.port) : 80
    const connectHeaders = { Host: `${target.hostname}:${target.port || 443}` }
    if (proxyUrl.username.length > 0) {
      const auth = Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
      connectHeaders['Proxy-Authorization'] = `Basic ${auth}`
    }
    const connect = http.request({
      hostname: proxyUrl.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: `${target.hostname}:${target.port || 443}`,
      headers: connectHeaders,
      timeout: timeoutMs,
    })
    connect.on('connect', (response, socket) => {
      connectSocket = socket
      if (response.statusCode !== 200) {
        socket.destroy()
        finish(reject, new Error(`proxy CONNECT returned HTTP ${response.statusCode}`))
        return
      }
      const secure = tls.connect({ socket, servername: target.hostname })
      const chunks = []
      let size = 0
      secure.on('data', chunk => {
        size += chunk.length
        if (size > MAX_RESPONSE_BYTES) {
          secure.destroy()
          finish(reject, new Error('balance response is too large'))
          return
        }
        chunks.push(chunk)
      })
      secure.on('error', error => finish(reject, error))
      secure.on('end', () => {
        try {
          finish(resolve, parseRawResponse(Buffer.concat(chunks)))
        } catch (error) {
          finish(reject, error)
        }
      })
      secure.on('connect', () => {
        const requestHeaders = {
          ...headers,
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          Connection: 'close',
        }
        const lines = [`GET ${target.pathname || '/'}${target.search} HTTP/1.1`, `Host: ${target.host}`]
        for (const [name, value] of Object.entries(requestHeaders)) lines.push(`${name}: ${value}`)
        secure.write(`${lines.join('\r\n')}\r\n\r\n`)
      })
    })
    connect.on('timeout', () => {
      connect.destroy()
      finish(reject, new Error('balance proxy connection timed out'))
    })
    connect.on('error', error => finish(reject, error))
    connect.end()
  })
}

/**
 * Perform one balance GET request. Without a proxy this uses the global fetch;
 * with a proxy it uses a tiny HTTP CONNECT tunnel to avoid dependencies.
 * @param {{endpoint: string, headers: Record<string, string>, proxy: string, timeoutMs: number}} input - request.
 * @returns {Promise<{statusCode: number, body: string}>} response.
 */
export async function defaultBalanceRequest({ endpoint, headers, proxy, timeoutMs }) {
  if (typeof proxy === 'string' && proxy.length > 0) return proxyGet({ endpoint, headers, proxy, timeoutMs })
  if (typeof fetch !== 'function') throw new Error('fetch is unavailable')
  const response = await fetch(endpoint, {
    method: 'GET',
    headers: { ...headers, Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'follow',
  })
  const body = await response.text()
  if (Buffer.byteLength(body, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('balance response is too large')
  return { statusCode: response.status, body }
}

/**
 * Parse the official balance payload.
 * @param {unknown} value - parsed JSON.
 * @returns {{isAvailable: boolean, balances: Array<{currency: string, total: number, granted: number, toppedUp: number}>}} snapshot.
 */
export function parseBalancePayload(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('balance payload is not an object')
  if (typeof value.is_available !== 'boolean') throw new Error('balance payload has no is_available')
  if (!Array.isArray(value.balance_infos)) throw new Error('balance payload has no balance_infos')
  const balances = []
  for (const entry of value.balance_infos) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue
    const currency = typeof entry.currency === 'string' ? entry.currency.trim().toUpperCase() : ''
    if (!/^[A-Z]{3}$/u.test(currency)) continue
    const total = parseDecimal(entry.total_balance)
    if (total === null) continue
    balances.push({
      currency,
      total,
      granted: parseDecimal(entry.granted_balance) ?? 0,
      toppedUp: parseDecimal(entry.topped_up_balance) ?? 0,
    })
  }
  if (balances.length === 0) throw new Error('balance payload has no usable currency')
  return { isAvailable: value.is_available, balances }
}

/**
 * Parse a decimal string/number.
 * @param {unknown} value - candidate.
 * @returns {number|null} finite non-negative number.
 */
function parseDecimal(value) {
  const number = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(number) && number >= 0 ? number : null
}

/**
 * Create the balance monitor.
 *
 * @param {object} options - monitor inputs.
 * @param {object} options.ctx - Cordis context for credentials.
 * @param {{enabled: boolean, endpoint: string, proxy: string}} options.config - normalized balance config.
 * @param {object} options.store - ledger store (uses `getState().dataRoot`/`readOnly`).
 * @param {(message: string) => void} [options.diag] - diagnostic sink.
 * @param {Function} [options.request] - injectable request function (tests).
 * @param {() => number} [options.now] - clock.
 * @param {Function} [options.setIntervalFn] - injectable timer.
 * @param {Function} [options.clearIntervalFn] - injectable clear timer.
 * @returns {object} monitor API.
 */
export function createBalanceMonitor({
  ctx,
  config,
  store,
  diag,
  request = defaultBalanceRequest,
  now = nowMs,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  const report = (message) => {
    try {
      diag?.(message)
    } catch {
      // diagnosis must never affect sampling
    }
  }
  const monitorConfig = {
    enabled: config?.enabled === true,
    endpoint: typeof config?.endpoint === 'string' && config.endpoint.length > 0
      ? config.endpoint
      : 'https://api.deepseek.com/user/balance',
    proxy: typeof config?.proxy === 'string' ? config.proxy : '',
  }
  const dataRoot = store.getState().dataRoot
  const readOnly = store.getState().readOnly === true
  const balanceDir = path.join(dataRoot, 'balance')
  const state = {
    status: { state: monitorConfig.enabled ? 'idle' : 'disabled', code: null, message: null, updatedAt: 0 },
    sampledAt: 0,
    sampling: null,
    timer: null,
    disposed: false,
    prunedDay: '',
  }

  /**
   * Read one stored day file.
   * @param {string} day - day key.
   * @returns {object|null} snapshot record.
   */
  function readDay(day) {
    try {
      const value = JSON.parse(fs.readFileSync(path.join(balanceDir, `${day}.json`), 'utf8'))
      if (value === null || typeof value !== 'object' || value.v !== 1 || value.day !== day) return null
      const first = normalizeSnapshot(value.first)
      const last = normalizeSnapshot(value.last)
      if (first === null || last === null) return null
      return { day, first, last }
    } catch {
      return null
    }
  }

  /**
   * Normalize one stored snapshot.
   * @param {unknown} value - candidate.
   * @returns {{ts: number, isAvailable: boolean, balances: object[]}|null} snapshot.
   */
  function normalizeSnapshot(value) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return null
    if (!Array.isArray(value.balances)) return null
    const balances = []
    for (const entry of value.balances) {
      if (entry === null || typeof entry !== 'object') continue
      if (typeof entry.currency !== 'string') continue
      const total = parseDecimal(entry.total)
      if (total === null) continue
      balances.push({
        currency: entry.currency,
        total,
        granted: parseDecimal(entry.granted) ?? 0,
        toppedUp: parseDecimal(entry.toppedUp) ?? 0,
      })
    }
    if (balances.length === 0) return null
    return { ts: value.ts, isAvailable: value.isAvailable === true, balances }
  }

  /**
   * Persist one successful sample into its local day file.
   * @param {number} ts - sample timestamp.
   * @param {{isAvailable: boolean, balances: object[]}} payload - parsed balance.
   * @returns {boolean} true when written.
   */
  function persistSnapshot(ts, payload) {
    if (readOnly) return false
    try {
      ensureDir(balanceDir)
      const day = dayKey(ts)
      if (!isValidDayKey(day)) return false
      const existing = readDay(day)
      const snapshot = { ts, isAvailable: payload.isAvailable, balances: payload.balances }
      const record = {
        v: 1,
        day,
        first: existing?.first ?? snapshot,
        last: snapshot,
      }
      atomicWriteFileSync(path.join(balanceDir, `${day}.json`), JSON.stringify(record))
      prune(day)
      return true
    } catch (error) {
      report(`balance: failed to persist sample (${error instanceof Error ? error.message : String(error)})`)
      return false
    }
  }

  /**
   * Prune balance day files older than the 365-day retention window. Runs at
   * most once per day, after a successful write.
   * @param {string} today - current day key.
   * @returns {void}
   */
  function prune(today) {
    if (state.prunedDay === today) return
    state.prunedDay = today
    try {
      const cutoff = shiftDays(today, -364)
      for (const name of fs.readdirSync(balanceDir)) {
        if (!/^\d{4}-\d{2}-\d{2}\.json$/u.test(name)) continue
        const day = name.slice(0, 10)
        if (day < cutoff) fs.rmSync(path.join(balanceDir, name), { force: true })
      }
    } catch (error) {
      report(`balance: prune failed (${error instanceof Error ? error.message : String(error)})`)
    }
  }

  /**
   * Sample the balance endpoint once. Concurrent calls share the in-flight
   * promise; failures update only the status.
   * @param {{force?: boolean, reason?: string}} [options] - sampling options.
   * @returns {Promise<object>} status after the attempt.
   */
  async function sample(options = {}) {
    if (!monitorConfig.enabled) {
      state.status = { state: 'disabled', code: null, message: null, updatedAt: now() }
      return { ...state.status }
    }
    if (state.disposed) return { ...state.status }
    if (state.sampling !== null) return state.sampling
    if (options.force !== true && state.sampledAt > 0 && now() - state.sampledAt < SAMPLE_COOLDOWN_MS) {
      return { ...state.status }
    }
    state.sampledAt = now()
    state.sampling = (async () => {
      try {
        const credential = await resolveApiKey(ctx)
        if (credential === null) {
          state.status = { state: 'unconfigured', code: 'no-credential', message: null, updatedAt: now() }
          return { ...state.status }
        }
        const response = await request({
          endpoint: monitorConfig.endpoint,
          headers: { Authorization: `Bearer ${credential.value}` },
          proxy: monitorConfig.proxy,
          timeoutMs: 20_000,
        })
        if (response === null || typeof response !== 'object' || typeof response.statusCode !== 'number') {
          throw new Error('balance request returned no HTTP status')
        }
        if (response.statusCode !== 200) {
          state.status = {
            state: 'error',
            code: `http-${response.statusCode}`,
            message: null,
            updatedAt: now(),
          }
          report(`balance: endpoint returned HTTP ${response.statusCode}`)
          return { ...state.status }
        }
        let parsed
        try {
          parsed = parseBalancePayload(JSON.parse(String(response.body ?? '')))
        } catch (error) {
          state.status = {
            state: 'error',
            code: 'invalid-response',
            message: error instanceof Error ? error.message : String(error),
            updatedAt: now(),
          }
          report(`balance: invalid response (${state.status.message})`)
          return { ...state.status }
        }
        persistSnapshot(now(), parsed)
        state.status = { state: 'ok', code: null, message: null, updatedAt: now() }
        return { ...state.status }
      } catch (error) {
        state.status = {
          state: 'error',
          code: 'network',
          message: error instanceof Error ? error.message : String(error),
          updatedAt: now(),
        }
        report(`balance: request failed (${state.status.message})`)
        return { ...state.status }
      } finally {
        state.sampling = null
      }
    })()
    return state.sampling
  }

  /**
   * Read the monitor state and daily snapshots for an inclusive range. One
   * preceding day is included so the client can compute the first day's change.
   * @param {{from?: string, to?: string}} [range] - inclusive day keys.
   * @returns {object} balance block.
   */
  function read(range = {}) {
    const end = isValidDayKey(range?.to) ? range.to : dayKey(now())
    const from = isValidDayKey(range?.from) ? range.from : shiftDays(end, -29)
    const loadFrom = shiftDays(from, -1)
    const byDay = []
    if (monitorConfig.enabled) {
      for (const day of dayKeysBetween(loadFrom, end)) {
        const record = readDay(day)
        if (record !== null) byDay.push(record)
      }
    }
    byDay.sort((left, right) => (left.day < right.day ? -1 : left.day > right.day ? 1 : 0))
    const latest = byDay.length > 0 ? byDay[byDay.length - 1].last : null
    return {
      enabled: monitorConfig.enabled,
      endpoint: monitorConfig.endpoint,
      status: { ...state.status },
      current: latest,
      byDay,
    }
  }

  /**
   * Start the hourly timer and one initial sample when enabled.
   * @returns {void}
   */
  function start() {
    if (state.disposed || !monitorConfig.enabled || state.timer !== null) return
    try {
      const timer = setIntervalFn(() => {
        void sample({ reason: 'timer' })
      }, BALANCE_SAMPLE_INTERVAL_MS)
      timer?.unref?.()
      state.timer = timer
    } catch (error) {
      report(`balance: timer registration failed (${error instanceof Error ? error.message : String(error)})`)
    }
    void sample({ reason: 'startup' })
  }

  /**
   * Stop the timer and clear in-flight state.
   * @returns {void}
   */
  function dispose() {
    if (state.disposed) return
    state.disposed = true
    if (state.timer !== null) {
      try {
        clearIntervalFn(state.timer)
      } catch {
        // best effort
      }
      state.timer = null
    }
  }

  return { sample, read, start, dispose, config: monitorConfig }
}

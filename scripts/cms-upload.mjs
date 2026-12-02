// Uploads packaged ZIPs to the Curious Reader CMS as an MCP client (DEVSPEC Module 12).
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { ENGINE_SLUG } from '../src/game/container.ts'

export const DEFAULT_ENDPOINT = 'https://cms.curiouslearning.net/mcp'
export const CHUNK_BYTES = 4 * 1024 * 1024
const MAX_FILE_BYTES = 200 * 1024 * 1024
const RETRY_DELAYS_MS = [2000, 5000, 10000]
const READ_TOOLS = new Set(['list_engine_slugs', 'list_inventory'])
const WRITE_TOOLS = new Set(['begin_upload', 'upload_chunk', 'abort_upload', 'upload_core_game', 'upload_language_pack'])
export const ALLOWED_TOOLS = new Set([...READ_TOOLS, ...WRITE_TOOLS])
const LANG_ZIP = new RegExp(`^${ENGINE_SLUG}-lang-([a-z][a-z0-9-]*)\\.zip$`)
const ENGINE_ZIP = `${ENGINE_SLUG}-core.zip`

const USAGE = `Usage: npm run cms:upload -- [options]

  --dir <path>      Directory with ${ENGINE_ZIP} and/or ${ENGINE_SLUG}-lang-<code>.zip (default: artifacts)
  --only <parts>    Comma-separated subset, e.g. "engine" or "engine,english" (default: every ZIP found)
  --icon <png>      Tile icon attached to each language pack (default: find-match-icon.png)
  --no-icon         Upload language packs without an icon
  --notes <text>    Version notes (required for a confirmable plan)
  --confirm=<id>    Upload exactly the plan with this ID; without it, nothing is written

Reads the personal MCP token from CURIOUS_READER_MCP_TOKEN (environment or .env.local).
Never promotes, demotes, or publishes anything.`

class CmsError extends Error {
  constructor(message, { transient = false } = {}) {
    super(message)
    this.transient = transient
  }
}

const isTransient = (err) => err?.transient ?? true
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const bytesLabel = (n) => `${n.toLocaleString('en-US')} bytes`

export function readZipEntries(buffer, label = 'ZIP') {
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error(`${label} is not a ZIP file`)
  const count = buffer.readUInt16LE(eocd + 10)
  let offset = buffer.readUInt32LE(eocd + 16)
  if (count === 0xffff || offset === 0xffffffff) throw new Error(`${label} uses ZIP64, which is not supported`)
  const entries = []
  for (let n = 0; n < count; n++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error(`${label} has a corrupt central directory`)
    const nameLength = buffer.readUInt16LE(offset + 28)
    entries.push({
      name: buffer.toString('utf8', offset + 46, offset + 46 + nameLength),
      method: buffer.readUInt16LE(offset + 10),
      compressedSize: buffer.readUInt32LE(offset + 20),
      localOffset: buffer.readUInt32LE(offset + 42),
    })
    offset += 46 + nameLength + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
  }
  for (const { name } of entries) {
    if (!name || name.includes('\\') || name.startsWith('/') || name.split('/').some((part) => part === '..')) {
      throw new Error(`${label} has an unsafe path: ${name}`)
    }
  }
  return entries
}

function readZipText(buffer, entry, label) {
  const start = entry.localOffset
  if (buffer.readUInt32LE(start) !== 0x04034b50) throw new Error(`${label} has a corrupt entry: ${entry.name}`)
  const dataStart = start + 30 + buffer.readUInt16LE(start + 26) + buffer.readUInt16LE(start + 28)
  const data = buffer.subarray(dataStart, dataStart + entry.compressedSize)
  if (entry.method === 0) return data.toString('utf8')
  if (entry.method === 8) return zlib.inflateRawSync(data).toString('utf8')
  throw new Error(`${label} uses unsupported compression for ${entry.name}`)
}

const fileNames = (entries) => entries.map((entry) => entry.name).filter((name) => !name.endsWith('/'))

export function validateEngineZip(buffer, label = ENGINE_ZIP) {
  const entries = readZipEntries(buffer, label)
  const index = entries.find((entry) => entry.name === 'index.html')
  if (!index) throw new Error(`${label} has no index.html at its root`)
  if (entries.some(({ name }) => name === 'lang' || name.startsWith('lang/'))) throw new Error(`${label} must not contain lang/`)
  if (entries.some(({ name }) => name.endsWith('.map'))) throw new Error(`${label} must not contain .map files`)
  const html = readZipText(buffer, index, label)
  if (/type\s*=\s*["']?module/i.test(html) || /\bcrossorigin\b/i.test(html)) {
    throw new Error(`${label} index.html must not use type="module" or crossorigin`)
  }
  return fileNames(entries)
}

export function validateLangZip(buffer, langCode, label = `${ENGINE_SLUG}-lang-${langCode}.zip`) {
  const entries = readZipEntries(buffer, label)
  const prefix = `lang/${langCode}/`
  const outside = entries.find(({ name }) => name !== 'lang/' && !name.startsWith(prefix))
  if (outside) throw new Error(`${label} has a path outside ${prefix}: ${outside.name}`)
  for (const required of ['pack.json', 'trials/index.json']) {
    if (!entries.some(({ name }) => name === prefix + required)) throw new Error(`${label} is missing ${prefix}${required}`)
  }
  return fileNames(entries)
}

export function validateIcon(buffer, label = 'icon') {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (buffer.length < 24 || !buffer.subarray(0, 8).equals(signature) || buffer.toString('ascii', 12, 16) !== 'IHDR') {
    throw new Error(`${label} is not a PNG file`)
  }
  const width = buffer.readUInt32BE(16)
  const height = buffer.readUInt32BE(20)
  if (width !== height || width < 192) throw new Error(`${label} must be a square PNG of at least 192×192 (got ${width}×${height})`)
  return { width, height }
}

export function checkOverlap(engineFiles, langFiles, label) {
  const engine = new Set(engineFiles)
  const shared = langFiles.find((name) => engine.has(name))
  if (shared) throw new Error(`${label} overwrites an engine file: ${shared}`)
}

function checkEndpoint(value) {
  let url
  try { url = new URL(value) } catch { throw new Error(`CMS_MCP_URL is not a valid URL: ${value}`) }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) {
    throw new Error('The CMS endpoint must use HTTPS (plain HTTP is allowed only for loopback test servers)')
  }
  return url
}

function parseRpc(text) {
  const data = text.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
  const candidates = data.length ? data : [text]
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const message = JSON.parse(candidates[i])
      if (message && (message.result !== undefined || message.error !== undefined)) return message
    } catch { /* keep looking */ }
  }
  throw new CmsError(`Unexpected CMS response: ${text.slice(0, 200)}`, { transient: true })
}

export function createClient({ url, token, fetchImpl = fetch, retryDelaysMs = RETRY_DELAYS_MS, timeoutMs = 120_000 }) {
  let nextId = 0
  async function post(name, args) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-api-key': token },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args } }),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const text = await res.text()
    if (res.status === 401 || res.status === 403) {
      throw new CmsError(`CMS rejected the MCP token for ${name} (HTTP ${res.status}); check CURIOUS_READER_MCP_TOKEN and its scope`)
    }
    if (!res.ok) throw new CmsError(`${name} failed with HTTP ${res.status}: ${text.slice(0, 300)}`, { transient: res.status >= 500 || res.status === 429 })
    const message = parseRpc(text)
    if (message.error) throw new CmsError(`${name} failed: ${message.error.message ?? JSON.stringify(message.error)}`)
    const body = message.result?.content?.find((item) => item.type === 'text')?.text ?? ''
    if (message.result?.isError) throw new CmsError(`${name} failed: ${body}`)
    try { return JSON.parse(body) } catch { return body }
  }
  return {
    async call(name, args = {}, { retry = READ_TOOLS.has(name) } = {}) {
      if (!ALLOWED_TOOLS.has(name)) throw new Error(`Refusing to call CMS tool "${name}": it is not in the upload allowlist`)
      for (let attempt = 0; ; attempt++) {
        try {
          return await post(name, args)
        } catch (err) {
          if (!retry || !isTransient(err) || attempt >= retryDelaysMs.length) throw err
          await sleep(retryDelaysMs[attempt])
        }
      }
    },
  }
}

function collectParts(dir, only) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new Error(`ZIP directory not found: ${dir}`)
  const parts = []
  for (const file of fs.readdirSync(dir).sort()) {
    const langCode = LANG_ZIP.exec(file)?.[1]
    if (file === ENGINE_ZIP) parts.unshift({ kind: 'engine', name: 'engine', langCode: null, filename: file })
    else if (langCode) parts.push({ kind: 'lang', name: langCode, langCode, filename: file })
  }
  let selected = parts
  if (only) {
    const names = only.split(',').map((name) => name.trim()).filter(Boolean)
    const missing = names.filter((name) => !parts.some((part) => part.name === name))
    if (missing.length) throw new Error(`No ZIP in ${dir} for: ${missing.join(', ')}`)
    selected = parts.filter((part) => names.includes(part.name))
  }
  if (!selected.length) throw new Error(`No ${ENGINE_ZIP} or ${ENGINE_SLUG}-lang-<code>.zip files found in ${dir}`)
  return selected.map((part) => ({ ...part, path: path.join(dir, part.filename) }))
}

function prepareLocal({ dir, only, iconPath }) {
  const parts = collectParts(dir, only)
  const allNames = new Map()
  for (const part of parts) {
    const bytes = fs.readFileSync(part.path)
    if (bytes.length > MAX_FILE_BYTES) throw new Error(`${part.filename} is larger than 200 MB`)
    const names = part.kind === 'engine' ? validateEngineZip(bytes, part.filename) : validateLangZip(bytes, part.langCode, part.filename)
    allNames.set(part.filename, names)
    Object.assign(part, { size: bytes.length, sha256: sha256(bytes) })
  }
  const engineZip = path.join(dir, ENGINE_ZIP)
  if (fs.existsSync(engineZip)) {
    const engineNames = allNames.get(ENGINE_ZIP) ?? validateEngineZip(fs.readFileSync(engineZip))
    for (const part of parts.filter((item) => item.kind === 'lang')) checkOverlap(engineNames, allNames.get(part.filename), part.filename)
  }
  let icon = null
  if (iconPath && parts.some((part) => part.kind === 'lang')) {
    if (!fs.existsSync(iconPath)) throw new Error(`Icon not found: ${iconPath} (pass --icon <png> or --no-icon)`)
    const bytes = fs.readFileSync(iconPath)
    validateIcon(bytes, path.basename(iconPath))
    icon = { path: iconPath, size: bytes.length, sha256: sha256(bytes) }
  }
  return { parts, icon }
}

const asList = (value, keys) => (Array.isArray(value) ? value : keys.map((key) => value?.[key]).find(Array.isArray) ?? [])

function latestItem(inventory, part) {
  return inventory
    .filter((item) => item.engineSlug === ENGINE_SLUG && item.kind === part.kind && (part.kind === 'engine' || item.langCode === part.langCode))
    .sort((a, b) => (b.version ?? 0) - (a.version ?? 0))[0] ?? null
}

async function preflight(client, parts) {
  const slugs = asList(await client.call('list_engine_slugs'), ['engines', 'slugs', 'items'])
  const engine = slugs.find((item) => item.slug === ENGINE_SLUG)
  if (!engine) throw new Error(`Engine slug "${ENGINE_SLUG}" is not reserved in the CMS`)
  if (!engine.initialized) throw new Error(`Engine "${ENGINE_SLUG}" is not initialized; its first upload is outside this command's scope`)
  if (engine.engine?.hasCoreLevel) throw new Error(`Engine "${ENGINE_SLUG}" is not a Layout A (engine + language) engine`)
  const inventory = asList(await client.call('list_inventory'), ['items', 'inventory'])
  for (const part of parts) part.latestVersion = latestItem(inventory, part)?.version ?? null
}

function planId({ endpoint, notes, parts, icon }) {
  if (!notes) return null
  const material = JSON.stringify({
    endpoint, engineSlug: ENGINE_SLUG, notes,
    icon: icon && { size: icon.size, sha256: icon.sha256 },
    parts: parts.map(({ kind, langCode, filename, size, sha256: hash, latestVersion }) => ({ kind, langCode, filename, size, sha256: hash, latestVersion })),
  })
  return sha256(material).slice(0, 12)
}

function printPlan(log, { endpoint, notes, parts, icon, id, cwd }) {
  log(`CMS endpoint: ${endpoint}`)
  log(`Engine: ${ENGINE_SLUG} (reserved, initialized, engine + language layout)`)
  log('Upload plan (new development versions; nothing is promoted or published):')
  parts.forEach((part, i) => {
    const target = part.kind === 'engine' ? 'upload_core_game' : `upload_language_pack ${part.langCode}`
    const latest = part.latestVersion == null ? 'none yet' : `v${part.latestVersion}`
    log(`  ${i + 1}. ${path.relative(cwd, part.path)} -> ${target}`)
    log(`     ${bytesLabel(part.size)}, sha256 ${part.sha256}, current latest ${latest}`)
    if (part.kind === 'lang') log(`     icon: ${icon ? `${path.relative(cwd, icon.path)} (${bytesLabel(icon.size)}, sha256 ${icon.sha256})` : 'none'}`)
  })
  log(`Version notes: ${notes ? JSON.stringify(notes) : '(none — add --notes to get a confirmable plan)'}`)
  log(`Plan ID: ${id ?? '(none)'}`)
}

async function sendChunk(client, uploadId, chunkIndex, chunk, retryDelaysMs) {
  const args = { uploadId, chunkIndex, dataBase64: chunk.toString('base64') }
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.call('upload_chunk', args, { retry: false })
    } catch (err) {
      const expected = /expected\s+chunk\s*index\D{0,3}(\d+)/i.exec(err.message)
      if (attempt > 0 && expected && Number(expected[1]) === chunkIndex + 1) return { nextChunkIndex: chunkIndex + 1 }
      if (!isTransient(err) || attempt >= retryDelaysMs.length) throw err
      await sleep(retryDelaysMs[attempt])
    }
  }
}

async function uploadPart(client, part, { notes, icon, chunkBytes, retryDelaysMs, log }) {
  const bytes = fs.readFileSync(part.path)
  if (sha256(bytes) !== part.sha256) throw new Error(`${part.filename} changed after the plan was made`)
  const begin = await client.call('begin_upload', { filename: part.filename, totalSize: bytes.length })
  const uploadId = begin?.uploadId
  if (typeof uploadId !== 'string' || !uploadId) throw new Error(`begin_upload returned no uploadId for ${part.filename}`)
  const total = Math.ceil(bytes.length / chunkBytes)
  try {
    let last = null
    for (let index = 0; index < total; index++) {
      const chunk = bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes)
      last = await sendChunk(client, uploadId, index, chunk, retryDelaysMs)
      if (last?.nextChunkIndex !== undefined && last.nextChunkIndex !== index + 1) {
        throw new Error(`CMS expects chunk ${last.nextChunkIndex} after chunk ${index}`)
      }
      if (last?.bytesReceived !== undefined && last.bytesReceived !== index * chunkBytes + chunk.length) {
        throw new Error(`CMS reports ${last.bytesReceived} bytes received after chunk ${index}`)
      }
      log(`   chunk ${index + 1}/${total} sent (${bytesLabel(chunk.length)})`)
    }
    if (last?.complete === false) throw new Error(`CMS reports ${part.filename} incomplete after the last chunk`)
    if (last?.sha256 && String(last.sha256).toLowerCase() !== part.sha256) {
      throw new Error(`CMS checksum ${last.sha256} does not match local ${part.sha256} for ${part.filename}`)
    }
  } catch (err) {
    await client.call('abort_upload', { uploadId }, { retry: false }).then(
      () => log(`   aborted upload session ${uploadId}`),
      (abortErr) => log(`   could not abort upload session ${uploadId}: ${abortErr.message}`),
    )
    throw err
  }
  const args = { engineSlug: ENGINE_SLUG, uploadId, sha256: part.sha256, filename: part.filename, versionNotes: notes }
  if (part.kind === 'lang') {
    args.langCode = part.langCode
    if (icon) args.iconBase64 = fs.readFileSync(icon.path).toString('base64')
  }
  try {
    return await client.call(part.kind === 'engine' ? 'upload_core_game' : 'upload_language_pack', args, { retry: false })
  } catch (err) {
    if (!isTransient(err)) await client.call('abort_upload', { uploadId }, { retry: false }).catch(() => {})
    else err.message += ' (the CMS may still have stored it; run a dry run to check the latest version before retrying)'
    throw err
  }
}

async function download(fetchImpl, url, retryDelaysMs) {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(120_000) })
      if (!res.ok) throw new CmsError(`GET ${url} returned HTTP ${res.status}`, { transient: res.status >= 500 || res.status === 429 })
      return Buffer.from(await res.arrayBuffer())
    } catch (err) {
      if (!isTransient(err) || attempt >= retryDelaysMs.length) throw err
      await sleep(retryDelaysMs[attempt])
    }
  }
}

async function verifyPart(client, part, result, { icon, origin, fetchImpl, retryDelaysMs }) {
  const inventory = asList(await client.call('list_inventory'), ['items', 'inventory'])
  const reported = result?.id && inventory.find((entry) => entry.id === result.id && latestItem([entry], part))
  const item = reported || latestItem(inventory, part)
  if (!item || (item.version ?? 0) <= (part.latestVersion ?? 0)) throw new Error(`Inventory shows no new version for ${part.filename}`)
  if (item.size !== part.size) throw new Error(`Inventory size ${item.size} does not match local ${part.size} for ${part.filename}`)
  if (item.status !== 'development') throw new Error(`New ${part.filename} version has status ${item.status}, expected development`)
  const zip = await download(fetchImpl, `${origin}/api/content/zip/${item.id}`, retryDelaysMs)
  if (sha256(zip) !== part.sha256) throw new Error(`Downloaded ${part.filename} (${item.id}) does not match the local SHA-256`)
  if (part.kind === 'lang' && icon) {
    const png = await download(fetchImpl, `${origin}/api/content/icon/${item.id}`, retryDelaysMs)
    if (sha256(png) !== icon.sha256) throw new Error(`Downloaded icon for ${item.id} does not match the local SHA-256`)
  }
  return item
}

export async function main(argv, {
  env = process.env, cwd = process.cwd(), log = console.log, error = console.error,
  fetchImpl = fetch, chunkBytes = CHUNK_BYTES, retryDelaysMs = RETRY_DELAYS_MS,
} = {}) {
  const token = env.CURIOUS_READER_MCP_TOKEN?.trim()
  const redact = (value) => (token ? String(value).split(token).join('[REDACTED]') : String(value))
  const out = (message) => log(redact(message))
  try {
    const { values } = parseArgs({
      args: argv,
      options: {
        dir: { type: 'string', default: 'artifacts' }, only: { type: 'string' },
        icon: { type: 'string', default: 'find-match-icon.png' }, 'no-icon': { type: 'boolean', default: false },
        notes: { type: 'string' }, confirm: { type: 'string' }, help: { type: 'boolean', default: false },
      },
    })
    if (values.help) { log(USAGE); return 0 }
    if (!token) throw new Error('CURIOUS_READER_MCP_TOKEN is not set; add it to the git-ignored .env.local')
    const url = checkEndpoint(env.CMS_MCP_URL || DEFAULT_ENDPOINT)
    const endpoint = url.href
    const notes = values.notes?.trim() || null
    if (values.confirm !== undefined && !notes) throw new Error('--confirm requires --notes; nothing was uploaded')

    const { parts, icon } = prepareLocal({
      dir: path.resolve(cwd, values.dir), only: values.only,
      iconPath: values['no-icon'] ? null : path.resolve(cwd, values.icon),
    })
    const client = createClient({ url: endpoint, token, fetchImpl, retryDelaysMs })
    await preflight(client, parts)
    const id = planId({ endpoint, notes, parts, icon })
    printPlan(out, { endpoint, notes, parts, icon, id, cwd })

    if (values.confirm === undefined) {
      out(id ? `Dry run only; nothing was written. To upload exactly this plan, rerun with --confirm=${id}` : 'Dry run only; nothing was written.')
      return 0
    }
    if (values.confirm !== id) {
      throw new Error(`Plan ID ${values.confirm} does not match the current plan ${id}; nothing was uploaded. Review the new plan first`)
    }

    const results = []
    for (const [i, part] of parts.entries()) {
      out(`Uploading ${i + 1}/${parts.length}: ${part.filename}`)
      const result = await uploadPart(client, part, { notes, icon, chunkBytes, retryDelaysMs, log: out })
      const item = await verifyPart(client, part, result, { icon, origin: url.origin, fetchImpl, retryDelaysMs })
      out(`   verified ${part.filename}: ${item.id}, v${item.version}, ${item.status}, download SHA-256 matches${part.kind === 'lang' && icon ? ', icon matches' : ''}`)
      results.push({ part, item })
    }
    out('Upload complete. Nothing was promoted or published.')
    for (const { part, item } of results) out(`  ${part.filename}: v${item.version} ${item.id}`)
    return 0
  } catch (err) {
    error(redact(`Error: ${err.message}`))
    return 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
}

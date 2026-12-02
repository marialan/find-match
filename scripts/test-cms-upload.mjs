import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { checkOverlap, createClient, main, validateEngineZip, validateIcon, validateLangZip } from './cms-upload.mjs'

const TOKEN = 'crmcp_test_secret_value'
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-upload-test-'))

function makeZip(files) {
  const parts = []
  const central = []
  let offset = 0
  for (const [name, content = '', deflate = false] of files) {
    const nameBytes = Buffer.from(name)
    const raw = Buffer.from(content)
    const data = deflate ? zlib.deflateRawSync(raw) : raw
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(deflate ? 8 : 0, 8)
    local.writeUInt32LE(zlib.crc32(raw), 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt16LE(20, 4)
    entry.writeUInt16LE(20, 6)
    entry.writeUInt16LE(deflate ? 8 : 0, 10)
    entry.writeUInt32LE(zlib.crc32(raw), 16)
    entry.writeUInt32LE(data.length, 20)
    entry.writeUInt32LE(raw.length, 24)
    entry.writeUInt16LE(nameBytes.length, 28)
    entry.writeUInt32LE(offset, 42)
    parts.push(local, nameBytes, data)
    central.push(entry, nameBytes)
    offset += 30 + nameBytes.length + data.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(files.length, 8)
  end.writeUInt16LE(files.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

function makePng(width, height) {
  const png = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  png[24] = 8
  png[25] = 6
  return png
}

const html = '<!doctype html><script defer src="./assets/index.js"></script>'
const engineFiles = () => [['index.html', html, true], ['assets/'], ['assets/index.js', crypto.randomBytes(3500)]]
const langFiles = () => [
  ['lang/'], ['lang/english/'], ['lang/english/pack.json', '{"code":"english","speechLocale":"en-US"}'],
  ['lang/english/trials/index.json', '{"trials":[1]}'], ['lang/english/audios/a.mp3', crypto.randomBytes(3000)],
]
const icon = makePng(192, 192)
const iconPath = path.join(tmp, 'icon.png')
fs.writeFileSync(iconPath, icon)

let fixtureCount = 0
function fixtureDir({ engine = makeZip(engineFiles()), lang = makeZip(langFiles()) } = {}) {
  const dir = path.join(tmp, `zips-${++fixtureCount}`)
  fs.mkdirSync(dir)
  if (engine) fs.writeFileSync(path.join(dir, 'findmatch-core.zip'), engine)
  if (lang) fs.writeFileSync(path.join(dir, 'findmatch-lang-english.zip'), lang)
  return dir
}

async function startMock(options = {}) {
  const state = {
    calls: [], downloads: [], sessions: new Map(), stored: new Map(), seq: 0,
    inventory: [
      { id: 'engine-v5', kind: 'engine', engineSlug: 'findmatch', langCode: null, version: 5, status: 'development', size: 1 },
      { id: 'lang-v5', kind: 'lang', engineSlug: 'findmatch', langCode: 'english', version: 5, status: 'development', size: 1 },
      { id: 'other-v9', kind: 'engine', engineSlug: 'other', langCode: null, version: 9, status: 'development', size: 1 },
    ],
  }
  const failedOnce = new Set()
  const server = http.createServer(async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    const url = new URL(req.url, 'http://mock')
    if (req.method === 'GET') {
      state.downloads.push({ path: url.pathname, apiKey: req.headers['x-api-key'] })
      const [, type, id] = /^\/api\/content\/(zip|icon)\/(.+)$/.exec(url.pathname) ?? []
      const file = state.stored.get(id)?.[type]
      if (!file) { res.writeHead(404); res.end(); return }
      res.writeHead(200)
      res.end(options.corruptDownload ? Buffer.concat([file, Buffer.from('x')]) : file)
      return
    }
    const rpc = JSON.parse(Buffer.concat(body).toString())
    const { name, arguments: args } = rpc.params
    state.calls.push({ name, args, apiKey: req.headers['x-api-key'] })
    const reply = (payload, isError = false) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const result = { content: [{ type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) }], ...(isError && { isError: true }) }
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result })}\n\n`)
    }
    const unavailable = () => { res.writeHead(503); res.end('temporarily unavailable') }
    const session = state.sessions.get(args.uploadId)
    switch (name) {
      case 'list_engine_slugs':
        return reply([{ slug: 'other', initialized: true }, { slug: 'findmatch', initialized: true, engine: { slug: 'findmatch', hasCoreLevel: false } }])
      case 'list_inventory':
        return reply(state.inventory)
      case 'begin_upload': {
        const uploadId = `up-${++state.seq}`
        state.sessions.set(uploadId, { ...args, chunks: [] })
        return reply({ uploadId })
      }
      case 'upload_chunk': {
        if (!session) return reply('unknown or expired uploadId', true)
        const key = `${args.uploadId}:${args.chunkIndex}`
        if (options.failChunk === args.chunkIndex) return reply(`Chunk rejected: storage error (token ${TOKEN})`, true)
        if (options.transientChunk === args.chunkIndex && !failedOnce.has(key)) { failedOnce.add(key); return unavailable() }
        if (args.chunkIndex !== session.chunks.length) {
          return reply(`Out-of-order chunk: expected chunkIndex ${session.chunks.length}, got ${args.chunkIndex}`, true)
        }
        session.chunks.push(Buffer.from(args.dataBase64, 'base64'))
        if (options.lostChunk === args.chunkIndex && !failedOnce.has(key)) { failedOnce.add(key); return unavailable() }
        const assembled = Buffer.concat(session.chunks)
        const complete = assembled.length === session.totalSize
        return reply({
          uploadId: args.uploadId, bytesReceived: assembled.length, nextChunkIndex: session.chunks.length,
          ...(complete && { complete: true, sha256: options.badServerSha ? '0'.repeat(64) : sha(assembled) }),
        })
      }
      case 'abort_upload':
        state.sessions.delete(args.uploadId)
        return reply({ aborted: true })
      case 'upload_core_game':
      case 'upload_language_pack': {
        if (!session) return reply('unknown or expired uploadId', true)
        const zip = Buffer.concat(session.chunks)
        if (args.sha256 !== sha(zip)) return reply('sha256 mismatch', true)
        const kind = name === 'upload_core_game' ? 'engine' : 'lang'
        const langCode = args.langCode ?? null
        const version = Math.max(0, ...state.inventory.filter((item) => item.engineSlug === 'findmatch' && item.kind === kind && item.langCode === langCode).map((item) => item.version)) + 1
        const id = crypto.randomUUID()
        state.inventory.push({ id, kind, engineSlug: 'findmatch', langCode, version, status: 'development', size: zip.length, filename: args.filename, hasIcon: Boolean(args.iconBase64) })
        state.stored.set(id, { zip, icon: args.iconBase64 && Buffer.from(args.iconBase64, 'base64') })
        state.sessions.delete(args.uploadId)
        return reply({ id, version, status: 'development' })
      }
      default:
        return reply(`Unknown tool ${name}`, true)
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { state, url: `http://127.0.0.1:${server.address().port}/mcp`, close: () => new Promise((resolve) => server.close(resolve)) }
}

async function run(args, { url, env, fetchImpl } = {}) {
  const lines = []
  const code = await main(args, {
    env: env ?? { CURIOUS_READER_MCP_TOKEN: TOKEN, CMS_MCP_URL: url }, cwd: tmp, fetchImpl,
    log: (line) => lines.push(String(line)), error: (line) => lines.push(String(line)),
    chunkBytes: 1000, retryDelaysMs: [0, 0, 0],
  })
  return { code, output: lines.join('\n') }
}

const writeNames = (state) => state.calls.map((call) => call.name).filter((name) => !['list_engine_slugs', 'list_inventory'].includes(name))
const planIdFrom = (output) => /Plan ID: ([0-9a-f]{12})/.exec(output)?.[1]
const uploadArgs = (dir) => ['--dir', dir, '--icon', iconPath, '--notes', 'Test build']

async function dryThenConfirm(dir, mockOptions) {
  const mock = await startMock(mockOptions)
  try {
    const dry = await run(uploadArgs(dir), { url: mock.url })
    assert.equal(dry.code, 0, dry.output)
    const id = planIdFrom(dry.output)
    assert.ok(id, dry.output)
    const confirmed = await run([...uploadArgs(dir), `--confirm=${id}`], { url: mock.url })
    return { ...confirmed, state: mock.state }
  } finally {
    await mock.close()
  }
}

try {
  // TC-12.1: local validation
  assert.deepEqual(validateEngineZip(makeZip(engineFiles())), ['index.html', 'assets/index.js'])
  assert.throws(() => validateEngineZip(makeZip([['assets/index.js', 'x']])), /no index\.html/)
  assert.throws(() => validateEngineZip(makeZip([...engineFiles(), ['lang/english/pack.json', '{}']])), /must not contain lang/)
  assert.throws(() => validateEngineZip(makeZip([['index.html', '<script type="module" src="./a.js"></script>', true]])), /type="module"/)
  assert.throws(() => validateEngineZip(makeZip([['index.html', html], ['..\\evil.js', 'x']])), /unsafe path/)
  assert.ok(validateLangZip(makeZip(langFiles()), 'english').includes('lang/english/pack.json'))
  assert.throws(() => validateLangZip(makeZip([...langFiles(), ['index.html', html]]), 'english'), /outside lang\/english\//)
  assert.throws(() => validateLangZip(makeZip(langFiles().filter(([name]) => !name.endsWith('pack.json'))), 'english'), /missing lang\/english\/pack\.json/)
  assert.throws(() => checkOverlap(['index.html', 'lang/english/pack.json'], ['lang/english/pack.json'], 'lang.zip'), /overwrites an engine file/)
  assert.deepEqual(validateIcon(icon), { width: 192, height: 192 })
  assert.throws(() => validateIcon(Buffer.from('GIF89a not a png at all......')), /not a PNG/)
  assert.throws(() => validateIcon(makePng(400, 200)), /square PNG/)
  assert.throws(() => validateIcon(makePng(128, 128)), /at least 192/)
  {
    const mock = await startMock()
    const bad = fixtureDir({ engine: makeZip([['index.html', html], ['lang/english/pack.json', '{}']]) })
    const result = await run(uploadArgs(bad), { url: mock.url })
    await mock.close()
    assert.equal(result.code, 1)
    assert.match(result.output, /must not contain lang/)
    assert.equal(mock.state.calls.length, 0)
  }
  console.log('cms upload TC-12.1 local validation: ok')

  // TC-12.2: dry run is read-only and never prints the token
  {
    const dir = fixtureDir()
    const mock = await startMock()
    const result = await run(uploadArgs(dir), { url: mock.url })
    await mock.close()
    assert.equal(result.code, 0, result.output)
    assert.deepEqual(mock.state.calls.map((call) => call.name), ['list_engine_slugs', 'list_inventory'])
    assert.ok(mock.state.calls.every((call) => call.apiKey === TOKEN))
    for (const file of ['findmatch-core.zip', 'findmatch-lang-english.zip']) {
      const bytes = fs.readFileSync(path.join(dir, file))
      assert.ok(result.output.includes(sha(bytes)), `missing sha256 for ${file}`)
      assert.ok(result.output.includes(`${bytes.length.toLocaleString('en-US')} bytes`))
    }
    assert.match(result.output, /current latest v5/)
    assert.ok(planIdFrom(result.output))
    assert.match(result.output, /nothing was written/)
    assert.equal(mock.state.downloads.length, 0)
    assert.ok(!result.output.includes(TOKEN))
  }
  console.log('cms upload TC-12.2 read-only dry run: ok')

  // TC-12.3: confirmed upload is chunked, byte-identical, and verified
  {
    const dir = fixtureDir()
    const { code, output, state } = await dryThenConfirm(dir)
    assert.equal(code, 0, output)
    const names = writeNames(state)
    const engineFinal = names.indexOf('upload_core_game')
    assert.ok(engineFinal > 0 && engineFinal < names.indexOf('upload_language_pack'), names.join(','))
    assert.ok(!names.includes('abort_upload'))
    const begins = state.calls.filter((call) => call.name === 'begin_upload')
    assert.equal(begins.length, 2)
    for (const [index, file] of ['findmatch-core.zip', 'findmatch-lang-english.zip'].entries()) {
      const bytes = fs.readFileSync(path.join(dir, file))
      const uploadId = `up-${index + 1}`
      assert.deepEqual(begins[index].args, { filename: file, totalSize: bytes.length })
      const chunks = state.calls.filter((call) => call.name === 'upload_chunk' && call.args.uploadId === uploadId)
      assert.deepEqual(chunks.map((call) => call.args.chunkIndex), [...chunks.keys()])
      assert.ok(chunks.length > 1, 'expected a multi-chunk upload')
      assert.ok(Buffer.concat(chunks.map((call) => Buffer.from(call.args.dataBase64, 'base64'))).equals(bytes))
      const final = state.calls.find((call) => call.name.startsWith('upload_') && call.name !== 'upload_chunk' && call.args.uploadId === uploadId)
      assert.equal(final.args.sha256, sha(bytes))
      assert.equal(final.args.versionNotes, 'Test build')
      assert.equal(final.args.engineSlug, 'findmatch')
      if (index === 0) assert.equal(final.args.iconBase64, undefined)
      else assert.deepEqual([final.args.langCode, final.args.iconBase64], ['english', icon.toString('base64')])
      const item = state.inventory.find((entry) => entry.filename === file)
      assert.equal(item.version, 6)
      assert.ok(state.downloads.some((download) => download.path === `/api/content/zip/${item.id}`))
    }
    assert.ok(state.downloads.some((download) => download.path.startsWith('/api/content/icon/')))
    assert.ok(state.downloads.every((download) => download.apiKey === undefined))
    assert.match(output, /Nothing was promoted or published/)
    assert.ok(!output.includes(TOKEN))
  }
  console.log('cms upload TC-12.3 confirmed chunked upload: ok')

  // TC-12.4: no writes without an exactly matching, annotated plan
  {
    const dir = fixtureDir()
    const mock = await startMock()
    const dry = await run(uploadArgs(dir), { url: mock.url })
    const id = planIdFrom(dry.output)
    const wrong = await run([...uploadArgs(dir), '--confirm=000000000000'], { url: mock.url })
    assert.equal(wrong.code, 1)
    assert.match(wrong.output, /does not match the current plan/)
    fs.writeFileSync(path.join(dir, 'findmatch-lang-english.zip'), makeZip(langFiles()))
    const changed = await run([...uploadArgs(dir), `--confirm=${id}`], { url: mock.url })
    assert.equal(changed.code, 1)
    assert.match(changed.output, /does not match the current plan/)
    const callsBefore = mock.state.calls.length
    const noNotes = await run(['--dir', dir, '--icon', iconPath, `--confirm=${id}`], { url: mock.url })
    await mock.close()
    assert.equal(noNotes.code, 1)
    assert.match(noNotes.output, /--confirm requires --notes/)
    assert.equal(mock.state.calls.length, callsBefore)
    assert.deepEqual(writeNames(mock.state), [])
  }
  console.log('cms upload TC-12.4 plan confirmation: ok')

  // TC-12.5: retries, aborts, and verification failures
  {
    const dir = fixtureDir()
    const { code, output, state } = await dryThenConfirm(dir, { transientChunk: 1, lostChunk: 2 })
    assert.equal(code, 0, output)
    const engine = fs.readFileSync(path.join(dir, 'findmatch-core.zip'))
    const item = state.inventory.find((entry) => entry.filename === 'findmatch-core.zip')
    assert.ok(state.stored.get(item.id).zip.equals(engine))
  }
  {
    const { code, output, state } = await dryThenConfirm(fixtureDir(), { failChunk: 1 })
    assert.equal(code, 1)
    assert.deepEqual(writeNames(state), ['begin_upload', 'upload_chunk', 'upload_chunk', 'abort_upload'])
    assert.equal(state.calls.find((call) => call.name === 'abort_upload').args.uploadId, 'up-1')
    assert.ok(output.includes('[REDACTED]') && !output.includes(TOKEN), output)
  }
  {
    const { code, output, state } = await dryThenConfirm(fixtureDir(), { badServerSha: true })
    assert.equal(code, 1)
    assert.match(output, /CMS checksum .* does not match/)
    const names = writeNames(state)
    assert.equal(names.at(-1), 'abort_upload')
    assert.ok(!names.includes('upload_core_game') && names.filter((name) => name === 'begin_upload').length === 1)
  }
  {
    const { code, output, state } = await dryThenConfirm(fixtureDir(), { corruptDownload: true })
    assert.equal(code, 1)
    assert.match(output, /does not match the local SHA-256/)
    assert.equal(writeNames(state).filter((name) => name === 'begin_upload').length, 1)
  }
  console.log('cms upload TC-12.5 retry and failure handling: ok')

  // TC-12.6: tools outside the allowlist are refused locally
  {
    let requests = 0
    const client = createClient({ url: 'https://cms.example.org/mcp', token: TOKEN, fetchImpl: async () => { requests++; throw new Error('unexpected request') } })
    for (const name of ['promote_content', 'demote_content', 'update_manifest', 'update_version_notes', 'create_engine_slug']) {
      await assert.rejects(client.call(name, {}), /not in the upload allowlist/)
    }
    assert.equal(requests, 0)
  }
  console.log('cms upload TC-12.6 tool allowlist: ok')

  // TC-12.7: missing token or insecure endpoint stops before any request
  {
    let requests = 0
    const fetchImpl = async () => { requests++; throw new Error('unexpected request') }
    const dir = fixtureDir()
    const missing = await run(uploadArgs(dir), { env: { CMS_MCP_URL: 'https://cms.example.org/mcp' }, fetchImpl })
    assert.equal(missing.code, 1)
    assert.match(missing.output, /CURIOUS_READER_MCP_TOKEN is not set/)
    const insecure = await run(uploadArgs(dir), { env: { CURIOUS_READER_MCP_TOKEN: TOKEN, CMS_MCP_URL: 'http://cms.example.org/mcp' }, fetchImpl })
    assert.equal(insecure.code, 1)
    assert.match(insecure.output, /must use HTTPS/)
    assert.equal(requests, 0)
  }
  console.log('cms upload TC-12.7 credential and endpoint guards: ok')
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

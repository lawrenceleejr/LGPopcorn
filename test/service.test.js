'use strict'
// End to end: the real TV service bundle, streaming from a real local swarm.
//   NODE_BIN=/path/to/node npm test     run the service under another Node version
const test = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { spawn, execFileSync } = require('child_process')
const WebTorrent = require('webtorrent')
const createTorrent = require('create-torrent')
const { Server: Tracker } = require('bittorrent-tracker')
const { Engine } = require('../engine/engine')

const MB = 1024 * 1024
const SIZE = 180 * MB + 12345 // well past the 96 MB the service may hold
const film = crypto.randomBytes(SIZE)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lgpopcorn-'))
const cleanup = []
let base

const listen = s => new Promise(resolve => s.listen(0, '127.0.0.1', () => resolve(s.address().port)))
const md5 = b => crypto.createHash('md5').update(b).digest('hex')
const api = p => fetch(base + '/api/' + p).then(r => r.json())
const range = async (a, b, id = 'swarm') => {
  const res = await fetch(`${base}/stream/${id}`, { headers: { range: `bytes=${a}-${b}` } })
  assert.equal(res.status, 206)
  assert.equal(res.headers.get('content-range'), `bytes ${a}-${b}/${SIZE}`)
  return Buffer.from(await res.arrayBuffer())
}

test.before(async () => {
  const tracker = new Tracker({ udp: false, ws: false, stats: false })
  await new Promise(resolve => tracker.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => tracker.close())
  const announce = [`http://127.0.0.1:${tracker.http.address().port}/announce`]

  // Other files around the film, so its offset is not piece-aligned.
  const files = () => [['a.txt', Buffer.alloc(54321, 1)], ['film.mp4', film], ['z.txt', Buffer.alloc(999, 2)]]
    .map(([name, buf]) => Object.assign(Buffer.from(buf), { name }))
  const make = (name, urlList) => new Promise((resolve, reject) =>
    createTorrent(files(), { name, announceList: [announce], urlList, pieceLength: MB }, (err, t) => err ? reject(err) : resolve(t)))

  const torrents = {}
  const web = http.createServer((req, res) => {
    const name = req.url.split('/').pop()
    if (torrents[name]) return res.end(torrents[name])
    if (req.url.startsWith('/dead/')) return req.socket.destroy()
    if (req.url.startsWith('/stuck/')) return // accepts, never answers
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range)
    const file = files().find(f => f.name === name)
    res.statusCode = 206
    res.end(file.slice(+m[1], +m[2] + 1))
  })
  const webPort = await listen(web)
  cleanup.push(() => { web.closeAllConnections(); web.close() })
  torrents['swarm.torrent'] = await make('swarm')
  torrents['webseed.torrent'] = await make('webseed', [`http://127.0.0.1:${webPort}/files/`])
  torrents['troubled.torrent'] = await make('troubled', ['dead', 'stuck', 'files'].map(p => `http://127.0.0.1:${webPort}/${p}/`))

  const seeder = new WebTorrent({ dht: false, lsd: false, utp: false })
  cleanup.push(() => seeder.destroy())
  await new Promise(resolve => seeder.seed(files(), { name: 'swarm', announceList: [announce], pieceLength: MB, path: tmp + '/seed' }, resolve))

  const entry = id => ({ id, title: id, seconds: 600, bytes: SIZE, torrent: `http://127.0.0.1:${webPort}/${id}.torrent`, file: `${id}/film.mp4` })
  const catalog = { shelves: [], films: [entry('swarm'), entry('webseed'), entry('troubled'), { ...entry('swarm'), id: 'missing', file: 'swarm/nope.mp4' }] }
  fs.writeFileSync(tmp + '/catalog.json', JSON.stringify(catalog))
  execFileSync(process.execPath, [path.join(__dirname, '../scripts/build.js')], { env: { ...process.env, CATALOG: tmp + '/catalog.json', OUT: tmp + '/dist' } })

  const child = spawn(process.env.NODE_BIN || process.execPath, [tmp + '/dist/service/service.js'], { env: { ...process.env, NODE_PATH: path.join(__dirname, 'fake') }, stdio: ['ignore', 'pipe', 'inherit'] })
  cleanup.push(() => child.kill('SIGKILL'))
  const port = await new Promise((resolve, reject) => {
    child.stdout.once('data', d => resolve(JSON.parse(d).port))
    child.once('exit', c => reject(new Error('service exited ' + c)))
  })
  base = `http://127.0.0.1:${port}`
  console.log('service on Node', (await api('health')).node)
})

test.after(() => { cleanup.forEach(f => f()); fs.rmSync(tmp, { recursive: true, force: true }) })

test('streams a whole film in order, within the memory budget', { timeout: 60000 }, async () => {
  const started = await api('play/swarm')
  assert.equal(started.state, 'starting')
  const res = await fetch(`${base}/stream/swarm`)
  assert.equal(res.status, 200)
  assert.equal(+res.headers.get('content-length'), SIZE)
  const hash = crypto.createHash('md5')
  let got = 0
  let next = 0
  let peak = 0
  for await (const chunk of res.body) {
    hash.update(chunk)
    got += chunk.length
    if (got >= next) {
      next += 10 * MB
      const s = await api('status')
      peak = Math.max(peak, s.memory)
      assert.ok(s.peers >= 1, 'has a peer')
      // Nothing may be fetched beyond the look-ahead, wherever we are. Measured
      // from the engine's position; ours lags by what is in the socket's buffers.
      const ahead = (Math.max(...s.held.map(r => r[1])) - s.delivered[1]) * SIZE
      assert.ok(ahead <= 69 * MB, `fetched ${Math.round(ahead / MB)} MB ahead`)
    }
  }
  assert.equal(got, SIZE)
  assert.equal(hash.digest('hex'), md5(film))
  assert.ok(peak <= 100 * MB, `held ${peak / MB} MB`)
  assert.ok(peak >= 50 * MB, 'actually buffers')
})

test('rewinds to pieces it has already dropped', { timeout: 30000 }, async () => {
  assert.ok((await api('status')).held[0][0] > 0.2, 'the start has been dropped')
  assert.equal(md5(await range(1000, 3 * MB)), md5(film.slice(1000, 3 * MB + 1)))
})

test('serves the end of the file while the middle plays', { timeout: 30000 }, async () => {
  const [middle, tail] = await Promise.all([range(90 * MB, 100 * MB), range(SIZE - 500000, SIZE - 1)])
  assert.equal(md5(middle), md5(film.slice(90 * MB, 100 * MB + 1)))
  assert.equal(md5(tail), md5(film.slice(SIZE - 500000)))
})

test('survives a burst of abandoned seeks', { timeout: 30000 }, async () => {
  for (let i = 0; i < 12; i++) {
    const ac = new AbortController()
    fetch(`${base}/stream/swarm`, { headers: { range: `bytes=${i * 13 * MB}-` }, signal: ac.signal }).then(r => r.arrayBuffer()).catch(() => {})
    await new Promise(resolve => setTimeout(resolve, 60))
    ac.abort()
  }
  assert.equal(md5(await range(40 * MB, 45 * MB)), md5(film.slice(40 * MB, 45 * MB + 1)))
  assert.ok((await api('status')).memory <= 100 * MB)
})

test('falls back to web seeds when nobody is sharing', { timeout: 30000 }, async () => {
  await api('play/webseed')
  assert.equal(md5(await range(0, 8 * MB, 'webseed')), md5(film.slice(0, 8 * MB + 1)))
  const s = await api('status')
  assert.equal(s.webseeds, 1)
})

test('never becomes its own peer', { timeout: 30000 }, async t => {
  // Trackers and local discovery hand us our own network address. WebTorrent
  // only recognises 127.0.0.1 as itself; 127.0.0.2 plays the part of the other.
  const catalog = JSON.parse(fs.readFileSync(tmp + '/catalog.json'))
  const engine = new Engine({ catalog, client: { dht: false, lsd: false, tracker: false, webSeeds: false } })
  t.after(() => engine.close())
  const session = engine.play('swarm')
  while (!session.window) await new Promise(resolve => setTimeout(resolve, 20))
  let met = 0
  session.torrent.on('wire', () => met++)
  session.torrent.addPeer(`127.0.0.2:${engine.client.torrentPort}`)
  await new Promise(resolve => setTimeout(resolve, 1500))
  assert.equal(met, 0)
})

test('keeps playing when some sources are dead or stuck', { timeout: 60000 }, async t => {
  await api('play/troubled')
  const ac = new AbortController()
  const res = await fetch(`${base}/stream/troubled`, { signal: ac.signal })
  let got = 0
  let last = Date.now()
  let longest = 0
  const hash = crypto.createHash('md5')
  const alarm = setInterval(async () => {
    if (Date.now() - last > 15000) { console.log('stalled at', got, JSON.stringify(await api('status'))); ac.abort() }
  }, 1000)
  t.after(() => clearInterval(alarm))
  for await (const chunk of res.body) {
    longest = Math.max(longest, Date.now() - last)
    last = Date.now()
    hash.update(chunk.subarray(0, 40 * MB - got))
    got += chunk.length
    if (got >= 40 * MB) break
  }
  ac.abort()
  assert.equal(hash.digest('hex'), md5(film.slice(0, 40 * MB)))
  console.log(`longest wait ${longest} ms`)
  assert.ok(longest < 12000, `playback waited ${longest} ms`)
  assert.equal((await api('status')).webseeds, 2, 'the dead seed was dropped')
})

test('refuses bad requests without falling over', { timeout: 30000 }, async () => {
  assert.equal((await fetch(`${base}/stream/swarm`, { headers: { range: `bytes=${SIZE}-` } })).status, 416)
  assert.equal((await fetch(`${base}/api/play/not-in-catalogue`)).status, 404)
  assert.equal((await fetch(`${base}/%E0%A4%A`)).status, 400)
  assert.equal((await fetch(`${base}/stream/missing`)).status, 502)
  assert.match((await api('status')).error, /missing/)
  assert.equal((await api('stop')).state, 'idle')
  assert.equal(md5(await range(5, 999)), md5(film.slice(5, 1000)))
})

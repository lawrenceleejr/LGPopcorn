'use strict'
// The torrent engine: a small HTTP server that turns a catalogue entry into a
// seekable video stream. Runs inside the TV app's Node service, or on a computer.
const http = require('http')
const fs = require('fs')
const path = require('path')
const WebTorrent = require('webtorrent')
const get = require('simple-get')
const rangeParser = require('range-parser')
const { StreamWindow, WindowStore } = require('./window')

const IDLE_MS = 90 * 1000 // stop a film this long after the app last asked about it
const HISTORY = 60 // seconds of download speed kept for the sparkline
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' }

class Engine {
  /**
   * @param {object} opts
   * @param {object} opts.catalog   parsed catalog.json; only its films can be played
   * @param {number} [opts.budget]  bytes of film held in memory
   * @param {string} [opts.static]  directory to serve the app from (for development)
   * @param {object} [opts.client]  WebTorrent client options
   * @param {function} [opts.onidle] called when a film is stopped for lack of interest
   */
  constructor (opts) {
    this.opts = opts
    this.films = new Map(opts.catalog.films.map(f => [f.id, f]))
    this.session = null
    this.client = new WebTorrent(Object.assign({ utp: false, maxConns: 40, uploadLimit: 512 * 1024 }, opts.client))
    this.client.on('error', err => {
      if (this.session && !this.session.window) this.session.error = err.message
    })
    this.server = http.createServer((req, res) => this.handle(req, res))
    this.timer = setInterval(() => this.tick(), 1000)
  }

  listen (port, host, cb) {
    const server = this.server
    const onlistening = () => { server.removeListener('error', onerror); server.on('error', () => {}); cb(null, server.address().port) }
    const onerror = err => {
      server.removeListener('listening', onlistening)
      // Another copy may hold the port; any free one will do, as we report it.
      if (err.code === 'EADDRINUSE' && port !== 0) return this.listen(0, host, cb)
      cb(err)
    }
    server.once('error', onerror)
    server.once('listening', onlistening)
    server.listen(port, host)
  }

  /** Start fetching a film, replacing whatever was playing. */
  play (id) {
    if (this.session && this.session.film.id === id && !this.session.error) {
      this.session.seen = Date.now()
      return this.session
    }
    this.stop()
    const session = { film: this.films.get(id), seen: Date.now(), window: null, torrent: null, error: null, waiting: [], history: [] }
    this.session = session
    this.fetchTorrent(session, (err, buf) => {
      if (this.session !== session) return
      if (err) return this.fail(session, 'Could not fetch the torrent file: ' + err.message)
      this.add(session, buf)
    })
    return session
  }

  fetchTorrent (session, cb) {
    get.concat({ url: session.film.torrent, timeout: 20000 }, (err, res, data) => {
      if (!err && res.statusCode !== 200) err = new Error('HTTP ' + res.statusCode)
      cb(err, data)
    })
  }

  add (session, buf) {
    let store
    // WebTorrent calls `new Store(...)`; returning an object hands it ours.
    const Store = function (chunkLength) { store = new WindowStore(chunkLength); return store }
    let torrent
    try {
      torrent = this.client.add(buf, { store: Store, storeCacheSlots: 0, strategy: 'sequential' })
    } catch (err) { return this.fail(session, err.message) }
    session.torrent = torrent
    // WebTorrent refuses connections to itself by comparing this, but never sets
    // it. Unset, we become our own peer and wait on ourselves for dropped pieces.
    torrent.peerId = this.client.peerId
    torrent.on('error', err => this.fail(session, err.message || String(err)))
    torrent.on('warning', () => {}) // a tracker being down is routine
    torrent.on('ready', () => {
      if (this.session !== session) return
      const file = torrent.files.find(f => f.path.replace(/\\/g, '/') === session.film.file)
      if (!file) return this.fail(session, 'The film is missing from this torrent.')
      session.window = new StreamWindow(torrent, file, store, this.opts.budget)
      session.waiting.splice(0).forEach(cb => cb())
    })
  }

  fail (session, message) {
    session.error = message
    session.waiting.splice(0).forEach(cb => cb())
  }

  stop () {
    const session = this.session
    this.session = null
    if (!session) return
    this.fail(session, 'stopped')
    if (session.window) session.window.readers.slice().forEach(r => r.destroy())
    if (session.torrent && !session.torrent.destroyed) session.torrent.destroy()
  }

  close (cb) {
    clearInterval(this.timer)
    this.stop()
    this.server.close()
    this.client.destroy(cb)
  }

  tick () {
    const s = this.session
    if (!s) return
    if (s.window) s.window.hurry()
    if (s.torrent) {
      s.history.push(Math.round(s.torrent.downloadSpeed))
      if (s.history.length > HISTORY) s.history.shift()
    }
    if (Date.now() - s.seen > IDLE_MS && !(s.window && s.window.readers.length)) {
      this.stop()
      if (this.opts.onidle) this.opts.onidle()
    }
  }

  status () {
    const s = this.session
    if (!s) return { state: 'idle' }
    const out = { id: s.film.id, state: s.error ? 'error' : s.window ? 'streaming' : 'starting', error: s.error || undefined }
    if (!s.window || s.error) return out
    const wires = s.torrent.wires
    const web = wires.filter(w => w.type === 'webSeed').length
    return Object.assign(out, {
      peers: wires.length - web,
      webseeds: web,
      speed: Math.round(s.torrent.downloadSpeed),
      history: s.history,
      needed: Math.round(s.film.bytes / s.film.seconds),
      ahead: s.window.bufferedAhead(),
      held: s.window.held(),
      delivered: s.window.delivered(),
      memory: s.window.store.bytes
    })
  }

  handle (req, res) {
    // The packaged app is a file:// page, so every call it makes is cross-origin.
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'Range')
    if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end() }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; return res.end() }

    let parts
    try { parts = decodeURIComponent(req.url.split('?')[0]).split('/').filter(Boolean) } catch (err) { res.statusCode = 400; return res.end() }

    if (parts[0] === 'stream' && this.films.has(parts[1])) return this.stream(req, res, parts[1])
    if (parts[0] === 'api') {
      if (parts[1] === 'play' && this.films.has(parts[2])) { this.play(parts[2]); return json(res, this.status()) }
      if (parts[1] === 'status') { if (this.session) this.session.seen = Date.now(); return json(res, this.status()) }
      if (parts[1] === 'stop') { this.stop(); return json(res, this.status()) }
      if (parts[1] === 'health') return json(res, { app: 'lgpopcorn', node: process.version })
    }
    if (this.opts.static && parts[0] !== 'api' && parts[0] !== 'stream') return this.serve(res, parts)
    json(res, { error: 'not found' }, 404)
  }

  stream (req, res, id) {
    const session = this.play(id)
    if (!session.window && !session.error) {
      session.waiting.push(() => { if (!res.destroyed) this.respond(req, res, session) })
      return
    }
    this.respond(req, res, session)
  }

  respond (req, res, session) {
    if (session.error) return json(res, { error: session.error }, 502)
    const size = session.window.file.length
    let start = 0
    let end = size - 1
    if (req.headers.range) {
      const ranges = rangeParser(size, req.headers.range)
      if (ranges === -1) {
        res.statusCode = 416
        res.setHeader('Content-Range', 'bytes */' + size)
        return res.end()
      }
      if (Array.isArray(ranges) && ranges.length === 1) {
        start = ranges[0].start
        end = ranges[0].end
        res.statusCode = 206
        res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`)
      }
    }
    res.setHeader('Accept-Ranges', 'bytes')
    res.setHeader('Content-Type', 'video/mp4')
    res.setHeader('Content-Length', end - start + 1)
    if (req.method === 'HEAD') return res.end()
    const reader = session.window.open(start, end)
    reader.on('error', () => res.destroy())
    // Stopping the film destroys the reader without an error; close the socket too.
    reader.on('close', () => { if (!res.finished) res.destroy() })
    res.on('close', () => reader.destroy())
    reader.pipe(res)
  }

  serve (res, parts) {
    const root = path.resolve(this.opts.static)
    const file = path.resolve(root, parts.join('/') || 'index.html')
    if (file !== root && !file.startsWith(root + path.sep)) return json(res, { error: 'not found' }, 404)
    fs.readFile(file, (err, data) => {
      if (err) return json(res, { error: 'not found' }, 404)
      res.setHeader('Content-Type', TYPES[path.extname(file)] || 'application/octet-stream')
      res.end(data)
    })
  }
}

function json (res, body, code) {
  res.statusCode = code || 200
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(body))
}

module.exports = { Engine }

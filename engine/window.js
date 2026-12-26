'use strict'
// Sequential streaming out of a torrent, through a bounded amount of memory.
//
// WebTorrent normally downloads towards the end of the file as fast as it can
// and keeps everything. A TV has neither the disk nor the RAM for that, so we
// keep a window: only the pieces just ahead of the playhead are requested, in
// order, and pieces already watched are dropped once the budget is full.
const { Readable } = require('stream')
const Piece = require('torrent-piece')

const DEFAULT_BUDGET = 96 * 1024 * 1024
const AHEAD_SHARE = 0.7 // of the budget; the rest is what you can rewind into
const START_AHEAD = 4 * 1024 * 1024 // look-ahead at a new position, before anything arrives
const PATIENCE = 4000 // ms to wait for a needed piece before asking someone else too
const STRIKES = 4 // failures in a row before a web seed is dropped

/** abstract-chunk-store holding verified pieces in RAM. */
class WindowStore {
  constructor (chunkLength) {
    this.chunkLength = chunkLength
    this.pieces = new Map() // index -> Buffer, least recently used first
    this.bytes = 0
    this.onput = () => {}
  }

  put (index, buf, cb) {
    this.drop(index)
    this.pieces.set(index, buf)
    this.bytes += buf.length
    // WebTorrent marks the piece verified inside cb, so tell readers after it.
    setImmediate(() => { if (cb) cb(null); this.onput(index) })
  }

  get (index, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = null }
    const buf = this.pieces.get(index)
    if (!buf) return setImmediate(cb, new Error('piece not in window'))
    const offset = (opts && opts.offset) || 0
    const length = (opts && opts.length) || buf.length - offset
    setImmediate(cb, null, buf.slice(offset, offset + length))
  }

  /** Read a piece and mark it recently used. */
  touch (index) {
    const buf = this.pieces.get(index)
    if (buf) { this.pieces.delete(index); this.pieces.set(index, buf) }
    return buf
  }

  drop (index) {
    const buf = this.pieces.get(index)
    if (!buf) return
    this.pieces.delete(index)
    this.bytes -= buf.length
  }

  close (cb) { this.pieces.clear(); this.bytes = 0; if (cb) setImmediate(cb) }
  destroy (cb) { this.close(cb) }
}

/** One HTTP range request being answered. */
class Reader extends Readable {
  constructor (win, start, end) {
    super({ highWaterMark: 256 * 1024 })
    this.win = win
    this.start = start
    this.pos = start // torrent-absolute byte offsets, end inclusive
    this.end = end
    this.waiting = false
  }

  get piece () { return Math.floor(this.pos / this.win.pieceLength) }

  _read () { this.waiting = true; this.pump() }

  pump () {
    if (!this.waiting) return
    if (this.pos > this.end) { this.waiting = false; this.push(null); return this.win.release(this) }
    const index = this.piece
    const buf = this.win.store.touch(index)
    if (!buf) return // the window has it on order; onput will call us again
    const from = this.pos - index * this.win.pieceLength
    const to = Math.min(buf.length, from + 256 * 1024, this.end + 1 - index * this.win.pieceLength)
    this.pos += to - from
    this.waiting = false
    if (this.piece !== index) this.win.advanced(this)
    this.push(buf.slice(from, to))
  }

  _destroy (err, cb) { this.win.release(this); cb(err) }
}

Reader.emitsClose = true // see node8.js

class StreamWindow {
  constructor (torrent, file, store, budget) {
    this.torrent = torrent
    this.file = file
    this.store = store
    this.pieceLength = torrent.pieceLength
    this.first = Math.floor(file.offset / this.pieceLength)
    this.last = Math.floor((file.offset + file.length - 1) / this.pieceLength)
    // Very large pieces would leave no room to look ahead; always allow a few.
    this.capacity = Math.max(6, Math.floor((budget || DEFAULT_BUDGET) / this.pieceLength))
    this.ahead = Math.max(3, Math.floor(this.capacity * AHEAD_SHARE))
    this.readers = [] // most recently active first
    this.head = this.first // the playhead's piece, remembered between requests
    this.selected = []
    this.scheduled = false
    this.arrived = 0 // pieces since the last jump
    this.anyGood = false // has any source delivered anything?
    this.stuck = null // { piece, since } while a reader waits

    torrent.wires.forEach(w => this.watch(w))
    torrent.on('wire', w => this.watch(w))
    torrent.deselect(0, torrent.pieces.length - 1, false)
    store.onput = () => {
      this.arrived++
      this.readers.slice().forEach(r => r.pump())
      this.schedule()
    }
    this.update()
  }

  /** Stream file bytes start..end (inclusive). */
  open (start, end) {
    const reader = new Reader(this, this.file.offset + start, this.file.offset + end)
    this.advanced(reader)
    return reader
  }

  advanced (reader) {
    this.readers = [reader].concat(this.readers.filter(r => r !== reader))
    this.latest = reader // kept after it closes, for delivered()
    const head = Math.min(reader.piece, this.last)
    if (head !== this.head && head !== this.head + 1) this.arrived = 0
    this.head = head
    this.schedule()
  }

  release (reader) {
    this.readers = this.readers.filter(r => r !== reader)
    this.schedule()
  }

  schedule () {
    if (this.scheduled) return
    this.scheduled = true
    setImmediate(() => { this.scheduled = false; this.update() })
  }

  /** Piece ranges we want: the full window at the playhead, a sliver elsewhere. */
  ranges () {
    // Start narrow after a jump and widen as pieces land. WebTorrent has each
    // new source fetch the far end of the range first, so a wide one would send
    // everybody off to fetch pieces the viewer does not need yet.
    const start = Math.max(3, Math.ceil(START_AHEAD / this.pieceLength))
    const ahead = Math.min(this.ahead, start + 2 * this.arrived)
    const out = [[this.head, Math.min(this.last, this.head + ahead - 1)]]
    // Players open side connections to read an index at the end of the file.
    this.readers.slice(0, 3).forEach(r => {
      if (r.piece <= this.last && r.piece !== this.head) out.push([r.piece, Math.min(this.last, r.piece + 1)])
    })
    return out
  }

  update () {
    const t = this.torrent
    if (t.destroyed) return
    const ranges = this.ranges()
    this.evict(ranges)

    const wanted = ranges.map(r => {
      let from = r[0]
      while (from <= r[1] && this.store.pieces.has(from)) from++
      return [from, r[1]]
    }).filter(r => r[0] <= r[1])
    if (JSON.stringify(wanted) === JSON.stringify(this.selected)) return

    // Add before removing so peers never see us lose interest in between.
    const old = this.selected
    this.selected = wanted
    t._critical = []
    wanted.forEach(r => {
      t.select(r[0], r[1], 1)
      t.critical(r[0], Math.min(r[0] + 1, r[1]))
    })
    old.forEach(r => t.deselect(r[0], r[1], 1))
  }

  evict (ranges) {
    const keep = i => ranges.some(r => i >= r[0] && i <= r[1])
    for (const i of Array.from(this.store.pieces.keys())) {
      if (this.store.pieces.size <= this.capacity) return
      if (!keep(i)) this.forget(i)
    }
  }

  /** Drop a piece, and let WebTorrent and our peers know. */
  forget (i) {
    const t = this.torrent
    if (!t.bitfield.get(i)) return // stored but not marked yet; next time
    this.store.drop(i)
    t.pieces[i] = new Piece(i === t.pieces.length - 1 ? t.lastPieceLength : t.pieceLength)
    t._reservations[i] = []
    t.bitfield.set(i, false)
    this.file.done = false
    // Peers that understand it stop asking us; web seeds are not listening.
    t.wires.forEach(w => { if (w.type !== 'webSeed' && w.lt_donthave) w.lt_donthave.donthave(i) })
  }

  /** Drop web seeds that only fail; each failure costs that piece ten seconds. */
  watch (wire) {
    if (wire.type !== 'webSeed') { wire.on('piece', () => { this.anyGood = true }); return }
    let strikes = 0
    let good = false
    wire.on('piece', () => { strikes = 0; good = this.anyGood = true })
    wire.lt_donthave.on('donthave', () => {
      // Never the last hope: if nothing has worked yet, it may be our network.
      if (++strikes >= STRIKES && !good && this.anyGood) wire.destroy()
    })
  }

  /** Called every second: if playback is waiting on a piece, ask around for it. */
  hurry () {
    const t = this.torrent
    const reader = this.readers.find(r => r.waiting)
    const index = reader && reader.piece
    if (!reader || this.store.pieces.has(index) || t.destroyed) { this.stuck = null; return }
    if (!this.stuck || this.stuck.piece !== index) { this.stuck = { piece: index, since: Date.now() }; return }
    if (Date.now() - this.stuck.since < PATIENCE) return
    this.stuck.since = Date.now()

    const piece = t.pieces[index]
    if (!piece || !piece.init()) return // arrived, being verified
    // Put blocks somebody is sitting on back up for grabs. Whoever answers first
    // wins; WebTorrent ignores the other copy.
    piece._cancellations = []
    for (let i = 0; i < Math.min(piece._reservations, piece._chunks); i++) if (!piece.get(i)) piece._cancellations.push(i)
    // Web seeds that failed it once may be asked again without the usual pause.
    t.wires.forEach(w => { if (w.type === 'webSeed') w.peerPieces.set(index, true) })
    t._update()
  }

  /** Contiguous bytes ready to play from the playhead. */
  bufferedAhead () {
    let i = this.head
    while (i <= this.last && this.store.pieces.has(i)) i++
    return (i - this.head) * this.pieceLength
  }

  /** What the player has been sent in its current read, as fractions of the file. */
  delivered () {
    if (!this.latest) return [0, 0]
    return [this.latest.start, this.latest.pos].map(b => (b - this.file.offset) / this.file.length)
  }

  /** Held pieces as [from, to] fractions of the file, for the scrubber. */
  held () {
    const { offset, length } = this.file
    const frac = piece => Math.min(1, Math.max(0, (piece * this.pieceLength - offset) / length))
    const out = []
    Array.from(this.store.pieces.keys()).sort((a, b) => a - b).forEach(i => {
      const prev = out[out.length - 1]
      if (prev && prev.next === i) prev.next = i + 1
      else out.push({ from: i, next: i + 1 })
    })
    return out.map(r => [frac(r.from), frac(r.next)])
  }
}

module.exports = { StreamWindow, WindowStore }

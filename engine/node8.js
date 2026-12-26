'use strict'
// Globals our dependencies expect that Node 8 (webOS TV 5 and 6) lacks.
/* eslint-disable no-extend-native */
const util = require('util')
const stream = require('stream')
if (typeof globalThis === 'undefined') global.globalThis = global
if (!global.queueMicrotask) global.queueMicrotask = fn => { Promise.resolve().then(fn).catch(err => setImmediate(() => { throw err })) }
if (!global.TextEncoder) { global.TextEncoder = util.TextEncoder; global.TextDecoder = util.TextDecoder }
if (!util.formatWithOptions) util.formatWithOptions = (opts, ...args) => util.format(...args)
if (!global.URL) { global.URL = require('url').URL; global.URLSearchParams = require('url').URLSearchParams }
if (!Symbol.asyncIterator) Symbol.asyncIterator = Symbol.for('Symbol.asyncIterator')
if (!Array.prototype.flat) {
  Object.defineProperty(Array.prototype, 'flat', { configurable: true, writable: true, value: function () { return [].concat.apply([], this) } })
}
if (!Object.fromEntries) Object.fromEntries = entries => Array.from(entries).reduce((o, e) => { o[e[0]] = e[1]; return o }, {})

// Node 8 streams do not emit 'close' after destroy(); later ones do.
if (parseInt(process.versions.node) < 10) {
  const destroy = stream.Readable.prototype.destroy
  stream.Readable.prototype.destroy = function (err, cb) {
    const first = !this.destroyed
    const out = destroy.call(this, err, cb)
    if (first && this.constructor.emitsClose) setImmediate(() => this.emit('close'))
    return out
  }
}

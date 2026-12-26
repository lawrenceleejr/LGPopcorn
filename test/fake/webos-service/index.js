'use strict'
// Stand-in for the module webOS provides. Reports method results on stdout.
module.exports = class Service {
  constructor (name) {
    this.name = name
    this.activityManager = { create: (n, cb) => setImmediate(cb, { n }), complete: (a, cb) => setImmediate(cb) }
  }

  register (method, handler) {
    if (method === 'start') setImmediate(() => handler({ respond: r => console.log(JSON.stringify(r)) }))
  }
}

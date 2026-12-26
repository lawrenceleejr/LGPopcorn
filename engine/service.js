'use strict'
// Entry point on the TV: webOS starts this when the app calls
// luna://com.lgpopcorn.app.service/start
require('./node8')
const Service = require('webos-service') // provided by the TV
const pkg = require('./package.json')
const { Engine } = require('./engine')
const catalog = require('../catalog/catalog.json')

const service = new Service(pkg.name)
let engine = null
let port = null
let awake = null
const starting = []

// Without an open activity webOS kills an idle service after a few seconds,
// and it does not count HTTP requests as activity.
function stayAwake () {
  if (!awake) service.activityManager.create('streaming', activity => { awake = activity })
}
function allowSleep () {
  if (awake) service.activityManager.complete(awake, () => {})
  awake = null
}

service.register('start', message => {
  stayAwake()
  if (port) return message.respond({ returnValue: true, port })
  starting.push(message)
  if (engine) return
  engine = new Engine({ catalog, onidle: allowSleep })
  engine.listen(8787, '127.0.0.1', (err, p) => {
    if (err) engine = null
    else port = p
    starting.splice(0).forEach(m => m.respond(err ? { returnValue: false, errorText: err.message } : { returnValue: true, port }))
  })
})

service.register('stop', message => {
  if (engine) engine.stop()
  allowSleep()
  message.respond({ returnValue: true })
})

// One bad packet from a peer must not take the player down.
process.on('uncaughtException', err => console.error('uncaught', err && err.stack))

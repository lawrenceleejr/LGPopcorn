#!/usr/bin/env node
'use strict'
// Runs the engine on a computer and serves the app from it.
//   node engine/cli.js [--host 0.0.0.0] [--port 8787] [--budget 256]
const path = require('path')
const { Engine } = require('./engine')
const args = process.argv.slice(2)
const arg = (name, fallback) => { const i = args.indexOf('--' + name); return i < 0 ? fallback : args[i + 1] }

const host = arg('host', '127.0.0.1')
const engine = new Engine({
  catalog: require('../catalog/catalog.json'),
  static: path.join(__dirname, '../dist/app'),
  budget: Number(arg('budget', 96)) * 1024 * 1024
})
engine.listen(Number(arg('port', 8787)), host, (err, port) => {
  if (err) throw err
  console.log(`LGPopcorn on http://${host === '0.0.0.0' ? '<this computer>' : host}:${port}`)
})
process.on('SIGINT', () => engine.close(() => process.exit()))

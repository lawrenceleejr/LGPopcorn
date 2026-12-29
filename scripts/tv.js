'use strict'
// Installs LGPopcorn on a rooted TV, through its telnet root shell.
//   npm run tv 192.168.1.50            install, open the app, check the engine
//   npm run tv 192.168.1.50 check      is the engine running?
//   npm run tv 192.168.1.50 remove     uninstall
// Also accepts host:port for telnet, and the path of an .ipk to install.
const fs = require('fs')
const http = require('http')
const net = require('net')
const path = require('path')
const crypto = require('crypto')

const { id: APP, version } = require('../app/appinfo.json')
const SERVICE = APP + '.service'
const PACKAGE = path.join(__dirname, '..', 'dist', `${APP}_${version}_all.ipk`)
// Where LG's own tools put packages. webOS 26 cannot install from /tmp.
const TEMP = '/media/developer/temp'
// The TV downloads the package from this port, the one manifestbro also uses,
// so a firewall opened for rooting is already open for this.
const SERVE_PORT = 50000

const IAC = 255; const DONT = 254; const DO = 253; const WONT = 252; const WILL = 251; const SB = 250; const SE = 240
const ECHO = 1; const SGA = 3

// Strips telnet's control bytes from what the TV sends and answers its offers.
function telnetFilter (reply) {
  let state = 'text'
  let verb = 0
  const answered = new Set()
  return chunk => {
    const text = []
    for (const b of chunk) {
      if (state === 'text') {
        if (b === IAC) state = 'iac'
        else if (b !== 0) text.push(b)
      } else if (state === 'iac') {
        if (b === IAC) { text.push(b); state = 'text' } else if (b === SB) state = 'sub'
        else if (b >= WILL) { verb = b; state = 'option' } else state = 'text'
      } else if (state === 'option') {
        state = 'text'
        if ((verb !== DO && verb !== WILL) || answered.has(verb + ':' + b)) continue
        answered.add(verb + ':' + b)
        const accept = verb === WILL && (b === ECHO || b === SGA)
        reply(Buffer.from([IAC, verb === DO ? WONT : accept ? DO : DONT, b]))
      } else if (state === 'sub') {
        if (b === IAC) state = 'subiac'
      } else state = b === SE ? 'text' : 'sub'
    }
    return Buffer.from(text)
  }
}

// Runs one command in its own telnet connection and resolves with
// { code, output }. `online` sees each line as it arrives; if it returns
// anything but undefined, that becomes the result and the connection closes,
// which ends commands that would otherwise run for ever.
function run (tv, command, { online = () => {}, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(tv.port || 23, tv.host)
    let received = Buffer.alloc(0)
    let sent = false
    let seen = 0
    let ready
    const finish = (err, value) => {
      clearTimeout(timer)
      clearTimeout(ready)
      socket.destroy()
      err ? reject(err) : resolve(value)
    }
    let timer = setTimeout(() => finish(new Error(`No telnet answer from ${tv.host}. Is the TV on, and is that its address?`)), 10000)
    const send = () => {
      if (sent) return
      sent = true
      received = Buffer.alloc(0)
      clearTimeout(timer)
      timer = setTimeout(() => finish(new Error(`The TV took too long over: ${command}`)), timeout)
      // The shell echoes what is typed. The quotes keep that echo from
      // looking like the markers themselves.
      socket.write(`echo "@@"BEGIN; ${command}; echo "@@"END $?\r\n`)
    }
    const filter = telnetFilter(b => socket.write(b))

    socket.on('connect', () => { ready = setTimeout(send, 3000) })
    socket.on('data', chunk => {
      received = Buffer.concat([received, filter(chunk)])
      const text = received.toString('utf8').replace(/\r/g, '')
      if (!sent) {
        if (/(login|password): *$/i.test(text)) return finish(new Error('The TV asks for a login over telnet. This script expects the open root shell that Homebrew Channel provides.'))
        // Some text means a prompt; give the shell a moment to finish it.
        if (text.trim()) { clearTimeout(ready); ready = setTimeout(send, 200) }
        return
      }
      const begin = text.indexOf('@@BEGIN\n')
      if (begin < 0) return
      const body = text.slice(begin + 8)
      const end = /@@END (\d+)\n/.exec(body)
      const output = end ? body.slice(0, end.index) : body
      const lines = output.split('\n')
      // Until the command ends, the last line may be incomplete.
      for (const last = lines.length - (end ? 0 : 1); seen < last; seen++) {
        const value = online(lines[seen])
        if (value !== undefined) return finish(null, value)
      }
      if (end) finish(null, { code: +end[1], output: output.trim() })
    })
    socket.on('error', err => finish(new Error(`Cannot reach telnet on ${tv.host}:${tv.port || 23} (${err.code}). Is telnet still on in Homebrew Channel?`)))
    socket.on('close', () => finish(new Error('The TV closed the telnet connection.')))
  })
}

const luna = (flags, uri, payload) => `luna-send-pub ${flags} 'luna://${uri}' '${JSON.stringify(payload)}'`

function parse (line) {
  try { return JSON.parse(line.slice(line.indexOf('{'))) } catch (err) { return null }
}

async function call (tv, uri, payload, timeout) {
  const { code, output } = await run(tv, luna('-n 1', uri, payload), { timeout })
  const answer = output.split('\n').map(parse).filter(Boolean).pop()
  if (!answer) throw new Error(output || `luna-send-pub exited with ${code}`)
  if (!answer.returnValue) throw new Error(answer.errorText || JSON.stringify(answer))
  return answer
}

// Installing and removing report progress until told to stop. What counts as
// done follows LG's ares tools (state) and Homebrew Channel (statusValue).
async function appinstalld (tv, method, payload, done, doneValue) {
  let last = ''
  const result = await run(tv, luna('-i', `com.webos.appInstallService/dev/${method}`, Object.assign({ subscribe: true }, payload)), {
    timeout: 10 * 60 * 1000,
    online: line => {
      if (line.trim()) last = line.trim()
      const m = parse(line)
      if (!m) return
      const d = m.details || {}
      const state = String(d.state || '')
      if (m.returnValue === false) return { error: m.errorText || `error ${m.errorCode}` }
      if (d.errorCode !== undefined || /failed/i.test(state)) return { error: d.reason || state || `error ${d.errorCode}` }
      if (m.statusValue === doneValue || done.test(state)) return { ok: true }
    }
  })
  if (!result.ok) throw new Error(`The TV would not ${method} the app: ${result.error || last || 'no reason given'}`)
}

// The TV fetches the file from this computer, at the address it already sees
// this computer under.
async function upload (tv, file, target) {
  const size = fs.statSync(file).size
  const url = '/' + crypto.randomBytes(8).toString('hex')
  let asked = false
  const server = http.createServer((req, res) => {
    if (req.url !== url) return res.writeHead(404).end()
    asked = true
    res.writeHead(200, { 'content-length': size, connection: 'close' })
    fs.createReadStream(file).pipe(res)
  })
  const port = tv.servePort === undefined ? SERVE_PORT : tv.servePort
  await new Promise((resolve, reject) => {
    server.once('error', err => reject(new Error(`Cannot listen on port ${port} (${err.code}).`)))
    server.listen(port, resolve)
  })
  try {
    const from = `http://${await localAddress(tv)}:${server.address().port}${url}`
    const { output } = await run(tv, [
      `mkdir -p ${path.posix.dirname(target)}`,
      `if command -v curl >/dev/null; then curl -fsS --connect-timeout 10 -o ${target} ${from}`,
      `else wget -T 10 -O ${target} ${from}; fi`,
      `echo size=$(wc -c < ${target})`
    ].join('; '), { timeout: 5 * 60 * 1000 })
    const got = /size= *(\d+)/.exec(output)
    if (got && +got[1] === size) return
    throw new Error(asked
      ? `The TV did not receive the whole package:\n${output}`
      : `The TV could not reach this computer at ${from}. Allow incoming TCP port ${server.address().port} in its firewall.\n${output}`)
  } finally {
    server.close()
  }
}

function localAddress (tv) {
  return new Promise((resolve, reject) => {
    const s = net.connect(tv.port || 23, tv.host, () => { resolve(s.localAddress); s.destroy() })
    s.on('error', reject)
  })
}

async function install (tv, file = PACKAGE, say = console.log) {
  if (!fs.existsSync(file)) throw new Error(`${file} is missing. Run npm run package first.`)
  const target = path.posix.join(tv.temp || TEMP, 'lgpopcorn.ipk')
  say('Sending the package to the TV')
  try {
    await upload(tv, file, target)
    // An engine left running would go on serving the previous version.
    await run(tv, `pkill -f ${SERVICE} 2>/dev/null`)
    say('Installing')
    await appinstalld(tv, 'install', { id: 'com.ares.defaultName', ipkUrl: target }, /installed|^success/i, 30)
  } finally {
    await run(tv, `rm -f ${target}`).catch(() => {})
  }
  say('Opening LGPopcorn')
  await call(tv, 'com.webos.applicationManager/launch', { id: APP, params: {} })
}

async function check (tv) {
  const { port } = await call(tv, `${SERVICE}/start`, {}, 60000)
  return port
}

const remove = tv => appinstalld(tv, 'remove', { id: APP }, /removed|^success/i, 31)

async function main (args) {
  let tv
  let file
  let command = 'install'
  for (const arg of args) {
    if (/\.ipk$/.test(arg)) file = path.resolve(arg)
    else if (['install', 'check', 'remove'].includes(arg)) command = arg
    else {
      const [host, port] = arg.split(':')
      tv = { host, port: +port || 23 }
    }
  }
  if (!tv) throw new Error('Usage: npm run tv <TV address> [install | check | remove] [package.ipk]')
  if (command === 'remove') {
    await remove(tv)
    return console.log('Removed.')
  }
  if (command === 'install') await install(tv, file)
  try {
    console.log(`The engine is running on the TV, port ${await check(tv)}.`)
  } catch (err) {
    throw new Error(`${command === 'install' ? 'The app is installed, but its' : 'The'} engine did not start: ${err.message}`)
  }
}

module.exports = { install, check, remove }

if (require.main === module) {
  main(process.argv.slice(2)).catch(err => {
    console.error(err.message)
    process.exitCode = 1
  })
}

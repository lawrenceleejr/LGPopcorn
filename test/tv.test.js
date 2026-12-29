'use strict'
// The installer against a stand-in TV: BusyBox's real telnetd and shell, with
// only LG's luna-send-pub faked. Needs busybox-static (BUSYBOX=/path/to/it).
const test = require('node:test')
const assert = require('node:assert')
const crypto = require('crypto')
const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn, execFileSync } = require('child_process')
const { install, check, remove } = require('../scripts/tv')

const BUSYBOX = process.env.BUSYBOX || '/usr/bin/busybox'
const APP = 'com.lgpopcorn.app'
const quiet = () => {}

// Answers in the shape the ares tools and Homebrew Channel read. Like the real
// one, `-i` keeps the subscription open after the job is done.
const LUNA = `#!/bin/sh
echo "$*" >> "$TV/calls"
case "$*" in
  *dev/install*)
    ipk=$(echo "$*" | sed 's/.*"ipkUrl":"\\([^"]*\\)".*/\\1/')
    cp "$ipk" "$TV/installed.ipk"
    echo '{"returnValue":true,"subscribed":true}'
    echo '{"statusValue":12,"details":{"state":"installing : 40","packageId":"${APP}"}}'
    if [ -e "$TV/refuse" ]; then echo '{"statusValue":22,"details":{"state":"install failed","errorCode":-5,"reason":"FAILED_IPKG_INSTALL"}}'
    else echo '{"statusValue":30,"details":{"state":"installed","packageId":"${APP}"}}'; fi
    echo $$ > "$TV/pid"
    exec sleep 600 ;;
  *dev/remove*)
    echo '{"statusValue":31,"details":{"state":"removed"}}'
    exec sleep 600 ;;
  *applicationManager/launch*) echo '{"returnValue":true}' ;;
  *service/start*)
    if [ -e "$TV/refuse" ]; then echo '{"returnValue":false,"errorText":"Service does not exist"}'
    else echo '{"returnValue":true,"port":8787}'; fi ;;
esac
`

async function fakeTv (t, downloader) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lgpopcorn-tv-'))
  const bin = path.join(dir, 'bin')
  fs.mkdirSync(bin)
  for (const name of ['sh', 'cat', 'cp', 'echo', 'mkdir', 'rm', 'sed', 'sleep', 'wc']) fs.symlinkSync(BUSYBOX, path.join(bin, name))
  fs.symlinkSync(downloader === 'wget' ? BUSYBOX : execFileSync('which', ['curl']).toString().trim(), path.join(bin, downloader))
  fs.writeFileSync(path.join(bin, 'luna-send-pub'), LUNA, { mode: 0o755 })

  const probe = net.createServer()
  const port = await new Promise(resolve => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)))
  await new Promise(resolve => probe.close(resolve))
  const telnetd = spawn(BUSYBOX, ['telnetd', '-F', '-b', `127.0.0.1:${port}`, '-l', path.join(bin, 'sh')],
    { env: { PATH: bin, TV: dir, TERM: 'vt100' }, stdio: 'inherit' })
  t.after(() => { telnetd.kill(); fs.rmSync(dir, { recursive: true, force: true }) })
  for (let i = 0; ; i++) {
    const up = await new Promise(resolve => {
      const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true) }).on('error', () => resolve(false))
    })
    if (up) break
    assert.ok(i < 50, 'telnetd did not start')
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const ipk = path.join(dir, 'app.ipk')
  fs.writeFileSync(ipk, crypto.randomBytes(5 * 1024 * 1024 + 7))
  return {
    dir,
    ipk,
    tv: { host: '127.0.0.1', port, temp: path.join(dir, 'temp'), servePort: 0 },
    calls: () => fs.readFileSync(path.join(dir, 'calls'), 'utf8').trim().split('\n')
  }
}

for (const downloader of ['curl', 'wget']) {
  test(`installs over telnet, the TV downloading with ${downloader}`, { timeout: 60000 }, async t => {
    const { dir, ipk, tv, calls } = await fakeTv(t, downloader)
    await install(tv, ipk, quiet)
    assert.ok(fs.readFileSync(path.join(dir, 'installed.ipk')).equals(fs.readFileSync(ipk)), 'the package arrived intact')
    assert.deepEqual(fs.readdirSync(tv.temp), [], 'the package is cleaned up')
    assert.equal(await check(tv), 8787)
    assert.deepEqual(calls().map(c => /luna:\/\/(\S+)/.exec(c)[1]), [
      'com.webos.appInstallService/dev/install',
      'com.webos.applicationManager/launch',
      `${APP}.service/start`
    ])
    await remove(tv)
    assert.match(calls().pop(), /dev\/remove \{"subscribe":true,"id":"com\.lgpopcorn\.app"\}$/)

    // The subscription must not be left running on the TV.
    // (Z is dead too: a container's init may never collect it.)
    const pid = fs.readFileSync(path.join(dir, 'pid'), 'utf8').trim()
    let state = 'gone'
    try { state = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1][0] } catch (err) {}
    assert.match(state, /^(gone|Z)$/)
  })
}

test('says why when the TV refuses', { timeout: 60000 }, async t => {
  const { dir, ipk, tv, calls } = await fakeTv(t, 'curl')
  fs.writeFileSync(path.join(dir, 'refuse'), '')
  await assert.rejects(install(tv, ipk, quiet), /FAILED_IPKG_INSTALL/)
  assert.deepEqual(fs.readdirSync(tv.temp), [])
  assert.equal(calls().length, 1, 'does not go on to launch')
  await assert.rejects(check(tv), /Service does not exist/)
})

test('names the port to open when the TV cannot reach this computer', { timeout: 60000 }, async t => {
  const { dir, ipk, tv } = await fakeTv(t, 'curl')
  const curl = path.join(dir, 'bin', 'curl')
  fs.unlinkSync(curl)
  fs.writeFileSync(curl, '#!/bin/sh\necho "curl: (28) Connection timed out" >&2; exit 28\n', { mode: 0o755 })
  await assert.rejects(install(tv, ipk, quiet), /could not reach this computer at http:\/\/127\.0\.0\.1:\d+\/.*Allow incoming TCP port \d+[^]*timed out/)
  assert.ok(!fs.existsSync(path.join(dir, 'calls')), 'nothing is installed')
})

test('explains an unreachable TV, a login prompt and a missing package', { timeout: 60000 }, async t => {
  const login = net.createServer(s => { s.on('error', quiet); s.write('webOS TV\r\nlogin: ') })
  const port = await new Promise(resolve => login.listen(0, '127.0.0.1', () => resolve(login.address().port)))
  await assert.rejects(check({ host: '127.0.0.1', port }), /asks for a login/)
  await new Promise(resolve => login.close(resolve))
  await assert.rejects(check({ host: '127.0.0.1', port }), /Is telnet still on in Homebrew Channel/)
  await assert.rejects(install({ host: '127.0.0.1', port }, '/nowhere/app.ipk', quiet), /npm run package/)
})

'use strict'
// Drives the real app in Chromium with remote-control keys, playing from a
// local swarm. Needs ffmpeg and Playwright; skipped where they are missing.
//   SHOTS=dir   also save screenshots
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const WebTorrent = require('webtorrent')
const { Server: Tracker } = require('bittorrent-tracker')
const { Engine } = require('../engine/engine')

let chromium
try { chromium = require('playwright').chromium; execFileSync('ffmpeg', ['-version']) } catch (err) { if (process.env.CI) throw err }

test('browse, play, seek and resume with the remote', { skip: !chromium && 'needs playwright and ffmpeg', timeout: 90000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lgpopcorn-ui-'))
  const cleanup = [() => fs.rmSync(tmp, { recursive: true, force: true })]
  try {
    // VP9 in MP4: Chromium builds without the proprietary codecs can play it.
    const mp4 = tmp + '/film.mp4'
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=12:d=300', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '1500k', '-g', '24', '-movflags', '+faststart', mp4])

    const tracker = new Tracker({ udp: false, ws: false, stats: false })
    await new Promise(resolve => tracker.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => tracker.close())
    const seeder = new WebTorrent({ dht: false, lsd: false, utp: false })
    cleanup.push(() => seeder.destroy())
    const seeded = await new Promise(resolve => seeder.seed(mp4, { name: 'film.mp4', announceList: [[`http://127.0.0.1:${tracker.http.address().port}/announce`]], pieceLength: 262144 }, resolve))
    const web = http.createServer((req, res) => res.end(seeded.torrentFile))
    await new Promise(resolve => web.listen(0, '127.0.0.1', resolve))
    cleanup.push(() => { web.closeAllConnections(); web.close() })

    const film = (id, title) => ({ id, title, year: 1950, director: 'A. Director', shelves: ['noir'], logline: 'A test pattern counts to three hundred.', seconds: 300, height: 360, torrent: `http://127.0.0.1:${web.address().port}/t`, file: 'film.mp4', bytes: fs.statSync(mp4).size, popularity: 1, page: 'https://example.org/x', art: {} })
    const films = ['One', 'Two', 'Three'].map(t => film(t.toLowerCase(), 'Film ' + t))
    const catalog = { shelves: [{ name: 'Popular', films: ['one', 'two', 'three'] }, { name: 'Noir', films: ['three', 'one'] }], films }
    fs.writeFileSync(tmp + '/catalog.json', JSON.stringify(catalog))
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/build.js')], { env: { ...process.env, CATALOG: tmp + '/catalog.json', OUT: tmp + '/dist' } })

    const engine = new Engine({ catalog, static: tmp + '/dist/app', budget: 8 * 1024 * 1024 })
    cleanup.push(() => engine.close())
    const port = await new Promise((resolve, reject) => engine.listen(0, '127.0.0.1', (err, p) => err ? reject(err) : resolve(p)))

    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
    cleanup.unshift(() => browser.close())
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    const errors = []
    page.on('pageerror', e => errors.push(e.message))
    await page.goto(`http://127.0.0.1:${port}/`)
    const titled = t => page.waitForFunction(t => document.querySelector('#hero h1').textContent === t, t, { timeout: 2000 })
    const time = () => page.$eval('video', v => v.currentTime)
    const playing = () => page.waitForFunction(() => { const v = document.querySelector('video'); return v.readyState >= 3 && !v.paused && v.currentTime > 0 && !v.seeking }, null, { timeout: 15000 })
    const shot = name => process.env.SHOTS ? page.screenshot({ path: `${process.env.SHOTS}/${name}.png` }) : null

    await titled('Film One')
    await page.keyboard.press('ArrowRight')
    await titled('Film Two')
    await page.keyboard.press('ArrowDown')
    await titled('Film Three')
    await page.keyboard.press('Enter')
    assert.equal(await page.textContent('.action.focus'), 'Play')
    await page.keyboard.press('Enter')
    await playing()
    assert.ok(engine.status().peers >= 1)
    await page.waitForTimeout(1500)
    await shot('playing')

    // Ten presses are one jump of 100 seconds, not ten.
    const before = await time()
    for (let i = 0; i < 10; i++) await page.keyboard.press('ArrowRight')
    await page.waitForFunction(t => document.querySelector('video').currentTime > t + 95, before, { timeout: 5000 })
    await playing()
    assert.ok(await time() < before + 110)
    await page.waitForTimeout(1200)
    const covered = await page.evaluate(() => {
      const mark = document.querySelector('#scrub .mark').getBoundingClientRect().right
      return Array.from(document.querySelectorAll('#scrub .held i')).some(i => { const r = i.getBoundingClientRect(); return r.left <= mark && r.right > mark + 50 })
    })
    assert.ok(covered, 'the scrubber shows the film buffered from the playhead on')
    await shot('sought')

    await page.keyboard.press('Enter')
    // The word comes first; the video itself stops a frame later.
    assert.match(await page.textContent('#notice'), /^Paused/)
    await page.waitForFunction(() => document.querySelector('video').paused, null, { timeout: 1000 })
    await page.keyboard.press('Enter')
    await page.waitForTimeout(5500) // long enough for the bookmark
    const left = await time()
    await page.keyboard.press('Escape')
    await page.waitForFunction(() => fetch('/api/status').then(r => r.json()).then(s => s.state === 'idle'))
    assert.match(await page.textContent('.action.focus'), /^Resume from 1:4\d$/)

    await page.keyboard.press('Enter')
    await playing()
    assert.ok(Math.abs(await time() - left) < 6, 'resumes where it stopped')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    assert.equal(await page.textContent('.shelf h2'), 'Continue Watching')
    await titled('Film Three')
    assert.deepEqual(errors, [])
  } finally {
    for (const f of cleanup) await f()
  }
})

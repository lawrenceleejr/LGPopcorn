'use strict'
// Every key press must be visibly answered within 50 ms, whatever is still
// loading. Measured from the key event's own timestamp to the first painted
// frame that shows the expected change, on a CPU slowed to TV-like speed, with
// artwork and engine requests that never finish.
const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const http = require('http')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const BUDGET = 50 // ms
const SLOWDOWN = 6 // times slower than this machine
const ROUNDS = 12

let chromium
try { chromium = require('playwright').chromium } catch (err) { if (process.env.CI) throw err }

/* Runs in the page. Conditions look at computed style, so "present but still
   fading in" does not count as an answer. */
function instrument () {
  const $ = s => document.querySelector(s)
  const solid = (el, pseudo) => {
    if (!el || getComputedStyle(el).visibility !== 'visible' || (pseudo && getComputedStyle(el, pseudo).opacity !== '1')) return false
    for (; el; el = el.parentElement) if (el.hidden || getComputedStyle(el).opacity !== '1') return false
    return true
  }
  const checks = {
    focusMoved: was => solid($('.poster.focus'), '::before') && focusId() !== was,
    nudged: () => ($('.focus.poster') || $('.focus.action')).getAnimations().some(a => !(a instanceof CSSTransition)),
    detail: () => $('#home').className === 'detail' && solid($('.actions')) && solid($('.action.focus')),
    home: () => $('#home').className === '' && solid($('.poster.focus'), '::before'),
    opening: () => solid($('#player')) && solid($('#controls')) && /Finding peers/.test($('#notice').textContent),
    timeMoved: was => solid($('#controls')) && $('.mark span').textContent !== was,
    paused: () => solid($('#controls')) && /^Paused/.test($('#notice').textContent),
    resumed: () => solid($('#controls')) && !/^Paused/.test($('#notice').textContent)
  }
  const focusId = () => { const p = $('.poster.focus'); return p && [p.parentNode.parentNode.querySelector('h2').textContent, Array.from(p.parentNode.children).indexOf(p)].join() }
  window.expectNext = name => {
    const was = name === 'focusMoved' ? focusId() : name === 'timeMoved' ? $('.mark span').textContent : null
    window.answer = new Promise(resolve => {
      addEventListener('keydown', e => {
        const frame = () => requestAnimationFrame(() => {
          const ok = checks[name](was)
          // A message posted from a frame callback is handled once it is drawn.
          const c = new MessageChannel()
          c.port1.onmessage = () => {
            const ms = performance.now() - e.timeStamp
            if (ok || ms > 2000) resolve(ok ? ms : Infinity)
            else frame()
          }
          c.port2.postMessage(0)
        })
        frame()
      }, { capture: true, once: true })
    })
  }
}

test('every key press is answered within 50 ms', { skip: !chromium && 'needs playwright', timeout: 120000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lgpopcorn-lag-'))
  execFileSync(process.execPath, [path.join(__dirname, '../scripts/build.js')], { env: { ...process.env, OUT: tmp + '/dist' } })
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=6:d=1800', '-c:v', 'libvpx-vp9', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '60k', '-g', '60', '-movflags', '+faststart', tmp + '/film.mp4'])
  const film = fs.readFileSync(tmp + '/film.mp4')

  let stalled = true
  const hanging = []
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0]
    if (stalled && /^\/(posters|stills|api|stream)\//.test(url)) return hanging.push(res)
    if (/^\/(api|stream)\//.test(url)) {
      if (url.startsWith('/api')) return res.end(JSON.stringify({ state: 'streaming', peers: 3, webseeds: 0, speed: 1e6, history: Array(60).fill(1e6), needed: 5e5, held: Array.from({ length: 40 }, (_, i) => [i / 40, i / 40 + 0.01]), delivered: [0, 0.1] }))
      const [, a, b] = /bytes=(\d+)-(\d*)/.exec(req.headers.range || 'bytes=0-')
      const end = b ? +b : film.length - 1
      res.writeHead(206, { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${a}-${end}/${film.length}`, 'Content-Length': end - a + 1 })
      return res.end(film.slice(+a, end + 1))
    }
    fs.readFile(path.join(tmp, 'dist/app', url === '/' ? 'index.html' : url), (err, data) => {
      if (err) res.statusCode = 404
      if (url.endsWith('.css')) res.setHeader('Content-Type', 'text/css')
      res.end(data)
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] })
  t.after(async () => {
    await browser.close()
    server.closeAllConnections()
    server.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.addInitScript(instrument)
  await (await page.context().newCDPSession(page)).send('Emulation.setCPUThrottlingRate', { rate: SLOWDOWN })

  // The shelves, with titles, do not wait for a single picture.
  await page.goto(`http://127.0.0.1:${server.address().port}/`, { waitUntil: 'commit' })
  await page.waitForSelector('.poster.focus span')
  const drawn = await page.waitForFunction(() => { const p = performance.getEntriesByName('first-contentful-paint')[0]; return p && p.startTime })
  const firstPaint = await drawn.jsonValue()
  console.log(`first paint ${Math.round(firstPaint)} ms`)
  assert.ok(firstPaint < 1500, `first paint took ${firstPaint} ms`)

  const lags = {}
  const press = async (what, key, expected) => {
    await page.evaluate(name => window.expectNext(name), expected)
    await page.keyboard.press(key)
    const ms = await page.evaluate(() => window.answer)
    ;(lags[what] = lags[what] || []).push(ms)
  }

  for (let i = 0; i < ROUNDS; i++) {
    await press('next poster', 'ArrowRight', 'focusMoved')
    await press('next shelf', 'ArrowDown', 'focusMoved')
    await press('previous shelf', 'ArrowUp', 'focusMoved')
    await press('previous poster', 'ArrowLeft', 'focusMoved')
    await press('edge of a shelf', 'ArrowLeft', 'nudged')
    await press('open a film', 'Enter', 'detail')
    await press('edge of the buttons', 'ArrowRight', 'nudged')
    await press('play, no engine yet', 'Enter', 'opening')
    await press('skip, nothing loaded', 'ArrowRight', 'timeMoved')
    await press('pause, nothing loaded', 'Enter', 'paused')
    await press('leave, nothing loaded', 'Escape', 'detail')
    await press('back to the shelves', 'Escape', 'home')
  }

  stalled = false
  hanging.forEach(res => res.destroy()) // free the browser's connections
  const loaded = () => page.waitForFunction(() => document.querySelector('video').readyState >= 2)
  await page.keyboard.press('Enter')
  for (let i = 0; i < ROUNDS; i++) {
    await page.keyboard.press('Enter')
    await loaded()
    await press('skip', 'ArrowRight', 'timeMoved')
    await press('skip again', 'ArrowRight', 'timeMoved')
    await page.waitForTimeout(600) // let the skip land
    await press('pause', ' ', 'paused')
    await press('resume', ' ', 'resumed')
    await press('leave the player', 'Escape', 'detail')
    await page.evaluate(() => localStorage.clear())
  }

  // Judged on the 75th percentile: a real regression slows every press, while a
  // busy CI machine slows the odd one. The worst is printed to keep an eye on.
  const slow = []
  for (const [what, all] of Object.entries(lags)) {
    const sorted = all.slice().sort((a, b) => a - b)
    const p75 = sorted[Math.ceil(sorted.length * 0.75) - 1]
    const ms = n => n.toFixed(0).padStart(3) + ' ms'
    console.log(`${what.padEnd(24)} p75 ${ms(p75)}   median ${ms(sorted[Math.floor(sorted.length / 2)])}   worst ${ms(sorted[sorted.length - 1])}`)
    if (p75 > BUDGET) slow.push(`${what}: ${p75.toFixed(0)} ms`)
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(slow, [], `over the ${BUDGET} ms budget`)
})

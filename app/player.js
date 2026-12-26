import { progress, clock, afterPaint } from './shared.js'

const mbps = bytes => (bytes * 8 / 1e6).toFixed(1)

export function createPlayer (el, engine, onclose) {
  const video = el.querySelector('video')
  const notice = el.querySelector('#notice')
  const scrub = el.querySelector('#scrub')
  const part = name => scrub.querySelector('.' + name)
  const flow = el.querySelector('#flow')
  const width = 1728

  let film = null
  let session = 0 // bumped on open and close, so late callbacks can tell they are stale
  let resumeAt = 0
  let target = null // where a run of skips will land, until it is committed
  let paused = false // what the viewer asked for, which may run ahead of the video
  let status = '' // what we are waiting for, if anything
  let seekTimer, hideTimer, poll, lastSave, misses

  function open (f, at) {
    const mine = ++session
    film = f
    resumeAt = at || 0
    target = null
    paused = false
    misses = 0
    lastSave = 0
    el.classList.remove('away')
    el.querySelector('h2').textContent = f.title
    part('held').textContent = ''
    flow.style.visibility = 'hidden'
    say('Finding peers…')
    reveal()
    draw()
    afterPaint(() => {
      if (mine !== session) return
      engine.play(f.id).then(s => {
        if (mine !== session) return
        if (s.error) throw new Error(s.error)
        video.src = engine.url(f.id)
        if (!paused) start()
        poll = setInterval(refresh, 1000)
      }).catch(err => { if (mine === session) fail(err.message) })
    })
  }

  function start () {
    const p = video.play()
    if (p) p.catch(() => {}) // refusals and interruptions; the error event covers the rest
  }

  function close () {
    const mine = ++session
    remember()
    clearInterval(poll)
    clearTimeout(seekTimer)
    clearTimeout(hideTimer)
    film = null
    el.className = 'away'
    onclose()
    // Tearing down a video pipeline can block for a while, so leave first.
    afterPaint(() => {
      if (mine !== session) return // already playing something else
      video.pause()
      video.removeAttribute('src')
      video.load()
      engine.stop()
    })
  }

  function fail (message) {
    clearInterval(poll)
    say(message + '\nPress Back to choose something else.')
  }

  function say (text) {
    status = text
    notice.textContent = [paused ? 'Paused' : '', text].filter(Boolean).join('\n')
  }
  const duration = () => video.duration || (film ? film.seconds : 0)
  const position = () => target !== null ? target : (video.readyState ? video.currentTime : resumeAt)

  function remember () {
    // Before the film has loaded, currentTime is 0 and would erase the bookmark.
    if (film && video.readyState && !resumeAt) progress.save(film.id, video.currentTime, video.duration)
  }

  function reveal () {
    el.classList.add('show')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => { if (!paused && target === null && !status) el.classList.remove('show') }, 4000)
  }

  function draw () {
    const at = Math.min(1, position() / (duration() || 1))
    part('played').style.transform = `scaleX(${at})`
    part('mark').style.transform = `translateX(${at * width - 2}px)`
    // Keep the time label on screen, and drop the total where the two would collide.
    const label = part('mark').firstChild
    label.textContent = clock(position())
    const half = label.offsetWidth / 2
    const x = Math.min(width - half, Math.max(half, at * width)) - at * width - half + 2
    label.style.transform = `translateX(${x}px)`
    part('total').textContent = clock(duration())
    part('total').style.opacity = at * width > width - 230 ? 0 : 1
  }

  function refresh () {
    const mine = session
    engine.status().then(s => {
      if (mine !== session) return
      misses = 0
      if (s.state === 'error') return fail(s.error)
      if (s.state !== 'streaming') return
      if (video.readyState < 3 && !video.error) say(s.speed ? `Buffering  ·  ${mbps(s.speed)} Mb/s` : 'Waiting for the first pieces…')
      drawHeld(s.held, s.delivered)
      drawFlow(s)
    }).catch(() => { if (mine === session && ++misses === 10) fail('The streaming service stopped responding.') })
  }

  // The scrubber doubles as a map of the torrent: thick where the film can play
  // right now, whether the player has it or it is still in the engine's window.
  function drawHeld (ranges, delivered) {
    // Players under-report their own buffer, so also count what the engine has
    // sent since the last seek. Anything behind the playhead may be discarded.
    const at = video.currentTime / duration()
    ranges = ranges.slice()
    if (at >= delivered[0] && at < delivered[1]) ranges.push([at, delivered[1]])
    for (let i = 0; i < video.buffered.length; i++) {
      ranges.push([video.buffered.start(i) / duration(), video.buffered.end(i) / duration()])
    }
    ranges = ranges.sort((a, b) => a[0] - b[0]).reduce((out, r) => {
      const prev = out[out.length - 1]
      if (prev && r[0] <= prev[1] + 0.002) prev[1] = Math.max(prev[1], r[1])
      else out.push([r[0], r[1]])
      return out
    }, [])
    const held = part('held')
    held.textContent = ''
    ranges.forEach(([from, to]) => {
      const seg = document.createElement('i')
      seg.style.left = from * width + 'px'
      seg.style.width = Math.max(2, (to - from) * width) + 'px'
      held.appendChild(seg)
    })
  }

  // Sixty seconds of download speed against the rate the film needs.
  function drawFlow (s) {
    const h = 56
    const w = 300
    const top = Math.max(s.needed * 1.25, Math.max.apply(null, s.history.concat(1)))
    const x = i => w - (s.history.length - 1 - i) * (w / 59)
    const y = v => h - v / top * h
    const now = s.history[s.history.length - 1] || 0
    flow.querySelector('svg').innerHTML =
      `<line x1="0" x2="${w}" y1="${y(s.needed)}" y2="${y(s.needed)}"/>` +
      `<polyline points="${s.history.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' ')}"/>` +
      `<circle cx="${w}" cy="${y(now)}" r="4"/>`
    const from = s.peers ? `${s.peers} ${s.peers === 1 ? 'peer' : 'peers'}` : s.webseeds ? 'web seed' : 'no peers yet'
    flow.querySelector('figcaption').innerHTML = `<b>${mbps(now)} Mb/s</b> from ${from}\nfilm needs ${mbps(s.needed)}`
    flow.style.visibility = 'visible'
  }

  // Skips accumulate and commit once, so holding the key does not make the
  // engine chase a dozen positions.
  function skip (seconds) {
    const to = Math.min(duration() - 5, Math.max(0, position() + seconds))
    if (!video.readyState) resumeAt = to // not loaded yet: begin there instead
    else {
      target = to
      clearTimeout(seekTimer)
      seekTimer = setTimeout(commit, 500)
    }
    reveal()
    draw()
  }
  function commit () {
    const mine = session
    reveal()
    afterPaint(() => {
      if (mine !== session || target === null) return
      video.currentTime = target
      target = null
    })
  }

  function toggle (play) {
    paused = play === undefined ? !paused : !play
    say(status)
    reveal()
    afterPaint(() => {
      if (!film || !video.getAttribute('src')) return
      if (paused) video.pause()
      else start()
    })
  }

  function key (k) {
    if (k === 'back' || k === 'stop') return close()
    if (k === 'left' || k === 'rewind') return skip(k === 'left' ? -10 : -60)
    if (k === 'right' || k === 'forward') return skip(k === 'right' ? 10 : 60)
    if (k === 'ok' && target !== null) { clearTimeout(seekTimer); return commit() }
    if (k === 'ok' || k === 'playpause') return toggle()
    if (k === 'play' || k === 'pause') return toggle(k === 'play')
    reveal()
  }

  video.addEventListener('loadedmetadata', () => {
    if (resumeAt) video.currentTime = resumeAt
    resumeAt = 0
    draw()
  })
  video.addEventListener('timeupdate', () => {
    if (Date.now() - lastSave > 5000) { lastSave = Date.now(); remember() }
    if (el.classList.contains('show')) draw()
  })
  video.addEventListener('playing', () => { say(''); reveal() })
  video.addEventListener('waiting', () => { say('Buffering…'); reveal() })
  video.addEventListener('canplay', () => say(''))
  video.addEventListener('ended', () => { if (film) close() })
  video.addEventListener('error', () => { if (film && video.getAttribute('src')) fail('This film could not be played.') })
  document.addEventListener('visibilitychange', () => { if (document.hidden && film) { remember(); toggle(false) } })

  el.addEventListener('mousemove', e => { if (e.movementX || e.movementY) reveal() })
  video.addEventListener('click', () => toggle())
  scrub.addEventListener('click', e => {
    skip(Math.min(1, Math.max(0, (e.clientX - 96) / width)) * duration() - position())
  })

  return { open, key }
}

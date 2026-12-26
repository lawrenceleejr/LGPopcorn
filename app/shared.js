// Remote control key codes, plus keyboard equivalents for development.
export const KEY = {
  37: 'left', 38: 'up', 39: 'right', 40: 'down', 13: 'ok',
  461: 'back', 27: 'back', 8: 'back',
  415: 'play', 19: 'pause', 413: 'stop', 417: 'forward', 412: 'rewind', 32: 'playpause'
}

// Where you got to in each film: { id: [seconds, duration, savedAt] }
let saved = {}
try { saved = JSON.parse(localStorage.getItem('progress')) || {} } catch (err) {}

export const progress = {
  get: id => (saved[id] ? saved[id][0] : 0),
  fraction: id => (saved[id] ? saved[id][0] / saved[id][1] : 0),
  recent: () => Object.keys(saved).sort((a, b) => saved[b][2] - saved[a][2]),
  save (id, at, duration) {
    if (!(duration > 0)) return
    // Too early to matter, or into the credits: nothing to resume.
    if (at < Math.min(60, duration * 0.05) || at > duration * 0.95) delete saved[id]
    else saved[id] = [Math.floor(at), Math.floor(duration), Date.now()]
    try { localStorage.setItem('progress', JSON.stringify(saved)) } catch (err) {}
  }
}

export const clock = s => {
  s = Math.max(0, Math.floor(s || 0))
  const h = Math.floor(s / 3600)
  const m = Math.floor(s % 3600 / 60)
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0')
}

/** Run work once the response to the current key press is on screen. */
export const afterPaint = fn => requestAnimationFrame(() => setTimeout(fn, 0))

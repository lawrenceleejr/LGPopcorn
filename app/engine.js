/* global __ENGINE_URL__ */
// Finds the torrent engine and talks to it.

/** Ask webOS to start our bundled Node service; resolves to its address. */
function startService () {
  return new Promise((resolve, reject) => {
    const bridge = new window.PalmServiceBridge()
    const timer = setTimeout(() => reject(new Error('The streaming service did not start.')), 20000)
    bridge.onservicecallback = msg => {
      clearTimeout(timer)
      let r = {}
      try { r = JSON.parse(msg) } catch (err) {}
      if (r.returnValue && r.port) resolve('http://127.0.0.1:' + r.port)
      else reject(new Error(r.errorText || 'The streaming service failed to start.'))
    }
    bridge.call('luna://com.lgpopcorn.app.service/start', '{}')
  })
}

function locate () {
  if (__ENGINE_URL__) return Promise.resolve(__ENGINE_URL__)
  if (window.PalmServiceBridge) return startService()
  return Promise.resolve(location.origin)
}

export function connect () {
  let base = null
  const call = path => fetch(base + path).then(r => r.json())
  return {
    // Located afresh for each film: webOS may have ended the service meanwhile.
    play: id => locate().then(b => { base = b; return call('/api/play/' + id) }),
    status: () => call('/api/status'),
    stop: () => { if (base) call('/api/stop').catch(() => {}) },
    url: id => `${base}/stream/${id}`
  }
}

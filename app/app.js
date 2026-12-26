import catalog from '../catalog/catalog.json'
import { connect } from './engine.js'
import { createPlayer } from './player.js'
import { KEY, progress, clock, afterPaint } from './shared.js'

const $ = s => document.querySelector(s)
const films = new Map(catalog.films.map(f => [f.id, f]))
const home = $('#home')
const hero = $('#hero')
const shelvesEl = $('#shelves')
const actionsEl = hero.querySelector('.actions')

let shelves = []
let row = 0
let view = 'home' // home | detail | player
let action = 0
let backdropTimer
let current = null
let focused = null
let artTimer

const player = createPlayer($('#player'), connect(), () => {
  show('detail')
  afterPaint(() => {
    if (bookmarks() === drawnWith) return
    renderShelves() // Continue Watching has changed
    paint()
  })
})


const bookmarks = () => JSON.stringify(progress.recent().map(id => [id, progress.fraction(id).toFixed(2)]))
let drawnWith

function renderShelves () {
  drawnWith = bookmarks()
  const showing = current
  const rowName = shelves[row] && shelves[row].name
  const columns = new Map(shelves.map(s => [s.name, s.col]))
  const unfinished = progress.recent().filter(id => films.has(id))
  shelves = (unfinished.length ? [{ name: 'Continue Watching', films: unfinished }] : [])
    .concat(catalog.shelves.filter(s => s.films.length))
    .map(s => Object.assign({}, s, { col: columns.get(s.name) || 0 }))
  shelvesEl.textContent = ''
  focused = null
  shelves.forEach((shelf, r) => {
    const el = document.createElement('section')
    el.className = 'shelf'
    const h = document.createElement('h2')
    h.textContent = shelf.name
    const strip = document.createElement('div')
    strip.className = 'row'
    shelf.posters = shelf.films.map((id, c) => {
      const b = document.createElement('button')
      const film = films.get(id)
      b.className = film.photo ? 'poster photo' : 'poster'
      b.tabIndex = -1
      // The title is there from the first frame; art covers it when it arrives.
      const name = document.createElement('span')
      name.textContent = film.title
      b.appendChild(name)
      const at = progress.fraction(id)
      if (at) {
        const bar = document.createElement('i')
        bar.style.width = Math.max(8, Math.round(at * 198)) + 'px'
        b.appendChild(bar)
      }
      // The Magic Remote is a pointer: hover focuses, click opens.
      b.addEventListener('mouseenter', () => { if (view === 'home' && pointerMoved) { row = r; shelf.col = c; paint(true) } })
      b.addEventListener('click', () => { if (view === 'home') { row = r; shelf.col = c; paint(); show('detail') } })
      strip.appendChild(b)
      return b
    })
    el.appendChild(h)
    el.appendChild(strip)
    shelvesEl.appendChild(el)
    shelf.el = el
    shelf.strip = strip
    shelf.col = Math.min(shelf.col, shelf.films.length - 1)
  })
  const same = shelves.findIndex(s => s.name === rowName)
  row = Math.max(0, same)
  // Keep the film we were on, even if finishing it reordered its shelf.
  if (showing && shelves[row].films.includes(showing.id)) shelves[row].col = shelves[row].films.indexOf(showing.id)
}

/** Reflect the focus in the DOM. `still` leaves scrolling alone, for the pointer. */
function paint (still) {
  const poster = shelves[row].posters[shelves[row].col]
  if (poster !== focused) {
    if (focused) focused.classList.remove('focus')
    poster.classList.add('focus')
    focused = poster
  }
  shelves.forEach((s, r) => {
    s.el.classList.toggle('focus', r === row)
    s.el.classList.toggle('past', r < row)
    s.el.classList.toggle('far', r > row + 2) // off screen: not worth painting
  })
  const shelf = shelves[row]
  if (!still) {
    shelvesEl.style.transform = `translateY(${-452 * row}px)`
    const visible = 6
    const max = Math.max(0, shelf.films.length - visible - 1)
    shelf.strip.style.transform = `translateX(${-260 * Math.min(max, Math.max(0, shelf.col - 3))}px)`
  }
  // The moved focus is the answer to the key; the words follow a frame later.
  const film = films.get(shelf.films[shelf.col])
  if (current && !still) afterPaint(() => { if (film === selected()) describe(film) })
  else describe(film)
  clearTimeout(artTimer)
  artTimer = setTimeout(loadArt, 60)
}

function selected () { return films.get(shelves[row].films[shelves[row].col]) }

/** Fetch posters around the focus, a few at a time, never in a key handler. */
function loadArt () {
  const near = []
  for (const r of [row, row + 1, row - 1, row + 2]) {
    const s = shelves[r]
    if (s) s.posters.forEach((el, c) => { if (!el.art && c >= s.col - 7 && c <= s.col + 9) near.push([el, s.films[c]]) })
  }
  near.slice(0, 4).forEach(([el, id]) => {
    const img = el.art = new Image()
    img.alt = ''
    img.decoding = 'async' // decode off the main thread, before it is shown
    img.onload = () => img.classList.add('ready')
    img.src = `posters/${id}.jpg`
    el.appendChild(img)
  })
  if (near.length > 4) artTimer = setTimeout(loadArt, 30)
}

/** Nothing further this way: nudge the focused thing so the press still shows. */
function bump (el, dx, dy) {
  if (!el.animate) return
  const at = getComputedStyle(el).transform.replace('none', '')
  el.animate([{ transform: `translate(${dx * 10}px, ${dy * 10}px) ${at}` }, { transform: at || 'none' }], { duration: 220, easing: 'ease-out' })
}

function describe (film) {
  if (film === current) return
  current = film
  const h = hero.querySelector('h1')
  h.textContent = film.title
  h.className = film.title.length > 24 ? 'long' : ''
  hero.querySelector('.meta').textContent = [film.year, minutes(film.seconds), film.director, film.rating && film.rating.toFixed(1) + ' / 10'].filter(Boolean).join('  ·  ')
  hero.querySelector('.logline').textContent = film.logline
  hero.querySelector('.credit').textContent = (film.cast && film.cast.length ? `With ${film.cast.join(', ')}\n` : '') + `${film.height}p  ·  ${size(film.bytes)}  ·  ${film.shelves.includes('open') ? 'Creative Commons' : 'Public domain in the US'}  ·  ${film.page.split('/')[2]}`
  clearTimeout(backdropTimer)
  backdropTimer = setTimeout(() => backdrop(film), 220) // not for every poster flown past
}

function backdrop (film) {
  const img = new Image()
  img.onload = () => {
    if (film !== current) return
    const [a, b] = document.querySelectorAll('#backdrop .still')
    const next = a.classList.contains('on') ? b : a
    next.style.backgroundImage = `url(${img.src})`
    next.classList.add('on')
    ;(next === a ? b : a).classList.remove('on')
  }
  img.src = `stills/${film.id}.jpg`
}

function show (next) {
  view = next
  describe(selected()) // in case the key came before the words did
  home.className = next === 'home' ? '' : next === 'detail' ? 'detail' : 'detail away'
  $('#backdrop').className = next === 'player' ? 'away' : '' // the TV draws video beneath the page
  if (next === 'detail') renderActions()
}

function renderActions () {
  const at = progress.get(current.id)
  const list = at ? [[`Resume from ${clock(at)}`, () => play(at)], ['Start Over', () => play(0)]] : [['Play', () => play(0)]]
  action = 0
  actionsEl.textContent = ''
  list.forEach(([label, run], i) => {
    const b = document.createElement('button')
    b.className = 'action'
    b.tabIndex = -1
    b.textContent = label
    b.addEventListener('mouseenter', () => { if (pointerMoved) { action = i; paintActions() } })
    b.addEventListener('click', run)
    actionsEl.appendChild(b)
  })
  paintActions()
}
function paintActions () { Array.from(actionsEl.children).forEach((b, i) => b.classList.toggle('focus', i === action)) }

function play (at) { show('player'); player.open(current, at) }

function exit () {
  const tv = window.webOSSystem || window.PalmSystem
  if (tv && tv.platformBack) tv.platformBack()
}

// Chrome fires mouseenter when content scrolls under a resting pointer; only
// a real movement should steal focus from the arrow keys.
let pointerMoved = false
document.addEventListener('mousemove', e => { if (e.movementX || e.movementY) pointerMoved = true })
document.addEventListener('wheel', e => { if (view === 'home') moveRow(e.deltaY > 0 ? 1 : -1) })

let wheelAt = 0
function moveRow (d) {
  if (Date.now() - wheelAt < 250) return
  wheelAt = Date.now()
  row = Math.min(shelves.length - 1, Math.max(0, row + d))
  paint()
}

document.addEventListener('keydown', e => {
  pointerMoved = false
  const k = KEY[e.keyCode]
  if (!k) return
  e.preventDefault()
  if (view === 'player') return player.key(k)
  if (view === 'detail') {
    if (k === 'back') show('home')
    else if (k === 'left' || k === 'right') {
      const was = action
      action = Math.min(actionsEl.children.length - 1, Math.max(0, action + (k === 'right' ? 1 : -1)))
      paintActions()
      if (action === was) bump(actionsEl.children[action], k === 'right' ? 1 : -1, 0)
    } else if (k === 'up' || k === 'down') bump(actionsEl.children[action], 0, k === 'down' ? 1 : -1)
    else if (k === 'ok') actionsEl.children[action].click()
    else if (k === 'play' || k === 'playpause') play(progress.get(current.id))
    return
  }
  const shelf = shelves[row]
  if (k === 'left') shelf.col = Math.max(0, shelf.col - 1)
  else if (k === 'right') shelf.col = Math.min(shelf.films.length - 1, shelf.col + 1)
  else if (k === 'up') row = Math.max(0, row - 1)
  else if (k === 'down') row = Math.min(shelves.length - 1, row + 1)
  else if (k === 'ok') return show('detail')
  else if (k === 'play' || k === 'playpause') { describe(selected()); return play(progress.get(current.id)) } else if (k === 'back') return exit()
  else return
  const was = focused
  paint()
  if (focused === was) bump(focused, k === 'left' ? -1 : k === 'right' ? 1 : 0, k === 'up' ? -1 : k === 'down' ? 1 : 0)
})

const minutes = s => s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.floor(s / 3600)} h ${Math.floor(s % 3600 / 60)} min`
const size = b => b < 1e9 ? `${Math.round(b / 1e6)} MB` : `${(b / 1e9).toFixed(1)} GB`

renderShelves()
paint()
backdrop(current)

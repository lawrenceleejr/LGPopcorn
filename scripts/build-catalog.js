'use strict'
// Builds catalog/catalog.json, catalog/posters/*.jpg and catalog/stills/*.jpg
// from the hand-picked list in catalog/films.tsv.
//
//   npm run catalog            build everything (network responses cached in .cache/)
//   npm run catalog -- --fresh ignore the cache, refresh popularity
//
// Set TMDB_TOKEN (a free "API Read Access Token" from themoviedb.org) to take
// posters, backdrops, cast and ratings from TMDB, falling back to the rest.
//
// Needs Node 20+ and ffmpeg. Films come from the Internet Archive or
// webtorrent.io, posters from Wikimedia Commons (via Wikidata), and stills are
// frames grabbed from the films themselves.
const fs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { execFile } = require('child_process')
const parseTorrent = require('parse-torrent')

const ROOT = path.join(__dirname, '..')
const OUT = path.join(ROOT, 'catalog')
const CACHE = path.join(ROOT, '.cache')
const FRESH = process.argv.includes('--fresh')
const UA = { 'user-agent': 'lgpopcorn-catalog-builder/0.1 (personal project)' }
const overrides = JSON.parse(fs.readFileSync(path.join(OUT, 'overrides.json')))

// Uploads we never want: disc rips, colourised versions, excerpts, dubs.
const REJECT = /colou?ri[sz]ed|blu-?ray|b[dr]-?rip|yify|rarbg|x26[45]|vose|dubbed|trailer|excerpt|\bclip\b|review|riff|commentary|remix|mst3k|podcast|legendado|castellano|espa[nñ]ol|subtitulad/i

for (const d of [CACHE, OUT + '/posters', OUT + '/stills']) fs.mkdirSync(d, { recursive: true })

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const slug = s => s.normalize('NFD').replace(/[^\w\s-]/g, '').trim().toLowerCase().replace(/[\s_]+/g, '-')
const norm = s => slug(String(s)).replace(/^(the|a|an)-/, '').replace(/-/g, '')

async function get (url, type = 'json', headers = {}) {
  const file = path.join(CACHE, crypto.createHash('sha1').update(url).digest('hex'))
  if (!FRESH && fs.existsSync(file + '.failed')) throw new Error('failed before; use --fresh to retry')
  if (FRESH || !fs.existsSync(file)) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(30000) })
        if (!res.ok) {
          const wait = Math.min(60, +res.headers.get('retry-after') || 0)
          await sleep(wait * 1000)
          throw Object.assign(new Error(`${res.status} ${url}`), { status: res.status })
        }
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
        break
      } catch (err) {
        if (attempt >= 3 || err.status === 404) {
          if (err.status !== 429) fs.writeFileSync(file + '.failed', err.message)
          throw err
        }
        await sleep(1500 * 2 ** attempt)
      }
    }
  }
  const buf = fs.readFileSync(file)
  return type === 'json' ? JSON.parse(buf) : buf
}

const run = (cmd, args) => new Promise((resolve, reject) =>
  execFile(cmd, args, { timeout: 90000 }, (err, out, stderr) => err ? reject(new Error(stderr.slice(-300) || err.message)) : resolve(out)))

async function pool (items, size, fn) {
  const queue = items.map((item, i) => [item, i])
  const out = []
  let done = 0
  await Promise.all(Array.from({ length: size }, async () => {
    for (let job; (job = queue.shift());) {
      out[job[1]] = await fn(job[0])
      process.stderr.write(`\r${++done}/${items.length} `)
    }
  }))
  process.stderr.write('\n')
  return out
}

function readFilms () {
  return fs.readFileSync(path.join(OUT, 'films.tsv'), 'utf8').split('\n')
    .filter(l => l && !l.startsWith('#'))
    .map(l => {
      const [title, year, director, shelves, logline] = l.split('\t')
      return { id: slug(title), title, year: +year, director, shelves: shelves.split(','), logline }
    })
}

/** Archive IDs, poster file names and running time, keyed by film id. */
async function wikidata (films) {
  const facts = {}
  for (let i = 0; i < films.length; i += 20) {
    const batch = films.slice(i, i + 20)
    const query = `SELECT ?label ?ia ?poster ?img ?dur (YEAR(?d) AS ?year) WHERE {
      VALUES ?label { ${batch.map(f => JSON.stringify(f.title) + '@en').join(' ')} }
      ?film rdfs:label ?label; wdt:P577 ?d; wdt:P31/wdt:P279* wd:Q11424.
      OPTIONAL { ?film wdt:P724 ?ia } OPTIONAL { ?film wdt:P3383 ?poster }
      OPTIONAL { ?film wdt:P18 ?img } OPTIONAL { ?film wdt:P2047 ?dur } }`
    const res = await get('https://query.wikidata.org/sparql?format=json&query=' + encodeURIComponent(query))
    for (const f of batch) {
      const rows = res.results.bindings.filter(b => b.label.value === f.title && Math.abs(b.year.value - f.year) <= 2)
      const pick = key => [...new Set(rows.filter(r => r[key]).map(r => r[key].value))]
      const file = url => decodeURIComponent(url.split('/').pop())
      facts[f.id] = {
        archive: pick('ia'),
        poster: pick('poster').map(file)[0],
        photo: pick('img').map(file)[0],
        minutes: Math.max(0, ...pick('dur').map(Number))
      }
    }
  }
  return facts
}

const seconds = v => String(v || 0).split(':').reduce((t, x) => t * 60 + parseFloat(x), 0)

/** The best MP4 in an Archive item that a TV can decode and stream. */
function bestFile (meta, forced) {
  return (meta.files || [])
    .filter(f => !forced || f.name === forced)
    .filter(f => /\.mp4$/i.test(f.name) && !REJECT.test(f.name) && !/[#?]/.test(f.name))
    .map(f => ({ path: f.name, bytes: +f.size, width: +f.width, height: +f.height, seconds: seconds(f.length), h264: /h\.?264/i.test(f.format) }))
    .filter(f => f.height >= 240 && f.height <= 1080 && f.seconds > 0 && f.bytes * 8 / f.seconds < 12e6)
    .sort((a, b) => (b.h264 - a.h264) || (b.height - a.height) || (b.bytes - a.bytes))[0]
}

async function torrentInfo (url, filePath) {
  const parsed = await parseTorrent(await get(url, 'buffer'))
  const files = parsed.files.filter(f => /\.mp4$/i.test(f.name))
  const file = filePath
    ? files.find(f => f.path === `${parsed.name}/${filePath}`)
    : files.sort((a, b) => b.length - a.length)[0]
  if (!file) throw new Error('film is not in the torrent')
  return { path: file.path, bytes: file.length, webseeds: (parsed.urlList || []).length, pieceLength: parsed.pieceLength }
}

async function archiveSource (film, facts) {
  const forced = (overrides[film.id] || {}).archive
  let ids = forced ? [forced] : facts.archive
  if (!forced) {
    const q = `title:(${film.title.replace(/[^\w\s'-]/g, ' ')}) AND mediatype:movies AND format:"Archive BitTorrent"`
    const found = await get('https://archive.org/advancedsearch.php?output=json&rows=25&fl[]=identifier&fl[]=title&fl[]=year&sort[]=downloads+desc&q=' + encodeURIComponent(q))
    ids = ids.concat(found.response.docs
      .filter(d => norm(d.title).startsWith(norm(film.title)) && (!d.year || Math.abs(d.year - film.year) <= 2) && !REJECT.test(d.title))
      .map(d => d.identifier))
  }
  ids = [...new Set(ids)].filter(id => forced || !REJECT.test(id)).slice(0, 12)

  const candidates = []
  for (const id of ids) {
    try {
      const meta = await get('https://archive.org/metadata/' + encodeURIComponent(id))
      if (!meta.metadata || meta.is_dark || meta.metadata['access-restricted-item']) continue
      const file = bestFile(meta, (overrides[film.id] || {}).file)
      if (!file) continue
      if (!forced && !facts.minutes && file.seconds < 2400) continue // likely a clip
      // Skip excerpts, serials and double bills by comparing running times.
      if (!forced && facts.minutes && Math.abs(file.seconds / 60 - facts.minutes) > facts.minutes * 0.25) continue
      const stats = (await get('https://archive.org/advancedsearch.php?output=json&rows=1&fl[]=downloads&fl[]=month&q=' + encodeURIComponent('identifier:' + id))).response.docs[0] || {}
      const torrent = `https://archive.org/download/${id}/${id}_archive.torrent`
      const info = await torrentInfo(torrent, file.path)
      candidates.push({
        page: 'https://archive.org/details/' + id,
        torrent,
        ...file,
        ...info,
        still: `https://archive.org/download/${id}/${encodeURIComponent(file.path).replace(/%2F/g, '/')}`,
        popularity: stats.month || 0,
        score: Math.log10((stats.downloads || 1)) + Math.min(file.height, 720) / 240
      })
    } catch (err) { /* not usable; try the next one */ }
  }
  return candidates.sort((a, b) => b.score - a.score)[0]
}

async function probe (url) {
  const j = JSON.parse(await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', url]))
  return { width: j.streams[0].width, height: j.streams[0].height, seconds: +j.format.duration }
}

// Wikimedia throttles parallel clients, so its requests go one at a time.
let line = Promise.resolve()
const wikimedia = (url, type) => {
  const job = line.then(() => get(url, type))
  line = job.catch(() => {}).then(() => sleep(1200))
  return job
}

async function commons (file) {
  const res = await wikimedia('https://commons.wikimedia.org/w/api.php?action=query&format=json&prop=imageinfo&iiprop=url|extmetadata&iiurlwidth=500&titles=' + encodeURIComponent('File:' + file))
  const info = Object.values(res.query.pages)[0].imageinfo[0]
  const m = info.extmetadata
  return {
    url: info.thumburl || info.url,
    page: info.descriptionurl,
    license: m.LicenseShortName && m.LicenseShortName.value,
    author: m.Artist && m.Artist.value.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim().slice(0, 80)
  }
}

const TMDB = process.env.TMDB_API_URL || 'https://api.themoviedb.org/3'
const TMDB_IMG = 'https://image.tmdb.org/t/p/'

/** Artwork, cast and rating from TMDB, or null without a token or a match. */
async function tmdb (film) {
  if (!process.env.TMDB_TOKEN) return null
  const ask = p => get(TMDB + p, 'json', { authorization: 'Bearer ' + process.env.TMDB_TOKEN })
  try {
    const found = await ask('/search/movie?query=' + encodeURIComponent(film.title))
    // Remakes share titles, so insist on the year as well.
    const hit = found.results.find(r => [r.title, r.original_title].some(t => norm(t) === norm(film.title)) &&
      Math.abs(parseInt(r.release_date) - film.year) <= 1)
    if (!hit) return null
    const m = await ask(`/movie/${hit.id}?append_to_response=credits`)
    return {
      page: 'https://www.themoviedb.org/movie/' + m.id,
      poster: m.poster_path && TMDB_IMG + 'w500' + m.poster_path,
      backdrop: m.backdrop_path && TMDB_IMG + 'w1280' + m.backdrop_path,
      cast: m.credits.cast.slice(0, 3).map(c => c.name),
      rating: m.vote_count >= 20 ? Math.round(m.vote_average * 10) / 10 : undefined
    }
  } catch (err) {
    if (err.status === 401) throw new Error('TMDB rejected TMDB_TOKEN')
    return null
  }
}

/** Crop filter removing black bars burnt into the picture, or nothing. */
async function bars (url, at) {
  const log = await new Promise(resolve => execFile('ffmpeg', ['-hide_banner', '-ss', String(at), '-i', url, '-vf', 'cropdetect=30:2:0', '-frames:v', '60', '-f', 'null', '-'], { timeout: 60000 }, (err, out, stderr) => resolve(stderr)))
  const crops = log.match(/crop=\d+:\d+:\d+:\d+/g)
  return crops ? crops.pop() + ',' : ''
}

async function build (film, facts) {
  const o = overrides[film.id] || {}
  try {
    let src
    if (o.torrent) {
      const info = await torrentInfo(o.torrent)
      const still = o.video || o.torrent
      src = { page: o.page, torrent: o.torrent, still, popularity: o.popularity || 0, ...info, ...(await probe(still)) }
    } else src = await archiveSource(film, facts)
    if (!src) throw new Error('no usable upload found')

    const extra = await tmdb(film)
    const at = o.still || Math.round(src.seconds * 0.35)
    const stillOut = `${OUT}/stills/${film.id}.jpg`
    const mark = path.join(CACHE, `${film.id}.${at}.v2.still`)
    if (extra && extra.backdrop) {
      fs.writeFileSync(stillOut, await get(extra.backdrop, 'buffer'))
      fs.rmSync(mark, { force: true })
    } else if (FRESH || !fs.existsSync(mark) || !fs.existsSync(stillOut)) {
      await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', src.still, '-vf',
        await bars(src.still, at) + 'thumbnail=60,crop=iw*0.94:ih*0.94,scale=1280:720:force_original_aspect_ratio=increase:flags=lanczos,crop=1280:720:(iw-1280)/2:(ih-720)/3',
        '-frames:v', '1', '-q:v', '5', stillOut])
      fs.writeFileSync(mark, '')
    }

    // Best art first: TMDB, then a Commons poster, a Commons photo, our own still.
    const image = path.join(CACHE, film.id + '.img')
    const file = o.poster === false ? null : o.poster || facts.poster || facts.photo
    let art = { page: src.page, still: true }
    try {
      if (extra && extra.poster) {
        fs.writeFileSync(image, await get(extra.poster, 'buffer'))
        art = { page: extra.page, license: 'TMDB' }
      } else if (file) {
        const found = await commons(file)
        fs.writeFileSync(image, await wikimedia(found.url, 'buffer'))
        art = found
      }
    } catch (err) { console.error(`\n${film.title}: using a still, as the poster failed (${err.message.slice(0, 40)})`) }
    await run('ffmpeg', ['-v', 'error', '-y', '-i', art.still ? stillOut : image, '-vf', 'scale=400:600:force_original_aspect_ratio=increase,crop=400:600', '-frames:v', '1', '-q:v', '4', `${OUT}/posters/${film.id}.jpg`])
    const titled = art.license === 'TMDB' || (!art.still && (o.titled || o.poster || facts.poster))

    return {
      ...film,
      seconds: Math.round(src.seconds),
      height: src.height,
      torrent: src.torrent,
      file: src.path,
      bytes: src.bytes,
      popularity: src.popularity,
      page: src.page,
      cast: extra ? extra.cast : undefined,
      rating: extra ? extra.rating : undefined,
      photo: titled ? undefined : true, // no title on it, so the app adds one
      art: { page: art.page, license: art.license, author: art.author }
    }
  } catch (err) {
    console.error(`\nskipped ${film.title}: ${err.message}`)
    return null
  }
}

async function main () {
  const films = readFilms()
  const facts = await wikidata(films)
  const items = (await pool(films, 6, f => build(f, facts[f.id]))).filter(Boolean)
  items.sort((a, b) => b.popularity - a.popularity)
  const shelves = [
    ['noir', 'Noir & Suspense'], ['horror', 'After Midnight'], ['comedy', 'Comedy'],
    ['scifi', 'Science Fiction'], ['silent', 'The Silent Era'], ['open', 'Open Movies']
  ].map(([id, name]) => ({ name, films: items.filter(f => f.shelves.includes(id)).map(f => f.id) }))
  shelves.unshift({ name: 'Popular This Month', films: items.slice(0, 14).map(f => f.id) })
  fs.writeFileSync(path.join(OUT, 'catalog.json'), JSON.stringify({ built: new Date().toISOString().slice(0, 10), shelves, films: items }, null, 1) + '\n')
  console.log(`${items.length} of ${films.length} films`)
}

main()

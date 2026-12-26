# LGPopcorn

A couch-first film browser and torrent player for LG smart TVs. Pick a poster,
press OK, and the film starts while it is still downloading.

The catalogue is hand-picked films that are in the public domain in the United
States or released under Creative Commons, from the Internet Archive and
webtorrent.io. Copyright differs by country, so check yours.

## Install it on your TV

You need a TV from 2020 or later (webOS TV 5+), and Node.js 20+ on a computer on
the same network.

1. On the TV, install **Developer Mode** from the LG app store, sign in with a
   free [LG developer account](https://webostv.developer.lge.com/), and turn on
   Dev Mode Status. The TV restarts.
2. On the computer:

   ```sh
   npm install
   npx ares-setup-device            # add the TV: its IP address, port 9922, user prisoner
   ```

3. In the TV's Developer Mode app press **Key Server**, then:

   ```sh
   npx ares-novacom --device tv --getkey     # asks for the passphrase on the TV
   npm run package                           # writes dist/com.lgpopcorn.app_0.1.0_all.ipk
   npx ares-install --device tv dist/*.ipk
   ```

Developer Mode runs on a timer. Press **Extend** in its app now and then: if the
time runs out, the TV removes apps installed this way and you install again.

## Remote control

| Key | Browsing | Playing |
|---|---|---|
| Arrows | move | left and right skip 10 s; hold to go further |
| OK | open, play | pause, resume |
| Rewind, Fast forward | | skip 60 s |
| Back | back | stop, and remember the place |

The Magic Remote's pointer and wheel work too.

## How it works

```
app/      the interface: plain JavaScript, bundled for Chromium 68 and up
engine/   the torrent engine: a Node service packaged with the app
catalog/  the films, with posters and stills
scripts/  builds the app and the catalogue
```

A web page cannot open BitTorrent connections, so the app ships a Node service
that can. It serves the film to the TV's video player at `127.0.0.1`.

`engine/window.js` does the streaming. It asks peers only for the pieces just
ahead of the playhead, in order, and drops pieces once they are behind it. At
most 96 MB is held, in memory, and nothing is written to the TV's storage.
Films with no peers online fall back to the web seeds named in their torrents.

While you watch, the engine shares the pieces it holds with other viewers, as
BitTorrent clients do. Your IP address is visible to them.

In the player, the thick part of the scrubber is what can play right now. The
small line is the last minute of download speed; the yellow rule is the speed
the film needs. White above yellow means no buffering.

## Develop

```sh
npm start                       # the app at http://127.0.0.1:8787, engine included
npm test                        # streams through a local swarm, then drives the app in Chromium
NODE_BIN=/path/to/node8 npm test   # run the service under a TV's Node version
```

Every key press must be visibly answered within 50 ms, even when posters, the
engine and peers have yet to respond. `test/latency.test.js` measures it, from
key event to painted frame, on a CPU slowed six times with the network stalled,
and CI fails if any interaction's 75th percentile goes over.

CI also streams under each Node version LG ships and attaches the built `.ipk`
to every run.

Chromium builds without H.264 cannot play the real films; use Chrome for that.

**Older TV, or a slow one?** Run the engine on a computer instead:

```sh
npm start -- --host 0.0.0.0 --budget 512
ENGINE_URL=http://192.168.1.10:8787 npm run package
```

Only do this on a network you trust; the engine has no password.

## Change the catalogue

Add a line to `catalog/films.tsv` and run `npm run catalog` (needs ffmpeg). It
finds the best MP4 on the Internet Archive, checks that the file is really in
the torrent, and fetches the poster and a still. `catalog/overrides.json` pins a
particular upload, torrent, poster, or second to take the still from, and marks
art that already shows the title (`"titled": true`).
`npm run catalog -- --fresh` also refreshes *Popular This Month*, which is
ordered by Internet Archive downloads.

Posters come from Wikimedia Commons, matched through Wikidata. For sharper art,
plus cast and ratings, get a free API Read Access Token from
[TMDB](https://www.themoviedb.org/settings/api) and run
`TMDB_TOKEN=... npm run catalog -- --fresh`. TMDB asks that you credit it: *This
product uses the TMDB API but is not endorsed or certified by TMDB.*

Each film's source page and poster credit are in `catalog/catalog.json`.

'use strict'
// Bundles the app into dist/app and the TV service into dist/service.
//   ENGINE_URL=http://192.168.1.10:8787 npm run build   use an engine on a computer
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const at = (...p) => path.join(ROOT, ...p)
const OUT = path.resolve(process.env.OUT || at('dist'))
const out = (...p) => path.join(OUT, ...p)
const CATALOG = path.resolve(process.env.CATALOG || at('catalog/catalog.json')) // tests bring their own
fs.rmSync(OUT, { recursive: true, force: true })
for (const d of ['app', 'service']) fs.mkdirSync(out(d), { recursive: true })

const engineUrl = (process.env.ENGINE_URL || '').replace(/\/$/, '')
const catalog = {
  name: 'catalog',
  setup (build) { build.onResolve({ filter: /catalog\.json$/ }, () => ({ path: CATALOG })) }
}
const fail = () => process.exit(1)

esbuild.build({
  entryPoints: [at('app/app.js'), at('app/app.css')],
  outdir: out('app'),
  bundle: true,
  minify: true,
  target: 'chrome68', // webOS TV 5.0
  loader: { '.woff2': 'file', '.woff': 'file' },
  define: { __ENGINE_URL__: JSON.stringify(engineUrl) },
  plugins: [catalog]
}).catch(fail)
for (const f of ['index.html', 'appinfo.json', 'icon.png', 'largeIcon.png', 'splash.png']) {
  if (fs.existsSync(at('app', f))) fs.copyFileSync(at('app', f), out('app', f))
}
for (const d of ['posters', 'stills']) fs.cpSync(at('catalog', d), out('app', d), { recursive: true })

// webOS forbids native add-ons, so stub the optional ones out. Every package
// that asks for them already copes with them being absent.
const noNative = {
  name: 'no-native',
  setup (build) {
    build.onResolve({ filter: /^(utp-native|bufferutil|utf-8-validate|fs-native-extensions)$/ }, a => ({ path: a.path, namespace: 'absent' }))
    build.onLoad({ filter: /.*/, namespace: 'absent' }, () => ({ contents: 'throw new Error("native module not available")' }))
    // Only used for IP blocklists, which we do not set, and it needs BigInt (Node 10.4).
    build.onResolve({ filter: /^load-ip-set$/ }, a => ({ path: a.path, namespace: 'unused' }))
    build.onLoad({ filter: /.*/, namespace: 'unused' }, () => ({ contents: 'module.exports = (list, opts, cb) => cb(new Error("blocklists are not supported"))' }))
  }
}
esbuild.build({
  entryPoints: [at('engine/service.js')],
  outfile: out('service/service.js'),
  bundle: true,
  platform: 'node',
  target: 'node8.12', // webOS TV 5.0
  external: ['webos-service', './package.json'],
  plugins: [catalog, noNative],
  logLevel: 'warning'
}).then(() => {
  for (const f of ['package.json', 'services.json']) fs.copyFileSync(at('engine', f), out('service', f))
}).catch(fail)

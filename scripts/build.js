'use strict'
// Bundles the app into dist/app and the TV service into dist/service.
//   ENGINE_URL=http://192.168.1.10:8787 npm run build   use an engine on a computer
const fs = require('fs')
const path = require('path')
const esbuild = require('esbuild')

const ROOT = path.join(__dirname, '..')
const at = (...p) => path.join(ROOT, ...p)
fs.rmSync(at('dist'), { recursive: true, force: true })
for (const d of ['dist/app', 'dist/service']) fs.mkdirSync(at(d), { recursive: true })

const engineUrl = (process.env.ENGINE_URL || '').replace(/\/$/, '')
esbuild.buildSync({
  entryPoints: [at('app/app.js'), at('app/app.css')],
  outdir: at('dist/app'),
  bundle: true,
  minify: true,
  target: 'chrome68', // webOS TV 5.0
  loader: { '.woff2': 'file', '.woff': 'file' },
  define: { __ENGINE_URL__: JSON.stringify(engineUrl) }
})
for (const f of ['index.html', 'appinfo.json', 'icon.png', 'largeIcon.png', 'splash.png']) {
  if (fs.existsSync(at('app', f))) fs.copyFileSync(at('app', f), at('dist/app', f))
}
for (const d of ['posters', 'stills']) fs.cpSync(at('catalog', d), at('dist/app', d), { recursive: true })

// webOS forbids native add-ons, so stub the optional ones out. Every package
// that asks for them already copes with them being absent.
const noNative = {
  name: 'no-native',
  setup (build) {
    build.onResolve({ filter: /^(utp-native|bufferutil|utf-8-validate|fs-native-extensions)$/ }, a => ({ path: a.path, namespace: 'absent' }))
    build.onLoad({ filter: /.*/, namespace: 'absent' }, () => ({ contents: 'throw new Error("native module not available")' }))
  }
}
esbuild.build({
  entryPoints: [at('engine/service.js')],
  outfile: at('dist/service/service.js'),
  bundle: true,
  platform: 'node',
  target: 'node8.12', // webOS TV 5.0
  external: ['webos-service', './package.json'],
  plugins: [noNative],
  logLevel: 'warning'
}).then(() => {
  for (const f of ['package.json', 'services.json']) fs.copyFileSync(at('engine', f), at('dist/service', f))
}).catch(() => process.exit(1))

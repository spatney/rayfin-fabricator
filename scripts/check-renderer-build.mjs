#!/usr/bin/env node
// Checks the renderer bundle in dist/ for what the packaged app relies on but unit tests
// can't see (they mock Monaco and never load index.html). Run after `npm run build:renderer`.
//   - Assets load through relative ./ URLs: Tauri serves dist/ from a custom protocol.
//   - index.html carries the Content-Security-Policy, and it allows no remote origins.
//     tauri.conf.json sets `csp: null`, so this tag is the app's only CSP. The app's own
//     URI schemes aren't remote: the webview hands their requests to the app, which on
//     Windows registers each as http://<scheme>.localhost.
//   - The CSP's connect-src allows Tauri's IPC protocol (ipc://localhost on macOS,
//     http://ipc.localhost on Windows). Blocked, Tauri sends every call through its
//     slower postMessage fallback, which turns large replies into script to evaluate.
//   - Every Monaco web worker is bundled, so the editors work offline.
//   - pdf.js's worker is bundled, so Data explorer can preview PDFs offline.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const WORKERS = ['editor', 'json', 'css', 'html', 'ts']
// Tauri's IPC, the preview's stills (src-tauri/src/services/preview.rs, STILL_SCHEME) and
// what Ask's answers show (src-tauri/src/services/ask/media.rs, SCHEME).
const OWN_SCHEME_ORIGINS = [
  'http://ipc.localhost',
  'http://preview-still.localhost',
  'http://askmedia.localhost'
]
const IPC_SOURCES = ['ipc:', 'http://ipc.localhost']

const indexHtml = path.join(DIST, 'index.html')
if (!fs.existsSync(indexHtml)) {
  console.error('dist/index.html not found. Run `npm run build:renderer` first.')
  process.exit(1)
}

const problems = []
const html = fs.readFileSync(indexHtml, 'utf8')
for (const [, , url] of html.matchAll(/<(?:script|link)\b[^>]*?\b(src|href)="([^"]*)"/g)) {
  if (!url.startsWith('./'))
    problems.push(`index.html loads ${url}; asset URLs must be relative (./)`)
}

const csp = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]*)"/)?.[1]
const sources = csp?.split(/[\s;]+/).filter((source) => !OWN_SCHEME_ORIGINS.includes(source))
if (!csp) problems.push('index.html has no Content-Security-Policy meta tag')
else {
  if (sources.some((source) => /https?:|\*/.test(source)))
    problems.push(`the Content-Security-Policy allows remote origins: ${csp}`)
  const connectSrc = csp.match(/connect-src([^;]*)/)?.[1].split(/\s+/) ?? []
  if (!IPC_SOURCES.every((source) => connectSrc.includes(source)))
    problems.push(`the Content-Security-Policy's connect-src must allow ${IPC_SOURCES.join(' ')}`)
}

const assets = fs.readdirSync(path.join(DIST, 'assets'))
for (const worker of WORKERS) {
  if (!assets.some((name) => name.startsWith(`${worker}.worker-`) && name.endsWith('.js'))) {
    problems.push(
      `dist/assets has no ${worker}.worker-*.js, so Monaco's ${worker} worker isn't bundled`
    )
  }
}
if (!assets.some((name) => name.startsWith('pdf.worker.min-') && name.endsWith('.mjs'))) {
  problems.push("dist/assets has no pdf.worker.min-*.mjs, so pdf.js's worker isn't bundled")
}

if (problems.length) {
  console.error(`Renderer build check failed:\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log(
  `Renderer build check passed: relative assets, CSP, ${WORKERS.length} Monaco workers, the pdf.js worker.`
)

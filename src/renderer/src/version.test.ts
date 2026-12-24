import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'

const read = (file: string): string =>
  readFileSync(resolve(import.meta.dirname, '../../..', file), 'utf8')

/** The installer, About and the updater go by tauri.conf.json. With an older version there than
 * the release's, an updated app is offered the same update again, and again after that. */
it('has the same version in every file that names one', () => {
  const { version } = JSON.parse(read('package.json'))
  const lock = JSON.parse(read('package-lock.json'))
  expect(version).toMatch(/^\d+\.\d+\.\d+$/)
  expect({
    'tauri.conf.json': JSON.parse(read('src-tauri/tauri.conf.json')).version,
    'Cargo.toml': read('src-tauri/Cargo.toml').match(/^version = "(.+)"/m)?.[1],
    'Cargo.lock': read('src-tauri/Cargo.lock').match(
      /name = "rayfin-fabricator"\r?\nversion = "(.+)"/
    )?.[1],
    'package-lock.json': lock.version,
    'package-lock.json, packages': lock.packages[''].version
  }).toEqual({
    'tauri.conf.json': version,
    'Cargo.toml': version,
    'Cargo.lock': version,
    'package-lock.json': version,
    'package-lock.json, packages': version
  })
})

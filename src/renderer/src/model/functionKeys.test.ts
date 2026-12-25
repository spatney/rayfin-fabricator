import { describe, expect, it } from 'vitest'
import { scanFunctions } from './architecture'
import { looksLikeKey } from './functionKeys'

/** The hosts the functions send a key to, from their files' code: `f0.ts`, `f1.ts`… */
const keyed = (...texts: string[]): string[] =>
  scanFunctions(texts.map((text, i) => ({ path: `packages/functions/src/f${i}.ts`, text })))
    .calls.filter((call) => call.key)
    .map((call) => call.host)

const METEO = 'https://api.open-meteo.com/v1'
const MINDEE = 'https://api.mindee.net/v1'
/** A function that's sent a key, and one that calls an open API with `init`. */
const receipt = `udf.func('readReceipt', async (ctx, image) => callMindee(ctx.Secrets.MINDEE, image), [])
async function callMindee(credential, image) {
  const url = '${MINDEE}'
  const res = await fetch(url, { headers: { Authorization: credential } })
  const data = await res.json()
  return data
}`
const calls = (init: string): string =>
  `udf.func('getWeather', async (ctx) => fetch('${METEO}', ${init}), [])`

describe('keyedHosts', () => {
  it('tells an open API from one that’s sent a key, whichever way the code is laid out', () => {
    // The address is a constant, in the same file or another, and the call is in a helper.
    const url = `export const WEATHER_URL = '${METEO}'`
    const helper = `export async function getJson(path: string) {\n  const res = await fetch(WEATHER_URL + path)\n  return res.json()\n}`
    const weather = `udf.func('getWeather', async (city: string) => getJson('/forecast?city=' + city), [])`
    const usesUrl = `import { WEATHER_URL } from './f0.js'\n`
    const usesHelper = `import { getJson } from './f1.js'\n`
    expect(keyed([url, helper, weather, receipt].join('\n'))).toEqual(['api.mindee.net'])
    expect(keyed(url, usesUrl + helper, usesHelper + weather, receipt)).toEqual(['api.mindee.net'])
    // Only the other function uses the settings, or what a module exports.
    const own = receipt.replace('ctx.Secrets.MINDEE', 'key')
    expect(
      keyed(
        `${url}\n${helper}\n${weather}\nconst { key } = settings\nconst settings = { secret: x }`,
        own
      )
    ).toEqual(['api.mindee.net'])
    expect(
      keyed(
        `${url}\n${helper}\n${weather}`,
        `import key from './f2.js'\n${own}`,
        `export default { password: 'x' }`
      )
    ).toEqual(['api.mindee.net'])
    // The function is one of its own, which `udf.func` is given.
    expect(
      keyed(
        `${url}\nasync function weather() {\n  return fetch(WEATHER_URL)\n}\nudf.func('w', weather, [])`,
        receipt
      )
    ).toEqual(['api.mindee.net'])
  })

  it('doesn’t take names that only look the same for shared code', () => {
    // A local variable, a constant of another file, and a property.
    const weather = `const BASE_URL = '${METEO}'
udf.func('getWeather', async (city) => {
  const url = BASE_URL + city
  const res = await fetch(url, { headers: { Accept: 'application/json' }, clean: true })
  const { data, retry } = await res.json()
  return data.headers
}, [])`
    const other = `const BASE_URL = '${MINDEE}'
const headers = { Authorization: x }
const clean = (credential) => credential
const retry = { password: x }
udf.func('readReceipt', async () => fetch(BASE_URL, { headers }), [])`
    expect(keyed(receipt, weather, other)).toEqual(['api.mindee.net'])
    // In one file: what the shared `headers` is called is also a property's name, and another's member.
    const both = `const headers = { Authorization: x }
udf.func('readReceipt', async () => fetch('${MINDEE}', { headers }), [])
udf.func('getWeather', async () => {
  const res = await fetch('${METEO}', { headers: { Accept: 'text/csv' }, retry: 2 })
  return res.headers
}, [])`
    expect(keyed(both)).toEqual(['api.mindee.net'])
    // And words in a string.
    const text = `udf.func('getCity', async () => fetch('${METEO}').catch(() => 'pick a clean match'), [])
const clean = (token) => verify(token)\n${receipt}`
    expect(keyed(text)).toEqual(['api.mindee.net'])
  })

  it('finds a key wherever the function gets it from', () => {
    const own = [
      [`{ headers: headers() }`, `const headers = () => ({ 'x-functions-key': CODE })`],
      [`{ headers }`, `const { headers } = settings\nconst settings = { headers: { cookie: x } }`],
      [`{ ...options }`, `const options = { headers: { Authorization: x } }`],
      [`ctx ? options : {}`, `let retries = 2, options = { headers: { Authorization: x } }`],
      ['{ headers: { Accept: `${options.kind}` } }', `const options = { kind: x, password: y }`],
      // Every request has it, whichever function makes it.
      [`{}`, `axios.defaults.headers.common['x-api-key'] = CODE`]
    ]
    for (const [init, shared] of own) {
      expect(keyed(`${calls(init)}\n${shared}`), shared).toHaveLength(1)
    }
    const others = [
      [
        `options`,
        `import { base as options } from './f1.js'`,
        `export const base = { headers: { Authorization: x } }`
      ],
      [`http.options`, `import http from './f1'`, `export default { options: { password: 'x' } }`],
      [
        `http.options`,
        `import * as http from './f1.js'`,
        `export const options = { password: 'x' }`
      ],
      [
        `options`,
        `import { options } from '@/f1'`,
        `const base = { password: 'x' }\nexport { base as options }`
      ],
      [
        `{}`,
        `const { options } = require('./f1')\nconst x = options`,
        `const options = { password: 'x' }`
      ],
      // Passed on by a module in between.
      [
        `options`,
        `import { options } from './f1.js'`,
        `export * from './f2.js'`,
        `export const options = { password: 'x' }`
      ],
      [
        `auth`,
        `import { auth } from './f1.js'`,
        `export { default as auth } from './f2.js'`,
        `export default { password: 'x' }`
      ],
      // In code that isn't here to read.
      [`{ headers: settings }`, `import settings from './settings.json'`],
      [`{ headers: await authHeaders() }`, `import { authHeaders } from '@contoso/http'`]
    ]
    for (const [init, imported, ...files] of others) {
      const used = imported.includes('require') ? 'x' : init
      expect(keyed(`${imported}\n${calls(used)}`, ...files), imported).toHaveLength(1)
    }
    // After a pattern with a quote in it, which starts no string.
    const pattern = 'const strip = (text) => text.replace(/`/g, String.raw`"`)'
    expect(
      keyed(`${pattern}\nconst headers = { Authorization: x }\n${calls('{ headers }')}`)
    ).toHaveLength(1)
    // By the names keys go by, and one that's written into the code.
    for (const sent of [
      'subscriptionKey: x',
      `'Ocp-Apim-Subscription-Key': x`,
      'client_id: x',
      'pwd: x',
      `headers: { 'key': x }`,
      `params: { q, key: VALUE }`,
      `body: new URLSearchParams({ key: x })`,
      `x: url.searchParams.set('key', x)`,
      `key: 'k3yValue9a8b7c6d'`
    ]) {
      expect(keyed(calls(`{ ${sent} }`)), sent).toHaveLength(1)
    }
    // In JSON that's written by hand, a form, or what's added to an address, whatever their words.
    for (const sent of [
      'body: `client_secret=${a}&grant_type=${b}&scope=${c}&audience=${d}`',
      `body: \`{ "model": "small", "apiKey": "\${x}", "q": "Where is it?" }\``,
      `body: '[{ "user": "a b c d", "password": "x" }]'`
    ]) {
      expect(keyed(calls(`{ ${sent} }`)), sent).toHaveLength(1)
    }
    const odata = `const BASE = '${METEO}'\nudf.func('getOrders', async (day) => fetch(\`\${BASE}/orders?$filter=day eq \${day} and total gt 1&code=1\`), [])`
    expect(keyed(odata)).toHaveLength(1)
    // In the address, by name or as a part of its path.
    for (const address of [
      '?wskey=1',
      '?appkey=1',
      '?q=a&sig=b',
      '/T04XX/x8Fk2mQ9vLp3Rt7Wz1Yb',
      '/${KEY}/today'
    ]) {
      const code = `udf.func('getWeather', async () => fetch(\`${METEO}${address}\`), [])\nconst KEY = env.KEY`
      expect(keyed(code), address).toHaveLength(1)
    }
  })

  it('doesn’t take what isn’t sent for a key', () => {
    const weather = (code: string): string =>
      `udf.func('getWeather', async (ctx) => {\n  ${code}\n  return fetch('${METEO}')\n}, [])`
    for (const code of [
      'const dayKey = toDay(date); cache[cacheKey] = groups[monthKey]',
      `const columns = [{ key: 'temperature', label: 'Temperature' }, { key: 'temperature_2m_max' }]`,
      `return days.map((day) => ({ key: day, value: 1 }))`,
      `const key = periodKey(day); rows[row.station_key] = tasks.get(taskKey)`,
      `const metricKey = 'precipitation_sum_24h'; const LOCK = locks.SYNC_LOCK_KEY`,
      `const pick = (key: string) => all[key]`,
      `const countries = ['Turkey', 'Monaco']`,
      `const PROMPT = \`You write reports.\nNever show the \${name} token or a password.\nBe brief.\``,
      `const next = page.nextPageToken; const max_tokens = 200`,
      `const isWeb = /^https?:\\/\\//.test(url); const quoted = /['"]/.test(url)`,
      `const ID = '9d405da3-3d11-481a-9022-0a1b2c3d4e5f'; load('${METEO}/items/9d405da3-3d11-481a-9022-0a1b2c3d4e5f')`,
      `load('${METEO}/0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c/cities.csv')`,
      'await ctx.Tokens.Sql'
    ]) {
      expect(keyed(weather(code)), code).toEqual([])
    }
    // A helper it doesn't use, a type, and what a package gives that isn't a setting.
    expect(
      keyed(
        weather(''),
        `export const http = (url) => fetch(url, { headers: { Authorization: x } })`
      )
    ).toEqual([])
    expect(
      keyed(
        `import type { Options } from './f1.js'\nimport { z } from 'zod'\nimport { RequestOptions } from 'http'\n${weather('const o: Options = z.any() as RequestOptions')}`,
        `export interface Options {\n  apiKey: string\n}`
      )
    ).toEqual([])
  })

  it('says there may be one when it can’t tell who calls an address', () => {
    expect(keyed(`const UNUSED = '${METEO}'`, receipt)).toEqual([
      'api.open-meteo.com',
      'api.mindee.net'
    ])
    expect(keyed(`const UNUSED = '${METEO}'`)).toEqual([])
  })

  it('reads a big app’s functions in no time', () => {
    const body = Array.from(
      { length: 60 },
      (_, n) => `  const value${n} = await load(row${n}, "a ${n}")`
    )
    const file = (n: number): string => `import { helper${n + 1} } from './f${n + 1}.js'
const url = '${METEO}/${n}'
export async function helper${n}(row) {
${body.join('\n')}
  return helper${n + 1}(url)
}
udf.func('fn${n}', async (ctx) => helper${n}(ctx), [])`
    const started = performance.now()
    expect(keyed(...Array.from({ length: 200 }, (_, n) => file(n)))).toEqual([])
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

describe('looksLikeKey', () => {
  it('tells a key from a column’s name', () => {
    expect(looksLikeKey('key', 'temperature_2m_max')).toBe(false)
    expect(looksLikeKey('key', 'k3yValue9a8b7c6d')).toBe(true)
    expect(looksLikeKey('apiKey', 'temperature_2m_max')).toBe(true)
  })
})

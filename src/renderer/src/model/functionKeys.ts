/**
 * Whether the functions send a key to the web APIs they call. Blueprint tells
 * people which APIs are reached with a key and which are open to everyone, so
 * this goes by all the code a function runs: its handler, and the constants and
 * helpers it uses, in any file. Where it can't tell, it says there's a key: better
 * one that isn't there than one that's overlooked.
 */

export const AUDIENCE_RE = /\b(?:AudienceType|ctx\s*\.\s*Tokens)\s*\.\s*([A-Za-z]+)\b/g
export const HOST_RE = /\bhttps?:\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)+)/gi
/** `NAME = 'value'`, `NAME: string = "value"` or `name: 'value'`. */
export const STRING_ASSIGN_RE =
  /\b([A-Za-z_$][\w$]*)\s*(?::\s*string\s*)?[=:]\s*(['"`])([^'"`\s]{16,})\2/g

const KEY_NAME = /(key|secret|token|passw(or)?d|pwd)$/i
const NOT_A_KEY_NAME = /(url|uri|endpoint|host|name|header|id|path|type|kind)$/i
const PLACEHOLDER = /(example|dummy|fake|placeholder|sample|xxxx|your[_-]|<|\$\{)/i
/** What a key that lets someone in is called. Most others say what some data is kept under: `periodKey`. */
const CREDENTIAL_KEY =
  /(?:api|access|account|admin|app|authn?|client|consumer|delegation|developer|encryption|functions?|host|licen[cs]e|master|private|public|publishable|sas|service|shared|signing|site|sub(?:scription)?)[-_]?key\b/i

/** Whether a value is made of words, such as `temperature_2m_max`. */
const isWords = (value: string): boolean =>
  value.split(/[-_. ]/).every((part) => part.length < 5 || !/\d/.test(part) || !/[a-z]/i.test(part))

/** Whether a string constant looks like a real key rather than a label or a URL. */
export function looksLikeKey(name: string, value: string): boolean {
  if (!KEY_NAME.test(name) || NOT_A_KEY_NAME.test(name)) return false
  if (value.includes('://') || PLACEHOLDER.test(value)) return false
  // `key: 'temperature_2m_max'`.
  if (/key$/i.test(name) && !/_KEY$/.test(name) && !CREDENTIAL_KEY.test(name) && isWords(value)) {
    return false
  }
  return /\d/.test(value) && /[A-Za-z]/.test(value)
}

/* ------------------------------ a key's signs ------------------------------ */

/** Code that sends a key, token or password of its own, by what it calls it. */
const SIGNS: RegExp[] = [
  /authorization|bearer|token|secret|passw|pwd|credential|cookie|signature|hmac|jwt|oauth|api[-_]?key|x-(?:api|auth)/i,
  /\benv\b|\b(?:app|client)_?id\b|[?&](?:\w*key|code|sig|auth)=/i,
  CREDENTIAL_KEY,
  // `MINDEE_KEY`, and a header such as `x-functions-key`.
  /[A-Z\d]_KEY\b|['"`][\w-]*-[Kk]ey['"`:]/,
  // Just `key` is one among a request's headers or parameters.
  /(?:\b(?:headers|params|query)['"]?\s*[:=]|\b(?:Headers|URLSearchParams)\s*\()\s*\{[^{}]*\bkey['"]?\s*[:,}]/i,
  /\.\s*(?:set|append)\s*\(\s*['"`]key['"`]/i
]
/** Tokens that say where a list goes on, or how much a model reads: `nextPageToken`, `max_tokens`. */
const COUNTING_TOKEN_RE =
  /\b\w*(?:page|continuation|skip|next|delta|sync|max|total|input|output|prompt|completion)_?tokens?\b/gi
/** Constants and headers that only say what something is kept or grouped under: `CACHE_KEY`. */
const NAMING_KEY_RE =
  /\b[\w-]{0,60}(?:cache|sort|primary|foreign|partition|row|group|storage|lock|lookup|unique|record|column|field|date|data|idempotency)[-_]key\b/gi

/** Whether an address has a secret in its path, as a webhook's does. A commit's id isn't one. */
const hidesKey = (address: string): boolean =>
  address
    .split(/[?#]/)[0]
    .split('/')
    .slice(3)
    .some((part) =>
      part.split(/[-_.]/).some((p) => p.length > 19 && !isWords(p) && !/^[\da-f]{40}$/i.test(p))
    )

function sendsKey(said: string): boolean {
  // A token for one of Rayfin's audiences is the app's, and goes to that audience.
  const own = said
    .replace(AUDIENCE_RE, '')
    .replace(NAMING_KEY_RE, '')
    .replace(COUNTING_TOKEN_RE, '')
  return (
    SIGNS.some((sign) => sign.test(own)) ||
    [...own.matchAll(STRING_ASSIGN_RE)].some((m) => looksLikeKey(m[1], m[3])) ||
    [...own.matchAll(/\bhttps?:\/\/[^\s'"`<>]+/gi)].some((m) => hidesKey(m[0]))
  )
}

/* ------------------------------ reading a file ------------------------------ */

/** A file of the functions' code, without its comments, as {@link readStrings} reads it. */
export interface FunctionCode {
  path: string
  code: string
  said: string
  /** Where each `udf.func(…)` starts and ends. */
  handlers: Span[]
}

interface Span {
  start: number
  end: number
}

/** `text` with spaces where `spans` are, so that everything else stays in its place. */
function without(text: string, spans: Span[]): string {
  let out = ''
  let at = 0
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start)) {
    out += text.slice(at, start) + ' '.repeat(end - start)
    at = end
  }
  return out + text.slice(at)
}

/** Text that's sent as it is, however many words it has: an address, what goes on from one that's kept (`${BASE}/orders?$filter=total gt 1`), or JSON. */
const SENT_RE = /^(?:https?:\/\/|x?[/?&]|[[{]\s*\\?["'{[])/i

/** The parts of a sentence around the addresses it quotes, as SQL that loads a file does. */
function sentence(src: string, { start, end }: Span): Span[] {
  const parts: Span[] = []
  let at = start
  for (const m of src.slice(start, end).matchAll(/(['"])https?:\/\/[^'"\s]+\1/g)) {
    parts.push({ start: at, end: start + m.index })
    at = start + m.index + m[0].length
  }
  return [...parts, { start: at, end }]
}

/**
 * Some code without what its strings and patterns say (`code`), and without what they
 * say to people (`said`): a sentence about a token sends none, and one with an address
 * calls none. What a template puts in between (`${…}`) is code.
 */
export function readStrings(src: string): { code: string; said: string } {
  const quoted: Span[] = []
  const prose: Span[] = []
  let i = 0
  const string = (nested: number): void => {
    const quote = src[i]
    const parts: Span[] = []
    let start = ++i
    while (i < src.length && src[i] !== quote && (quote === '`' || src[i] !== '\n')) {
      if (src[i] === '\\') i += 2
      else if (quote === '`' && src.startsWith('${', i) && nested < 50) {
        parts.push({ start, end: i })
        i += 2
        code(nested + 1)
        start = ++i
      } else i++
    }
    i = Math.min(i, src.length)
    parts.push({ start: Math.min(start, i), end: i })
    quoted.push(...parts)
    // What a template puts in is a word, or a part of one.
    const text = parts
      .map((part) => src.slice(part.start, part.end))
      .join('x')
      .trim()
    if (text.split(/\s+/, 4).length > 3 && !SENT_RE.test(text))
      prose.push(...parts.flatMap((part) => sentence(src, part)))
    i++
  }
  /** Some code, to the end or to the bracket that closes the template's. */
  const code = (nested: number): void => {
    let depth = 0
    let before = ''
    while (i < src.length) {
      const c = src[i]
      if (c === '"' || c === "'" || c === '`') string(nested)
      else if (c === '/' && (!before || /[(,=:[!&|?{};+\-*%~^<>]/.test(before)) && pattern()) {
        // A pattern has ended; what follows it divides.
      } else {
        if (c === '{') depth++
        if (c === '}' && nested && depth-- === 0) return
        i++
      }
      if (c.trim()) before = c
    }
  }
  /** Go past the pattern that starts here, if one does. */
  const pattern = (): boolean => {
    const end = /^\/(?:[^\\/[\n]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\//.exec(src.slice(i, i + 1000))
    if (!end) return false
    quoted.push({ start: i + 1, end: i + end[0].length - 1 })
    prose.push({ start: i + 1, end: i + end[0].length - 1 })
    i += end[0].length
    return true
  }
  code(0)
  return { code: without(src, quoted), said: without(src, prose) }
}

/** What some code is called: here, or where another module has it from. */
interface Ref {
  /** The module it's from; this one when there's none. */
  from?: string
  /** `*` for all of the module. */
  name: string
}

/** Some code: a handler, or a statement outside them. */
interface Piece {
  module: Module
  /** What a statement declares. Without a name, it runs whichever function is called. */
  names: string[]
  code: string
  said: string
  key: boolean
  /** The code it uses, once it's been looked up. */
  uses?: Piece[]
}

interface Module {
  path: string
  handlers: Piece[]
  pieces: Piece[]
  declares: Map<string, Piece[]>
  /** What it gets from other modules, by what it calls it. */
  imports: Map<string, Ref>
  /** What it calls differently for others, or passes on. */
  exports: Map<string, Ref>
  /** The modules it passes on whole. */
  passesOn: string[]
}

const newModule = (path: string): Module => ({
  path,
  handlers: [],
  pieces: [],
  declares: new Map(),
  imports: new Map(),
  exports: new Map(),
  passesOn: []
})

const NAME = '[A-Za-z_$][\\w$]*'
const NAME_RE = new RegExp(NAME, 'g')
const TYPE_RE =
  /^(?:(?:export\s+)?(?:declare\b|(?:type|interface)\s+[\w$]|type\s*\{)|import\s+type\b)/
const IMPORT_RE = /^import\s+([^'"]+?)\s*from\s*['"]([^'"]+)['"]/
const EXPORT_RE = /^export\s*(?:\*(?:\s*as\s+([\w$]+))?|\{([^}]*)\})\s*(?:from\s*['"]([^'"]+)['"])?/
const DECLARED_RE = new RegExp(
  `^(?:export\\s+)?(?:default\\s+)?(?:async\\s+|abstract\\s+)?(?:const\\s+enum|const|let|var|function\\s*\\*?|class|enum|namespace)\\s+(${NAME})`
)
const UNPACKED_RE = /^(?:export\s+)?(?:const|let|var)\s*([{[][^=]*)=/
/** Every name in a statement that's given a value: `const a = 1, b = 2`. */
const GIVEN_RE = new RegExp(`(${NAME})\\s*(?::[^=,]*)?=(?![=>])`, 'g')

/** What's outside all brackets. */
function outermost(code: string): string {
  let depth = 0
  let out = ''
  for (const c of code) {
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1)
    else if (!depth) out += c
  }
  return out
}

/** Where a module's statements are. */
function statements(code: string): Span[] {
  const found: Span[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < code.length; i++) {
    const c = code[i]
    if ('([{'.includes(c)) depth++
    else if (')]}'.includes(c)) depth = Math.max(0, depth - 1)
    // A line that goes on with a statement is indented, or closes or joins something.
    else if (!depth && (c === ';' || (c === '\n' && /[^\s)\]}`;,.]/.test(code[i + 1] ?? '')))) {
      found.push({ start, end: i })
      start = i + 1
    }
  }
  return [...found, { start, end: code.length }]
}

/** The names in `{ a, b as c }`, each with what it's called there. */
const listed = (list: string): [string, string][] =>
  list.split(',').flatMap((entry): [string, string][] => {
    const [name, as] = entry.trim().split(/\s+as\s+/)
    return name && !/^type\s/.test(name) ? [[name, as ?? name]] : []
  })

function readModule({ path, code: allCode, said, handlers }: FunctionCode): Module {
  const module = newModule(path)
  const piece = ({ start, end }: Span, names: string[]): Piece => ({
    module,
    names,
    code: allCode.slice(start, end),
    said: said.slice(start, end),
    key: sendsKey(said.slice(start, end))
  })
  module.handlers = handlers.map((span) => piece(span, []))
  // The rest, with nothing where the handlers are.
  allCode = without(allCode, handlers)
  said = without(said, handlers)
  for (const { start: from, end } of statements(allCode)) {
    const start = end - allCode.slice(from, end).trimStart().length
    const text = said.slice(start, end)
    // Types send nothing.
    if (start === end || TYPE_RE.test(text)) continue
    const imported = IMPORT_RE.exec(text)
    if (imported) {
      const [, what, source] = imported
      const own = /^[\w$]+/.exec(what)?.[0]
      const whole = /\*\s*as\s+([\w$]+)/.exec(what)?.[1]
      if (own) module.imports.set(own, { from: source, name: 'default' })
      if (whole) module.imports.set(whole, { from: source, name: '*' })
      for (const [name, as] of listed(/\{([^}]*)\}/.exec(what)?.[1] ?? '')) {
        module.imports.set(as, { from: source, name })
      }
      continue
    }
    const passed = EXPORT_RE.exec(text)
    if (passed) {
      const [, whole, list, source] = passed
      if (whole) module.exports.set(whole, { from: source, name: '*' })
      else if (list === undefined && source) module.passesOn.push(source)
      for (const [name, as] of listed(list ?? '')) module.exports.set(as, { from: source, name })
      continue
    }
    const code = allCode.slice(start, end)
    const unpacked = UNPACKED_RE.exec(code)?.[1].match(NAME_RE) ?? []
    const declared = DECLARED_RE.exec(code)?.[1]
    const values = outermost(code).replace(/\b(?:const|let|var)\b/, '')
    const given = declared || unpacked.length ? [...values.matchAll(GIVEN_RE)].map((m) => m[1]) : []
    const names = new Set([
      ...(/^export\s+default\b/.test(code) ? ['default'] : []),
      ...(declared ? [declared] : []),
      ...unpacked,
      ...given
    ])
    const found = piece({ start, end }, [...names])
    module.pieces.push(found)
    for (const name of names)
      module.declares.set(name, [...(module.declares.get(name) ?? []), found])
  }
  return module
}

/* ------------------------------ following it ------------------------------ */

/** The names some code uses, but a property's own: neither in `{ headers: x }` nor in `x.headers`. */
function namesIn(code: string): Set<string> {
  const used = code
    .replace(/([{,]\s*)[A-Za-z_$][\w$]*(?=\s*\??\s*:)/g, '$1')
    .replace(/(?<!\.)\.\s*#?[A-Za-z_$][\w$]*/g, '')
  return new Set(used.match(NAME_RE))
}

const plainPath = (path: string): string =>
  path.replace(/\.[cm]?[jt]sx?$/, '').replace(/\/index$/, '')

/** The module that `from` is to the one at `path`, when it's among the functions'. */
function moduleAt(modules: Map<string, Module>, from: string, path: string): Module | undefined {
  if (from.startsWith('.')) {
    const folder = path.split('/').slice(0, -1)
    for (const step of from.split('/')) {
      if (step === '..') folder.pop()
      else if (step !== '.') folder.push(step)
    }
    return modules.get(plainPath(folder.join('/')))
  }
  // `@/lib/http`, as the project's settings may name its own folders.
  const own = /^(?:[@~#]\/|#|src\/)(.+)$/.exec(from)?.[1]
  const end = own && `/${plainPath(own)}`
  return end ? [...modules.values()].find((m) => `/${plainPath(m.path)}`.endsWith(end)) : undefined
}

/** Whether what a package or a file of settings gives can have a key in it, by its name. A type can't. */
const mayHoldKey = (name: string): boolean =>
  /auth|cred|header|config|setting|option|secret|token|key/i.test(name) && !/^[A-Z][a-z]/.test(name)

/** The web addresses the functions send a key to, or may. */
export function keyedHosts(files: FunctionCode[]): Set<string> {
  const all = files.map(readModule)
  const modules = new Map(all.map((module) => [plainPath(module.path), module]))
  /** Code that isn't here to read, which can have a key. */
  const elsewhere: Piece = {
    module: newModule(''),
    names: [],
    code: '',
    said: '',
    key: true,
    uses: []
  }
  /** The code that `name` stands for in a module. */
  const behind = (module: Module, name: string, seen: Set<string>): Piece[] => {
    const own = module.declares.get(name)
    if (own) return own
    const imported = module.imports.get(name)
    return imported ? given(imported, module, seen, [name]) : []
  }
  const given = (ref: Ref, by: Module, seen: Set<string>, called: string[] = []): Piece[] => {
    if (ref.from === undefined) return behind(by, ref.name, seen)
    const module = moduleAt(modules, ref.from, by.path)
    if (!module) return [ref.name, ...called].some(mayHoldKey) ? [elsewhere] : []
    const step = `${module.path} ${ref.name}`
    if (seen.has(step)) return []
    seen.add(step)
    const passedOn = (): Piece[] =>
      module.passesOn.flatMap((from) => given({ from, name: ref.name }, module, seen))
    if (ref.name === '*') return [...module.pieces, ...passedOn()]
    const exported = module.exports.get(ref.name)
    if (exported) return given(exported, module, seen)
    const own = behind(module, ref.name, seen)
    return own.length ? own : passedOn()
  }
  const uses = (piece: Piece): Piece[] => {
    if (!piece.uses) {
      const found = new Set<Piece>()
      for (const name of namesIn(piece.code)) {
        for (const used of behind(piece.module, name, new Set())) found.add(used)
      }
      for (const [, from] of piece.said.matchAll(
        /\b(?:require|import)\s*\(\s*['"`]([^'"`]+)['"`]/g
      )) {
        const brought = given({ from, name: '*' }, piece.module, new Set(), piece.names)
        for (const used of brought) found.add(used)
      }
      piece.uses = [...found]
    }
    return piece.uses
  }
  /** Some code with all the code it uses, itself or through other code. */
  const whole = (start: Piece[]): Set<Piece> => {
    const reached = new Set(start)
    for (const piece of reached) for (const used of uses(piece)) reached.add(used)
    return reached
  }
  const hostsIn = (text: string): string[] =>
    [...text.matchAll(HOST_RE)].map((m) => m[1].toLowerCase())

  // What has no name runs whichever function is called.
  const always = whole(all.flatMap((m) => m.pieces.filter((piece) => !piece.names.length)))
  const hosts = new Map<Piece, string[]>()
  /** For each address, whether a function that's known to call it sends a key. */
  const called = new Map<string, boolean>()
  for (const handler of all.flatMap((m) => m.handlers)) {
    const run = new Set([...whole([handler]), ...always])
    const key = [...run].some((piece) => piece.key)
    for (const piece of run) {
      const found = hosts.get(piece) ?? hostsIn(piece.said)
      hosts.set(piece, found)
      for (const host of found) called.set(host, key || called.get(host) === true)
    }
  }
  // When no function is known to call it, any of the code may.
  const any = all.some((m) => [...m.handlers, ...m.pieces].some((piece) => piece.key))
  return new Set(
    files.flatMap((file) => hostsIn(file.said)).filter((host) => called.get(host) ?? any)
  )
}

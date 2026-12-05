import fs from 'node:fs'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import os from 'node:os'

/**
 * dsh-bg-video — a looping video layer plus a pixel-font face for the DSH web client.
 *
 * Two row kinds come out of `webserver/index-inject`: a <style> in head (canvas,
 * translucent surfaces, @font-face) and a small body script that mounts the
 * <video>. The clip and the font files are served by routes owned by this plugin,
 * so they never collide with the authenticated SPA routes.
 *
 * The clip can come from a plain file or from a Wallpaper Engine library: a
 * `video`-type wallpaper is used as-is when it is small enough, otherwise it is
 * transcoded once into `cache/<id>.mp4` in the background and swapped in by the
 * client's retry loop.
 */

const HOME = process.env.DSH_PROFILE_DIR || path.join(os.homedir(), '.dsh', 'profiles', 'desktop')
// Data lives outside the package so a reinstall cannot wipe the transcoded
// clips or the font files.
const DATA = path.join(HOME, 'wallpaper-engine-data')
const CONFIG_PATH = path.join(HOME, 'wallpaper-engine.json')


/* ------------------------------------------------------------------ */
/* Steam / Wallpaper Engine discovery                                  */
/* ------------------------------------------------------------------ */

function existingDirs(list) {
  return list.filter((dir) => {
    try { return fs.statSync(dir).isDirectory() } catch { return false }
  })
}

/** Steam remembers its install folder in the registry; that is the only reliable hint. */
function steamFromRegistry() {
  if (process.platform !== 'win32') return []
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { encoding: 'utf8' })
    const match = /SteamPath\s+REG_SZ\s+(.+)/.exec(out)
    return match ? [match[1].trim().replace(/\//g, '\\')] : []
  } catch {
    return []
  }
}

function steamLibraries() {
  const libraries = new Set()
  const roots = [...steamFromRegistry(), process.env.STEAM_PATH, 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'].filter(Boolean)
  for (const root of roots) {
    libraries.add(root)
    try {
      const vdf = fs.readFileSync(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8')
      for (const match of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libraries.add(match[1].replace(/\\\\/g, '\\'))
    } catch { /* no library file */ }
  }
  return [...libraries]
}

/** Every workshop 431960 folder and every Wallpaper Engine projects folder. */
function discoverWallpaperRoots() {
  const seen = new Set()
  const roots = []
  for (const library of steamLibraries()) {
    for (const dir of [
      path.join(library, 'steamapps', 'workshop', 'content', '431960'),
      path.join(library, 'steamapps', 'common', 'wallpaper_engine', 'projects')
    ]) {
      const key = process.platform === 'win32' ? dir.toLowerCase() : dir
      if (seen.has(key)) continue
      seen.add(key)
      roots.push(dir)
    }
  }
  return existingDirs(roots)
}

/** ffmpeg is optional: without it only wallpapers under maxSourceMB play. */
function findFfmpeg() {
  if (process.env.FFMPEG_PATH) return process.env.FFMPEG_PATH
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue
    for (const name of ['ffmpeg.exe', 'ffmpeg']) {
      const candidate = path.join(dir, name)
      try { if (fs.statSync(candidate).isFile()) return candidate } catch { /* keep looking */ }
    }
  }
  return ''
}

const DEFAULTS = {
  enabled: true,
  source: 'wallpaper-engine', // 'file' | 'wallpaper-engine'
  video: path.join(DATA, 'media', 'mem.mp4'),
  route: '/dsh-bg-video',

  // Wallpaper Engine selection
  wallpaperRoots: discoverWallpaperRoots(),
  wallpaperId: '',
  wallpaperIds: [], // when set, only these workshop ids are eligible
  wallpaperMatch: '',
  pick: 'newest', // 'id' | 'newest' | 'random'
  webWallpaperId: '', // a Wallpaper Engine web wallpaper rendered in an iframe
  imageWallpaperId: '', // a scene wallpaper shown as its static preview
  hiddenWallpapers: [], // ids the picker keeps out of the list
  sceneEnabled: false, // scene wallpapers only have a tiny preview; off by default
  maxSourceMB: 40,
  ffmpegPath: findFfmpeg(),
  transcode: { width: 1440, height: 810, fps: 30, seconds: 20, startAt: 8, crf: 31 },

  // Look
  scrimTop: 0.3,
  scrimBottom: 0.55,
  panel: 0.45,
  sidebar: 0.35,
  saturate: 1.08,
  brightness: 0.92,
  objectPosition: '50% 50%',
  imageFit: 'contain', // 'contain' keeps a square scene preview whole; 'cover' fills
  imageScale: 0.88, // how much of the frame the sharp preview occupies (0.5–1)

  // Pixel font face
  font: {
    enabled: true,
    family: 'DSH Pixel',
    size: 12,
    dir: path.join(DATA, 'fonts'),
    route: '/dsh-bg-font'
  },

  // Boot animation ("HARNESS OS" style splash before the shell paints)
  boot: {
    enabled: true,
    seconds: 3.4,
    accent: '#e8871e',
    rev: '0.2.1',
    sessionId: '0087',
    oncePerSession: false
  }
}

function loadConfig() {
  let user = {}
  try {
    // Notepad and PowerShell both like to prepend a BOM; JSON.parse chokes on it.
    user = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    /* missing or malformed: defaults only */
  }
  const merged = { ...DEFAULTS, ...(user && typeof user === 'object' ? user : {}) }
  merged.transcode = { ...DEFAULTS.transcode, ...(user && user.transcode) }
  merged.font = { ...DEFAULTS.font, ...(user && user.font) }
  merged.boot = { ...DEFAULTS.boot, ...(user && user.boot) }
  merged.wallpaperRoots =
    Array.isArray(merged.wallpaperRoots) && merged.wallpaperRoots.length > 0 ? merged.wallpaperRoots : DEFAULTS.wallpaperRoots
  if (!merged.font.dir) merged.font.dir = DEFAULTS.font.dir
  if (!merged.font.route) merged.font.route = DEFAULTS.font.route
  return merged
}

/* ------------------------------------------------------------------ */
/* Wallpaper Engine library                                            */
/* ------------------------------------------------------------------ */

function readProject(dir) {
  let raw
  try {
    raw = fs.readFileSync(path.join(dir, 'project.json'), 'utf8')
  } catch {
    return null
  }
  let json
  try {
    json = JSON.parse(raw)
  } catch {
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    try {
      json = JSON.parse(raw.slice(start, end + 1))
    } catch {
      return null
    }
  }
  const file = typeof json.file === 'string' ? json.file : ''
  const abs = file ? path.join(dir, file) : ''
  let stat = null
  try {
    stat = abs ? fs.statSync(abs) : null
  } catch {
    stat = null
  }
  // Packed scenes point at scene.json that is not on disk (the payload lives in
  // scene.pkg), so a missing entry file must not drop the wallpaper from the
  // library — only video playback needs a real file.
  let pkgBytes = 0
  if (!stat) {
    try {
      pkgBytes = fs.statSync(path.join(dir, 'scene.pkg')).size
    } catch {
      pkgBytes = 0
    }
  }
  return {
    id: path.basename(dir),
    title: json.title || '',
    type: String(json.type || '').toLowerCase(),
    file: abs,
    fileExists: Boolean(stat),
    bytes: stat ? stat.size : pkgBytes,
    mtime: stat ? stat.mtimeMs : 0
  }
}

function scanLibrary(config) {
  const items = []
  for (const root of config.wallpaperRoots) {
    let names = []
    try {
      names = fs.readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      const dir = path.join(root, name)
      try {
        if (!fs.statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const item = readProject(dir)
      if (item && item.type === 'video' && item.fileExists) items.push(item)
    }
  }
  return items.sort((a, b) => b.mtime - a.mtime)
}

function chooseWallpaper(config) {
  const all = scanLibrary(config)
  if (all.length === 0) return null
  // An explicit id always wins, even outside the random-rotation allowlist:
  // picking a wallpaper from the in-GUI panel must show exactly that one.
  const explicit = config.wallpaperId ? all.find((i) => i.id === String(config.wallpaperId)) : undefined
  if (explicit) return explicit
  const allow = Array.isArray(config.wallpaperIds) ? config.wallpaperIds.map(String) : []
  const items = allow.length > 0 ? all.filter((i) => allow.includes(i.id)) : all
  if (items.length === 0) return null
  const needle = String(config.wallpaperMatch || '').toLowerCase()
  if (needle) {
    const byMatch = items.find((i) => i.title.toLowerCase().includes(needle) || i.file.toLowerCase().includes(needle))
    if (byMatch) return byMatch
  }
  if (config.pick === 'random') return items[Math.floor(Math.random() * items.length)]
  return items[0]
}

/* ------------------------------------------------------------------ */
/* Transcode cache                                                     */
/* ------------------------------------------------------------------ */

const jobs = new Set()

function cachePathFor(item) {
  return path.join(DATA, 'cache', `${item.id}.mp4`)
}

function startTranscode(config, item, target) {
  if (jobs.has(item.id)) return
  jobs.add(item.id)
  const t = config.transcode
  const seconds = Math.max(4, Number(t.seconds) || 20)
  const fade = 1
  const mainLen = seconds - fade
  const scale =
    `scale=${t.width}:${t.height}:force_original_aspect_ratio=increase,crop=${t.width}:${t.height},setsar=1`
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', String(t.startAt ?? 8),
    '-t', String(seconds + 1),
    '-i', item.file,
    '-filter_complex',
    `[0:v]split[a][b];` +
      `[a]trim=0:${mainLen},setpts=PTS-STARTPTS,fps=${t.fps},${scale}[main];` +
      `[b]trim=${mainLen}:${seconds},setpts=PTS-STARTPTS,fps=${t.fps},${scale}[tail];` +
      `[main][tail]xfade=transition=fade:duration=${fade}:offset=${mainLen - fade},format=yuv420p[v]`,
    '-map', '[v]',
    '-an',
    '-c:v', 'libx264',
    '-crf', String(t.crf ?? 31),
    '-preset', 'veryfast',
    '-movflags', '+faststart',
    '-y', target
  ]
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true })
  } catch {
    /* ignore */
  }
  if (!config.ffmpegPath) {
    jobs.delete(item.id)
    try { fs.appendFileSync(path.join(DATA, 'transcode.log'), `[${new Date().toISOString()}] no ffmpeg, cannot transcode ${item.id}\n`) } catch { /* ignore */ }
    return
  }
  const child = spawn(config.ffmpegPath, args, { stdio: 'ignore', windowsHide: true })
  const done = () => jobs.delete(item.id)
  child.on('exit', done)
  child.on('error', done)
}

/* ------------------------------------------------------------------ */
/* Source resolution                                                   */
/* ------------------------------------------------------------------ */

function mimeFor(file) {
  const lower = String(file || '').toLowerCase()
  if (lower.endsWith('.webm')) return 'video/webm'
  if (lower.endsWith('.ogv') || lower.endsWith('.ogg')) return 'video/ogg'
  return 'video/mp4'
}

/** @returns {{file?: string, mime?: string, pending?: string}} */
function resolveSource(config) {
  if (config.source !== 'wallpaper-engine') {
    return { file: config.video, mime: mimeFor(config.video) }
  }
  const item = chooseWallpaper(config)
  if (!item) return { file: config.video, mime: mimeFor(config.video) }
  const small = item.bytes <= Math.max(1, Number(config.maxSourceMB) || 40) * 1048576
  if (small) return { file: item.file, mime: mimeFor(item.file) }
  const target = cachePathFor(item)
  let ready = false
  try {
    ready = fs.statSync(target).size > 1024
  } catch {
    ready = false
  }
  if (!ready) {
    startTranscode(config, item, target)
    return { pending: item.id }
  }
  return { file: target, mime: 'video/mp4' }
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

function serveMedia(req, res) {
  const config = loadConfig()
  const source = resolveSource(config)
  const fail = (code, text) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end(text)
  }
  if (source.pending) return fail(503, `preparing ${source.pending}`)
  if (!source.file) return fail(404, 'no source')
  let stat
  try {
    stat = fs.statSync(source.file)
  } catch {
    return fail(404, 'source not found')
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405)
    res.end()
    return
  }
  const headers = {
    'content-type': source.mime,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store'
  }
  const range = req.headers.range
  const match = typeof range === 'string' ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null
  if (match) {
    const size = stat.size
    let start = match[1] === '' ? 0 : Number(match[1])
    let end = match[2] === '' ? size - 1 : Number(match[2])
    if (!Number.isFinite(start) || start < 0) start = 0
    if (!Number.isFinite(end) || end >= size) end = size - 1
    if (start > end) {
      res.writeHead(416, { 'content-range': `bytes */${size}` })
      res.end()
      return
    }
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(end - start + 1)
    })
    if (req.method === 'HEAD') return res.end()
    fs.createReadStream(source.file, { start, end }).pipe(res)
    return
  }
  res.writeHead(200, { ...headers, 'content-length': String(stat.size) })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(source.file).pipe(res)
}

/** Telemetry sink for the boot overlay: the page reports what actually happened. */
function serveBootLog(req, res) {
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    const event = url.searchParams.get('e') || '?'
    const detail = url.searchParams.get('d') || ''
    const line = `${new Date().toISOString()}  ${event}  ${detail}\n`
    fs.mkdirSync(path.join(DATA), { recursive: true })
    fs.appendFileSync(path.join(DATA, 'boot.log'), line)
  } catch {
    /* logging must never break the page */
  }
  res.writeHead(204, { 'cache-control': 'no-store' })
  res.end()
}

function serveFont(req, res) {  const config = loadConfig()
  const dir = path.resolve(config.font.dir)
  const name = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname).split('/').pop() || ''
  const target = path.resolve(dir, name)
  if (!target.startsWith(dir + path.sep) || !/\.(ttf|otf|woff2?)$/i.test(target) || !name) {
    res.writeHead(404)
    res.end()
    return
  }
  let stat
  try {
    stat = fs.statSync(target)
  } catch {
    res.writeHead(404)
    res.end()
    return
  }
  const lower = target.toLowerCase()
  const type = lower.endsWith('.woff2') ? 'font/woff2' : lower.endsWith('.woff') ? 'font/woff' : lower.endsWith('.otf') ? 'font/otf' : 'font/ttf'
  res.writeHead(200, { 'content-type': type, 'content-length': String(stat.size), 'cache-control': 'max-age=86400' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(target).pipe(res)
}

/* ------------------------------------------------------------------ */
/* Wallpaper picker — in-GUI panel backed by the Wallpaper Engine lib   */
/* ------------------------------------------------------------------ */

function jsonOut(res, obj, code = 200) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

function readUserConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return {}
  }
}

/** Patch only the keys given, keeping every other hand-tuned setting intact. */
function writeUserConfig(patch) {
  const next = { ...readUserConfig(), ...patch }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8')
}

function weInstallDir(config) {
  const p = (config.wallpaperRoots || []).find((r) => /wallpaper_engine[\\/]projects$/i.test(r))
  return p ? path.dirname(p) : ''
}

/** Ids of the wallpapers Wallpaper Engine currently has on its monitors. */
function weCurrentIds(config) {
  const dir = weInstallDir(config)
  if (!dir) return []
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'))
    const userKey = Object.keys(raw).find((k) => k !== '?installdirectory' && raw[k] && raw[k].general)
    const general = userKey ? raw[userKey].general : null
    const selected = (general && general.wallpaperconfig && general.wallpaperconfig.selectedwallpapers) || {}
    const ids = []
    for (const value of Object.values(selected)) {
      const m = /431960[\\/](\d+)/.exec(String((value && value.file) || ''))
      if (m) ids.push(m[1])
    }
    return ids
  } catch {
    return []
  }
}

const THUMB_NAMES = ['preview.jpg', 'preview.jpeg', 'preview.png', 'preview.gif', 'preview.webp']

function thumbForDir(dir) {
  for (const name of THUMB_NAMES) if (fs.existsSync(path.join(dir, name))) return path.join(dir, name)
  return ''
}

function libraryItems(config) {
  const out = []
  const seen = new Set()
  for (const root of config.wallpaperRoots) {
    let names = []
    try {
      names = fs.readdirSync(root)
    } catch {
      continue
    }
    for (const name of names) {
      const dir = path.join(root, name)
      try {
        if (!fs.statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      const item = readProject(dir)
      if (!item || seen.has(item.id)) continue
      // Scene wallpapers can only be shown as their low-resolution preview, so
      // they stay out of the list unless someone opts in explicitly.
      if (item.type === 'scene' && !config.sceneEnabled) continue
      seen.add(item.id)
      out.push({
        id: item.id,
        title: item.title,
        type: item.type, // 'video' | 'scene' | 'web' | ...
        bytes: item.bytes,
        mtime: item.mtime,
        hasThumb: Boolean(thumbForDir(dir))
      })
    }
  }
  return out.sort((a, b) => (a.type === 'video' ? 0 : 1) - (b.type === 'video' ? 0 : 1) || b.mtime - a.mtime)
}

/** Resolve one wallpaper id to its project (any type), for the web/image modes. */
function findItem(config, id) {
  if (!id) return null
  for (const root of config.wallpaperRoots) {
    const dir = path.join(root, String(id))
    if (!fs.existsSync(path.join(dir, 'project.json'))) continue
    const item = readProject(dir)
    if (item) return item
  }
  return null
}

const PROP_LABELS = {
  scale: '人物大小',
  positionx: '水平位置',
  positiony: '垂直位置',
  modelresolution: '模型清晰度',
  targetfps: '帧率上限',
  idleanimation: '待机动画',
  introanimation: '出场动画',
  mouseactions: '鼠标互动',
  voicelines: '语音',
  voicevolume: '语音音量',
  showdialog: '显示对话框',
  dialogx: '对话框 X',
  dialogy: '对话框 Y',
  dialoglanguage: '对话语言',
  headpatting: '摸头互动',
  mousetracking: '视线跟随',
  bgmfile: '背景音乐',
  bgmvolume: '音乐音量',
  schemecolor: '主题色',
  scheme_color: '主题色',
  properties_scheme_color: '主题色',
  bapointer: '指针特效',
  bapersistenttrail: '拖尾特效',
  drawHitboxes: '显示判定框'
}

/** Turn a Wallpaper Engine localization key into something readable. */
function propLabel(raw, fallback) {
  let text = String(raw || fallback || '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) text = String(fallback || '')
  const key = /^ui_[a-z0-9]+_(.+)$/i.exec(text)
  if (key) {
    const tail = key[1]
    const mapped = PROP_LABELS[tail] || PROP_LABELS[tail.toLowerCase()]
    if (mapped) return mapped
    text = tail
  }
  // combo option keys such as modelresolution_2k / dialoglanguage_chinese
  if (/^[a-z0-9]+(_[a-z0-9]+)+$/i.test(text)) text = text.split('_').pop()
  return text.replace(/([a-z])([A-Z])/g, '$1 $2')
}

/** The property sheet a Wallpaper Engine "web" project declares for itself. */
function webProperties(config) {
  const item = findItem(config, config.webWallpaperId)
  if (!item) return { id: '', title: '', props: [] }
  const dir = path.dirname(item.file)
  let project
  try {
    project = JSON.parse(fs.readFileSync(path.join(dir, 'project.json'), 'utf8'))
  } catch {
    return { id: item.id, title: item.title, props: [] }
  }
  const declared = (project.general && project.general.properties) || {}
  const saved = (config.webProps && config.webProps[item.id]) || {}
  const props = []
  for (const [key, def] of Object.entries(declared)) {
    const type = String((def && def.type) || '').toLowerCase()
    if (!['bool', 'slider', 'combo', 'color', 'textinput'].includes(type)) continue
    const value = Object.hasOwn(saved, key) ? saved[key] : def.value
    if (value === undefined || value === null) continue
    const text = propLabel(def.text, key)
    props.push({
      key,
      type,
      text: text || key,
      value,
      min: typeof def.min === 'number' ? def.min : undefined,
      max: typeof def.max === 'number' ? def.max : undefined,
      options: Array.isArray(def.options)
        ? def.options.map((o) => ({ label: propLabel(o.label, String(o.value)), value: o.value }))
        : undefined,
      order: Number(def.order) || 0
    })
  }
  props.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
  return { id: item.id, title: item.title, props }
}

function coercePropValue(type, raw) {
  if (type === 'bool') return raw === 'true' || raw === '1'
  if (type === 'slider') return Number(raw)
  if (type === 'combo') {
    const n = Number(raw)
    return Number.isFinite(n) && String(n) === raw ? n : raw
  }
  return raw
}

function pickerState(config) {
  return {
    enabled: config.enabled,
    source: config.source,
    pick: config.pick,
    wallpaperId: config.wallpaperId,
    webWallpaperId: config.webWallpaperId,
    imageWallpaperId: config.imageWallpaperId,
    hidden: Array.isArray(config.hiddenWallpapers) ? config.hiddenWallpapers : [],
    video: config.video,
    weCurrent: weCurrentIds(config),
    items: libraryItems(config)
  }
}

function servePickerApi(req, res) {
  let action = 'list'
  let params
  try {
    const url = new URL(req.url ?? '/', 'http://x')
    action = url.pathname.replace(/^\/dsh-bg-api\/?/, '') || 'list'
    params = url.searchParams
  } catch {
    return jsonOut(res, { ok: false, error: 'bad request' }, 400)
  }
  const config = loadConfig()

  if (action === 'list') return jsonOut(res, pickerState(config))

  if (action === 'set') {
    const id = params.get('id') || ''
    const kind = params.get('kind') || 'video'
    if (!id) return jsonOut(res, { ok: false, error: 'missing id' }, 400)
    const item = findItem(config, id)
    if (!item) return jsonOut(res, { ok: false, error: '找不到这张壁纸' }, 404)
    if (kind === 'web') {
      writeUserConfig({ enabled: true, source: 'web', webWallpaperId: id })
    } else if (kind === 'scene') {
      writeUserConfig({ enabled: true, source: 'image', imageWallpaperId: id })
    } else {
      writeUserConfig({ enabled: true, source: 'wallpaper-engine', pick: 'id', wallpaperId: id })
    }
    return jsonOut(res, { ok: true, kind })
  }

  if (action === 'random') {
    writeUserConfig({ enabled: true, source: 'wallpaper-engine', pick: 'random', wallpaperId: '' })
    return jsonOut(res, { ok: true })
  }

  if (action === 'follow-we') {
    const ids = weCurrentIds(config)
    if (ids.length === 0) return jsonOut(res, { ok: false, error: '壁纸引擎现在没挂壁纸' }, 400)
    for (const id of ids) {
      const item = findItem(config, id)
      if (!item) continue
      if (item.type === 'video') {
        writeUserConfig({ enabled: true, source: 'wallpaper-engine', pick: 'id', wallpaperId: id })
        return jsonOut(res, { ok: true, id, kind: 'video' })
      }
      if (item.type === 'web') {
        writeUserConfig({ enabled: true, source: 'web', webWallpaperId: id })
        return jsonOut(res, { ok: true, id, kind: 'web' })
      }
      writeUserConfig({ enabled: true, source: 'image', imageWallpaperId: id })
      return jsonOut(res, { ok: true, id, kind: 'scene' })
    }
    return jsonOut(res, { ok: false, error: '壁纸引擎挂的那张不在库里' }, 400)
  }

  if (action === 'custom') {
    const p = params.get('path') || ''
    if (!p) return jsonOut(res, { ok: false, error: '缺路径' }, 400)
    let isFile = false
    try {
      isFile = fs.statSync(p).isFile()
    } catch {
      isFile = false
    }
    if (!isFile) return jsonOut(res, { ok: false, error: '找不到这个文件' }, 400)
    writeUserConfig({ enabled: true, source: 'file', video: p })
    return jsonOut(res, { ok: true })
  }

  if (action === 'hide' || action === 'unhide') {
    const id = params.get('id') || ''
    if (!id) return jsonOut(res, { ok: false, error: 'missing id' }, 400)
    const current = readUserConfig().hiddenWallpapers
    const list = Array.isArray(current) ? current.map(String) : []
    const next = action === 'hide' ? [...new Set([...list, id])] : list.filter((x) => x !== id)
    writeUserConfig({ hiddenWallpapers: next })
    return jsonOut(res, { ok: true, hidden: next })
  }

  if (action === 'props') return jsonOut(res, webProperties(config))

  if (action === 'setprop') {
    const id = params.get('id') || config.webWallpaperId
    const key = params.get('key') || ''
    if (!id || !key) return jsonOut(res, { ok: false, error: '缺参数' }, 400)
    const type = params.get('type') || 'textinput'
    const value = coercePropValue(type, params.get('value') || '')
    const current = readUserConfig()
    const map = { ...(current.webProps && typeof current.webProps === 'object' ? current.webProps : {}) }
    map[id] = { ...(map[id] || {}), [key]: value }
    writeUserConfig({ webProps: map })
    return jsonOut(res, { ok: true, id, key, value })
  }

  if (action === 'toggle') {
    const on = (params.get('on') || '1') !== '0'
    writeUserConfig({ enabled: on })
    return jsonOut(res, { ok: true, enabled: on })
  }

  return jsonOut(res, { ok: false, error: 'unknown action' }, 404)
}

function serveThumb(req, res) {
  const id = decodeURIComponent((req.url ?? '').split('?')[0].split('/').pop() || '')
  const config = loadConfig()
  const item = findItem(config, id)
  if (!item) {
    res.writeHead(404)
    res.end()
    return
  }
  const file = thumbForDir(path.dirname(item.file))
  if (!file) {
    res.writeHead(404)
    res.end()
    return
  }
  const ext = path.extname(file).toLowerCase()
  const type = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=86400' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(file).pipe(res)
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg'
}

/** Static server for a Wallpaper Engine "web" project (iframe background). */
function serveWeb(req, res) {
  const config = loadConfig()
  const item = findItem(config, config.webWallpaperId)
  if (!item) {
    res.writeHead(404)
    res.end()
    return
  }
  const dir = path.resolve(path.dirname(item.file))
  let rel = decodeURIComponent((req.url ?? '').split('?')[0]).replace(/^\/dsh-bg-web\/?/, '')
  if (rel === '') rel = path.basename(item.file) || 'index.html'
  const target = path.resolve(dir, rel)
  if (target !== dir && !target.startsWith(dir + path.sep)) {
    res.writeHead(403)
    res.end()
    return
  }
  let stat
  try {
    stat = fs.statSync(target)
    if (stat.isDirectory()) {
      stat = fs.statSync(path.join(target, 'index.html'))
    }
  } catch {
    res.writeHead(404)
    res.end()
    return
  }
  const file = stat.isDirectory() ? path.join(target, 'index.html') : target
  const type = MIME_BY_EXT[path.extname(file).toLowerCase()] || 'application/octet-stream'
  if (type.startsWith('text/html')) {
    // Wallpaper Engine pages are written for a document at the site root, so
    // rewrite root-absolute asset URLs onto this route and let <base> handle
    // the relative ones.
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      res.writeHead(404)
      res.end()
      return
    }
    text = text.replace(/(\s(?:src|href|poster)\s*=\s*")\/(?!dsh-bg-web\/)/gi, '$1/dsh-bg-web/')
    text = text.replace(/(\s(?:src|href|poster)\s*=\s*')\/(?!dsh-bg-web\/)/gi, "$1/dsh-bg-web/")
    text = text.replace(/<head([^>]*)>/i, '<head$1><base href="/dsh-bg-web/">')
    const buf = Buffer.from(text, 'utf8')
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': String(buf.length) })
    if (req.method === 'HEAD') return res.end()
    res.end(buf)
    return
  }
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(file).pipe(res)
}

/** The static preview image of the currently selected "scene" wallpaper. */
function serveImage(req, res) {
  const config = loadConfig()
  const item = findItem(config, config.imageWallpaperId)
  const file = item ? thumbForDir(path.dirname(item.file)) : ''
  if (!file) {
    res.writeHead(404)
    res.end()
    return
  }
  const ext = path.extname(file).toLowerCase()
  const type = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
  res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store' })
  if (req.method === 'HEAD') return res.end()
  fs.createReadStream(file).pipe(res)
}

/* ------------------------------------------------------------------ */
/* Injection rows                                                      */
/* ------------------------------------------------------------------ */

function fontFiles(config) {
  try {
    return fs.readdirSync(config.font.dir).filter((f) => /\.(ttf|otf|woff2?)$/i.test(f))
  } catch {
    return []
  }
}

function fontCss(config) {
  if (!config.font.enabled) return ''
  const files = fontFiles(config)
  if (files.length === 0) return ''
  const face = files
    .map(
      (f) =>
        `@font-face{font-family:"${config.font.family}";src:url("${config.font.route}/${encodeURIComponent(f)}");font-display:swap;font-weight:100 900;font-style:normal}`
    )
    .join('\n')
  const size = Number(config.font.size) || 0
  const sizeRule = size > 0 ? `--dsh-content-font-size:${size}px !important;--dsh-code-font-size:${size}px !important;` : ''
  return `
${face}
html body {
  ${sizeRule}
  --dsh-font-family-text: "${config.font.family}", system-ui, sans-serif !important;
  --dsh-font-family-code: "${config.font.family}", ui-monospace, monospace !important;
  --dsw-font-family: "${config.font.family}", system-ui, sans-serif !important;
  --ds-font-family-code: "${config.font.family}", ui-monospace, monospace !important;
  font-family: "${config.font.family}", system-ui, sans-serif !important;
  font-synthesis: none;
  -webkit-font-smoothing: none;
  font-variant-ligatures: none;
}
`
}

function bootCss(config) {
  const b = config.boot
  if (!b.enabled) return ''
  const total = Math.max(0.6, Number(b.seconds) || 3.4)
  return `
#dsh-boot {
  position: fixed; inset: 0; z-index: 2147483646; overflow: hidden;
  background: #f5f4f1; color: #17181a;
  display: flex; flex-direction: column; justify-content: space-between;
  padding: clamp(20px, 3vh, 40px) clamp(24px, 3.4vw, 56px) clamp(26px, 3.4vh, 46px);
  box-sizing: border-box;
  font-family: ui-monospace, "Cascadia Mono", Consolas, monospace;
  transition: opacity .34s ease, transform .34s ease;
}
#dsh-boot.dshb-out { opacity: 0; transform: scale(1.012); pointer-events: none; }
#dsh-boot::before {
  content: ""; position: absolute; inset: 0; pointer-events: none; opacity: .5;
  background-image: repeating-linear-gradient(90deg, rgba(0,0,0,.035) 0 1px, transparent 1px 25%);
}
#dsh-boot * { box-sizing: border-box; }
.dshb-head { display: flex; align-items: flex-start; justify-content: space-between; }
.dshb-brand { line-height: 1.12; animation: dshbUp .5s cubic-bezier(.2,.7,.2,1) both; }
.dshb-b1 { font-family: "Microsoft YaHei UI", system-ui, sans-serif; font-weight: 700; font-size: clamp(15px, 1.5vw, 22px); letter-spacing: .07em; }
.dshb-b2 { font-size: 9px; letter-spacing: .24em; opacity: .6; margin: 4px 0; }
.dshb-skip { font-size: 10px; letter-spacing: .22em; opacity: .55; cursor: pointer; padding: 6px 2px; animation: dshbUp .5s .1s both; }
.dshb-skip:hover { opacity: 1; }
.dshb-meta { font-size: 10px; letter-spacing: .18em; opacity: .72; margin-top: 26px; display: flex; gap: 10px; animation: dshbUp .5s .12s both; }
.dshb-clock { color: ${b.accent}; }
.dshb-dashes { display: flex; gap: 3px; margin-top: 11px; animation: dshbUp .5s .16s both; }
.dshb-dashes i { display: block; width: 30px; height: 2px; background: rgba(0,0,0,.17); transition: background .25s linear; }
.dshb-dashes i.on { background: ${b.accent}; }
.dshb-mid { position: relative; flex: 1; display: flex; align-items: center; justify-content: center; }
.dshb-center { display: flex; flex-direction: column; align-items: center; gap: 9px; animation: dshbUp .7s .2s cubic-bezier(.2,.7,.2,1) both; }
.dshb-title { font-family: "Microsoft YaHei UI", system-ui, sans-serif; font-weight: 700; font-size: clamp(24px, 3.1vw, 42px); letter-spacing: .32em; text-indent: .32em; }
.dshb-rule { position: relative; width: clamp(230px, 32vw, 500px); border-top: 1px solid rgba(0,0,0,.26); margin-top: 10px; }
.dshb-rule span { position: absolute; top: -.72em; left: 50%; transform: translateX(-50%); background: #f5f4f1; padding: 0 12px; font-size: 8.5px; letter-spacing: .42em; opacity: .62; white-space: nowrap; }
.dshb-logo { width: clamp(40px, 4.6vw, 62px); height: auto; margin: 16px 0 4px; filter: grayscale(1); opacity: .82; }
.dshb-wordmark { font-size: 8.5px; letter-spacing: .62em; text-indent: .62em; opacity: .6; }
.dshb-dashline { width: 76px; border-top: 1px dashed rgba(0,0,0,.32); margin-top: 8px; }
.dshb-id { position: absolute; right: 0; top: 44%; font-size: 9.5px; letter-spacing: .18em; opacity: .6; }
.dshb-foot { display: flex; align-items: flex-end; justify-content: space-between; gap: 24px; animation: dshbUp .6s .34s both; }
.dshb-fl { display: flex; flex-direction: column; gap: 8px; }
.dshb-eq { display: flex; align-items: flex-end; gap: 3px; height: 15px; }
.dshb-eq i { width: 3px; background: ${b.accent}; opacity: .85; animation: dshbEq 1.1s ease-in-out infinite; }
.dshb-eq i:nth-child(1) { height: 6px; animation-delay: 0s; }
.dshb-eq i:nth-child(2) { height: 12px; animation-delay: .12s; }
.dshb-eq i:nth-child(3) { height: 9px; animation-delay: .24s; }
.dshb-eq i:nth-child(4) { height: 14px; animation-delay: .36s; }
.dshb-eq i:nth-child(5) { height: 7px; animation-delay: .48s; }
.dshb-step { font-size: 10px; letter-spacing: .16em; opacity: .7; }
.dshb-fc { text-align: center; flex: 1; }
.dshb-sub { font-family: "Microsoft YaHei UI", system-ui, sans-serif; font-size: 12.5px; letter-spacing: .06em; opacity: .8; }
.dshb-caps { font-size: 8.5px; letter-spacing: .4em; opacity: .42; margin-top: 5px; }
.dshb-fr { font-size: 9.5px; letter-spacing: .18em; opacity: .6; text-align: right; }
.dshb-progress { position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: rgba(0,0,0,.07); }
.dshb-progress i { display: block; height: 100%; width: 0; background: #17181a; animation: dshbFill ${total}s linear .18s both; }
@keyframes dshbUp { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
@keyframes dshbFill { from { width: 0; } to { width: 100%; } }
@keyframes dshbEq { 0%, 100% { transform: scaleY(1); } 50% { transform: scaleY(.45); } }
@media (prefers-reduced-motion: reduce) {
  #dsh-boot, #dsh-boot * { animation-duration: .01s !important; animation-delay: 0s !important; transition-duration: .01s !important; }
}
`
}

function bootScript(config) {
  const b = config.boot
  if (!b.enabled) return ''
  const total = Math.max(0.6, Number(b.seconds) || 3.4)
  return `
(() => {
  try {
    var KEY = 'dsh-boot-shown';
    if (${b.oncePerSession ? 'true' : 'false'} && sessionStorage.getItem(KEY) === '1') return
    try { sessionStorage.setItem(KEY, '1') } catch (e) {}
    if (document.getElementById('dsh-boot')) return
    function ping(name, data) {
      try {
        fetch('/dsh-bg-boot?e=' + encodeURIComponent(name) + (data ? '&d=' + encodeURIComponent(data) : ''), { cache: 'no-store' })
      } catch (e) {}
    }
    ping('start')
    var reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    var total = __DSHB_TOTAL__;
    if (reduce) total = Math.min(total, 0.6)
    var STEPS = [
      ['REQUEST', '接收访问需求，建立会话通道...'],
      ['VERIFY', '校验访问令牌，确认身份...'],
      ['PROFILE', '加载工作区与人格配置...'],
      ['PLUGINS', '挂载插件与会话上下文...'],
      ['SESSION', '恢复上次会话状态...'],
      ['CHANNEL', '握手完成，通道已建立。']
    ]
    var W = STEPS.length
    var el = document.createElement('div')
    el.id = 'dsh-boot'
    el.setAttribute('aria-hidden', 'true')
    // Belt and braces: even if the injected stylesheet failed to parse or lost
    // a cascade fight, the overlay still paints above everything.
    el.style.position = 'fixed'
    el.style.top = '0'
    el.style.left = '0'
    el.style.right = '0'
    el.style.bottom = '0'
    el.style.zIndex = '2147483646'
    el.style.background = '#f5f4f1'
    el.style.color = '#17181a'
    var bar = '<i id="dshb-bar"></i>'
    var dashes = ''
    for (var d = 0; d < 7; d++) dashes += '<i></i>'
    el.innerHTML = [
      '<div class="dshb-head">',
      '  <div class="dshb-brand">',
      '    <div class="dshb-b1">DEEPSEEK</div>',
      '    <div class="dshb-b2">SYNTHESIZE INTELLIGENCE</div>',
      '    <div class="dshb-b1">HARNESS OS</div>',
      '  </div>',
      '  <div class="dshb-skip" id="dshb-skip">SKIP &#9658;</div>',
      '</div>',
      '<div class="dshb-meta"><span>REV ${b.rev} &#183; WEB PROFILE</span><span class="dshb-clock" id="dshb-clock">--:--:--</span></div>',
      '<div class="dshb-dashes" id="dshb-dashes">' + dashes + '</div>',
      '<div class="dshb-mid">',
      '  <div class="dshb-center">',
      '    <div class="dshb-title">接收访问需求</div>',
      '    <div class="dshb-rule"><span>ACCESS REQUEST RECEIVED</span></div>',
      '    <img class="dshb-logo" src="/favicon.svg" alt="">',
      '    <div class="dshb-wordmark">DEEPSEEK</div>',
      '    <div class="dshb-dashline"></div>',
      '  </div>',
      '  <div class="dshb-id">&#183; ID CONFIRMED : ${b.sessionId}</div>',
      '</div>',
      '<div class="dshb-foot">',
      '  <div class="dshb-fl">',
      '    <div class="dshb-eq"><i></i><i></i><i></i><i></i><i></i></div>',
      '    <div class="dshb-step" id="dshb-step">[ 01 / 0' + W + ' ] REQUEST</div>',
      '  </div>',
      '  <div class="dshb-fc">',
      '    <div class="dshb-sub" id="dshb-sub">' + STEPS[0][1] + '</div>',
      '    <div class="dshb-caps">HANDSHAKE ESTABLISHED</div>',
      '  </div>',
      '  <div class="dshb-fr">POWERED BY DEEPSEEK</div>',
      '</div>',
      '<div class="dshb-progress">' + bar + '</div>'
    ].join('')
    ;(document.body || document.documentElement).insertBefore(el, (document.body || document.documentElement).firstChild)
    var box = el.getBoundingClientRect()
    var anims = 0
    try { anims = document.getAnimations().length } catch (e) {}
    ping('mounted', 'z=' + getComputedStyle(el).zIndex + ' size=' + Math.round(box.width) + 'x' + Math.round(box.height) + ' anims=' + anims + ' body=' + (!!document.body))

    var clock = document.getElementById('dshb-clock')
    var stepEl = document.getElementById('dshb-step')
    var subEl = document.getElementById('dshb-sub')
    var dashEls = document.getElementById('dshb-dashes').children
    function pad(n) { return (n < 10 ? '0' : '') + n }
    function tickClock() {
      var t = new Date()
      clock.textContent = pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds())
    }
    tickClock()
    var clockTimer = setInterval(tickClock, 1000)

    var t0 = Date.now()
    var cur = -1
    var done = false
    var pump = setInterval(function () {
      var p = Math.min(1, (Date.now() - t0) / (total * 1000))
      var idx = Math.min(W - 1, Math.floor(p * W))
      if (idx !== cur) {
        cur = idx
        stepEl.textContent = '[ ' + pad(idx + 1) + ' / ' + pad(W) + ' ] ' + STEPS[idx][0]
        subEl.textContent = STEPS[idx][1]
        for (var i = 0; i < dashEls.length; i++) dashEls[i].className = i <= idx ? 'on' : ''
      }
    }, 90)

    function finish() {
      if (done) return
      done = true
      clearInterval(pump)
      clearInterval(clockTimer)
      ping('finish')
      el.classList.add('dshb-out')
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el) }, 400)
    }
    el.addEventListener('click', finish)
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') finish() })
    setTimeout(finish, total * 1000 + 120)
  } catch (err) {
    try { fetch('/dsh-bg-boot?e=error&d=' + encodeURIComponent(String((err && err.message) || err)), { cache: 'no-store' }) } catch (e) {}
    var b = document.getElementById('dsh-boot')
    if (b && b.parentNode) b.parentNode.removeChild(b)
  }
})()
`.replace('__DSHB_TOTAL__', String(total))
}

function bootExtraCss(config) {
  if (!config.boot.enabled) return ''
  return `
#dsh-boot { cursor: pointer; }
.dshb-progress i { animation: none !important; transition: width .38s cubic-bezier(.2,.7,.2,1); }
.dshb-hint { margin-top: 15px; font-size: 9.5px; letter-spacing: .2em; border: 1px solid rgba(0,0,0,.26); padding: 7px 14px; white-space: nowrap; animation: dshbHint 1.8s ease-in-out infinite; }
.dshb-center.dshb-step-in { animation: dshbStep .42s cubic-bezier(.2,.7,.2,1) both; }
.dshb-clicked { animation: dshbFlash .32s ease-out; }
@keyframes dshbHint { 0%, 100% { opacity: .4; } 50% { opacity: .95; } }
@keyframes dshbStep { from { opacity: 0; transform: translateY(5px); } to { opacity: 1; transform: none; } }
@keyframes dshbFlash { 0% { box-shadow: inset 0 0 0 0 rgba(232,135,30,0); } 35% { box-shadow: inset 0 0 0 2px rgba(232,135,30,.6); } 100% { box-shadow: inset 0 0 0 0 rgba(232,135,30,0); } }
`
}

/** Click-to-confirm boot sequence: each click confirms one handshake step. */
function bootScriptV2(config) {
  const b = config.boot
  if (!b.enabled) return ''
  return `
(() => {
  try {
    var ONCE = ${b.oncePerSession ? 'true' : 'false'}
    var KEY = 'dsh-boot-shown'
    if (ONCE && sessionStorage.getItem(KEY) === '1') return
    try { sessionStorage.setItem(KEY, '1') } catch (e) {}
    if (document.getElementById('dsh-boot')) return
    function ping(name, data) {
      try { fetch('/dsh-bg-boot?e=' + encodeURIComponent(name) + (data ? '&d=' + encodeURIComponent(data) : ''), { cache: 'no-store' }) } catch (e) {}
    }
    ping('v2-start')
    var STEPS = [
      ['接收访问需求', 'ACCESS REQUEST RECEIVED', '等待访问管理员确认...', 'AWAITING CONFIRMATION', 'REQUEST'],
      ['身份已确认', 'IDENTITY VERIFIED', '令牌校验通过，权限已授予。', 'TOKEN ACCEPTED', 'VERIFY'],
      ['工作区已挂载', 'PROFILE MOUNTED', '载入人格、记忆与插件上下文...', 'CONTEXT READY', 'PROFILE'],
      ['会话通道已建立', 'HANDSHAKE ESTABLISHED', '握手完成，可以进来了。', 'CHANNEL OPEN', 'CHANNEL']
    ]
    var W = STEPS.length
    var i = 0
    var done = false
    var idle = null
    var el = document.createElement('div')
    el.id = 'dsh-boot'
    el.setAttribute('aria-hidden', 'true')
    el.style.position = 'fixed'
    el.style.top = '0'
    el.style.left = '0'
    el.style.right = '0'
    el.style.bottom = '0'
    el.style.zIndex = '2147483646'
    el.style.background = '#f5f4f1'
    el.style.color = '#17181a'
    el.style.cursor = 'pointer'
    var dashes = ''
    for (var d = 0; d < 7; d++) dashes += '<i></i>'
    el.innerHTML = [
      '<div class="dshb-head">',
      '  <div class="dshb-brand">',
      '    <div class="dshb-b1">DEEPSEEK</div>',
      '    <div class="dshb-b2">SYNTHESIZE INTELLIGENCE</div>',
      '    <div class="dshb-b1">HARNESS OS</div>',
      '  </div>',
      '  <div class="dshb-skip" id="dshb-skip">SKIP &#9658;</div>',
      '</div>',
      '<div class="dshb-meta"><span>REV ${b.rev} &#183; WEB PROFILE</span><span class="dshb-clock" id="dshb-clock">--:--:--</span></div>',
      '<div class="dshb-dashes" id="dshb-dashes">' + dashes + '</div>',
      '<div class="dshb-mid">',
      '  <div class="dshb-center">',
      '    <div class="dshb-title">&nbsp;</div>',
      '    <div class="dshb-rule"><span>&nbsp;</span></div>',
      '    <img class="dshb-logo" src="/favicon.svg" alt="">',
      '    <div class="dshb-wordmark">DEEPSEEK</div>',
      '    <div class="dshb-dashline"></div>',
      '    <div class="dshb-hint">点击确认 &#9658; CLICK TO CONFIRM</div>',
      '  </div>',
      '  <div class="dshb-id">&#183; ID CONFIRMED : ${b.sessionId}</div>',
      '</div>',
      '<div class="dshb-foot">',
      '  <div class="dshb-fl">',
      '    <div class="dshb-eq"><i></i><i></i><i></i><i></i><i></i></div>',
      '    <div class="dshb-step">[ 01 / 0' + W + ' ] REQUEST</div>',
      '  </div>',
      '  <div class="dshb-fc">',
      '    <div class="dshb-sub">&nbsp;</div>',
      '    <div class="dshb-caps">&nbsp;</div>',
      '  </div>',
      '  <div class="dshb-fr">POWERED BY DEEPSEEK</div>',
      '</div>',
      '<div class="dshb-progress"><i></i></div>'
    ].join('')
    ;(document.body || document.documentElement).insertBefore(el, (document.body || document.documentElement).firstChild)

    var titleEl = el.querySelector('.dshb-title')
    var ruleEl = el.querySelector('.dshb-rule span')
    var subEl = el.querySelector('.dshb-sub')
    var capsEl = el.querySelector('.dshb-caps')
    var stepEl = el.querySelector('.dshb-step')
    var hintEl = el.querySelector('.dshb-hint')
    var barEl = el.querySelector('.dshb-progress i')
    var dashEls = el.querySelector('.dshb-dashes').children
    var centerEl = el.querySelector('.dshb-center')
    var clockEl = el.querySelector('.dshb-clock')

    function pad(n) { return (n < 10 ? '0' : '') + n }
    function clockTick() {
      var t = new Date()
      clockEl.textContent = pad(t.getHours()) + ':' + pad(t.getMinutes()) + ':' + pad(t.getSeconds())
    }
    clockTick()
    var clockTimer = setInterval(clockTick, 1000)

    function render(animate) {
      var s = STEPS[i]
      titleEl.textContent = s[0]
      ruleEl.textContent = s[1]
      subEl.textContent = s[2]
      capsEl.textContent = s[3]
      stepEl.textContent = '[ ' + pad(i + 1) + ' / ' + pad(W) + ' ] ' + s[4]
      var filled = Math.round(((i + 1) / W) * dashEls.length)
      for (var k = 0; k < dashEls.length; k++) dashEls[k].className = k < filled ? 'on' : ''
      barEl.style.width = (((i + 1) / W) * 100) + '%'
      hintEl.textContent = i < W - 1 ? '点击确认  \\u25B8   CLICK TO CONFIRM' : '点击进入  \\u25B8   ENTER'
      if (animate) {
        centerEl.classList.remove('dshb-step-in')
        void centerEl.offsetWidth
        centerEl.classList.add('dshb-step-in')
      }
    }

    function finish(reason) {
      if (done) return
      done = true
      clearInterval(clockTimer)
      if (idle) clearTimeout(idle)
      ping('finish', reason || 'auto')
      el.classList.add('dshb-out')
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el) }, 400)
    }

    function advance() {
      if (done) return
      if (i >= W - 1) { finish('enter'); return }
      i++
      render(true)
      el.classList.remove('dshb-clicked')
      void el.offsetWidth
      el.classList.add('dshb-clicked')
      ping('step', String(i))
    }

    el.addEventListener('click', function () { advance() })
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { finish('esc'); return }
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); advance() }
    })

    render(false)
    ping('v2-mounted', 'z=' + getComputedStyle(el).zIndex + ' size=' + Math.round(el.getBoundingClientRect().width) + 'x' + Math.round(el.getBoundingClientRect().height) + ' anims=' + (document.getAnimations ? document.getAnimations().length : -1))
    idle = setTimeout(function () { finish('idle') }, 180000)
  } catch (err) {
    try { fetch('/dsh-bg-boot?e=error&d=' + encodeURIComponent(String((err && err.message) || err)), { cache: 'no-store' }) } catch (e) {}
    var dead = document.getElementById('dsh-boot')
    if (dead && dead.parentNode) dead.parentNode.removeChild(dead)
  }
})()
`.trim()
}

function pickerCss() {
  return `
#dshp-btn {
  position: fixed; right: 16px; bottom: 16px; z-index: 2147483000;
  padding: 7px 12px; border-radius: 20px; cursor: pointer;
  border: 1px solid rgba(255,255,255,.18); background: rgba(16,19,26,.62);
  color: #e6e9ef; font: 11px/1 system-ui, "Microsoft YaHei UI", sans-serif; letter-spacing: .14em;
  backdrop-filter: blur(10px); opacity: .4; transition: opacity .2s, background .2s;
}
#dshp-btn:hover { opacity: 1; background: rgba(16,19,26,.86); }
#dshp-panel {
  position: fixed; right: 16px; bottom: 58px; z-index: 2147483001;
  width: 392px; max-height: min(600px, 74vh); display: flex; flex-direction: column;
  border-radius: 14px; overflow: hidden; color: #e6e9ef;
  background: rgba(13,16,23,.9); border: 1px solid rgba(255,255,255,.14);
  backdrop-filter: blur(16px); box-shadow: 0 18px 50px rgba(0,0,0,.45);
  font: 12px/1.5 system-ui, "Microsoft YaHei UI", sans-serif;
}
.dshp-head { display: flex; align-items: center; justify-content: space-between; padding: 10px 12px; border-bottom: 1px solid rgba(255,255,255,.08); }
.dshp-head b { font-size: 12px; letter-spacing: .16em; font-weight: 600; }
.dshp-head span { opacity: .55; font-size: 11px; margin-left: 8px; }
.dshp-close { cursor: pointer; opacity: .55; font-size: 17px; line-height: 1; padding: 0 4px; }
.dshp-close:hover { opacity: 1; }
.dshp-bar { display: flex; gap: 6px; padding: 8px 12px; border-bottom: 1px solid rgba(255,255,255,.06); }
.dshp-bar button { flex: 1; padding: 6px 4px; border-radius: 8px; border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.05); color: #e6e9ef; font-size: 11px; cursor: pointer; }
.dshp-bar button:hover { background: rgba(255,255,255,.13); }
.dshp-chips { display: flex; gap: 6px; padding: 0 12px 8px; flex-wrap: wrap; }
.dshp-chips button { padding: 4px 9px; border-radius: 999px; border: 1px solid rgba(255,255,255,.14); background: transparent; color: #cfd6e2; font-size: 10.5px; cursor: pointer; }
.dshp-chips button.on { background: rgba(122,162,255,.22); border-color: rgba(122,162,255,.6); color: #fff; }
.dshp-cell .dshp-badge { position: absolute; top: 6px; right: 6px; padding: 1px 5px; border-radius: 5px; font-size: 9px; background: rgba(0,0,0,.62); color: #dfe6f2; }
.dshp-cell .dshp-del {
  position: absolute; top: 4px; left: 4px; width: 18px; height: 18px; padding: 0; line-height: 16px;
  border-radius: 50%; border: 1px solid rgba(255,255,255,.25); background: rgba(0,0,0,.55);
  color: #e6e9ef; font-size: 12px; cursor: pointer; opacity: .5; transition: opacity .15s;
}
.dshp-cell:hover .dshp-del { opacity: 1; }
.dshp-cell .dshp-del:hover { background: rgba(200,60,60,.85); border-color: rgba(255,120,120,.7); }
.dshp-cell .dshp-del.restore:hover { background: rgba(80,140,90,.9); border-color: rgba(140,220,160,.7); }
.dshp-cell.hid { opacity: .55; }
.dshp-cell.hid img { filter: grayscale(.8) brightness(.7); }
.dshp-cell.k-scene .dshp-badge { background: rgba(92,92,102,.8); }
.dshp-cell.k-scene img { filter: grayscale(.2) brightness(.86); }
.dshp-empty { grid-column: 1 / -1; padding: 18px 4px; text-align: center; opacity: .5; font-size: 11px; }
.dshp-props { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 12px; display: flex; flex-direction: column; gap: 12px; }
.dshp-prop { display: flex; flex-direction: column; gap: 5px; }
.dshp-prop > label { font-size: 10.5px; opacity: .72; letter-spacing: .04em; }
.dshp-prop .dshp-val { font-size: 10px; opacity: .55; float: right; }
.dshp-prop input[type=range] { width: 100%; accent-color: #7aa2ff; }
.dshp-prop select, .dshp-prop input[type=text] { width: 100%; padding: 5px 7px; border-radius: 7px; border: 1px solid rgba(255,255,255,.16); background: rgba(0,0,0,.3); color: #e6e9ef; font-size: 11px; }
.dshp-prop input[type=color] { width: 46px; height: 26px; padding: 0; border: 1px solid rgba(255,255,255,.2); border-radius: 6px; background: transparent; }
.dshp-prop .dshp-check { display: flex; align-items: center; gap: 8px; font-size: 11px; }
/* Watch-the-wallpaper modes: hide the shell and let the wallpaper take clicks. */
body.dshb-immersive #root { opacity: 0 !important; pointer-events: none !important; }
body.dshb-immersive #dsh-bg-layer { z-index: 2147483000 !important; pointer-events: auto !important; }
body.dshb-immersive #dsh-bg-layer::after { opacity: .3; }
/* The wallpaper button and the picker stay usable in immersive mode. */
body.dshb-immersive #dshp-btn { display: block !important; opacity: .22; }
body.dshb-immersive #dshp-btn:hover { opacity: 1; }
body.dshb-immersive #dsh-bg-layer > iframe { pointer-events: auto !important; }
body.dshb-immersive > *:not(#dsh-bg-layer):not(#dshb-pill):not(#dshp-btn):not(#dshp-panel) { pointer-events: none !important; }
#dshb-pill {
  position: fixed; left: 50%; bottom: 22px; transform: translateX(-50%);
  z-index: 2147483600; padding: 8px 16px; border-radius: 999px; cursor: pointer;
  background: rgba(12,15,22,.78); border: 1px solid rgba(255,255,255,.22);
  color: #e6e9ef; font: 11px/1.2 system-ui, "Microsoft YaHei UI", sans-serif;
  letter-spacing: .06em; backdrop-filter: blur(10px);
}
#dshb-pill:hover { background: rgba(12,15,22,.94); }
.dshp-note { padding: 6px 12px 0; font-size: 10.5px; opacity: .55; min-height: 15px; }
.dshp-grid { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 10px; display: grid; grid-template-columns: 1fr 1fr; grid-auto-rows: max-content; gap: 8px; align-content: start; }
.dshp-cell { position: relative; padding: 0; border: 1px solid rgba(255,255,255,.1); border-radius: 9px; overflow: hidden; background: #0b0d12; cursor: pointer; color: inherit; text-align: left; }
.dshp-cell img { display: block; width: 100%; height: 86px; object-fit: cover; background: #0b0d12; }
.dshp-cell .dshp-name { display: block; font-size: 10.5px; padding: 5px 6px 1px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dshp-cell .dshp-size { display: block; font-size: 9.5px; opacity: .5; padding: 0 6px 6px; }
.dshp-cell.sel { border-color: #7aa2ff; box-shadow: inset 0 0 0 1px #7aa2ff; }
.dshp-cell:hover { border-color: rgba(255,255,255,.4); }
.dshp-foot { display: flex; gap: 6px; padding: 10px 12px; border-top: 1px solid rgba(255,255,255,.08); }
.dshp-foot input { flex: 1; min-width: 0; padding: 6px 8px; border-radius: 8px; border: 1px solid rgba(255,255,255,.16); background: rgba(0,0,0,.3); color: #e6e9ef; font-size: 11px; }
.dshp-foot button { padding: 6px 10px; border-radius: 8px; border: 1px solid rgba(255,255,255,.16); background: rgba(255,255,255,.06); color: #e6e9ef; font-size: 11px; cursor: pointer; white-space: nowrap; }
`
}

function pickerScript() {
  return `
(() => {
  try {
    if (document.getElementById('dshp-btn')) return
    var panel = null
    var btn = document.createElement('button')
    btn.id = 'dshp-btn'
    btn.type = 'button'
    btn.textContent = '壁纸'
    btn.title = '换背景壁纸'

    function api(path, query) {
      return fetch('/dsh-bg-api/' + path + (query ? '?' + query : ''), { cache: 'no-store' }).then(function (r) { return r.json() })
    }
    function mb(n) { return (n / 1048576).toFixed(1) + 'MB' }
    function note(text) { var el = document.getElementById('dshp-note'); if (el) el.textContent = text }

    function hidePill() {
      var el = document.getElementById('dshb-pill')
      if (el && el.parentNode) el.parentNode.removeChild(el)
    }
    function showPill(text, onClick) {
      hidePill()
      var el = document.createElement('div')
      el.id = 'dshb-pill'
      el.textContent = text
      el.addEventListener('click', function (event) { event.stopPropagation(); onClick() })
      document.body.appendChild(el)
    }
    function exitImmersive() {
      document.body.classList.remove('dshb-immersive')
      hidePill()
    }
    function enterImmersive() {
      document.body.classList.add('dshb-immersive')
      var idx = STATE ? Math.max(0, STATE.items.filter(function (it) { return !hiddenSet(STATE)[it.id] }).findIndex(function (it) { return it.id === selectedId(STATE) }) + 1) : 0
      var total = STATE ? STATE.items.filter(function (it) { return !hiddenSet(STATE)[it.id] }).length : 0
      showPill('欣赏模式 · ' + (total ? idx + ' / ' + total + ' · ' : '') + '← → 换壁纸 · 右下角「壁纸」可打开列表 · Esc 退出', exitImmersive)
      if (panel) close()
    }
    document.addEventListener('keydown', function (event) {
      var immersive = document.body.classList.contains('dshb-immersive')
      if (event.key === 'Escape') {
        if (immersive) { exitImmersive(); event.stopPropagation() }
        return
      }
      if (!immersive) return
      var tag = (event.target && event.target.tagName) || ''
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return
      if (event.key === 'ArrowRight' || event.key === 'Right' || event.key === 'n') { step(1); event.stopPropagation() }
      else if (event.key === 'ArrowLeft' || event.key === 'Left' || event.key === 'p') { step(-1); event.stopPropagation() }
      else if (event.key === 'r' || event.key === 'R') {
        api('random').then(function () {
          STATE.pick = 'random'
          if (window.__dshbgSetMode) window.__dshbgSetMode('video')
          else location.reload()
        })
        event.stopPropagation()
      }
    })
    function swap() {
      note('已切换…')
    }

    function applyMode(kind) {
      // The picker speaks in wallpaper kinds (video/web/scene); the background
      // layer speaks in render modes (video/web/image). A scene cannot be
      // rendered — it is shown as its static preview image.
      var mode = kind === 'scene' ? 'image' : kind === 'web' ? 'web' : 'video'
      if (window.__dshbgSetMode) { window.__dshbgSetMode(mode); note(mode === 'image' ? '已切换（场景用预览图）' : '已切换') }
      else { location.reload() }
    }
    function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;') }

    var FILTER = 'all'
    var STATE = null
    var BADGE = { video: '视频', web: '网页', scene: '场景' }

    function toHex(v) {
      var parts = String(v == null ? '' : v).trim().split(/\s+/).map(Number)
      while (parts.length < 3) parts.push(0)
      function c(n) { var x = Math.round(Math.max(0, Math.min(1, n)) * 255); return ('0' + x.toString(16)).slice(-2) }
      return '#' + c(parts[0]) + c(parts[1]) + c(parts[2])
    }
    function fromHex(hex) {
      var m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex))
      if (!m) return '0 0 0'
      return [1, 2, 3].map(function (i) { return (parseInt(m[i], 16) / 255).toFixed(3) }).join(' ')
    }
    function propRow(p) {
      var key = esc(p.key)
      var type = p.type
      var shown = type === 'slider' ? String(Math.round(Number(p.value) * 100) / 100) : ''
      var label = '<label>' + esc(p.text) + '<span class="dshp-val" data-out="' + key + '">' + shown + '</span></label>'
      if (type === 'bool') {
        return '<div class="dshp-prop">' + label + '<div class="dshp-check"><input type="checkbox" data-key="' + key + '" data-type="bool"' + (p.value ? ' checked' : '') + '><span>' + (p.value ? '开' : '关') + '</span></div></div>'
      }
      if (type === 'slider') {
        var min = typeof p.min === 'number' ? p.min : 0
        var max = typeof p.max === 'number' ? p.max : 1
        var step = (max - min) / 100
        return '<div class="dshp-prop">' + label + '<input type="range" data-key="' + key + '" data-type="slider" min="' + min + '" max="' + max + '" step="' + step + '" value="' + Number(p.value) + '"></div>'
      }
      if (type === 'combo') {
        var opts = (p.options || []).map(function (o) {
          var sel = String(o.value) === String(p.value) ? ' selected' : ''
          return '<option value="' + esc(String(o.value)) + '"' + sel + '>' + esc(o.label || String(o.value)) + '</option>'
        }).join('')
        return '<div class="dshp-prop">' + label + '<select data-key="' + key + '" data-type="combo">' + opts + '</select></div>'
      }
      if (type === 'color') {
        return '<div class="dshp-prop">' + label + '<input type="color" data-key="' + key + '" data-type="color" value="' + toHex(p.value) + '"></div>'
      }
      return '<div class="dshp-prop">' + label + '<input type="text" data-key="' + key + '" data-type="textinput" value="' + esc(p.value == null ? '' : String(p.value)) + '"></div>'
    }

    function liveApply(key, value) {
      if (window.__dshbgWebApply) {
        var patch = {}
        patch[key] = value
        window.__dshbgWebApply(patch)
      }
    }
    function persistProp(input, value) {
      var key = input.getAttribute('data-key')
      var type = input.getAttribute('data-type')
      api('setprop', 'id=' + encodeURIComponent((STATE && STATE.webWallpaperId) || '') + '&key=' + encodeURIComponent(key) + '&type=' + encodeURIComponent(type) + '&value=' + encodeURIComponent(String(value)))
        .then(function (r) { if (!r.ok) note(r.error || '保存失败') })
    }

    function bindProps() {
      var box = document.getElementById('dshp-props')
      if (!box) return
      box.addEventListener('input', function (e) {
        var el = e.target
        var key = el.getAttribute && el.getAttribute('data-key')
        if (!key) return
        var type = el.getAttribute('data-type')
        var out = box.querySelector('[data-out="' + key + '"]')
        if (type === 'slider') {
          var v = Number(el.value)
          if (out) out.textContent = (Math.round(v * 100) / 100).toString()
          liveApply(key, v)
        } else if (type === 'bool') {
          liveApply(key, el.checked)
          if (out) out.textContent = ''
        } else if (type === 'color') {
          liveApply(key, fromHex(el.value))
        }
      })
      box.addEventListener('change', function (e) {
        var el = e.target
        var key = el.getAttribute && el.getAttribute('data-key')
        if (!key) return
        var type = el.getAttribute('data-type')
        if (type === 'slider') persistProp(el, Number(el.value))
        else if (type === 'bool') { liveApply(key, el.checked); persistProp(el, el.checked) }
        else if (type === 'color') persistProp(el, fromHex(el.value))
        else persistProp(el, el.value)
      })
    }

    function showProps() {
      api('props').then(function (d) {
        if (!d.props || !d.props.length) { note('这张壁纸没有可调参数'); return }
        panel.innerHTML =
          '<div class="dshp-head"><div><b>壁纸参数</b><span>' + esc(d.title || '') + '</span></div><div class="dshp-close" id="dshp-close">&#215;</div></div>' +
          '<div class="dshp-bar"><button data-act="back">&#8592; 返回列表</button></div>' +
          '<div class="dshp-props" id="dshp-props">' + d.props.map(propRow).join('') + '</div>'
        bindProps()
      }).catch(function () { note('读不到参数') })
    }

    function kindOf(it) { return it.type === 'video' ? 'video' : it.type === 'web' ? 'web' : 'scene' }
    function selectedId(s) {
      if (s.source === 'web') return s.webWallpaperId || ''
      if (s.source === 'image') return s.imageWallpaperId || ''
      return s.pick === 'id' ? s.wallpaperId || '' : ''
    }
    function hiddenSet(s) { var set = {}; (s.hidden || []).forEach(function (id) { set[id] = 1 }); return set }

    function visibleItems() {
      if (!STATE) return []
      var hidden = hiddenSet(STATE)
      return STATE.items.filter(function (it) { return !hidden[it.id] })
    }

    function applyItem(it) {
      var kind = kindOf(it)
      return api('set', 'id=' + encodeURIComponent(it.id) + '&kind=' + encodeURIComponent(kind)).then(function (r) {
        if (!r.ok) { note(r.error || '切换失败'); return }
        STATE.source = kind === 'web' ? 'web' : kind === 'scene' ? 'image' : 'wallpaper-engine'
        if (kind === 'web') STATE.webWallpaperId = it.id
        else if (kind === 'scene') STATE.imageWallpaperId = it.id
        else { STATE.wallpaperId = it.id; STATE.pick = 'id' }
        var mode = kind === 'scene' ? 'image' : kind === 'web' ? 'web' : 'video'
        if (window.__dshbgSetMode) window.__dshbgSetMode(mode)
        else location.reload()
        return it
      })
    }

    // ← / → cycle through the wallpapers without leaving immersive mode.
    function step(dir) {
      var list = visibleItems()
      if (!list.length) return
      var cur = selectedId(STATE)
      var index = -1
      for (var i = 0; i < list.length; i++) if (list[i].id === cur) { index = i; break }
      var next = index < 0 ? list[0] : list[(index + dir + list.length) % list.length]
      applyItem(next).then(function (it) {
        if (!it) return
        var pill = document.getElementById('dshb-pill')
        if (pill && document.body.classList.contains('dshb-immersive')) pill.textContent = '欣赏模式 · ' + it.title + ' · ← → 换 / Esc 退出'
        if (panel) markSelected(it.id)
      })
    }

    function renderGrid() {
      var s = STATE
      if (!s) return
      var sel = selectedId(s)
      var hidden = hiddenSet(s)
      var grid = document.getElementById('dshp-grid')
      if (!grid) return
      var items = s.items.filter(function (it) {
        if (FILTER === 'hidden') return !!hidden[it.id]
        if (hidden[it.id]) return false
        return FILTER === 'all' || kindOf(it) === FILTER
      })
      grid.innerHTML = items.map(function (it) {
        var kind = kindOf(it)
        var isHidden = !!hidden[it.id]
        var img = it.hasThumb ? '<img loading="lazy" src="/dsh-bg-thumb/' + it.id + '" alt="">' : '<img alt="">'
        var del = isHidden
          ? '<button class="dshp-del restore" data-undo="' + it.id + '" title="恢复">&#8635;</button>'
          : '<button class="dshp-del" data-del="' + it.id + '" title="移出列表">&#215;</button>'
        return '<div class="dshp-cell k-' + kind + (it.id === sel ? ' sel' : '') + (isHidden ? ' hid' : '') +
          '" data-id="' + it.id + '" data-kind="' + kind + '" role="button" tabindex="0" title="' + esc(it.title) + '">' +
          img + del + '<span class="dshp-badge">' + BADGE[kind] + '</span>' +
          '<span class="dshp-name">' + esc(it.title) + '</span><span class="dshp-size">' + mb(it.bytes) + '</span></div>'
      }).join('') || '<div class="dshp-empty">这里没有壁纸</div>'
    }

    function build(s) {
      STATE = s
      var hidden = hiddenSet(s)
      var count = { video: 0, web: 0, scene: 0 }
      s.items.forEach(function (it) { if (!hidden[it.id]) count[kindOf(it)]++ })
      var total = s.items.length - Object.keys(hidden).length
      var hiddenCount = Object.keys(hidden).length
      panel.innerHTML =
        '<div class="dshp-head"><div><b>背景壁纸</b><span>' + total + ' 张</span></div><div class="dshp-close" id="dshp-close">&#215;</div></div>' +
        '<div class="dshp-bar"><button data-act="random">随机一张</button><button data-act="follow">跟随壁纸引擎</button><button data-act="props">参数</button></div>' +
        '<div class="dshp-bar"><button data-act="immersive">欣赏模式</button><button data-act="prev">&#8592; 上一张</button><button data-act="next">下一张 &#8594;</button></div>' +
        '<div class="dshp-bar"><button data-act="off">关掉背景</button></div>' +
        '<div class="dshp-chips">' +
          '<button data-filter="all" class="on">全部 ' + total + '</button>' +
          '<button data-filter="video">视频 ' + count.video + '</button>' +
          '<button data-filter="web">网页 ' + count.web + '</button>' +
          (count.scene > 0 ? '<button data-filter="scene">场景 ' + count.scene + '</button>' : '') +
          '<button data-filter="hidden">已移出 ' + hiddenCount + '</button>' +
        '</div>' +
        '<div class="dshp-note" id="dshp-note">点一张就换；右上角 &#215; 是移出列表，可以在「已移出」里恢复</div>' +
        '<div class="dshp-grid" id="dshp-grid"></div>' +
        '<div class="dshp-foot"><input id="dshp-path" placeholder="自定义视频路径 D:/wall/a.mp4"><button id="dshp-add">用这个</button></div>'
      FILTER = 'all'
      renderGrid()
    }

    function markSelected(id) {
      var cells = panel.querySelectorAll('.dshp-cell')
      for (var i = 0; i < cells.length; i++) cells[i].classList.toggle('sel', cells[i].getAttribute('data-id') === id)
    }

    function onClick(event) {
      var target = event.target
      if (target.closest('.dshp-close')) { close(); return }
      var chip = target.closest('button[data-filter]')
      if (chip) {
        FILTER = chip.getAttribute('data-filter')
        var chips = panel.querySelectorAll('button[data-filter]')
        for (var c = 0; c < chips.length; c++) chips[c].classList.toggle('on', chips[c] === chip)
        renderGrid()
        return
      }
      var del = target.closest('.dshp-del')
      if (del) {
        var delId = del.getAttribute('data-del')
        var undoId = del.getAttribute('data-undo')
        if (delId) {
          api('hide', 'id=' + encodeURIComponent(delId)).then(function (r) {
            if (!r.ok) { note(r.error || '移出失败'); return }
            STATE.hidden = r.hidden
            renderGrid()
            note('已移出列表，可在「已移出」里恢复')
          })
        } else if (undoId) {
          api('unhide', 'id=' + encodeURIComponent(undoId)).then(function (r) {
            if (!r.ok) { note(r.error || '恢复失败'); return }
            STATE.hidden = r.hidden
            renderGrid()
            note('已恢复')
          })
        }
        return
      }
      var cell = target.closest('.dshp-cell')
      if (cell) {
        var id = cell.getAttribute('data-id')
        var kind = cell.getAttribute('data-kind') || 'video'
        api('set', 'id=' + encodeURIComponent(id) + '&kind=' + encodeURIComponent(kind)).then(function (r) {
          if (!r.ok) { note(r.error || '切换失败'); return }
          STATE.source = kind === 'web' ? 'web' : kind === 'scene' ? 'image' : 'wallpaper-engine'
          if (kind === 'web') STATE.webWallpaperId = id
          else if (kind === 'scene') STATE.imageWallpaperId = id
          else { STATE.wallpaperId = id; STATE.pick = 'id' }
          markSelected(id)
          applyMode(kind)
        })
        return
      }
      var add = target.closest('#dshp-add')
      if (add) {
        var input = document.getElementById('dshp-path')
        var path = (input && input.value || '').trim()
        if (!path) { note('先填个路径'); return }
        api('custom', 'path=' + encodeURIComponent(path)).then(function (r) {
          if (!r.ok) { note(r.error || '路径不可用'); return }
          applyMode('video')
        })
        return
      }
      var act = target.closest('button[data-act]')
      if (!act) return
      var kind = act.getAttribute('data-act')
      if (kind === 'props') { showProps(); return }
      if (kind === 'back') { build(STATE); return }
      if (kind === 'immersive') { enterImmersive(); return }
      if (kind === 'prev') { step(-1); return }
      if (kind === 'next') { step(1); return }
      if (kind === 'random') api('random').then(function () { STATE.pick = 'random'; applyMode('video') })
      else if (kind === 'follow') api('follow-we').then(function (r) {
        if (!r.ok) { note(r.error || '跟随失败'); return }
        markSelected(r.id)
        applyMode(r.kind === 'web' ? 'web' : r.kind === 'scene' ? 'scene' : 'video')
      })
      else if (kind === 'off') {
        api('toggle', 'on=0').then(function () {
          if (window.__dshbgRemove) window.__dshbgRemove()
          else {
            var layer = document.getElementById('dsh-bg-layer')
            if (layer && layer.parentNode) layer.parentNode.removeChild(layer)
          }
          note('背景已关掉')
        })
      }
    }

    function onKey(event) { if (event.key === 'Escape') close() }

    function open() {
      if (panel) { close(); return }
      panel = document.createElement('div')
      panel.id = 'dshp-panel'
      document.body.appendChild(panel)
      panel.addEventListener('click', onClick)
      document.addEventListener('keydown', onKey)
      api('list').then(build).catch(function () { note('读不到壁纸列表') })
    }

    function close() {
      document.removeEventListener('keydown', onKey)
      if (panel && panel.parentNode) panel.parentNode.removeChild(panel)
      panel = null
    }

    btn.addEventListener('click', open)
    document.body.appendChild(btn)
  } catch (err) {
    /* the picker must never break the shell */
  }
})()
`.trim()
}

function styleRow(config) {
  return {
    kind: 'style',
    text: `
html { background-color: #07080d !important; }
body, #root { background-color: transparent !important; }
body {
  --dsw-alias-bg-base: rgba(12, 15, 22, ${config.panel}) !important;
  --dsw-specific-sidebar-fill: rgba(9, 11, 17, ${config.sidebar}) !important;
}
#dsh-bg-layer {
  position: fixed; inset: 0; z-index: -1; overflow: hidden;
  pointer-events: none; background-color: #07080d;
  background-position: center; background-size: cover; background-repeat: no-repeat;
}
/* Static scene previews: a blurred copy fills the frame, the picture itself is
   laid on top at its own aspect ratio so there are no black bars. */
#dsh-bg-layer::before {
  content: ""; position: absolute; inset: -40px;
  background-image: var(--dshb-img, none);
  background-size: cover; background-position: center;
  filter: blur(26px) saturate(1.1) brightness(.62);
  pointer-events: none;
}
#dsh-bg-layer > img.dshb-img {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: contain; display: block;
  pointer-events: none;
}
#dsh-bg-layer > video {
  position: absolute; inset: 0; width: 100%; height: 100%;
  object-fit: cover; object-position: ${config.objectPosition}; display: block;
  filter: saturate(${config.saturate}) brightness(${config.brightness});
}
#dsh-bg-layer > iframe {
  position: absolute; inset: 0; width: 100%; height: 100%; border: 0;
  filter: saturate(${config.saturate}) brightness(${config.brightness});
}
#dsh-bg-layer::after {
  content: ""; position: absolute; inset: 0;
  background-image: linear-gradient(180deg, rgba(5, 7, 12, ${config.scrimTop}), rgba(5, 7, 12, ${config.scrimBottom}));
  pointer-events: none;
}
${fontCss(config)}
${bootCss(config)}
${bootExtraCss(config)}
${pickerCss()}
`.trim()
  }
}

function scriptRow(config) {
  const src = JSON.stringify(config.route)
  const mode = config.source === 'web' ? 'web' : config.source === 'image' ? 'image' : 'video'
  return {
    kind: 'script',
    placement: 'body',
    text: `
(() => {
  try { fetch('/dsh-bg-boot?e=video-script', { cache: 'no-store' }) } catch (e) {}
  const MODE = ${JSON.stringify(mode)}
  const SRC = ${src}
  const webping = (kind, detail) => {
    try { fetch('/dsh-bg-boot?e=' + kind + (detail ? '&d=' + encodeURIComponent(detail) : ''), { cache: 'no-store' }) } catch (e) {}
  }

  function makeLayer(kind) {
    const layer = document.createElement('div')
    layer.id = 'dsh-bg-layer'
    layer.setAttribute('aria-hidden', 'true')
    if (kind === 'image') {
      const url = 'url("/dsh-bg-image?r=' + Date.now() + '")'
      // Scene wallpapers only ship a square preview thumbnail. Fill the frame
      // with a blurred copy of it (no black bars) and lay the whole picture on
      // top at its own aspect ratio.
      layer.style.setProperty('--dshb-img', url)
      const img = document.createElement('img')
      img.className = 'dshb-img'
      img.alt = ''
      img.src = '/dsh-bg-image?r=' + Date.now()
      if (${JSON.stringify(config.imageFit || 'contain')} === 'cover') img.style.objectFit = 'cover'
      const scale = Number(${JSON.stringify(Number(config.imageScale) || 0.88)})
      if (scale > 0 && scale < 1) img.style.transform = 'scale(' + scale + ')'
      layer.appendChild(img)
      webping('bgimage', url)
      return layer
    }
    if (kind === 'web') {
      const frame = document.createElement('iframe')
      frame.src = '/dsh-bg-web/index.html?r=' + Date.now()
      frame.setAttribute('scrolling', 'no')
      frame.setAttribute('tabindex', '-1')
      frame.setAttribute('aria-hidden', 'true')
      // Wallpaper Engine hands a web wallpaper its settings through
      // wallpaperPropertyListener.applyUserProperties. Feed it the saved sheet.
      const pushProps = (map) => {
        try {
          const win = frame.contentWindow
          if (!win || !map) return
          const listener = win.wallpaperPropertyListener
          if (!listener || typeof listener.applyUserProperties !== 'function') return
          const payload = {}
          for (const key of Object.keys(map)) payload[key] = { value: map[key] }
          listener.applyUserProperties(payload)
        } catch (e) {}
      }
      window.__dshbgWebApply = (map) => pushProps(map)
      const loadSaved = () => {
        fetch('/dsh-bg-api/props', { cache: 'no-store' })
          .then((r) => r.json())
          .then((d) => {
            const map = {}
            for (const p of d.props || []) map[p.key] = p.value
            window.__dshbgWebProps = d
            pushProps(map)
          })
          .catch(() => {})
      }
      frame.addEventListener('load', () => {
        let info = 'loaded'
        try {
          const doc = frame.contentDocument
          info += ' doc=' + (doc ? 'ok' : 'null')
          if (doc && doc.body) info += ' bodyLen=' + String(doc.body.innerHTML || '').length
        } catch (e) {
          info += ' blocked=' + (e && e.message)
        }
        webping('webframe', info)
        loadSaved()
        setTimeout(loadSaved, 1500)
      })
      setTimeout(() => webping('webframe-state', 'w=' + frame.clientWidth + ' h=' + frame.clientHeight), 4000)
      layer.appendChild(frame)
      return layer
    }
    const video = document.createElement('video')
    video.muted = true
    video.loop = true
    video.autoplay = true
    video.playsInline = true
    video.preload = 'auto'
    video.setAttribute('muted', '')
    video.setAttribute('playsinline', '')
    video.dataset.retries = '0'
    const load = () => { video.src = SRC + '?r=' + Date.now() + '-' + video.dataset.retries }
    const play = () => { video.play().catch(() => {}) }
    video.addEventListener('canplay', play, { once: true })
    // The host answers 503 while a Wallpaper Engine clip is still being
    // transcoded, so retry quietly until the file is ready.
    video.addEventListener('error', () => {
      const n = Number(video.dataset.retries || 0)
      if (n >= 60) return
      video.dataset.retries = String(n + 1)
      setTimeout(() => { load(); video.load() }, 3000)
    })
    load()
    layer.appendChild(video)
    if (video.readyState >= 2) play()
    document.addEventListener('visibilitychange', () => { if (!document.hidden) play() })
    return layer
  }

  // Swap the background in place, so the picker can switch without reloading.
  function mount(kind) {
    if (!document.body) return
    const old = document.getElementById('dsh-bg-layer')
    if (old && old.parentNode) old.parentNode.removeChild(old)
    document.body.insertBefore(makeLayer(kind), document.body.firstChild)
  }

  window.__dshbgSetMode = mount
  window.__dshbgRemove = () => {
    const old = document.getElementById('dsh-bg-layer')
    if (old && old.parentNode) old.parentNode.removeChild(old)
  }

  const install = () => {
    if (document.getElementById('dsh-bg-layer')) return
    if (!document.body) return
    mount(MODE)
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', install, { once: true })
  else install()
})()
`.trim()
  }
}

export const name = 'bg-video'
export const inject = ['webServer']

export function apply(ctx) {
  const config = loadConfig()
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: config.route, handler: serveMedia }),
    'bg-video: media route'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: config.font.route, handler: serveFont }),
    'bg-video: font route'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dsh-bg-boot', handler: serveBootLog }),
    'bg-video: boot log route'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/dsh-bg-api', handler: servePickerApi }),
    'bg-video: picker api'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/dsh-bg-thumb', handler: serveThumb }),
    'bg-video: picker thumbnails'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: '/dsh-bg-web', handler: serveWeb }),
    'bg-video: web wallpaper files'
  )
  ctx.effect(
    () => ctx.webServer.register({ kind: 'exact', path: '/dsh-bg-image', handler: serveImage }),
    'bg-video: scene preview image'
  )

  ctx.on('webserver/index-inject', (table) => {
    const live = loadConfig()
    if (!live.enabled) return
    void resolveSource(live)
    table.push(styleRow(live))
    const boot = bootScriptV2(live)
    if (boot) table.push({ kind: 'script', placement: 'body', text: boot })
    table.push({ kind: 'script', placement: 'body', text: pickerScript() })
    table.push(scriptRow(live))
  })
}

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { inflateRawSync } from 'node:zlib'
import { composeFrameHtml } from '../../shared/frameCompose.ts'
import { themesOf } from '../../shared/designTokens.ts'
import { exportPixelSize, fullFrameRenderScale } from '../../shared/exportScale.ts'
import { renderedHeight } from '../renderLimits.ts'
import type { NativeCanvas, NativeFrame } from './types.ts'

/**
 * The native renderer proof: one Chrome for Testing headless-shell process per
 * render, installed into the user's cache only when no usable browser exists.
 * It deliberately uses the browser's own screenshot/PDF command line instead
 * of a CDP client so the native program stays one small executable.
 */

// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const env = (name: string): string | undefined => process.env[name]

const CHROME_VERSION = env('DOOP_CHROME_VERSION') ?? '157.0.8103.50'
const DOWNLOAD_ORIGIN = `https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}`
const RENDER_TIMEOUT_MS = 45_000
const RENDER_CONCURRENCY = Math.max(1, Math.min(8, Number(env('DOOP_RENDER_CONCURRENCY') ?? 2) || 2))
let renderAvailable = RENDER_CONCURRENCY
const renderWaiters: (() => void)[] = []

async function acquireRenderSlot(): Promise<void> {
  if (renderAvailable > 0) {
    renderAvailable -= 1
    return
  }
  await new Promise<void>((resolve) => renderWaiters.push(resolve))
}

function releaseRenderSlot(): void {
  const next = renderWaiters.shift()
  if (next) next()
  else renderAvailable += 1
}

interface BrowserSpec {
  platform: string
  folder: string
  executable: string
  url: string
}

interface BrowserPaths {
  macArm: BrowserSpec
  macX64: BrowserSpec
  linuxX64: BrowserSpec
  linuxArm: BrowserSpec
  winX64: BrowserSpec
  winX86: BrowserSpec
}

const BROWSERS: BrowserPaths = {
  macArm: {
    platform: 'mac-arm64',
    folder: 'chrome-headless-shell-mac-arm64',
    executable: 'chrome-headless-shell',
    url: `${DOWNLOAD_ORIGIN}/mac-arm64/chrome-headless-shell-mac-arm64.zip`,
  },
  macX64: {
    platform: 'mac-x64',
    folder: 'chrome-headless-shell-mac-x64',
    executable: 'chrome-headless-shell',
    url: `${DOWNLOAD_ORIGIN}/mac-x64/chrome-headless-shell-mac-x64.zip`,
  },
  linuxX64: {
    platform: 'linux64',
    folder: 'chrome-headless-shell-linux64',
    executable: 'chrome-headless-shell',
    url: `${DOWNLOAD_ORIGIN}/linux64/chrome-headless-shell-linux64.zip`,
  },
  linuxArm: {
    platform: 'linux-arm64',
    folder: 'chrome-headless-shell-linux-arm64',
    executable: 'chrome-headless-shell',
    url: `${DOWNLOAD_ORIGIN}/linux-arm64/chrome-headless-shell-linux-arm64.zip`,
  },
  winX64: {
    platform: 'win64',
    folder: 'chrome-headless-shell-win64',
    executable: 'chrome-headless-shell.exe',
    url: `${DOWNLOAD_ORIGIN}/win64/chrome-headless-shell-win64.zip`,
  },
  winX86: {
    platform: 'win32',
    folder: 'chrome-headless-shell-win32',
    executable: 'chrome-headless-shell.exe',
    url: `${DOWNLOAD_ORIGIN}/win32/chrome-headless-shell-win32.zip`,
  },
}

/* Chrome for Testing does not publish a checksum manifest. This is the digest
   of the pinned macOS arm64 archive; other platforms verify only over HTTPS. */
const ARCHIVE_SHA256: Record<string, string> = {
  [`${CHROME_VERSION}/mac-arm64`]: '082e3fe8fcfac75aec2ef0949d70e8d2254a99ea465450e287e6c06a3f1863ed',
}

function browserSpec(): BrowserSpec {
  if (process.platform === 'darwin') return process.arch === 'arm64' ? BROWSERS.macArm : BROWSERS.macX64
  if (process.platform === 'linux') return process.arch === 'arm64' ? BROWSERS.linuxArm : BROWSERS.linuxX64
  if (process.platform === 'win32') return process.arch === 'arm64' ? BROWSERS.winX64 : BROWSERS.winX64
  throw new Error(`no chrome-headless-shell build for ${process.platform}/${process.arch}`)
}

function platformCacheRoot(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches')
  if (process.platform === 'win32') return env('LOCALAPPDATA') ?? join(homedir(), 'AppData', 'Local')
  return env('XDG_CACHE_HOME') ?? join(homedir(), '.cache')
}

function doopCacheRoot(): string {
  return env('DOOP_RENDERER_CACHE') ?? join(platformCacheRoot(), 'doop')
}

function executableNames(): string[] {
  return process.platform === 'win32'
    ? ['chrome-headless-shell.exe', 'chrome-headless-shell']
    : ['chrome-headless-shell']
}

function usable(file: string | undefined): file is string {
  if (!file || !existsSync(file)) return false
  try {
    if (!statSync(file).isFile()) return false
    if (process.platform !== 'win32') accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function onPath(names: string[]): string | undefined {
  const path = env('PATH') ?? ''
  const delimiter = process.platform === 'win32' ? ';' : ':'
  for (const directory of path.split(delimiter)) {
    if (!directory) continue
    for (const name of names) {
      const candidate = join(directory, name)
      if (usable(candidate)) return candidate
    }
  }
  return undefined
}

function findInTree(root: string, names: string[], depth = 0): string | undefined {
  if (depth > 6 || !existsSync(root)) return undefined
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return undefined
  }
  for (const entry of entries) {
    const path = join(root, entry)
    if (names.includes(entry) && usable(path)) return path
  }
  for (const entry of entries) {
    const path = join(root, entry)
    try {
      if (statSync(path).isDirectory()) {
        const found = findInTree(path, names, depth + 1)
        if (found) return found
      }
    } catch {
      /* unreadable cache entries are skipped */
    }
  }
  return undefined
}

function installedShell(): string | undefined {
  const names = executableNames()
  const fromPath = onPath(names)
  if (fromPath) return fromPath
  const roots = [join(doopCacheRoot(), 'chrome-headless-shell'), join(platformCacheRoot(), 'puppeteer')]
  for (const root of roots) {
    const found = findInTree(root, names)
    if (found) return found
  }
  return undefined
}

function systemBrowser(): string | undefined {
  const programFiles = env('PROGRAMFILES')
  const programFilesX86 = env('PROGRAMFILES(X86)')
  const localAppData = env('LOCALAPPDATA')
  const candidates = [
    env('DOOP_CHROME_PATH'),
    env('CHROME_PATH'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    programFiles ? join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    programFilesX86 ? join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
    localAppData ? join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe') : undefined,
  ]
  return candidates.find(usable)
}

async function downloadArchive(url: string, destination: string): Promise<void> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`could not download chrome-headless-shell: HTTP ${response.status}`)
  writeFileSync(destination, Buffer.from(await response.arrayBuffer()))
}

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function endOfCentralDirectory(zip: Buffer): number {
  const earliest = Math.max(0, zip.length - 22 - 65_535)
  for (let offset = zip.length - 22; offset >= earliest; offset -= 1) {
    if (zip.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

function archivePath(root: string, name: string): string {
  const relative = name.replace(/\\/g, '/').replace(/^\/+/, '')
  const parts = relative.split('/').filter(Boolean)
  if (!relative || parts.includes('..')) throw new Error(`unsafe path in chrome archive: ${name}`)
  const target = join(root, ...parts)
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`unsafe path in chrome archive: ${name}`)
  return target
}

function extractEntry(zip: Buffer, centralOffset: number, destination: string): void {
  if (zip.readUInt32LE(centralOffset) !== CENTRAL_SIGNATURE) throw new Error('invalid chrome archive central directory')
  const method = zip.readUInt16LE(centralOffset + 10)
  const compressedSize = zip.readUInt32LE(centralOffset + 20)
  const size = zip.readUInt32LE(centralOffset + 24)
  const nameLength = zip.readUInt16LE(centralOffset + 28)
  const localOffset = zip.readUInt32LE(centralOffset + 42)
  const name = zip.toString('utf8', centralOffset + 46, centralOffset + 46 + nameLength)
  if (zip.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw new Error(`invalid local header for ${name}`)
  const localNameLength = zip.readUInt16LE(localOffset + 26)
  const localExtraLength = zip.readUInt16LE(localOffset + 28)
  const dataStart = localOffset + 30 + localNameLength + localExtraLength
  const compressed = zip.subarray(dataStart, dataStart + compressedSize)
  const data =
    method === 0
      ? Buffer.from(compressed)
      : method === 8
        ? inflateRawSync(compressed)
        : (() => {
            throw new Error(`unsupported compression method ${method} for ${name}`)
          })()
  if (data.length !== size) throw new Error(`size mismatch for ${name}`)
  if (name.endsWith('/')) {
    mkdirSync(archivePath(destination, name), { recursive: true })
    return
  }
  const target = archivePath(destination, name)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, data)
}

function extractZip(zipPath: string, destination: string): void {
  const zip = readFileSync(zipPath)
  const eocd = endOfCentralDirectory(zip)
  if (eocd < 0) throw new Error('invalid chrome archive: no end of central directory')
  const entries = zip.readUInt16LE(eocd + 10)
  let offset = zip.readUInt32LE(eocd + 16)
  for (let index = 0; index < entries; index += 1) {
    extractEntry(zip, offset, destination)
    const nameLength = zip.readUInt16LE(offset + 28)
    const extraLength = zip.readUInt16LE(offset + 30)
    const commentLength = zip.readUInt16LE(offset + 32)
    offset += 46 + nameLength + extraLength + commentLength
  }
}

async function installShell(): Promise<string> {
  if (env('DOOP_CHROME_NO_DOWNLOAD') === '1')
    throw new Error('no Chrome/Chromium found and renderer downloads are disabled (DOOP_CHROME_NO_DOWNLOAD=1)')
  const spec = browserSpec()
  const installDir = join(doopCacheRoot(), 'chrome-headless-shell', CHROME_VERSION, spec.platform)
  const executable = join(installDir, spec.folder, spec.executable)
  if (usable(executable)) return executable
  mkdirSync(installDir, { recursive: true })
  const archive = join(installDir, `${spec.folder}.zip`)
  try {
    if (!existsSync(archive)) await downloadArchive(spec.url, archive)
    const expected = env('DOOP_CHROME_SHA256') ?? ARCHIVE_SHA256[`${CHROME_VERSION}/${spec.platform}`]
    if (expected) {
      const digest = createHash('sha256').update(readFileSync(archive)).digest('hex')
      if (digest !== expected) throw new Error(`chrome-headless-shell archive checksum mismatch: ${digest}`)
    }
    extractZip(archive, installDir)
    rmSync(archive, { force: true })
  } catch (error) {
    rmSync(installDir, { recursive: true, force: true })
    throw error
  }
  if (process.platform !== 'win32') chmodSync(executable, 0o755)
  if (!usable(executable)) throw new Error(`chrome-headless-shell installed but ${executable} is not runnable`)
  return executable
}

let browserPath: Promise<string> | undefined

function resolveBrowserPath(): Promise<string> {
  browserPath ??= (async () => {
    const explicit = [env('DOOP_CHROME_PATH'), env('CHROME_PATH')].find(usable)
    if (explicit) return explicit
    const shell = installedShell()
    if (shell) return shell
    const system = env('DOOP_CHROME_SKIP_SYSTEM') === '1' ? undefined : systemBrowser()
    if (system) return system
    return await installShell()
  })().catch((error: unknown) => {
    browserPath = undefined
    throw error
  })
  return browserPath
}

interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
}

function runCommand(executable: string, args: string[], timeoutMs = RENDER_TIMEOUT_MS): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error(`chrome-headless-shell timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-8000)
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })
}

const escapeAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

function frameResources(canvas: NativeCanvas | undefined) {
  return {
    tokens: canvas?.tokens ?? [],
    themes: canvas ? themesOf(canvas.tokens) : [],
    components: (canvas?.components ?? []).map((component) => ({
      id: component.id,
      name: component.name,
      template: component.template,
      css: component.css,
      head: component.head,
    })),
  }
}

function frameDocument(frame: NativeFrame, canvas: NativeCanvas | undefined, origin: string): string {
  const source = frame.html.trim()
    ? composeFrameHtml(frame.html, frameResources(canvas))
    : '<!doctype html><html><body></body></html>'
  const html = /^\s*<!doctype/i.test(source) ? source : `<!doctype html>${source}`
  if (/<base\s/i.test(html)) return html
  const base = `<base href="${escapeAttribute(`${origin}/`)}">`
  const head = /<head(?=[\s>])[^>]*>/i.exec(html)
  if (head) return `${html.slice(0, head.index + head[0].length)}${base}${html.slice(head.index + head[0].length)}`
  const documentElement = /<html[^>]*>/i.exec(html)
  if (documentElement)
    return `${html.slice(0, documentElement.index + documentElement[0].length)}<head>${base}</head>${html.slice(documentElement.index + documentElement[0].length)}`
  const body = html.replace(/^\s*<!doctype[^>]*>/i, '')
  return `<!doctype html><html><head>${base}</head><body>${body}</body></html>`
}

export type NativeRenderFormat = 'png' | 'jpg' | 'pdf'

export interface NativeRenderOptions {
  format?: NativeRenderFormat
  scale?: number
  quality?: number
  timeoutMs?: number
}

export interface NativeRenderResult {
  data: Buffer
  mime: string
  format: NativeRenderFormat
  width: number
  height: number
  scale: number
}

async function renderWithBrowser(
  executable: string,
  outputPath: string,
  args: string[],
  timeoutMs: number,
): Promise<void> {
  const result = await runCommand(executable, args, timeoutMs)
  if (result.code !== 0 || !existsSync(outputPath)) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`
    throw new Error(`chrome-headless-shell render failed: ${detail}`)
  }
}

export async function renderFrameImage(
  frame: NativeFrame,
  canvas: NativeCanvas | undefined,
  options: NativeRenderOptions = {},
  origin = env('DOOP_NATIVE_ORIGIN') ?? `http://localhost:${env('PORT') ?? 4400}`,
): Promise<NativeRenderResult> {
  const format = options.format ?? 'png'
  const executable = await resolveBrowserPath()
  const directory = mkdtempSync(join(tmpdir(), 'doop-render-'))
  try {
    const framePath = join(directory, 'frame.html')
    const outputPath = join(directory, `frame.${format === 'jpg' ? 'jpg' : format}`)
    writeFileSync(framePath, frameDocument(frame, canvas, origin))
    const width = Math.max(1, Math.round(frame.width))
    const height = Math.max(1, Math.round(frame.height))
    const timeoutMs = options.timeoutMs ?? RENDER_TIMEOUT_MS
    let args: string[]
    let scale = 1
    if (format === 'pdf') {
      const printPath = join(directory, 'print.html')
      writeFileSync(
        printPath,
        `<!doctype html><html><head><style>@page{size:${width}px ${height}px;margin:0}html,body{margin:0}iframe{display:block;border:0;width:${width}px;height:${height}px}</style></head><body><iframe src="frame.html"></iframe></body></html>`,
      )
      args = [
        '--no-first-run',
        `--user-data-dir=${join(directory, 'profile')}`,
        '--headless',
        '--disable-extensions',
        '--disable-gpu',
        '--print-to-pdf=' + outputPath,
        '--no-pdf-header-footer',
        '--virtual-time-budget=1000',
        pathToFileURL(printPath).href,
      ]
    } else {
      const requested = Math.min(4, Math.max(0.1, options.scale ?? 1))
      scale = fullFrameRenderScale({ width, height }, requested)
      const viewportHeight = renderedHeight({ width, height }, scale)
      const quality = Math.min(100, Math.max(1, Math.round(options.quality ?? 90)))
      args = [
        '--no-first-run',
        `--user-data-dir=${join(directory, 'profile')}`,
        '--headless',
        '--disable-extensions',
        '--disable-gpu',
        '--hide-scrollbars',
        `--window-size=${width},${viewportHeight}`,
        `--force-device-scale-factor=${scale}`,
        `--screenshot=${outputPath}`,
        `--screenshot-format=${format === 'jpg' ? 'jpeg' : 'png'}`,
        ...(format === 'jpg' ? [`--screenshot-quality=${quality}`] : []),
        '--virtual-time-budget=1000',
        pathToFileURL(framePath).href,
      ]
    }
    await acquireRenderSlot()
    try {
      await renderWithBrowser(executable, outputPath, args, timeoutMs)
    } finally {
      releaseRenderSlot()
    }
    const pixels = exportPixelSize(
      { width, height: format === 'pdf' ? height : renderedHeight({ width, height }, scale) },
      scale,
    )
    return {
      data: readFileSync(outputPath),
      mime: format === 'pdf' ? 'application/pdf' : format === 'jpg' ? 'image/jpeg' : 'image/png',
      format,
      width: pixels.width,
      height: pixels.height,
      scale,
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

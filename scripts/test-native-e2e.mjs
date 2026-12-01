#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { URLSearchParams } from 'node:url'
import WebSocket from 'ws'

const root = resolve(new URL('..', import.meta.url).pathname)
const cli = join(root, 'public', 'cli', 'doop')
const serverBinary = join(root, 'public', 'native', 'doopd')

const build = (script) => {
  const result = spawnSync(process.execPath, [script], { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`${script} failed`)
}

if (!existsSync(cli) || process.env.DOOP_NATIVE_E2E_BUILD === '1') build('scripts/build-doop-cli-native.mjs')
if (!existsSync(serverBinary) || process.env.DOOP_NATIVE_E2E_BUILD === '1') build('scripts/build-doop-native.mjs')

const port = Number(process.env.DOOP_NATIVE_E2E_PORT ?? 4519)
const origin = `http://127.0.0.1:${port}`
const temp = mkdtempSync(join(tmpdir(), 'doop-native-e2e-'))
const work = join(temp, 'work')
const config = join(temp, 'config')
const data = join(temp, 'doop.sqlite')
mkdirSync(work, { recursive: true })
mkdirSync(join(work, 'designs'), { recursive: true })

const server = spawn(serverBinary, [], {
  cwd: temp,
  env: { ...process.env, PORT: String(port), DOOP_NATIVE_DB: data, DOOP_NATIVE_ORIGIN: origin },
  stdio: ['ignore', 'pipe', 'pipe'],
})
let serverLog = ''
server.stdout.on('data', (chunk) => (serverLog += chunk))
server.stderr.on('data', (chunk) => (serverLog += chunk))

const waitForServer = async () => {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/healthz`)
      if (response.ok) return
    } catch {
      /* the server is not listening yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  throw new Error(`native server did not start\n${serverLog}`)
}

const env = {
  ...process.env,
  XDG_CONFIG_HOME: config,
  DOOP_API_KEY: 'dpk_dev_local',
  DOOP_SERVER: origin,
}

const run = (args, overrides = {}) => {
  const result = spawnSync(cli, [...args, '--json'], { cwd: work, env: { ...env, ...overrides }, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(
      `doop ${args.join(' ')} failed (${result.status})\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    )
  const answer = JSON.parse(result.stdout)
  if (!answer.ok) throw new Error(`doop ${args.join(' ')} refused: ${answer.error}`)
  return answer.data
}

const expect = (condition, message) => {
  if (!condition) throw new Error(message)
}

try {
  await waitForServer()
  const health = await (await fetch(`${origin}/healthz`)).json()
  expect(health.ok === true && health.native === true, 'healthz did not keep the native probe contract')

  const detected = run(['whoami'], { DOOP_SERVER: '', DOOP_LOCAL_SERVERS: origin })
  expect(detected.server === origin, 'CLI did not auto-detect the local native server')

  const state = randomBytes(16).toString('hex')
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const approval = await fetch(`${origin}/api/cli/connect`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ state, challenge, name: 'native-e2e' }),
  })
  expect(approval.status === 200, 'CLI connect approval failed')
  const { code } = await approval.json()
  const exchanged = await fetch(`${origin}/cli/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, verifier }),
  })
  expect(exchanged.status === 200, 'CLI exchange failed')
  const signedIn = await exchanged.json()
  const mintedWhoami = run(['whoami'], { DOOP_API_KEY: signedIn.key })
  expect(mintedWhoami.account.email === 'local@doop.native', 'minted CLI key did not authenticate')

  const whoami = run(['whoami'])
  expect(whoami.server === origin, 'whoami did not resolve the native server')

  const signup = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Native E2E', email: 'native-e2e@example.com', password: 'password123' }),
  })
  expect(signup.status === 200, 'browser email sign-up failed')
  const cookie = signup.headers.get('set-cookie')?.split(';')[0] ?? ''
  expect(cookie.includes('better-auth.session_token='), 'sign-up did not set the better-auth session cookie')
  const me = await fetch(`${origin}/api/me`, { headers: { cookie } })
  expect(me.status === 200 && (await me.json()).email === 'native-e2e@example.com', '/api/me did not use the session')
  const webCanvasAnswer = await fetch(`${origin}/api/canvases`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Browser E2E' }),
  })
  const webCanvas = await webCanvasAnswer.json()
  expect(
    webCanvasAnswer.status === 200 && webCanvas.role === 'edit',
    'browser canvas creation did not return an editable canvas',
  )
  const webFrameAnswer = await fetch(`${origin}/api/canvases/${webCanvas.id}/frames`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Browser frame', html: '<h1>browser</h1>', width: 800, height: 600 }),
  })
  const webFrame = await webFrameAnswer.json()
  expect(webFrameAnswer.status === 200 && webFrame.html === '<h1>browser</h1>', 'browser frame creation failed')
  const browserJoin = await new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/ws`)
    const timer = setTimeout(() => rejectPromise(new Error('browser websocket did not answer init')), 4000)
    socket.on('open', () =>
      socket.send(
        JSON.stringify({
          type: 'join',
          canvasId: webCanvas.id,
          clientId: 'native-e2e',
          name: 'Native E2E',
          kind: 'user',
        }),
      ),
    )
    socket.on('message', (data) => {
      clearTimeout(timer)
      socket.close()
      resolvePromise(JSON.parse(String(data)))
    })
    socket.on('error', rejectPromise)
  })
  expect(
    browserJoin.type === 'init' && browserJoin.canvas.frames.length === 1,
    'browser websocket did not initialize the canvas',
  )

  const rpc = async (method, params = {}) => {
    const response = await fetch(`${origin}/mcp`, {
      method: 'POST',
      headers: { authorization: 'Bearer dpk_dev_local', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
    const payload = await response.json()
    if (payload.error) throw new Error(`MCP ${method} failed: ${payload.error.message}`)
    return payload.result
  }
  const listedTools = await rpc('tools/list')
  const toolNames = listedTools.tools.map((tool) => tool.name).sort()
  expect(toolNames.length === 69, `MCP tools/list exposed ${toolNames.length} tools, expected the 69-tool upstream inventory`)
  for (const name of [
    'create_frame',
    'append_frame_html',
    'edit_frame_html',
    'set_frame_html',
    'list_frame_versions',
    'restore_frame_version',
    'set_canvas_pages',
    'insert_instance',
    'update_instances',
    'generate_image',
    'view_website',
  ])
    expect(toolNames.includes(name), `MCP tools/list is missing ${name}`)
  const toolsByName = Object.fromEntries(listedTools.tools.map((tool) => [tool.name, tool]))
  expect(
    toolsByName.create_frame.inputSchema.required?.includes('html') &&
      toolsByName.append_frame_html.inputSchema.required?.includes('html_chunk') &&
      toolsByName.edit_frame_html.inputSchema.required?.includes('old_str'),
    'MCP frame-writing tools do not expose their upstream input contracts',
  )

  const linked = run(['link', '--create', 'Native E2E'])
  const canvasId = linked.canvas.id
  expect(typeof canvasId === 'string' && canvasId.length > 0, 'link did not create a canvas')

  const socketAnswer = await new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(`${origin.replace(/^http/, 'ws')}/room/${canvasId}`)
    const timer = setTimeout(() => rejectPromise(new Error('websocket room did not answer')), 4000)
    socket.on('message', (data) => {
      clearTimeout(timer)
      socket.close()
      resolvePromise(JSON.parse(String(data)))
    })
    socket.on('error', rejectPromise)
  })
  expect(socketAnswer.type === 'hello', 'websocket room did not send hello')

  writeFileSync(
    join(work, 'designs', 'home.html'),
    '<!doctype html><html><head><title>Home</title><style>h1{color:var(--color-primary)}</style></head><body><h1>Hello native Doop</h1></body></html>',
  )
  const pushed = run(['push', 'designs/home.html'])
  expect(pushed.frames[0]?.outcome === 'created', 'push did not create the frame')

  const pulled = run(['pull'])
  expect(pulled.frames[0]?.outcome === 'up to date', 'pull did not round-trip the frame')

  const frames = run(['frames'])
  expect(frames.frames.length === 1, 'frames did not list the pushed frame')

  writeFileSync(
    join(work, 'designs', 'tokens.json'),
    JSON.stringify({ tokens: [{ name: '--color-primary', type: 'color', value: '#ff0055' }] }),
  )
  const tokens = run(['tokens', 'push', 'designs/tokens.json'])
  expect(tokens.results[0]?.result === 'created', 'tokens push did not create a token')

  const frameId = pushed.frames[0]?.id
  const conflict = await fetch(`${origin}/api/v1/frames/${frameId}/html`, {
    method: 'PUT',
    headers: { authorization: 'Bearer dpk_dev_local', 'if-match': '"999"', 'content-type': 'text/html' },
    body: '<!doctype html><html></html>',
  })
  expect(conflict.status === 409, 'stale frame write was not refused')
  const renderedAnswer = await fetch(`${origin}/api/v1/frames/${frameId}/html?form=rendered`, {
    headers: { authorization: 'Bearer dpk_dev_local' },
  })
  const rendered = await renderedAnswer.text()
  expect(
    rendered.includes('data-doop-tokens') && rendered.includes('--color-primary'),
    'rendered frame did not compose tokens',
  )

  const component = run([
    'call',
    'create_component',
    `canvas_id=${canvasId}`,
    'name=Button',
    'html=<button>Buy</button>',
    'css=button{color:red}',
  ])
  expect(component.result.id?.startsWith('cmp_'), 'create_component did not return an id')

  const pulledComponent = run(['pull'])
  expect(pulledComponent.components[0]?.outcome === 'pulled', 'pull did not write the component')

  writeFileSync(join(work, 'designs', 'pixel.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const assets = run(['asset', 'upload', 'designs/pixel.png'])
  expect(assets.assets[0]?.url?.includes('/a/'), 'asset upload did not return a URL')

  if (process.env.DOOP_NATIVE_E2E_RENDER === '1') {
    const shot = run(['screenshot', 'designs/home.html'])
    const path = shot.file ? resolve(work, shot.file) : ''
    expect(path && existsSync(path), 'screenshot did not write a file')
    const png = readFileSync(path)
    expect(
      png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
      'screenshot was not a PNG',
    )
  }

  console.log('native e2e passed')
} finally {
  server.kill()
  rmSync(temp, { recursive: true, force: true })
}

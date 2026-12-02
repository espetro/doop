import { serve } from '@hono/node-server'
import { Hono, type Context, type HonoRequest } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { composeFrameHtml } from '../../shared/frameCompose.ts'
import { tokensCss, tokensMarkdown, tokensTailwind, isTokenType, themesOf } from '../../shared/designTokens.ts'
import { cliCallbackURL, parseCliConnect, parseCliConnectQuery } from '../../shared/cliConnect.ts'
import { GUIDE_TOPICS, guideFor, type GuideTopic } from '../guide.ts'
import {
  DEFAULT_EXPORT_SCALE,
  exportPixelSize,
  exportScaleSuffix,
  fitExportScale,
  fullFrameRenderScale,
  parseExportScale,
} from '../../shared/exportScale.ts'
import { NodeFallback } from './fallback.ts'
import { renderFrameImage } from './render.ts'
import { id, now, openNativeDb, touchToken } from './db.ts'
import type {
  FrameMeta,
  NativeCanvas,
  NativeComment,
  NativeCommentAnchor,
  NativeComponent,
  NativeFrame,
  NativeToken,
} from './types.ts'
import { NativeRooms } from './ws.ts'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'

// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const PORT = Number(process.env.PORT ?? 4400)
// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const HOST = process.env.HOST ?? '0.0.0.0'
// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const ORIGIN = (process.env.DOOP_NATIVE_ORIGIN ?? `http://localhost:${PORT}`).replace(/\/$/, '')
// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const DEV_KEY = process.env.DOOP_NATIVE_DEV_KEY ?? 'dpk_dev_local'

/* machine-parseable usage metrics: one line per event on stdout, which oxmgr
   captures with timestamps. The sampler in scripts/metrics-summary.mjs reads
   these to compare the native server against an upstream baseline phase. */
const metricsLog = (kind: string, fields: Record<string, string | number>): void => {
  const pairs = Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === 'string' && /\s/.test(value) ? JSON.stringify(value) : value}`)
    .join(' ')
  console.log(`[metrics] ts=${now()} kind=${kind} ${pairs}`)
}

const db = openNativeDb()
// eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
const nativeCookieSecret = process.env.BETTER_AUTH_SECRET ?? randomBytes(32).toString('base64url')
const nodeFallback = new NodeFallback(ORIGIN, nativeCookieSecret)
db.ensureKey(DEV_KEY, 'loopback development key')
const rooms = new NativeRooms()

interface Authed {
  key: string
  name: string
}

interface McpResource {
  uri: string
  mimeType: string
  blob: string
}

interface McpContent {
  type: string
  text?: string
  data?: string
  mimeType?: string
  resource?: McpResource
}

interface McpResult {
  content: McpContent[]
  isError?: boolean
}

const json = (value: unknown): McpResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })
const text = (value: string): McpResult => ({ content: [{ type: 'text', text: value }] })
const failure = (message: string): McpResult => ({
  content: [{ type: 'text', text: `Error: ${message}` }],
  isError: true,
})
const imageResult = (data: Buffer, mime: string, note: string): McpResult => ({
  content: [
    { type: 'image', data: data.toString('base64'), mimeType: mime },
    { type: 'text', text: note },
  ],
})
const pdfResult = (data: Buffer, canvasId: string, fileName: string): McpResult => ({
  content: [
    {
      type: 'resource',
      resource: {
        uri: `doop://canvas/${canvasId}/${encodeURIComponent(fileName)}`,
        mimeType: 'application/pdf',
        blob: data.toString('base64'),
      },
    },
    {
      type: 'text',
      text: JSON.stringify({
        file_name: fileName,
        bytes: data.length,
        pages: 1,
        note: 'The PDF is the embedded application/pdf resource (base64). Save it to disk as the file name above; the page is one frame at its own size, text stays selectable.',
      }),
    },
  ],
})

const authOf = (header: string | undefined): Authed | undefined => {
  const secret = header?.startsWith('Bearer ') ? header.slice(7) : ''
  const key = secret ? db.keyFor(secret) : undefined
  return key ? { key: key.key, name: key.name } : undefined
}

const iso = (ms: number) => new Date(ms).toISOString()

const metaOf = (frame: NativeFrame): FrameMeta => ({
  id: frame.id,
  name: frame.name,
  ...(frame.pageId ? { pageId: frame.pageId } : {}),
  width: frame.width,
  height: frame.height,
  approvalStatus: frame.approvalStatus,
  updatedAt: iso(frame.updatedAt),
  updatedBy: frame.updatedBy,
  version: String(frame.version),
})

const frameSummary = (frame: NativeFrame) => ({
  id: frame.id,
  name: frame.name,
  ...(frame.pageId ? { pageId: frame.pageId } : {}),
  width: frame.width,
  height: frame.height,
  approvalStatus: frame.approvalStatus,
  updatedAt: iso(frame.updatedAt),
  updatedBy: frame.updatedBy,
  htmlBytes: Buffer.byteLength(frame.html),
  ...(frame.hidden ? { hidden: true } : {}),
})

const canvasInfo = (canvas: NativeCanvas) => ({
  id: canvas.id,
  name: canvas.name,
  pages: canvas.pages,
  frames: db.framesOf(canvas.id).map(frameSummary),
})

const componentDoc = (component: NativeComponent) => ({
  id: component.id,
  name: component.name,
  ...(component.description ? { description: component.description } : {}),
  rev: component.rev,
  props: component.props,
  template: component.template,
  css: component.css || null,
  main_frame_id: component.mainFrameId ?? null,
})

const saveCanvas = (canvas: NativeCanvas) => {
  canvas.updatedAt = now()
  db.saveCanvas(canvas)
  rooms.broadcast(canvas.id, { type: 'canvas', canvas: canvasInfo(canvas) })
}

const normalizeToken = (
  input: Record<string, unknown>,
  index: number,
  agent: string,
  existing?: NativeToken,
): NativeToken | string => {
  const name = typeof input.name === 'string' ? input.name : ''
  if (!name.startsWith('--')) return `token name must start with --`
  const typeValue = typeof input.type === 'string' ? input.type : existing?.type
  if (!isTokenType(typeValue)) return `${name}: type must be a design token type`
  const themes: Record<string, string> = { ...(existing?.themes ?? {}) }
  if (input.themes && typeof input.themes === 'object' && !Array.isArray(input.themes)) {
    for (const [theme, value] of Object.entries(input.themes as Record<string, unknown>)) {
      if (value === null) delete themes[theme]
      else themes[theme] = String(value)
    }
  }
  return {
    name,
    type: typeValue,
    value: String(input.value ?? existing?.value ?? ''),
    ...(Object.keys(themes).length ? { themes } : {}),
    ...(typeof input.description === 'string'
      ? { description: input.description }
      : existing?.description
        ? { description: existing.description }
        : {}),
    order: existing?.order ?? index,
    updatedAt: now(),
    updatedBy: agent,
  }
}

const noCanvas = (canvasId: unknown) => failure(`no canvas ${String(canvasId)}`)
const noFrame = (frameId: unknown) => failure(`no frame ${String(frameId)}`)

const requireCanvas = (canvasId: unknown) => (typeof canvasId === 'string' ? db.getCanvas(canvasId) : undefined)

const canvasForFrame = (frame: NativeFrame) => db.getCanvas(frame.canvasId)

const renderError = (error: unknown) =>
  failure(`render failed: ${error instanceof Error ? error.message : String(error)}`)

const safeFileName = (value: string) => value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'frame'

const componentPreviewHtml = (component: NativeComponent): string => {
  const style = component.css.trim() ? `<style>${component.css}</style>` : ''
  const head = [...component.head.filter(Boolean), ...(style ? [style] : [])].join('\n')
  const source = component.template.trim()
  if (/^\s*<!doctype/i.test(source) || /<html[\s>]/i.test(source)) {
    if (/<\/head\s*>/i.test(source)) return source.replace(/<\/head\s*>/i, `${head}</head>`)
    const openingHead = /<head(?=[\s>])[^>]*>/i.exec(source)
    if (openingHead)
      return `${source.slice(0, openingHead.index + openingHead[0].length)}${head}${source.slice(openingHead.index + openingHead[0].length)}`
    const openingHtml = /<html[^>]*>/i.exec(source)
    if (openingHtml)
      return `${source.slice(0, openingHtml.index + openingHtml[0].length)}<head>${head}</head>${source.slice(openingHtml.index + openingHtml[0].length)}`
    const openingBody = /<body(?=[\s>])[^>]*>/i.exec(source)
    if (openingBody)
      return `${source.slice(0, openingBody.index)}<head>${head}</head>${source.slice(openingBody.index)}`
    return `<!doctype html><html><head>${head}</head><body>${source.replace(/^\s*<!doctype[^>]*>/i, '')}</body></html>`
  }
  return `<!doctype html><html><head>${head}</head><body>${source}</body></html>`
}

interface Tool {
  description: string
  inputSchema?: Record<string, unknown>
  run(args: Record<string, unknown>, agent: Authed): unknown
}

const schema = (properties: Record<string, unknown>, required: string[] = []): Record<string, unknown> => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const stringSchema = (description: string) => ({ type: 'string', description })
const numberSchema = (description: string) => ({ type: 'number', description })

const unsupported = (tool: string, reason: string) => json({ unsupported: true, tool, reason })

const saveWrittenFrame = (frame: NativeFrame, agent: Authed, type: 'frame:created' | 'frame:updated') => {
  db.saveFrame(frame)
  rooms.broadcast(frame.canvasId, { type, frame: wireFrame(frame), actor: broadcastActor(agent) })
}

const tools: Record<string, Tool> = {
  get_guide: {
    description: 'Read the Doop agent guide',
    run: (args) => {
      const requested = typeof args.topic === 'string' ? args.topic : 'doop-instructions'
      const topic = (GUIDE_TOPICS as readonly string[]).includes(requested)
        ? (requested as GuideTopic)
        : 'doop-instructions'
      return text(guideFor(topic))
    },
  },
  get_profile: {
    description: 'The connected account',
    run: (_args, agent) =>
      json({ id: 'native-user', name: agent.name.replace(/^doop CLI on /, ''), email: 'local@doop.native' }),
  },
  list_canvases: {
    description: 'List canvases',
    run: () => json(db.listCanvases()),
  },
  create_canvas: {
    description: 'Create a canvas',
    run: (args) => {
      const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'Untitled canvas'
      const canvas = db.createCanvas(name)
      return json({ id: canvas.id, name: canvas.name })
    },
  },
  get_canvas: {
    description: 'Read a canvas and its frames',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      return canvas ? json(canvasInfo(canvas)) : noCanvas(args.canvas_id)
    },
  },
  set_status: {
    description: 'Set the agent status shown on the canvas',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const status = typeof args.status === 'string' && args.status ? args.status : null
      if (status) canvas.statuses[agent.name] = status
      else delete canvas.statuses[agent.name]
      saveCanvas(canvas)
      return json({ status })
    },
  },
  get_tokens: {
    description: 'Read design tokens',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const format = typeof args.format === 'string' ? args.format : 'json'
      if (format === 'css') return text(tokensCss(canvas.tokens))
      if (format === 'tailwind') return text(tokensTailwind(canvas.tokens))
      if (format === 'markdown') return text(tokensMarkdown(canvas.tokens))
      return json({ tokens: canvas.tokens })
    },
  },
  create_tokens: {
    description: 'Create design tokens',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const list = Array.isArray(args.tokens) ? args.tokens : []
      const results = []
      for (const [index, value] of list.entries()) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) {
          results.push({ name: '', result: 'error', message: 'not a token object' })
          continue
        }
        const token = normalizeToken(value as Record<string, unknown>, canvas.tokens.length + index, agent.name)
        if (typeof token === 'string')
          results.push({ name: String((value as Record<string, unknown>).name ?? ''), result: 'error', message: token })
        else {
          touchToken(canvas.tokens, token)
          results.push({ name: token.name, result: 'created' })
        }
      }
      saveCanvas(canvas)
      return json({ results })
    },
  },
  set_tokens: {
    description: 'Update or delete design tokens',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const list = Array.isArray(args.tokens) ? args.tokens : []
      const results = []
      for (const value of list) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const input = value as Record<string, unknown>
        const name = typeof input.name === 'string' ? input.name : ''
        const index = canvas.tokens.findIndex((token) => token.name === name)
        if (input.delete === true) {
          if (index >= 0) canvas.tokens.splice(index, 1)
          results.push({ name, result: 'deleted' })
          continue
        }
        const token = normalizeToken(
          input,
          index >= 0 ? (canvas.tokens[index]?.order ?? 0) : canvas.tokens.length,
          agent.name,
          index >= 0 ? canvas.tokens[index] : undefined,
        )
        if (typeof token === 'string') results.push({ name, result: 'error', message: token })
        else {
          touchToken(canvas.tokens, token)
          results.push({ name, result: 'updated' })
        }
      }
      saveCanvas(canvas)
      return json({ results })
    },
  },
  list_components: {
    description: 'List components',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      return json({ components: canvas.components.map((component) => ({ id: component.id, name: component.name })) })
    },
  },
  get_component: {
    description: 'Read a component',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const ref = String(args.component ?? '')
      const component = canvas.components.find(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      return component ? json(componentDoc(component)) : failure(`no component ${ref}`)
    },
  },
  create_component: {
    description: 'Create a component',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const at = now()
      const component: NativeComponent = {
        id: id('cmp'),
        canvasId: canvas.id,
        name: String(args.name ?? 'Component'),
        description: String(args.description ?? ''),
        rev: 1,
        props: Array.isArray(args.props) ? args.props : [],
        template: String(args.html ?? '<div></div>'),
        css: String(args.css ?? ''),
        head: [],
        createdAt: at,
        updatedAt: at,
      }
      canvas.components.push(component)
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'component', component: componentDoc(component), by: agent.name })
      return json({ component: { id: component.id }, id: component.id })
    },
  },
  update_component: {
    description: 'Update a component',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const ref = String(args.component ?? '')
      const component = canvas.components.find(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      if (!component) return failure(`no component ${ref}`)
      if (typeof args.expected_rev === 'number' && args.expected_rev !== component.rev)
        return failure(`${component.name} changed on the canvas; read it again before writing`)
      if (typeof args.expected_name === 'string' && args.expected_name !== component.name)
        return failure(`${component.name} changed on the canvas; read it again before writing`)
      if (typeof args.expected_description === 'string' && args.expected_description !== component.description)
        return failure(`${component.name} changed on the canvas; read it again before writing`)
      if (typeof args.name === 'string') component.name = args.name
      if (typeof args.description === 'string') component.description = args.description
      if (Array.isArray(args.props)) component.props = args.props
      let contentChanged = false
      if (typeof args.html === 'string') {
        component.template = args.html
        contentChanged = true
      }
      if (typeof args.css === 'string') {
        component.css = args.css
        contentChanged = true
      }
      if (contentChanged) component.rev += 1
      component.updatedAt = now()
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'component', component: componentDoc(component), by: agent.name })
      return json({ ok: true, rev: component.rev })
    },
  },
  get_comments: {
    description: 'List open comments',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      return json(
        db.listComments(
          canvas.id,
          typeof args.frame_id === 'string' ? args.frame_id : undefined,
          args.include_resolved === true,
        ),
      )
    },
  },
  reply_to_comment: {
    description: 'Reply to a comment thread',
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const parentId = typeof args.comment_id === 'string' ? args.comment_id : ''
      const body = typeof args.text === 'string' ? args.text : typeof args.body === 'string' ? args.body : ''
      if (!parentId || !body) return failure('comment_id and text are required')
      const reply = db.addComment(canvas.id, body, agent.name, parentId)
      if (!reply) return failure('thread resolved, missing or empty text')
      broadcastComment(reply)
      return json(reply)
    },
  },
  get_feedback: {
    description: 'Claim open human feedback',
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      return json({ feedback: [], note: 'No open feedback requests right now.' })
    },
  },
  upload_asset: {
    description: 'Upload an image asset',
    run: async (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      if (args.local_file === true) {
        const ticket = db.createTicket(canvas.id)
        return json({
          ok: true,
          upload_url: `${ORIGIN}/u/${ticket.token}`,
          command: `curl -sS -T "<path-to-your-file>" ${ORIGIN}/u/${ticket.token}`,
          expires_at: iso(ticket.expiresAt),
        })
      }
      if (typeof args.source_url === 'string') {
        const response = await fetch(args.source_url)
        if (!response.ok) return failure(`could not fetch ${args.source_url}: ${response.status}`)
        const bytes = Buffer.from(await response.arrayBuffer())
        const asset = db.saveAsset(
          canvas.id,
          sniffMime(bytes, response.headers.get('content-type') ?? 'application/octet-stream'),
          bytes,
        )
        return json({ url: `${ORIGIN}/a/${asset.id}`, mime: asset.mime, size_bytes: bytes.length })
      }
      if (typeof args.data === 'string') {
        const data = args.data.includes(',') ? args.data.slice(args.data.indexOf(',') + 1) : args.data
        const mimeMatch = /^data:([^;,]+)/.exec(args.data)
        const bytes = Buffer.from(data, 'base64')
        const asset = db.saveAsset(canvas.id, sniffMime(bytes, mimeMatch?.[1] ?? 'application/octet-stream'), bytes)
        return json({ url: `${ORIGIN}/a/${asset.id}`, mime: asset.mime, size_bytes: bytes.length })
      }
      return failure('provide exactly one of source_url, local_file=true, or data')
    },
  },
  inspect_frame: {
    description: 'Inspect a rendered frame',
    run: (args) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      return json({
        problems: [],
        width: frame.width,
        height: frame.height,
        note: 'Native proof returns frame metadata only; use get_frame_screenshot for rendered pixels.',
      })
    },
  },
  get_frame: {
    description: 'Read one frame and its HTML',
    inputSchema: schema({ frame_id: stringSchema('Frame id') }, ['frame_id']),
    run: (args) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      return json(wireFrame(frame))
    },
  },
  create_frame: {
    description: 'Create a frame on a canvas',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        pageId: stringSchema('Target page id'),
        name: stringSchema('Frame title'),
        html: stringSchema('Complete HTML or fragment'),
        x: numberSchema('Canvas x position'),
        y: numberSchema('Canvas y position'),
        width: numberSchema('Frame width, default 640'),
        height: numberSchema('Frame height, default 480'),
      },
      ['canvas_id', 'name', 'html'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const page = canvas.pages.find((entry) => entry.id === args.pageId) ?? canvas.pages[0]
      if (!page) return failure('canvas has no page')
      const at = now()
      const siblings = db.framesOf(canvas.id)
      const frame: NativeFrame = {
        id: id('f'),
        canvasId: canvas.id,
        pageId: page.id,
        name: String(args.name ?? 'Frame'),
        x:
          typeof args.x === 'number'
            ? args.x
            : siblings.reduce((right, entry) => Math.max(right, entry.x + entry.width), 0) + (siblings.length ? 80 : 0),
        y: typeof args.y === 'number' ? args.y : 0,
        width: typeof args.width === 'number' ? args.width : 640,
        height: typeof args.height === 'number' ? args.height : 480,
        html: String(args.html ?? ''),
        approvalStatus: 'draft',
        hidden: false,
        version: 1,
        createdAt: at,
        updatedAt: at,
        updatedBy: agent.name,
      }
      saveWrittenFrame(frame, agent, 'frame:created')
      saveCanvas(canvas)
      return json({ frame: wireFrame(frame), frame_id: frame.id })
    },
  },
  update_frame: {
    description: 'Rename, move, resize, or change a frame page',
    inputSchema: schema(
      {
        frame_id: stringSchema('Frame id'),
        pageId: stringSchema('Page id'),
        name: stringSchema('Frame title'),
        x: numberSchema('Canvas x position'),
        y: numberSchema('Canvas y position'),
        width: numberSchema('Frame width'),
        height: numberSchema('Frame height'),
        locked: { type: 'boolean', description: 'Locking is not yet stored natively' },
        rotation: numberSchema('Rotation is not yet stored natively'),
      },
      ['frame_id'],
    ),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      if (typeof args.name === 'string') frame.name = args.name
      if (typeof args.pageId === 'string') frame.pageId = args.pageId
      for (const key of ['x', 'y', 'width', 'height'] as const)
        if (typeof args[key] === 'number' && Number.isFinite(args[key])) frame[key] = args[key] as number
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      saveWrittenFrame(frame, agent, 'frame:updated')
      return json({
        frame: wireFrame(frame),
        warnings:
          args.locked !== undefined || args.rotation !== undefined
            ? ['locked and rotation are not yet stored in the native data plane']
            : [],
      })
    },
  },
  delete_frame: {
    description: 'Delete a frame',
    inputSchema: schema({ frame_id: stringSchema('Frame id') }, ['frame_id']),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      db.deleteFrame(frame.id)
      rooms.broadcast(frame.canvasId, { type: 'frame:deleted', frameId: frame.id, actor: broadcastActor(agent) })
      return json({ ok: true, frame_id: frame.id })
    },
  },
  set_frame_html: {
    description: 'Replace a frame HTML document',
    inputSchema: schema({ frame_id: stringSchema('Frame id'), html: stringSchema('Complete replacement HTML') }, [
      'frame_id',
      'html',
    ]),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      frame.html = String(args.html ?? '')
      frame.version += 1
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      saveWrittenFrame(frame, agent, 'frame:updated')
      return json({ ok: true, frame: wireFrame(frame) })
    },
  },
  append_frame_html: {
    description: 'Stream HTML into a frame section by section',
    inputSchema: schema(
      {
        frame_id: stringSchema('Frame id'),
        html_chunk: stringSchema('The next HTML chunk'),
        start: { type: 'boolean', description: 'Clear the frame first' },
        done: { type: 'boolean', description: 'End the live stream' },
      },
      ['frame_id', 'html_chunk'],
    ),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      const chunk = String(args.html_chunk ?? '')
      frame.html = `${args.start === true ? '' : frame.html}${chunk}`
      if (args.done === true || args.start === true) frame.version += 1
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      saveWrittenFrame(frame, agent, 'frame:updated')
      rooms.broadcast(frame.canvasId, {
        type: 'frame:streaming',
        frameId: frame.id,
        active: args.done !== true,
        actor: broadcastActor(agent),
      })
      return json({ ok: true, streaming: args.done !== true, htmlBytes: frame.html.length })
    },
  },
  edit_frame_html: {
    description: 'Edit a frame HTML document in place',
    inputSchema: schema(
      {
        frame_id: stringSchema('Frame id'),
        old_str: stringSchema('Exact text to find; it must occur exactly once'),
        new_str: stringSchema('Replacement text'),
      },
      ['frame_id', 'old_str', 'new_str'],
    ),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      const oldText = String(args.old_str ?? '')
      const first = frame.html.indexOf(oldText)
      if (!oldText || first < 0 || frame.html.indexOf(oldText, first + oldText.length) >= 0)
        return failure('old_str must occur exactly once in the frame HTML')
      frame.html = `${frame.html.slice(0, first)}${String(args.new_str ?? '')}${frame.html.slice(first + oldText.length)}`
      frame.version += 1
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      saveWrittenFrame(frame, agent, 'frame:updated')
      return json({ ok: true, frame: wireFrame(frame) })
    },
  },
  list_frame_versions: {
    description: 'List stored versions of a frame',
    inputSchema: schema({ frame_id: stringSchema('Frame id') }, ['frame_id']),
    run: (args) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      return json({ versions: db.frameVersions(frame.id) })
    },
  },
  restore_frame_version: {
    description: 'Restore a stored frame HTML version',
    inputSchema: schema({ frame_id: stringSchema('Frame id'), version: numberSchema('Version number') }, [
      'frame_id',
      'version',
    ]),
    run: (args, agent) => {
      if (typeof args.frame_id !== 'string' || typeof args.version !== 'number')
        return failure('frame_id and version are required')
      const frame = db.restoreFrameVersion(args.frame_id, args.version)
      if (!frame) return failure('no such frame version')
      frame.updatedBy = agent.name
      db.saveFrame(frame)
      rooms.broadcast(frame.canvasId, { type: 'frame:updated', frame: wireFrame(frame), actor: broadcastActor(agent) })
      return json({ ok: true, frame: wireFrame(frame) })
    },
  },
  set_frame_approval: {
    description: 'Set frame approval state',
    inputSchema: schema(
      { frame_id: stringSchema('Frame id'), status: { type: 'string', enum: ['ready_for_dev', 'draft'] } },
      ['frame_id', 'status'],
    ),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      frame.approvalStatus = args.status === 'ready_for_dev' ? 'ready_for_dev' : 'draft'
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      db.saveFrame(frame)
      rooms.broadcast(frame.canvasId, { type: 'frame:updated', frame: wireFrame(frame), actor: broadcastActor(agent) })
      return json({ ok: true, approval: wireApproval(frame.approvalStatus) })
    },
  },
  update_canvas: {
    description: 'Rename a canvas',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id'), name: stringSchema('New canvas name') }, [
      'canvas_id',
      'name',
    ]),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      if (typeof args.name !== 'string' || !args.name.trim()) return failure('name is required')
      canvas.name = args.name.trim()
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'canvas:renamed', name: canvas.name, actor: broadcastActor(agent) })
      return json({ ok: true, canvas: wireCanvas(canvas) })
    },
  },
  create_canvas_page: {
    description: 'Create a canvas page',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id'), name: stringSchema('Page name') }, [
      'canvas_id',
      'name',
    ]),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const page = {
        id: id('p'),
        name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : `Page ${canvas.pages.length + 1}`,
      }
      canvas.pages.push(page)
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'canvas:pages', pages: canvas.pages, actor: broadcastActor(agent) })
      return json({ page, pages: canvas.pages })
    },
  },
  set_canvas_pages: {
    description: 'Replace the ordered canvas page list',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        pages: { type: 'array', items: { type: 'object' }, description: 'Ordered page objects' },
        expectedPages: {
          type: 'array',
          items: { type: 'object' },
          description: 'Optional optimistic concurrency check',
        },
      },
      ['canvas_id', 'pages'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      if (!Array.isArray(args.pages) || !args.pages.length) return failure('pages must be a non-empty array')
      if (
        Array.isArray(args.expectedPages) &&
        JSON.stringify(args.expectedPages.map((page) => (page as { id?: unknown }).id)) !==
          JSON.stringify(canvas.pages.map((page) => page.id))
      )
        return failure('the pages changed on the canvas; read them again before writing')
      const pages = []
      for (const [index, value] of args.pages.entries()) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return failure('every page must be an object')
        const input = value as Record<string, unknown>
        pages.push({
          id: typeof input.id === 'string' && input.id ? input.id : id('p'),
          name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : `Page ${index + 1}`,
          ...(typeof input.startFrameId === 'string' ? { startFrameId: input.startFrameId } : {}),
          ...(typeof input.background === 'string' ? { background: input.background } : {}),
        })
      }
      canvas.pages = pages
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'canvas:pages', pages: canvas.pages, actor: broadcastActor(agent) })
      return json({ pages: canvas.pages })
    },
  },
  resolve_comment: {
    description: 'Resolve a comment thread',
    inputSchema: schema({ comment_id: stringSchema('Comment id') }, ['comment_id']),
    run: (args) => {
      const comment = typeof args.comment_id === 'string' ? db.resolveComment(args.comment_id) : undefined
      if (!comment) return failure(`no comment ${String(args.comment_id)}`)
      for (const entry of db.commentThread(comment)) broadcastComment(entry)
      return json({ ok: true, comment })
    },
  },
  list_guidelines: {
    description: 'List design guideline documents',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id') }, ['canvas_id']),
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      return canvas ? json({ guidelines: canvas.guidelines }) : noCanvas(args.canvas_id)
    },
  },
  get_guidelines: {
    description: 'Read design guideline documents',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id'), name: stringSchema('Optional document slug') }, [
      'canvas_id',
    ]),
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const name = typeof args.name === 'string' ? args.name : undefined
      const guidelines = name
        ? canvas.guidelines.filter((entry) => (entry as { name?: unknown }).name === name)
        : canvas.guidelines
      return json({ guidelines })
    },
  },
  set_guidelines: {
    description: 'Create, replace, or delete a design guideline document',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        name: stringSchema('Document slug'),
        markdown: stringSchema('Replacement markdown; empty deletes'),
        title: stringSchema('Display title'),
      },
      ['canvas_id', 'name', 'markdown'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const name = typeof args.name === 'string' ? args.name : ''
      const markdown = typeof args.markdown === 'string' ? args.markdown : ''
      if (!name) return failure('name is required')
      const existing = canvas.guidelines.findIndex((entry) => (entry as { name?: unknown }).name === name)
      if (!markdown) {
        if (existing >= 0) canvas.guidelines.splice(existing, 1)
      } else {
        const prior = existing >= 0 ? (canvas.guidelines[existing] as Record<string, unknown>) : {}
        const doc = {
          ...prior,
          name,
          title: typeof args.title === 'string' && args.title ? args.title : (prior.title ?? name),
          markdown,
          updatedAt: now(),
          updatedBy: agent.name,
        }
        if (existing >= 0) canvas.guidelines[existing] = doc
        else canvas.guidelines.push(doc)
      }
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'guidelines', guidelines: canvas.guidelines, actor: broadcastActor(agent) })
      return json({ ok: true, guidelines: canvas.guidelines })
    },
  },
  save_decision: {
    description: 'Save a design decision',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id'), decision: stringSchema('Decision and rationale') }, [
      'canvas_id',
      'decision',
    ]),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const decision = typeof args.decision === 'string' ? args.decision.trim() : ''
      if (!decision) return failure('decision is required')
      canvas.guidelines.push({ kind: 'decision', id: id('decision'), decision, at: now(), by: agent.name })
      saveCanvas(canvas)
      return json({ ok: true })
    },
  },
  set_token_themes: {
    description: 'Set token theme order and rename themes',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        themes: { type: 'array', items: { type: 'string' }, description: 'Theme names in display order' },
        renames: { type: 'array', items: { type: 'object' }, description: 'Theme renames' },
      },
      ['canvas_id', 'themes'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      if (!Array.isArray(args.themes)) return failure('themes must be an array')
      const renames = new Map<string, string>()
      if (Array.isArray(args.renames))
        for (const value of args.renames) {
          if (!value || typeof value !== 'object') continue
          const input = value as Record<string, unknown>
          if (typeof input.from === 'string' && typeof input.to === 'string') renames.set(input.from, input.to)
        }
      for (const token of canvas.tokens) {
        if (!token.themes) continue
        const renamed: Record<string, string> = {}
        for (const [theme, value] of Object.entries(token.themes)) renamed[renames.get(theme) ?? theme] = value
        token.themes = renamed
        token.updatedAt = now()
        token.updatedBy = agent.name
      }
      canvas.tokenThemes = args.themes.filter((theme): theme is string => typeof theme === 'string')
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, {
        type: 'tokens',
        tokens: canvas.tokens,
        tokenThemes: canvas.tokenThemes,
        actor: broadcastActor(agent),
      })
      return json({ ok: true, themes: canvas.tokenThemes })
    },
  },
  set_page_background: {
    description: 'Set a canvas page background',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        pageId: stringSchema('Page id'),
        background: stringSchema('CSS color/background or empty to clear'),
      },
      ['canvas_id', 'pageId'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const page = canvas.pages.find((entry) => entry.id === args.pageId)
      if (!page) return failure('no such page')
      if (typeof args.background === 'string' && args.background) page.background = args.background
      else delete page.background
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'canvas:pages', pages: canvas.pages, actor: broadcastActor(agent) })
      return json({ ok: true, pages: canvas.pages })
    },
  },
  get_prototype: {
    description: 'Read prototype start frames',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id') }, ['canvas_id']),
    run: (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      return json({
        pages: canvas.pages.map((page) => ({ id: page.id, name: page.name, startFrameId: page.startFrameId ?? null })),
      })
    },
  },
  set_prototype_start: {
    description: 'Set or clear a page prototype start frame',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Canvas id'),
        pageId: stringSchema('Page id'),
        frame_id: { type: ['string', 'null'], description: 'Start frame id or null' },
      },
      ['canvas_id', 'frame_id'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (typeof args.frame_id === 'string' && !frame) return noFrame(args.frame_id)
      const page = canvas.pages.find(
        (entry) => entry.id === (typeof args.pageId === 'string' ? args.pageId : frame?.pageId),
      )
      if (!page) return failure('no such page')
      if (typeof args.frame_id === 'string') page.startFrameId = args.frame_id
      else delete page.startFrameId
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'canvas:pages', pages: canvas.pages, actor: broadcastActor(agent) })
      return json({ ok: true, pages: canvas.pages })
    },
  },
  create_components: {
    description: 'Create several components',
    inputSchema: schema(
      { canvas_id: stringSchema('Canvas id'), components: { type: 'array', items: { type: 'object' } } },
      ['canvas_id', 'components'],
    ),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      if (!Array.isArray(args.components)) return failure('components must be an array')
      const created = []
      for (const value of args.components) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        const input = value as Record<string, unknown>
        const at = now()
        const component: NativeComponent = {
          id: id('cmp'),
          canvasId: canvas.id,
          name: String(input.name ?? 'Component'),
          description: String(input.description ?? ''),
          rev: 1,
          props: Array.isArray(input.props) ? input.props : [],
          template: String(input.html ?? input.template ?? '<div></div>'),
          css: String(input.css ?? ''),
          head: [],
          createdAt: at,
          updatedAt: at,
        }
        canvas.components.push(component)
        created.push({ id: component.id, name: component.name })
      }
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'component', actor: broadcastActor(agent) })
      return json({ components: created })
    },
  },
  delete_component: {
    description: 'Delete a component',
    inputSchema: schema({ canvas_id: stringSchema('Canvas id'), component: stringSchema('Component id or name') }, [
      'canvas_id',
      'component',
    ]),
    run: (args, agent) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const ref = String(args.component ?? '')
      const index = canvas.components.findIndex(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      if (index < 0) return failure(`no component ${ref}`)
      const [component] = canvas.components.splice(index, 1)
      saveCanvas(canvas)
      rooms.broadcast(canvas.id, { type: 'component', deleted: component?.id, actor: broadcastActor(agent) })
      return json({ ok: true, id: component?.id })
    },
  },
  get_reference: {
    description: 'Read a design reference',
    run: () =>
      unsupported('get_reference', 'reference capture and storage are not implemented in the native data plane yet'),
  },
  take_repo_cards: {
    description: 'Take repository automation cards',
    run: () =>
      unsupported(
        'take_repo_cards',
        'repository cards belong to the upstream automation service; use the system-node fallback HTTP API',
      ),
  },
  read_repo_files: {
    description: 'Read files for a repository card',
    run: () => unsupported('read_repo_files', 'repository-card file access belongs to the upstream automation service'),
  },
  finish_repo_card: {
    description: 'Finish a repository automation card',
    run: () => unsupported('finish_repo_card', 'repository cards belong to the upstream automation service'),
  },
  search_inspiration: {
    description: 'Search design inspiration',
    run: () =>
      unsupported('search_inspiration', 'the upstream inspiration service is external to the local native server'),
  },
  export_layer: {
    description: 'Export one layer of a frame as an image',
    run: () =>
      unsupported(
        'export_layer',
        'layer-level rendering is not implemented in the native renderer yet; export_frame is available',
      ),
  },
  generate_image: {
    description: 'Generate an image',
    run: () =>
      unsupported('generate_image', 'image generation requires upstream model-provider credentials and services'),
  },
  search_images: {
    description: 'Search stock photos',
    run: () => unsupported('search_images', 'stock-photo search requires upstream external-service credentials'),
  },
  search_icons: {
    description: 'Search icons',
    run: () => unsupported('search_icons', 'icon search requires upstream external-service access'),
  },
  search_logos: {
    description: 'Search company logos',
    run: () => unsupported('search_logos', 'logo search requires upstream external-service access'),
  },
  view_website: {
    description: 'Inspect a website',
    run: () => unsupported('view_website', 'browser-based website inspection is outside the native renderer'),
  },
  import_webpage: {
    description: 'Import a webpage as a design',
    run: () => unsupported('import_webpage', 'browser-based webpage import is outside the native renderer'),
  },
  insert_instance: {
    description: 'Insert a component instance into frame HTML',
    inputSchema: schema(
      {
        frame_id: stringSchema('Frame id'),
        component: stringSchema('Component name or id'),
        html_chunk: stringSchema('Optional serialized doop-use element'),
      },
      ['frame_id', 'component'],
    ),
    run: (args, agent) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      const canvas = db.getCanvas(frame.canvasId)
      const ref = String(args.component ?? '')
      const component = canvas?.components.find(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      if (!component) return failure(`no component ${ref}`)
      const insertion =
        typeof args.html_chunk === 'string' && args.html_chunk.includes('<doop-use')
          ? args.html_chunk
          : `<doop-use component="${component.name}"></doop-use>`
      frame.html = `${frame.html}\n${insertion}`
      frame.version += 1
      frame.updatedAt = now()
      frame.updatedBy = agent.name
      saveWrittenFrame(frame, agent, 'frame:updated')
      return json({ ok: true, component: { id: component.id, name: component.name }, frame: wireFrame(frame) })
    },
  },
  update_instances: {
    description: 'Update component instances',
    run: () =>
      unsupported(
        'update_instances',
        'sparse component-instance overrides are not represented in the native component model yet',
      ),
  },
  restore_component: {
    description: 'Restore a deleted component',
    run: () =>
      unsupported(
        'restore_component',
        'native component deletion is currently durable and does not keep restorable tombstones',
      ),
  },
  restore_component_version: {
    description: 'Restore a component revision',
    run: () => unsupported('restore_component_version', 'native components do not store revision history yet'),
  },
  import_component: {
    description: 'Copy a component from another canvas',
    inputSchema: schema(
      {
        canvas_id: stringSchema('Target canvas id'),
        from_canvas_id: stringSchema('Source canvas id'),
        component: stringSchema('Component name or id'),
      },
      ['canvas_id', 'from_canvas_id', 'component'],
    ),
    run: (args, agent) => {
      const target = requireCanvas(args.canvas_id)
      const source = requireCanvas(args.from_canvas_id)
      if (!target) return noCanvas(args.canvas_id)
      if (!source) return noCanvas(args.from_canvas_id)
      const ref = String(args.component ?? '')
      const sourceComponent = source.components.find(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      if (!sourceComponent) return failure(`no component ${ref}`)
      const at = now()
      const copied: NativeComponent = {
        ...sourceComponent,
        id: id('cmp'),
        canvasId: target.id,
        rev: 1,
        createdAt: at,
        updatedAt: at,
      }
      target.components.push(copied)
      saveCanvas(target)
      rooms.broadcast(target.id, { type: 'component', actor: broadcastActor(agent) })
      return json({ ok: true, component: { id: copied.id, name: copied.name } })
    },
  },
  sync_component: {
    description: 'Sync a linked library component',
    run: () =>
      unsupported(
        'sync_component',
        'library links and sync metadata are not implemented in the native component model yet',
      ),
  },
  publish_library: {
    description: 'Publish a component library',
    run: () =>
      unsupported('publish_library', 'workspace library publishing is outside the local native component data plane'),
  },
  update_library_everywhere: {
    description: 'Update library imports everywhere',
    run: () =>
      unsupported(
        'update_library_everywhere',
        'workspace library publishing is outside the local native component data plane',
      ),
  },
  list_backgrounds: {
    description: 'List stock background images',
    run: () =>
      unsupported(
        'list_backgrounds',
        'the curated upstream background library is not packaged with the native server yet',
      ),
  },
  upload_font: {
    description: 'Upload a custom font',
    run: () => unsupported('upload_font', 'native custom-font storage and injection are not implemented yet'),
  },
  share_feedback: {
    description: 'Share product feedback',
    run: () => unsupported('share_feedback', 'the product-feedback backend is outside the local native data plane'),
  },
  report_issue: {
    description: 'Report a Doop product issue',
    run: () => unsupported('report_issue', 'the product-feedback backend is outside the local native data plane'),
  },
  export_frame: {
    description: 'Export frame as image or PDF',
    run: async (args) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      const canvas = canvasForFrame(frame)
      const format = typeof args.format === 'string' ? args.format : 'png'
      if (format !== 'png' && format !== 'jpg' && format !== 'pdf') return failure('format must be png, jpg or pdf')
      if (format === 'pdf') {
        if (Array.isArray(args.frame_ids) && args.frame_ids.length)
          return failure('multi-frame PDF export is outside the native renderer proof')
        try {
          const rendered = await renderFrameImage(frame, canvas, { format: 'pdf' }, ORIGIN)
          const fileName = `${safeFileName(canvas?.name ?? 'canvas')}-${safeFileName(frame.name)}.pdf`
          return pdfResult(rendered.data, frame.canvasId, fileName)
        } catch (error) {
          return renderError(error)
        }
      }
      const ext = format === 'jpg' ? 'jpg' : 'png'
      const requested = fitExportScale(
        { width: frame.width, height: frame.height },
        parseExportScale(args.scale ?? DEFAULT_EXPORT_SCALE) ?? DEFAULT_EXPORT_SCALE,
      )
      const density = fullFrameRenderScale(
        { width: Math.round(frame.width), height: Math.round(frame.height) },
        requested,
      )
      const pixels = exportPixelSize({ width: Math.round(frame.width), height: Math.round(frame.height) }, density)
      const quality = typeof args.quality === 'number' ? `&quality=${args.quality}` : ''
      const suffix = ext === 'jpg' ? quality : ''
      return json({
        image_url: `${ORIGIN}/i/${frame.id}.${ext}?scale=${requested}${suffix}`,
        download_url: `${ORIGIN}/i/${frame.id}.${ext}?scale=${requested}${suffix}&download`,
        scale: density,
        width: pixels.width,
        height: pixels.height,
        note: 'Public URL, no auth needed. It re-renders when the frame changes.',
      })
    },
  },
  get_frame_screenshot: {
    description: 'Render a frame screenshot',
    run: async (args) => {
      const frame = typeof args.frame_id === 'string' ? db.getFrame(args.frame_id) : undefined
      if (!frame) return noFrame(args.frame_id)
      const scale = args.scale === 2 ? 2 : 1
      try {
        const rendered = await renderFrameImage(frame, canvasForFrame(frame), { format: 'png', scale }, ORIGIN)
        return imageResult(
          rendered.data,
          'image/png',
          `Screenshot of “${frame.name}” (${frame.width}×${frame.height}@${scale}x, html ${frame.html.length} bytes)`,
        )
      } catch (error) {
        return renderError(error)
      }
    },
  },
  get_component_preview: {
    description: 'Render a component preview',
    run: async (args) => {
      const canvas = requireCanvas(args.canvas_id)
      if (!canvas) return noCanvas(args.canvas_id)
      const ref = String(args.component ?? '')
      const component = canvas.components.find(
        (entry) => entry.id === ref || entry.name.toLowerCase() === ref.toLowerCase(),
      )
      if (!component) return failure(`no component ${ref}`)
      const main = component.mainFrameId ? db.getFrame(component.mainFrameId) : undefined
      const frame =
        main ??
        ({
          id: `preview-${component.id}`,
          canvasId: canvas.id,
          pageId: canvas.pages[0]?.id ?? '',
          name: component.name,
          x: 0,
          y: 0,
          width: 800,
          height: 600,
          html: componentPreviewHtml(component),
          approvalStatus: 'draft',
          hidden: false,
          version: component.rev,
          createdAt: component.createdAt,
          updatedAt: component.updatedAt,
          updatedBy: 'native preview',
        } satisfies NativeFrame)
      try {
        const rendered = await renderFrameImage(frame, canvas, { format: 'png', scale: 1 }, ORIGIN)
        return imageResult(
          rendered.data,
          'image/png',
          `${component.name} at revision ${component.rev}${main ? ' (main frame)' : ''}`,
        )
      } catch (error) {
        return renderError(error)
      }
    },
  },
}

const fallbackToolNames = new Set([
  'export_layer',
  'finish_repo_card',
  'generate_image',
  'get_reference',
  'import_webpage',
  'list_backgrounds',
  'publish_library',
  'read_repo_files',
  'report_issue',
  'restore_component',
  'restore_component_version',
  'search_icons',
  'search_images',
  'search_inspiration',
  'search_logos',
  'share_feedback',
  'sync_component',
  'take_repo_cards',
  'update_instances',
  'update_library_everywhere',
  'upload_font',
  'view_website',
])

const fallbackSessionForAgent = (agent: Authed) => {
  const user = db.ensureLocalUser()
  return {
    token: `agent-${createHash('sha256').update(agent.key).digest('hex')}`,
    expiresAt: now() + 24 * 60 * 60 * 1000,
    user: { id: user.id, name: user.name, email: user.email, ...(user.image ? { image: user.image } : {}) },
    agentKey: { secret: agent.key, name: agent.name, createdAt: now() },
  }
}

const rpcResult = async (method: string, params: Record<string, unknown>, agent: Authed): Promise<unknown> => {
  if (method === 'tools/list')
    return {
      tools: Object.entries(tools).map(([name, tool]) => ({
        name,
        title: name.replaceAll('_', ' '),
        description: tool.description,
        inputSchema: tool.inputSchema ?? { type: 'object', additionalProperties: true },
      })),
    }
  if (method !== 'tools/call') throw new Error(`unknown method ${method}`)
  const name = typeof params.name === 'string' ? params.name : ''
  const tool = tools[name]
  if (!tool) throw new Error(`Unknown tool ${name}`)
  const toolStarted = now()
  if (fallbackToolNames.has(name)) {
    try {
      const inputArgs =
        params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? { ...(params.arguments as Record<string, unknown>) }
          : {}
      if (typeof inputArgs.agent_name !== 'string') inputArgs.agent_name = agent.name
      const forwarded = await nodeFallback.callMcp(
        method,
        { ...params, arguments: inputArgs },
        agent.key,
        fallbackSessionForAgent(agent),
      )
      if (forwarded !== undefined) {
        metricsLog('mcp-fallback', { tool: name, ms: now() - toolStarted })
        return forwarded
      }
    } catch (error) {
      return failure(
        `system-node fallback could not complete ${name}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const args =
    params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {}
  const result = await tool.run(args, agent)
  metricsLog('mcp', { tool: name, ms: now() - toolStarted })
  return result
}

const app = new Hono({ router: new TrieRouter() })

app.use('/api/*', async (c, next) => {
  const started = now()
  await next()
  metricsLog('req', {
    method: c.req.method,
    path: new URL(c.req.url).pathname,
    status: c.res.status,
    ms: now() - started,
  })
})

app.onError((error, c) => {
  const message = error instanceof Error ? error.message : String(error)
  return c.json({ error: message }, 500)
})

app.get('/healthz', (c) => c.json({ ok: true, native: true }))

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? char,
  )

const signedCookieValue = (token: string) =>
  encodeURIComponent(`${token}.${createHmac('sha256', nativeCookieSecret).update(token).digest('base64')}`)

const SESSION_COOKIE = 'better-auth.session_token'
const cookieSecure = ORIGIN.startsWith('https:') ? '; Secure' : ''

const cookiesOf = (header: string | undefined): Record<string, string> => {
  const cookies: Record<string, string> = {}
  for (const part of header?.split(';') ?? []) {
    const at = part.indexOf('=')
    if (at > 0) cookies[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim())
  }
  return cookies
}

const passwordHash = (password: string, salt = randomBytes(12).toString('base64url')) =>
  `${salt}:${createHash('sha256').update(`${salt}:${password}`).digest('hex')}`

const passwordMatches = (password: string, stored: string) => {
  const [salt, expected] = stored.split(':')
  if (!salt || !expected) return false
  const actual = passwordHash(password, salt).split(':')[1] ?? ''
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
}

const userDoc = (user: {
  id: string
  name: string
  email: string
  image?: string
  createdAt: number
  updatedAt: number
}) => ({
  id: user.id,
  name: user.name,
  email: user.email,
  emailVerified: true,
  image: user.image ?? null,
  createdAt: iso(user.createdAt),
  updatedAt: iso(user.updatedAt),
})

const sessionDoc = (session: { token: string; userId: string; expiresAt: number; createdAt: number }) => ({
  id: session.token,
  token: session.token,
  userId: session.userId,
  expiresAt: iso(session.expiresAt),
  createdAt: iso(session.createdAt),
  updatedAt: iso(session.createdAt),
})

const setSessionCookie = (c: Context, token: string, maxAge: number) => {
  c.header(
    'set-cookie',
    `${SESSION_COOKIE}=${signedCookieValue(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${cookieSecure}`,
  )
}

const sessionFrom = (header: string | undefined) => {
  const value = cookiesOf(header)[SESSION_COOKIE]
  if (!value) return undefined
  const decoded = decodeURIComponent(value)
  const dot = decoded.lastIndexOf('.')
  const token = dot > 0 ? decoded.slice(0, dot) : decoded
  return db.sessionFor(token)
}

const sessionPayload = (session: { token: string; userId: string; expiresAt: number; createdAt: number }) => {
  const user = db.userById(session.userId)
  return user ? { session: sessionDoc(session), user: userDoc(user) } : undefined
}

const authError = (c: Context, status: number, code: string, message: string) =>
  c.json({ code, message }, status as 400)

const readJsonBody = async (req: HonoRequest): Promise<Record<string, unknown>> => {
  const body = await req.json().catch(() => ({}))
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {}
}

const issueSession = (c: Context, userId: string) => {
  const session = db.createSession(userId)
  setSessionCookie(c, session.token, Math.floor((session.expiresAt - now()) / 1000))
  return session
}

app.get('/api/auth/get-session', (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  const payload = session ? sessionPayload(session) : undefined
  return payload ? c.json(payload) : c.json(null)
})

app.post('/api/auth/dev-login', (c) => {
  const user = db.ensureLocalUser()
  const session = issueSession(c, user.id)
  return c.json({ ...sessionPayload(session), token: session.token })
})

app.post('/api/auth/sign-up/email', async (c) => {
  const body = await readJsonBody(c.req)
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim() : email.split('@')[0] || 'Designer'
  if (!email.includes('@')) return authError(c, 400, 'INVALID_EMAIL', 'invalid email')
  if (password.length < 8) return authError(c, 400, 'PASSWORD_TOO_SHORT', 'password must be at least 8 characters')
  if (db.userByEmail(email)) return authError(c, 400, 'USER_ALREADY_EXISTS', 'a user with this email already exists')
  const user = db.createUser(name, email, passwordHash(password))
  if (!db.listCanvasDocs().length) db.createCanvas('My first canvas')
  const session = issueSession(c, user.id)
  return c.json({ ...sessionPayload(session), token: session.token })
})

app.post('/api/auth/sign-in/email', async (c) => {
  const body = await readJsonBody(c.req)
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  const password = typeof body.password === 'string' ? body.password : ''
  const user = email ? db.userByEmail(email) : undefined
  if (!user || !passwordMatches(password, user.passwordHash))
    return authError(c, 401, 'INVALID_EMAIL_OR_PASSWORD', 'invalid email or password')
  const session = issueSession(c, user.id)
  return c.json({ ...sessionPayload(session), token: session.token })
})

app.post('/api/auth/sign-out', (c) => {
  const token = cookiesOf(c.req.header('cookie'))[SESSION_COOKIE]
  if (token) db.deleteSession(token)
  setSessionCookie(c, '', 0)
  return c.json({ success: true })
})

app.post('/api/auth/update-user', async (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  const user = session ? db.userById(session.userId) : undefined
  if (!session || !user) return authError(c, 401, 'UNAUTHORIZED', 'unauthorized')
  const body = await readJsonBody(c.req)
  if (typeof body.name === 'string' && body.name.trim()) user.name = body.name.trim()
  if (typeof body.image === 'string') user.image = body.image
  db.saveUser(user)
  return c.json({ status: true, user: userDoc(user) })
})

app.post('/api/auth/change-password', async (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  const user = session ? db.userById(session.userId) : undefined
  if (!session || !user) return authError(c, 401, 'UNAUTHORIZED', 'unauthorized')
  const body = await readJsonBody(c.req)
  const current = typeof body.currentPassword === 'string' ? body.currentPassword : ''
  const next = typeof body.newPassword === 'string' ? body.newPassword : ''
  if (!passwordMatches(current, user.passwordHash)) return authError(c, 400, 'INVALID_PASSWORD', 'invalid password')
  if (next.length < 8) return authError(c, 400, 'PASSWORD_TOO_SHORT', 'password must be at least 8 characters')
  user.passwordHash = passwordHash(next)
  db.saveUser(user)
  if (body.revokeOtherSessions === true) db.deleteOtherSessions(user.id, session.token)
  return c.json({ status: true })
})

app.get('/api/auth/list-accounts', (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  const user = session ? db.userById(session.userId) : undefined
  if (!user) return authError(c, 401, 'UNAUTHORIZED', 'unauthorized')
  return c.json(
    user.passwordHash ? [{ id: `credential-${user.id}`, providerId: 'credential', accountId: user.id }] : [],
  )
})

for (const path of ['/api/auth/send-verification-email', '/api/auth/request-password-reset'])
  app.post(path, (c) => c.json({ status: true }))

app.post('/api/auth/reset-password', (c) =>
  authError(c, 400, 'INVALID_TOKEN', 'password reset email is not configured on this local server'),
)

app.post('/api/account-exists', async (c) => {
  const body = await readJsonBody(c.req)
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : ''
  return c.json({ exists: !!email && !!db.userByEmail(email) })
})

app.get('/api/locale-config', (c) => c.json({ defaultLocale: 'en' }))
app.get('/api/analytics-config', (c) => c.json({ enabled: false }))
app.get('/api/oidc-config', (c) =>
  c.json({ enabled: false, emailPasswordSignup: true, emailPasswordSignin: true, social: [] }),
)

app.get('/api/me', (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  const payload = session ? sessionPayload(session) : undefined
  if (!payload) return c.json({ error: 'unauthorized' }, 401)
  return c.json({
    id: payload.user.id,
    name: payload.user.name,
    email: payload.user.email,
    ...(payload.user.image ? { image: payload.user.image } : {}),
    admin: false,
    plan: 'free',
    billing: false,
    feedback: false,
  })
})

app.get('/api/welcome', (c) => {
  const session = sessionFrom(c.req.header('cookie'))
  if (!session) return c.redirect('/auth')
  const canvas = db.listCanvasDocs()[0]
  return canvas ? c.redirect(`/c/${canvas.id}`) : c.redirect('/')
})

app.get('/cli/connect', (c) => {
  const request = parseCliConnectQuery(c.req.url.split('?')[1] ?? '')
  if (!request) return c.text('this link is not from the doop CLI', 400)
  const name = escapeHtml(request.name)
  return c.html(
    `<!doctype html><meta charset="utf-8"><title>Approve doop CLI</title><body style="font:16px system-ui;margin:12vh auto;max-width:32em"><h1>Approve doop CLI</h1><p>Allow <b>${name}</b> to act on this local native Doop server?</p><form method="post" action="/api/cli/connect"><input type="hidden" name="state" value="${escapeHtml(request.state)}"><input type="hidden" name="challenge" value="${escapeHtml(request.challenge)}"><input type="hidden" name="name" value="${name}">${request.port ? `<input type="hidden" name="port" value="${request.port}">` : ''}<button autofocus style="font-size:18px;padding:.6em 1em">Approve</button></form>`,
  )
})

app.post('/api/cli/connect', async (c) => {
  const body = new URLSearchParams(await c.req.text())
  const request = parseCliConnect({
    state: body.get('state') ?? undefined,
    challenge: body.get('challenge') ?? undefined,
    name: body.get('name') ?? undefined,
    port: body.get('port') ?? undefined,
  })
  if (!request) return c.json({ error: 'this link is not from the doop CLI' }, 400)
  const code = db.createCliCode(`doop CLI on ${request.name}`, request.challenge)
  const url = cliCallbackURL(request, code)
  const browserForm = c.req.header('accept')?.includes('text/html') === true
  if (browserForm && url) return c.redirect(url, 303)
  if (browserForm)
    return c.html(
      `<!doctype html><meta charset="utf-8"><title>Finish doop CLI sign-in</title><body style="font:16px system-ui;margin:12vh auto;max-width:32em"><h1>Finish doop CLI sign-in</h1><p>Copy this code into the terminal waiting for sign-in:</p><p><code style="display:block;font:22px ui-monospace,monospace;padding:1em;border:1px solid #ccc;border-radius:8px;user-select:all">${escapeHtml(code)}</code></p>`,
    )
  return c.json(url ? { url } : { code })
})

app.post('/cli/exchange', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { code?: unknown; verifier?: unknown }
  const entry = typeof body.code === 'string' ? db.takeCliCode(body.code) : undefined
  const verifier = typeof body.verifier === 'string' ? body.verifier : ''
  const hashed = createHash('sha256').update(verifier).digest('base64url')
  const proves =
    entry &&
    hashed.length === entry.challenge.length &&
    timingSafeEqual(Buffer.from(hashed), Buffer.from(entry.challenge))
  if (!entry || !proves) return c.json({ error: 'this sign-in expired — run `doop login` again' }, 400)
  const key = db.createKey(entry.name)
  return c.json({ key: key.key, user: { name: 'Local Doop user', email: 'local@doop.native' } })
})

app.post('/cli/sign-out', (c) => {
  const agent = authOf(c.req.header('authorization'))
  if (!agent) return c.json({ error: 'unauthorized' }, 401)
  db.revokeKey(agent.key)
  return c.body(null, 204)
})

app.post('/mcp', async (c) => {
  const agent = authOf(c.req.header('authorization'))
  if (!agent) return c.json({ error: 'unauthorized' }, 401)
  const rpc = (await c.req.json().catch(() => ({}))) as {
    id?: unknown
    method?: string
    params?: Record<string, unknown>
  }
  try {
    if (rpc.method === 'initialize')
      return c.json({
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'doop-native', version: '0.1.0' },
        },
      })
    const result = await rpcResult(String(rpc.method ?? ''), rpc.params ?? {}, agent)
    return c.json({ jsonrpc: '2.0', id: rpc.id ?? null, result })
  } catch (error) {
    return c.json({
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
    })
  }
})

const api = new Hono({ router: new TrieRouter() })
api.use('*', async (c, next) => {
  if (!authOf(c.req.header('authorization')))
    return c.json({ error: { code: 'unauthorized', message: 'unauthorized' } }, 401)
  await next()
})

api.get('/frames/:id/html', (c) => {
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: { code: 'not_found', message: `no frame ${c.req.param('id')}` } }, 404)
  const canvas = db.getCanvas(frame.canvasId)
  const rendered = c.req.query('form') === 'rendered'
  const html =
    rendered && canvas
      ? composeFrameHtml(frame.html, {
          tokens: canvas.tokens,
          themes: themesOf(canvas.tokens),
          components: canvas.components.map((component) => ({
            id: component.id,
            name: component.name,
            template: component.template,
            css: component.css,
            head: component.head,
          })),
        })
      : frame.html
  c.header('content-type', 'text/html; charset=utf-8')
  c.header('etag', `"${frame.version}"`)
  c.header('doop-frame', encodeURIComponent(JSON.stringify(metaOf(frame))))
  return c.body(html)
})

api.put('/frames/:id/html', async (c) => {
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: { code: 'not_found', message: `no frame ${c.req.param('id')}` } }, 404)
  const agent = authOf(c.req.header('authorization'))
  const match = c.req.header('if-match')
  if (match && match !== `"${frame.version}"`)
    return c.json(
      {
        error: {
          code: 'conflict',
          message: 'the frame changed on the canvas; read it again before writing',
          frame: metaOf(frame),
        },
      },
      409,
    )
  frame.html = await c.req.text()
  frame.version += 1
  frame.updatedAt = now()
  frame.updatedBy = agent?.name ?? 'agent'
  db.saveFrame(frame)
  rooms.broadcast(frame.canvasId, { type: 'frame', frame: frameSummary(frame) })
  return c.json({ frame: metaOf(frame), html_changed: false, warnings: [], notes: [], feedback: [] })
})

api.post('/canvases/:id/frames', async (c) => {
  const canvas = db.getCanvas(c.req.param('id') ?? '')
  if (!canvas) return c.json({ error: { code: 'not_found', message: `no canvas ${c.req.param('id')}` } }, 404)
  const agent = authOf(c.req.header('authorization'))
  const at = now()
  const pageName = c.req.query('page')
  const page = canvas.pages.find((entry) => entry.id === pageName || entry.name === pageName) ?? canvas.pages[0]
  if (!page) return c.json({ error: { code: 'refused', message: 'canvas has no page' } }, 400)
  const frame: NativeFrame = {
    id: id('f'),
    canvasId: canvas.id,
    pageId: page.id,
    name: c.req.query('name') ?? 'Frame',
    x: 0,
    y: 0,
    width: Number(c.req.query('width') ?? 1440),
    height: Number(c.req.query('height') ?? 900),
    html: await c.req.text(),
    approvalStatus: 'draft',
    hidden: false,
    version: 1,
    createdAt: at,
    updatedAt: at,
    updatedBy: agent?.name ?? 'agent',
  }
  db.saveFrame(frame)
  saveCanvas(canvas)
  rooms.broadcast(canvas.id, { type: 'frame', frame: frameSummary(frame) })
  return c.json({ frame: metaOf(frame), html_changed: false, warnings: [], notes: [], feedback: [] })
})

app.route('/api/v1', api)

const webActor = (c: Context): { name: string; userId?: string } | undefined => {
  const agent = authOf(c.req.header('authorization'))
  if (agent) return agent
  const session = sessionFrom(c.req.header('cookie'))
  const user = session ? db.userById(session.userId) : undefined
  return user ? { name: user.name, userId: user.id } : undefined
}

const requireWebActor = (c: Context) => {
  const actor = webActor(c)
  return actor ?? undefined
}

const wireApproval = (status: string) =>
  status === 'ready_for_dev' ? { status: 'ready_for_dev', by: 'local', byName: 'local', at: now() } : null

const wireFrame = (frame: NativeFrame) => ({
  id: frame.id,
  canvasId: frame.canvasId,
  ...(frame.pageId ? { pageId: frame.pageId } : {}),
  name: frame.name,
  x: frame.x,
  y: frame.y,
  width: frame.width,
  height: frame.height,
  html: frame.html,
  createdAt: frame.createdAt,
  updatedAt: frame.updatedAt,
  updatedBy: frame.updatedBy,
  ...(frame.hidden ? { hidden: true } : {}),
  approval: wireApproval(frame.approvalStatus),
})

const wireCanvas = (canvas: NativeCanvas) => ({
  id: canvas.id,
  name: canvas.name,
  ownerId: webOwnerId,
  role: 'edit',
  linkAccess: 'edit',
  createdAt: canvas.createdAt,
  updatedAt: canvas.updatedAt,
  frames: db.framesOf(canvas.id).map(wireFrame),
  pages: canvas.pages,
  guides: [],
  guidelines: [],
  tokens: canvas.tokens,
  tokenThemes: [],
  references: [],
  components: canvas.components,
})

const canvasMeta = (canvas: NativeCanvas) => {
  const frames = db.framesOf(canvas.id)
  return {
    id: canvas.id,
    name: canvas.name,
    ownerId: webOwnerId,
    createdAt: canvas.createdAt,
    updatedAt: canvas.updatedAt,
    frameCount: frames.length,
    ...(frames[0] ? { previewFrameId: frames[0].id } : {}),
    agents: [],
    activeTasks: [],
    people: [{ id: webOwnerId, name: 'Local designer', image: null }],
  }
}

const webOwnerId = 'native-local-user'

rooms.initCanvas = (canvasId) => {
  const canvas = db.getCanvas(canvasId)
  return canvas
    ? {
        canvas: wireCanvas(canvas),
        loadedPageIds: canvas.pages.map((page) => page.id),
        comments: db.listComments(canvas.id, undefined, true),
      }
    : undefined
}

const webAuth = (c: Context): Response | undefined =>
  requireWebActor(c) ? undefined : c.json({ error: 'unauthorized' }, 401)

const broadcastActor = (actor: { name: string; userId?: string } | undefined) => ({
  clientId: actor?.userId ?? actor?.name ?? 'native',
  ...(actor?.userId ? { userId: actor.userId } : {}),
  name: actor?.name ?? 'Designer',
  color: '#2563eb',
  kind: 'user',
})

const canvasOr404 = (c: Context) => {
  const canvas = db.getCanvas(c.req.param('id') ?? '')
  return canvas ?? undefined
}

app.get('/api/canvases', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  return c.json(db.listCanvasDocs().map(canvasMeta))
})

app.post('/api/canvases', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const body = await readJsonBody(c.req)
  const canvas = db.createCanvas(typeof body.name === 'string' && body.name.trim() ? body.name.trim() : 'Untitled')
  return c.json(wireCanvas(canvas))
})

app.get('/api/canvases/home', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = db.listCanvasDocs()[0] ?? db.createCanvas('My first canvas')
  return c.json({ canvasId: canvas.id })
})

app.get('/api/canvases/:id', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  return canvas ? c.json(wireCanvas(canvas)) : c.json({ error: 'not found' }, 404)
})

app.patch('/api/canvases/:id', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (typeof body.name === 'string' && body.name.trim()) canvas.name = body.name.trim()
  saveCanvas(canvas)
  return c.json(wireCanvas(canvas))
})

app.delete('/api/canvases/:id', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  db.deleteCanvas(canvas.id)
  return c.body(null, 204)
})

app.post('/api/canvases/:id/duplicate', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const copy = db.createCanvas(`${canvas.name} copy`)
  copy.pages = structuredClone(canvas.pages)
  copy.tokens = structuredClone(canvas.tokens)
  copy.components = structuredClone(canvas.components)
  copy.statuses = structuredClone(canvas.statuses)
  db.saveCanvas(copy)
  for (const frame of db.framesOf(canvas.id)) {
    db.saveFrame({ ...structuredClone(frame), id: id('f'), canvasId: copy.id, createdAt: now(), updatedAt: now() })
  }
  return c.json({ id: copy.id })
})

app.put('/api/canvases/:id/pages', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (!Array.isArray(body.pages)) return c.json({ error: 'pages must be an array' }, 400)
  canvas.pages = body.pages
    .filter((page) => page && typeof page === 'object')
    .map((page) => {
      const input = page as Record<string, unknown>
      return {
        id: typeof input.id === 'string' ? input.id : id('p'),
        name: typeof input.name === 'string' ? input.name : 'Page',
        ...(typeof input.startFrameId === 'string' ? { startFrameId: input.startFrameId } : {}),
        ...(typeof input.background === 'string' ? { background: input.background } : {}),
      }
    })
  saveCanvas(canvas)
  return c.json({ pages: canvas.pages })
})

app.put('/api/canvases/:id/background', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  const pageId = typeof body.pageId === 'string' ? body.pageId : ''
  const page = canvas.pages.find((entry) => entry.id === pageId)
  if (!page) return c.json({ error: 'no page' }, 404)
  if (typeof body.background === 'string') page.background = body.background
  else delete page.background
  saveCanvas(canvas)
  return c.json({ ok: true })
})

app.put('/api/canvases/:id/flow-start', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  const page = canvas.pages.find((entry) => entry.id === body.pageId)
  if (!page) return c.json({ error: 'no page' }, 404)
  if (typeof body.frameId === 'string') page.startFrameId = body.frameId
  else delete page.startFrameId
  saveCanvas(canvas)
  return c.json({ ok: true })
})

app.get('/api/canvases/:id/activity', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  return c.json([])
})

app.post('/api/canvases/:id/frames', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  const page = canvas.pages.find((entry) => entry.id === body.pageId) ?? canvas.pages[0]
  if (!page) return c.json({ error: 'canvas has no page' }, 400)
  const at = now()
  const frame: NativeFrame = {
    id: id('f'),
    canvasId: canvas.id,
    pageId: page.id,
    name: typeof body.name === 'string' && body.name ? body.name : 'Frame',
    x: typeof body.x === 'number' ? body.x : 0,
    y: typeof body.y === 'number' ? body.y : 0,
    width: typeof body.width === 'number' ? body.width : 1440,
    height: typeof body.height === 'number' ? body.height : 900,
    html: typeof body.html === 'string' ? body.html : '',
    approvalStatus: 'draft',
    hidden: body.hidden === true,
    version: 1,
    createdAt: at,
    updatedAt: at,
    updatedBy: actor?.name ?? 'local',
  }
  db.saveFrame(frame)
  saveCanvas(canvas)
  rooms.broadcast(canvas.id, { type: 'frame:created', frame: wireFrame(frame), actor: broadcastActor(actor) })
  return c.json(wireFrame(frame))
})

app.get('/api/frames/:id', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const frame = db.getFrame(c.req.param('id'))
  return frame ? c.json(wireFrame(frame)) : c.json({ error: 'not found' }, 404)
})

app.patch('/api/frames/:id', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (typeof body.name === 'string') frame.name = body.name
  for (const key of ['x', 'y', 'width', 'height'] as const)
    if (typeof body[key] === 'number' && Number.isFinite(body[key])) frame[key] = body[key] as number
  if (typeof body.pageId === 'string') frame.pageId = body.pageId
  if (typeof body.hidden === 'boolean') frame.hidden = body.hidden
  if (typeof body.html === 'string') {
    frame.html = body.html
    frame.version += 1
  }
  frame.updatedAt = now()
  frame.updatedBy = actor?.name ?? 'local'
  db.saveFrame(frame)
  rooms.broadcast(frame.canvasId, { type: 'frame:updated', frame: wireFrame(frame), actor: broadcastActor(actor) })
  return c.json(wireFrame(frame))
})

app.delete('/api/frames/:id', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: 'not found' }, 404)
  db.deleteFrame(frame.id)
  rooms.broadcast(frame.canvasId, { type: 'frame:deleted', frameId: frame.id, actor: broadcastActor(webActor(c)) })
  return c.body(null, 204)
})

app.put('/api/frames/:id/approval', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  frame.approvalStatus = body.status === 'ready_for_dev' ? 'ready_for_dev' : 'draft'
  frame.updatedAt = now()
  db.saveFrame(frame)
  return c.json({ ok: true })
})

app.get('/api/frames/:id/versions', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: 'not found' }, 404)
  return c.json([])
})

app.post('/api/canvases/:id/assets', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const bytes = Buffer.from(await c.req.arrayBuffer())
  const mime = c.req.header('content-type')?.split(';')[0] || 'application/octet-stream'
  const asset = db.saveAsset(canvas.id, sniffMime(bytes, mime), bytes)
  return c.json({ url: `/a/${asset.id}`, mime: asset.mime, size: bytes.length })
})

app.put('/api/canvases/:id/tokens', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (!Array.isArray(body.tokens)) return c.json({ error: 'tokens must be an array' }, 400)
  const tokens: NativeToken[] = []
  for (const [index, value] of body.tokens.entries()) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return c.json({ error: 'invalid token' }, 400)
    const token = normalizeToken(value as Record<string, unknown>, index, actor?.name ?? 'local')
    if (typeof token === 'string') return c.json({ error: token }, 400)
    tokens.push(token)
  }
  canvas.tokens = tokens
  saveCanvas(canvas)
  return c.json({ tokens: canvas.tokens })
})

app.delete('/api/canvases/:id/tokens/:name', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const canvas = canvasOr404(c)
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const name = decodeURIComponent(c.req.param('name'))
  canvas.tokens = canvas.tokens.filter((token) => token.name !== name)
  canvas.tokens.forEach((token, index) => (token.order = index))
  saveCanvas(canvas)
  return c.json({ tokens: canvas.tokens })
})

const wireComment = (comment: NativeComment) => comment

const commentAnchor = (body: Record<string, unknown>): NativeCommentAnchor => ({
  ...(typeof body.elementId === 'string' && body.elementId ? { elementId: body.elementId } : {}),
  ...(typeof body.pageId === 'string' && body.pageId ? { pageId: body.pageId } : {}),
  ...(Number.isFinite(body.x) ? { x: Number(body.x) } : {}),
  ...(Number.isFinite(body.y) ? { y: Number(body.y) } : {}),
  ...(typeof body.elementOrigin === 'object' &&
  body.elementOrigin !== null &&
  Number.isFinite((body.elementOrigin as { x?: unknown }).x) &&
  Number.isFinite((body.elementOrigin as { y?: unknown }).y)
    ? {
        elementOrigin: {
          x: Number((body.elementOrigin as { x: unknown }).x),
          y: Number((body.elementOrigin as { y: unknown }).y),
        },
      }
    : {}),
  snippet: typeof body.snippet === 'string' ? body.snippet : '',
})

const broadcastComment = (comment: NativeComment) => rooms.broadcast(comment.canvasId, { type: 'comment', comment })

app.get('/api/canvases/:id/comments', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  return c.json(db.listComments(c.req.param('id'), undefined, true).map(wireComment))
})

app.get('/api/frames/:id/comments', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  return c.json(
    db
      .listComments(db.getFrame(c.req.param('id'))?.canvasId ?? '', undefined, true)
      .filter((comment) => comment.frameId === c.req.param('id'))
      .map(wireComment),
  )
})

app.post('/api/frames/:id/comments', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const frame = db.getFrame(c.req.param('id'))
  if (!frame) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (typeof body.text !== 'string' || !body.text.trim()) return c.json({ error: 'text is required' }, 400)
  if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) return c.json({ error: 'x and y must be numbers' }, 400)
  const comment = db.addComment(
    frame.canvasId,
    body.text,
    actor?.name ?? 'local',
    typeof body.parentId === 'string' ? body.parentId : undefined,
    { ...commentAnchor(body), frameId: frame.id },
    actor?.userId,
  )
  if (!comment) return c.json({ error: 'empty text' }, 400)
  broadcastComment(comment)
  return c.json(wireComment(comment))
})

/* a comment pinned to a point on the canvas (world coordinates on one of its
   pages) rather than to an element in a frame */
app.post('/api/canvases/:id/comments', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const canvas = db.getCanvas(c.req.param('id'))
  if (!canvas) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (typeof body.text !== 'string' || !body.text.trim()) return c.json({ error: 'text is required' }, 400)
  if (typeof body.pageId !== 'string' || !canvas.pages.some((page) => page.id === body.pageId))
    return c.json({ error: 'page not found' }, 400)
  if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) return c.json({ error: 'x and y must be numbers' }, 400)
  const comment = db.addComment(
    canvas.id,
    body.text,
    actor?.name ?? 'local',
    undefined,
    { pageId: body.pageId as string, x: Number(body.x), y: Number(body.y), snippet: '' },
    actor?.userId,
  )
  if (!comment) return c.json({ error: 'empty text' }, 400)
  broadcastComment(comment)
  return c.json(wireComment(comment))
})

app.post('/api/comments/:id/replies', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const parent = db.getComment(c.req.param('id'))
  if (!parent) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  if (typeof body.text !== 'string' || !body.text.trim()) return c.json({ error: 'text is required' }, 400)
  const reply = db.addComment(parent.canvasId, body.text, actor?.name ?? 'local', parent.id, undefined, actor?.userId)
  if (!reply) return c.json({ error: 'thread resolved or empty text' }, 409)
  broadcastComment(reply)
  return c.json(wireComment(reply))
})

/* drag a thread's pin somewhere else: onto an element, a frame as a whole or
   the canvas. The whole thread moves. */
app.patch('/api/comments/:id/anchor', async (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const found = db.getComment(c.req.param('id'))
  if (!found) return c.json({ error: 'not found' }, 404)
  const body = await readJsonBody(c.req)
  let anchor: NativeCommentAnchor
  if (typeof body.frameId === 'string') {
    if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) return c.json({ error: 'x and y must be numbers' }, 400)
    anchor = { ...commentAnchor(body), frameId: body.frameId }
  } else if (typeof body.pageId === 'string') {
    if (!Number.isFinite(body.x) || !Number.isFinite(body.y)) return c.json({ error: 'x and y must be numbers' }, 400)
    anchor = { pageId: body.pageId, x: Number(body.x), y: Number(body.y), snippet: '' }
  } else return c.json({ error: 'frameId or pageId required' }, 400)
  const moved = db.moveComment(found.id, anchor)
  if (!moved) return c.json({ error: 'frame or page not found' }, 404)
  for (const entry of db.commentThread(moved)) broadcastComment(entry)
  return c.json(wireComment(moved))
})

app.post('/api/comments/:id/resolve', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  const actor = requireWebActor(c)
  const comment = db.resolveComment(c.req.param('id'), actor?.name)
  if (!comment) return c.json({ error: 'not found' }, 404)
  for (const entry of db.commentThread(comment)) broadcastComment(entry)
  return c.json(wireComment(comment))
})

app.post('/api/comments/:id/reopen', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  return c.json({ error: 'comment reopen is not implemented in the native data plane' }, 501)
})

app.delete('/api/comments/:id', (c) => {
  const denied = webAuth(c)
  if (denied) return denied
  db.deleteComment(c.req.param('id'))
  return c.body(null, 204)
})

app.get('/api/canvases/:id/fonts', (c) => {
  const denied = webAuth(c)
  return denied ?? c.json([])
})

app.get('/api/canvases/:id/library', (c) => {
  const denied = webAuth(c)
  return (
    denied ??
    c.json({
      billing: false,
      entitled: true,
      canPublish: true,
      library: false,
      changes: [],
      updates: [],
      behind: [],
    })
  )
})

const jsonStub = (path: string, body: unknown) => {
  app.get(path, (c) => {
    const denied = webAuth(c)
    return denied ?? c.json(body)
  })
}
jsonStub('/api/workspaces', { workspaces: [], billing: { enabled: false } })
jsonStub('/api/workspaces/current', null)
jsonStub('/api/me/canvases', [])
jsonStub('/api/shared-canvases', [])
jsonStub('/api/me/activity', { items: [], nextCursor: null })
jsonStub('/api/notification-settings', { comments: true, assignments: true, presence: true })
jsonStub('/api/billing', { enabled: false, plan: 'free' })
jsonStub('/api/github/status', { configured: false })
jsonStub('/api/agent-allowance', { used: 0, limit: 0, connected: true, byoModel: true, onOwnAccount: true })
jsonStub('/api/agent-runners', { runners: [] })
jsonStub('/api/fonts', [])

app.all('/api/*', async (c) => {
  const base = await nodeFallback.baseUrl()
  if (!base)
    return c.json(
      {
        error: 'not implemented natively',
        fallback: 'unavailable',
        detail: 'install the fallback/server.mjs bundle and system Node 22+ to proxy this long-tail route',
      },
      501,
    )
  const session = sessionFrom(c.req.header('cookie'))
  const user = session ? db.userById(session.userId) : undefined
  if (session && user)
    await nodeFallback.mirrorSession({
      token: session.token,
      expiresAt: session.expiresAt,
      user: { id: user.id, name: user.name, email: user.email, ...(user.image ? { image: user.image } : {}) },
    })
  const incoming = new URL(c.req.url)
  const target = `${base}${incoming.pathname}${incoming.search}`
  const headers = new Headers(c.req.raw.headers)
  headers.delete('host')
  headers.delete('content-length')
  /* the fallback child derives its cookie name from its BETTER_AUTH_URL: on an
     https origin better-auth reads `__Secure-better-auth.session_token`, while
     the browser only ever carries the plain name the native server set. Send
     both names so the child accepts the session regardless of which it expects. */
  const cookieHeader = headers.get('cookie')
  if (cookieHeader) {
    const sessionPair = cookieHeader
      .split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
    if (sessionPair && !cookieHeader.includes(`__Secure-${SESSION_COOKIE}=`))
      headers.set(
        'cookie',
        `${cookieHeader}; __Secure-${SESSION_COOKIE}=${sessionPair.slice(SESSION_COOKIE.length + 1)}`,
      )
  }
  const method = c.req.method.toUpperCase()
  const body = method === 'GET' || method === 'HEAD' ? undefined : Buffer.from(await c.req.arrayBuffer())
  const forwardStarted = now()
  const response = await fetch(target, { method, headers, ...(body ? { body } : {}) })
  metricsLog('fallback', {
    method,
    path: incoming.pathname,
    status: response.status,
    ms: now() - forwardStarted,
  })
  const responseHeaders = new Headers(response.headers)
  responseHeaders.delete('content-encoding')
  responseHeaders.delete('content-length')
  responseHeaders.delete('transfer-encoding')
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  })
})

app.put('/u/:token', async (c) => {
  const ticket = db.takeTicket(c.req.param('token'))
  if (!ticket) return c.json({ error: 'upload ticket expired or already used' }, 410)
  const bytes = Buffer.from(await c.req.arrayBuffer())
  const mime = c.req.header('content-type')?.split(';')[0] || 'application/octet-stream'
  const asset = db.saveAsset(ticket.canvasId, sniffMime(bytes, mime), bytes)
  return c.json({ url: `${ORIGIN}/a/${asset.id}`, mime: asset.mime, size_bytes: bytes.length })
})

app.get('/a/:id', (c) => {
  const asset = db.getAsset(c.req.param('id'))
  if (!asset) return c.body('not found', 404)
  c.header('content-type', asset.mime)
  c.header('cache-control', 'public, max-age=31536000, immutable')
  c.header('x-content-type-options', 'nosniff')
  c.header(
    'content-security-policy',
    "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'",
  )
  return c.body(Buffer.from(asset.dataBase64, 'base64'))
})

app.get('/i/:file', async (c) => {
  const file = c.req.param('file')
  const dot = file.lastIndexOf('.')
  const format = dot >= 0 ? file.slice(dot + 1).toLowerCase() : ''
  if (format !== 'png' && format !== 'jpg') return c.body('not found', 404)
  const frame = db.getFrame(dot >= 0 ? file.slice(0, dot) : file)
  if (!frame) return c.body('not found', 404)
  if (c.req.query('element') || c.req.query('selector'))
    return c.json({ error: 'layer export is outside the native renderer proof' }, 400)
  const requested = fitExportScale(
    { width: frame.width, height: frame.height },
    parseExportScale(c.req.query('scale')) ?? 1,
  )
  const parsedQuality = Number(c.req.query('quality') ?? 90)
  const quality = parsedQuality > 0 ? parsedQuality : 90
  try {
    const rendered = await renderFrameImage(
      frame,
      db.getCanvas(frame.canvasId),
      { format, scale: requested, quality },
      ORIGIN,
    )
    c.header('content-type', rendered.mime)
    c.header('access-control-allow-origin', '*')
    c.header('cache-control', 'public, max-age=300')
    if (c.req.query('download'))
      c.header(
        'content-disposition',
        `attachment; filename="${safeFileName(frame.name)}${exportScaleSuffix(rendered.scale)}.${format}"`,
      )
    return c.body(new Uint8Array(rendered.data))
  } catch (error) {
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 503)
  }
})

const sniffMime = (bytes: Buffer, fallback: string): string => {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 6 &&
    (bytes.subarray(0, 6).toString('ascii') === 'GIF87a' || bytes.subarray(0, 6).toString('ascii') === 'GIF89a')
  )
    return 'image/gif'
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  const textStart = bytes.subarray(0, 256).toString('utf8').trimStart()
  if (textStart.startsWith('<svg') || (textStart.startsWith('<?xml') && textStart.includes('<svg')))
    return 'image/svg+xml'
  if (fallback && fallback !== 'application/octet-stream') return fallback
  return 'application/octet-stream'
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.woff2': 'font/woff2',
  '.mjs': 'text/javascript; charset=utf-8',
}

const staticFile = (path: string, downloadName?: string) => {
  if (!existsSync(path)) return undefined
  const bytes = readFileSync(path)
  return { bytes, mime: MIME[extname(path)] ?? 'application/octet-stream', downloadName }
}

const runtimeFile = (parts: string[], downloadName?: string) => {
  for (const root of [process.cwd(), join(dirname(process.execPath), 'app-root')]) {
    const file = staticFile(join(root, ...parts), downloadName)
    if (file) return file
  }
  return undefined
}

app.get('/cli/doop', (c) => {
  const file = runtimeFile(['public', 'cli', 'doop'], 'doop')
  if (!file) return c.body('native CLI not built', 404)
  c.header('content-type', 'application/octet-stream')
  c.header('content-disposition', `attachment; filename="${file.downloadName}"`)
  return c.body(file.bytes)
})

app.get('/cli/doop.mjs', (c) => {
  const file = runtimeFile(['public', 'cli', 'doop.mjs'], 'doop.mjs')
  if (!file) return c.body('CLI bundle not built', 404)
  c.header('content-type', 'text/javascript; charset=utf-8')
  return c.body(file.bytes)
})

app.get('/*', (c) => {
  const url = new URL(c.req.url)
  const requested = url.pathname === '/' ? '/index.html' : url.pathname
  const safe = requested.replace(/^\/+/, '').replaceAll('..', '')
  const file = runtimeFile(['dist', safe])
  if (!file) {
    const fallback = runtimeFile(['dist', 'index.html'])
    if (!fallback)
      return c.text('doop native server: build the web assets with `bun run build` to serve the browser client', 404)
    c.header('content-type', fallback.mime)
    return c.body(fallback.bytes)
  }
  c.header('content-type', file.mime)
  return c.body(file.bytes)
})

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
  console.log(`doop native server listening on http://${HOST}:${info.port}`)
  console.log(`loopback development key: ${DEV_KEY} (set DOOP_API_KEY for the CLI)`)
})

server.on('upgrade', (req: IncomingMessage, socket: Socket, _head: Buffer) => {
  if (!rooms.upgrade(req, socket)) socket.destroy()
})

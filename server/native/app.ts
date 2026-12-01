import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { TrieRouter } from 'hono/router/trie-router'
import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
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
import { renderFrameImage } from './render.ts'
import { id, now, openNativeDb, touchToken } from './db.ts'
import type { FrameMeta, NativeCanvas, NativeComponent, NativeFrame, NativeToken } from './types.ts'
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

const db = openNativeDb()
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
  run(args: Record<string, unknown>, agent: Authed): unknown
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
      return json(db.addComment(canvas.id, body, agent.name, parentId))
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

const rpcResult = async (method: string, params: Record<string, unknown>, agent: Authed): Promise<unknown> => {
  if (method === 'tools/list')
    return {
      tools: Object.entries(tools).map(([name, tool]) => ({
        name,
        title: name.replaceAll('_', ' '),
        description: tool.description,
        inputSchema: { type: 'object', additionalProperties: true },
      })),
    }
  if (method !== 'tools/call') throw new Error(`unknown method ${method}`)
  const name = typeof params.name === 'string' ? params.name : ''
  const tool = tools[name]
  if (!tool) throw new Error(`Unknown tool ${name}`)
  const args =
    params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
      ? (params.arguments as Record<string, unknown>)
      : {}
  return await tool.run(args, agent)
}

const app = new Hono({ router: new TrieRouter() })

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
  const canvas = db.getCanvas(c.req.param('id'))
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

app.get('/cli/doop', (c) => {
  const file = staticFile(join(process.cwd(), 'public', 'cli', 'doop'), 'doop')
  if (!file) return c.body('native CLI not built', 404)
  c.header('content-type', 'application/octet-stream')
  c.header('content-disposition', `attachment; filename="${file.downloadName}"`)
  return c.body(file.bytes)
})

app.get('/cli/doop.mjs', (c) => {
  const file = staticFile(join(process.cwd(), 'public', 'cli', 'doop.mjs'), 'doop.mjs')
  if (!file) return c.body('CLI bundle not built', 404)
  c.header('content-type', 'text/javascript; charset=utf-8')
  return c.body(file.bytes)
})

app.get('/*', (c) => {
  const url = new URL(c.req.url)
  const requested = url.pathname === '/' ? '/index.html' : url.pathname
  const safe = requested.replace(/^\/+/, '').replaceAll('..', '')
  const file = staticFile(join(process.cwd(), 'dist', safe))
  if (!file) {
    const fallback = staticFile(join(process.cwd(), 'dist', 'index.html'))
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

import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'

export interface FallbackSession {
  token: string
  expiresAt: number
  user: {
    id: string
    name: string
    email: string
    image?: string
  }
  agentKey?: {
    secret: string
    name: string
    createdAt: number
  }
}

/* Lazily runs the bundled upstream server on the machine's system Node. The
   native server keeps the canvas data plane; this child serves routes we have
   not lowered yet. No libnode or Node runtime is packaged. */
export class NodeFallback {
  private child: ChildProcess | undefined
  private starting: Promise<string | undefined> | undefined
  private mirrored = new Set<string>()
  private port = 0
  private readonly secret = randomBytes(24).toString('base64url')

  private readonly publicOrigin: string
  private readonly authSecret: string

  constructor(publicOrigin: string, authSecret: string) {
    this.publicOrigin = publicOrigin
    this.authSecret = authSecret
  }

  async baseUrl(): Promise<string | undefined> {
    if (this.child && this.child.exitCode === null && this.child.pid) return this.childBaseUrl()
    if (!this.starting) this.starting = this.start()
    return this.starting
  }

  async mirrorSession(session: FallbackSession): Promise<void> {
    if (this.mirrored.has(session.token)) return
    const base = await this.baseUrl()
    if (!base) return
    const response = await fetch(`${base}/api/native-session-bridge`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-native-bridge-secret': this.secret },
      body: JSON.stringify({
        token: session.token,
        expiresAt: session.expiresAt,
        user: {
          id: session.user.id,
          name: session.user.name,
          email: session.user.email,
          ...(session.user.image ? { image: session.user.image } : {}),
        },
        ...(session.agentKey ? { agentKey: session.agentKey } : {}),
      }),
    }).catch(() => undefined)
    if (response?.ok) this.mirrored.add(session.token)
  }

  async callMcp(
    method: string,
    params: Record<string, unknown>,
    secret: string,
    session: FallbackSession,
  ): Promise<unknown> {
    const base = await this.baseUrl()
    if (!base) return undefined
    /* upstream only accepts long dpk secrets; the loopback development key is
       deliberately short, so bridge a deterministic long alias for it */
    const upstreamSecret = /^dpk_[\w-]{20,}$/.test(secret)
      ? secret
      : `${secret}-${createHash('sha256').update(secret).digest('hex').slice(0, 32)}`
    const bridged = {
      ...session,
      ...(session.agentKey ? { agentKey: { ...session.agentKey, secret: upstreamSecret } } : {}),
    }
    await this.mirrorSession(bridged)
    const response = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${upstreamSecret}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }).catch(() => undefined)
    if (!response) return undefined
    const payload = (await response.json().catch(() => undefined)) as
      { result?: unknown; error?: { message?: string } } | undefined
    if (!payload) return undefined
    if (payload.error) throw new Error(payload.error.message ?? 'upstream MCP fallback failed')
    return payload.result
  }

  private childBaseUrl(): string | undefined {
    return this.port ? `http://127.0.0.1:${this.port}` : undefined
  }

  private scriptPath(): string | undefined {
    const candidates = [
      // eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
      process.env.DOOP_NODE_FALLBACK,
      join(dirname(process.execPath), 'fallback', 'server.mjs'),
      join(process.cwd(), 'fallback', 'server.mjs'),
    ]
    for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate
    return undefined
  }

  private async start(): Promise<string | undefined> {
    const script = this.scriptPath()
    if (!script) return undefined
    const port = 24000 + Math.floor(Math.random() * 20000)
    // eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
    const nodeExecutable = process.env.DOOP_NODE ?? 'node'
    const child = spawn(nodeExecutable, [script], {
      cwd: process.cwd(),
      env: {
        // eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
        ...process.env,
        HOST: '127.0.0.1',
        PORT: String(port),
        BETTER_AUTH_URL: this.publicOrigin,
        NATIVE_SESSION_BRIDGE_SECRET: this.secret,
        BETTER_AUTH_SECRET: this.authSecret,
        DOOP_FALLBACK: '1',
      },
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    this.port = port
    this.child = child
    child.on('exit', () => {
      this.child = undefined
      this.starting = undefined
      this.mirrored.clear()
      this.port = 0
    })
    const base = `http://127.0.0.1:${port}`
    for (let attempt = 0; attempt < 60; attempt += 1) {
      if (child.exitCode !== null) return undefined
      const healthy = await fetch(`${base}/healthz`)
        .then((response) => response.ok)
        .catch(() => false)
      if (healthy) return base
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    child.kill()
    return undefined
  }
}

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomBytes } from 'node:crypto'
import type {
  AgentKey,
  NativeAsset,
  NativeCanvas,
  NativeComment,
  NativeCommentAnchor,
  NativeFrame,
  NativeSession,
  NativeToken,
  NativeUser,
  UploadTicket,
} from './types.ts'

export const id = (prefix: string) => `${prefix}_${randomBytes(8).toString('hex')}`
export const now = () => Date.now()

const parse = <T>(text: string | null, fallback: T): T => {
  if (!text) return fallback
  try {
    return JSON.parse(text) as T
  } catch {
    return fallback
  }
}

interface CanvasRow {
  id: string
  name: string
  pages: string
  tokens: string
  token_themes: string
  guidelines: string
  references: string
  components: string
  statuses: string
  created_at: number
  updated_at: number
}

interface FrameRow {
  id: string
  canvas_id: string
  page_id: string
  name: string
  x: number
  y: number
  width: number
  height: number
  html: string
  approval_status: string
  hidden: number
  version: number
  created_at: number
  updated_at: number
  updated_by: string
}

interface CommentRow {
  id: string
  canvas_id: string
  frame_id: string | null
  element_id: string | null
  page_id: string | null
  x: number | null
  y: number | null
  element_origin_x: number | null
  element_origin_y: number | null
  snippet: string | null
  parent_id: string | null
  author: string
  author_user_id: string | null
  body: string
  at: number
  resolved_at: number | null
  resolved_by: string | null
}

export class NativeDb {
  readonly db: DatabaseSync

  constructor(file: string) {
    mkdirSync(dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(`
CREATE TABLE IF NOT EXISTS canvases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  pages TEXT NOT NULL,
  tokens TEXT NOT NULL,
  components TEXT NOT NULL,
  statuses TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS frames (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  name TEXT NOT NULL,
  x REAL NOT NULL,
  y REAL NOT NULL,
  width REAL NOT NULL,
  height REAL NOT NULL,
  html TEXT NOT NULL,
  approval_status TEXT NOT NULL,
  hidden INTEGER NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS frames_canvas ON frames(canvas_id);
CREATE TABLE IF NOT EXISTS agent_keys (
  key TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS assets (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  mime TEXT NOT NULL,
  data_base64 TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS upload_tickets (
  token TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  canvas_id TEXT NOT NULL,
  frame_id TEXT,
  element_id TEXT,
  page_id TEXT,
  x REAL,
  y REAL,
  element_origin_x REAL,
  element_origin_y REAL,
  snippet TEXT NOT NULL DEFAULT '',
  parent_id TEXT,
  author TEXT NOT NULL,
  author_user_id TEXT,
  body TEXT NOT NULL,
  at INTEGER NOT NULL,
  resolved_at INTEGER,
  resolved_by TEXT
);
CREATE TABLE IF NOT EXISTS cli_codes (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  image TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);`)
    this.ensureColumn('canvases', 'token_themes', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('canvases', 'guidelines', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('canvases', '`references`', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('comments', 'page_id', 'TEXT')
    this.ensureColumn('comments', 'x', 'REAL')
    this.ensureColumn('comments', 'y', 'REAL')
    this.ensureColumn('comments', 'element_origin_x', 'REAL')
    this.ensureColumn('comments', 'element_origin_y', 'REAL')
    this.ensureColumn('comments', 'snippet', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('comments', 'author_user_id', 'TEXT')
    this.ensureColumn('comments', 'resolved_by', 'TEXT')
    this.db.exec(`CREATE TABLE IF NOT EXISTS frame_versions (
      frame_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      html TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      PRIMARY KEY (frame_id, version)
    )`)
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const rows = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
    if (!rows.some((row) => row.name === column.replaceAll('`', '')))
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
  }

  private canvasOf(row: CanvasRow): NativeCanvas {
    return {
      id: row.id,
      name: row.name,
      pages: parse(row.pages, []),
      tokens: parse(row.tokens, []),
      tokenThemes: parse(row.token_themes, []),
      guidelines: parse(row.guidelines, []),
      references: parse(row.references, []),
      components: parse(row.components, []),
      statuses: parse(row.statuses, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  private frameOf(row: FrameRow): NativeFrame {
    return {
      id: row.id,
      canvasId: row.canvas_id,
      pageId: row.page_id,
      name: row.name,
      x: row.x,
      y: row.y,
      width: row.width,
      height: row.height,
      html: row.html,
      approvalStatus: row.approval_status,
      hidden: row.hidden !== 0,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
    }
  }

  createCanvas(name: string): NativeCanvas {
    const at = now()
    const canvas: NativeCanvas = {
      id: id('c'),
      name,
      pages: [{ id: id('p'), name: 'Page 1' }],
      tokens: [],
      tokenThemes: [],
      guidelines: [],
      references: [],
      components: [],
      statuses: {},
      createdAt: at,
      updatedAt: at,
    }
    this.saveCanvas(canvas)
    return canvas
  }

  saveCanvas(canvas: NativeCanvas): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO canvases (id,name,pages,tokens,token_themes,guidelines,`references`,components,statuses,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        canvas.id,
        canvas.name,
        JSON.stringify(canvas.pages),
        JSON.stringify(canvas.tokens),
        JSON.stringify(canvas.tokenThemes),
        JSON.stringify(canvas.guidelines),
        JSON.stringify(canvas.references),
        JSON.stringify(canvas.components),
        JSON.stringify(canvas.statuses),
        canvas.createdAt,
        canvas.updatedAt,
      )
  }

  getCanvas(canvasId: string): NativeCanvas | undefined {
    const row = this.db.prepare('SELECT * FROM canvases WHERE id = ?').get(canvasId) as CanvasRow | undefined
    return row ? this.canvasOf(row) : undefined
  }

  listCanvasDocs(): NativeCanvas[] {
    const rows = this.db.prepare('SELECT * FROM canvases ORDER BY updated_at DESC').all() as unknown as CanvasRow[]
    return rows.map((row) => this.canvasOf(row))
  }

  deleteCanvas(canvasId: string): void {
    this.db.prepare('DELETE FROM frames WHERE canvas_id = ?').run(canvasId)
    this.db.prepare('DELETE FROM comments WHERE canvas_id = ?').run(canvasId)
    this.db.prepare('DELETE FROM assets WHERE canvas_id = ?').run(canvasId)
    this.db.prepare('DELETE FROM canvases WHERE id = ?').run(canvasId)
  }

  listCanvases(): { id: string; name: string; frame_count: number }[] {
    const rows = this.db.prepare('SELECT id, name FROM canvases ORDER BY updated_at DESC').all() as {
      id: string
      name: string
    }[]
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      frame_count: Number(
        (this.db.prepare('SELECT count(*) AS n FROM frames WHERE canvas_id = ?').get(row.id) as { n: number }).n,
      ),
    }))
  }

  saveFrame(frame: NativeFrame): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO frames
       (id,canvas_id,page_id,name,x,y,width,height,html,approval_status,hidden,version,created_at,updated_at,updated_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        frame.id,
        frame.canvasId,
        frame.pageId,
        frame.name,
        frame.x,
        frame.y,
        frame.width,
        frame.height,
        frame.html,
        frame.approvalStatus,
        frame.hidden ? 1 : 0,
        frame.version,
        frame.createdAt,
        frame.updatedAt,
        frame.updatedBy,
      )
    this.saveFrameVersion(frame)
  }

  private saveFrameVersion(frame: NativeFrame): void {
    this.db
      .prepare('INSERT OR REPLACE INTO frame_versions (frame_id,version,html,updated_at,updated_by) VALUES (?,?,?,?,?)')
      .run(frame.id, frame.version, frame.html, frame.updatedAt, frame.updatedBy)
  }

  frameVersions(frameId: string): { version: number; updatedAt: number; updatedBy: string; htmlBytes: number }[] {
    const rows = this.db
      .prepare('SELECT version,html,updated_at,updated_by FROM frame_versions WHERE frame_id = ? ORDER BY version DESC')
      .all(frameId) as { version: number; html: string; updated_at: number; updated_by: string }[]
    return rows.map((row) => ({
      version: row.version,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      htmlBytes: Buffer.byteLength(row.html),
    }))
  }

  restoreFrameVersion(frameId: string, version: number): NativeFrame | undefined {
    const frame = this.getFrame(frameId)
    const row = this.db
      .prepare('SELECT html FROM frame_versions WHERE frame_id = ? AND version = ?')
      .get(frameId, version) as { html: string } | undefined
    if (!frame || !row) return undefined
    frame.html = row.html
    frame.version += 1
    frame.updatedAt = now()
    this.saveFrame(frame)
    return frame
  }

  getFrame(frameId: string): NativeFrame | undefined {
    const row = this.db.prepare('SELECT * FROM frames WHERE id = ?').get(frameId) as FrameRow | undefined
    return row ? this.frameOf(row) : undefined
  }

  framesOf(canvasId: string): NativeFrame[] {
    const rows = this.db
      .prepare('SELECT * FROM frames WHERE canvas_id = ? ORDER BY created_at')
      .all(canvasId) as unknown as FrameRow[]
    return rows.map((row) => this.frameOf(row))
  }

  deleteFrame(frameId: string): void {
    this.db.prepare('DELETE FROM frames WHERE id = ?').run(frameId)
  }

  createKey(name: string): AgentKey {
    const key: AgentKey = { key: `dpk_${randomBytes(18).toString('hex')}`, name, createdAt: now(), revoked: false }
    this.db
      .prepare('INSERT INTO agent_keys (key,name,created_at,revoked) VALUES (?,?,?,0)')
      .run(key.key, key.name, key.createdAt)
    return key
  }

  ensureKey(key: string, name: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO agent_keys (key,name,created_at,revoked) VALUES (?,?,?,0)')
      .run(key, name, now())
  }

  keyFor(secret: string): AgentKey | undefined {
    const row = this.db.prepare('SELECT * FROM agent_keys WHERE key = ?').get(secret) as
      { key: string; name: string; created_at: number; revoked: number } | undefined
    if (!row || row.revoked) return undefined
    return { key: row.key, name: row.name, createdAt: row.created_at, revoked: false }
  }

  revokeKey(secret: string): boolean {
    return this.db.prepare('UPDATE agent_keys SET revoked = 1 WHERE key = ?').run(secret).changes > 0
  }

  saveAsset(canvasId: string, mime: string, bytes: Buffer): NativeAsset {
    const asset: NativeAsset = { id: id('a'), canvasId, mime, dataBase64: bytes.toString('base64'), createdAt: now() }
    this.db
      .prepare('INSERT INTO assets (id,canvas_id,mime,data_base64,created_at) VALUES (?,?,?,?,?)')
      .run(asset.id, asset.canvasId, asset.mime, asset.dataBase64, asset.createdAt)
    return asset
  }

  getAsset(assetId: string): NativeAsset | undefined {
    const row = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) as
      { id: string; canvas_id: string; mime: string; data_base64: string; created_at: number } | undefined
    return row
      ? { id: row.id, canvasId: row.canvas_id, mime: row.mime, dataBase64: row.data_base64, createdAt: row.created_at }
      : undefined
  }

  createTicket(canvasId: string): UploadTicket {
    const ticket: UploadTicket = {
      token: randomBytes(18).toString('hex'),
      canvasId,
      expiresAt: now() + 15 * 60_000,
      used: false,
    }
    this.db
      .prepare('INSERT INTO upload_tickets (token,canvas_id,expires_at,used) VALUES (?,?,?,0)')
      .run(ticket.token, ticket.canvasId, ticket.expiresAt)
    return ticket
  }

  takeTicket(token: string): UploadTicket | undefined {
    const row = this.db.prepare('SELECT * FROM upload_tickets WHERE token = ?').get(token) as
      { token: string; canvas_id: string; expires_at: number; used: number } | undefined
    if (!row || row.used || row.expires_at < now()) return undefined
    this.db.prepare('UPDATE upload_tickets SET used = 1 WHERE token = ?').run(token)
    return { token: row.token, canvasId: row.canvas_id, expiresAt: row.expires_at, used: true }
  }

  private commentOf(row: CommentRow): NativeComment {
    return {
      id: row.id,
      canvasId: row.canvas_id,
      ...(row.frame_id ? { frameId: row.frame_id } : {}),
      ...(row.element_id ? { elementId: row.element_id } : {}),
      ...(row.page_id ? { pageId: row.page_id } : {}),
      ...(row.x !== null ? { x: row.x } : {}),
      ...(row.y !== null ? { y: row.y } : {}),
      ...(row.element_origin_x !== null && row.element_origin_y !== null
        ? { elementOrigin: { x: row.element_origin_x, y: row.element_origin_y } }
        : {}),
      snippet: row.snippet ?? '',
      ...(row.parent_id ? { parentId: row.parent_id } : {}),
      from: row.author,
      ...(row.author_user_id ? { fromUserId: row.author_user_id } : {}),
      text: row.body,
      at: row.at,
      ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
      ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
    }
  }

  private writeComment(comment: NativeComment): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO comments
       (id,canvas_id,frame_id,element_id,page_id,x,y,element_origin_x,element_origin_y,snippet,parent_id,author,author_user_id,body,at,resolved_at,resolved_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        comment.id,
        comment.canvasId,
        comment.frameId ?? null,
        comment.elementId ?? null,
        comment.pageId ?? null,
        comment.x ?? null,
        comment.y ?? null,
        comment.elementOrigin?.x ?? null,
        comment.elementOrigin?.y ?? null,
        comment.snippet ?? '',
        comment.parentId ?? null,
        comment.from,
        comment.fromUserId ?? null,
        comment.text,
        comment.at,
        comment.resolvedAt ?? null,
        comment.resolvedBy ?? null,
      )
  }

  private anchorOf(comment: NativeComment): NativeCommentAnchor {
    return {
      ...(comment.frameId ? { frameId: comment.frameId } : {}),
      ...(comment.elementId ? { elementId: comment.elementId } : {}),
      ...(comment.pageId ? { pageId: comment.pageId } : {}),
      ...(comment.x !== undefined ? { x: comment.x } : {}),
      ...(comment.y !== undefined ? { y: comment.y } : {}),
      ...(comment.elementOrigin ? { elementOrigin: comment.elementOrigin } : {}),
      snippet: comment.snippet ?? '',
    }
  }

  private withAnchor(comment: NativeComment, anchor: NativeCommentAnchor): NativeComment {
    const {
      frameId: _frameId,
      elementId: _elementId,
      pageId: _pageId,
      x: _x,
      y: _y,
      elementOrigin: _elementOrigin,
      snippet: _snippet,
      ...rest
    } = comment
    return { ...rest, ...anchor, snippet: anchor.snippet ?? '' }
  }

  listComments(canvasId: string, frameId?: string, includeResolved = false): NativeComment[] {
    const rows = this.db
      .prepare('SELECT * FROM comments WHERE canvas_id = ? ORDER BY at DESC')
      .all(canvasId) as unknown as CommentRow[]
    return rows
      .filter((row) => (!frameId || row.frame_id === frameId) && (includeResolved || row.resolved_at === null))
      .map((row) => this.commentOf(row))
  }

  getComment(commentId: string): NativeComment | undefined {
    const row = this.db.prepare('SELECT * FROM comments WHERE id = ?').get(commentId) as CommentRow | undefined
    return row ? this.commentOf(row) : undefined
  }

  commentRoot(commentId: string): NativeComment | undefined {
    const found = this.getComment(commentId)
    if (!found) return undefined
    return found.parentId ? this.getComment(found.parentId) : found
  }

  commentThread(comment: NativeComment): NativeComment[] {
    const rootId = comment.parentId ?? comment.id
    return this.listComments(comment.canvasId, undefined, true)
      .filter((entry) => entry.id === rootId || entry.parentId === rootId)
      .sort((a, b) => a.at - b.at)
  }

  resolveComment(commentId: string, resolvedBy?: string): NativeComment | undefined {
    const found = this.getComment(commentId)
    if (!found) return undefined
    if (found.resolvedAt) return found
    const at = now()
    const closing = found.parentId
      ? [found]
      : this.commentThread(found).filter(
          (entry) => entry.id === found.id || (entry.parentId === found.id && !entry.resolvedAt),
        )
    for (const entry of closing) {
      entry.resolvedAt = at
      if (resolvedBy) entry.resolvedBy = resolvedBy
      this.writeComment(entry)
    }
    return this.getComment(commentId)
  }

  deleteComment(commentId: string): void {
    this.db.prepare('DELETE FROM comments WHERE id = ?').run(commentId)
  }

  addComment(
    canvasId: string,
    text: string,
    author: string,
    parentId?: string,
    anchor: NativeCommentAnchor = {},
    fromUserId?: string,
  ): NativeComment | undefined {
    const root = parentId ? this.commentRoot(parentId) : undefined
    if (parentId && (!root || root.canvasId !== canvasId || root.resolvedAt)) return undefined
    const latest = this.db.prepare('SELECT MAX(at) AS latest FROM comments WHERE canvas_id = ?').get(canvasId) as
      { latest: number | null } | undefined
    const comment: NativeComment = {
      id: id('cm'),
      canvasId,
      ...(root ? this.anchorOf(root) : anchor),
      ...(root ? { parentId: root.id } : {}),
      from: author,
      ...(fromUserId ? { fromUserId } : {}),
      text: text.trim(),
      at: Math.max(now(), (latest?.latest ?? 0) + 1),
    }
    if (!comment.text) return undefined
    this.writeComment(comment)
    return comment
  }

  moveComment(commentId: string, anchor: NativeCommentAnchor): NativeComment | undefined {
    const root = this.commentRoot(commentId)
    if (!root) return undefined
    if (anchor.frameId) {
      const frame = this.getFrame(anchor.frameId)
      if (!frame || frame.canvasId !== root.canvasId) return undefined
    } else if (anchor.pageId) {
      const canvas = this.getCanvas(root.canvasId)
      if (!canvas?.pages.some((page) => page.id === anchor.pageId)) return undefined
    } else return undefined
    let moved: NativeComment | undefined
    for (const entry of this.commentThread(root)) {
      const next = this.withAnchor(entry, anchor)
      this.writeComment(next)
      if (entry.id === root.id) moved = next
    }
    return moved
  }

  private userOf(row: {
    id: string
    name: string
    email: string
    password_hash: string
    image: string | null
    created_at: number
    updated_at: number
  }): NativeUser {
    return {
      id: row.id,
      name: row.name,
      email: row.email,
      passwordHash: row.password_hash,
      ...(row.image ? { image: row.image } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  createUser(name: string, email: string, passwordHash: string): NativeUser {
    const at = now()
    const user: NativeUser = {
      id: id('u'),
      name,
      email: email.toLowerCase(),
      passwordHash,
      createdAt: at,
      updatedAt: at,
    }
    this.db
      .prepare('INSERT INTO users (id,name,email,password_hash,image,created_at,updated_at) VALUES (?,?,?,?,NULL,?,?)')
      .run(user.id, user.name, user.email, user.passwordHash, user.createdAt, user.updatedAt)
    return user
  }

  saveUser(user: NativeUser): void {
    user.updatedAt = now()
    this.db
      .prepare('UPDATE users SET name = ?, password_hash = ?, image = ?, updated_at = ? WHERE id = ?')
      .run(user.name, user.passwordHash, user.image ?? null, user.updatedAt, user.id)
  }

  userByEmail(email: string): NativeUser | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE email = ?').get(email.toLowerCase()) as
      | {
          id: string
          name: string
          email: string
          password_hash: string
          image: string | null
          created_at: number
          updated_at: number
        }
      | undefined
    return row ? this.userOf(row) : undefined
  }

  userById(userId: string): NativeUser | undefined {
    const row = this.db.prepare('SELECT * FROM users WHERE id = ?').get(userId) as
      | {
          id: string
          name: string
          email: string
          password_hash: string
          image: string | null
          created_at: number
          updated_at: number
        }
      | undefined
    return row ? this.userOf(row) : undefined
  }

  ensureLocalUser(): NativeUser {
    return this.userByEmail('local@doop.native') ?? this.createUser('Local designer', 'local@doop.native', '')
  }

  createSession(userId: string): NativeSession {
    const session: NativeSession = {
      token: randomBytes(24).toString('base64url'),
      userId,
      expiresAt: now() + 30 * 24 * 60 * 60_000,
      createdAt: now(),
    }
    this.db
      .prepare('INSERT INTO sessions (token,user_id,expires_at,created_at) VALUES (?,?,?,?)')
      .run(session.token, session.userId, session.expiresAt, session.createdAt)
    return session
  }

  sessionFor(token: string): NativeSession | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE token = ?').get(token) as
      { token: string; user_id: string; expires_at: number; created_at: number } | undefined
    if (!row) return undefined
    if (row.expires_at < now()) {
      this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
      return undefined
    }
    return { token: row.token, userId: row.user_id, expiresAt: row.expires_at, createdAt: row.created_at }
  }

  deleteSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
  }

  deleteOtherSessions(userId: string, keepToken: string): void {
    this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token != ?').run(userId, keepToken)
  }

  createCliCode(name: string, challenge: string): string {
    const code = randomBytes(12).toString('hex')
    this.db
      .prepare('INSERT INTO cli_codes (code,name,challenge,expires_at) VALUES (?,?,?,?)')
      .run(code, name, challenge, now() + 2 * 60_000)
    return code
  }

  takeCliCode(code: string): { name: string; challenge: string } | undefined {
    const row = this.db.prepare('SELECT * FROM cli_codes WHERE code = ?').get(code) as
      { name: string; challenge: string; expires_at: number } | undefined
    if (!row || row.expires_at < now()) return undefined
    this.db.prepare('DELETE FROM cli_codes WHERE code = ?').run(code)
    return { name: row.name, challenge: row.challenge }
  }

  close(): void {
    this.db.close()
  }
}

export const openNativeDb = () =>
  // eslint-disable-next-line no-restricted-syntax -- the native executable cannot import the production environment graph
  new NativeDb(process.env.DOOP_NATIVE_DB ?? join(process.cwd(), 'data', 'native', 'doop.sqlite'))

export const touchToken = (tokens: NativeToken[], token: NativeToken): 'created' | 'updated' => {
  const index = tokens.findIndex((entry) => entry.name === token.name)
  if (index < 0) {
    tokens.push(token)
    return 'created'
  }
  tokens[index] = token
  return 'updated'
}

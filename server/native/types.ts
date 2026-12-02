export interface NativePage {
  id: string
  name: string
  startFrameId?: string
  background?: string
}

import type { TokenType } from '../../shared/designTokens.ts'

export interface NativeToken {
  name: string
  type: TokenType
  value: string
  themes?: Record<string, string>
  description?: string
  order: number
  updatedAt: number
  updatedBy: string
}

export interface NativeComponent {
  id: string
  canvasId: string
  name: string
  description: string
  rev: number
  props: unknown[]
  template: string
  css: string
  head: string[]
  mainFrameId?: string
  createdAt: number
  updatedAt: number
}

export interface NativeCanvas {
  id: string
  name: string
  pages: NativePage[]
  tokens: NativeToken[]
  tokenThemes: string[]
  guidelines: unknown[]
  references: unknown[]
  components: NativeComponent[]
  statuses: Record<string, string>
  createdAt: number
  updatedAt: number
}

export interface NativeFrame {
  id: string
  canvasId: string
  pageId: string
  name: string
  x: number
  y: number
  width: number
  height: number
  html: string
  approvalStatus: string
  hidden: boolean
  version: number
  createdAt: number
  updatedAt: number
  updatedBy: string
}

export interface NativeAsset {
  id: string
  canvasId: string
  mime: string
  dataBase64: string
  createdAt: number
}

export interface NativeCommentAnchor {
  frameId?: string
  elementId?: string
  pageId?: string
  x?: number
  y?: number
  elementOrigin?: { x: number; y: number }
  snippet?: string
}

export interface NativeComment extends NativeCommentAnchor {
  id: string
  canvasId: string
  parentId?: string
  from: string
  fromUserId?: string
  text: string
  at: number
  resolvedBy?: string
  resolvedAt?: number
}

export interface FrameMeta {
  id: string
  name: string
  pageId?: string
  width: number
  height: number
  approvalStatus: string
  updatedAt: string
  updatedBy: string
  version: string
}

export interface AgentKey {
  key: string
  name: string
  createdAt: number
  revoked: boolean
}

export interface UploadTicket {
  token: string
  canvasId: string
  expiresAt: number
  used: boolean
}

export interface NativeUser {
  id: string
  name: string
  email: string
  passwordHash: string
  image?: string
  createdAt: number
  updatedAt: number
}

export interface NativeSession {
  token: string
  userId: string
  expiresAt: number
  createdAt: number
}

import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export interface NativeSocket {
  send(value: unknown): void
  close(): void
}

interface RoomMember {
  socket: NativeSocket
  canvasId: string
}

const encodeFrame = (payload: Buffer, opcode: number): Buffer => {
  const length = payload.length
  if (length < 126) {
    const frame = Buffer.alloc(2 + length)
    frame[0] = 0x80 | opcode
    frame[1] = length
    payload.copy(frame, 2)
    return frame
  }
  if (length < 65536) {
    const frame = Buffer.alloc(4 + length)
    frame[0] = 0x80 | opcode
    frame[1] = 126
    frame.writeUInt16BE(length, 2)
    payload.copy(frame, 4)
    return frame
  }
  const frame = Buffer.alloc(10 + length)
  frame[0] = 0x80 | opcode
  frame[1] = 127
  frame.writeBigUInt64BE(BigInt(length), 2)
  payload.copy(frame, 10)
  return frame
}

class WebSocketConnection implements NativeSocket {
  private readonly socket: Socket
  private pending = Buffer.alloc(0)
  private closed = false
  onMessage: (message: unknown) => void = () => {}
  onClose: () => void = () => {}

  constructor(socket: Socket) {
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.read(chunk))
    socket.on('close', () => this.markClosed())
    socket.on('error', () => this.close())
  }

  private markClosed(): void {
    if (this.closed) return
    this.closed = true
    this.onClose()
  }

  private read(chunk: Buffer): void {
    this.pending = Buffer.concat([this.pending, chunk])
    for (;;) {
      if (this.pending.length < 2) return
      const first = this.pending[0] ?? 0
      const second = this.pending[1] ?? 0
      const opcode = first & 0x0f
      const masked = (second & 0x80) !== 0
      let length = second & 0x7f
      let offset = 2
      if (length === 126) {
        if (this.pending.length < 4) return
        length = this.pending.readUInt16BE(2)
        offset = 4
      } else if (length === 127) {
        if (this.pending.length < 10) return
        length = Number(this.pending.readBigUInt64BE(2))
        offset = 10
      }
      const maskOffset = offset
      if (masked) offset += 4
      if (this.pending.length < offset + length) return
      const payload = Buffer.from(this.pending.subarray(offset, offset + length))
      if (masked) {
        for (let index = 0; index < payload.length; index += 1)
          payload[index] = (payload[index] ?? 0) ^ (this.pending[maskOffset + (index % 4)] ?? 0)
      }
      this.pending = Buffer.from(this.pending.subarray(offset + length))
      if (opcode === 8) {
        this.close()
        return
      }
      if (opcode === 9) {
        this.socket.write(encodeFrame(payload, 10))
        continue
      }
      if (opcode !== 1) continue
      try {
        this.onMessage(JSON.parse(payload.toString('utf8')))
      } catch {
        /* malformed client input is ignored: the room protocol is JSON text */
      }
    }
  }

  send(value: unknown): void {
    if (this.closed) return
    this.socket.write(encodeFrame(Buffer.from(JSON.stringify(value), 'utf8'), 1))
  }

  close(): void {
    if (this.closed) return
    try {
      this.socket.write(encodeFrame(Buffer.alloc(0), 8))
      this.socket.end()
    } catch {
      this.socket.destroy()
    }
    this.markClosed()
  }
}

export class NativeRooms {
  private readonly members = new Map<string, RoomMember[]>()

  upgrade(req: IncomingMessage, socket: Socket): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const match = /^\/room\/([^/]+)$/.exec(url.pathname)
    const key = req.headers['sec-websocket-key']
    if (!match || typeof key !== 'string') return false
    const canvasId = decodeURIComponent(match[1] ?? '')
    const accept = createHash('sha1').update(`${key}${GUID}`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const connection = new WebSocketConnection(socket)
    const member: RoomMember = { socket: connection, canvasId }
    connection.onClose = () => {
      const list = this.members.get(canvasId) ?? []
      this.members.set(
        canvasId,
        list.filter((entry) => entry !== member),
      )
    }
    connection.onMessage = (message) => {
      this.broadcast(canvasId, { type: 'client', message })
    }
    const list = this.members.get(canvasId) ?? []
    list.push(member)
    this.members.set(canvasId, list)
    connection.send({ type: 'hello', canvas: canvasId })
    return true
  }

  broadcast(canvasId: string, message: unknown): void {
    for (const member of this.members.get(canvasId) ?? []) member.socket.send(message)
  }
}

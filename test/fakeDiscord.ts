import { createHash } from 'node:crypto'
import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

export const BOT_ID = '112233445566778899'
// Valid-looking Discord bot token whose first segment base64-decodes to BOT_ID
export const TOKEN = `${Buffer.from(BOT_ID, 'utf8').toString('base64').replace(/=+$/, '')}.Gh12Ab.MockDiscordSecretTokenValue0123456789`

export interface RecordedRequest {
  method: string
  path: string
  query: Record<string, string>
  headers: Record<string, string | string[] | undefined>
  rawBody: Buffer
  json?: any
  multipart?: { fields: Record<string, string>; files: Record<string, { filename: string; contentType: string; data: Buffer }> }
}

export interface RouteResult {
  status?: number
  headers?: Record<string, string>
  body?: unknown
}

export type RouteHandler = (req: RecordedRequest) => RouteResult | Promise<RouteResult> | undefined

/** Minimal zero-dep RFC 6455 server connection for FakeDiscord Gateway tests. */
export class FakeWsConnection {
  readonly received: any[] = []
  private buffer: Buffer = Buffer.alloc(0)
  private closed = false
  private waiters: { predicate: (msg: any) => boolean; resolve: (msg: any) => void }[] = []

  constructor(private readonly socket: Duplex, readonly url: string) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk))
    socket.on('error', () => {
      this.closed = true
    })
    socket.on('close', () => {
      this.closed = true
    })
  }

  sendJson(payload: unknown) {
    this.sendText(JSON.stringify(payload))
  }

  sendText(text: string) {
    this.sendFrame(0x01, Buffer.from(text, 'utf8'))
  }

  sendFragmentedText(parts: string[]) {
    parts.forEach((part, idx) => {
      const opcode = idx === 0 ? 0x01 : 0x00
      const fin = idx === parts.length - 1
      this.sendFrame(opcode, Buffer.from(part, 'utf8'), fin)
    })
  }

  sendPing(payload = 'ping') {
    this.sendFrame(0x09, Buffer.from(payload, 'utf8'))
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.socket.destroyed) return
    const reasonBuf = Buffer.from(reason, 'utf8')
    const buf = Buffer.allocUnsafe(2 + reasonBuf.length)
    buf.writeUInt16BE(code, 0)
    reasonBuf.copy(buf, 2)
    this.sendFrame(0x08, buf)
    this.socket.end()
    this.closed = true
  }

  waitFor(predicate: (msg: any) => boolean, timeoutMs = 5000): Promise<any> {
    const existing = this.received.find(predicate)
    if (existing !== undefined) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter(w => w.resolve !== wrapped)
        reject(new Error('Timed out waiting for WS message'))
      }, timeoutMs)
      const wrapped = (msg: any) => {
        clearTimeout(timer)
        resolve(msg)
      }
      this.waiters.push({ predicate, resolve: wrapped })
    })
  }

  private sendFrame(opcode: number, payload: Buffer, fin = true) {
    if (this.socket.destroyed) return
    const len = payload.length
    let header: Buffer
    if (len < 126) {
      header = Buffer.from([(fin ? 0x80 : 0) | opcode, len])
    } else if (len <= 0xffff) {
      header = Buffer.allocUnsafe(4)
      header[0] = (fin ? 0x80 : 0) | opcode
      header[1] = 126
      header.writeUInt16BE(len, 2)
    } else {
      header = Buffer.allocUnsafe(10)
      header[0] = (fin ? 0x80 : 0) | opcode
      header[1] = 127
      header.writeBigUInt64BE(BigInt(len), 2)
    }
    this.socket.write(Buffer.concat([header, payload]))
  }

  private onData(chunk: Buffer) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let len = b1 & 0x7f
      let offset = 2
      if (len === 126) {
        if (this.buffer.length < 4) return
        len = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (this.buffer.length < 10) return
        len = Number(this.buffer.readBigUInt64BE(2))
        offset = 10
      }
      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + len) return
      const payload = Buffer.from(this.buffer.subarray(offset, offset + len))
      if (masked) {
        const mask = this.buffer.subarray(maskOffset, maskOffset + 4)
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      }
      this.buffer = this.buffer.subarray(offset + len)

      if (opcode === 0x08) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
        this.push({ _close: { code, reason } })
        this.close(code, reason)
        return
      }
      if (opcode === 0x0a) {
        this.push({ _pong: payload.toString('utf8') })
        continue
      }
      if (opcode === 0x01) {
        const text = payload.toString('utf8')
        let parsed: any = text
        try { parsed = JSON.parse(text) } catch { /* raw text */ }
        this.push(parsed)
      }
    }
  }

  private push(msg: any) {
    this.received.push(msg)
    const remaining: typeof this.waiters = []
    for (const waiter of this.waiters) {
      if (waiter.predicate(msg)) waiter.resolve(msg)
      else remaining.push(waiter)
    }
    this.waiters = remaining
  }
}

/** Local fake Discord REST v10 + Gateway v10 WebSocket server bound to `127.0.0.1:0`. */
export class FakeDiscord {
  private server?: http.Server
  endpoint = ''
  gatewayUrl = ''
  readonly requests: RecordedRequest[] = []
  readonly connections: FakeWsConnection[] = []
  readonly routes = new Map<string, RouteHandler>()
  onWsConnect?: (conn: FakeWsConnection) => void
  /** Optional text frame bundled into the same write as HTTP 101 Switching Protocols */
  bundledUpgradeFrame?: string
  private reqWaiters: { predicate: (req: RecordedRequest) => boolean; resolve: (req: RecordedRequest) => void }[] = []
  private connWaiters: ((conn: FakeWsConnection) => void)[] = []

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handleHttp(req, res)
    })
    this.server.on('upgrade', (req, socket, head) => {
      const key = req.headers['sec-websocket-key']
      if (typeof key !== 'string') {
        socket.destroy()
        return
      }
      const accept = createHash('sha1').update(key + WS_GUID).digest('base64')
      const upgradeResp = Buffer.from([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'))
      if (this.bundledUpgradeFrame) {
        const payload = Buffer.from(this.bundledUpgradeFrame, 'utf8')
        const frame = Buffer.concat([Buffer.from([0x81, payload.length]), payload])
        socket.write(Buffer.concat([upgradeResp, frame]))
      } else {
        socket.write(upgradeResp)
      }
      const conn = new FakeWsConnection(socket, req.url || '/')
      this.connections.push(conn)
      if (head.length > 0) socket.unshift(head)
      this.onWsConnect?.(conn)
      const waiter = this.connWaiters.shift()
      waiter?.(conn)
    })

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', resolve)
    })
    const { port } = this.server.address() as AddressInfo
    this.endpoint = `http://127.0.0.1:${port}/api/v10`
    this.gatewayUrl = `ws://127.0.0.1:${port}/gateway`
  }

  async stop(): Promise<void> {
    for (const conn of this.connections) conn.close(1000)
    if (!this.server) return
    this.server.closeAllConnections()
    await new Promise<void>(resolve => this.server!.close(() => resolve()))
    this.server = undefined
  }

  waitForRequest(predicate: (req: RecordedRequest) => boolean, timeoutMs = 5000): Promise<RecordedRequest> {
    const found = this.requests.find(predicate)
    if (found) return Promise.resolve(found)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.reqWaiters = this.reqWaiters.filter(w => w.resolve !== wrapped)
        reject(new Error('Timed out waiting for HTTP request'))
      }, timeoutMs)
      const wrapped = (req: RecordedRequest) => {
        clearTimeout(timer)
        resolve(req)
      }
      this.reqWaiters.push({ predicate, resolve: wrapped })
    })
  }

  waitForConnection(index = 0, timeoutMs = 5000): Promise<FakeWsConnection> {
    if (this.connections[index]) return Promise.resolve(this.connections[index])
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for WS connection #${index}`)), timeoutMs)
      const check = () => {
        if (this.connections[index]) {
          clearTimeout(timer)
          resolve(this.connections[index])
        } else {
          this.connWaiters.push(check)
        }
      }
      this.connWaiters.push(check)
    })
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const rawBody = Buffer.concat(chunks)
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1')
    const apiPath = parsedUrl.pathname.startsWith('/api/v10')
      ? parsedUrl.pathname.slice('/api/v10'.length) || '/'
      : parsedUrl.pathname
    const query: Record<string, string> = {}
    for (const [k, v] of parsedUrl.searchParams.entries()) query[k] = v

    const contentType = String(req.headers['content-type'] ?? '')
    let json: any
    let multipart: RecordedRequest['multipart']
    if (contentType.includes('application/json') && rawBody.length) {
      try { json = JSON.parse(rawBody.toString('utf8')) } catch { /* ignore */ }
    } else if (contentType.includes('multipart/form-data')) {
      multipart = parseMultipart(rawBody, contentType)
      if (multipart.fields.payload_json) {
        try { json = JSON.parse(multipart.fields.payload_json) } catch { /* ignore */ }
      }
    }

    const record: RecordedRequest = {
      method: req.method || 'GET',
      path: apiPath,
      query,
      headers: req.headers,
      rawBody,
      json,
      multipart,
    }
    this.requests.push(record)
    const remaining: typeof this.reqWaiters = []
    for (const waiter of this.reqWaiters) {
      if (waiter.predicate(record)) waiter.resolve(record)
      else remaining.push(waiter)
    }
    this.reqWaiters = remaining

    const key = `${record.method} ${record.path}`
    const custom = this.routes.get(key) ?? this.routes.get(record.path)
    const result = custom ? await custom(record) : this.defaultRoute(record)
    const status = result?.status ?? 200
    const headers: Record<string, string> = { ...result?.headers }
    if (status === 204) {
      res.writeHead(204, headers)
      res.end()
      return
    }
    if (Buffer.isBuffer(result?.body)) {
      res.writeHead(status, headers)
      res.end(result.body)
      return
    }
    headers['content-type'] ??= 'application/json'
    res.writeHead(status, headers)
    res.end(JSON.stringify(result?.body ?? {}))
  }

  private defaultRoute(req: RecordedRequest): RouteResult {
    if (req.method === 'GET' && req.path === '/users/@me') {
      return {
        body: { id: BOT_ID, username: 'LilliaBot', global_name: 'Lillia', avatar: 'abc123', bot: true },
      }
    }
    if (req.method === 'GET' && req.path === '/oauth2/applications/@me') {
      return {
        body: { id: BOT_ID, name: 'LilliaBot', flags: (1 << 18) | (1 << 14) },
      }
    }
    if (req.method === 'GET' && req.path === '/gateway/bot') {
      return {
        body: { url: this.gatewayUrl, shards: 1 },
      }
    }
    if (req.method === 'POST' && /^\/interactions\/[^/]+\/[^/]+\/callback$/.test(req.path)) {
      return { status: 204 }
    }
    if (req.method === 'POST' && /^\/channels\/[^/]+\/messages$/.test(req.path)) {
      const channelId = req.path.split('/')[2]
      return {
        body: {
          id: String(Date.now()),
          channel_id: channelId,
          author: { id: BOT_ID, username: 'LilliaBot', bot: true },
          content: req.json?.content ?? '',
          timestamp: new Date().toISOString(),
          embeds: req.json?.embeds ?? [],
          components: req.json?.components ?? [],
          attachments: (req.json?.attachments ?? []).map((a: any, i: number) => ({
            id: String(1000 + i),
            filename: a.filename,
            size: req.multipart?.files[`files[${i}]`]?.data.length ?? 0,
            url: `${this.endpoint}/cdn/${a.filename}`,
          })),
        },
      }
    }
    return { status: 200, body: {} }
  }
}

function parseMultipart(raw: Buffer, contentType: string): NonNullable<RecordedRequest['multipart']> {
  const match = /boundary=([^\s;]+)/i.exec(contentType)
  const fields: Record<string, string> = {}
  const files: Record<string, { filename: string; contentType: string; data: Buffer }> = {}
  if (!match) return { fields, files }

  const boundary = `--${match[1].replace(/^"|"$/g, '')}`
  const parts = raw.toString('latin1').split(boundary).slice(1, -1)
  for (const part of parts) {
    const cleaned = part.startsWith('\r\n') ? part.slice(2) : part
    const trimmed = cleaned.endsWith('\r\n') ? cleaned.slice(0, -2) : cleaned
    const sep = trimmed.indexOf('\r\n\r\n')
    if (sep < 0) continue
    const headerBlock = trimmed.slice(0, sep)
    const bodyLatin1 = trimmed.slice(sep + 4)
    const nameMatch = /name="([^"]+)"/i.exec(headerBlock)
    if (!nameMatch) continue
    const fieldName = nameMatch[1]
    const fileMatch = /filename="([^"]*)"/i.exec(headerBlock)
    const ctMatch = /content-type:\s*([^\r\n]+)/i.exec(headerBlock)
    if (fileMatch) {
      files[fieldName] = {
        filename: fileMatch[1],
        contentType: ctMatch ? ctMatch[1].trim() : 'application/octet-stream',
        data: Buffer.from(bodyLatin1, 'latin1'),
      }
    } else {
      fields[fieldName] = Buffer.from(bodyLatin1, 'latin1').toString('utf8')
    }
  }
  return { fields, files }
}

/** Local HTTP CONNECT proxy server for zero-dep WebSocket proxy tests. */
export async function startFakeHttpProxy(requiredAuth?: { user: string; pass: string }) {
  const connects: { target: string; auth?: string }[] = []
  const sockets = new Set<Duplex>()
  const server = http.createServer((_req, res) => {
    res.writeHead(405)
    res.end()
  })
  server.on('connect', (req, clientSocket, head) => {
    sockets.add(clientSocket)
    clientSocket.on('close', () => sockets.delete(clientSocket))
    const auth = req.headers['proxy-authorization']
    connects.push({ target: req.url || '', auth: typeof auth === 'string' ? auth : undefined })
    if (requiredAuth) {
      const expected = `Basic ${Buffer.from(`${requiredAuth.user}:${requiredAuth.pass}`).toString('base64')}`
      if (auth !== expected) {
        clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        clientSocket.destroy()
        return
      }
    }
    const [host, portStr] = (req.url || '').split(':')
    const upstream = net.connect(Number(portStr), host, () => {
      sockets.add(upstream)
      upstream.on('close', () => sockets.delete(upstream))
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
    upstream.on('close', () => clientSocket.destroy())
    clientSocket.on('close', () => upstream.destroy())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}`,
    connects,
    async stop() {
      for (const s of sockets) s.destroy()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

/** Local SOCKS5 proxy server (RFC 1928 + RFC 1929) for zero-dep WebSocket proxy tests. */
export async function startFakeSocks5Proxy(requiredAuth?: { user: string; pass: string }) {
  const targets: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((client) => {
    sockets.add(client)
    client.on('close', () => sockets.delete(client))
    let state: 'greeting' | 'auth' | 'connect' | 'tunnel' = 'greeting'
    let buf: Buffer = Buffer.alloc(0)
    let upstream: net.Socket | undefined

    const onData = (chunk: Buffer) => {
      if (state === 'tunnel') {
        upstream?.write(chunk)
        return
      }
      buf = Buffer.concat([buf, chunk])
      while (buf.length > 0 && state !== 'tunnel') {
        if (state === 'greeting') {
          if (buf.length < 2) return
          const nmethods = buf[1]
          if (buf.length < 2 + nmethods) return
          const methods = [...buf.subarray(2, 2 + nmethods)]
          buf = buf.subarray(2 + nmethods)
          if (requiredAuth) {
            if (!methods.includes(0x02)) {
              client.write(Buffer.from([0x05, 0xff]))
              client.end()
              return
            }
            client.write(Buffer.from([0x05, 0x02]))
            state = 'auth'
          } else {
            client.write(Buffer.from([0x05, 0x00]))
            state = 'connect'
          }
        } else if (state === 'auth') {
          if (buf.length < 2) return
          const ulen = buf[1]
          if (buf.length < 3 + ulen) return
          const user = buf.subarray(2, 2 + ulen).toString('utf8')
          const plen = buf[2 + ulen]
          if (buf.length < 3 + ulen + plen) return
          const pass = buf.subarray(3 + ulen, 3 + ulen + plen).toString('utf8')
          buf = buf.subarray(3 + ulen + plen)
          if (user === requiredAuth!.user && pass === requiredAuth!.pass) {
            client.write(Buffer.from([0x01, 0x00]))
            state = 'connect'
          } else {
            client.write(Buffer.from([0x01, 0x01]))
            client.end()
            return
          }
        } else if (state === 'connect') {
          if (buf.length < 4) return
          const atyp = buf[3]
          let host = ''
          let addrEnd = 4
          if (atyp === 0x01) {
            if (buf.length < 10) return
            host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`
            addrEnd = 8
          } else if (atyp === 0x03) {
            if (buf.length < 5) return
            const len = buf[4]
            if (buf.length < 5 + len + 2) return
            host = buf.subarray(5, 5 + len).toString('utf8')
            addrEnd = 5 + len
          } else {
            client.write(Buffer.from([0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            client.end()
            return
          }
          const port = buf.readUInt16BE(addrEnd)
          const leftover = buf.subarray(addrEnd + 2)
          buf = Buffer.alloc(0)
          targets.push(`${host}:${port}`)
          state = 'tunnel'
          upstream = net.connect(port, host, () => {
            client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]))
            if (leftover.length) upstream!.write(leftover)
            upstream!.on('data', data => client.write(data))
            upstream!.on('close', () => client.end())
            upstream!.on('error', () => client.destroy())
          })
          upstream.on('error', () => {
            client.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]))
            client.destroy()
          })
        }
      }
    }
    client.on('data', onData)
    client.on('close', () => upstream?.destroy())
    client.on('error', () => upstream?.destroy())
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return {
    url: `socks5://127.0.0.1:${port}`,
    targets,
    async stop() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

import { createHash, randomBytes } from 'node:crypto'
import net from 'node:net'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'

export const WS_READY_STATE = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const

export interface GatewaySocket {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  terminate(): void
  onopen?: () => void
  onmessage?: (data: string) => void
  onclose?: (code: number, reason: string) => void
  onerror?: (error: Error) => void
}

export interface ConnectSocketOptions {
  /** Resolved via `ctx.http.proxy(wsUrl)`. Empty string means direct connection. */
  proxyUrl?: string
  signal?: AbortSignal
  headers?: Record<string, string>
  /** Handshake timeout in ms (default 30_000). */
  connectTimeout?: number
  /** TLS certificate verification override (testing only; defaults to true). */
  rejectUnauthorized?: boolean
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024
const DEFAULT_CONNECT_TIMEOUT = 30_000

/**
 * Connects a WebSocket client using zero external dependencies:
 * - Direct (`!proxyUrl`): Node.js >=22 native global `WebSocket`
 * - Proxied (`http://`, `https://`, `socks5://`, `socks5h://`): RFC 6455 client over `node:net` / `node:tls` tunnel
 */
export function connectGatewaySocket(url: string, options: ConnectSocketOptions = {}): GatewaySocket {
  const proxyUrl = options.proxyUrl?.trim()
  if (!proxyUrl) return new DirectWebSocket(url, options.signal)
  return new ProxiedWebSocket(url, proxyUrl, options)
}

/** Strips proxy credentials before a URL can reach an error message or log line. */
export function sanitizeProxyUrl(proxyUrl: string): string {
  try {
    const parsed = new URL(proxyUrl)
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : ''
      parsed.password = parsed.password ? '***' : ''
    }
    return parsed.href.replace(/\/$/, '')
  } catch {
    return '<proxy>'
  }
}

class DirectWebSocket implements GatewaySocket {
  private readonly ws: WebSocket
  private closed = false
  private readonly onAbort?: () => void
  onopen?: () => void
  onmessage?: (data: string) => void
  onclose?: (code: number, reason: string) => void
  onerror?: (error: Error) => void

  constructor(url: string, private readonly signal?: AbortSignal) {
    this.ws = new WebSocket(url)
    this.ws.addEventListener('open', () => {
      if (!this.closed) this.onopen?.()
    })
    this.ws.addEventListener('message', (event) => {
      if (this.closed) return
      const data = event.data
      if (typeof data === 'string') {
        this.onmessage?.(data)
      } else if (data instanceof ArrayBuffer) {
        this.onmessage?.(Buffer.from(data).toString('utf8'))
      } else if (data instanceof Blob) {
        void data.text().then(text => {
          if (!this.closed) this.onmessage?.(text)
        })
      }
    })
    this.ws.addEventListener('error', (event) => {
      if (this.closed) return
      const err = (event as ErrorEvent).error
      const message = err instanceof Error ? err.message : (event as ErrorEvent).message || 'WebSocket 连接出错'
      this.onerror?.(err instanceof Error ? err : new Error(message))
    })
    this.ws.addEventListener('close', (event) => {
      this.finish(event.code, event.reason)
    })
    if (signal) {
      if (signal.aborted) {
        queueMicrotask(() => this.terminate())
      } else {
        this.onAbort = () => this.terminate()
        signal.addEventListener('abort', this.onAbort, { once: true })
      }
    }
  }

  get readyState(): number {
    return this.closed ? WS_READY_STATE.CLOSED : this.ws.readyState
  }

  send(data: string) {
    if (!this.closed && this.ws.readyState === WS_READY_STATE.OPEN) {
      this.ws.send(data)
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed) return
    try {
      this.ws.close(code, reason)
    } catch {
      this.finish(code, reason)
    }
  }

  terminate() {
    if (this.closed) return
    try {
      this.ws.close()
    } catch {
      // ignore
    }
    this.finish(1006, '')
  }

  private finish(code: number, reason: string) {
    if (this.closed) return
    this.closed = true
    if (this.onAbort && this.signal) this.signal.removeEventListener('abort', this.onAbort)
    this.onclose?.(code, reason)
  }
}

/**
 * Minimal, RFC 6455 compliant WebSocket client over an HTTP/HTTPS CONNECT or SOCKS5(h) proxy tunnel.
 * Uses only Node.js built-in modules (`node:net`, `node:tls`, `node:crypto`).
 */
class ProxiedWebSocket implements GatewaySocket {
  private _readyState: number = WS_READY_STATE.CONNECTING
  private stream?: Duplex
  private buffer: Buffer = Buffer.alloc(0)
  private fragments: Buffer[] = []
  private fragmentOpcode = 0
  private closeSent = false
  private closedEmitted = false
  private closeTimer?: ReturnType<typeof setTimeout>
  private readonly onAbort?: () => void
  onopen?: () => void
  onmessage?: (data: string) => void
  onclose?: (code: number, reason: string) => void
  onerror?: (error: Error) => void

  constructor(
    private readonly targetUrl: string,
    private readonly proxyUrl: string,
    private readonly options: ConnectSocketOptions,
  ) {
    if (options.signal) {
      if (options.signal.aborted) {
        queueMicrotask(() => this.terminate())
        return
      }
      this.onAbort = () => this.terminate()
      options.signal.addEventListener('abort', this.onAbort, { once: true })
    }
    void this.connect()
  }

  get readyState(): number {
    return this._readyState
  }

  send(data: string) {
    if (this._readyState !== WS_READY_STATE.OPEN || !this.stream) return
    this.writeFrame(0x01, Buffer.from(data, 'utf8'))
  }

  close(code = 1000, reason = '') {
    if (this._readyState === WS_READY_STATE.CLOSED) return
    if (this._readyState === WS_READY_STATE.CONNECTING) {
      this.terminate()
      return
    }
    this._readyState = WS_READY_STATE.CLOSING
    if (!this.closeSent && this.stream && !this.stream.destroyed) {
      this.closeSent = true
      this.writeFrame(0x08, encodeClosePayload(code, reason))
    }
    if (!this.closeTimer) {
      this.closeTimer = setTimeout(() => {
        this.stream?.destroy()
        this.emitClose(code, reason)
      }, 2000)
      this.closeTimer.unref?.()
    }
  }

  terminate() {
    if (this.closeTimer) {
      clearTimeout(this.closeTimer)
      this.closeTimer = undefined
    }
    this._readyState = WS_READY_STATE.CLOSED
    this.stream?.destroy()
    this.emitClose(1006, '')
  }

  private async connect() {
    const timeoutMs = this.options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT
    let timer: ReturnType<typeof setTimeout> | undefined
    const safeProxy = sanitizeProxyUrl(this.proxyUrl)
    try {
      const target = new URL(this.targetUrl)
      if (target.protocol !== 'ws:' && target.protocol !== 'wss:') {
        throw new Error(`不支持的 WebSocket 协议: ${target.protocol}`)
      }
      const proxy = new URL(this.proxyUrl)
      if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(proxy.protocol)) {
        throw new Error(`不支持的代理协议: ${proxy.protocol}`)
      }

      const targetHost = target.hostname.replace(/^\[|\]$/g, '')
      const targetPort = Number(target.port) || (target.protocol === 'wss:' ? 443 : 80)

      const handshake = async (): Promise<{ stream: Duplex; leftover: Buffer }> => {
        const raw = await connectToProxy(proxy, this.options.rejectUnauthorized)
        this.stream = raw
        if (this._readyState === WS_READY_STATE.CLOSED) {
          raw.destroy()
          throw new Error('连接已取消')
        }
        const tunnelLeftover = proxy.protocol === 'http:' || proxy.protocol === 'https:'
          ? await httpConnectTunnel(raw, targetHost, targetPort, proxy)
          : await socks5Tunnel(raw, targetHost, targetPort, proxy)

        if (tunnelLeftover.length > 0) raw.unshift(tunnelLeftover)

        let transport: Duplex = raw
        if (target.protocol === 'wss:') {
          transport = await upgradeTls(raw, targetHost, this.options.rejectUnauthorized)
          this.stream = transport
        }

        const wsLeftover = await websocketUpgrade(transport, target, targetHost, targetPort, this.options.headers)
        return { stream: transport, leftover: wsLeftover }
      }

      const result = await new Promise<{ stream: Duplex; leftover: Buffer }>((resolve, reject) => {
        timer = setTimeout(() => {
          this.stream?.destroy()
          reject(new Error(`经代理 ${safeProxy} 连接 WebSocket 超时`))
        }, timeoutMs)
        handshake().then(resolve, reject)
      })
      clearTimeout(timer)
      timer = undefined

      if (this._readyState === WS_READY_STATE.CLOSED) {
        result.stream.destroy()
        return
      }

      this.stream = result.stream
      this._readyState = WS_READY_STATE.OPEN
      result.stream.on('error', (err: Error) => {
        if (this._readyState !== WS_READY_STATE.CLOSED) this.onerror?.(err)
      })
      result.stream.on('close', () => {
        this.emitClose(1006, '')
      })

      // Fire onopen and drain any buffered upgrade leftover BEFORE resuming the stream,
      // guaranteeing strict onopen -> leftover -> subsequent frame ordering.
      this.onopen?.()
      if (this._readyState === WS_READY_STATE.CLOSED) return
      if (result.leftover.length > 0) this.onData(result.leftover)
      if (this._readyState === WS_READY_STATE.CLOSED) return
      result.stream.on('data', (chunk: Buffer) => this.onData(chunk))
      result.stream.resume()
    } catch (e) {
      if (timer) clearTimeout(timer)
      this.stream?.destroy()
      if (this._readyState !== WS_READY_STATE.CLOSED) {
        const err = e instanceof Error ? e : new Error(String(e))
        // Redact proxy credentials if they somehow ended up in a lower-level error
        if (this.proxyUrl && err.message.includes(this.proxyUrl)) {
          err.message = err.message.split(this.proxyUrl).join(safeProxy)
        }
        this.onerror?.(err)
        this.emitClose(1006, err.message)
      }
    }
  }

  private writeFrame(opcode: number, payload: Buffer) {
    if (!this.stream || this.stream.destroyed) return
    const len = payload.length
    let headerLen = 2
    if (len >= 126 && len <= 0xffff) headerLen += 2
    else if (len > 0xffff) headerLen += 8

    const mask = randomBytes(4)
    const frame = Buffer.allocUnsafe(headerLen + 4 + len)
    frame[0] = 0x80 | (opcode & 0x0f)
    if (len < 126) {
      frame[1] = 0x80 | len
    } else if (len <= 0xffff) {
      frame[1] = 0x80 | 126
      frame.writeUInt16BE(len, 2)
    } else {
      frame[1] = 0x80 | 127
      frame.writeBigUInt64BE(BigInt(len), 2)
    }
    mask.copy(frame, headerLen)
    const dataOffset = headerLen + 4
    for (let i = 0; i < len; i++) {
      frame[dataOffset + i] = payload[i] ^ mask[i & 3]
    }
    this.stream.write(frame)
  }

  private onData(chunk: Buffer) {
    if (this._readyState === WS_READY_STATE.CLOSED) return
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk

    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]
      const b1 = this.buffer[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f
      let offset = 2

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return
        payloadLen = this.buffer.readUInt16BE(2)
        offset = 4
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return
        const bigLen = this.buffer.readBigUInt64BE(2)
        if (bigLen > BigInt(MAX_PAYLOAD_BYTES)) {
          this.failProtocol('WebSocket 帧长度超出上限', 1009)
          return
        }
        payloadLen = Number(bigLen)
        offset = 10
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.failProtocol('WebSocket 帧长度超出上限', 1009)
        return
      }

      const maskOffset = offset
      if (masked) offset += 4
      if (this.buffer.length < offset + payloadLen) return

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen))
      if (masked) {
        const maskKey = this.buffer.subarray(maskOffset, maskOffset + 4)
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3]
      }
      this.buffer = this.buffer.subarray(offset + payloadLen)

      this.handleFrame(fin, opcode, payload)
      if (this._readyState === WS_READY_STATE.CLOSED) return
    }
  }

  private handleFrame(fin: boolean, opcode: number, payload: Buffer) {
    if (opcode === 0x08) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : ''
      if (!this.closeSent && this.stream && !this.stream.destroyed) {
        this.closeSent = true
        this.writeFrame(0x08, encodeClosePayload(code === 1005 ? 1000 : code, ''))
      }
      this.stream?.end()
      this.stream?.destroy()
      this.emitClose(code, reason)
      return
    }
    if (opcode === 0x09) {
      // Ping -> Pong with identical payload
      this.writeFrame(0x0a, payload)
      return
    }
    if (opcode === 0x0a) {
      // Pong
      return
    }
    if (opcode === 0x01 || opcode === 0x02) {
      if (fin) {
        this.onmessage?.(payload.toString('utf8'))
      } else {
        this.fragmentOpcode = opcode
        this.fragments = [payload]
      }
      return
    }
    if (opcode === 0x00) {
      if (!this.fragmentOpcode) {
        this.failProtocol('收到无效的 WebSocket 续传帧', 1002)
        return
      }
      this.fragments.push(payload)
      const total = this.fragments.reduce((sum, buf) => sum + buf.length, 0)
      if (total > MAX_PAYLOAD_BYTES) {
        this.failProtocol('WebSocket 分片消息超出上限', 1009)
        return
      }
      if (fin) {
        const full = Buffer.concat(this.fragments)
        this.fragments = []
        this.fragmentOpcode = 0
        this.onmessage?.(full.toString('utf8'))
      }
    }
  }

  private failProtocol(message: string, code: number) {
    this.onerror?.(new Error(message))
    this.close(code, message)
    this.terminate()
  }

  private emitClose(code: number, reason: string) {
    if (this.closedEmitted) return
    this.closedEmitted = true
    this._readyState = WS_READY_STATE.CLOSED
    if (this.closeTimer) {
      clearTimeout(this.closeTimer)
      this.closeTimer = undefined
    }
    if (this.onAbort && this.options.signal) {
      this.options.signal.removeEventListener('abort', this.onAbort)
    }
    this.onclose?.(code, reason)
  }
}

function encodeClosePayload(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123)
  const buf = Buffer.allocUnsafe(2 + reasonBuf.length)
  buf.writeUInt16BE(code, 0)
  reasonBuf.copy(buf, 2)
  return buf
}

function connectToProxy(proxy: URL, rejectUnauthorized?: boolean): Promise<Duplex> {
  const host = proxy.hostname.replace(/^\[|\]$/g, '')
  const defaultPort = proxy.protocol === 'https:' ? 443 : proxy.protocol === 'http:' ? 80 : 1080
  const port = Number(proxy.port) || defaultPort
  return new Promise((resolve, reject) => {
    const socket: Duplex = proxy.protocol === 'https:'
      ? tls.connect({
        host,
        port,
        servername: net.isIP(host) ? undefined : host,
        rejectUnauthorized: rejectUnauthorized ?? true,
      })
      : net.connect({ host, port })
    const event = proxy.protocol === 'https:' ? 'secureConnect' : 'connect'
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onConnect = () => {
      cleanup()
      resolve(socket)
    }
    const cleanup = () => {
      socket.off('error', onError)
      socket.off(event, onConnect)
    }
    socket.once('error', onError)
    socket.once(event, onConnect)
  })
}

function upgradeTls(socket: Duplex, servername: string, rejectUnauthorized?: boolean): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSocket = tls.connect({
      socket: socket as net.Socket,
      servername: net.isIP(servername) ? undefined : servername,
      rejectUnauthorized: rejectUnauthorized ?? true,
    })
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onConnect = () => {
      cleanup()
      resolve(tlsSocket)
    }
    const cleanup = () => {
      tlsSocket.off('error', onError)
      tlsSocket.off('secureConnect', onConnect)
    }
    tlsSocket.once('error', onError)
    tlsSocket.once('secureConnect', onConnect)
  })
}

function readUntilHeaderEnd(stream: Duplex, maxBytes = 65536): Promise<{ head: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let acc: Buffer = Buffer.alloc(0)
    const onData = (chunk: Buffer) => {
      acc = acc.length ? Buffer.concat([acc, chunk]) : chunk
      const idx = acc.indexOf('\r\n\r\n')
      if (idx >= 0) {
        cleanup()
        const head = acc.subarray(0, idx).toString('utf8')
        const rest = Buffer.from(acc.subarray(idx + 4))
        resolve({ head, rest })
        return
      }
      if (acc.length > maxBytes) {
        cleanup()
        reject(new Error('代理或网关握手响应头过大'))
      }
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('握手完成前连接已关闭'))
    }
    const cleanup = () => {
      stream.off('data', onData)
      stream.pause()
      stream.off('error', onError)
      stream.off('close', onClose)
    }
    stream.on('data', onData)
    stream.once('error', onError)
    stream.once('close', onClose)
    stream.resume()
  })
}

async function httpConnectTunnel(stream: Duplex, targetHost: string, targetPort: number, proxy: URL): Promise<Buffer> {
  const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${targetPort}` : `${targetHost}:${targetPort}`
  const lines = [
    `CONNECT ${authority} HTTP/1.1`,
    `Host: ${authority}`,
  ]
  if (proxy.username || proxy.password) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
    lines.push(`Proxy-Authorization: Basic ${Buffer.from(credentials, 'utf8').toString('base64')}`)
  }
  lines.push('', '')
  const headerPromise = readUntilHeaderEnd(stream)
  stream.write(lines.join('\r\n'))
  const { head, rest } = await headerPromise
  const statusLine = head.split('\r\n')[0] ?? ''
  if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
    throw new Error(`HTTP 代理拒绝 CONNECT 隧道: ${statusLine || '未知响应'}`)
  }
  return rest
}

class ExactReader {
  private buf: Buffer = Buffer.alloc(0)
  private waiters: { n: number; resolve: (b: Buffer) => void; reject: (e: Error) => void }[] = []
  private error?: Error
  private ended = false
  private readonly onData: (chunk: Buffer) => void
  private readonly onError: (err: Error) => void
  private readonly onClose: () => void

  constructor(private readonly stream: Duplex) {
    this.onData = (chunk: Buffer) => {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk
      this.drain()
    }
    this.onError = (err: Error) => {
      this.error = err
      this.failAll(err)
    }
    this.onClose = () => {
      this.ended = true
      this.failAll(new Error('SOCKS5 代理握手期间连接断开'))
    }
    stream.on('data', this.onData)
    stream.once('error', this.onError)
    stream.once('close', this.onClose)
    stream.resume()
  }

  read(n: number): Promise<Buffer> {
    if (this.buf.length >= n) {
      const out = Buffer.from(this.buf.subarray(0, n))
      this.buf = this.buf.subarray(n)
      return Promise.resolve(out)
    }
    if (this.error) return Promise.reject(this.error)
    if (this.ended) return Promise.reject(new Error('SOCKS5 代理握手期间连接断开'))
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, resolve, reject })
    })
  }

  detach(): Buffer {
    this.stream.off('data', this.onData)
    this.stream.pause()
    this.stream.off('error', this.onError)
    this.stream.off('close', this.onClose)
    const rest = Buffer.from(this.buf)
    this.buf = Buffer.alloc(0)
    return rest
  }

  private drain() {
    while (this.waiters.length > 0 && this.buf.length >= this.waiters[0].n) {
      const waiter = this.waiters.shift()!
      const out = Buffer.from(this.buf.subarray(0, waiter.n))
      this.buf = this.buf.subarray(waiter.n)
      waiter.resolve(out)
    }
  }

  private failAll(err: Error) {
    while (this.waiters.length > 0) this.waiters.shift()!.reject(err)
  }
}

async function socks5Tunnel(stream: Duplex, targetHost: string, targetPort: number, proxy: URL): Promise<Buffer> {
  const reader = new ExactReader(stream)
  try {
    const hasAuth = !!(proxy.username || proxy.password)
    stream.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]))
    const greeting = await reader.read(2)
    if (greeting[0] !== 0x05) throw new Error(`SOCKS5 代理版本不匹配: ${greeting[0]}`)
    if (greeting[1] === 0xff) throw new Error('SOCKS5 代理不接受客户端认证方式')

    if (greeting[1] === 0x02) {
      const user = Buffer.from(decodeURIComponent(proxy.username), 'utf8')
      const pass = Buffer.from(decodeURIComponent(proxy.password), 'utf8')
      if (user.length > 255 || pass.length > 255) throw new Error('SOCKS5 代理用户名或密码过长')
      const authReq = Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass])
      stream.write(authReq)
      const authRes = await reader.read(2)
      if (authRes[1] !== 0x00) throw new Error('SOCKS5 代理用户名或密码认证失败')
    } else if (greeting[1] !== 0x00) {
      throw new Error(`SOCKS5 代理选择了不支持的认证方式: ${greeting[1]}`)
    }

    let addrPart: Buffer
    if (net.isIPv4(targetHost)) {
      addrPart = Buffer.from([0x01, ...targetHost.split('.').map(Number)])
    } else if (net.isIPv6(targetHost)) {
      addrPart = Buffer.concat([Buffer.from([0x04]), ipv6ToBytes(targetHost)])
    } else {
      const domain = Buffer.from(targetHost, 'utf8')
      if (domain.length > 255) throw new Error('目标主机名过长')
      addrPart = Buffer.concat([Buffer.from([0x03, domain.length]), domain])
    }
    const portBuf = Buffer.allocUnsafe(2)
    portBuf.writeUInt16BE(targetPort, 0)
    stream.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrPart, portBuf]))

    const head = await reader.read(4)
    if (head[0] !== 0x05) throw new Error(`SOCKS5 代理响应版本不匹配: ${head[0]}`)
    if (head[1] !== 0x00) throw new Error(`SOCKS5 代理建立连接失败 (错误码 0x${head[1].toString(16)})`)

    const atyp = head[3]
    if (atyp === 0x01) {
      await reader.read(4 + 2)
    } else if (atyp === 0x04) {
      await reader.read(16 + 2)
    } else if (atyp === 0x03) {
      const [len] = await reader.read(1)
      await reader.read(len + 2)
    } else {
      throw new Error(`SOCKS5 代理返回了未知的地址类型: ${atyp}`)
    }
    return reader.detach()
  } catch (e) {
    reader.detach()
    throw e
  }
}

function ipv6ToBytes(ip: string): Buffer {
  const [left, right] = ip.split('::')
  const leftParts = left ? left.split(':').filter(Boolean) : []
  const rightParts = right ? right.split(':').filter(Boolean) : []
  const missing = 8 - (leftParts.length + rightParts.length)
  const groups = [...leftParts, ...Array(Math.max(0, missing)).fill('0'), ...rightParts]
  const buf = Buffer.alloc(16)
  for (let i = 0; i < 8; i++) buf.writeUInt16BE(parseInt(groups[i] || '0', 16), i * 2)
  return buf
}

async function websocketUpgrade(
  stream: Duplex,
  target: URL,
  targetHost: string,
  targetPort: number,
  extraHeaders?: Record<string, string>,
): Promise<Buffer> {
  const key = randomBytes(16).toString('base64')
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64')
  const defaultPort = target.protocol === 'wss:' ? 443 : 80
  const hostValue = net.isIPv6(targetHost) ? `[${targetHost}]` : targetHost
  const hostHeader = targetPort === defaultPort ? hostValue : `${hostValue}:${targetPort}`
  const path = `${target.pathname || '/'}${target.search}`

  const lines = [
    `GET ${path} HTTP/1.1`,
    `Host: ${hostHeader}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Key: ${key}`,
    'Sec-WebSocket-Version: 13',
  ]
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) lines.push(`${k}: ${v}`)
  }
  lines.push('', '')

  const headerPromise = readUntilHeaderEnd(stream)
  stream.write(lines.join('\r\n'))
  const { head, rest } = await headerPromise
  const [statusLine = '', ...headerLines] = head.split('\r\n')
  if (!/^HTTP\/1\.1\s+101\b/.test(statusLine)) {
    throw new Error(`WebSocket 握手失败: ${statusLine || '未知响应'}`)
  }
  const headers = new Map<string, string>()
  for (const line of headerLines) {
    const colon = line.indexOf(':')
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim())
  }
  if (headers.get('sec-websocket-accept') !== expectedAccept) {
    throw new Error('WebSocket 握手校验失败: Sec-WebSocket-Accept 不匹配')
  }
  return rest
}

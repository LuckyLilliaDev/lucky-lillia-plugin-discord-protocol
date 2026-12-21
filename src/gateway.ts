import type { Context, Universal } from '@luckylillia-dev/plugin-sdk'
import { DiscordError, type DiscordApi } from './api.js'
import {
  GatewayOpcode,
  type GatewayBotResponse,
  type GatewayPayload,
  type GatewayReadyData,
} from './types.js'
import { connectGatewaySocket, WS_READY_STATE, type GatewaySocket } from './ws.js'

type Logger = ReturnType<Context['logger']>

/** Satori Status constants (exported as type-only from plugin-sdk) */
export const Status = {
  OFFLINE: 0,
  ONLINE: 1,
  CONNECT: 2,
  DISCONNECT: 3,
  RECONNECT: 4,
} as const satisfies Record<string, Universal.Status>

/** Messages older than 5 minutes before plugin startup are dropped to avoid answering stale commands. */
export const STALE_AFTER = 5 * 60

/** Fatal Gateway v10 close codes that must halt reconnecting with a readable Chinese error. */
export const FATAL_CLOSE_CODES = new Map<number, string>([
  [4004, 'Discord 鉴权失败（4004）：Bot Token 无效或已重置，请到 Discord Developer Portal 核对'],
  [4010, 'Discord 网关分片配置无效（4010）'],
  [4011, 'Discord 机器人所在服务器过多，需要分片（4011）'],
  [4012, 'Discord 网关协议版本无效（4012）'],
  [4013, 'Discord 网关意图（Intents）参数无效（4013）'],
  [4014, 'Discord 网关拒绝了特权意图（4014）：请到 Discord Developer Portal → Bot → Privileged Gateway Intents 开启「MESSAGE CONTENT INTENT」（如启用了成员变动事件，还需开启「SERVER MEMBERS INTENT」），或在插件设置中关闭对应开关'],
])

const NON_RESUMABLE_CLOSE_CODES = new Set([1000, 1001, 4007, 4009])
const DEFAULT_BACKOFF = [1000, 2000, 5000, 10_000, 30_000, 60_000]
const STABLE_CONNECTION_MS = 30_000

/** Timestamp in ms for message/reaction events; undefined for interactions & state updates (never dropped). */
function eventTimestampMs(payload: GatewayPayload): number | undefined {
  const { t, d } = payload
  if (!d || typeof d !== 'object') return undefined
  if (t === 'MESSAGE_CREATE' && typeof d.timestamp === 'string') {
    const parsed = Date.parse(d.timestamp)
    return Number.isNaN(parsed) ? undefined : parsed
  }
  if (t === 'MESSAGE_UPDATE') {
    const raw = typeof d.edited_timestamp === 'string' ? d.edited_timestamp : d.timestamp
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      return Number.isNaN(parsed) ? undefined : parsed
    }
  }
  return undefined
}

/**
 * Serializes incoming Discord Gateway dispatch events so plugins observe messages in order,
 * while dropping stale messages older than STALE_AFTER before startup (keeping interactions & state events).
 */
export class UpdateQueue {
  private tail: Promise<void> = Promise.resolve()
  private readonly cutoffMs: number
  private skipped = 0

  constructor(
    private readonly handle: (payload: GatewayPayload) => Promise<void>,
    private readonly logger: Logger,
    startedAt = Date.now(),
  ) {
    this.cutoffMs = startedAt - STALE_AFTER * 1000
  }

  push(payload: GatewayPayload) {
    const ts = eventTimestampMs(payload)
    if (ts !== undefined && ts < this.cutoffMs) {
      if (!this.skipped++) {
        this.logger.info('跳过机器人启动前超过 %d 分钟的旧消息', STALE_AFTER / 60)
      }
      return
    }
    this.tail = this.tail.then(() => this.handle(payload)).catch((e) => {
      this.logger.warn('处理事件 %s 失败: %s', payload.t ?? 'unknown', (e as Error).message)
    })
  }

  idle(): Promise<void> {
    return this.tail
  }
}

export interface GatewayHandlers {
  ready(data: GatewayReadyData): void
  dispatch(payload: GatewayPayload): void
  status(status: Universal.Status): void
  fatal?(code: number, message: string): void
}

export interface GatewayOptions {
  /** Override Gateway WebSocket URL instead of calling GET /gateway/bot */
  gatewayUrl?: string
  backoff?: number[]
  /** Initial heartbeat jitter factor override (0..1) for deterministic tests */
  jitter?: () => number
  /** Delay before re-identifying after INVALID_SESSION (ms) */
  invalidSessionDelay?: () => number
  /** Custom socket factory for tests */
  connectSocket?: typeof connectGatewaySocket
}

export function withGatewayParams(baseUrl: string): string {
  const url = new URL(baseUrl)
  if (!url.searchParams.has('v')) url.searchParams.set('v', '10')
  if (!url.searchParams.has('encoding')) url.searchParams.set('encoding', 'json')
  return url.toString()
}

/**
 * Discord Gateway v10 WebSocket client:
 * - Fetches `/gateway/bot` (or uses custom `gatewayUrl`)
 * - Resolves proxy per connection via `ctx.http.proxy(wsUrl)` (supporting HTTP/HTTPS/SOCKS5)
 * - Jittered HELLO heartbeats + zombie ACK detection
 * - Automatic RESUME via `resume_gateway_url` + `session_id` + `s`
 * - Handles RECONNECT (op 7), INVALID_SESSION (op 9), and fatal close codes (4004/4013/4014)
 */
export class DiscordGateway {
  private socket?: GatewaySocket
  private sessionId = ''
  private resumeGatewayUrl = ''
  private cachedGatewayUrl = ''
  private seq: number | null = null
  private acked = true
  private attempt = 0
  private readyAt = 0
  private pendingDelay = 0
  private stopped = false
  private heartbeatTimeout?: ReturnType<typeof setTimeout>
  private heartbeatInterval?: ReturnType<typeof setInterval>
  private retryTimer?: ReturnType<typeof setTimeout>
  private readonly logger: Logger
  private readonly backoff: number[]
  private readonly jitter: () => number
  private readonly invalidSessionDelay: () => number
  private readonly connectSocket: typeof connectGatewaySocket

  constructor(
    private readonly ctx: Context,
    private readonly api: DiscordApi,
    private readonly token: string,
    private readonly intents: number,
    private readonly handlers: GatewayHandlers,
    private readonly options: GatewayOptions = {},
  ) {
    this.logger = ctx.logger('discord')
    this.backoff = options.backoff ?? DEFAULT_BACKOFF
    this.jitter = options.jitter ?? Math.random
    this.invalidSessionDelay = options.invalidSessionDelay ?? (() => 1000 + Math.floor(Math.random() * 4000))
    this.connectSocket = options.connectSocket ?? connectGatewaySocket
  }

  start() {
    this.stopped = false
    this.logger.info('正在连接 Discord 网关')
    void this.connect()
  }

  stop() {
    if (!this.stopped) this.logger.info('Discord 网关已停止')
    this.stopped = true
    this.clearTimers()
    const socket = this.socket
    this.socket = undefined
    socket?.close(1000, 'shutdown')
    this.handlers.status(Status.OFFLINE)
  }

  private clearHeartbeat() {
    if (this.heartbeatTimeout) {
      clearTimeout(this.heartbeatTimeout)
      this.heartbeatTimeout = undefined
    }
    if (this.heartbeatInterval) {
      clearInterval(this.heartbeatInterval)
      this.heartbeatInterval = undefined
    }
  }

  private clearTimers() {
    this.clearHeartbeat()
    if (this.retryTimer) {
      clearTimeout(this.retryTimer)
      this.retryTimer = undefined
    }
  }

  private resetSession() {
    this.sessionId = ''
    this.seq = null
    this.resumeGatewayUrl = ''
  }

  private async resolveGatewayUrl(): Promise<string> {
    if (this.sessionId && this.seq !== null) {
      const resumeBase = this.resumeGatewayUrl || this.options.gatewayUrl?.trim() || this.cachedGatewayUrl
      if (resumeBase) return withGatewayParams(resumeBase)
    }
    const configured = this.options.gatewayUrl?.trim()
    if (configured) {
      this.cachedGatewayUrl = configured
      return withGatewayParams(configured)
    }
    const info = await this.api.get<GatewayBotResponse>('/gateway/bot')
    this.cachedGatewayUrl = info.url
    return withGatewayParams(info.url)
  }

  private async connect() {
    this.retryTimer = undefined
    if (this.stopped) return
    this.handlers.status(this.sessionId ? Status.RECONNECT : Status.CONNECT)

    let wsUrl: string
    try {
      wsUrl = await this.resolveGatewayUrl()
    } catch (e) {
      if (this.stopped) return
      if (e instanceof DiscordError && e.status === 401) {
        return this.halt(4004, FATAL_CLOSE_CODES.get(4004)!)
      }
      this.logger.warn('获取 Discord 网关地址失败: %s', (e as Error).message)
      return this.scheduleRetry()
    }
    if (this.stopped) return

    let proxyUrl = ''
    try {
      const proxyRes = { url: '' }
      this.ctx.emit('http/proxy' as never, new URL(wsUrl.replace(/^ws(s?):/i, 'http$1:')), proxyRes)
      proxyUrl = proxyRes.url
    } catch (e) {
      this.logger.warn('解析代理配置失败: %s', (e as Error).message)
    }

    let socket: GatewaySocket
    try {
      socket = this.connectSocket(wsUrl, { proxyUrl })
    } catch (e) {
      this.logger.warn('创建网关连接失败: %s', (e as Error).message)
      return this.scheduleRetry()
    }

    this.socket = socket
    socket.onmessage = data => this.receive(socket, data)
    socket.onerror = err => this.logger.warn('Discord 网关连接出错: %s', err.message)
    socket.onclose = (code, reason) => this.closed(socket, code, reason)
  }

  private sendJson(socket: GatewaySocket, payload: Record<string, unknown>) {
    if (this.socket === socket && socket.readyState === WS_READY_STATE.OPEN) {
      socket.send(JSON.stringify(payload))
    }
  }

  private receive(socket: GatewaySocket, raw: string) {
    if (this.socket !== socket) return
    let payload: GatewayPayload
    try {
      payload = JSON.parse(raw)
    } catch {
      this.logger.warn('收到无法解析的网关消息: %s', raw.slice(0, 200))
      return
    }

    if (typeof payload.s === 'number') this.seq = payload.s

    switch (payload.op) {
      case GatewayOpcode.HELLO:
        this.onHello(socket, payload.d?.heartbeat_interval)
        return
      case GatewayOpcode.HEARTBEAT:
        this.sendHeartbeat(socket)
        return
      case GatewayOpcode.HEARTBEAT_ACK:
        this.acked = true
        return
      case GatewayOpcode.DISPATCH:
        this.onDispatch(payload)
        return
      case GatewayOpcode.RECONNECT:
        this.logger.info('Discord 网关要求重连，即将恢复会话')
        this.clearHeartbeat()
        // Use non-1000 close code so Discord keeps the session resumable
        socket.close(4000, 'reconnect requested')
        return
      case GatewayOpcode.INVALID_SESSION: {
        const resumable = payload.d === true
        this.logger.warn('Discord 网关会话失效（可恢复: %s），即将重连', resumable ? '是' : '否')
        if (!resumable) this.resetSession()
        this.clearHeartbeat()
        this.pendingDelay = this.invalidSessionDelay()
        socket.close(4000, 'invalid session')
        return
      }
    }
  }

  private onHello(socket: GatewaySocket, interval: unknown) {
    const heartbeatMs = typeof interval === 'number' && interval > 0 ? interval : 41_250
    this.acked = true
    this.clearHeartbeat()

    const firstDelay = Math.max(10, Math.floor(heartbeatMs * Math.min(1, Math.max(0, this.jitter()))))
    this.heartbeatTimeout = setTimeout(() => {
      this.heartbeatTimeout = undefined
      if (this.socket !== socket || this.stopped) return
      this.tickHeartbeat(socket)
      this.heartbeatInterval = setInterval(() => this.tickHeartbeat(socket), heartbeatMs)
    }, firstDelay)

    if (this.sessionId && this.seq !== null) {
      this.sendJson(socket, {
        op: GatewayOpcode.RESUME,
        d: {
          token: this.token,
          session_id: this.sessionId,
          seq: this.seq,
        },
      })
    } else {
      this.sendJson(socket, {
        op: GatewayOpcode.IDENTIFY,
        d: {
          token: this.token,
          intents: this.intents,
          properties: {
            os: process.platform,
            browser: 'luckylillia-discord',
            device: 'luckylillia-discord',
          },
        },
      })
    }
  }

  private tickHeartbeat(socket: GatewaySocket) {
    if (this.socket !== socket || this.stopped) return
    if (!this.acked) {
      this.logger.warn('Discord 网关心跳超时未收到 ACK，主动断开重连')
      this.clearHeartbeat()
      socket.terminate()
      return
    }
    this.acked = false
    this.sendHeartbeat(socket)
  }

  private sendHeartbeat(socket: GatewaySocket) {
    this.sendJson(socket, { op: GatewayOpcode.HEARTBEAT, d: this.seq })
  }

  private onDispatch(payload: GatewayPayload) {
    if (payload.t === 'READY') {
      const data = payload.d as GatewayReadyData
      this.sessionId = data.session_id
      if (data.resume_gateway_url) this.resumeGatewayUrl = data.resume_gateway_url
      this.readyAt = Date.now()
      this.handlers.ready(data)
      this.handlers.status(Status.ONLINE)
      return
    }
    if (payload.t === 'RESUMED') {
      this.readyAt = Date.now()
      this.logger.info('Discord 网关会话已恢复')
      this.handlers.status(Status.ONLINE)
      return
    }
    try {
      this.handlers.dispatch(payload)
    } catch (e) {
      this.logger.warn('分发事件 %s 失败: %s', payload.t ?? 'unknown', (e as Error).message)
    }
  }

  private closed(socket: GatewaySocket, code: number, reason: string) {
    if (this.socket !== socket) return
    this.socket = undefined
    this.clearHeartbeat()
    if (this.stopped) return

    const fatal = FATAL_CLOSE_CODES.get(code)
    if (fatal) {
      return this.halt(code, fatal)
    }

    if (NON_RESUMABLE_CLOSE_CODES.has(code)) {
      this.resetSession()
    }

    if (this.readyAt && Date.now() - this.readyAt >= STABLE_CONNECTION_MS) {
      this.attempt = 0
    }
    this.readyAt = 0
    const extraDelay = this.pendingDelay
    this.pendingDelay = 0
    this.logger.info('Discord 网关连接断开 (%d%s)，准备重连', code, reason ? `: ${reason}` : '')
    this.scheduleRetry(Math.max(code === 4008 ? 10_000 : 0, extraDelay))
  }

  private scheduleRetry(minDelay = 0) {
    if (this.stopped) return
    this.handlers.status(Status.RECONNECT)
    const base = this.backoff[Math.min(this.attempt, this.backoff.length - 1)]
    const delay = Math.max(minDelay, base)
    this.attempt++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => void this.connect(), delay)
  }

  private halt(code: number, message: string) {
    this.logger.error('%s，已停止重连', message)
    this.stopped = true
    this.clearTimers()
    this.handlers.fatal?.(code, message)
    this.handlers.status(Status.OFFLINE)
  }
}

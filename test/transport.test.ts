import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { DiscordApi, DiscordError } from '../src/api.js'
import { DiscordGateway, Status, UpdateQueue } from '../src/gateway.js'
import { GatewayIntent, GatewayOpcode, type GatewayPayload } from '../src/types.js'
import { connectGatewaySocket, sanitizeProxyUrl, WS_READY_STATE } from '../src/ws.js'
import { BOT_ID, FakeDiscord, startFakeHttpProxy, startFakeSocks5Proxy, TOKEN } from './fakeDiscord.js'

describe('DiscordApi REST client', () => {
  let app: TestApp
  let discord: FakeDiscord

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await discord.stop()
  })

  it('sends Bot auth & User-Agent headers, query params, and handles 204', async () => {
    discord.routes.set('DELETE /channels/100/messages/200', () => ({ status: 204 }))
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })

    const me = await api.get('/users/@me', { query: { with_counts: true, unused: undefined } })
    expect(me.id).toBe(BOT_ID)
    expect(discord.requests[0].headers.authorization).toBe(`Bot ${TOKEN}`)
    expect(String(discord.requests[0].headers['user-agent'])).toMatch(/^DiscordBot \(/)
    expect(discord.requests[0].query).toEqual({ with_counts: 'true' })

    const del = await api.delete('/channels/100/messages/200')
    expect(del).toBeUndefined()
  })

  it('automatically retries HTTP 429 using JSON retry_after and Retry-After headers', async () => {
    let calls = 0
    discord.routes.set('GET /users/@me', () => {
      calls++
      if (calls === 1) return { status: 429, body: { message: 'rate limited', retry_after: 0.02 } }
      if (calls === 2) return { status: 429, headers: { 'retry-after': '0.02' }, body: { message: 'still limited' } }
      return { status: 200, body: { id: BOT_ID, username: 'Recovered' } }
    })

    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const me = await api.get('/users/@me')
    expect(me.username).toBe('Recovered')
    expect(calls).toBe(3)
  })

  it('throws DiscordError with code/status and redacts tokens from error messages', async () => {
    discord.routes.set('GET /users/@me', () => ({
      status: 403,
      body: { code: 50001, message: `Missing Access for ${TOKEN}` },
    }))
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    await expect(api.get('/users/@me')).rejects.toSatisfy((err: unknown) => {
      return err instanceof DiscordError
        && err.status === 403
        && err.code === 50001
        && !err.message.includes(TOKEN)
        && err.message.includes('<token>')
    })
  })
})

describe('Zero-dep WebSocket proxy transport', () => {
  let discord: FakeDiscord

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
  })

  afterEach(async () => {
    await discord.stop()
  })

  it('connects directly when proxyUrl is empty', async () => {
    const received: string[] = []
    const ws = connectGatewaySocket(discord.gatewayUrl)
    ws.onmessage = data => received.push(data)
    const open = new Promise<void>(resolve => { ws.onopen = resolve })

    const serverConn = await discord.waitForConnection(0)
    await open
    expect(ws.readyState).toBe(WS_READY_STATE.OPEN)

    ws.send(JSON.stringify({ hello: 'direct' }))
    const got = await serverConn.waitFor(m => m.hello === 'direct')
    expect(got.hello).toBe('direct')

    serverConn.sendJson({ reply: 'ok' })
    await new Promise(r => setTimeout(r, 30))
    expect(JSON.parse(received[0])).toEqual({ reply: 'ok' })

    const closed = new Promise<number>(resolve => { ws.onclose = code => resolve(code) })
    serverConn.close(4014, 'Disallowed intent')
    expect(await closed).toBe(4014)
  })

  it('tunnels WebSocket through HTTP CONNECT proxy with Basic auth, fragmented frames, and ping/pong', async () => {
    const proxy = await startFakeHttpProxy({ user: 'alice', pass: 's3cr3t' })
    try {
      const authedProxyUrl = proxy.url.replace('http://', 'http://alice:s3cr3t@')
      const received: string[] = []
      const ws = connectGatewaySocket(discord.gatewayUrl, { proxyUrl: authedProxyUrl })
      ws.onmessage = data => received.push(data)
      const opened = new Promise<void>((resolve, reject) => {
        ws.onopen = resolve
        ws.onerror = reject
      })

      const serverConn = await discord.waitForConnection(0)
      await opened
      expect(proxy.connects).toHaveLength(1)
      expect(proxy.connects[0].auth).toMatch(/^Basic /)

      ws.send(JSON.stringify({ via: 'http-proxy' }))
      const fromClient = await serverConn.waitFor(m => m.via === 'http-proxy')
      expect(fromClient.via).toBe('http-proxy')

      // Fragmented server text frame
      serverConn.sendFragmentedText(['{"frag":', '"assembled"}'])
      // Ping -> automatic Pong
      serverConn.sendPing('hb-check')
      const pong = await serverConn.waitFor(m => m._pong === 'hb-check')
      expect(pong._pong).toBe('hb-check')

      await new Promise(r => setTimeout(r, 30))
      expect(JSON.parse(received[0])).toEqual({ frag: 'assembled' })

      const closed = new Promise<{ code: number; reason: string }>(resolve => {
        ws.onclose = (code, reason) => resolve({ code, reason })
      })
      serverConn.close(4004, 'Authentication failed')
      expect(await closed).toEqual({ code: 4004, reason: 'Authentication failed' })
    } finally {
      await proxy.stop()
    }
  })

  it('rejects HTTP proxy auth failure without leaking password', async () => {
    const proxy = await startFakeHttpProxy({ user: 'alice', pass: 'topsecret' })
    try {
      const badProxy = proxy.url.replace('http://', 'http://alice:wrongpass@')
      const ws = connectGatewaySocket(discord.gatewayUrl, { proxyUrl: badProxy })
      const err = await new Promise<Error>(resolve => { ws.onerror = resolve })
      expect(err.message).toContain('407')
      expect(err.message).not.toContain('wrongpass')
      expect(sanitizeProxyUrl(badProxy)).not.toContain('wrongpass')
    } finally {
      await proxy.stop()
    }
  })

  it('tunnels WebSocket through SOCKS5 proxy with username/password authentication', async () => {
    const proxy = await startFakeSocks5Proxy({ user: 'socksuser', pass: 'sockspass' })
    try {
      const authedProxy = proxy.url.replace('socks5://', 'socks5://socksuser:sockspass@')
      const received: string[] = []
      const ws = connectGatewaySocket(discord.gatewayUrl, { proxyUrl: authedProxy })
      ws.onmessage = data => received.push(data)
      const opened = new Promise<void>((resolve, reject) => {
        ws.onopen = resolve
        ws.onerror = reject
      })

      const serverConn = await discord.waitForConnection(0)
      await opened
      expect(proxy.targets).toHaveLength(1)

      ws.send(JSON.stringify({ via: 'socks5' }))
      const msg = await serverConn.waitFor(m => m.via === 'socks5')
      expect(msg.via).toBe('socks5')

      serverConn.sendJson({ ok: true })
      await new Promise(r => setTimeout(r, 30))
      expect(JSON.parse(received[0])).toEqual({ ok: true })

      ws.close(1000, 'bye')
      const closeFrame = await serverConn.waitFor(m => !!m._close)
      expect(closeFrame._close.code).toBe(1000)
    } finally {
      await proxy.stop()
    }
  })

  it('guarantees strict onopen-before-onmessage and zero dropped bytes for frames bundled with HTTP 101 over proxy', async () => {
    const proxy = await startFakeHttpProxy()
    try {
      discord.bundledUpgradeFrame = JSON.stringify({ op: 10, d: { heartbeat_interval: 41250 } })
      const order: string[] = []
      const ws = connectGatewaySocket(discord.gatewayUrl, { proxyUrl: proxy.url })
      const gotMsg = new Promise<string>((resolve, reject) => {
        ws.onopen = () => order.push('open')
        ws.onmessage = (data) => {
          order.push('message')
          resolve(data)
        }
        ws.onerror = reject
      })
      const payload = await gotMsg
      expect(order).toEqual(['open', 'message'])
      expect(JSON.parse(payload)).toEqual({ op: 10, d: { heartbeat_interval: 41250 } })
      ws.close(1000)
    } finally {
      await proxy.stop()
    }
  })
})

describe('DiscordGateway v10 lifecycle & UpdateQueue', () => {
  let app: TestApp
  let discord: FakeDiscord

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
    app = await createTestApp()
  })

  afterEach(async () => {
    await app.dispose()
    await discord.stop()
  })

  it('performs HELLO -> IDENTIFY -> READY, heartbeats, and RESUMEs via resume_gateway_url on op 7 RECONNECT', async () => {
    const statuses: number[] = []
    const dispatches: GatewayPayload[] = []
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const intents = GatewayIntent.GUILDS | GatewayIntent.GUILD_MESSAGES | GatewayIntent.MESSAGE_CONTENT
    const gateway = new DiscordGateway(app.ctx, api, TOKEN, intents, {
      ready: () => {},
      dispatch: p => dispatches.push(p),
      status: s => statuses.push(s),
    }, {
      backoff: [20],
      jitter: () => 0.1,
    })

    gateway.start()
    try {
      const conn1 = await discord.waitForConnection(0)
      expect(conn1.url).toContain('v=10')
      expect(conn1.url).toContain('encoding=json')
      conn1.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 120 } })

      const identify = await conn1.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
      expect(identify.d.token).toBe(TOKEN)
      expect(identify.d.intents).toBe(intents)

      const hb = await conn1.waitFor(m => m.op === GatewayOpcode.HEARTBEAT)
      expect(hb.d).toBeNull()
      conn1.sendJson({ op: GatewayOpcode.HEARTBEAT_ACK, d: null })

      const resumeUrl = `${discord.gatewayUrl}/resume-node`
      conn1.sendJson({
        op: GatewayOpcode.DISPATCH,
        s: 7,
        t: 'READY',
        d: {
          v: 10,
          user: { id: BOT_ID, username: 'LilliaBot', bot: true },
          guilds: [],
          session_id: 'sess-xyz',
          resume_gateway_url: resumeUrl,
        },
      })
      await new Promise(r => setTimeout(r, 20))
      expect(statuses).toContain(Status.ONLINE)

      // Server requests RECONNECT (op 7) -> client reconnects to resume_gateway_url and sends RESUME (op 6)
      conn1.sendJson({ op: GatewayOpcode.RECONNECT, d: null })
      const conn2 = await discord.waitForConnection(1)
      expect(conn2.url).toContain('/resume-node')
      conn2.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 5000 } })

      const resume = await conn2.waitFor(m => m.op === GatewayOpcode.RESUME)
      expect(resume.d).toEqual({ token: TOKEN, session_id: 'sess-xyz', seq: 7 })

      conn2.sendJson({ op: GatewayOpcode.DISPATCH, s: 8, t: 'RESUMED', d: {} })
      await new Promise(r => setTimeout(r, 20))
      expect(statuses.at(-1)).toBe(Status.ONLINE)
    } finally {
      gateway.stop()
    }
  })

  it('detects zombie heartbeat timeout (missing ACK) and reconnects', async () => {
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const gateway = new DiscordGateway(app.ctx, api, TOKEN, GatewayIntent.GUILDS, {
      ready: () => {},
      dispatch: () => {},
      status: () => {},
    }, {
      backoff: [20],
      jitter: () => 0.1,
    })

    gateway.start()
    try {
      const conn1 = await discord.waitForConnection(0)
      conn1.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 60 } })
      await conn1.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
      // Never send HEARTBEAT_ACK -> second tick terminates zombie socket and reconnects
      await conn1.waitFor(m => m.op === GatewayOpcode.HEARTBEAT)
      const conn2 = await discord.waitForConnection(1)
      expect(conn2).toBeDefined()
    } finally {
      gateway.stop()
    }
  })

  it('re-identifies fresh after non-resumable INVALID_SESSION (op 9, d: false)', async () => {
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const gateway = new DiscordGateway(app.ctx, api, TOKEN, GatewayIntent.GUILDS, {
      ready: () => {},
      dispatch: () => {},
      status: () => {},
    }, {
      backoff: [20],
      invalidSessionDelay: () => 20,
      jitter: () => 0.5,
    })

    gateway.start()
    try {
      const conn1 = await discord.waitForConnection(0)
      conn1.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 5000 } })
      await conn1.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
      conn1.sendJson({
        op: GatewayOpcode.DISPATCH,
        s: 3,
        t: 'READY',
        d: { v: 10, user: { id: BOT_ID, username: 'LilliaBot' }, guilds: [], session_id: 'old-sess', resume_gateway_url: discord.gatewayUrl },
      })
      await new Promise(r => setTimeout(r, 20))

      conn1.sendJson({ op: GatewayOpcode.INVALID_SESSION, d: false })
      const conn2 = await discord.waitForConnection(1)
      conn2.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 5000 } })
      // Session cleared -> must send IDENTIFY (op 2), NOT RESUME (op 6)
      const identify2 = await conn2.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
      expect(identify2.op).toBe(GatewayOpcode.IDENTIFY)
    } finally {
      gateway.stop()
    }
  })

  it('halts with readable Chinese error on fatal close code 4014 (MESSAGE CONTENT INTENT) and 4004', async () => {
    const fatals: { code: number; message: string }[] = []
    const statuses: number[] = []
    const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
    const gateway = new DiscordGateway(app.ctx, api, TOKEN, GatewayIntent.GUILDS | GatewayIntent.MESSAGE_CONTENT, {
      ready: () => {},
      dispatch: () => {},
      status: s => statuses.push(s),
      fatal: (code, message) => fatals.push({ code, message }),
    }, { backoff: [20] })

    gateway.start()
    try {
      const conn = await discord.waitForConnection(0)
      conn.close(4014, 'Disallowed intent(s)')
      await new Promise(r => setTimeout(r, 80))
      expect(fatals).toHaveLength(1)
      expect(fatals[0].code).toBe(4014)
      expect(fatals[0].message).toContain('MESSAGE CONTENT INTENT')
      expect(statuses.at(-1)).toBe(Status.OFFLINE)
      // Must NOT reconnect after fatal close code
      expect(discord.connections).toHaveLength(1)
    } finally {
      gateway.stop()
    }

    // Also verify 4004 (auth failed) and 4013 (invalid intents) halt cleanly
    for (const [code, expectedSnippet] of [[4004, 'Bot Token 无效'], [4013, 'Intents']] as const) {
      const f: { code: number; message: string }[] = []
      const gw = new DiscordGateway(app.ctx, api, TOKEN, GatewayIntent.GUILDS, {
        ready: () => {},
        dispatch: () => {},
        status: () => {},
        fatal: (c, m) => f.push({ code: c, message: m }),
      }, { backoff: [20] })
      const nextIdx = discord.connections.length
      gw.start()
      try {
        const c = await discord.waitForConnection(nextIdx)
        c.close(code)
        await new Promise(r => setTimeout(r, 60))
        expect(f).toHaveLength(1)
        expect(f[0].code).toBe(code)
        expect(f[0].message).toContain(expectedSnippet)
      } finally {
        gw.stop()
      }
    }
  })

  it('routes Gateway WebSocket through proxy resolved by ctx.http.proxy()', async () => {
    const proxy = await startFakeHttpProxy()
    try {
      app.ctx.on('http/proxy', (_url, res) => { res.url = proxy.url })
      const api = new DiscordApi(app.ctx.std.http, { token: TOKEN, endpoint: discord.endpoint })
      const gateway = new DiscordGateway(app.ctx, api, TOKEN, GatewayIntent.GUILDS, {
        ready: () => {},
        dispatch: () => {},
        status: () => {},
      }, { backoff: [20] })

      gateway.start()
      try {
        const conn = await discord.waitForConnection(0)
        conn.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 5000 } })
        await conn.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
        expect(proxy.connects).toHaveLength(1)
      } finally {
        gateway.stop()
      }
    } finally {
      await proxy.stop()
    }
  })

  it('UpdateQueue serializes events and skips stale messages older than 5 min while keeping interactions', async () => {
    const order: string[] = []
    const now = Date.now()
    const queue = new UpdateQueue(async (payload) => {
      if (payload.d?.delay) await new Promise(r => setTimeout(r, payload.d.delay))
      order.push(`${payload.t}:${payload.d?.id}`)
    }, app.ctx.logger('test'), now)

    // Stale message (10 minutes old) -> dropped
    queue.push({
      op: 0,
      t: 'MESSAGE_CREATE',
      d: { id: 'old', timestamp: new Date(now - 10 * 60_000).toISOString() },
    })
    // Fresh message with delay -> completes before next item
    queue.push({
      op: 0,
      t: 'MESSAGE_CREATE',
      d: { id: 'first', delay: 30, timestamp: new Date(now - 60_000).toISOString() },
    })
    // Interaction -> never dropped, runs after 'first'
    queue.push({
      op: 0,
      t: 'INTERACTION_CREATE',
      d: { id: 'btn-1' },
    })
    await queue.idle()
    expect(order).toEqual(['MESSAGE_CREATE:first', 'INTERACTION_CREATE:btn-1'])
  })
})

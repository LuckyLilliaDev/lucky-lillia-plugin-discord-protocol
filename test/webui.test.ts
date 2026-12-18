import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FetchHandler, WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { DISCORD_API_PREFIX } from '../src/testRoute.js'
import { BOT_ID, FakeDiscord, TOKEN } from './fakeDiscord.js'

vi.mock('react', () => ({
  createElement: (type: unknown, props: unknown, ...children: unknown[]) => ({ type, props, children }),
  useEffect: () => {},
  useId: () => 'id-1',
  useMemo: (fn: () => unknown) => fn(),
  useState: (initial: unknown) => [initial, () => {}],
}))

vi.mock('@luckylillia-dev/plugin-sdk/webui', () => ({
  Icon: () => null,
  SchemaForm: () => null,
  useBots: () => [],
  usePluginConfig: () => ({
    value: { token: '', messageContent: true, guildMembers: false, slash: true, endpoint: 'https://discord.com/api/v10', gatewayUrl: '', mediaMaxSize: 25, mediaCacheDays: 7 },
    setValue: () => {},
    schema: null,
    error: '',
    errors: {},
    saving: false,
    save: async () => true,
    clearSecret: () => {},
  }),
  usePluginContext: () => ({ api: async () => ({}), toast: () => {} }),
  usePlugins: () => [{ name: 'builtin:proxy', disabled: false, state: 'active' }],
  usePluginStatus: () => ({ state: 'active', disabled: false }),
}))

describe('Discord WebUI module & Config schema', () => {
  it('exposes a flat object Config schema without Schema.intersect', () => {
    const json = plugin.Config.toJSON() as { type?: string; dict?: Record<string, unknown>; uid?: number; refs?: Record<string, { type?: string; dict?: Record<string, unknown> }> }
    const root = json.refs && json.uid !== undefined ? json.refs[json.uid] : json
    expect(root.type).toBe('object')
    expect(Object.keys(root.dict ?? {})).toEqual([
      'token',
      'messageContent',
      'guildMembers',
      'slash',
      'endpoint',
      'gatewayUrl',
      'mediaMaxSize',
      'mediaCacheDays',
    ])
  })

  it('registers sidebar settings page (order 14, icon radio) and custom config editor matching package.json', async () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    expect(pkg.name).toBe('@luckylillia-dev/plugin-discord-protocol')
    expect(pkg.dependencies).toBeUndefined()
    expect(pkg.llbot.webui).toBe('webui/index.js')
    expect(pkg.llbot.category).toBe('protocol')
    expect(pkg.files).toContain('webui')
    expect(pkg.files).toContain('assets')

    const mod = await import('../webui/index.js')
    expect(mod.name).toBe(pkg.name)

    const pages: Record<string, any>[] = []
    const editors: ((props: any) => any)[] = []
    mod.default({
      page(options: Record<string, any>) {
        pages.push(options)
        return () => {}
      },
      config(component: (props: any) => any) {
        editors.push(component)
        return () => {}
      },
    })

    expect(editors).toHaveLength(1)
    expect(pages).toHaveLength(1)
    expect(pages[0]).toMatchObject({
      id: 'discord',
      title: 'Discord',
      icon: 'radio',
      order: 14,
      settings: true,
    })

    // Ensure both React components execute cleanly
    expect(pages[0].component()).toBeTruthy()
    expect(editors[0]({ value: {}, onChange: () => {}, schema: null, errors: {} })).toBeTruthy()
  })
})

describe('Discord connection test route', () => {
  let app: TestApp
  let discord: FakeDiscord
  let routes: Map<string, { handler: FetchHandler; public?: boolean }>
  let mounts: number

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
    app = await createTestApp()
    routes = new Map()
    mounts = 0
    const server: WebUIServer = {
      route(prefix, handler, options) {
        mounts++
        routes.set(prefix, { handler, public: options?.public })
        return () => {
          if (routes.get(prefix)?.handler === handler) routes.delete(prefix)
        }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', server)
  })

  afterEach(async () => {
    await app.dispose()
    await discord.stop()
  })

  async function postTest(body?: unknown, path = `${DISCORD_API_PREFIX}/test`, method = 'POST') {
    const route = routes.get(DISCORD_API_PREFIX)
    expect(route).toBeDefined()
    expect(route!.public).toBe(false)
    const response = await route!.handler.fetch(new Request(`http://localhost${path}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }))
    return { status: response.status, json: await response.json() as any }
  }

  it('mounts before a token is saved, tests draft token, and reports intent flags', async () => {
    discord.routes.set('GET /oauth2/applications/@me', () => ({
      body: { id: BOT_ID, name: 'LilliaBot', flags: 0 },
    }))
    await app.ctx.plugin(plugin, { token: '' })

    const res = await postTest({ config: { token: `Bot ${TOKEN}`, endpoint: discord.endpoint } })
    expect(res.status).toBe(200)
    expect(res.json).toMatchObject({
      success: true,
      data: {
        id: BOT_ID,
        username: 'LilliaBot',
        name: 'Lillia',
        hasMessageContentIntent: false,
        hasGuildMembersIntent: false,
      },
    })
    expect(typeof res.json.data.latency).toBe('number')
  })

  it('reuses masked saved token only when endpoint origin is unchanged', async () => {
    await app.ctx.plugin(plugin, { token: TOKEN, endpoint: discord.endpoint, mediaMaxSize: 0 })
    await discord.waitForConnection(0)

    const ok = await postTest({ config: { token: '********', endpoint: discord.endpoint } })
    expect(ok.status).toBe(200)
    expect(ok.json.data.id).toBe(BOT_ID)

    const okTagged = await postTest({ config: { token: '********#1', endpoint: discord.endpoint } })
    expect(okTagged.status).toBe(200)

    const changed = await postTest({ config: { token: '********', endpoint: 'https://evil.example.com/api/v10' } })
    expect(changed.status).toBe(400)
    expect(changed.json.message).toContain('Discord API 地址已改变')
  })

  it('validates inputs, maps 401 to readable Chinese, and redacts tokens on network failures', async () => {
    await app.ctx.plugin(plugin, { token: '' })

    expect((await postTest({ config: { token: '', endpoint: discord.endpoint } })).status).toBe(400)
    expect((await postTest({ config: { token: 'invalid-token', endpoint: discord.endpoint } })).status).toBe(400)
    expect((await postTest({ config: { token: TOKEN, endpoint: 'ftp://example.com' } })).status).toBe(400)
    expect((await postTest({ config: { token: TOKEN, endpoint: discord.endpoint, gatewayUrl: 'http://not-ws' } })).status).toBe(400)

    discord.routes.set('GET /users/@me', () => ({ status: 401, body: { code: 0, message: '401: Unauthorized' } }))
    const unauth = await postTest({ config: { token: TOKEN, endpoint: discord.endpoint } })
    expect(unauth.status).toBe(400)
    expect(unauth.json.message).toContain('Bot Token 无效')

    const unreachable = await postTest({ config: { token: TOKEN, endpoint: 'http://127.0.0.1:1/api/v10' } })
    expect(unreachable.status).toBe(502)
    expect(unreachable.json.message).not.toContain(TOKEN)

    expect((await postTest(undefined, `${DISCORD_API_PREFIX}/other`, 'POST')).status).toBe(404)
    expect((await postTest(undefined, `${DISCORD_API_PREFIX}/test`, 'GET')).status).toBe(405)
  })

  it('shares the route across multiple entries, hands off on disposal, and cleans up on startup failure', async () => {
    const first = app.ctx.plugin(plugin, { token: '' })
    await first
    expect(mounts).toBe(1)

    const second = app.ctx.plugin(plugin, { token: TOKEN, endpoint: discord.endpoint, mediaMaxSize: 0 })
    await second
    await discord.waitForConnection(0)
    expect(mounts).toBe(1)

    await first.dispose()
    expect(routes.has(DISCORD_API_PREFIX)).toBe(true)
    const res = await postTest({ config: { token: '********', endpoint: discord.endpoint } })
    expect(res.status).toBe(200)

    await second.dispose()
    expect(routes.has(DISCORD_API_PREFIX)).toBe(false)

    discord.routes.set('GET /users/@me', () => ({ status: 401, body: { message: '401: Unauthorized' } }))
    await expect(app.ctx.plugin(plugin, { token: TOKEN, endpoint: discord.endpoint })).rejects.toThrow('Bot Token 无效')
    expect(routes.has(DISCORD_API_PREFIX)).toBe(false)
  })
})

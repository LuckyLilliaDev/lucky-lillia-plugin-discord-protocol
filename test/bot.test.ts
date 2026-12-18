import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { h, internalOf, type FetchHandler, type NeutralEvent, type Session, type WebUIServer } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import * as plugin from '../src/index.js'
import { DiscordBot, Status } from '../src/index.js'
import { DiscordChannelType, GatewayOpcode, InteractionCallbackType, InteractionType } from '../src/types.js'
import { BOT_ID, FakeDiscord, TOKEN } from './fakeDiscord.js'

describe('DiscordBot end-to-end Satori adapter', () => {
  let app: TestApp
  let discord: FakeDiscord

  beforeEach(async () => {
    discord = new FakeDiscord()
    await discord.start()
    app = await createTestApp()
    const routes = new Map<string, FetchHandler>()
    const server: WebUIServer = {
      route(prefix, handler) {
        routes.set(prefix, handler)
        return () => { if (routes.get(prefix) === handler) routes.delete(prefix) }
      },
    }
    app.ctx.provide('webuiServer')
    app.ctx.set('webuiServer', server)
  })

  afterEach(async () => {
    await app.dispose()
    await discord.stop()
  })

  async function bootBot(extraConfig: Partial<plugin.Config> = {}) {
    await app.ctx.plugin(plugin, {
      token: TOKEN,
      endpoint: discord.endpoint,
      mediaMaxSize: 0,
      ...extraConfig,
    })
    const conn = await discord.waitForConnection(0)
    conn.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 60_000 } })
    await conn.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 1,
      t: 'READY',
      d: {
        v: 10,
        user: { id: BOT_ID, username: 'LilliaBot', global_name: 'Lillia', bot: true },
        guilds: [{ id: 'g1', unavailable: true }],
        session_id: 'sess-1',
        resume_gateway_url: discord.gatewayUrl,
        application: { id: BOT_ID },
      },
    })
    await new Promise(r => setTimeout(r, 30))
    const bot = app.ctx.bots.get(`discord:${BOT_ID}`) as DiscordBot
    return { bot, conn }
  }

  it('registers bot with Satori features (omitting guild.plain), handles guild/DM messages, quotes, commands, and admin roles', async () => {
    const sessions: Session[] = []
    app.ctx.on('bot/session', s => sessions.push(s))

    const { bot, conn } = await bootBot()
    expect(bot).toBeInstanceOf(DiscordBot)
    expect(bot.status).toBe(Status.ONLINE)
    expect(bot.features).toContain('message.markdown')
    expect(bot.features).toContain('message.button')
    expect(bot.features).toContain('message.card')
    expect(bot.features).toContain('message.forward')
    expect(bot.features).not.toContain('guild.plain')

    // Initial READY guild hydration should populate guild roles/owner without emitting guild-added
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 2,
      t: 'GUILD_CREATE',
      d: {
        id: 'g1',
        name: 'Test Server',
        owner_id: 'u_owner',
        roles: [
          { id: 'r_admin', name: 'Moderator', permissions: '8' },
          { id: 'r_user', name: 'Member', permissions: '0' },
        ],
      },
    })
    await new Promise(r => setTimeout(r, 30))
    expect(sessions.some(s => s.type === 'guild-added')).toBe(false)

    // Newly joined guild DOES emit guild-added
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 3,
      t: 'GUILD_CREATE',
      d: { id: 'g2', name: 'New Server', roles: [] },
    })

    // Guild message quoting m0 and @-mentioning bot -> Session.stripped strips quote & @bot
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 4,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm10',
        channel_id: 'c1',
        guild_id: 'g1',
        author: { id: 'u_admin', username: 'alice', global_name: 'Alice' },
        member: { nick: 'AliceAdmin', roles: ['r_admin'] },
        content: `<@!${BOT_ID}> hello world`,
        mentions: [{ id: BOT_ID, username: 'LilliaBot' }],
        message_reference: { message_id: 'm0' },
        timestamp: new Date().toISOString(),
      },
    })

    // Direct Message (!guild_id) -> channel.id = 'private:<dm_id>' AND channel.type = 1
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 5,
      t: 'MESSAGE_CREATE',
      d: {
        id: 'm11',
        channel_id: 'dm_999',
        author: { id: 'u2', username: 'bob' },
        content: 'secret dm',
        timestamp: new Date().toISOString(),
      },
    })

    await new Promise(r => setTimeout(r, 60))

    expect(sessions.some(s => s.type === 'guild-added' && s.guildId === 'g2')).toBe(true)

    const guildMsg = sessions.find(s => s.type === 'message-created' && s.messageId === 'm10')!
    expect(guildMsg).toBeDefined()
    expect(guildMsg.isDirect).toBe(false)
    expect(guildMsg.guildId).toBe('g1')
    expect(guildMsg.channelId).toBe('c1')
    expect(guildMsg.stripped.atSelf).toBe(true)
    expect(guildMsg.stripped.content).toBe('hello world')
    expect(guildMsg.event.member?.roles?.some(r => r.name === 'admin')).toBe(true)

    const dmMsg = sessions.find(s => s.type === 'message-created' && s.messageId === 'm11')!
    expect(dmMsg).toBeDefined()
    expect(dmMsg.isDirect).toBe(true)
    expect(dmMsg.channelId).toBe('private:dm_999')
    expect(dmMsg.event.channel?.type).toBe(1)
    expect(dmMsg.guildId).toBeUndefined()

    // Raw internal event emitted too
    expect(sessions.some(s => s.type === 'internal' && s.event._type === 'discord/message-create')).toBe(true)
  })

  it('dispatches update, delete, reaction, member, channel, guild, and button/slash interaction events', async () => {
    const events: NeutralEvent[] = []
    app.ctx.on('bot/session', s => events.push(s.event))

    const { bot, conn } = await bootBot()
    const cmdCustomId = bot.buttons.encode('/status')
    let seq = 2
    const send = (t: string, d: unknown) => conn.sendJson({ op: GatewayOpcode.DISPATCH, s: seq++, t, d })

    // Partial MESSAGE_UPDATE without author should be safely ignored
    send('MESSAGE_UPDATE', { id: 'm1', channel_id: 'c1', embeds: [{ title: 'unfurl' }] })
    send('MESSAGE_UPDATE', {
      id: 'm1',
      channel_id: 'c1',
      guild_id: 'g1',
      author: { id: 'u1', username: 'alice' },
      content: 'edited',
      timestamp: new Date().toISOString(),
      edited_timestamp: new Date().toISOString(),
    })
    send('MESSAGE_DELETE', { id: 'm1', channel_id: 'c1', guild_id: 'g1' })
    send('MESSAGE_REACTION_ADD', {
      user_id: 'u1', channel_id: 'c1', message_id: 'm1', guild_id: 'g1', emoji: { id: null, name: '👍' },
    })
    send('MESSAGE_REACTION_REMOVE', {
      user_id: 'u1', channel_id: 'c1', message_id: 'm1', guild_id: 'g1', emoji: { id: '888', name: 'pepe' },
    })
    send('GUILD_UPDATE', { id: 'g1', name: 'Renamed Server' })
    send('GUILD_DELETE', { id: 'g_temp', unavailable: true }) // ignored outage
    send('GUILD_DELETE', { id: 'g1' })
    send('GUILD_MEMBER_ADD', { guild_id: 'g1', user: { id: 'u3', username: 'charlie' }, roles: [] })
    send('GUILD_MEMBER_UPDATE', { guild_id: 'g1', user: { id: 'u3', username: 'charlie' }, roles: ['r1'], nick: 'Chuck' })
    send('GUILD_MEMBER_REMOVE', { guild_id: 'g1', user: { id: 'u3', username: 'charlie' } })
    send('CHANNEL_CREATE', { id: 'c2', guild_id: 'g1', type: DiscordChannelType.GUILD_TEXT, name: 'general' })
    send('CHANNEL_UPDATE', { id: 'c2', guild_id: 'g1', type: DiscordChannelType.GUILD_TEXT, name: 'chat' })
    send('CHANNEL_DELETE', { id: 'c2', guild_id: 'g1', type: DiscordChannelType.GUILD_TEXT, name: 'chat' })

    // Action button interaction -> ACK type 6 + interaction/button
    send('INTERACTION_CREATE', {
      id: 'int_1',
      application_id: BOT_ID,
      type: InteractionType.MESSAGE_COMPONENT,
      token: 'tok_1',
      version: 1,
      guild_id: 'g1',
      channel_id: 'c1',
      member: { user: { id: 'u1', username: 'alice' }, roles: [] },
      message: { id: 'm50', channel_id: 'c1', author: { id: BOT_ID, username: 'LilliaBot' }, content: '', timestamp: new Date().toISOString() },
      data: { custom_id: 'approve:42', component_type: 2 },
    })

    // Command button interaction -> ACK type 6 + message-created with '/status'
    send('INTERACTION_CREATE', {
      id: 'int_2',
      application_id: BOT_ID,
      type: InteractionType.MESSAGE_COMPONENT,
      token: 'tok_2',
      version: 1,
      guild_id: 'g1',
      channel_id: 'c1',
      member: { user: { id: 'u1', username: 'alice' }, roles: [] },
      message: { id: 'm51', channel_id: 'c1', author: { id: BOT_ID, username: 'LilliaBot' }, content: '', timestamp: new Date().toISOString() },
      data: { custom_id: cmdCustomId, component_type: 2 },
    })

    // Expired command button -> ephemeral type 4 expiry message
    send('INTERACTION_CREATE', {
      id: 'int_expired',
      application_id: BOT_ID,
      type: InteractionType.MESSAGE_COMPONENT,
      token: 'tok_expired',
      version: 1,
      guild_id: 'g1',
      channel_id: 'c1',
      member: { user: { id: 'u1', username: 'alice' }, roles: [] },
      data: { custom_id: 'llb:k:unknownkey', component_type: 2 },
    })

    // Slash command interaction -> ephemeral ACK type 4 + message-created
    send('INTERACTION_CREATE', {
      id: 'int_3',
      application_id: BOT_ID,
      type: InteractionType.APPLICATION_COMMAND,
      token: 'tok_3',
      version: 1,
      channel_id: 'dm_1',
      user: { id: 'u2', username: 'bob' },
      data: { name: 'echo', options: [{ name: 'text', type: 3, value: 'hi' }] },
    })

    await new Promise(r => setTimeout(r, 100))

    const types = events.filter(e => e.type !== 'internal').map(e => e.type)
    expect(types).toContain('message-updated')
    expect(types).toContain('message-deleted')
    expect(types).toContain('reaction-added')
    expect(types).toContain('reaction-removed')
    expect(types).toContain('guild-updated')
    expect(types).toContain('guild-removed')
    expect(types).toContain('guild-member-added')
    expect(types).toContain('guild-member-updated')
    expect(types).toContain('guild-member-removed')
    expect(types).toContain('channel-added')
    expect(types).toContain('channel-updated')
    expect(types).toContain('channel-deleted')
    expect(types).toContain('interaction/button')

    // Verify unavailability outage did not emit guild-removed for g_temp
    expect(events.filter(e => e.type === 'guild-removed').map(e => e.guild?.id)).toEqual(['g1'])

    // Verify immediate type 6 ACK on button clicks
    const ack1 = discord.requests.find(r => r.path === '/interactions/int_1/tok_1/callback')
    expect(ack1?.json).toEqual({ type: InteractionCallbackType.DEFERRED_UPDATE_MESSAGE })
    const btnEv = events.find(e => e.type === 'interaction/button')!
    expect(btnEv.button?.id).toBe('approve:42')

    const ack2 = discord.requests.find(r => r.path === '/interactions/int_2/tok_2/callback')
    expect(ack2?.json).toEqual({ type: InteractionCallbackType.DEFERRED_UPDATE_MESSAGE })
    expect(events.some(e => e.type === 'message-created' && e.message?.content === '/status')).toBe(true)

    const ackExpired = discord.requests.find(r => r.path === '/interactions/int_expired/tok_expired/callback')
    expect(ackExpired?.json).toMatchObject({ type: InteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: 64 } })

    const ack3 = discord.requests.find(r => r.path === '/interactions/int_3/tok_3/callback')
    expect(ack3?.json).toMatchObject({ type: InteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE, data: { flags: 64 } })
    expect(events.some(e => e.type === 'message-created' && e.message?.content === '/echo hi' && e.channel?.id === 'private:dm_1')).toBe(true)
  })

  it('implements all Satori REST methods and bot.internal (including rest group)', async () => {
    const { bot } = await bootBot()

    discord.routes.set('POST /users/@me/channels', () => ({ body: { id: 'dm_55', type: DiscordChannelType.DM } }))
    discord.routes.set('GET /channels/c1/messages/m1', () => ({
      body: { id: 'm1', channel_id: 'c1', author: { id: 'u1', username: 'alice' }, content: 'hi', timestamp: '2026-01-01T00:00:00.000Z' },
    }))
    discord.routes.set('PATCH /channels/c1/messages/m1', req => ({
      body: { id: 'm1', channel_id: 'c1', author: { id: BOT_ID, username: 'LilliaBot' }, content: req.json.content, timestamp: '2026-01-01T00:00:00.000Z' },
    }))
    discord.routes.set('DELETE /channels/c1/messages/m1', () => ({ status: 204 }))
    discord.routes.set('GET /channels/c1/messages', () => ({
      body: [
        { id: 'm3', channel_id: 'c1', author: { id: 'u1', username: 'a' }, content: 'new', timestamp: '2026-01-01T00:02:00.000Z' },
        { id: 'm2', channel_id: 'c1', author: { id: 'u1', username: 'a' }, content: 'old', timestamp: '2026-01-01T00:01:00.000Z' },
      ],
    }))
    discord.routes.set('GET /users/u1', () => ({ body: { id: 'u1', username: 'alice', global_name: 'Alice' } }))
    discord.routes.set('GET /guilds/g1', () => ({ body: { id: 'g1', name: 'Server One', icon: 'ic1' } }))
    discord.routes.set('GET /users/@me/guilds', () => ({ body: [{ id: 'g1', name: 'Server One' }] }))
    discord.routes.set('GET /channels/c1', () => ({ body: { id: 'c1', type: DiscordChannelType.GUILD_VOICE, name: 'Voice', parent_id: 'cat1' } }))
    discord.routes.set('GET /guilds/g1/channels', () => ({
      body: [
        { id: 'cat1', type: DiscordChannelType.GUILD_CATEGORY, name: 'Main' },
        { id: 'c1', type: DiscordChannelType.GUILD_TEXT, name: 'general', parent_id: 'cat1' },
      ],
    }))
    discord.routes.set('POST /guilds/g1/channels', req => ({ body: { id: 'c9', type: req.json.type, name: req.json.name } }))
    discord.routes.set('PATCH /channels/c9', () => ({ body: { id: 'c9', type: 0, name: 'renamed' } }))
    discord.routes.set('DELETE /channels/c9', () => ({ body: { id: 'c9', type: 0 } }))
    discord.routes.set('GET /guilds/g1/members/u1', () => ({ body: { user: { id: 'u1', username: 'alice' }, nick: 'Ali', roles: ['r1'] } }))
    discord.routes.set('GET /guilds/g1/members', () => ({ body: [{ user: { id: 'u1', username: 'alice' }, roles: [] }] }))
    discord.routes.set('PATCH /guilds/g1/members/u1', () => ({ body: {} }))
    discord.routes.set('DELETE /guilds/g1/members/u1', () => ({ status: 204 }))
    discord.routes.set('PUT /guilds/g1/bans/u1', () => ({ status: 204 }))
    discord.routes.set('GET /guilds/g1/roles', () => ({ body: [{ id: 'r1', name: 'Admin', permissions: '8' }] }))
    discord.routes.set('PUT /guilds/g1/members/u1/roles/r1', () => ({ status: 204 }))
    discord.routes.set('DELETE /guilds/g1/members/u1/roles/r1', () => ({ status: 204 }))
    discord.routes.set('PUT /channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me', () => ({ status: 204 }))
    discord.routes.set('DELETE /channels/c1/messages/m1/reactions/%F0%9F%91%8D/@me', () => ({ status: 204 }))
    discord.routes.set('GET /channels/c1/messages/m1/reactions/%F0%9F%91%8D', () => ({ body: [{ id: 'u1', username: 'alice' }] }))
    discord.routes.set(`PUT /applications/${BOT_ID}/commands`, req => ({ body: req.json }))
    discord.routes.set('PUT /channels/c1/pins/m1', () => ({ status: 204 }))

    // DM creation & sendPrivateMessage
    const dm = await bot.createDirectChannel('u1')
    expect(dm).toEqual({ id: 'private:dm_55', type: 1 })
    const sentDm = await bot.sendPrivateMessage('u1', 'hello dm')
    expect(sentDm).toHaveLength(1)
    expect(discord.requests.some(r => r.method === 'POST' && r.path === '/channels/dm_55/messages')).toBe(true)

    // Messages CRUD & list
    expect((await bot.getMessage('c1', 'm1')).content).toBe('hi')
    await bot.editMessage('c1', 'm1', [h('b', {}, 'updated')])
    expect(discord.requests.find(r => r.method === 'PATCH' && r.path === '/channels/c1/messages/m1')?.json.content).toBe('**updated**')
    await bot.deleteMessage('c1', 'm1')
    const listAsc = await bot.getMessageList('c1', undefined, 'before', 2, 'asc')
    expect(listAsc.data.map(m => m.id)).toEqual(['m2', 'm3'])
    expect(listAsc.next).toBe('m2')

    // Users, Guilds, Channels
    expect((await bot.getUser('u1')).nick).toBe('Alice')
    expect((await bot.getGuild('g1')).name).toBe('Server One')
    expect((await bot.getGuildList()).data).toHaveLength(1)
    expect((await bot.getChannel('c1')).type).toBe(3) // VOICE
    expect((await bot.getChannelList('g1')).data.map(c => c.type)).toEqual([2, 0])
    expect((await bot.createChannel('g1', { name: 'news', type: 0 })).id).toBe('c9')
    await bot.updateChannel('c9', { name: 'renamed' })
    await bot.deleteChannel('c9')

    // Members, Roles, Timeout & Kick/Ban
    const roles = await bot.getGuildRoleList('g1')
    expect(roles.data[0].id).toBe('r1')
    const member = await bot.getGuildMember('g1', 'u1')
    expect(member.roles?.some((r: any) => r.name === 'admin')).toBe(true)
    expect((await bot.getGuildMemberList('g1')).data).toHaveLength(1)
    await bot.muteGuildMember('g1', 'u1', 60_000, 'spam')
    const muteReq = discord.requests.find(r => r.method === 'PATCH' && r.path === '/guilds/g1/members/u1')!
    expect(typeof muteReq.json.communication_disabled_until).toBe('string')
    await bot.muteGuildMember('g1', 'u1', 0)
    const unmuteReq = discord.requests.filter(r => r.method === 'PATCH' && r.path === '/guilds/g1/members/u1').at(-1)!
    expect(unmuteReq.json.communication_disabled_until).toBeNull()
    await bot.kickGuildMember('g1', 'u1', false)
    await bot.kickGuildMember('g1', 'u1', true)
    await bot.setGuildMemberRole('g1', 'u1', 'r1')
    await bot.unsetGuildMemberRole('g1', 'u1', 'r1')

    // Reactions
    await bot.createReaction('c1', 'm1', '👍')
    const reactUsers = await bot.getReactionList('c1', 'm1', '👍')
    expect(reactUsers.data[0].id).toBe('u1')
    await bot.deleteReaction('c1', 'm1', '👍')

    // Slash command sync
    await bot.updateCommands([
      {
        name: 'ping',
        description: { '': 'Check latency' },
        arguments: [{ name: 'target', description: { '': 'Target' }, type: 'string', required: true }],
        options: [{ name: 'verbose', description: { '': 'Verbose' }, type: 'boolean', required: false }],
        children: [],
      },
      {
        name: 'invalid name with spaces!',
        description: {},
        arguments: [],
        options: [],
        children: [],
      },
    ])
    const cmdReq = discord.requests.filter(r => r.method === 'PUT' && r.path === `/applications/${BOT_ID}/commands`).at(-1)!
    expect(cmdReq.json).toHaveLength(1)
    expect(cmdReq.json[0].name).toBe('ping')
    expect(cmdReq.json[0].options).toHaveLength(2)

    // Typed bot.internal & Satori own-property rest group
    const internal = internalOf(bot, 'discord')
    expect(internal).toBeDefined()
    await internal!.pinMessage('c1', 'm1')
    expect(Object.hasOwn(bot.internal, 'rest')).toBe(true)
    expect(Object.hasOwn(bot.internal.rest, 'pinMessage')).toBe(true)
    expect(discord.requests.some(r => r.method === 'PUT' && r.path === '/channels/c1/pins/m1')).toBe(true)

    // editMessage returns early without PATCH when beforeSend cancels outgoing content
    const patchCountBefore = discord.requests.filter(r => r.method === 'PATCH' && r.path === '/channels/c1/messages/m1').length
    const disposeHook = app.ctx.on('bot/before-send', () => [])
    try {
      await bot.editMessage('c1', 'm1', 'cancelled')
      const patchCountAfter = discord.requests.filter(r => r.method === 'PATCH' && r.path === '/channels/c1/messages/m1').length
      expect(patchCountAfter).toBe(patchCountBefore)
    } finally {
      disposeHook()
    }
  })

  it('re-registers cleanly under real sid on Gateway READY after transient /users/@me 503 with non-snowflake token', async () => {
    discord.routes.set('GET /users/@me', () => ({ status: 503, body: { message: 'Service Unavailable' } }))
    const nonSnowflakeToken = 'NotASnowflakeId123.Gh12Ab.MockDiscordSecretTokenValue0123456789'

    const fork = app.ctx.plugin(plugin, {
      token: nonSnowflakeToken,
      endpoint: discord.endpoint,
      mediaMaxSize: 0,
    })
    await fork

    // Initially registered under pending_<hash>, never discord:0
    expect(app.ctx.bots.size).toBe(1)
    const initialSid = [...app.ctx.bots][0].sid
    expect(initialSid).toMatch(/^discord:pending_[0-9a-f]{12}$/)

    const conn = await discord.waitForConnection(0)
    conn.sendJson({ op: GatewayOpcode.HELLO, d: { heartbeat_interval: 60_000 } })
    await conn.waitFor(m => m.op === GatewayOpcode.IDENTIFY)
    conn.sendJson({
      op: GatewayOpcode.DISPATCH,
      s: 1,
      t: 'READY',
      d: {
        v: 10,
        user: { id: BOT_ID, username: 'LilliaBot', global_name: 'Lillia', bot: true },
        guilds: [],
        session_id: 'sess-recovered',
        resume_gateway_url: discord.gatewayUrl,
        application: { id: BOT_ID },
      },
    })
    await new Promise(r => setTimeout(r, 40))

    // Old pending sid removed; only the real sid exists
    expect(app.ctx.bots.size).toBe(1)
    expect(app.ctx.bots.get(initialSid)).toBeUndefined()
    expect(app.ctx.bots.get(`discord:${BOT_ID}`)).toBeDefined()

    // Disposing cleans up to 0 bots (no zombie sid leak)
    await fork.dispose()
    expect(app.ctx.bots.size).toBe(0)
  })
})

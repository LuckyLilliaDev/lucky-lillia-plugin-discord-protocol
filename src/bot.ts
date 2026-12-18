import { createHash } from 'node:crypto'
import { h } from '@luckylillia-dev/plugin-sdk'
import type {
  Bot, Context, Feature, Http, NeutralEvent, NeutralList, NeutralResource, SendOptions, Universal,
} from '@luckylillia-dev/plugin-sdk'
import type { DiscordApi } from './api.js'
import { CommandButtons } from './buttons.js'
import { userIdFromToken } from './config.js'
import {
  decodeButtonInteraction,
  decodeChannel,
  decodeChannelEvent,
  decodeGuild,
  decodeGuildMemberAdd,
  decodeGuildMemberRemove,
  decodeGuildMemberUpdate,
  decodeMember,
  decodeMessage,
  decodeMessageDelete,
  decodeMessageEvent,
  decodeReactionEvent,
  decodeRole,
  decodeUser,
  placeOf,
  type DecodeContext,
  type EventData,
  type GuildMeta,
} from './decode.js'
import { MessageEncoder, type EncoderHost } from './encode.js'
import { Status } from './gateway.js'
import { encodeChannelType, formatReactionEmoji, parseChannel, privateChannel, SatoriChannelType } from './ids.js'
import { createDiscordInternal, type DiscordInternal } from './internal.js'
import type { MediaStore } from './media.js'
import {
  ApplicationCommandOptionType,
  InteractionCallbackType,
  InteractionType,
  type DiscordChannel,
  type DiscordGuild,
  type DiscordGuildMember,
  type DiscordGuildMemberAddEvent,
  type DiscordGuildMemberRemoveEvent,
  type DiscordGuildMemberUpdateEvent,
  type DiscordInteraction,
  type DiscordInteractionOption,
  type DiscordMessage,
  type DiscordMessageDeleteEvent,
  type DiscordReactionEvent,
  type DiscordRole,
  type DiscordSlashCommand,
  type DiscordSlashCommandOption,
  type DiscordUser,
  type GatewayPayload,
  type GatewayReadyData,
} from './types.js'

export interface BotOptions {
  slash: boolean
  media?: MediaStore
}

const MAX_TIMEOUT_MS = 28 * 24 * 60 * 60 * 1000
const SLASH_NAME_PATTERN = /^[-_\p{Ll}\p{Lo}\p{N}]{1,32}$/u

/**
 * One Discord bot account per plugin entry.
 * Supports Guild -> Channel -> Thread hierarchy (no `guild.plain`), DMs (`private:<channel_id>`),
 * Markdown, Cards (Embeds), Forwards (Embed groups), Buttons (ActionRows), and Slash Commands.
 */
export class DiscordBot implements Bot, EncoderHost {
  readonly platform = 'discord'
  selfId: string
  sid: string
  status: Universal.Status = Status.CONNECT
  // Omit 'guild.plain' because Discord has real Guild -> Channel -> Thread hierarchy
  readonly features: readonly Feature[] = [
    'message.markdown',
    'message.button',
    'message.card',
    'message.forward',
    'message.proactive',
  ]
  user: NeutralResource
  readonly internal: DiscordInternal
  readonly buttons = new CommandButtons()
  applicationId?: string
  readonly guilds = new Map<string, GuildMeta>()
  private readonly readyGuildIds = new Set<string>()
  private readonly dmChannels = new Map<string, string>()
  private sn = 0
  private media?: MediaStore

  constructor(
    readonly ctx: Context,
    readonly api: DiscordApi,
    readonly http: Http,
    token: string,
    private readonly options: BotOptions,
  ) {
    this.selfId = userIdFromToken(token) ?? fallbackSelfId(token)
    this.sid = `${this.platform}:${this.selfId}`
    this.user = { id: this.selfId, name: this.selfId, is_bot: true }
    this.internal = createDiscordInternal(api)
    this.media = options.media
  }

  setMedia(media: MediaStore | undefined) {
    this.media = media
  }

  get decodeContext(): DecodeContext {
    return {
      selfId: this.selfId,
      media: this.media,
      guilds: this.guilds,
    }
  }

  warn(message: string) {
    this.ctx.logger('discord').warn(message)
  }

  setStatus(status: Universal.Status) {
    if (this.status === status) return
    this.status = status
    this.ctx.parallel('bot/status', this).catch(e => this.warn(String(e)))
  }

  /** Fetches the bot's own identity via GET /users/@me. */
  async login(signal?: AbortSignal): Promise<DiscordUser> {
    const me = await this.api.get<DiscordUser>('/users/@me', { signal })
    this.selfId = me.id
    this.sid = `${this.platform}:${this.selfId}`
    this.applicationId ??= me.id
    this.user = decodeUser(me)
    return me
  }

  handleReady(data: GatewayReadyData) {
    if (data.user?.id) {
      this.selfId = data.user.id
      this.sid = `${this.platform}:${this.selfId}`
      this.user = decodeUser(data.user)
    }
    this.applicationId = data.application?.id ?? this.selfId
    this.readyGuildIds.clear()
    for (const guild of data.guilds ?? []) this.readyGuildIds.add(guild.id)
  }

  event(data: EventData): NeutralEvent {
    return {
      sn: ++this.sn,
      self_id: this.selfId,
      platform: this.platform,
      timestamp: Date.now(),
      login: { sn: 1, user: this.user, platform: this.platform, status: this.status },
      referrer: undefined,
      ...data,
    } as NeutralEvent
  }

  private async dispatch(events: EventData[]) {
    for (const data of events) {
      await this.ctx.bots.dispatch(this, this.event(data))
    }
  }

  /** Handles one dispatched Gateway v10 event (op 0). */
  async handleDispatch(payload: GatewayPayload) {
    const type = payload.t
    if (!type) return

    await this.dispatch([{
      type: 'internal',
      _type: `discord/${type.toLowerCase().replace(/_/g, '-')}`,
      _data: payload.d,
    }])

    const ctx = this.decodeContext
    switch (type) {
      case 'MESSAGE_CREATE': {
        const msg = payload.d as DiscordMessage
        if (!msg.guild_id && msg.author?.id && msg.author.id !== this.selfId) {
          this.dmChannels.set(msg.author.id, msg.channel_id)
        }
        const ev = await decodeMessageEvent(msg, 'message-created', ctx)
        if (ev) await this.dispatch([ev])
        return
      }
      case 'MESSAGE_UPDATE': {
        const ev = await decodeMessageEvent(payload.d as DiscordMessage, 'message-updated', ctx)
        if (ev) await this.dispatch([ev])
        return
      }
      case 'MESSAGE_DELETE':
        await this.dispatch([decodeMessageDelete(payload.d as DiscordMessageDeleteEvent, ctx)])
        return
      case 'MESSAGE_REACTION_ADD':
        await this.dispatch([decodeReactionEvent(payload.d as DiscordReactionEvent, 'reaction-added', ctx)])
        return
      case 'MESSAGE_REACTION_REMOVE':
        await this.dispatch([decodeReactionEvent(payload.d as DiscordReactionEvent, 'reaction-removed', ctx)])
        return
      case 'GUILD_CREATE': {
        const guild = payload.d as DiscordGuild
        this.upsertGuild(guild)
        if (this.readyGuildIds.delete(guild.id)) return
        await this.dispatch([{
          type: 'guild-added',
          guild: decodeGuild(guild),
          timestamp: Date.now(),
        }])
        return
      }
      case 'GUILD_UPDATE': {
        const guild = payload.d as DiscordGuild
        this.upsertGuild(guild)
        await this.dispatch([{
          type: 'guild-updated',
          guild: decodeGuild(guild),
          timestamp: Date.now(),
        }])
        return
      }
      case 'GUILD_DELETE': {
        const guild = payload.d as { id: string; unavailable?: boolean }
        if (guild.unavailable) return
        const cached = this.guilds.get(guild.id)
        this.guilds.delete(guild.id)
        await this.dispatch([{
          type: 'guild-removed',
          guild: { id: guild.id, ...cached?.name ? { name: cached.name } : {} },
          timestamp: Date.now(),
        }])
        return
      }
      case 'GUILD_ROLE_CREATE':
      case 'GUILD_ROLE_UPDATE': {
        const data = payload.d as { guild_id: string; role: DiscordRole }
        const meta = this.ensureGuild(data.guild_id)
        meta.roles.set(data.role.id, data.role)
        return
      }
      case 'GUILD_ROLE_DELETE': {
        const data = payload.d as { guild_id: string; role_id: string }
        this.guilds.get(data.guild_id)?.roles.delete(data.role_id)
        return
      }
      case 'GUILD_MEMBER_ADD':
        await this.dispatch([decodeGuildMemberAdd(payload.d as DiscordGuildMemberAddEvent, ctx)])
        return
      case 'GUILD_MEMBER_REMOVE':
        await this.dispatch([decodeGuildMemberRemove(payload.d as DiscordGuildMemberRemoveEvent, ctx)])
        return
      case 'GUILD_MEMBER_UPDATE':
        await this.dispatch([decodeGuildMemberUpdate(payload.d as DiscordGuildMemberUpdateEvent, ctx)])
        return
      case 'CHANNEL_CREATE':
      case 'THREAD_CREATE':
        await this.dispatch([decodeChannelEvent(payload.d as DiscordChannel, 'channel-added', ctx)])
        return
      case 'CHANNEL_UPDATE':
      case 'THREAD_UPDATE':
        await this.dispatch([decodeChannelEvent(payload.d as DiscordChannel, 'channel-updated', ctx)])
        return
      case 'CHANNEL_DELETE':
      case 'THREAD_DELETE':
        await this.dispatch([decodeChannelEvent(payload.d as DiscordChannel, 'channel-deleted', ctx)])
        return
      case 'INTERACTION_CREATE':
        await this.onInteraction(payload.d as DiscordInteraction)
        return
    }
  }

  private ensureGuild(guildId: string): GuildMeta {
    let meta = this.guilds.get(guildId)
    if (!meta) {
      meta = { id: guildId, roles: new Map() }
      this.guilds.set(guildId, meta)
    }
    return meta
  }

  private upsertGuild(guild: DiscordGuild) {
    const meta = this.ensureGuild(guild.id)
    if (guild.name !== undefined) meta.name = guild.name
    if (guild.icon !== undefined) meta.icon = guild.icon
    if (guild.owner_id !== undefined) meta.ownerId = guild.owner_id
    if (guild.roles) {
      meta.roles.clear()
      for (const role of guild.roles) meta.roles.set(role.id, role)
    }
  }

  private async onInteraction(interaction: DiscordInteraction) {
    if (interaction.type === InteractionType.MESSAGE_COMPONENT) {
      const customId = interaction.data?.custom_id ?? ''
      const isCommand = this.buttons.isCommand(customId)
      const commandText = this.buttons.decode(customId)

      if (isCommand && commandText === undefined) {
        // Expired command button from before restart
        this.ackInteraction(interaction.id, interaction.token, {
          type: InteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: { content: '按钮已过期，请重新发送指令', flags: 64 },
        })
        return
      }

      // Immediately ACK component interaction with type 6 (DEFERRED_UPDATE_MESSAGE)
      this.ackInteraction(interaction.id, interaction.token, {
        type: InteractionCallbackType.DEFERRED_UPDATE_MESSAGE,
      })

      const event = decodeButtonInteraction(interaction, this.decodeContext)
      if (!isCommand) {
        await this.dispatch([event])
        return
      }

      // Command button: dispatch as a message sent by the user who clicked
      await this.dispatch([{
        type: 'message-created',
        channel: event.channel,
        guild: event.guild,
        user: event.user,
        ...event.member ? { member: event.member } : {},
        message: {
          id: event.message!.id,
          content: h.escape(commandText!),
          created_at: event.timestamp,
        },
        timestamp: event.timestamp,
      }])
      return
    }

    if (interaction.type === InteractionType.APPLICATION_COMMAND && interaction.data?.name) {
      const cmdLine = formatSlashInvocation(interaction.data.name, interaction.data.options)
      this.ackInteraction(interaction.id, interaction.token, {
        type: InteractionCallbackType.CHANNEL_MESSAGE_WITH_SOURCE,
        data: { content: `/${cmdLine}`, flags: 64 },
      })

      const rawUser = interaction.member?.user ?? interaction.user
      const user = rawUser ? decodeUser(rawUser) : undefined
      const channelId = interaction.channel_id ?? ''
      const where = placeOf(channelId, interaction.guild_id, this.guilds, interaction.channel)
      const member = interaction.guild_id && interaction.member
        ? decodeMember(interaction.member, rawUser, interaction.guild_id, this.guilds)
        : undefined
      const now = Date.now()
      await this.dispatch([{
        type: 'message-created',
        ...where,
        ...user ? { user } : {},
        ...member ? { member } : {},
        message: { id: interaction.id, content: h.escape(`/${cmdLine}`), created_at: now },
        timestamp: now,
      }])
    }
  }

  private ackInteraction(interactionId: string, interactionToken: string, body: Record<string, unknown>) {
    this.api.post(
      `/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
      body,
      { auth: false },
    ).catch(e => this.warn(`回应 Discord 交互失败: ${(e as Error).message}`))
  }

  dispose() {
    this.dmChannels.clear()
  }

  // ---- Satori Methods ----

  async sendMessage(channelId: string, content: h.Fragment, options: SendOptions = {}): Promise<NeutralResource[]> {
    const elements = h.normalize(content)
    if (options.quote) elements.unshift(h('quote', { id: options.quote }))
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements, options)
    if (!outgoing.length) return []
    return new MessageEncoder(this, channelId).send(outgoing)
  }

  async sendPrivateMessage(userId: string, content: h.Fragment, options?: SendOptions): Promise<NeutralResource[]> {
    const cached = this.dmChannels.get(userId)
    const channelId = cached ? privateChannel(cached) : (await this.createDirectChannel(userId)).id
    return this.sendMessage(channelId, content, options)
  }

  async getMessage(channelId: string, messageId: string): Promise<NeutralResource> {
    const raw = parseChannel(channelId)
    const msg = await this.api.get<DiscordMessage>(`/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}`)
    return decodeMessage(msg, this.decodeContext)
  }

  async editMessage(channelId: string, messageId: string, content: h.Fragment): Promise<void> {
    const elements = h.normalize(content)
    const outgoing = await this.ctx.bots.beforeSend(this, channelId, elements)
    if (!outgoing.length) return
    await new MessageEncoder(this, channelId).edit(messageId, outgoing)
  }

  async deleteMessage(channelId: string, messageId: string): Promise<void> {
    const raw = parseChannel(channelId)
    await this.api.delete(`/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}`)
  }

  async getMessageList(
    channelId: string,
    next?: string,
    direction: string = 'before',
    limit?: number,
    order: 'asc' | 'desc' = 'asc',
  ): Promise<NeutralList> {
    const raw = parseChannel(channelId)
    const effectiveLimit = Math.min(100, Math.max(1, limit ?? 50))
    const dirKey = direction === 'after' || direction === 'around' ? direction : 'before'
    const query: Record<string, string | number | undefined> = {
      limit: effectiveLimit,
      ...next ? { [dirKey]: next } : {},
    }
    const messages = await this.api.get<DiscordMessage[]>(`/channels/${encodeURIComponent(raw)}/messages`, { query })
    // Discord always returns messages newest-first (desc)
    const cursor = messages.length >= effectiveLimit
      ? (dirKey === 'after' ? messages[0]?.id : messages[messages.length - 1]?.id)
      : undefined
    const ordered = order === 'desc' ? messages : [...messages].reverse()
    const data = await Promise.all(ordered.map(m => decodeMessage(m, this.decodeContext)))
    return cursor ? { data, next: cursor } : { data }
  }

  async getUser(userId: string): Promise<NeutralResource> {
    const user = await this.api.get<DiscordUser>(`/users/${encodeURIComponent(userId)}`)
    return decodeUser(user)
  }

  async getGuild(guildId: string): Promise<NeutralResource> {
    const guild = await this.api.get<DiscordGuild>(`/guilds/${encodeURIComponent(guildId)}`)
    this.upsertGuild(guild)
    return decodeGuild(guild)
  }

  async getGuildList(next?: string): Promise<NeutralList> {
    const limit = 200
    const guilds = await this.api.get<DiscordGuild[]>('/users/@me/guilds', {
      query: { limit, ...next ? { after: next } : {} },
    })
    const data = guilds.map(decodeGuild)
    const cursor = guilds.length >= limit ? guilds[guilds.length - 1]?.id : undefined
    return cursor ? { data, next: cursor } : { data }
  }

  async getChannel(channelId: string): Promise<NeutralResource> {
    const raw = parseChannel(channelId)
    const channel = await this.api.get<DiscordChannel>(`/channels/${encodeURIComponent(raw)}`)
    return decodeChannel(channel)
  }

  async getChannelList(guildId: string): Promise<NeutralList> {
    const channels = await this.api.get<DiscordChannel[]>(`/guilds/${encodeURIComponent(guildId)}/channels`)
    return { data: channels.map(decodeChannel) }
  }

  async createChannel(guildId: string, data: NeutralResource): Promise<NeutralResource> {
    const created = await this.api.post<DiscordChannel>(`/guilds/${encodeURIComponent(guildId)}/channels`, {
      name: data.name ?? 'new-channel',
      type: encodeChannelType(data.type),
      ...data.parent_id ?? data.parentId ? { parent_id: data.parent_id ?? data.parentId } : {},
      ...data.position !== undefined ? { position: data.position } : {},
    })
    return decodeChannel(created)
  }

  async updateChannel(channelId: string, data: NeutralResource): Promise<void> {
    const raw = parseChannel(channelId)
    const patch: Record<string, unknown> = {}
    if (data.name !== undefined) patch.name = data.name
    if (data.parent_id !== undefined || data.parentId !== undefined) patch.parent_id = data.parent_id ?? data.parentId
    if (data.position !== undefined) patch.position = data.position
    await this.api.patch(`/channels/${encodeURIComponent(raw)}`, patch)
  }

  async deleteChannel(channelId: string): Promise<void> {
    const raw = parseChannel(channelId)
    await this.api.delete(`/channels/${encodeURIComponent(raw)}`)
  }

  async createDirectChannel(userId: string): Promise<NeutralResource> {
    const dm = await this.api.post<DiscordChannel>('/users/@me/channels', { recipient_id: userId })
    this.dmChannels.set(userId, dm.id)
    return { id: privateChannel(dm.id), type: SatoriChannelType.DIRECT }
  }

  async getGuildMember(guildId: string, userId: string): Promise<NeutralResource> {
    const member = await this.api.get<DiscordGuildMember>(
      `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
    )
    return decodeMember(member, member.user, guildId, this.guilds)
  }

  async getGuildMemberList(guildId: string, next?: string): Promise<NeutralList> {
    const limit = 1000
    const members = await this.api.get<DiscordGuildMember[]>(`/guilds/${encodeURIComponent(guildId)}/members`, {
      query: { limit, ...next ? { after: next } : {} },
    })
    const data = members.map(m => decodeMember(m, m.user, guildId, this.guilds))
    const cursor = members.length >= limit ? members[members.length - 1]?.user?.id : undefined
    return cursor ? { data, next: cursor } : { data }
  }

  /** Discord communication timeout (`duration` in ms, max 28 days; <= 0 lifts the timeout). */
  async muteGuildMember(guildId: string, userId: string, duration: number, reason?: string): Promise<void> {
    const until = duration > 0
      ? new Date(Date.now() + Math.min(duration, MAX_TIMEOUT_MS)).toISOString()
      : null
    await this.api.patch(
      `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`,
      { communication_disabled_until: until },
      reason ? { headers: { 'x-audit-log-reason': encodeURIComponent(reason) } } : undefined,
    )
  }

  async kickGuildMember(guildId: string, userId: string, permanent?: boolean): Promise<void> {
    if (permanent) {
      await this.api.put(`/guilds/${encodeURIComponent(guildId)}/bans/${encodeURIComponent(userId)}`, {})
    } else {
      await this.api.delete(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`)
    }
  }

  async getGuildRoleList(guildId: string): Promise<NeutralList> {
    const roles = await this.api.get<DiscordRole[]>(`/guilds/${encodeURIComponent(guildId)}/roles`)
    const meta = this.ensureGuild(guildId)
    meta.roles.clear()
    for (const role of roles) meta.roles.set(role.id, role)
    return { data: roles.map(decodeRole) }
  }

  async setGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void> {
    await this.api.put(
      `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
    )
  }

  async unsetGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void> {
    await this.api.delete(
      `/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`,
    )
  }

  async createReaction(channelId: string, messageId: string, emoji: string): Promise<void> {
    const raw = parseChannel(channelId)
    await this.api.put(
      `/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}/@me`,
    )
  }

  async deleteReaction(channelId: string, messageId: string, emoji: string, userId?: string): Promise<void> {
    const raw = parseChannel(channelId)
    const target = userId ? encodeURIComponent(userId) : '@me'
    await this.api.delete(
      `/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}/${target}`,
    )
  }

  async clearReaction(channelId: string, messageId: string, emoji?: string): Promise<void> {
    const raw = parseChannel(channelId)
    const suffix = emoji ? `/${formatReactionEmoji(emoji)}` : ''
    await this.api.delete(`/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}/reactions${suffix}`)
  }

  async getReactionList(channelId: string, messageId: string, emoji: string, next?: string): Promise<NeutralList> {
    const raw = parseChannel(channelId)
    const limit = 100
    const users = await this.api.get<DiscordUser[]>(
      `/channels/${encodeURIComponent(raw)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}`,
      { query: { limit, ...next ? { after: next } : {} } },
    )
    const data = users.map(decodeUser)
    const cursor = users.length >= limit ? users[users.length - 1]?.id : undefined
    return cursor ? { data, next: cursor } : { data }
  }

  /** Syncs compatible plugin commands as global Discord slash commands (up to 100). */
  async updateCommands(commands: Universal.Command[]): Promise<void> {
    if (!this.options.slash) return
    const appId = this.applicationId || this.selfId
    if (!appId || appId.startsWith('pending_')) return

    const seen = new Set<string>()
    const payload: DiscordSlashCommand[] = []
    for (const command of commands) {
      const cmdName = command.name.toLowerCase()
      if (!SLASH_NAME_PATTERN.test(cmdName) || seen.has(cmdName)) continue
      seen.add(cmdName)

      const description = firstDescription(command.description) || cmdName
      const options = buildSlashOptions(command)
      payload.push({
        name: cmdName,
        description: description.slice(0, 100),
        type: 1,
        ...options.length ? { options } : {},
      })
      if (payload.length >= 100) break
    }
    await this.api.put(`/applications/${encodeURIComponent(appId)}/commands`, payload)
  }
}

function fallbackSelfId(token: string): string {
  return `pending_${createHash('sha256').update(token).digest('hex').slice(0, 12)}`
}

function firstDescription(desc?: Record<string, string>): string {
  if (!desc) return ''
  return desc[''] || desc['zh-CN'] || desc['zh'] || Object.values(desc)[0] || ''
}

function mapOptionType(type?: string): number {
  switch (type) {
    case 'integer':
    case 'posint':
      return ApplicationCommandOptionType.INTEGER
    case 'number':
      return ApplicationCommandOptionType.NUMBER
    case 'boolean':
      return ApplicationCommandOptionType.BOOLEAN
    case 'user':
      return ApplicationCommandOptionType.USER
    case 'channel':
      return ApplicationCommandOptionType.CHANNEL
    default:
      return ApplicationCommandOptionType.STRING
  }
}

function buildSlashOptions(command: Universal.Command): DiscordSlashCommandOption[] {
  const seen = new Set<string>()
  const required: DiscordSlashCommandOption[] = []
  const optional: DiscordSlashCommandOption[] = []
  for (const decl of [...(command.arguments ?? []), ...(command.options ?? [])]) {
    const optName = decl.name.toLowerCase().replace(/[^-\p{Ll}\p{Lo}\p{N}_]/gu, '_')
    if (!SLASH_NAME_PATTERN.test(optName) || seen.has(optName)) continue
    seen.add(optName)
    const entry: DiscordSlashCommandOption = {
      type: mapOptionType(decl.type),
      name: optName,
      description: (firstDescription(decl.description) || optName).slice(0, 100),
      required: !!decl.required,
    }
    if (entry.required) required.push(entry)
    else optional.push(entry)
  }
  // Discord requires all required options before optional options, max 25 total
  return [...required, ...optional].slice(0, 25)
}

function formatSlashInvocation(name: string, options?: DiscordInteractionOption[]): string {
  const parts = [name]
  const walk = (list?: DiscordInteractionOption[]) => {
    for (const opt of list ?? []) {
      if (opt.options?.length) {
        parts.push(opt.name)
        walk(opt.options)
      } else if (opt.value !== undefined) {
        parts.push(String(opt.value))
      }
    }
  }
  walk(options)
  return parts.join(' ')
}

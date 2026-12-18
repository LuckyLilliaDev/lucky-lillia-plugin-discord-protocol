import { h } from '@luckylillia-dev/plugin-sdk'
import type { NeutralEvent, NeutralResource, NeutralUser } from '@luckylillia-dev/plugin-sdk'
import {
  avatarUrl, decodeChannelType, displayName, guildIconUrl, memberAvatarUrl, privateChannel, SatoriChannelType,
} from './ids.js'
import type { MediaStore } from './media.js'
import {
  DiscordChannelType,
  type DiscordAttachment,
  type DiscordChannel,
  type DiscordEmoji,
  type DiscordGuild,
  type DiscordGuildMember,
  type DiscordGuildMemberAddEvent,
  type DiscordGuildMemberRemoveEvent,
  type DiscordGuildMemberUpdateEvent,
  type DiscordInteraction,
  type DiscordMessage,
  type DiscordMessageDeleteEvent,
  type DiscordReactionEvent,
  type DiscordRole,
  type DiscordStickerItem,
  type DiscordUser,
} from './types.js'

const ADMINISTRATOR_BIT = 1n << 3n

export interface GuildMeta {
  id: string
  name?: string
  icon?: string | null
  ownerId?: string
  roles: Map<string, DiscordRole>
}

export interface DecodeContext {
  selfId: string
  media?: MediaStore
  guilds?: Map<string, GuildMeta>
}

/** An event before the bot stamps it with sn, self_id, platform and login. */
export type EventData = Partial<NeutralEvent> & { type: string }

export function decodeUser(user: DiscordUser): NeutralUser {
  return {
    id: user.id,
    name: user.username,
    nick: displayName(user),
    avatar: avatarUrl(user),
    is_bot: !!user.bot,
  }
}

export function decodeGuild(guild: Pick<DiscordGuild, 'id' | 'name' | 'icon'>): NonNullable<NeutralEvent['guild']> {
  const icon = guildIconUrl(guild)
  return {
    id: guild.id,
    name: guild.name,
    ...icon ? { avatar: icon } : {},
  }
}

export function decodeChannel(channel: DiscordChannel): NonNullable<NeutralEvent['channel']> & { position?: number } {
  const isDm = channel.type === DiscordChannelType.DM || channel.type === DiscordChannelType.GROUP_DM
  const name = channel.name
    || (isDm && channel.recipients?.length ? channel.recipients.map(displayName).join(', ') : undefined)
  return {
    id: isDm ? privateChannel(channel.id) : channel.id,
    type: decodeChannelType(channel.type),
    ...name ? { name } : {},
    ...channel.parent_id ? { parent_id: channel.parent_id } : {},
    ...channel.position !== undefined ? { position: channel.position } : {},
  }
}

export function decodeRole(role: DiscordRole): NeutralResource {
  return {
    id: role.id,
    name: role.name,
    ...role.color !== undefined ? { color: role.color } : {},
    ...role.position !== undefined ? { position: role.position } : {},
    ...role.hoist !== undefined ? { hoist: role.hoist } : {},
    ...role.mentionable !== undefined ? { mentionable: role.mentionable } : {},
  }
}

export function decodeEmoji(emoji: DiscordEmoji): { id: string; name?: string } {
  if (emoji.id) {
    const id = emoji.name ? `${emoji.name}:${emoji.id}` : emoji.id
    return { id, name: emoji.name ?? emoji.id }
  }
  const name = emoji.name ?? ''
  return { id: name, name }
}

function hasAdminBit(permissions?: string): boolean {
  if (!permissions) return false
  try {
    return (BigInt(permissions) & ADMINISTRATOR_BIT) !== 0n
  } catch {
    return false
  }
}

export function decodeMember(
  member: Partial<DiscordGuildMember>,
  user: DiscordUser | undefined,
  guildId: string,
  guilds?: Map<string, GuildMeta>,
): NonNullable<NeutralEvent['member']> {
  const guild = guilds?.get(guildId)
  const decodedUser = user ? decodeUser(user) : undefined
  const roleIds = member.roles ?? []
  const roles: { id: string; name?: string }[] = []
  let isAdmin = hasAdminBit(member.permissions)

  for (const roleId of roleIds) {
    const meta = guild?.roles.get(roleId)
    if (meta && hasAdminBit(meta.permissions)) isAdmin = true
    roles.push(meta ? { id: roleId, name: meta.name } : { id: roleId })
  }

  const isOwner = !!user && !!guild?.ownerId && guild.ownerId === user.id
  if (isOwner && !roles.some(r => (r.name ?? r.id) === 'owner')) {
    roles.push({ id: 'owner', name: 'owner' })
  }
  if ((isOwner || isAdmin) && !roles.some(r => (r.name ?? r.id) === 'admin')) {
    roles.push({ id: 'admin', name: 'admin' })
  }

  const guildAvatar = user ? memberAvatarUrl(guildId, user.id, member) : undefined
  const joinedAt = member.joined_at ? Date.parse(member.joined_at) : NaN

  return {
    ...decodedUser ? { user: decodedUser } : {},
    ...member.nick ? { nick: member.nick } : decodedUser?.nick ? { nick: decodedUser.nick } : {},
    ...guildAvatar ? { avatar: guildAvatar } : {},
    roles,
    ...!Number.isNaN(joinedAt) ? { joined_at: joinedAt } : {},
  }
}

export function placeOf(channelId: string, guildId?: string, guilds?: Map<string, GuildMeta>, channel?: DiscordChannel) {
  if (!guildId) {
    return {
      channel: {
        id: privateChannel(channelId),
        type: SatoriChannelType.DIRECT,
        ...channel?.name ? { name: channel.name } : {},
      },
    }
  }
  const guildMeta = guilds?.get(guildId)
  return {
    channel: channel ? decodeChannel(channel) : { id: channelId, type: SatoriChannelType.TEXT },
    guild: {
      id: guildId,
      ...guildMeta?.name ? { name: guildMeta.name } : {},
      ...guildMeta?.icon ? { avatar: guildIconUrl({ id: guildId, icon: guildMeta.icon }) } : {},
    },
  }
}

// Inline Markdown + Discord mention/channel/emoji matcher. Order matters: longer delimiters first.
const INLINE_TOKEN = new RegExp([
  String.raw`\\([\\*_~` + '`' + String.raw`|])`,
  '``([\\s\\S]+?)``',
  '`([^`\\n]+)`',
  String.raw`<@!?(\d+)>`,
  String.raw`<@&(\d+)>`,
  String.raw`<#(\d+)>`,
  String.raw`<(a)?:([A-Za-z0-9_]+):(\d+)>`,
  String.raw`(@everyone|@here)\b`,
  String.raw`\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)`,
  String.raw`\*\*(.+?)\*\*`,
  String.raw`__(.+?)__`,
  String.raw`~~(.+?)~~`,
  String.raw`\|\|(.+?)\|\|`,
  String.raw`\*(?!\s)(.+?)(?<!\s)\*`,
  String.raw`(?<![\w\\])_(?!\s)(.+?)(?<!\s)_(?!\w)`,
].join('|'), 'gs')

const FENCED_CODE = /```([A-Za-z0-9_+-]*)[ \t]*\r?\n?([\s\S]*?)```/g

interface ParseMeta {
  mentions: Map<string, DiscordUser>
  guildId?: string
  ctx: DecodeContext
}

function appendText(out: h[], text: string) {
  if (!text) return
  const last = out[out.length - 1]
  if (last?.type === 'text') {
    out[out.length - 1] = h.text(String(last.attrs.content ?? '') + text)
  } else {
    out.push(h.text(text))
  }
}

function parseInline(text: string, meta: ParseMeta, depth = 0): h[] {
  if (!text) return []
  if (depth > 8) return [h.text(text)]
  const out: h[] = []
  let last = 0
  for (const match of text.matchAll(INLINE_TOKEN)) {
    const index = match.index ?? 0
    if (index > last) appendText(out, text.slice(last, index))
    last = index + match[0].length

    const [
      ,
      escaped,
      doubleCode,
      inlineCode,
      userMentionId,
      roleMentionId,
      channelMentionId,
      emojiAnimated,
      emojiName,
      emojiId,
      specialMention,
      linkLabel,
      linkHref,
      bold,
      underline,
      strike,
      spoiler,
      italicStar,
      italicUnder,
    ] = match

    if (escaped !== undefined) {
      appendText(out, escaped)
    } else if (doubleCode !== undefined) {
      out.push(h('code', {}, h.text(doubleCode.trim())))
    } else if (inlineCode !== undefined) {
      out.push(h('code', {}, h.text(inlineCode)))
    } else if (userMentionId !== undefined) {
      const mentioned = meta.mentions.get(userMentionId)
      const name = mentioned ? displayName(mentioned) : undefined
      // Bot self-mention carries exact `id: ctx.selfId` so Session.stripped.atSelf triggers properly
      const id = userMentionId === meta.ctx.selfId ? meta.ctx.selfId : userMentionId
      out.push(h('at', name ? { id, name } : { id }))
    } else if (roleMentionId !== undefined) {
      const roleName = meta.guildId ? meta.ctx.guilds?.get(meta.guildId)?.roles.get(roleMentionId)?.name : undefined
      out.push(h('at', roleName ? { role: roleMentionId, name: roleName } : { role: roleMentionId }))
    } else if (channelMentionId !== undefined) {
      out.push(h('sharp', { id: channelMentionId }))
    } else if (emojiId !== undefined && emojiName !== undefined) {
      const ext = emojiAnimated ? 'gif' : 'png'
      out.push(h('img', { src: `https://cdn.discordapp.com/emojis/${emojiId}.${ext}`, title: emojiName }))
    } else if (specialMention !== undefined) {
      out.push(h('at', { type: specialMention === '@everyone' ? 'all' : 'here' }))
    } else if (linkHref !== undefined && linkLabel !== undefined) {
      out.push(h('a', { href: linkHref }, parseInline(linkLabel, meta, depth + 1)))
    } else if (bold !== undefined) {
      out.push(h('b', {}, parseInline(bold, meta, depth + 1)))
    } else if (underline !== undefined) {
      out.push(h('u', {}, parseInline(underline, meta, depth + 1)))
    } else if (strike !== undefined) {
      out.push(h('s', {}, parseInline(strike, meta, depth + 1)))
    } else if (spoiler !== undefined) {
      out.push(h('spl', {}, parseInline(spoiler, meta, depth + 1)))
    } else if (italicStar !== undefined) {
      out.push(h('i', {}, parseInline(italicStar, meta, depth + 1)))
    } else if (italicUnder !== undefined) {
      out.push(h('i', {}, parseInline(italicUnder, meta, depth + 1)))
    }
  }
  if (last < text.length) appendText(out, text.slice(last))
  return out
}

/** Decodes Discord Markdown text, mentions, channels and custom emoji into Satori elements. */
export function decodeText(
  text: string | undefined,
  options: { mentions?: DiscordUser[]; guildId?: string } = {},
  ctx: DecodeContext = { selfId: '' },
): h[] {
  if (!text) return []
  const mentionMap = new Map<string, DiscordUser>()
  for (const user of options.mentions ?? []) mentionMap.set(user.id, user)
  const meta: ParseMeta = { mentions: mentionMap, guildId: options.guildId, ctx }

  const out: h[] = []
  let last = 0
  for (const match of text.matchAll(FENCED_CODE)) {
    const index = match.index ?? 0
    if (index > last) out.push(...parseInline(text.slice(last, index), meta))
    last = index + match[0].length
    const lang = match[1] || ''
    const code = match[2].replace(/\r?\n$/, '')
    out.push(h('pre', lang ? { lang } : {}, h.text(code)))
  }
  if (last < text.length) out.push(...parseInline(text.slice(last), meta))
  return out
}

function classifyAttachment(att: DiscordAttachment): 'img' | 'video' | 'audio' | 'file' {
  const mime = (att.content_type ?? '').toLowerCase()
  if (mime.startsWith('image/')) return 'img'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('audio/')) return 'audio'
  const lower = (att.filename ?? '').toLowerCase()
  if (/\.(png|jpe?g|gif|webp|bmp|avif|svg)$/.test(lower)) return 'img'
  if (/\.(mp4|mov|webm|mkv|avi)$/.test(lower)) return 'video'
  if (/\.(mp3|ogg|oga|opus|wav|flac|m4a|aac)$/.test(lower)) return 'audio'
  return 'file'
}

async function decodeAttachment(att: DiscordAttachment, ctx: DecodeContext): Promise<h> {
  const kind = classifyAttachment(att)
  const localUrl = await ctx.media?.url(att)
  const src = localUrl ?? att.url
  return h(kind, {
    src,
    ...att.filename ? { title: att.filename } : {},
    ...att.content_type ? { mime: att.content_type } : {},
  })
}

function decodeSticker(sticker: DiscordStickerItem): h {
  if (sticker.format_type === 3) return h.text(`[贴纸 ${sticker.name}]`)
  const ext = sticker.format_type === 4 ? 'gif' : 'png'
  return h('img', {
    src: `https://media.discordapp.net/stickers/${sticker.id}.${ext}`,
    title: sticker.name,
  })
}

/**
 * Decodes a Discord message into Satori elements:
 * `<quote>` ALWAYS comes first (required for Session.stripped), followed by parsed text, attachments, and stickers.
 */
export async function decodeElements(message: DiscordMessage, ctx: DecodeContext): Promise<h[]> {
  const elements: h[] = []
  const quoteId = message.message_reference?.message_id ?? message.referenced_message?.id
  if (quoteId) elements.push(h('quote', { id: quoteId }))

  elements.push(...decodeText(message.content, { mentions: message.mentions, guildId: message.guild_id }, ctx))

  for (const att of message.attachments ?? []) {
    elements.push(await decodeAttachment(att, ctx))
  }
  for (const sticker of message.sticker_items ?? []) {
    elements.push(decodeSticker(sticker))
  }
  if (!message.content && !(message.attachments?.length) && !(message.sticker_items?.length) && message.embeds?.length) {
    for (const embed of message.embeds) {
      if (embed.type && embed.type !== 'rich') continue
      if (embed.title && embed.url) {
        elements.push(h('card', {
          title: embed.title,
          url: embed.url,
          ...embed.description ? { desc: embed.description } : {},
          ...embed.image?.url ? { image: embed.image.url } : {},
        }))
      } else {
        const parts = [embed.title, embed.description].filter(Boolean).join('\n')
        if (parts) elements.push(...decodeText(parts, { guildId: message.guild_id }, ctx))
        if (embed.image?.url) elements.push(h('img', { src: embed.image.url }))
      }
    }
  }
  return elements
}

async function decodeQuote(message: DiscordMessage, ctx: DecodeContext): Promise<NeutralResource> {
  const stripped: DiscordMessage = { ...message, message_reference: undefined, referenced_message: undefined }
  const elements = await decodeElements(stripped, { ...ctx, media: undefined })
  const createdAt = Date.parse(message.timestamp)
  return {
    id: message.id,
    content: elements.join(''),
    user: decodeUser(message.author),
    ...!Number.isNaN(createdAt) ? { created_at: createdAt } : {},
  }
}

export async function decodeMessage(message: DiscordMessage, ctx: DecodeContext, elements?: h[]): Promise<NeutralResource> {
  elements ??= await decodeElements(message, ctx)
  const createdAt = Date.parse(message.timestamp)
  const updatedAt = message.edited_timestamp ? Date.parse(message.edited_timestamp) : NaN
  const quote = message.referenced_message ? await decodeQuote(message.referenced_message, ctx) : undefined
  return {
    id: message.id,
    content: elements.join(''),
    created_at: Number.isNaN(createdAt) ? Date.now() : createdAt,
    ...!Number.isNaN(updatedAt) ? { updated_at: updatedAt } : {},
    ...quote ? { quote } : {},
  }
}

export async function decodeMessageEvent(
  message: DiscordMessage,
  type: 'message-created' | 'message-updated',
  ctx: DecodeContext,
): Promise<EventData | undefined> {
  // Discord sends partial MESSAGE_UPDATE payloads (e.g. embed unfurls) without `author`
  if (!message.author) return undefined
  const where = placeOf(message.channel_id, message.guild_id, ctx.guilds)
  const user = decodeUser(message.author)
  const member = message.guild_id
    ? decodeMember(message.member ?? {}, message.author, message.guild_id, ctx.guilds)
    : undefined
  const decoded = await decodeMessage(message, ctx)
  const ts = type === 'message-updated' && message.edited_timestamp
    ? Date.parse(message.edited_timestamp)
    : Date.parse(message.timestamp)
  return {
    type,
    ...where,
    user,
    ...member ? { member } : {},
    message: decoded,
    timestamp: Number.isNaN(ts) ? Date.now() : ts,
  }
}

export function decodeMessageDelete(data: DiscordMessageDeleteEvent, ctx: DecodeContext): EventData {
  return {
    type: 'message-deleted',
    ...placeOf(data.channel_id, data.guild_id, ctx.guilds),
    message: { id: data.id },
    timestamp: Date.now(),
  }
}

export function decodeReactionEvent(
  data: DiscordReactionEvent,
  type: 'reaction-added' | 'reaction-removed',
  ctx: DecodeContext,
): EventData {
  const user = data.member?.user ? decodeUser(data.member.user) : { id: data.user_id }
  const member = data.guild_id && data.member
    ? decodeMember(data.member, data.member.user, data.guild_id, ctx.guilds)
    : undefined
  return {
    type,
    ...placeOf(data.channel_id, data.guild_id, ctx.guilds),
    user,
    ...member ? { member } : {},
    message: { id: data.message_id },
    emoji: decodeEmoji(data.emoji),
    timestamp: Date.now(),
  }
}

export function decodeGuildMemberAdd(data: DiscordGuildMemberAddEvent, ctx: DecodeContext): EventData {
  const user = decodeUser(data.user)
  const guild = ctx.guilds?.get(data.guild_id)
  return {
    type: 'guild-member-added',
    guild: { id: data.guild_id, ...guild?.name ? { name: guild.name } : {} },
    user,
    member: decodeMember(data, data.user, data.guild_id, ctx.guilds),
    timestamp: data.joined_at ? (Date.parse(data.joined_at) || Date.now()) : Date.now(),
  }
}

export function decodeGuildMemberRemove(data: DiscordGuildMemberRemoveEvent, ctx: DecodeContext): EventData {
  const user = decodeUser(data.user)
  const guild = ctx.guilds?.get(data.guild_id)
  return {
    type: 'guild-member-removed',
    guild: { id: data.guild_id, ...guild?.name ? { name: guild.name } : {} },
    user,
    member: { user },
    timestamp: Date.now(),
  }
}

export function decodeGuildMemberUpdate(data: DiscordGuildMemberUpdateEvent, ctx: DecodeContext): EventData {
  const user = decodeUser(data.user)
  const guild = ctx.guilds?.get(data.guild_id)
  return {
    type: 'guild-member-updated',
    guild: { id: data.guild_id, ...guild?.name ? { name: guild.name } : {} },
    user,
    member: decodeMember(
      { roles: data.roles, nick: data.nick, avatar: data.avatar, joined_at: data.joined_at ?? undefined },
      data.user,
      data.guild_id,
      ctx.guilds,
    ),
    timestamp: Date.now(),
  }
}

export function decodeChannelEvent(
  channel: DiscordChannel,
  type: 'channel-added' | 'channel-updated' | 'channel-deleted',
  ctx: DecodeContext,
): EventData {
  const guild = channel.guild_id ? ctx.guilds?.get(channel.guild_id) : undefined
  return {
    type,
    channel: decodeChannel(channel),
    ...channel.guild_id ? { guild: { id: channel.guild_id, ...guild?.name ? { name: guild.name } : {} } } : {},
    timestamp: Date.now(),
  }
}

export function decodeButtonInteraction(interaction: DiscordInteraction, ctx: DecodeContext): EventData {
  const rawUser = interaction.member?.user ?? interaction.user
  const user = rawUser ? decodeUser(rawUser) : undefined
  const channelId = interaction.channel_id ?? interaction.message?.channel_id ?? ''
  const where = placeOf(channelId, interaction.guild_id, ctx.guilds, interaction.channel)
  const member = interaction.guild_id && interaction.member
    ? decodeMember(interaction.member, rawUser, interaction.guild_id, ctx.guilds)
    : undefined
  return {
    type: 'interaction/button',
    ...where,
    ...user ? { user } : {},
    ...member ? { member } : {},
    button: { id: interaction.data?.custom_id ?? '' },
    message: { id: interaction.message?.id ?? interaction.id },
    timestamp: Date.now(),
  }
}

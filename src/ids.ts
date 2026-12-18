import { DiscordChannelType, type DiscordGuild, type DiscordGuildMember, type DiscordUser } from './types.js'

/**
 * Channel ID conventions:
 * - Direct messages (no guild_id): `private:<dm_channel_id>` (satisfies beforeSend isDirect check)
 * - Guild channels & threads: `<channel_id>` (Discord snowflake)
 */
const PRIVATE_PREFIX = 'private:'

export const SatoriChannelType = {
  TEXT: 0,
  DIRECT: 1,
  CATEGORY: 2,
  VOICE: 3,
} as const

export function privateChannel(channelId: string): string {
  return channelId.startsWith(PRIVATE_PREFIX) ? channelId : PRIVATE_PREFIX + channelId
}

export function isPrivateChannel(channelId: string): boolean {
  return channelId.startsWith(PRIVATE_PREFIX)
}

export function parseChannel(channelId: string): string {
  return channelId.startsWith(PRIVATE_PREFIX) ? channelId.slice(PRIVATE_PREFIX.length) : channelId
}

export function decodeChannelType(discordType: number): number {
  switch (discordType) {
    case DiscordChannelType.DM:
    case DiscordChannelType.GROUP_DM:
      return SatoriChannelType.DIRECT
    case DiscordChannelType.GUILD_CATEGORY:
      return SatoriChannelType.CATEGORY
    case DiscordChannelType.GUILD_VOICE:
    case DiscordChannelType.GUILD_STAGE_VOICE:
      return SatoriChannelType.VOICE
    default:
      return SatoriChannelType.TEXT
  }
}

export function encodeChannelType(satoriType?: number): number {
  switch (satoriType) {
    case SatoriChannelType.CATEGORY:
      return DiscordChannelType.GUILD_CATEGORY
    case SatoriChannelType.VOICE:
      return DiscordChannelType.GUILD_VOICE
    default:
      return DiscordChannelType.GUILD_TEXT
  }
}

export function displayName(user: Pick<DiscordUser, 'username' | 'global_name'>): string {
  return user.global_name || user.username
}

export function avatarUrl(user: Pick<DiscordUser, 'id' | 'avatar' | 'discriminator'>): string {
  if (user.avatar) {
    const ext = user.avatar.startsWith('a_') ? 'gif' : 'png'
    return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.${ext}`
  }
  if (user.discriminator && user.discriminator !== '0') {
    const idx = Number(user.discriminator) % 5
    if (Number.isFinite(idx)) return `https://cdn.discordapp.com/embed/avatars/${idx}.png`
  }
  try {
    const idx = Number((BigInt(user.id) >> 22n) % 6n)
    return `https://cdn.discordapp.com/embed/avatars/${idx}.png`
  } catch {
    return 'https://cdn.discordapp.com/embed/avatars/0.png'
  }
}

export function guildIconUrl(guild: Pick<DiscordGuild, 'id' | 'icon'>): string | undefined {
  if (!guild.icon) return undefined
  const ext = guild.icon.startsWith('a_') ? 'gif' : 'png'
  return `https://cdn.discordapp.com/icons/${guild.id}/${guild.icon}.${ext}`
}

export function memberAvatarUrl(guildId: string, userId: string, member: Pick<DiscordGuildMember, 'avatar'>): string | undefined {
  if (!member.avatar) return undefined
  const ext = member.avatar.startsWith('a_') ? 'gif' : 'png'
  return `https://cdn.discordapp.com/guilds/${guildId}/users/${userId}/avatars/${member.avatar}.${ext}`
}

/**
 * Formats a Satori emoji ID for Discord reaction endpoints.
 * Accepts Unicode emoji (`👍`), `name:id`, `a:name:id`, or `<:name:id>` / `<a:name:id>`.
 */
export function formatReactionEmoji(emoji: string): string {
  const trimmed = emoji.trim()
  const bracketed = /^<a?:([^:>]+:\d+)>$/.exec(trimmed)
  if (bracketed) return encodeURIComponent(bracketed[1])
  const animated = /^a:([^:]+:\d+)$/.exec(trimmed)
  if (animated) return encodeURIComponent(animated[1])
  return encodeURIComponent(trimmed)
}

export const GatewayOpcode = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  PRESENCE_UPDATE: 3,
  VOICE_STATE_UPDATE: 4,
  RESUME: 6,
  RECONNECT: 7,
  REQUEST_GUILD_MEMBERS: 8,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const

export const GatewayIntent = {
  GUILDS: 1 << 0,
  GUILD_MEMBERS: 1 << 1,
  GUILD_MODERATION: 1 << 2,
  GUILD_MESSAGES: 1 << 9,
  GUILD_MESSAGE_REACTIONS: 1 << 10,
  DIRECT_MESSAGES: 1 << 12,
  DIRECT_MESSAGE_REACTIONS: 1 << 13,
  MESSAGE_CONTENT: 1 << 15,
} as const

export const ApplicationFlag = {
  GATEWAY_PRESENCE: 1 << 12,
  GATEWAY_PRESENCE_LIMITED: 1 << 13,
  GATEWAY_GUILD_MEMBERS: 1 << 14,
  GATEWAY_GUILD_MEMBERS_LIMITED: 1 << 15,
  GATEWAY_MESSAGE_CONTENT: 1 << 18,
  GATEWAY_MESSAGE_CONTENT_LIMITED: 1 << 19,
} as const

export const DiscordChannelType = {
  GUILD_TEXT: 0,
  DM: 1,
  GUILD_VOICE: 2,
  GROUP_DM: 3,
  GUILD_CATEGORY: 4,
  GUILD_ANNOUNCEMENT: 5,
  ANNOUNCEMENT_THREAD: 10,
  PUBLIC_THREAD: 11,
  PRIVATE_THREAD: 12,
  GUILD_STAGE_VOICE: 13,
  GUILD_DIRECTORY: 14,
  GUILD_FORUM: 15,
  GUILD_MEDIA: 16,
} as const

export const ComponentType = {
  ACTION_ROW: 1,
  BUTTON: 2,
} as const

export const ButtonStyle = {
  PRIMARY: 1,
  SECONDARY: 2,
  SUCCESS: 3,
  DANGER: 4,
  LINK: 5,
} as const

export const InteractionType = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
  MODAL_SUBMIT: 5,
} as const

export const InteractionCallbackType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
} as const

export const ApplicationCommandOptionType = {
  SUB_COMMAND: 1,
  SUB_COMMAND_GROUP: 2,
  STRING: 3,
  INTEGER: 4,
  BOOLEAN: 5,
  USER: 6,
  CHANNEL: 7,
  ROLE: 8,
  MENTIONABLE: 9,
  NUMBER: 10,
  ATTACHMENT: 11,
} as const

export interface DiscordUser {
  id: string
  username: string
  discriminator?: string
  global_name?: string | null
  avatar?: string | null
  bot?: boolean
  system?: boolean
}

export interface DiscordApplication {
  id: string
  name?: string
  flags?: number
}

export interface DiscordRole {
  id: string
  name: string
  color?: number
  hoist?: boolean
  position?: number
  permissions?: string
  managed?: boolean
  mentionable?: boolean
}

export interface DiscordGuild {
  id: string
  name: string
  icon?: string | null
  owner_id?: string
  roles?: DiscordRole[]
  channels?: DiscordChannel[]
  unavailable?: boolean
}

export interface DiscordChannel {
  id: string
  type: number
  guild_id?: string
  position?: number
  name?: string | null
  topic?: string | null
  parent_id?: string | null
  recipients?: DiscordUser[]
}

export interface DiscordGuildMember {
  user?: DiscordUser
  nick?: string | null
  avatar?: string | null
  roles: string[]
  joined_at?: string
  permissions?: string
  communication_disabled_until?: string | null
}

export interface DiscordAttachment {
  id: string
  filename: string
  description?: string
  content_type?: string
  size: number
  url: string
  proxy_url?: string
  height?: number | null
  width?: number | null
}

export interface DiscordEmbed {
  title?: string
  type?: string
  description?: string
  url?: string
  timestamp?: string
  color?: number
  footer?: { text: string; icon_url?: string }
  image?: { url: string }
  thumbnail?: { url: string }
  author?: { name: string; url?: string; icon_url?: string }
  fields?: { name: string; value: string; inline?: boolean }[]
}

export interface DiscordEmoji {
  id?: string | null
  name?: string | null
  animated?: boolean
}

export interface DiscordStickerItem {
  id: string
  name: string
  /** 1 = PNG, 2 = APNG, 3 = LOTTIE, 4 = GIF */
  format_type: number
}

export interface DiscordMessageReference {
  message_id?: string
  channel_id?: string
  guild_id?: string
  fail_if_not_exists?: boolean
}

export interface DiscordButtonComponent {
  type: 2
  style: number
  label?: string
  emoji?: DiscordEmoji
  custom_id?: string
  url?: string
  disabled?: boolean
}

export interface DiscordActionRowComponent {
  type: 1
  components: DiscordButtonComponent[]
}

export interface DiscordMessage {
  id: string
  channel_id: string
  guild_id?: string
  author: DiscordUser
  member?: Partial<DiscordGuildMember>
  content: string
  timestamp: string
  edited_timestamp?: string | null
  mention_everyone?: boolean
  mentions?: DiscordUser[]
  mention_roles?: string[]
  attachments?: DiscordAttachment[]
  embeds?: DiscordEmbed[]
  message_reference?: DiscordMessageReference
  referenced_message?: DiscordMessage | null
  sticker_items?: DiscordStickerItem[]
  components?: DiscordActionRowComponent[]
  type?: number
}

export interface DiscordMessageDeleteEvent {
  id: string
  channel_id: string
  guild_id?: string
}

export interface DiscordReactionEvent {
  user_id: string
  channel_id: string
  message_id: string
  guild_id?: string
  member?: DiscordGuildMember
  emoji: DiscordEmoji
}

export interface DiscordGuildMemberRemoveEvent {
  guild_id: string
  user: DiscordUser
}

export interface DiscordGuildMemberUpdateEvent {
  guild_id: string
  roles: string[]
  user: DiscordUser
  nick?: string | null
  avatar?: string | null
  joined_at?: string | null
}

export interface DiscordGuildMemberAddEvent extends DiscordGuildMember {
  guild_id: string
  user: DiscordUser
}

export interface DiscordInteractionOption {
  name: string
  type: number
  value?: string | number | boolean
  options?: DiscordInteractionOption[]
}

export interface DiscordInteraction {
  id: string
  application_id: string
  type: number
  data?: {
    id?: string
    name?: string
    custom_id?: string
    component_type?: number
    values?: string[]
    options?: DiscordInteractionOption[]
  }
  guild_id?: string
  channel_id?: string
  channel?: DiscordChannel
  member?: DiscordGuildMember
  user?: DiscordUser
  token: string
  version: number
  message?: DiscordMessage
}

export interface GatewayBotResponse {
  url: string
  shards: number
  session_start_limit?: {
    total: number
    remaining: number
    reset_after: number
    max_concurrency: number
  }
}

export interface GatewayReadyData {
  v: number
  user: DiscordUser
  guilds: { id: string; unavailable?: boolean }[]
  session_id: string
  resume_gateway_url: string
  application?: { id: string; flags?: number }
}

export interface GatewayPayload<T = any> {
  op: number
  d: T
  s?: number | null
  t?: string | null
}

export interface DiscordSlashCommandOption {
  type: number
  name: string
  description: string
  required?: boolean
}

export interface DiscordSlashCommand {
  name: string
  description: string
  type?: number
  options?: DiscordSlashCommandOption[]
}

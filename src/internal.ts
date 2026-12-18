import type { DiscordApi, HttpMethod } from './api.js'
import { formatReactionEmoji } from './ids.js'
import type {
  DiscordChannel,
  DiscordGuild,
  DiscordGuildMember,
  DiscordMessage,
  DiscordRole,
  DiscordUser,
} from './types.js'

type Query = Record<string, string | number | boolean | undefined>

export interface DiscordRestInternal {
  request<T = any>(method: HttpMethod, path: string, body?: unknown, query?: Query): Promise<T>
  get<T = any>(path: string, query?: Query): Promise<T>
  post<T = any>(path: string, body?: unknown, query?: Query): Promise<T>
  put<T = any>(path: string, body?: unknown, query?: Query): Promise<T>
  patch<T = any>(path: string, body?: unknown, query?: Query): Promise<T>
  delete<T = any>(path: string, query?: Query): Promise<T>
  getCurrentUser(): Promise<DiscordUser>
  getUser(userId: string): Promise<DiscordUser>
  getChannel(channelId: string): Promise<DiscordChannel>
  modifyChannel(channelId: string, body: Record<string, unknown>): Promise<DiscordChannel>
  deleteChannel(channelId: string): Promise<DiscordChannel>
  createMessage(channelId: string, body: Record<string, unknown> | FormData): Promise<DiscordMessage>
  editMessage(channelId: string, messageId: string, body: Record<string, unknown> | FormData): Promise<DiscordMessage>
  deleteMessage(channelId: string, messageId: string): Promise<void>
  getChannelMessage(channelId: string, messageId: string): Promise<DiscordMessage>
  getChannelMessages(channelId: string, query?: Query): Promise<DiscordMessage[]>
  pinMessage(channelId: string, messageId: string): Promise<void>
  unpinMessage(channelId: string, messageId: string): Promise<void>
  getPinnedMessages(channelId: string): Promise<DiscordMessage[]>
  triggerTypingIndicator(channelId: string): Promise<void>
  startThreadFromMessage(channelId: string, messageId: string, body: Record<string, unknown>): Promise<DiscordChannel>
  startThreadWithoutMessage(channelId: string, body: Record<string, unknown>): Promise<DiscordChannel>
  getGuild(guildId: string): Promise<DiscordGuild>
  getCurrentUserGuilds(query?: Query): Promise<DiscordGuild[]>
  getGuildChannels(guildId: string): Promise<DiscordChannel[]>
  createGuildChannel(guildId: string, body: Record<string, unknown>): Promise<DiscordChannel>
  getGuildMember(guildId: string, userId: string): Promise<DiscordGuildMember>
  listGuildMembers(guildId: string, query?: Query): Promise<DiscordGuildMember[]>
  modifyGuildMember(guildId: string, userId: string, body: Record<string, unknown>): Promise<DiscordGuildMember>
  removeGuildMember(guildId: string, userId: string): Promise<void>
  createGuildBan(guildId: string, userId: string, body?: Record<string, unknown>): Promise<void>
  removeGuildBan(guildId: string, userId: string): Promise<void>
  getGuildRoles(guildId: string): Promise<DiscordRole[]>
  addGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  removeGuildMemberRole(guildId: string, userId: string, roleId: string): Promise<void>
  createDM(body: { recipient_id: string }): Promise<DiscordChannel>
  createReaction(channelId: string, messageId: string, emoji: string): Promise<void>
  deleteOwnReaction(channelId: string, messageId: string, emoji: string): Promise<void>
  deleteUserReaction(channelId: string, messageId: string, emoji: string, userId: string): Promise<void>
  getReactions(channelId: string, messageId: string, emoji: string, query?: Query): Promise<DiscordUser[]>
  createInteractionResponse(interactionId: string, interactionToken: string, body: Record<string, unknown>): Promise<void>
  bulkOverwriteGlobalApplicationCommands(applicationId: string, commands: Record<string, unknown>[]): Promise<unknown[]>
  [name: string]: (...args: any[]) => Promise<any>
}

/**
 * Typed Discord REST helper exposed on `bot.internal`:
 * - Direct calls via `internalOf(bot, 'discord')?.pinMessage(channelId, messageId)` or `.get(path, query)`
 * - Grouped under own-property `rest` so Satori `/v1/internal/rest/<method>` passthrough also works.
 */
export type DiscordInternal = DiscordRestInternal & {
  readonly rest: Readonly<DiscordRestInternal>
}

export function createDiscordInternal(api: DiscordApi): DiscordInternal {
  const rest: DiscordRestInternal = {
    request: (method, path, body, query) => api.request(method, path, body, { query }),
    get: (path, query) => api.get(path, { query }),
    post: (path, body, query) => api.post(path, body, { query }),
    put: (path, body, query) => api.put(path, body, { query }),
    patch: (path, body, query) => api.patch(path, body, { query }),
    delete: (path, query) => api.delete(path, { query }),
    getCurrentUser: () => api.get<DiscordUser>('/users/@me'),
    getUser: userId => api.get<DiscordUser>(`/users/${encodeURIComponent(userId)}`),
    getChannel: channelId => api.get<DiscordChannel>(`/channels/${encodeURIComponent(channelId)}`),
    modifyChannel: (channelId, body) => api.patch<DiscordChannel>(`/channels/${encodeURIComponent(channelId)}`, body),
    deleteChannel: channelId => api.delete<DiscordChannel>(`/channels/${encodeURIComponent(channelId)}`),
    createMessage: (channelId, body) => api.post<DiscordMessage>(`/channels/${encodeURIComponent(channelId)}/messages`, body),
    editMessage: (channelId, messageId, body) =>
      api.patch<DiscordMessage>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`, body),
    deleteMessage: (channelId, messageId) =>
      api.delete<void>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`),
    getChannelMessage: (channelId, messageId) =>
      api.get<DiscordMessage>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}`),
    getChannelMessages: (channelId, query) =>
      api.get<DiscordMessage[]>(`/channels/${encodeURIComponent(channelId)}/messages`, { query }),
    pinMessage: (channelId, messageId) =>
      api.put<void>(`/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`),
    unpinMessage: (channelId, messageId) =>
      api.delete<void>(`/channels/${encodeURIComponent(channelId)}/pins/${encodeURIComponent(messageId)}`),
    getPinnedMessages: channelId =>
      api.get<DiscordMessage[]>(`/channels/${encodeURIComponent(channelId)}/pins`),
    triggerTypingIndicator: channelId =>
      api.post<void>(`/channels/${encodeURIComponent(channelId)}/typing`),
    startThreadFromMessage: (channelId, messageId, body) =>
      api.post<DiscordChannel>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/threads`, body),
    startThreadWithoutMessage: (channelId, body) =>
      api.post<DiscordChannel>(`/channels/${encodeURIComponent(channelId)}/threads`, body),
    getGuild: guildId => api.get<DiscordGuild>(`/guilds/${encodeURIComponent(guildId)}`),
    getCurrentUserGuilds: query => api.get<DiscordGuild[]>('/users/@me/guilds', { query }),
    getGuildChannels: guildId => api.get<DiscordChannel[]>(`/guilds/${encodeURIComponent(guildId)}/channels`),
    createGuildChannel: (guildId, body) => api.post<DiscordChannel>(`/guilds/${encodeURIComponent(guildId)}/channels`, body),
    getGuildMember: (guildId, userId) =>
      api.get<DiscordGuildMember>(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`),
    listGuildMembers: (guildId, query) =>
      api.get<DiscordGuildMember[]>(`/guilds/${encodeURIComponent(guildId)}/members`, { query }),
    modifyGuildMember: (guildId, userId, body) =>
      api.patch<DiscordGuildMember>(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`, body),
    removeGuildMember: (guildId, userId) =>
      api.delete<void>(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}`),
    createGuildBan: (guildId, userId, body) =>
      api.put<void>(`/guilds/${encodeURIComponent(guildId)}/bans/${encodeURIComponent(userId)}`, body ?? {}),
    removeGuildBan: (guildId, userId) =>
      api.delete<void>(`/guilds/${encodeURIComponent(guildId)}/bans/${encodeURIComponent(userId)}`),
    getGuildRoles: guildId => api.get<DiscordRole[]>(`/guilds/${encodeURIComponent(guildId)}/roles`),
    addGuildMemberRole: (guildId, userId, roleId) =>
      api.put<void>(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`),
    removeGuildMemberRole: (guildId, userId, roleId) =>
      api.delete<void>(`/guilds/${encodeURIComponent(guildId)}/members/${encodeURIComponent(userId)}/roles/${encodeURIComponent(roleId)}`),
    createDM: body => api.post<DiscordChannel>('/users/@me/channels', body),
    createReaction: (channelId, messageId, emoji) =>
      api.put<void>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}/@me`),
    deleteOwnReaction: (channelId, messageId, emoji) =>
      api.delete<void>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}/@me`),
    deleteUserReaction: (channelId, messageId, emoji, userId) =>
      api.delete<void>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}/${encodeURIComponent(userId)}`),
    getReactions: (channelId, messageId, emoji, query) =>
      api.get<DiscordUser[]>(`/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(messageId)}/reactions/${formatReactionEmoji(emoji)}`, { query }),
    createInteractionResponse: (interactionId, interactionToken, body) =>
      api.post<void>(`/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`, body, { auth: false }),
    bulkOverwriteGlobalApplicationCommands: (applicationId, commands) =>
      api.put<unknown[]>(`/applications/${encodeURIComponent(applicationId)}/commands`, commands),
  }

  return Object.assign({}, rest, { rest: Object.freeze({ ...rest }) }) as DiscordInternal
}

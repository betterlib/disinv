import type { Attribution } from './attribution'
import type { InviteLike, MemberLike } from './types'

/** Result of comparing a guild with Discord. */
export type GuildSyncResult = {
  /**
   * - `ready`: joins can be attributed.
   * - `permissions`: Manage Guild is missing. Retried on every resync and join.
   * - `failed`: the request failed, see the `error` event.
   * - `disabled`: the guild is turned off in the options.
   */
  readonly status: 'ready' | 'permissions' | 'failed' | 'disabled'
  /** Number of invites known afterwards. */
  readonly invites: number
}

/** Arguments of every event, by event name. */
export type TrackerEventMap<Member extends MemberLike = MemberLike, Tracker = unknown> = {
  /** A member joined and was attributed. Fires after the join was recorded. */
  guildMemberAdd: [member: Member, invite: Attribution]
  /** A member left. `invite` is `null` when the join was not recorded. */
  guildMemberRemove: [member: Member, invite: Attribution | null]
  /** Relayed from discord.js after the invite cache was updated. */
  inviteCreate: [invite: InviteLike]
  /** Relayed from discord.js after the invite cache was updated. */
  inviteDelete: [invite: InviteLike]
  /** The first sync of all guilds has finished. */
  clientReady: [tracker: Tracker]
  guildSync: [guildId: string, result: GuildSyncResult]
  /**
   * The total of an inviter reached one of the `milestones` in the options. Fires once per
   * inviter and milestone, also over restarts, until the statistics of the inviter are reset.
   */
  milestone: [guildId: string, userId: string, milestone: number]
  /** Something failed in the background. Without a listener it becomes a process warning. */
  error: [error: unknown]
}

/**
 * Event names of `InviteTracker`. The strings work as well.
 *
 * @example
 * tracker.on(InviteEvents.GuildMemberAdd, (member, invite) => {})
 * tracker.on('guildMemberAdd', (member, invite) => {})
 */
export const InviteEvents = {
  GuildMemberAdd: 'guildMemberAdd',
  GuildMemberRemove: 'guildMemberRemove',
  InviteCreate: 'inviteCreate',
  InviteDelete: 'inviteDelete',
  ClientReady: 'clientReady',
  GuildSync: 'guildSync',
  Milestone: 'milestone',
  Error: 'error',
} as const satisfies Record<string, keyof TrackerEventMap>

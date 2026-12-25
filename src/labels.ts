import type { InviteEventRecord } from './records'

export type InviteLabel = { readonly code: string; readonly label: string }

/** The current campaign label of every labeled invite code. */
export const deriveLabels = (records: Iterable<InviteEventRecord>) => {
  const labels = new Map<string, string>()
  for (const record of records) {
    if (record.type !== 'label') continue
    if (record.label === null) labels.delete(record.inviteCode)
    else labels.set(record.inviteCode, record.label)
  }
  return labels
}

/**
 * A kind of website application whose review threads can be backfilled: the review
 * link its starter message embeds, and the website type its discussion is linked to.
 */
export type BackfillSubject = {
  discussableType: 'builder_rank_application' | 'staff_application';
  label: string;
  urlPattern: RegExp;
};

export const BUILDER_RANK_APPLICATIONS: BackfillSubject = {
  discussableType: 'builder_rank_application',
  label: 'builder rank application',
  urlPattern: /\/review\/builder-ranks\/([1-9]\d*)(?:[/?#]|$)/,
};

export const STAFF_APPLICATIONS: BackfillSubject = {
  discussableType: 'staff_application',
  label: 'staff application',
  urlPattern: /\/review\/staff-applications\/([1-9]\d*)(?:[/?#]|$)/,
};

export type StarterMatch =
  | { kind: 'matched'; applicationId: number }
  | { kind: 'unmatched'; reason: string }
  | { kind: 'ambiguous'; applicationIds: number[] };

export function matchStarterMessage(
  embedUrls: ReadonlyArray<string | null | undefined> | null,
  subject: BackfillSubject,
): StarterMatch {
  if (embedUrls === null)
    return { kind: 'unmatched', reason: 'starter message not found' };

  const applicationIds = new Set<number>();
  for (const url of embedUrls) {
    const match = url ? subject.urlPattern.exec(url) : null;
    if (match?.[1]) applicationIds.add(Number(match[1]));
  }

  if (applicationIds.size === 0)
    return {
      kind: 'unmatched',
      reason: `no ${subject.label} link in starter message`,
    };
  if (applicationIds.size > 1)
    return {
      kind: 'ambiguous',
      applicationIds: [...applicationIds].sort((a, b) => a - b),
    };
  return { kind: 'matched', applicationId: [...applicationIds][0]! };
}

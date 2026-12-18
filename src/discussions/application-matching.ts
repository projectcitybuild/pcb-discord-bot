const BUILDER_RANK_URL_PATTERN =
  /\/review\/builder-ranks\/([1-9]\d*)(?:[/?#]|$)/;

export type StarterMatch =
  | { kind: 'matched'; applicationId: number }
  | { kind: 'unmatched'; reason: string }
  | { kind: 'ambiguous'; applicationIds: number[] };

export function matchStarterMessage(
  embedUrls: ReadonlyArray<string | null | undefined> | null,
): StarterMatch {
  if (embedUrls === null)
    return { kind: 'unmatched', reason: 'starter message not found' };

  const applicationIds = new Set<number>();
  for (const url of embedUrls) {
    const match = url ? BUILDER_RANK_URL_PATTERN.exec(url) : null;
    if (match?.[1]) applicationIds.add(Number(match[1]));
  }

  if (applicationIds.size === 0)
    return {
      kind: 'unmatched',
      reason: 'no builder rank application link in starter message',
    };
  if (applicationIds.size > 1)
    return {
      kind: 'ambiguous',
      applicationIds: [...applicationIds].sort((a, b) => a - b),
    };
  return { kind: 'matched', applicationId: [...applicationIds][0]! };
}

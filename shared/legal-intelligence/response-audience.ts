/**
 * Response audience for the legal assistant. Pure: no I/O.
 *
 * - "parent" is always available to the case owner.
 * - "professional" is available only to a verified matter reviewer (navigator_matter_members role REVIEWER),
 *   the same check the Lawyer Case Brief uses. The caller must supply isMatterReviewer from that lookup.
 */
export const ResponseAudience = { PARENT: 'parent', PROFESSIONAL: 'professional' } as const;
export type ResponseAudience = (typeof ResponseAudience)[keyof typeof ResponseAudience];

export type AudienceDecision =
  | { ok: true; audience: ResponseAudience }
  | { ok: false; reason: 'UNKNOWN_AUDIENCE' | 'PROFESSIONAL_MODE_REQUIRES_REVIEWER' };

export function resolveResponseAudience(requested: unknown, isMatterReviewer: boolean): AudienceDecision {
  if (requested === undefined || requested === null || requested === ResponseAudience.PARENT) {
    return { ok: true, audience: ResponseAudience.PARENT };
  }
  if (requested !== ResponseAudience.PROFESSIONAL) return { ok: false, reason: 'UNKNOWN_AUDIENCE' };
  if (isMatterReviewer !== true) return { ok: false, reason: 'PROFESSIONAL_MODE_REQUIRES_REVIEWER' };
  return { ok: true, audience: ResponseAudience.PROFESSIONAL };
}

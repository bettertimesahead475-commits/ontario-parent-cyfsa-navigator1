/**
 * Provider-independent port for an optional audiovisual (talking avatar) interface. Off by default.
 *
 * It stays off until the owner has confirmed the provider's terms allow sensitive family-law and child-related data
 * (NAVIGATOR_AVATAR_TERMS_APPROVED) and a provider is configured. Even when on:
 * - the camera is never opened by default and needs explicit consent for each session;
 * - the parent is told they are speaking with an AI;
 * - no facial, voice or emotion analysis may be used to judge credibility, mood or mental state.
 */
export interface AvatarSession {
  readonly id: string;
  /** Speak a finished answer; the provider renders the face and voice. */
  speak(text: string, signal?: AbortSignal): Promise<void>;
  interrupt(): Promise<void>;
  end(): Promise<void>;
}

export interface AvatarProvider {
  readonly id: string;
  /** Video of the avatar only; the parent's camera is opt-in and separate. */
  start(input: { userId: string; cameraConsent: boolean; signal?: AbortSignal }): Promise<AvatarSession>;
}

export interface AvatarEnv {
  NAVIGATOR_AVATAR_PROVIDER?: string;
  NAVIGATOR_AVATAR_TERMS_APPROVED?: string;
}

export type AvatarAvailability =
  | { available: true; provider: string }
  | { available: false; reason: 'not_configured' | 'provider_terms_unverified' };

export const AVATAR_DISCLOSURE = 'You are talking with an AI assistant shown as an animated character. It is not a person and does not analyse your face or voice.';

export function avatarAvailability(env: AvatarEnv): AvatarAvailability {
  const provider = env.NAVIGATOR_AVATAR_PROVIDER?.trim();
  if (!provider) return { available: false, reason: 'not_configured' };
  if (env.NAVIGATOR_AVATAR_TERMS_APPROVED !== 'true') return { available: false, reason: 'provider_terms_unverified' };
  return { available: true, provider };
}

/** Camera access is a separate decision from starting the avatar, and defaults to no. */
export function cameraAllowed(consent: { granted: boolean; grantedAt: string | null } | null): boolean {
  return Boolean(consent?.granted && consent.grantedAt);
}

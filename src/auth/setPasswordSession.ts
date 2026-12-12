/**
 * Auth-layer seam for the set-password deep-link flow (app/set-password.tsx).
 * Screens never import the Supabase client (CLAUDE.md hard rule); these
 * calls are auth operations with no offline path, so they live in src/auth
 * with the rest of the client's auth surface.
 */
import {
  isAuthApiError,
  isAuthRetryableFetchError,
  isAuthSessionMissingError,
  type Session,
} from '@supabase/supabase-js';

import { authRequest, supabase } from '../supabase/client';
import type { AuthLinkType } from './authLink';
import { readSessionId } from './linkAccount';

/** An account as the server named it. `email` is raw: make it displayable first. */
export interface Account {
  readonly userId: string;
  readonly email: string | null;
}

/** A session the server issued as one piece, so the tokens and the account match. */
export interface CheckedLink {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly linkType: AuthLinkType;
  readonly account: Account;
}

/** Signed in to `account`. */
interface Applied {
  readonly kind: 'applied';
  readonly account: Account;
}

export type CheckLinkResult =
  /** Not applied yet: pass it to applyCheckedLink. */
  | { readonly kind: 'checked'; readonly link: CheckedLink }
  /** It already was the session on this device. */
  | Applied
  /** The server refused the link: expired or already used. */
  | { readonly kind: 'invalid' }
  /** Offline, or the server couldn't answer. Nothing applied; worth retrying. */
  | { readonly kind: 'unavailable' };

/** What only the caller knows, asked at the last moment before signing in. */
export interface ApplyGuard {
  /** Signing in to this account would delete unsent work of another one. */
  readonly isWorkAtRisk: boolean;
  /** False once the user has left, or has opened a newer link. */
  isWanted(): boolean;
  /** True once the user has left, whatever they have opened since. */
  isAbandoned(): boolean;
}

export type ApplyLinkResult =
  | Exclude<CheckLinkResult, { kind: 'checked' }>
  /** Nobody is signed in, but `isWorkAtRisk`. Nothing applied. */
  | { readonly kind: 'blocked' }
  /** No longer wanted. Nothing applied. */
  | { readonly kind: 'dropped' }
  /**
   * Someone else is signed in. Nothing applied: the caller must get an explicit
   * choice, sign out, then come back to applyCheckedLink. That looks again, so a
   * sign-out that didn't take lands here a second time.
   */
  | {
      readonly kind: 'otherAccount';
      readonly currentUserId: string;
      readonly currentEmail: string | null;
    };

function accountOf(user: Session['user']): Account {
  return { userId: user.id, email: user.email ?? null };
}

/**
 * The stored session from the client itself, not from AuthProvider's state:
 * `getSession` waits for the stored session to load, so a link that cold-starts
 * the app can't slip in before it. Undefined when it can't be determined.
 */
async function currentSession(): Promise<Session | null | undefined> {
  // Two reads: reading a session whose refresh was refused for good reports an
  // error but also clears it, so the second read is a clean "nobody". Offline,
  // the session stays stored, and a second read would only repeat a long wait.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const { data, error } = await supabase.auth.getSession();
      if (data.session) return data.session;
      if (!error) return null;
      if (isAuthRetryableFetchError(error)) return undefined;
    } catch {
      // Device storage unreadable: same answer as an error.
    }
  }
  return undefined;
}

/** How long a link waits for a sign-out before the user gets to try again. */
export const SIGN_OUT_WAIT_MS = 15_000;

/** Rejects when `promise` takes longer than `ms`; the work itself goes on. */
export async function within(ms: number, promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  try {
    await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sign-outs and link sign-ins under way. auth-js ends a sign-out by removing
 * whatever session is stored BY THEN, so no link may be signed in before it's done.
 */
const authChanges = new Set<Promise<unknown>>();

export function trackAuthChange<T>(change: Promise<T>): Promise<T> {
  const forget = () => void authChanges.delete(change);
  authChanges.add(change);
  change.then(forget, forget);
  return change;
}

async function authChangesDone(): Promise<void> {
  while (authChanges.size > 0) await Promise.allSettled(authChanges);
}

/** Only a clear "no" from the server means the link is dead. */
function failureKind(status: number): 'invalid' | 'unavailable' {
  return status >= 400 && status < 500 && status !== 429 ? 'invalid' : 'unavailable';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** The session in a token answer, or null when it isn't a complete one. */
function readSession(body: unknown, linkType: AuthLinkType): CheckedLink | null {
  if (!isRecord(body) || !isRecord(body.user)) return null;
  const { access_token: accessToken, refresh_token: refreshToken } = body;
  const { id: userId, email } = body.user;
  if (
    typeof accessToken !== 'string' ||
    typeof refreshToken !== 'string' ||
    typeof userId !== 'string'
  )
    return null;
  return {
    accessToken,
    refreshToken,
    linkType,
    account: { userId, email: typeof email === 'string' ? email : null },
  };
}

/**
 * Find out whose a link is, without signing in. Anyone can send a link holding
 * their OWN tokens, and whatever the user entered next would land in the sender's
 * account, so every link goes through here and then applyCheckedLink.
 *
 * Nothing in the link says reliably whose it is. Its two tokens can belong to
 * different accounts, and `setSession` would sign in the first and become the
 * second at its next refresh. So the refresh token is exchanged first, outside the
 * app's session; the answer names its owner and is a matching pair.
 */
export async function checkLink(
  accessToken: string,
  refreshToken: string,
  linkType: AuthLinkType,
): Promise<CheckLinkResult> {
  const current = await currentSession();
  if (current === undefined) return { kind: 'unavailable' };
  // This link is already the session on this device (a page reload, the same link
  // opened again). Exchanging its old refresh token now can make the server end
  // the live session. The id in the link is unverified, but forging it only leads
  // to the form for the account that is already signed in.
  const sessionId = readSessionId(accessToken);
  if (current && sessionId && sessionId === readSessionId(current.access_token)) {
    return { kind: 'applied', account: accountOf(current.user) };
  }

  const { status, body } = await authRequest('POST', 'token?grant_type=refresh_token', {
    refresh_token: refreshToken,
  });
  const link = status === 200 ? readSession(body, linkType) : null;
  return link ? { kind: 'checked', link } : { kind: failureKind(status) };
}

/**
 * Make a checked link the device session, unless someone else is signed in or
 * `guard` says otherwise.
 */
export async function applyCheckedLink(
  link: CheckedLink,
  guard: ApplyGuard,
): Promise<ApplyLinkResult> {
  try {
    await within(SIGN_OUT_WAIT_MS, authChangesDone());
  } catch {
    return { kind: 'unavailable' };
  }
  return trackAuthChange(applyNow(link, guard));
}

async function applyNow(link: CheckedLink, guard: ApplyGuard): Promise<ApplyLinkResult> {
  const current = await currentSession();
  if (current === undefined) return { kind: 'unavailable' };
  if (current && current.user.id !== link.account.userId) {
    const { id, email } = current.user;
    return { kind: 'otherAccount', currentUserId: id, currentEmail: email ?? null };
  }
  if (!current && guard.isWorkAtRisk) return { kind: 'blocked' };
  if (!guard.isWanted()) return { kind: 'dropped' };

  let kind: 'invalid' | 'unavailable' = 'unavailable';
  try {
    // ponytail: setSession asks the server for the user before it stores anything,
    // so a sign-in that completes during that one request, in this app or in another
    // browser tab, is overwritten. Needs one lock around every sign-in, shared
    // across tabs, if that ever matters.
    const { data, error } = await supabase.auth.setSession({
      access_token: link.accessToken,
      refresh_token: link.refreshToken,
    });
    if (!error && data.user) {
      // The user left while that was under way, with nobody signed in: undo it, or
      // they would find themselves in an account that has no password yet. Only this
      // very session: they may have signed in to the account themselves since.
      if (!current && guard.isAbandoned()) {
        const stored = await currentSession();
        if (stored && stored.access_token === data.session?.access_token)
          await supabase.auth.signOut({ scope: 'local' });
        return { kind: 'dropped' };
      }
      return { kind: 'applied', account: accountOf(data.user) };
    }
    if (error)
      kind = isAuthSessionMissingError(error)
        ? 'invalid'
        : failureKind(isAuthApiError(error) ? error.status : 0);
  } catch {
    // Device storage failed: worth another try.
  }
  return { kind };
}

/**
 * Outcome of setting the password. Deliberately discriminated rather than a
 * boolean: under invite-style registration this is the only place an app user
 * gets a credential, and "your one-shot link expired" and "you're offline"
 * need OPPOSITE next steps (reset from sign-in vs. retry). Collapsing them
 * sent expired-token users into a retry loop that could never succeed.
 */
export type UpdatePasswordResult =
  | { readonly kind: 'ok' }
  /** The session is gone — the link was already used or has expired. */
  | { readonly kind: 'expired' }
  /** Someone else is signed in by now. Nothing was saved. */
  | { readonly kind: 'otherAccount' }
  /** The server refused this password (policy). `message` is safe to show. */
  | { readonly kind: 'rejected'; readonly message: string }
  /** Offline or transport failure — retrying is meaningful. */
  | { readonly kind: 'failed' };

const REFUSED_PASSWORD = "That password can't be used. Try a different one.";

/**
 * Set the password of `userId`, the account the form shows, and no other: the
 * session can change underneath the form (on web, from another tab). So the
 * request carries the very token that was checked, rather than going through
 * `updateUser`, which reads the stored session again. Reading it here also does
 * any refresh that is due before the comparison. Nothing the app keeps about the
 * user changes with the password, so no auth event needs to follow.
 */
export async function updateAuthPassword(
  password: string,
  userId: string,
): Promise<UpdatePasswordResult> {
  const current = await currentSession();
  if (current === undefined) return { kind: 'failed' };
  if (current === null) return { kind: 'expired' };
  if (current.user.id !== userId) return { kind: 'otherAccount' };
  const { status, body } = await authRequest('PUT', 'user', { password }, current.access_token);
  if (status >= 200 && status < 300) return { kind: 'ok' };
  // GoTrue uses 401/403 for a dead session and 422 for a rejected password.
  if (status === 401 || status === 403) return { kind: 'expired' };
  if (status === 422) {
    const reply = isRecord(body) ? body : {};
    const message = reply.message ?? reply.msg;
    return { kind: 'rejected', message: typeof message === 'string' ? message : REFUSED_PASSWORD };
  }
  return { kind: 'failed' };
}

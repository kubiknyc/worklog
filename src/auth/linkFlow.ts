/**
 * Where an email link (invite, confirmation, reset) has got to, from the moment
 * app/set-password.tsx sees it until a password is saved or the user backs out.
 *
 * Kept in module scope, not in the screen, because the screen does not last: on
 * native RepositoryProvider rebuilds on every change of user, sign-out included,
 * and its hydration gate unmounts the whole Stack. The Stack comes back at
 * app/index.tsx, which returns here while a link is open. Held by the screen, the
 * checked link and the outcome of a switch would be lost with it, and an invited
 * user would land in the app without ever choosing a password.
 *
 * In memory only: it holds live tokens, so it is never stored or put in a URL.
 */
import { useSyncExternalStore } from 'react';

import { readFreshPendingCount, syncStatusHub } from '../sync/statusHub';
import {
  LINK_PROBLEM_MESSAGE,
  parseAuthLink,
  type AuthLinkResult,
  type AuthLinkType,
} from './authLink';
import {
  applyAuthTokens,
  applyCheckedLink,
  type Account,
  type ApplyAuthTokensResult,
  type CheckedLink,
} from './setPasswordSession';

/**
 * Why switching accounts didn't work. `signedOut` is the offline case: the
 * sign-out shows on this device, but nothing else can happen without a
 * connection, including getting back in.
 */
export type SwitchError = 'signedOut' | 'failed';

export type LinkPhase =
  | { readonly kind: 'idle' }
  | { readonly kind: 'checking' }
  /** Couldn't check the link (offline, usually). Nothing applied; can be retried. */
  | { readonly kind: 'unchecked'; readonly isBusy: boolean }
  /**
   * The link is for someone else and this device holds work that hasn't reached
   * the server. Switching would wipe it, so it isn't offered (spec A5).
   */
  | { readonly kind: 'blocked'; readonly link: CheckedLink; readonly isBusy: boolean }
  /** The link is for someone else. Nothing happens until the user chooses. */
  | {
      readonly kind: 'otherAccount';
      readonly link: CheckedLink;
      readonly currentEmail: string | null;
      readonly isBusy: boolean;
      readonly error: SwitchError | null;
    }
  /** Signed in to `account`, which has no password yet (or wants a new one). */
  | { readonly kind: 'ready'; readonly linkType: AuthLinkType; readonly account: Account }
  | { readonly kind: 'invalid'; readonly message: string };

type SessionLink = Extract<AuthLinkResult, { kind: 'session' }>;

const IDLE: LinkPhase = { kind: 'idle' };
const INVALID: LinkPhase = { kind: 'invalid', message: LINK_PROBLEM_MESSAGE };

let phase: LinkPhase = IDLE;
/** The link `phase` is about. A newer one replaces it, even mid-check. */
let latest: SessionLink | null = null;
/** The last link handed in, acted on or not: a rebuilt screen hands it in again. */
let seenToken: string | null = null;
/** One check or switch at a time. */
let isWorking = false;
const listeners = new Set<() => void>();

function publish(next: LinkPhase): void {
  phase = next;
  listeners.forEach((fn) => fn());
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getLinkPhase(): LinkPhase {
  return phase;
}

export function useLinkPhase(): LinkPhase {
  return useSyncExternalStore(subscribe, getLinkPhase, getLinkPhase);
}

/**
 * Whether switching accounts could destroy work. An unreadable count is a yes:
 * the hub reads 0 before it has really counted. Failed ("parked") changes count
 * too, since the switch deletes them as well.
 */
export async function hasUnsyncedWork(): Promise<boolean> {
  const pending = await readFreshPendingCount(syncStatusHub);
  return pending === null || pending + syncStatusHub.getState().parked > 0;
}

async function phaseFor(
  result: Exclude<ApplyAuthTokensResult, { kind: 'applied' }>,
): Promise<LinkPhase> {
  if (result.kind === 'invalid') return INVALID;
  if (result.kind === 'unavailable') return { kind: 'unchecked', isBusy: false };
  const { link, currentEmail } = result;
  if (await hasUnsyncedWork()) return { kind: 'blocked', link, isBusy: false };
  return { kind: 'otherAccount', link, currentEmail, isBusy: false, error: null };
}

const exchange = (link: SessionLink) =>
  applyAuthTokens(link.accessToken, link.refreshToken, link.linkType);

/** Run `step` for the latest link, then again for any that arrived meanwhile. */
async function work(step: (link: SessionLink) => Promise<ApplyAuthTokensResult>): Promise<void> {
  if (isWorking) return;
  isWorking = true;
  try {
    let next = step;
    while (latest) {
      const link = latest;
      const result = await next(link);
      if (result.kind === 'applied') {
        // Even if a newer link has arrived, or the user has left the screen:
        // this one is the session now, and it needs its password.
        publish({ kind: 'ready', linkType: link.linkType, account: result.account });
        return;
      }
      const outcome = await phaseFor(result);
      if (latest === link) {
        publish(outcome);
        return;
      }
      next = exchange;
    }
  } finally {
    isWorking = false;
  }
}

/** Hand in whatever URL the screen has. Safe to call again with the same one. */
export function openLink(url: string | null): void {
  const parsed = parseAuthLink(url);
  if (parsed.kind === 'none') return;
  if (parsed.kind === 'session') {
    if (parsed.refreshToken === seenToken) return;
    seenToken = parsed.refreshToken;
  }
  // A link must not push aside one that is already signed in, or slip into a
  // switch: the user agreed to a different account, and once signed out nothing
  // would stop this one being applied.
  if (phase.kind === 'ready' || (phase.kind === 'otherAccount' && phase.isBusy)) return;
  if (parsed.kind === 'error') {
    latest = null;
    publish({ kind: 'invalid', message: parsed.message });
    return;
  }
  latest = parsed;
  publish({ kind: 'checking' });
  void work(exchange);
}

/** Look again: after a dropped connection, or once the unsynced work has gone. */
export async function retryLink(): Promise<void> {
  if (isWorking) return;
  if (phase.kind === 'unchecked') {
    publish({ ...phase, isBusy: true });
    await work(exchange);
  } else if (phase.kind === 'blocked') {
    const { link } = phase;
    publish({ ...phase, isBusy: true });
    // Already exchanged, so it isn't spent a second time.
    await work(() => applyCheckedLink(link));
  }
}

/**
 * The user chose to sign out and use the link. The work is counted again first:
 * the prompt may have been open for a while, or shown before the count was real.
 */
export async function switchAccount(signOut: () => Promise<void>): Promise<void> {
  if (isWorking || phase.kind !== 'otherAccount') return;
  const prompt = { ...phase, isBusy: false };
  const { link } = prompt;
  isWorking = true;
  publish({ ...prompt, isBusy: true, error: null });
  try {
    if (await hasUnsyncedWork()) {
      publish({ kind: 'blocked', link, isBusy: false });
      return;
    }
    await signOut();
    const result = await applyCheckedLink(link);
    if (result.kind === 'applied') {
      publish({ kind: 'ready', linkType: link.linkType, account: result.account });
    } else if (result.kind === 'invalid') {
      publish(INVALID);
    } else {
      // Offline: AuthProvider has already signed the user out on screen, even
      // where the old session is still stored.
      publish({ ...prompt, error: 'signedOut' });
    }
  } catch {
    publish({ ...prompt, error: 'failed' });
  } finally {
    isWorking = false;
  }
}

/** The link turned out to be no use after all. A fresh one can still be opened. */
export function rejectLink(message: string): void {
  publish({ kind: 'invalid', message });
}

/** Done with this link, or the user backed out. Forgets its tokens. */
export function clearLink(): void {
  latest = null;
  seenToken = null;
  publish(IDLE);
}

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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useSyncExternalStore } from 'react';

import { syncStatusHub } from '../sync/statusHub';
import {
  LINK_PROBLEM_MESSAGE,
  parseAuthLink,
  type AuthLinkResult,
  type AuthLinkType,
} from './authLink';
import { readSessionId } from './linkAccount';
import {
  applyCheckedLink,
  checkLink,
  type Account,
  type ApplyGuard,
  type CheckedLink,
} from './setPasswordSession';

/** How long a switch waits for the sign-out before it lets the user try again. */
const SIGN_OUT_WAIT_MS = 15_000;

/** Device storage: session ids (never tokens) of links whose password was saved. */
const FINISHED_LINKS_KEY = 'finishedLinks';
const MAX_FINISHED_LINKS = 10;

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
   * the server. Signing in would wipe it, so it isn't offered (spec A5).
   */
  | {
      readonly kind: 'blocked';
      readonly link: CheckedLink;
      /** Null when nobody is signed in: the work is from whoever was here before. */
      readonly currentUserId: string | null;
      readonly isBusy: boolean;
    }
  /** The link is for someone else. Nothing happens until the user chooses. */
  | {
      readonly kind: 'otherAccount';
      readonly link: CheckedLink;
      readonly currentUserId: string;
      readonly currentEmail: string | null;
      readonly isBusy: boolean;
      readonly error: SwitchError | null;
    }
  /** Signed in to `account`, which has no password yet (or wants a new one). */
  | {
      readonly kind: 'ready';
      readonly linkType: AuthLinkType;
      readonly account: Account;
      readonly sessionId: string | null;
    }
  /** Its password was saved earlier. Nothing left to do but enter the app. */
  | { readonly kind: 'finished' }
  | { readonly kind: 'invalid'; readonly message: string };

type SessionLink = Extract<AuthLinkResult, { kind: 'session' }>;

const IDLE: LinkPhase = { kind: 'idle' };
const INVALID: LinkPhase = { kind: 'invalid', message: LINK_PROBLEM_MESSAGE };
const UNCHECKED: LinkPhase = { kind: 'unchecked', isBusy: false };

let phase: LinkPhase = IDLE;
/** The link `phase` is about. A newer one replaces it, even mid-check. */
let latest: SessionLink | null = null;
/** The last link handed in, acted on or not: a rebuilt screen hands it in again. */
let seenToken: string | null = null;
/** The check or switch under way. One at a time; leaving disowns it. */
let running: object | null = null;
/** The user AuthProvider last showed. */
let shownUserId: string | null = null;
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
 * Whether this device holds unsent work, other than `exceptUserId`'s, that would
 * be deleted when someone else signs in. Not being able to tell is a yes.
 */
export async function hasUnsentWork(exceptUserId?: string): Promise<boolean> {
  const work = await syncStatusHub.readUnsent();
  return work === null || (work.count > 0 && work.ownerUserId !== exceptUserId);
}

/** Unreadable storage only costs the user a second look at the form. */
async function finishedLinks(): Promise<readonly string[]> {
  try {
    const ids: unknown = JSON.parse((await AsyncStorage.getItem(FINISHED_LINKS_KEY)) ?? '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

/**
 * Android hands an app the link that first opened it again after ending the
 * process. Without this, one that has been used would bring its form back.
 */
export async function rememberFinishedLink(sessionId: string | null): Promise<void> {
  if (!sessionId) return;
  const ids = [sessionId, ...(await finishedLinks())].slice(0, MAX_FINISHED_LINKS);
  await AsyncStorage.setItem(FINISHED_LINKS_KEY, JSON.stringify(ids)).catch(() => {});
}

type Guard = Omit<ApplyGuard, 'isWorkAtRisk'>;

function readyFor(linkType: AuthLinkType, account: Account, accessToken: string): LinkPhase {
  return { kind: 'ready', linkType, account, sessionId: readSessionId(accessToken) };
}

/** The phase a checked link leads to, or null when it is no longer wanted. */
async function apply(link: CheckedLink, guard: Guard): Promise<LinkPhase | null> {
  const isWorkAtRisk = await hasUnsentWork(link.account.userId);
  const result = await applyCheckedLink(link, { ...guard, isWorkAtRisk });
  switch (result.kind) {
    case 'applied':
      return readyFor(link.linkType, result.account, link.accessToken);
    case 'otherAccount': {
      const { currentUserId, currentEmail } = result;
      return isWorkAtRisk
        ? { kind: 'blocked', link, currentUserId, isBusy: false }
        : { kind: 'otherAccount', link, currentUserId, currentEmail, isBusy: false, error: null };
    }
    case 'blocked':
      return { kind: 'blocked', link, currentUserId: null, isBusy: false };
    case 'invalid':
      return INVALID;
    case 'unavailable':
      return UNCHECKED;
    case 'dropped':
      return null;
  }
}

async function open(link: SessionLink, guard: Guard): Promise<LinkPhase | null> {
  const sessionId = readSessionId(link.accessToken);
  if (sessionId && (await finishedLinks()).includes(sessionId)) return { kind: 'finished' };
  const result = await checkLink(link.accessToken, link.refreshToken, link.linkType);
  if (result.kind === 'checked') return apply(result.link, guard);
  if (result.kind === 'applied') return readyFor(link.linkType, result.account, link.accessToken);
  return result.kind === 'invalid' ? INVALID : UNCHECKED;
}

/** True once the user has left `me` behind and nothing else has been opened. */
const isAbandoned = (me: object) => running !== me && phase.kind === 'idle';

/** Run `step` for the latest link, then again for any that arrived meanwhile. */
async function work(step: typeof open): Promise<void> {
  if (running) return;
  const me = (running = {});
  try {
    let next = step;
    while (latest) {
      const link = latest;
      const outcome = await next(link, {
        isWanted: () => running === me && latest === link,
        isAbandoned: () => isAbandoned(me),
      });
      if (running !== me) return;
      // Ready even if a newer link has arrived: this one is the session now, and it
      // needs its password.
      if (outcome && (outcome.kind === 'ready' || latest === link)) {
        publish(outcome);
        return;
      }
      next = open;
    }
  } finally {
    if (running === me) running = null;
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
    // Anyone can make one of these, and it has nothing to offer in exchange for a
    // link that can still be used.
    if (['unchecked', 'blocked', 'otherAccount'].includes(phase.kind)) return;
    latest = null;
    publish({ kind: 'invalid', message: parsed.message });
    return;
  }
  latest = parsed;
  publish({ kind: 'checking' });
  void work(open);
}

/** Look again: after a dropped connection, or once the unsent work has gone. */
export async function retryLink(): Promise<void> {
  if (running) return;
  if (phase.kind === 'unchecked') {
    publish({ ...phase, isBusy: true });
    await work(open);
  } else if (phase.kind === 'blocked') {
    const { link } = phase;
    publish({ ...phase, isBusy: true });
    // Already exchanged, so it isn't spent a second time.
    await work((_link, guard) => apply(link, guard));
  }
}

/** Rejects when `promise` takes longer than `ms`; the work itself goes on. */
async function within(ms: number, promise: Promise<void>): Promise<void> {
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
 * The user chose to sign out and use the link. The work is counted again first:
 * the prompt may have been open for a while. Not after the sign-out: native is
 * rebuilding then and has no queue to count.
 */
export async function switchAccount(signOut: () => Promise<void>): Promise<void> {
  if (running || phase.kind !== 'otherAccount') return;
  const me = (running = {});
  const isMine = () => running === me;
  const finish = (next: LinkPhase) => {
    if (isMine()) publish(next);
  };
  const prompt = { ...phase, isBusy: false };
  const { link, currentUserId } = prompt;
  publish({ ...prompt, isBusy: true, error: null });
  try {
    if (await hasUnsentWork(link.account.userId)) {
      finish({ kind: 'blocked', link, currentUserId, isBusy: false });
      return;
    }
    if (!isMine()) return;
    await within(SIGN_OUT_WAIT_MS, signOut());
    const result = await applyCheckedLink(link, {
      isWorkAtRisk: false,
      isWanted: isMine,
      isAbandoned: () => isAbandoned(me),
    });
    if (result.kind === 'applied') {
      finish(readyFor(link.linkType, result.account, link.accessToken));
    } else if (result.kind === 'invalid') {
      finish(INVALID);
    } else {
      // Offline: AuthProvider has already signed the user out on screen, even
      // where the old session is still stored.
      finish({ ...prompt, error: 'signedOut' });
    }
  } catch {
    finish({ ...prompt, error: 'failed' });
  } finally {
    if (isMine()) running = null;
  }
}

/**
 * Tell the flow who AuthProvider shows now. A prompt or form for someone who has
 * signed out or been replaced is dropped, so it can't turn up for the next
 * person; returns true when that happened. AuthProvider lags behind the stored
 * session, so a user who merely hasn't appeared yet is not a user who left.
 */
export function noteUser(userId: string | null): boolean {
  const before = shownUserId;
  shownUserId = userId;
  if (userId === before) return false;
  if (phase.kind !== 'ready' && phase.kind !== 'otherAccount' && phase.kind !== 'blocked')
    return false;
  if (phase.kind === 'otherAccount') {
    if (phase.isBusy) return false; // our own sign-out
    if (userId === phase.currentUserId) {
      // Back with the connection: an offline sign-out leaves the session stored.
      if (phase.error === 'signedOut') publish({ ...phase, error: null });
      return false;
    }
    if (userId === null && phase.error) {
      // Our own sign-out, finishing after we stopped waiting for it.
      publish({ ...phase, error: 'signedOut' });
      return false;
    }
  }
  const owner = phase.kind === 'ready' ? phase.account.userId : phase.currentUserId;
  const hasLeft = userId === null ? before === owner : userId !== owner;
  if (hasLeft) clearLink();
  return hasLeft;
}

/** The link turned out to be no use after all. A fresh one can still be opened. */
export function rejectLink(message: string): void {
  publish({ kind: 'invalid', message });
}

/**
 * Done with this link, or the user backed out. Forgets its tokens, and disowns
 * any check under way: its answer changes nothing, and the next link can start.
 */
export function clearLink(): void {
  latest = null;
  seenToken = null;
  running = null;
  publish(IDLE);
}

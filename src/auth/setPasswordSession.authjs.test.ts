/**
 * The set-password seam on the REAL auth client, with only HTTP and the keychain
 * faked. What went wrong here before lived inside auth-js (when it verifies a
 * token, when it refreshes), where a mocked client cannot show it.
 *
 * The fake server follows what was observed on GoTrue v2.192: a used refresh token
 * gives back its successor while that is still the newest one; used any later, it
 * is refused and the whole session can end with it.
 */
import { AuthClient } from '@supabase/supabase-js';

import type { ApplyGuard } from './setPasswordSession';

const mockKeychain = new Map<string, string>();
jest.mock('expo-secure-store', () => ({
  getItemAsync: async (k: string) => mockKeychain.get(k) ?? null,
  setItemAsync: async (k: string, v: string) => void mockKeychain.set(k, v),
  deleteItemAsync: async (k: string) => void mockKeychain.delete(k),
}));
process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'anon';

// Loaded here, not imported: the client reads the two values above as it loads.
const { supabase } = jest.requireActual<typeof import('../supabase/client')>('../supabase/client');
const { applyCheckedLink, checkLink, trackAuthChange, updateAuthPassword } =
  jest.requireActual<typeof import('./setPasswordSession')>('./setPasswordSession');

const ALLOW: ApplyGuard = {
  isWorkAtRisk: false,
  isWanted: () => true,
  isAbandoned: () => false,
};
async function applyAuthTokens(access: string, refresh: string, guard = ALLOW) {
  const result = await checkLink(access, refresh, 'invite');
  return result.kind === 'checked' ? applyCheckedLink(result.link, guard) : result;
}

interface ServerSession {
  readonly id: string;
  readonly user: string;
  tokens: string[];
  isOver: boolean;
}
let sessions: ServerSession[] = [];
let passwordSavedFor: string[] = [];
let refreshCalls: string[] = [];
let isOnline = true;
let isServerDown = false;
/** Answers the next call to `path` with `status`; 0 drops the connection. */
let failNext: { path: string; status: number } | null = null;
let count = 0;

const nowS = () => Math.floor(Date.now() / 1000);
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
const accessFor = (s: ServerSession, secondsLeft = 3600) =>
  `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: s.user, session_id: s.id, exp: nowS() + secondsLeft })}.c2ln`;
const userOf = (id: string) => ({ id, email: `${id}@example.com` });

function startSession(user: string): ServerSession {
  count += 1;
  const s: ServerSession = { id: `s-${count}`, user, tokens: [`r-${count}-0`], isOver: false };
  sessions.push(s);
  return s;
}
const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });

const server: typeof fetch = async (input, init) => {
  if (!isOnline) throw new TypeError('Network request failed');
  if (isServerDown) return reply(500, { code: 500, msg: 'down' });
  const url = String(input);
  if (failNext && url.includes(failNext.path)) {
    const { status } = failNext;
    failNext = null;
    if (status === 0) throw new TypeError('Network request failed');
    return reply(status, { code: status, msg: 'no' });
  }
  const headers = new Headers(init?.headers);
  if (url.includes('/token?grant_type=refresh_token')) {
    const token: string = JSON.parse(String(init?.body)).refresh_token;
    refreshCalls.push(token);
    const s = sessions.find((x) => x.tokens.includes(token));
    if (!s || s.isOver)
      return reply(400, { code: 400, error_code: 'refresh_token_not_found', msg: 'gone' });
    const age = s.tokens.length - 1 - s.tokens.indexOf(token);
    if (age > 1) {
      s.isOver = true;
      return reply(400, { code: 400, error_code: 'refresh_token_already_used', msg: 'used' });
    }
    if (age === 0) s.tokens.push(`${s.tokens[0]}.${s.tokens.length}`);
    return reply(200, {
      access_token: accessFor(s),
      refresh_token: s.tokens.at(-1),
      token_type: 'bearer',
      expires_in: 3600,
      user: userOf(s.user),
    });
  }
  const claims = JSON.parse(
    Buffer.from((headers.get('authorization') ?? '').split('.')[1], 'base64url').toString(),
  );
  if (url.includes('/logout')) {
    sessions.filter((s) => s.user === claims.sub).forEach((s) => (s.isOver = true));
    return new Response(null, { status: 204 });
  }
  if (init?.method === 'PUT') passwordSavedFor.push(claims.sub);
  return reply(200, userOf(claims.sub));
};

beforeEach(async () => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(server);
  isOnline = true;
  isServerDown = false;
  failNext = null;
  await supabase.auth.signOut({ scope: 'local' });
  sessions = [];
  passwordSavedFor = [];
  refreshCalls = [];
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});
afterAll(() => supabase.auth.stopAutoRefresh());

const NEW_PASSWORD = 'correct-horse-42';
const accountOf = (id: string) => ({ userId: id, email: `${id}@example.com` });
const whoIsSignedIn = async () => (await supabase.auth.getSession()).data.session?.user.id ?? null;
const open = (s: ServerSession, guard?: ApplyGuard) =>
  applyAuthTokens(accessFor(s), s.tokens[0], guard);

/** Signs `user` in on this device, in a session of their own. */
async function signIn(user: string): Promise<ServerSession> {
  const s = startSession(user);
  await supabase.auth.setSession({ access_token: accessFor(s), refresh_token: s.tokens[0] });
  expect(await whoIsSignedIn()).toBe(user);
  return s;
}

describe('a link whose two tokens belong to different accounts', () => {
  it.each([75, 3600, -60])(
    'only ever saves a password on the account it named (%i s left)',
    async (secondsLeft) => {
      const result = await applyAuthTokens(
        accessFor(startSession('a'), secondsLeft),
        startSession('b').tokens[0],
      );
      expect(result).toEqual({ kind: 'applied', account: accountOf('b') });

      await supabase.auth.refreshSession(); // what auth-js does on its own sooner or later
      expect(await whoIsSignedIn()).toBe('b');
      expect(await updateAuthPassword(NEW_PASSWORD, 'b')).toEqual({ kind: 'ok' });
      expect(passwordSavedFor).toEqual(['b']);
    },
  );

  it("raises the question when it claims to be the signed-in user's", async () => {
    await signIn('a');
    const result = await applyAuthTokens(accessFor(startSession('a')), startSession('b').tokens[0]);
    expect(result).toMatchObject({
      kind: 'otherAccount',
      currentUserId: 'a',
      currentEmail: 'a@example.com',
    });
    expect(await whoIsSignedIn()).toBe('a');
  });
});

describe("someone else's link", () => {
  const ask = async (link: ServerSession) => {
    const result = await checkLink(accessFor(link), link.tokens[0], 'invite');
    if (result.kind !== 'checked') throw new Error(`expected a link, got ${result.kind}`);
    expect((await applyCheckedLink(result.link, ALLOW)).kind).toBe('otherAccount');
    return result.link;
  };

  it('applies after the sign-out, even when the question sat open past the hour', async () => {
    await signIn('a');
    const checked = await ask(startSession('b'));
    await supabase.auth.signOut();
    const later = Date.now() + 2 * 3600_000;
    jest.spyOn(Date, 'now').mockImplementation(() => later);
    expect(await applyCheckedLink(checked, ALLOW)).toEqual({
      kind: 'applied',
      account: accountOf('b'),
    });
    expect(await whoIsSignedIn()).toBe('b');
  });

  it('asks again when the sign-out did not take', async () => {
    await signIn('a');
    expect((await applyCheckedLink(await ask(startSession('b')), ALLOW)).kind).toBe('otherAccount');
    expect(await whoIsSignedIn()).toBe('a');
  });

  it('can be reopened after Cancel', async () => {
    const a = await signIn('a');
    const link = startSession('b');
    await ask(link);
    expect((await ask(link)).account).toEqual(accountOf('b'));
    expect(link.isOver || a.isOver).toBe(false);
  });
});

describe('a link that is already the session on this device', () => {
  it('is not exchanged again, which would end that session', async () => {
    const link = startSession('a');
    await open(link);
    await supabase.auth.refreshSession();
    await supabase.auth.refreshSession();
    refreshCalls = [];

    expect(await open(link)).toEqual({ kind: 'applied', account: accountOf('a') });
    expect(refreshCalls).toEqual([]);
    expect((await supabase.auth.refreshSession()).error).toBeNull();
    expect(link.isOver).toBe(false);
  });

  it('is refused once signed out, and leaves whoever came next alone', async () => {
    const link = startSession('a');
    await open(link);
    await supabase.auth.signOut();
    const next = await signIn('b');
    expect(await open(link)).toEqual({ kind: 'invalid' });
    expect(await whoIsSignedIn()).toBe('b');
    expect(next.isOver).toBe(false);
  });
});

it('a new link for the signed-in user replaces their session', async () => {
  await signIn('a');
  const link = startSession('a');
  expect(await open(link)).toEqual({ kind: 'applied', account: accountOf('a') });
  expect(link.tokens).toContain((await supabase.auth.getSession()).data.session?.refresh_token);
});

describe('a link the user has walked away from', () => {
  it('is not signed in', async () => {
    const guard = { ...ALLOW, isWanted: () => false };
    expect(await open(startSession('b'), guard)).toEqual({ kind: 'dropped' });
    expect(await whoIsSignedIn()).toBeNull();
  });

  it('is signed out again when it was already on its way in', async () => {
    const guard = { ...ALLOW, isAbandoned: () => true };
    expect(await open(startSession('b'), guard)).toEqual({ kind: 'dropped' });
    expect(await whoIsSignedIn()).toBeNull();
  });

  it('leaves a sign-in of the same user, made in the meantime, alone', async () => {
    const setSession = supabase.auth.setSession.bind(supabase.auth);
    let own!: ServerSession;
    jest.spyOn(supabase.auth, 'setSession').mockImplementationOnce(async (tokens) => {
      const answer = await setSession(tokens);
      own = await signIn('b'); // with their password
      return answer;
    });
    const guard = { ...ALLOW, isAbandoned: () => true };
    expect(await open(startSession('b'), guard)).toEqual({ kind: 'dropped' });
    expect((await supabase.auth.getSession()).data.session?.refresh_token).toBe(own.tokens[0]);
  });
});

it('a link waits for a sign-out that is still under way, which would end its session', async () => {
  await signIn('a');
  let letGo!: () => void;
  const stalled = new Promise<void>((r) => (letGo = r));
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (String(input).includes('/logout')) await stalled;
    return server(input, init);
  });
  const signOut = trackAuthChange(supabase.auth.signOut());
  const opening = open(startSession('a'));
  await new Promise((r) => setTimeout(r, 50));
  letGo();
  await signOut;
  expect((await opening).kind).toBe('applied');
  expect(await whoIsSignedIn()).toBe('a');
});

it('a link that would cost another account its unsent work is not signed in', async () => {
  const guard = { ...ALLOW, isWorkAtRisk: true };
  expect(await open(startSession('b'), guard)).toEqual({ kind: 'blocked' });
  expect(await whoIsSignedIn()).toBeNull();
});

it('checking links leaves no listeners behind', async () => {
  // What auth-js looks for to decide it is in a browser; jest has neither.
  const add = jest.fn();
  const { addEventListener } = window;
  Object.assign(window, { addEventListener: add });
  Object.assign(globalThis, { document: { visibilityState: 'visible' } });
  try {
    const control = new AuthClient({
      url: 'https://example.supabase.co/auth/v1',
      storageKey: 'control',
      persistSession: false,
    });
    await control.initialize();
    expect(add).toHaveBeenCalled(); // a client of any kind would show up here
    await control.dispose();
    add.mockClear();

    for (const user of ['b', 'c', 'd']) {
      await open(startSession(user));
      await updateAuthPassword(NEW_PASSWORD, user);
      await supabase.auth.signOut();
    }
    expect(passwordSavedFor).toEqual(['b', 'c', 'd']);
    expect(add).not.toHaveBeenCalled();
  } finally {
    Object.assign(window, { addEventListener });
    Reflect.deleteProperty(globalThis, 'document');
  }
});

describe('a dropped connection', () => {
  it.each(['no connection', 'a server that is down'])(
    'during the exchange (%s) can be retried, and the retry works',
    async (cause) => {
      const link = startSession('b');
      isOnline = cause !== 'no connection';
      isServerDown = isOnline;
      jest.spyOn(console, 'error').mockImplementation(() => {}); // auth-js logs each attempt
      jest.useFakeTimers();
      const attempt = open(link);
      await jest.advanceTimersByTimeAsync(60_000); // auth-js retries for about half a minute
      expect(await attempt).toEqual({ kind: 'unavailable' });
      jest.useRealTimers();

      isOnline = true;
      isServerDown = false;
      expect((await open(link)).kind).toBe('applied');
    },
  );

  it('right after the exchange can be retried, although the link has been used', async () => {
    const link = startSession('b');
    failNext = { path: '/user', status: 0 };
    expect(await open(link)).toEqual({ kind: 'unavailable' });
    expect(await whoIsSignedIn()).toBeNull();
    expect((await open(link)).kind).toBe('applied');
  });
});

it.each([
  [429, 'unavailable'],
  [400, 'invalid'],
])('a %i from the server makes the link %s', async (status, kind) => {
  failNext = { path: '/token', status };
  expect(await open(startSession('b'))).toEqual({ kind });
});

describe('saving the password', () => {
  it('goes to the account that was checked, even if another signs in before it is sent', async () => {
    await open(startSession('a'));
    const read = supabase.auth.getSession.bind(supabase.auth);
    jest.spyOn(supabase.auth, 'getSession').mockImplementationOnce(async () => {
      const checked = await read();
      await signIn('b'); // another browser tab, in the gap
      return checked;
    });
    expect(await updateAuthPassword(NEW_PASSWORD, 'a')).toEqual({ kind: 'ok' });
    expect(passwordSavedFor).toEqual(['a']);
    expect(await whoIsSignedIn()).toBe('b');
  });

  it('leaves the session as it was', async () => {
    const link = startSession('b');
    await open(link);
    const before = (await supabase.auth.getSession()).data.session;
    refreshCalls = [];
    await updateAuthPassword(NEW_PASSWORD, 'b');
    expect((await supabase.auth.getSession()).data.session).toEqual(before);
    expect(refreshCalls).toEqual([]);
  });

  it('refuses when someone else has signed in since', async () => {
    await open(startSession('b'));
    await signIn('a'); // another browser tab
    expect(await updateAuthPassword(NEW_PASSWORD, 'b')).toEqual({ kind: 'otherAccount' });
    expect(passwordSavedFor).toEqual([]);
  });

  it('reports a session that is gone as expired', async () => {
    await open(startSession('b'));
    await supabase.auth.signOut();
    expect(await updateAuthPassword(NEW_PASSWORD, 'b')).toEqual({ kind: 'expired' });
  });
});

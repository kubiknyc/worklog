/**
 * updateAuthPassword's status mapping. This is the whole reason the result is
 * a discriminated union rather than a boolean: an expired one-shot link and a
 * dropped connection need OPPOSITE next steps. Collapsing them told users with
 * a spent link to "check your connection", sending them into a retry loop that
 * could never succeed — on the only screen where an app user gets a credential.
 */
import { AuthRetryableFetchError } from '@supabase/supabase-js';

import type { AuthLinkType } from './authLink';
import { applyCheckedLink, checkLink, updateAuthPassword } from './setPasswordSession';

/** Both steps, with nothing in the way. */
async function applyAuthTokens(access: string, refresh: string, type: AuthLinkType) {
  const result = await checkLink(access, refresh, type);
  if (result.kind !== 'checked') return result;
  return applyCheckedLink(result.link, {
    isWorkAtRisk: false,
    isWanted: () => true,
    isAbandoned: () => false,
  });
}

const mockSave = jest.fn();
const mockSetSession = jest.fn();
const mockGetSession = jest.fn();
const mockExchange = jest.fn();

jest.mock('../supabase/client', () => ({
  supabase: {
    auth: {
      setSession: (...args: unknown[]) => mockSetSession(...args),
      getSession: () => mockGetSession(),
    },
  },
  authRequest: (method: string, _path: string, body: object, token?: string) =>
    method === 'PUT' ? mockSave(body, token) : mockExchange(body),
}));

const signedIn = (id: string) => ({
  data: { session: { access_token: 'at', user: { id, email: `${id}@example.com` } } },
  error: null,
});

beforeEach(() => {
  mockExchange.mockReset();
  mockSave.mockReset();
  mockSetSession.mockReset();
  mockGetSession.mockReset();
  mockGetSession.mockResolvedValue(signedIn('u-1'));
});

it('reports ok when the password is accepted', async () => {
  mockSave.mockResolvedValue({ status: 200, body: {} });
  expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
    kind: 'ok',
  });
});

it('sends the password through to GoTrue', async () => {
  mockSave.mockResolvedValue({ status: 200, body: {} });
  await updateAuthPassword('correct-horse-battery-staple-42', 'u-1');
  expect(mockSave).toHaveBeenCalledWith({ password: 'correct-horse-battery-staple-42' }, 'at');
});

it.each([401, 403])(
  'maps %i to expired — the link is spent, retrying cannot work',
  async (status) => {
    mockSave.mockResolvedValue({ status, body: { message: 'unauthorized' } });
    expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
      kind: 'expired',
    });
  },
);

it('maps a missing session to expired, not to a connection problem', async () => {
  mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
  expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
    kind: 'expired',
  });
  expect(mockSave).not.toHaveBeenCalled();
});

it.each(['message', 'msg'])(
  'maps 422 to rejected and surfaces the server text (%s)',
  async (key) => {
    mockSave.mockResolvedValue({
      status: 422,
      body: { code: 'same_password', [key]: 'Password is too weak' },
    });
    expect(await updateAuthPassword('short', 'u-1')).toEqual({
      kind: 'rejected',
      message: 'Password is too weak',
    });
  },
);

it('maps a transport failure (no status) to failed, which is the retryable one', async () => {
  mockSave.mockResolvedValue({ status: 0, body: null });
  expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
    kind: 'failed',
  });
});

it('maps a 5xx to failed rather than expired', async () => {
  mockSave.mockResolvedValue({ status: 500, body: { message: 'boom' } });
  expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
    kind: 'failed',
  });
});

// An expired link and an offline device must never collapse together again.
it('never reports expired for a non-auth failure', async () => {
  for (const status of [0, 400, 429, 500]) {
    mockSave.mockResolvedValue({ status, body: {} });
    expect((await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).kind).not.toBe(
      'expired',
    );
  }
});

it('reports failed, and sends nothing, when the session cannot be read', async () => {
  mockGetSession.mockRejectedValue(new Error('keychain locked'));
  expect(await updateAuthPassword('correct-horse-battery-staple-42', 'u-1')).toEqual({
    kind: 'failed',
  });
  expect(mockSave).not.toHaveBeenCalled();
});

// What the tokens themselves do is covered on the real client, in
// setPasswordSession.authjs.test.ts. These cases need a hand on the timing.
describe('applyAuthTokens', () => {
  const pair = (id: string) => ({
    status: 200,
    body: {
      access_token: `at-${id}`,
      refresh_token: `rt-${id}`,
      user: { id, email: `${id}@example.com` },
    },
  });
  beforeEach(() => {
    mockGetSession.mockResolvedValue({ data: { session: null }, error: null });
    mockExchange.mockResolvedValue(pair('u-2'));
  });

  it('applies the pair the server issued, not the one in the link', async () => {
    let resolve!: (v: unknown) => void;
    mockSetSession.mockReturnValue(new Promise((r) => (resolve = r)));
    const p = applyAuthTokens('a', 'r', 'invite');
    await new Promise(setImmediate);
    expect(mockSetSession).toHaveBeenCalledWith({
      access_token: 'at-u-2',
      refresh_token: 'rt-u-2',
    });
    resolve({ data: { user: { id: 'u-2' } }, error: null });
    expect(await p).toEqual({ kind: 'applied', account: { userId: 'u-2', email: null } });
  });

  it.each([
    ['throws', () => mockSetSession.mockRejectedValue(new Error('keychain locked'))],
    [
      'answers with no user',
      () => mockSetSession.mockResolvedValue({ data: { user: null }, error: null }),
    ],
  ])('setSession %s: can be retried', async (_label, arrange) => {
    arrange();
    expect(await applyAuthTokens('a', 'r', 'invite')).toEqual({ kind: 'unavailable' });
  });

  it.each([null, 'text', {}, { access_token: 'a', refresh_token: 'r' }, { user: { id: 'u-2' } }])(
    'does not act on an incomplete answer (%j)',
    async (body) => {
      mockExchange.mockResolvedValue({ status: 200, body });
      expect(await applyAuthTokens('a', 'r', 'invite')).toEqual({ kind: 'unavailable' });
      expect(mockSetSession).not.toHaveBeenCalled();
    },
  );

  it('cold start: waits for the stored session before using the link at all', async () => {
    let restore!: (v: unknown) => void;
    mockGetSession.mockReturnValue(new Promise((r) => (restore = r)));
    const p = applyAuthTokens('a', 'r', 'invite');
    await new Promise(setImmediate);
    expect(mockExchange).not.toHaveBeenCalled();

    restore(signedIn('u-1'));
    expect((await p).kind).toBe('otherAccount');
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('looks again after the exchange: someone may have signed in meanwhile', async () => {
    mockExchange.mockImplementation(async () => {
      mockGetSession.mockResolvedValue(signedIn('u-1'));
      return pair('u-2');
    });
    expect((await applyAuthTokens('a', 'r', 'invite')).kind).toBe('otherAccount');
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it.each([
    [
      'errors',
      () =>
        mockGetSession.mockResolvedValue({
          data: { session: null },
          error: { message: 'offline' },
        }),
    ],
    ['throws', () => mockGetSession.mockRejectedValue(new Error('keychain locked'))],
  ])('the stored session read %s: leaves the link alone', async (_label, arrange) => {
    arrange();
    expect(await applyAuthTokens('a', 'r', 'invite')).toEqual({ kind: 'unavailable' });
    expect(mockExchange).not.toHaveBeenCalled();
  });

  it('offline with a lapsed session: reports it after one read, not two long waits', async () => {
    mockGetSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('offline', 0),
    });
    expect(await applyAuthTokens('a', 'r', 'invite')).toEqual({ kind: 'unavailable' });
    expect(mockGetSession).toHaveBeenCalledTimes(1);
  });

  it('a dead stored session is cleared by the first read and no longer blocks the link', async () => {
    mockGetSession.mockResolvedValueOnce({
      data: { session: null },
      error: { message: 'refresh token revoked' },
    });
    mockSetSession.mockResolvedValue({ data: { user: { id: 'u-2' } }, error: null });
    expect((await applyAuthTokens('a', 'r', 'invite')).kind).toBe('applied');
  });
});

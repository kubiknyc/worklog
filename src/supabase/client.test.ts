/** The plain request behind email links: it must always come back with an answer. */
jest.mock('expo-secure-store', () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => {},
  deleteItemAsync: async () => {},
}));
process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'anon';
// Loaded here, not imported: the client reads the two values above as it loads.
const { authRequest, AUTH_REQUEST_TIMEOUT_MS, supabase } =
  jest.requireActual<typeof import('./client')>('./client');

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});
afterAll(() => supabase.auth.stopAutoRefresh());

it('gives up on a server that never answers', async () => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(
    (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
  const settled = jest.fn();
  void authRequest('POST', 'token', {}).then(settled);
  await jest.advanceTimersByTimeAsync(AUTH_REQUEST_TIMEOUT_MS - 1);
  expect(settled).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledWith({ status: 0, body: null });
});

it('leaves no timer behind once answered', async () => {
  const before = jest.getTimerCount();
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"ok":true}', { status: 200 }));
  expect(await authRequest('PUT', 'user', {}, 'at')).toEqual({ status: 200, body: { ok: true } });
  expect(jest.getTimerCount()).toBe(before);
});

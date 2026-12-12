/**
 * Opening an email link across the rebuilds it causes on native, on the real
 * router, the real entry route and the real RepositoryProvider. Its hydration
 * gate unmounts the whole Stack whenever the user changes, sign-out included, and
 * the Stack comes back at app/index.tsx. The link has to survive that.
 */
import { act, fireEvent, screen } from '@testing-library/react-native';
import { router, Stack } from 'expo-router';
import { renderRouter } from 'expo-router/testing-library';
import { useSyncExternalStore } from 'react';
import { Text } from 'react-native';

import Index from '../../app/index';
import SetPasswordScreen from '../../app/set-password';
import { RepositoryProvider } from '../data/RepositoryProvider';
import { ThemeProvider } from '../theme';
import { clearLink, getLinkPhase } from './linkFlow';

type User = { id: string; email: string };
const PAT: User = { id: 'u-pat', email: 'pat@example.com' };

/** The stored session, and the user AuthProvider has got round to publishing. */
let mockStored: User | null = null;
let mockShown: User | null = null;
const mockListeners = new Set<() => void>();
const mockShow = (user: User | null) => {
  mockShown = user;
  mockListeners.forEach((fn) => fn());
};
let mockExchangeGate: Promise<void> | null = null;

jest.mock('expo-linking', () => ({
  ...jest.requireActual('expo-linking'),
  useLinkingURL: () =>
    'worklog://set-password#access_token=at&refresh_token=refresh-sam&type=invite',
}));
jest.mock('../supabase/client', () => ({
  supabase: {
    auth: {
      signOut: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: mockStored && { access_token: 'at-old', user: mockStored } },
        error: null,
      }),
      setSession: async () => {
        mockStored = { id: 'u-sam', email: 'sam@example.com' };
        mockShow(mockStored);
        return { data: { user: mockStored }, error: null };
      },
    },
  },
  authRequest: async () => {
    await mockExchangeGate;
    return {
      status: 200,
      body: {
        access_token: 'at-new',
        refresh_token: 'refresh-new',
        user: { id: 'u-sam', email: 'sam@example.com' },
      },
    };
  },
}));
const mockSignOut = jest.fn();
jest.mock('./AuthProvider', () => ({
  useAuth: () => {
    const react = jest.requireActual<{ useSyncExternalStore: typeof useSyncExternalStore }>(
      'react',
    );
    const user = react.useSyncExternalStore(
      (fn) => {
        mockListeners.add(fn);
        return () => mockListeners.delete(fn);
      },
      () => mockShown,
    );
    return {
      status: user ? 'authed' : 'signedOut',
      userId: user?.id ?? null,
      signOut: mockSignOut,
    };
  },
}));
jest.mock('../data/supabaseRepo', () => ({ supabaseRepository: {} }));
const mockBuild = jest.fn();
jest.mock('../data/platformRepo', () => ({
  INITIAL_REPOSITORY: null,
  createPlatformRepository: async (userId: string | null) => {
    mockBuild(userId);
    // Longer than one step of settle(), as a real device DB is: otherwise the gate
    // closes and opens in one render, the Stack survives, and nothing is tested.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const { IDLE_SYNC_STATE } = jest.requireActual('../sync/engineApi');
    const engine = {
      getState: () => IDLE_SYNC_STATE,
      subscribe: () => () => {},
      start: () => {},
      stop: () => {},
    };
    return { repo: {}, engine, readUnsent: async () => ({ count: 0, ownerUserId: userId }) };
  },
}));

/** In steps: React renders only as each `act` ends, and one rebuild leads to the next. */
const settle = async () => {
  for (let step = 0; step < 12; step += 1) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(100);
    });
  }
};

async function openApp(user: User | null, initialUrl = '/set-password') {
  mockStored = user;
  mockShown = user;
  renderRouter(
    {
      _layout: () => (
        <ThemeProvider>
          <RepositoryProvider>
            <Stack />
          </RepositoryProvider>
        </ThemeProvider>
      ),
      index: Index,
      'set-password': SetPasswordScreen,
      'settings/sync': () => <Text>QUEUE</Text>,
      '(auth)/login': () => <Text>LOGIN</Text>,
      '(tabs)/index': () => <Text>TODAY</Text>,
    },
    { initialUrl },
  );
  await settle();
}

beforeEach(() => {
  clearLink();
  mockBuild.mockClear();
  mockExchangeGate = null;
  mockSignOut.mockReset().mockImplementation(async () => {
    mockStored = null;
    mockShow(null);
  });
});

it('an invited user still gets the password form after signing them in rebuilt the app', async () => {
  await openApp(null);
  expect(mockBuild.mock.calls).toEqual([[null], ['u-sam']]); // it really was rebuilt
  expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
});

it('switching accounts ends on the form for the account that was agreed to', async () => {
  await openApp(PAT);
  fireEvent.press(screen.getByTestId('set-password-continue'));
  await settle();
  expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
});

it('a switch that failed still says so, and can be retried, after the sign-out', async () => {
  mockSignOut.mockImplementationOnce(async () => mockShow(null)); // offline: still stored
  await openApp(PAT);
  fireEvent.press(screen.getByTestId('set-password-continue'));
  await settle();
  expect(mockBuild.mock.calls).toEqual([['u-pat'], [null]]);
  expect(screen.getByText(/You're signed out on this device/)).toBeTruthy();

  fireEvent.press(screen.getByTestId('set-password-continue'));
  await settle();
  expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
});

it('cold start: the question survives the signed-in user loading in mid-check', async () => {
  let finish!: () => void;
  mockExchangeGate = new Promise((r) => (finish = r));
  await openApp(null);
  mockStored = PAT;
  act(() => mockShow(PAT));
  await settle();
  finish();
  await settle();
  expect(screen.getByTestId('set-password-continue')).toBeTruthy();
  expect(mockStored).toBe(PAT);
});

it('cold start: an answer that comes mid-rebuild, when nothing can be counted, is not stuck', async () => {
  let finish!: () => void;
  mockExchangeGate = new Promise((r) => (finish = r));
  await openApp(null);
  mockStored = PAT;
  act(() => mockShow(PAT));
  await act(async () => finish());
  await settle();
  expect(screen.getByTestId('set-password-continue')).toBeTruthy();
});

it('going back forgets the link; opening another screen on top does not', async () => {
  await openApp(PAT, '/');
  expect(screen.getByText('TODAY')).toBeTruthy();
  act(() => router.push('/set-password'));
  await settle();
  act(() => router.push('/settings/sync'));
  await settle();
  expect(getLinkPhase().kind).toBe('otherAccount');
  act(() => router.back());
  await settle();
  expect(screen.getByTestId('set-password-continue')).toBeTruthy();
  act(() => router.back());
  await settle();
  expect(screen.getByText('TODAY')).toBeTruthy();
  expect(getLinkPhase()).toEqual({ kind: 'idle' });
});

it('Not my account ends on the sign-in screen, not back on the form', async () => {
  await openApp(null);
  fireEvent.press(screen.getByTestId('set-password-not-mine'));
  await settle();
  fireEvent.press(screen.getByTestId('set-password-not-mine-confirm'));
  await settle();
  expect(screen.getByText('LOGIN')).toBeTruthy();
});

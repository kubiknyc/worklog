/**
 * The set-password route (app/set-password.tsx) and the flow behind it
 * (linkFlow.ts). Lives here, not next to the route: test files under app/ are
 * bundled into the native app.
 *
 * Only the Supabase client and AuthProvider are faked, so the screen, the flow,
 * the shared check in setPasswordSession and the real pending-work count are
 * exercised together. What the tokens do is covered in
 * setPasswordSession.authjs.test.ts, and the rebuilt app in linkRemount.test.tsx.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import SetPasswordScreen from '../../app/set-password';
import { syncStatusHub } from '../sync/statusHub';
import { ThemeProvider } from '../theme';
import { clearLink, getLinkPhase, switchAccount } from './linkFlow';

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockRouter = {
  replace: (...a: unknown[]) => mockReplace(...a),
  push: (...a: unknown[]) => mockPush(...a),
};
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

let mockUrl: string | null = null;
jest.mock('expo-linking', () => ({ useLinkingURL: () => mockUrl }));

type User = { id: string; email?: string };
let mockUser: User | null = null;
let mockSessionError: { message: string } | null = null;
/** While set, reading the stored session hangs until it resolves. */
let mockSessionGate: Promise<void> | null = null;
const mockExchange = jest.fn();
const mockSetSession = jest.fn();
const mockSave = jest.fn();
jest.mock('../supabase/client', () => ({
  supabase: {
    auth: {
      getSession: async () => {
        await mockSessionGate;
        return {
          data: {
            session: mockUser && !mockSessionError ? { access_token: 'at', user: mockUser } : null,
          },
          error: mockSessionError,
        };
      },
      setSession: (...a: unknown[]) => mockSetSession(...a),
    },
  },
  authRequest: (method: string, _path: string, body: object) =>
    method === 'PUT' ? mockSave(body) : mockExchange(body),
}));

const mockSignOut = jest.fn();
jest.mock('./AuthProvider', () => ({ useAuth: () => ({ signOut: mockSignOut }) }));

const PAT: User = { id: 'u-pat', email: 'pat@example.com' };
const SAM: User = { id: 'u-sam', email: 'sam@example.com' };
const LEE: User = { id: 'u-lee', email: 'lee@example.com' };
/** What the server knows; a link itself names nobody. */
const accounts = new Map<string, User>();
const linkFor = (user: User) =>
  `worklog://set-password#access_token=at-${user.id}&refresh_token=refresh-${user.id}&type=invite`;
const REFUSED = { status: 400, body: { code: 'refresh_token_not_found' } };
const OFFLINE = { status: 0, body: null };

const setWork = (pending: number, parked = 0) =>
  syncStatusHub.setCounter(async () => ({ pending, parked }));

const ui = () => (
  <ThemeProvider>
    <SetPasswordScreen />
  </ThemeProvider>
);
const at = (id: string) => screen.findByTestId(`set-password-${id}`);
const has = (id: string) => screen.queryByTestId(`set-password-${id}`) !== null;
const tap = (id: string) =>
  act(async () => void fireEvent.press(screen.getByTestId(`set-password-${id}`)));

beforeEach(() => {
  jest.clearAllMocks();
  clearLink();
  setWork(0);
  mockUser = PAT;
  mockSessionError = null;
  mockSessionGate = null;
  mockUrl = linkFor(SAM);
  accounts.clear();
  [PAT, SAM, LEE].forEach((u) => accounts.set(u.id, u));
  mockExchange.mockImplementation(async ({ refresh_token }: { refresh_token: string }) => {
    const user = accounts.get(refresh_token.replace('refresh-', ''));
    if (!user) return REFUSED;
    return {
      status: 200,
      body: { access_token: `new-at-${user.id}`, refresh_token: `new-refresh-${user.id}`, user },
    };
  });
  mockSetSession.mockImplementation(async ({ refresh_token }: { refresh_token: string }) => {
    mockUser = accounts.get(refresh_token.replace('new-refresh-', '')) ?? null;
    return { data: { user: mockUser }, error: null };
  });
  mockSave.mockResolvedValue({ status: 200, body: {} });
  mockSignOut.mockImplementation(async () => {
    mockUser = null;
  });
});

afterAll(() => syncStatusHub.setCounter(null));

describe("someone else's link, with nothing waiting to be sent", () => {
  beforeEach(async () => {
    render(ui());
    await at('continue');
  });

  it('names both accounts and applies nothing until the user chooses', () => {
    expect(screen.getByText(/pat@example\.com.*sam@example\.com/)).toBeTruthy();
    expect(has('input')).toBe(false);
    expect(mockSetSession).not.toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
  });

  it('Cancel keeps the current session and forgets the link', async () => {
    await tap('cancel');
    expect(mockReplace).toHaveBeenCalledWith('/');
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('continuing signs out first, then opens the password form', async () => {
    const button = screen.getByTestId('set-password-continue');
    fireEvent.press(button);
    fireEvent.press(button);
    await at('input');
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(mockSignOut.mock.invocationCallOrder[0]).toBeLessThan(
      mockSetSession.mock.invocationCallOrder[0],
    );
    expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
  });

  it('does not switch when the sign-out left the old session stored, and can retry', async () => {
    mockSignOut.mockImplementationOnce(async () => {});
    await tap('continue');
    expect(screen.getByText(/You're signed out on this device/)).toBeTruthy();
    expect(screen.queryByText(/signed in as/)).toBeNull();
    expect(mockSetSession).not.toHaveBeenCalled();

    await tap('continue');
    await at('input');
    expect(mockExchange).toHaveBeenCalledTimes(1); // the kept link, not a second exchange
  });

  it('does not claim a sign-out that failed outright', async () => {
    mockSignOut.mockRejectedValue(new Error('storage'));
    await tap('continue');
    expect(screen.getByText(/Couldn't sign you out/)).toBeTruthy();
    expect(screen.getByText(/signed in as pat@example\.com/)).toBeTruthy();
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('says so when the server refuses the link after the sign-out', async () => {
    mockSetSession.mockResolvedValue({
      data: { user: null },
      error: Object.assign(new Error('used'), {
        __isAuthError: true,
        name: 'AuthApiError',
        status: 400,
      }),
    });
    await tap('continue');
    expect(screen.getByText(/no longer valid/)).toBeTruthy();
  });

  it('blocks, without signing out, when work turned up while the prompt was open', async () => {
    setWork(1);
    await tap('continue');
    expect(has('blocked')).toBe(true);
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('is not pushed aside, mid-switch, by a link the user never agreed to', async () => {
    let finishSignOut!: () => void;
    mockSignOut.mockImplementation(
      () => new Promise<void>((r) => (finishSignOut = () => ((mockUser = null), r()))),
    );
    await tap('continue');
    mockUrl = linkFor(LEE);
    screen.rerender(ui());
    await act(async () => finishSignOut());
    await at('input');
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
  });

  it('a newer link replaces the prompt, and the choice applies to the one named', async () => {
    mockUrl = linkFor(LEE);
    screen.rerender(ui());
    await waitFor(() => expect(screen.getByText(/lee@example\.com/)).toBeTruthy());
    await tap('continue');
    await at('input');
    expect(mockSetSession.mock.calls).toEqual([
      [{ access_token: 'new-at-u-lee', refresh_token: 'new-refresh-u-lee' }],
    ]);
  });
});

describe("someone else's link, with work that hasn't reached the server", () => {
  it.each([
    ['changes are queued', () => setWork(2)],
    ['only failed changes are left', () => setWork(0, 1)],
    ['nothing has counted them yet', () => syncStatusHub.setCounter(null)],
    [
      'the count cannot be read',
      () => {
        jest.spyOn(console, 'warn').mockImplementationOnce(() => {});
        syncStatusHub.setCounter(async () => {
          throw new Error('database is locked');
        });
      },
    ],
  ])('offers no way to switch when %s', async (_label, arrange) => {
    arrange();
    render(ui());
    await at('blocked');
    expect(has('continue')).toBe(false);
    await act(() => switchAccount(mockSignOut)); // nor any way round the screen
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(mockSetSession).not.toHaveBeenCalled();
    expect(mockUser).toBe(PAT);
  });

  it('keeps the link, and asks once the work has been sent', async () => {
    setWork(2);
    render(ui());
    await at('blocked');
    await tap('unsent');
    expect(mockPush).toHaveBeenCalledWith('/settings/sync');

    await tap('retry');
    expect(has('blocked')).toBe(true);
    setWork(0);
    await tap('retry');
    expect(has('continue')).toBe(true);
    expect(mockExchange).toHaveBeenCalledTimes(1);
    expect(mockSetSession).not.toHaveBeenCalled();
  });
});

it.each([
  ['nobody is signed in', null],
  ['the same user is signed in', SAM],
])('goes straight to the form when %s, whatever is waiting to be sent', async (_label, user) => {
  mockUser = user;
  setWork(3);
  render(ui());
  await at('input');
  expect(mockSetSession).toHaveBeenCalledTimes(1);
  expect(mockSignOut).not.toHaveBeenCalled();
});

it('says so when the server refuses the link', async () => {
  mockExchange.mockResolvedValue(REFUSED);
  render(ui());
  await at('error');
  expect(screen.getByText(/no longer valid/)).toBeTruthy();
  expect(mockSignOut).not.toHaveBeenCalled();
  await act(async () => void fireEvent.press(screen.getByText('Go to sign in')));
  expect(mockReplace).toHaveBeenCalledWith('/(auth)/login');
  expect(getLinkPhase()).toEqual({ kind: 'idle' });
});

it.each([OFFLINE, { status: 503, body: {} }, { status: 429, body: {} }])(
  'offers a retry, not a dead link, when the server cannot answer (%j)',
  async (answer) => {
    mockExchange.mockResolvedValueOnce(answer);
    render(ui());
    await at('unchecked');
    expect(screen.queryByText(/no longer valid/)).toBeNull();

    let finish!: (v: unknown) => void;
    mockExchange.mockReturnValueOnce(new Promise((r) => (finish = r)));
    await tap('retry');
    expect(screen.getByTestId('set-password-retry')).toBeBusy();
    await act(async () => finish(answer));
    expect(screen.getByTestId('set-password-retry')).toBeEnabled();

    await tap('retry');
    await at('continue');
    expect(mockSetSession).not.toHaveBeenCalled();
  },
);

describe('a second link that arrives while the first is being checked', () => {
  const openBoth = async (second: string) => {
    let finish!: () => void;
    mockSessionGate = new Promise((r) => (finish = r));
    const view = render(ui());
    expect(screen.getByText('Checking your link…')).toBeTruthy();
    mockUrl = second;
    view.rerender(ui());
    mockSessionGate = null;
    await act(async () => finish());
  };

  it('is checked once the first is not applied', async () => {
    await openBoth(linkFor(LEE));
    await waitFor(() => expect(screen.getByText(/lee@example\.com/)).toBeTruthy());
    expect(screen.queryByText(/sam@example\.com/)).toBeNull();
    expect(mockSetSession).not.toHaveBeenCalled();
  });

  it('is not applied over the first when that one was', async () => {
    mockUser = null;
    await openBoth(linkFor(LEE));
    await at('input');
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
  });

  it('replaces it when it is an error link', async () => {
    await openBoth('worklog://set-password#error=access_denied');
    expect(has('error')).toBe(true);
    expect(has('continue')).toBe(false);
  });
});

it('drops the answer for a link the user walked away from', async () => {
  let finish!: (v: unknown) => void;
  mockExchange.mockReturnValueOnce(new Promise((r) => (finish = r)));
  render(ui());
  await act(async () => void fireEvent.press(screen.getByText('Go to sign in')));
  await act(async () => finish(OFFLINE));
  expect(getLinkPhase()).toEqual({ kind: 'idle' });
});

describe('the password form', () => {
  const save = async () => {
    fireEvent.changeText(screen.getByTestId('set-password-input'), 'correct-horse-battery-42');
    fireEvent.changeText(
      screen.getByTestId('set-password-confirm-input'),
      'correct-horse-battery-42',
    );
    await tap('submit');
  };
  const openForm = async () => {
    mockUser = null;
    render(ui());
    await at('input');
  };

  it('saves for the account shown, then goes into the app', async () => {
    await openForm();
    await save();
    expect(mockSave).toHaveBeenCalledWith({ password: 'correct-horse-battery-42' });
    expect(mockReplace).toHaveBeenCalledWith('/');
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it('sends nothing when a different account is signed in by now', async () => {
    await openForm();
    mockUser = PAT;
    await save();
    expect(mockSave).not.toHaveBeenCalled();
    expect(screen.getByText(/A different account is signed in now/)).toBeTruthy();
  });

  it('opens a fresh link after the session turned out to be dead', async () => {
    await openForm();
    mockSave.mockResolvedValue({ status: 403, body: {} });
    await save();
    expect(screen.getByText(/no longer valid/)).toBeTruthy();
    mockUser = null;
    mockUrl = linkFor(LEE);
    screen.rerender(ui());
    await at('input');
    expect(screen.getByText('This password is for lee@example.com.')).toBeTruthy();
  });

  it.each([['Your account is locked, call 555-0100'], ['аdmin@example.com'], [undefined]])(
    'does not show %j as an address',
    async (email) => {
      accounts.set(SAM.id, { id: SAM.id, email });
      await openForm();
      expect(screen.getByText(/can't show this account's email address/)).toBeTruthy();
      if (email) expect(screen.queryByText(new RegExp(email))).toBeNull();
    },
  );

  it('Not my account asks first, then signs out and forgets the link', async () => {
    await openForm();
    setWork(1);
    await tap('not-mine');
    expect(screen.getByText(/signed out of sam@example\.com.*could be lost/)).toBeTruthy();
    await tap('not-mine-cancel');
    expect(mockSignOut).not.toHaveBeenCalled();
    expect(has('input')).toBe(true);

    await tap('not-mine');
    await tap('not-mine-confirm');
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSave).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenCalledWith('/');
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });
});

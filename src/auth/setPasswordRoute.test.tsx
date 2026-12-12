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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import ConfirmScreen from '../../app/confirm';
import SetPasswordScreen from '../../app/set-password';
import { IDLE_SYNC_STATE } from '../sync/engineApi';
import { syncStatusHub } from '../sync/statusHub';
import { ThemeProvider } from '../theme';
import { clearLink, getLinkPhase, switchAccount } from './linkFlow';
import { stashAuthFragment, takeAuthFragment } from './pendingAuthLink';

const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockRouter = {
  replace: (...a: unknown[]) => mockReplace(...a),
  push: (...a: unknown[]) => mockPush(...a),
};
/** What the navigator calls when the user goes back; a rebuild never does. */
let mockGoBack: () => void = () => {};
const mockNavigation = {
  addListener: (_event: string, fn: () => void) => {
    mockGoBack = fn;
    return () => {};
  },
};
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useNavigation: () => mockNavigation,
}));

let mockUrl: string | null = null;
// useURL is what it is on a warm start: no use.
jest.mock('expo-linking', () => ({ useLinkingURL: () => mockUrl, useURL: () => null }));

type User = { id: string; email?: string };
type Tokens = { access_token: string; refresh_token: string };
let mockUser: User | null = null;
let mockToken = 'at';
let mockSessionError: { message: string } | null = null;
/** While set, reading the stored session hangs until it resolves. */
let mockSessionGate: Promise<void> | null = null;
const mockExchange = jest.fn();
const mockSetSession = jest.fn();
const mockSave = jest.fn();
const mockLocalSignOut = jest.fn();
jest.mock('../supabase/client', () => ({
  supabase: {
    auth: {
      getSession: async () => {
        await mockSessionGate;
        return {
          data: {
            session:
              mockUser && !mockSessionError ? { access_token: mockToken, user: mockUser } : null,
          },
          error: mockSessionError,
        };
      },
      setSession: (...a: unknown[]) => mockSetSession(...a),
      signOut: (...a: unknown[]) => mockLocalSignOut(...a),
    },
  },
  authRequest: (method: string, _path: string, body: object) =>
    method === 'PUT' ? mockSave(body) : mockExchange(body),
}));

const mockSignOut = jest.fn();
/** The user AuthProvider shows, which lags behind the stored session. */
let mockShownId: string | null = null;
jest.mock('./AuthProvider', () => ({
  useAuth: () => ({
    // Reported to the link flow, as the real one is (AuthProvider.test.tsx).
    signOut: () =>
      jest
        .requireActual<typeof import('./setPasswordSession')>('./setPasswordSession')
        .trackAuthChange((async () => mockSignOut())()),
    userId: mockShownId,
  }),
}));

const PAT: User = { id: 'u-pat', email: 'pat@example.com' };
const SAM: User = { id: 'u-sam', email: 'sam@example.com' };
const LEE: User = { id: 'u-lee', email: 'lee@example.com' };
/** What the server knows; a link itself names nobody. */
const accounts = new Map<string, User>();
const tokenFor = (user: User) =>
  `h.${Buffer.from(JSON.stringify({ session_id: `s-${user.id}` })).toString('base64url')}.s`;
const linkFor = (user: User) =>
  `worklog://set-password#access_token=${tokenFor(user)}&refresh_token=refresh-${user.id}&type=invite`;
const ERROR_LINK = 'worklog://set-password#error=access_denied';
const REFUSED = { status: 400, body: { code: 'refresh_token_not_found' } };
const OFFLINE = { status: 0, body: null };

const setWork = (pending: number, parked = 0) =>
  syncStatusHub.setCounter(async () => ({ pending, parked }));

/** A device database holding `count` unsent changes made by `ownerUserId`. */
const setDeviceQueue = (count: number, ownerUserId: string | null) =>
  syncStatusHub.attachEngine(
    // The engine's own figures: still at their starting zero.
    { getState: () => IDLE_SYNC_STATE, subscribe: () => () => {} },
    async () => ({ count, ownerUserId }),
  );

const ui = () => (
  <ThemeProvider>
    <SetPasswordScreen />
  </ThemeProvider>
);
/** Keeps the sign-in itself waiting, until the returned function is called. */
function holdSetSession(): () => void {
  let finish!: () => void;
  const gate = new Promise<void>((r) => (finish = r));
  const answer = mockSetSession.getMockImplementation();
  mockSetSession.mockImplementationOnce(async (...a: unknown[]) => {
    await gate;
    return answer?.(...a);
  });
  return finish;
}
const at = (id: string) => screen.findByTestId(`set-password-${id}`);
const has = (id: string) => screen.queryByTestId(`set-password-${id}`) !== null;
const tap = (id: string) =>
  act(async () => void fireEvent.press(screen.getByTestId(`set-password-${id}`)));

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  clearLink();
  mockShownId = null;
  setWork(0);
  mockUser = PAT;
  mockToken = 'at';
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
      body: { access_token: tokenFor(user), refresh_token: `new-refresh-${user.id}`, user },
    };
  });
  mockSetSession.mockImplementation(async ({ access_token, refresh_token }: Tokens) => {
    mockUser = accounts.get(refresh_token.replace('new-refresh-', '')) ?? null;
    mockToken = access_token;
    return { data: { user: mockUser, session: { access_token } }, error: null };
  });
  mockSave.mockResolvedValue({ status: 200, body: {} });
  mockLocalSignOut.mockImplementation(async () => {
    mockUser = null;
    return { error: null };
  });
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
      [{ access_token: tokenFor(LEE), refresh_token: 'new-refresh-u-lee' }],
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
    mockShownId = PAT.id;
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
  ['nobody is signed in', null, 0],
  ['the same user is signed in, whatever is waiting to be sent', SAM, 3],
])('goes straight to the form when %s', async (_label, user, pending) => {
  mockUser = user;
  setWork(pending);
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

  it('is the one that gets applied', async () => {
    mockUser = null;
    await openBoth(linkFor(LEE));
    await at('input');
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText('This password is for lee@example.com.')).toBeTruthy();
  });

  it('is not applied over the first when that one is already being signed in', async () => {
    mockUser = null;
    const finish = holdSetSession();
    const view = render(ui());
    await waitFor(() => expect(mockSetSession).toHaveBeenCalled());
    mockUrl = linkFor(LEE);
    view.rerender(ui());
    await act(async () => finish());
    await at('input');
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText('This password is for sam@example.com.')).toBeTruthy();
  });

  it('replaces it when it is an error link', async () => {
    await openBoth(ERROR_LINK);
    expect(has('error')).toBe(true);
    expect(has('continue')).toBe(false);
  });
});

describe('a link the user walked away from while it was being checked', () => {
  const ANSWER = {
    status: 200,
    body: { access_token: tokenFor(SAM), refresh_token: 'new-refresh-u-sam', user: SAM },
  };
  let finishExchange: (v: unknown) => void;
  beforeEach(() => {
    mockUser = null;
    mockExchange.mockReturnValueOnce(new Promise((r) => (finishExchange = r)));
  });

  it.each([ANSWER, OFFLINE, REFUSED])('changes nothing when %j comes late', async (answer) => {
    render(ui());
    await at('sign-in');
    await tap('sign-in');
    await act(async () => finishExchange(answer));
    expect(mockSetSession).not.toHaveBeenCalled();
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it('does not hold up the next one, or touch it when it answers at last', async () => {
    const view = render(ui());
    await tap('sign-in');
    view.unmount();
    mockUrl = linkFor(LEE);
    render(ui());
    await at('input');
    await act(async () => finishExchange(ANSWER));
    expect(mockSetSession).toHaveBeenCalledTimes(1);
    expect(screen.getByText('This password is for lee@example.com.')).toBeTruthy();
  });

  it.each([
    ['nobody was signed in', null, 1],
    ['it was for the user who was signed in anyway', SAM, 0],
  ])('is undone if the sign-in was already under way and %s', async (_label, user, undone) => {
    mockUser = user && { ...user };
    const finish = holdSetSession();
    render(ui());
    await act(async () => finishExchange(ANSWER));
    await tap('sign-in');
    await act(async () => finish());
    expect(mockLocalSignOut).toHaveBeenCalledTimes(undone);
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });
});

it('a sign-in nobody is waiting for is undone before the next link is signed in', async () => {
  mockUser = null;
  const finish = holdSetSession();
  let finishUndo!: () => void;
  mockLocalSignOut.mockImplementationOnce(
    () => new Promise<void>((r) => (finishUndo = () => ((mockUser = null), r()))),
  );
  render(ui());
  await waitFor(() => expect(mockSetSession).toHaveBeenCalled());
  await tap('sign-in');
  mockUrl = linkFor(LEE);
  await act(async () => screen.rerender(ui()));
  await act(async () => finish());
  expect(mockLocalSignOut).toHaveBeenCalledTimes(1);
  expect(mockSetSession).toHaveBeenCalledTimes(1);
  await act(async () => finishUndo());
  expect(screen.getByText('This password is for lee@example.com.')).toBeTruthy();
  expect(mockUser).toBe(LEE);
});

describe('going back instead of tapping a button', () => {
  it.each([
    ['the question', PAT, 'continue'],
    ['the form', null, 'input'],
  ])('forgets the link behind %s', async (_label, user, id) => {
    mockUser = user;
    render(ui());
    await at(id);
    act(() => mockGoBack());
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it('keeps it when the app was only rebuilt', async () => {
    const view = render(ui());
    await at('continue');
    view.unmount();
    render(ui());
    expect(has('continue')).toBe(true);
  });
});

describe('when the signed-in user changes underneath the screen', () => {
  const show = async (id: string | null) => {
    mockShownId = id;
    await act(async () => screen.rerender(ui()));
  };

  it.each([
    ['signs out', null],
    ['is replaced', LEE.id],
  ])('a question about a user who %s is dropped', async (_label, next) => {
    mockShownId = PAT.id;
    render(ui());
    await at('continue');
    await show(next);
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
    expect(mockReplace).toHaveBeenCalledWith('/');
  });

  it.each([
    ['signs out', null],
    ['is replaced', LEE.id],
  ])('a form for a user who %s is dropped', async (_label, next) => {
    mockUser = null;
    render(ui());
    await at('input');
    await show(SAM.id);
    expect(has('input')).toBe(true);
    await show(next);
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it('a question stays when that user is only now loading', async () => {
    render(ui());
    await at('continue');
    await show(PAT.id);
    expect(has('continue')).toBe(true);
  });

  it('our own sign-out does not count, even one that could not finish', async () => {
    mockShownId = PAT.id;
    render(ui());
    await at('continue');
    mockSignOut.mockImplementation(async () => {
      mockShownId = null; // offline: gone on screen, still stored
      screen.rerender(ui());
    });
    await tap('continue');
    expect(screen.getByText(/You're signed out on this device/)).toBeTruthy();
    await show(PAT.id); // the stored session came back with the connection
    expect(screen.queryByText(/You're signed out on this device/)).toBeNull();
    expect(has('continue')).toBe(true);
  });
});

describe('a sign-out that never answers', () => {
  let finishSignOut: () => void;
  beforeEach(async () => {
    mockShownId = PAT.id;
    render(ui());
    await at('continue');
    jest.useFakeTimers({ doNotFake: ['setImmediate'] }); // `act` itself needs that one
    mockSignOut.mockReturnValueOnce(
      // auth-js removes whatever session is stored when it ends, not when it began.
      new Promise<void>((r) => (finishSignOut = () => ((mockUser = null), r()))),
    );
    await tap('continue');
  });
  afterEach(async () => {
    await act(async () => finishSignOut());
    jest.useRealTimers();
  });

  it('can be cancelled', async () => {
    await tap('cancel');
    expect(mockReplace).toHaveBeenCalledWith('/');
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it('is given up on, and says so', async () => {
    await act(async () => void jest.advanceTimersByTime(15_000));
    expect(screen.getByText(/Couldn't sign you out/)).toBeTruthy();
    expect(screen.getByTestId('set-password-continue')).toBeEnabled();
    expect(mockSetSession).not.toHaveBeenCalled();

    mockShownId = null; // it went through after all
    await act(async () => screen.rerender(ui()));
    expect(screen.getByText(/You're signed out on this device/)).toBeTruthy();
  });

  it('is the one a retry waits for, so it cannot end the new session', async () => {
    await act(async () => void jest.advanceTimersByTime(15_000));
    await tap('continue');
    expect(mockSignOut).toHaveBeenCalledTimes(1);
    expect(mockSetSession).not.toHaveBeenCalled();
    await act(async () => finishSignOut());
    expect(has('input')).toBe(true);
    expect(mockUser).toBe(SAM);
  });

  it('holds back a link opened after Cancel, until it ends', async () => {
    await tap('cancel');
    mockUser = null; // nobody to ask about
    mockUrl = linkFor(LEE);
    await act(async () => screen.rerender(ui()));
    expect(mockSetSession).not.toHaveBeenCalled();
    await act(async () => finishSignOut());
    expect(has('input')).toBe(true);
    expect(mockUser).toBe(LEE);
  });

  it('does not hold a link back for ever without a word', async () => {
    await tap('cancel');
    mockUser = null;
    mockUrl = linkFor(LEE);
    await act(async () => screen.rerender(ui()));
    await act(async () => void jest.advanceTimersByTime(15_000));
    expect(has('unchecked')).toBe(true);
    expect(mockSetSession).not.toHaveBeenCalled();
  });
});

describe('an error link', () => {
  it.each([
    ['the question', () => {}, 'continue'],
    ['the blocked screen', () => setWork(1), 'blocked'],
    ['the retry', () => void mockExchange.mockResolvedValueOnce(OFFLINE), 'unchecked'],
  ])('does not push aside %s', async (_label, arrange, id) => {
    arrange();
    render(ui());
    await at(id);
    mockUrl = ERROR_LINK;
    await act(async () => screen.rerender(ui()));
    expect(has(id)).toBe(true);
  });
});

describe('links that come through the confirm screen', () => {
  it('are passed on when the app was already running', () => {
    mockUrl = linkFor(SAM).replace('set-password', 'confirm');
    render(
      <ThemeProvider>
        <ConfirmScreen />
      </ThemeProvider>,
    );
    expect(mockReplace).toHaveBeenCalledWith('/set-password');
    expect(takeAuthFragment()).toBe(linkFor(SAM).split('#')[1]);
  });

  it('do not hide a newer link', async () => {
    mockUrl = linkFor(SAM).replace('set-password', 'confirm');
    stashAuthFragment(linkFor(SAM).split('#')[1]);
    render(ui());
    await at('continue');
    expect(screen.getByText(/sam@example\.com/)).toBeTruthy();
    mockUrl = linkFor(LEE);
    screen.rerender(ui());
    await waitFor(() => expect(screen.getByText(/lee@example\.com/)).toBeTruthy());
  });
});

describe("unsent work in the device's database", () => {
  let detach: () => void;
  afterEach(() => detach());

  it("holds back someone else's link when nobody is signed in, and names no one", async () => {
    mockUser = null;
    detach = setDeviceQueue(2, PAT.id);
    render(ui());
    await at('blocked');
    expect(screen.getByText(/work from another account.*Sign in to that account/i)).toBeTruthy();
    expect(screen.queryByText(/@example\.com/)).toBeNull();
    expect(has('unsent')).toBe(false);
    expect(mockSetSession).not.toHaveBeenCalled();
    await tap('retry');
    expect(has('blocked')).toBe(true);
    await tap('sign-in');
    expect(mockReplace).toHaveBeenCalledWith('/(auth)/login');
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  it.each([
    ['it is their own', 2, SAM.id],
    ['there is none', 0, PAT.id],
  ])('lets the link through when nobody is signed in and %s', async (_label, count, owner) => {
    mockUser = null;
    detach = setDeviceQueue(count, owner);
    render(ui());
    await at('input');
  });

  it('blocks a switch although the engine still reports zero', async () => {
    detach = setDeviceQueue(1, PAT.id);
    render(ui());
    await at('blocked');
    expect(mockSetSession).not.toHaveBeenCalled();
  });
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

  it('is not shown again for a link that has been used', async () => {
    await openForm();
    await save();
    expect(JSON.stringify(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys()))).toContain(
      's-u-sam',
    );
    screen.unmount();
    mockReplace.mockClear();
    mockExchange.mockClear();

    render(ui()); // Android hands the old link in again after ending the app
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/'));
    expect(has('input')).toBe(false);
    expect(mockExchange).not.toHaveBeenCalled();
    expect(getLinkPhase()).toEqual({ kind: 'idle' });
  });

  describe('when the save ends after the user has left', () => {
    let finishSave: (v: unknown) => void;
    beforeEach(async () => {
      await openForm();
      mockSave.mockReturnValueOnce(new Promise((r) => (finishSave = r)));
      await save();
      act(() => mockGoBack());
      mockReplace.mockClear();
    });

    it.each([
      ['saved', { status: 200, body: {} }],
      ['refused', { status: 403, body: {} }],
      ['lost', OFFLINE],
    ])('leaves a newer link alone (%s)', async (_label, answer) => {
      mockUrl = linkFor(LEE);
      await act(async () => screen.rerender(ui()));
      expect(has('continue')).toBe(true);
      await act(async () => finishSave(answer));
      expect(mockReplace).not.toHaveBeenCalled();
      expect(screen.getByText(/lee@example\.com/)).toBeTruthy();
      expect(has('error')).toBe(false);
    });

    it('goes nowhere, but still counts the link as used', async () => {
      await act(async () => finishSave({ status: 200, body: {} }));
      expect(mockReplace).not.toHaveBeenCalled();
      expect(getLinkPhase()).toEqual({ kind: 'idle' });
      expect(await AsyncStorage.getItem('finishedLinks')).toContain('s-u-sam');
    });

    it('does not call the link a problem', async () => {
      await act(async () => finishSave({ status: 403, body: {} }));
      expect(getLinkPhase()).toEqual({ kind: 'idle' });
    });
  });

  it('is shown again for a link whose password was never saved', async () => {
    await openForm();
    screen.unmount();
    clearLink();
    render(ui());
    await at('input');
  });

  it('announces what went wrong', async () => {
    await openForm();
    mockSave.mockResolvedValue(OFFLINE);
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent(/Couldn't set your password/);
    mockSave.mockResolvedValue({ status: 403, body: {} });
    await save();
    expect(screen.getByRole('alert')).toHaveTextContent(/no longer valid/);
    expect(has('sign-in')).toBe(true);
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

/**
 * Set-password screen — invite AND signup-confirmation deep links land here
 * (ported from PunchLog's app/set-password.tsx):
 * `worklog://set-password#access_token=…&refresh_token=…&type=…`.
 * Password recovery no longer lands here: `resetPassword` (AuthProvider)
 * points at the site's `/welcome` instead, which exchanges the emailed
 * token_hash on a button tap so a mail scanner's GET can't burn it, then
 * lets the user choose a new password in the browser. `type=recovery`
 * handling below is kept for legacy access_token-style links already in
 * flight. Signup confirmations arrive here because registration is
 * invite-style — no password is collected at sign-up; this screen is where
 * it's chosen.
 *
 * Besides the deep link, the auth fragment can arrive from app/confirm.tsx
 * via the module-scoped one-shot in src/auth/pendingAuthLink.ts. It is NOT a
 * route param: that would put a live access token in the query string
 * (browser history + Referer on the Expo web build). The stashed fragment,
 * when present, wins over `useLinkingURL()`, which fires no event after an
 * in-app `router.replace`.
 *
 * This is only a view: what the link is doing lives in src/auth/linkFlow.ts,
 * because this screen is unmounted and rebuilt part-way through a sign-in. If
 * someone ELSE is signed in, nothing is applied until they choose to sign out.
 *
 * Deliberately a TOP-LEVEL route: the (auth) group bounces authed users to
 * the tabs, and `setSession` makes the caller authed the moment the tokens
 * are applied — inside (auth) this screen would be yanked away mid-flow.
 * Requires a dev/production build (custom scheme links don't reach Expo Go).
 */
import { useNavigation, useRouter } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useLinkingURL } from 'expo-linking';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import {
  checkPasswordStrength,
  clearLink,
  displayableEmail,
  getLinkPhase,
  hasUnsentWork,
  noteUser,
  openLink,
  rejectLink,
  rememberFinishedLink,
  retryLink,
  switchAccount,
  takeAuthFragment,
  updateAuthPassword,
  useAuth,
  useLinkPhase,
  validatePasswordChoice,
} from '../src/auth';
import { BrandMark } from '../src/components/BrandMark';
import { ConfirmSheet } from '../src/components/ConfirmSheet';
import { PrimaryButton } from '../src/components/PrimaryButton';
import { useTheme } from '../src/theme';

const SWITCH_ERROR_COPY = {
  signedOut:
    "You're signed out on this device, but we couldn't open the link. Connect to the internet, then try again. You'll also need a connection to sign back in.",
  failed: "Couldn't sign you out. Check your connection and try again.",
} as const;

export default function SetPasswordScreen() {
  const router = useRouter();
  const navigation = useNavigation();
  const { signOut, userId } = useAuth();
  // Not useURL(): it starts null and only hears LATER url events, so when the
  // app is already running it misses the link that opened this screen and
  // returns the stale launch URL instead.
  const url = useLinkingURL();
  const { colors, error: errorColor, fonts, radii } = useTheme();

  // The confirm.tsx shim hands the auth fragment over in module scope (see
  // pendingAuthLink). Read it exactly once per mount and prefer it over
  // useLinkingURL(), which fires no event after an in-app router.replace.
  // A ref sentinel, NOT useState(() => takeAuthFragment()): a state initializer
  // must be pure, and React's dev/StrictMode double-invocation would consume
  // the one-shot fragment on the throwaway call and leave null behind —
  // silently breaking the very hand-off this exists for.
  const stashedRef = useRef<string | null | undefined>(undefined);
  if (stashedRef.current === undefined) stashedRef.current = takeAuthFragment();
  const stashedFragment = stashedRef.current;
  // Only until another link arrives while this screen stays open.
  const firstUrlRef = useRef(url);
  const linkUrl =
    stashedFragment && url === firstUrlRef.current
      ? `worklog://set-password#${stashedFragment}`
      : url;

  const phase = useLinkPhase();
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const savingRef = useRef(false);

  // Going back, by swipe or button, is leaving. Not on unmount: the rebuild that
  // a sign-in causes unmounts this screen too, and must find the link again.
  useEffect(() => navigation.addListener('beforeRemove', clearLink), [navigation]);
  useEffect(() => {
    if (noteUser(userId)) router.replace('/');
  }, [userId, router]);
  useEffect(() => {
    // A check that finished while the app was being rebuilt had no queue to count.
    if (getLinkPhase().kind === 'blocked') void retryLink();
  }, []);
  useEffect(() => openLink(linkUrl), [linkUrl]);
  useEffect(() => {
    if (phase.kind !== 'finished') return;
    clearLink();
    router.replace('/');
  }, [phase.kind, router]);

  /** Leave for good. Cleared first, or app/index.tsx would come straight back. */
  const leave = (href: '/' | '/(auth)/login') => {
    clearLink();
    router.replace(href);
  };

  // The way out for someone who opened a link that isn't theirs: until a password
  // is saved, app/index.tsx keeps coming back to this form.
  const [notMineMessage, setNotMineMessage] = useState('');
  const [isAskingNotMine, setIsAskingNotMine] = useState(false);
  const [isLeaving, setIsLeaving] = useState(false);
  const onNotMine = async () => {
    const isWorkAtRisk = await hasUnsentWork();
    setNotMineMessage(
      `You'll be signed out of ${accountEmail ?? 'this account'}. If it is your account, go back and choose a password instead. This link may not work again, so you could need a new one to get in.${
        isWorkAtRisk ? " Work on this device that hasn't been sent yet could be lost." : ''
      }`,
    );
    setIsAskingNotMine(true);
  };
  const onConfirmNotMine = async () => {
    setIsAskingNotMine(false);
    setIsLeaving(true);
    // Before the sign-out, which rebuilds the app at app/index.tsx.
    clearLink();
    await signOut();
    router.replace('/');
  };

  // What the form shows and what Save is held to: one object, so they can't differ.
  const account = phase.kind === 'ready' ? phase.account : null;
  const accountEmail = displayableEmail(account?.email);

  const onSave = async () => {
    // Ref, not the isSaving state: a second tap in the same tick can run
    // before React has flushed setIsSaving(true), and a double PUT 401s the
    // second call — surfacing "this link is no longer valid" over a save that
    // actually succeeded.
    if (savingRef.current || phase.kind !== 'ready') return;
    savingRef.current = true;
    // Once the user has left, the answer is no longer theirs to act on: the screen
    // may be showing a newer link, or be gone.
    const hasLeft = () => getLinkPhase() !== phase;
    setFormError(null);
    try {
      // Registration collects no password, so this is the ONLY place an app
      // user chooses a credential. The gate lives in src/auth/passwordChoice
      // so it can be tested — tests may not live under app/.
      const choice = validatePasswordChoice(password, confirm);
      if (choice.kind === 'error') {
        setFormError(choice.message);
        return;
      }
      setIsSaving(true);
      const result = await updateAuthPassword(password, phase.account.userId);
      if (result.kind === 'ok') void rememberFinishedLink(phase.sessionId);
      if (hasLeft()) return;
      switch (result.kind) {
        case 'ok':
          // Through app/index.tsx, not straight to the tabs — it's the single
          // place that gates on the welcome-seen flag.
          leave('/');
          return;
        case 'expired':
          // Retrying cannot work — the link is spent. Send them to the one
          // path that can still get them a password.
          rejectLink('This link is no longer valid.');
          return;
        case 'otherAccount':
          rejectLink("A different account is signed in now, so your password wasn't saved.");
          return;
        case 'rejected':
          setFormError(result.message);
          return;
        case 'failed':
          setFormError("Couldn't set your password. Check your connection and try again.");
          return;
      }
    } catch {
      // updateAuthPassword is contracted to resolve, not throw, but if that
      // ever changes the user must see a retryable error rather than a frozen
      // screen.
      if (!hasLeft())
        setFormError("Couldn't set your password. Check your connection and try again.");
    } finally {
      // Both flags, on EVERY path — including a throw. setIsSaving used to sit
      // after the await, so a rejected promise left the button disabled for
      // good: the exact dead end this guard exists to avoid causing.
      setIsSaving(false);
      savingRef.current = false;
    }
  };

  const inputStyle = [
    styles.input,
    { backgroundColor: colors.surface2, borderColor: colors.border, color: colors.text },
    { fontFamily: fonts.ui.regular },
  ];

  const liveStrength = password.length > 0 ? checkPasswordStrength(password) : null;

  const isRecovery = phase.kind === 'ready' && phase.linkType === 'recovery';
  const title =
    phase.kind === 'invalid'
      ? 'Link problem'
      : phase.kind === 'blocked'
        ? 'Finish sending your work first'
        : phase.kind === 'otherAccount'
          ? 'Switch accounts?'
          : isRecovery
            ? 'Reset your password'
            : 'Welcome to WorkLog';
  const readyCopy = isRecovery
    ? 'Choose a new password for your account.'
    : 'Choose a password to finish setting up your account.';

  const copyStyle = [styles.copy, { color: colors.muted, fontFamily: fonts.ui.regular }];
  const linkEmail =
    phase.kind === 'otherAccount' || phase.kind === 'blocked'
      ? displayableEmail(phase.link.account.email)
      : null;
  const otherAccountLine = linkEmail
    ? `This link is for a different account, ${linkEmail}.`
    : "This link is for a different account. We can't show its email address.";

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.bg }]} edges={['top', 'bottom']}>
      <StatusBar style={colors.scheme === 'dark' ? 'light' : 'dark'} />
      {/* Scrolls so large text can't push the buttons off a small screen. */}
      <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
        <View style={styles.lockup}>
          <BrandMark size={64} />
        </View>
        <Text style={[styles.title, { color: colors.text, fontFamily: fonts.ui.extrabold }]}>
          {title}
        </Text>

        {/* 'waiting' needs its own escape: a link that arrives without a
            parseable fragment (already-consumed one-shot token, a stale warm
            start) would otherwise pin the user here with nothing to tap. */}
        {phase.kind === 'idle' || phase.kind === 'checking' || phase.kind === 'finished' ? (
          <>
            <Text style={[styles.copy, { color: colors.muted, fontFamily: fonts.ui.regular }]}>
              {isLeaving
                ? 'Signing you out…'
                : phase.kind === 'checking'
                  ? 'Checking your link…'
                  : 'Open the link from your email on this phone to set your password.'}
            </Text>
            <Pressable
              testID="set-password-sign-in"
              accessibilityRole="button"
              onPress={() => leave('/(auth)/login')}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.accent, borderRadius: radii.button },
                pressed && styles.pressed,
              ]}
            >
              <Text
                style={[styles.buttonText, { color: colors.accentInk, fontFamily: fonts.ui.bold }]}
              >
                Go to sign in
              </Text>
            </Pressable>
          </>
        ) : null}

        {phase.kind === 'invalid' ? (
          <>
            <Text
              testID="set-password-error"
              accessibilityRole="alert"
              accessibilityLiveRegion="polite"
              style={[styles.copy, { color: colors.muted, fontFamily: fonts.ui.regular }]}
            >
              {phase.message} Request a new reset link from the sign-in screen, or ask your
              superintendent for a fresh invite.
            </Text>
            <Pressable
              testID="set-password-sign-in"
              accessibilityRole="button"
              onPress={() => leave('/(auth)/login')}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.accent, borderRadius: radii.button },
                pressed && styles.pressed,
              ]}
            >
              <Text
                style={[styles.buttonText, { color: colors.accentInk, fontFamily: fonts.ui.bold }]}
              >
                Go to sign in
              </Text>
            </Pressable>
          </>
        ) : null}

        {phase.kind === 'unchecked' ? (
          <>
            <Text testID="set-password-unchecked" style={copyStyle}>
              {"Couldn't check this link. Check your connection and try again."}
            </Text>
            <PrimaryButton
              testID="set-password-retry"
              label="Try again"
              busy={phase.isBusy}
              onPress={() => void retryLink()}
            />
            <SecondaryButton
              testID="set-password-cancel"
              label="Cancel"
              onPress={() => leave('/')}
            />
          </>
        ) : null}

        {phase.kind === 'blocked' ? (
          <>
            <Text testID="set-password-blocked" style={copyStyle}>
              {userId
                ? `${otherAccountLine} We can't open it yet, because this device may still have work from your account that hasn't been sent. Switching accounts now would delete that work.`
                : "We can't open this link yet. Work from another account may still be waiting on this phone, and opening the link would delete it. Sign in to that account and let it send first."}
            </Text>
            <Text style={copyStyle}>
              {userId
                ? "When everything has been sent, or you've removed what can't be, tap Try again. If you tap Cancel or WorkLog closes before then, you may need to ask for a new link."
                : 'Then open the link from your email again. It may not work a second time, so you may need to ask for a new one.'}
            </Text>
            <PrimaryButton
              testID="set-password-retry"
              label="Try again"
              busy={phase.isBusy}
              onPress={() => void retryLink()}
            />
            {userId ? (
              <SecondaryButton
                testID="set-password-unsent"
                label="See unsent work"
                onPress={() => router.push('/settings/sync')}
              />
            ) : (
              <SecondaryButton
                testID="set-password-sign-in"
                label="Go to sign in"
                onPress={() => leave('/(auth)/login')}
              />
            )}
            <SecondaryButton
              testID="set-password-cancel"
              label="Cancel"
              onPress={() => leave('/')}
            />
          </>
        ) : null}

        {phase.kind === 'otherAccount' ? (
          <>
            <Text testID="set-password-switch" style={copyStyle}>
              {phase.error === 'signedOut'
                ? otherAccountLine
                : `${
                    phase.currentEmail
                      ? `You're signed in as ${phase.currentEmail}.`
                      : "You're already signed in."
                  } ${otherAccountLine} To use it, sign out first.`}
            </Text>
            <Text style={copyStyle}>
              If you weren&apos;t expecting this link, tap Cancel. If you want it later, you may
              need to ask for a new one.
            </Text>
            {phase.error ? (
              <Text
                testID="set-password-error"
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                style={[styles.copy, { color: errorColor, fontFamily: fonts.ui.medium }]}
              >
                {SWITCH_ERROR_COPY[phase.error]}
              </Text>
            ) : null}
            <PrimaryButton testID="set-password-cancel" label="Cancel" onPress={() => leave('/')} />
            <SecondaryButton
              testID="set-password-continue"
              label="Sign out and continue"
              busy={phase.isBusy}
              onPress={() => void switchAccount(signOut)}
            />
          </>
        ) : null}

        {phase.kind === 'ready' ? (
          <>
            <Text style={[styles.copy, { color: colors.muted, fontFamily: fonts.ui.regular }]}>
              {readyCopy}
            </Text>
            <Text
              testID="set-password-account"
              style={[styles.copy, { color: colors.text, fontFamily: fonts.ui.medium }]}
            >
              {accountEmail
                ? `This password is for ${accountEmail}.`
                : "We can't show this account's email address. Only set a password if you trust whoever sent this link."}
            </Text>
            <TextInput
              testID="set-password-input"
              accessibilityLabel="New password"
              value={password}
              onChangeText={setPassword}
              placeholder="New password"
              placeholderTextColor={colors.faint}
              secureTextEntry
              autoCapitalize="none"
              editable={!isSaving}
              style={inputStyle}
            />
            {/* Progressive feedback, matching the website's meter — otherwise
                the strength floor only ever surfaces as a rejection after the
                user has committed to a password. */}
            {liveStrength ? (
              <Text
                testID="set-password-strength"
                accessibilityLiveRegion="polite"
                style={[styles.copy, { color: colors.muted, fontFamily: fonts.ui.regular }]}
              >
                Strength: {liveStrength.label}
                {liveStrength.suggestion ? ` — ${liveStrength.suggestion}` : ''}
              </Text>
            ) : null}
            <TextInput
              testID="set-password-confirm-input"
              accessibilityLabel="Confirm password"
              value={confirm}
              onChangeText={setConfirm}
              placeholder="Confirm password"
              placeholderTextColor={colors.faint}
              secureTextEntry
              autoCapitalize="none"
              editable={!isSaving}
              style={inputStyle}
            />
            {formError ? (
              <Text
                testID="set-password-error"
                accessibilityRole="alert"
                accessibilityLiveRegion="polite"
                style={[styles.error, { color: errorColor, fontFamily: fonts.ui.medium }]}
              >
                {formError}
              </Text>
            ) : null}
            <Pressable
              testID="set-password-submit"
              accessibilityRole="button"
              accessibilityLabel="Save password"
              disabled={isSaving}
              onPress={() => void onSave()}
              style={({ pressed }) => [
                styles.button,
                { backgroundColor: colors.accent, borderRadius: radii.button },
                pressed && styles.pressed,
                isSaving && styles.disabled,
              ]}
            >
              {isSaving ? (
                <ActivityIndicator color={colors.accentInk} />
              ) : (
                <Text
                  style={[
                    styles.buttonText,
                    { color: colors.accentInk, fontFamily: fonts.ui.bold },
                  ]}
                >
                  Save password
                </Text>
              )}
            </Pressable>
            <SecondaryButton
              testID="set-password-not-mine"
              label="Not my account"
              disabled={isSaving}
              onPress={() => void onNotMine()}
            />
          </>
        ) : null}
      </ScrollView>
      <ConfirmSheet
        visible={isAskingNotMine}
        testID="set-password-not-mine"
        title="Sign out of this account?"
        message={notMineMessage}
        confirmLabel="Sign out"
        cancelLabel="Go back"
        onConfirm={() => void onConfirmNotMine()}
        onClose={() => setIsAskingNotMine(false)}
      />
    </SafeAreaView>
  );
}

/** The quieter choice under a PrimaryButton. */
function SecondaryButton({
  label,
  testID,
  disabled = false,
  busy = false,
  onPress,
}: {
  readonly label: string;
  readonly testID: string;
  readonly disabled?: boolean;
  readonly busy?: boolean;
  readonly onPress: () => void;
}) {
  const { colors, fonts, radii } = useTheme();
  const isBlocked = disabled || busy;
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isBlocked, busy }}
      disabled={isBlocked}
      onPress={onPress}
      style={({ pressed }) => [
        styles.secondary,
        { borderColor: colors.border, borderRadius: radii.button },
        pressed && styles.pressed,
        isBlocked && styles.disabled,
      ]}
    >
      {busy ? (
        <ActivityIndicator color={colors.text} />
      ) : (
        <Text style={[styles.buttonText, { color: colors.text, fontFamily: fonts.ui.bold }]}>
          {label}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  body: { flexGrow: 1, justifyContent: 'center', padding: 24, gap: 14 },
  lockup: { alignItems: 'center', marginBottom: 4 },
  title: { fontSize: 24, letterSpacing: -0.3 },
  copy: { fontSize: 14.5, lineHeight: 21 },
  input: { height: 50, borderRadius: 14, borderWidth: 1, paddingHorizontal: 14, fontSize: 15 },
  error: { fontSize: 13 },
  button: { height: 50, alignItems: 'center', justifyContent: 'center', marginTop: 4 },
  secondary: { minHeight: 50, alignItems: 'center', justifyContent: 'center', borderWidth: 1 },
  buttonText: { fontSize: 16 },
  pressed: { opacity: 0.85 },
  disabled: { opacity: 0.7 },
});

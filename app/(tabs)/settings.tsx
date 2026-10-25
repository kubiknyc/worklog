/**
 * Settings. The tab bar already titles this screen, so it carries no heading of
 * its own — it used to render "Settings — M2", leaking an internal milestone
 * name to users (#20). Rows are top-aligned so the list grows downward as
 * settings are added.
 *
 * The account block is a store-submission requirement, not a nicety: App Store
 * Review 5.1.1(v) obliges any app supporting account creation to offer account
 * deletion from inside the app, and WorkLog registers companies from
 * `(auth)/register`. `AuthProvider` has carried `signOut`/`deleteAccount`
 * since M0, but until now no screen called either, so neither was reachable.
 *
 * Deletion is server-authoritative: `deleteAccount()` invokes the
 * `delete-account` edge function, which resolves the caller from the session
 * JWT and refuses with a plain-language message when deletion must not proceed
 * (e.g. the caller is a company's only administrator). That message is shown
 * verbatim — the user needs to know *why* it was refused, and generic "try
 * again" copy would be wrong advice for a refusal that cannot succeed unaided.
 *
 * "Projects" (T23) is the persistent route to switching job sites and to
 * creating another project — see `app/project/switch.tsx`.
 */
import { router } from 'expo-router';
import { useCallback, useState } from 'react';
import { Linking, View } from 'react-native';

import { useAuth } from '../../src/auth';
import { deleteAccountMessage } from '../../src/auth/soloCompany';
import { useDeleteAccountWarning } from '../../src/auth/useDeleteAccountWarning';
import { ConfirmSheet, SheetRow } from '../../src/components';
import { PRIVACY_URL, TERMS_URL } from '../../src/lib/legal';
import { useActiveProject } from '../../src/project';
import { useTheme } from '../../src/theme';

export default function SettingsScreen() {
  const { colors, sizes } = useTheme();
  const { signOut, deleteAccount } = useAuth();
  const { activeProjectId } = useActiveProject();

  const [signOutOpen, setSignOutOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  // Guards the double-tap: deletion is a network round-trip, and the sheet
  // stays up until it resolves so a refusal is read in place.
  const [deleting, setDeleting] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);
  const deleteWarning = useDeleteAccountWarning(deleteOpen);

  const handleSignOut = useCallback(() => {
    setSignOutOpen(false);
    void signOut();
  }, [signOut]);

  const handleDelete = useCallback(() => {
    if (deleting) return;
    setDeleting(true);
    void (async () => {
      // null = deleted; the provider then signs this device out and the router
      // falls back to the (auth) stack. Anything else is a message to show.
      const message = await deleteAccount();
      setDeleting(false);
      if (message === null) return;
      setRefusal(message);
    })();
  }, [deleteAccount, deleting]);

  return (
    <View
      testID="screen-settings"
      style={{
        flex: 1,
        alignItems: 'center',
        backgroundColor: colors.bg,
        paddingTop: sizes.screenPad,
        gap: 16,
      }}
    >
      <View style={{ width: '100%', paddingHorizontal: sizes.screenPad, gap: 8 }}>
        {/* Always present (T23): the Today empty state is the only other way
            to reach /project/new, and it disappears once you have a project. */}
        <SheetRow
          testID="settings-projects-link"
          icon="business-outline"
          label="Projects"
          accessibilityLabel="Projects — switch or add a project"
          onPress={() => router.push('/project/switch')}
        />
        <SheetRow
          testID="settings-sync-link"
          icon="sync-outline"
          label="Sync queue"
          accessibilityLabel="Sync queue"
          onPress={() => router.push('/settings/sync')}
        />
        {activeProjectId ? (
          <SheetRow
            testID="settings-members-link"
            icon="people-outline"
            label="Project members"
            accessibilityLabel="Project members"
            onPress={() => router.push(`/project/${activeProjectId}/members`)}
          />
        ) : null}
        {/* System browser, never a web view — same treatment the register
            screen gives these two URLs (src/lib/legal.ts). */}
        <SheetRow
          testID="settings-terms-link"
          icon="document-text-outline"
          label="Terms of Service"
          accessibilityLabel="Terms of Service"
          onPress={() => void Linking.openURL(TERMS_URL).catch(() => {})}
        />
        <SheetRow
          testID="settings-privacy-link"
          icon="lock-closed-outline"
          label="Privacy Policy"
          accessibilityLabel="Privacy Policy"
          onPress={() => void Linking.openURL(PRIVACY_URL).catch(() => {})}
        />
        <SheetRow
          testID="settings-signout"
          icon="log-out-outline"
          label="Sign out"
          accessibilityLabel="Sign out"
          onPress={() => setSignOutOpen(true)}
        />
        <SheetRow
          testID="settings-delete-account"
          icon="trash-outline"
          label="Delete account"
          accessibilityLabel="Delete account"
          onPress={() => setDeleteOpen(true)}
        />
      </View>

      {/* Sign-out is confirmed too: it clears this account's local caches, and
          anything queued but undrained lives only on this device. */}
      <ConfirmSheet
        visible={signOutOpen}
        testID="settings-signout"
        title="Sign out?"
        message="Reports waiting to sync are stored on this device and will be cleared."
        confirmLabel="Sign out"
        cancelLabel="Cancel"
        onConfirm={handleSignOut}
        onClose={() => setSignOutOpen(false)}
      />

      {/* A refusal is shown in the sheet, not a toast: the toast clamps to two
          lines and vanishes after ~2.6s, which would cut off the reason. */}
      <ConfirmSheet
        visible={deleteOpen}
        testID="settings-delete-account"
        title={refusal ? "Can't delete your account" : 'Delete your account?'}
        message={refusal ?? deleteAccountMessage(deleteWarning)}
        confirmLabel={deleting ? 'Deleting…' : refusal ? 'Try again' : 'Delete account'}
        cancelLabel={refusal ? 'Close' : 'Cancel'}
        onConfirm={handleDelete}
        onClose={() => {
          if (!deleting) {
            setDeleteOpen(false);
            setRefusal(null);
          }
        }}
      />
    </View>
  );
}

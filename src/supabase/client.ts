/**
 * Supabase client (auth/data/storage).
 *
 * Reads public env vars injected by Expo at build time, plus the URL polyfill
 * required by supabase-js on React Native. Session tokens are persisted in the
 * device keychain via `expo-secure-store` (NOT AsyncStorage) — the refresh token
 * grants indefinite access, so it must not sit in cleartext where a rooted device
 * or an unencrypted backup can read it. On web there is no keychain, so the
 * online-only web build falls back to localStorage (supabase-js's own web
 * default); the router's Node render persists nothing.
 */
import 'react-native-url-polyfill/auto';

import { AppState, Platform } from 'react-native';
import { createClient } from '@supabase/supabase-js';

import { SecureStoreAdapter, WebStorageAdapter } from './storageAdapters';
import type { Database } from './types';

const supabaseUrl = process.env.EXPO_PUBLIC_SUPABASE_URL;
const supabaseAnonKey = process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Missing Supabase env vars. Set EXPO_PUBLIC_SUPABASE_URL and ' +
      'EXPO_PUBLIC_SUPABASE_ANON_KEY in your .env file (see .env.example).',
  );
}

export const supabase = createClient<Database>(supabaseUrl, supabaseAnonKey, {
  auth: {
    storage: Platform.OS === 'web' ? WebStorageAdapter : SecureStoreAdapter,
    autoRefreshToken: true,
    persistSession: true,
    // No URL-based session detection on native; deep-link auth lands later.
    detectSessionInUrl: false,
  },
});

/** React Native on Android never gives up on a request by itself. */
export const AUTH_REQUEST_TIMEOUT_MS = 15_000;

export interface AuthReply {
  /** HTTP status, or 0 when there was no readable answer (offline, a login wall, too slow). */
  readonly status: number;
  readonly body: unknown;
}

/**
 * One plain request to the auth server, for the two steps of the email-link flow
 * that must not touch the app's session: finding out whose tokens a link carries,
 * and saving a password with the exact token that was checked. The auth client
 * can do neither: it works on whatever session is stored at that moment, and a
 * second client would leave its browser listeners behind.
 */
export const authRequest = async (
  method: 'POST' | 'PUT',
  path: string,
  body: object,
  accessToken?: string,
): Promise<AuthReply> => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(`${supabaseUrl.replace(/\/+$/, '')}/auth/v1/${path}`, {
      method,
      headers: {
        apikey: supabaseAnonKey,
        Authorization: `Bearer ${accessToken ?? supabaseAnonKey}`,
        'Content-Type': 'application/json;charset=UTF-8',
        'X-Supabase-Api-Version': '2024-01-01', // as auth-js sends
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const answer: unknown = await response.json();
    return { status: response.status, body: answer };
  } catch {
    return { status: 0, body: null };
  } finally {
    clearTimeout(timer);
  }
};

// Supabase's recommended React Native wiring: the auto-refresh timer only runs
// reliably while the app is foregrounded, so start it on `active` and stop it
// otherwise (a backgrounded timer would fire late and let the session lapse).
// Web tabs refresh fine without this, so guard to native.
if (Platform.OS !== 'web') {
  AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      supabase.auth.startAutoRefresh();
    } else {
      supabase.auth.stopAutoRefresh();
    }
  });
}

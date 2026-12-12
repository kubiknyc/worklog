/** Longer than any address worth showing; longer ones are not displayed at all
 *  (a shortened address could hide its real domain). */
const MAX_EMAIL_LENGTH = 100;
/** Plain ASCII only: no spaces, line breaks, direction overrides or look-alikes. */
const EMAIL = /^[\w.%+'-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/;
const TOKEN = /^[\w-]+\.([\w-]+)\.[\w-]+$/;

/** The address if it is safe to show as an account's name, otherwise null. */
export function displayableEmail(email: unknown): string | null {
  return typeof email === 'string' && email.length <= MAX_EMAIL_LENGTH && EMAIL.test(email)
    ? email
    : null;
}

/**
 * The session an access token CLAIMS to belong to; it stays the same when the
 * session is refreshed. The signature is not checked, so use this only where a
 * forged answer is harmless. Null when the token can't be read.
 */
export function readSessionId(accessToken: string): string | null {
  const encoded = TOKEN.exec(accessToken)?.[1];
  if (!encoded) return null;
  try {
    const padded = encoded.padEnd(Math.ceil(encoded.length / 4) * 4, '=');
    const claims: unknown = JSON.parse(atob(padded.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof claims !== 'object' || claims === null || !('session_id' in claims)) return null;
    return typeof claims.session_id === 'string' && claims.session_id !== ''
      ? claims.session_id
      : null;
  } catch {
    return null;
  }
}

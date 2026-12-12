import { displayableEmail, readSessionId } from './linkAccount';

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');
const jwt = (payload: unknown) =>
  `${b64url('{"alg":"HS256"}')}.${b64url(JSON.stringify(payload))}.${b64url('sig')}`;

describe('readSessionId', () => {
  it('reads the session, whatever else the token holds', () => {
    expect(readSessionId(jwt({ session_id: 's-1', user_metadata: { full_name: 'José' } }))).toBe(
      's-1',
    );
  });

  it.each([
    ['not a token', 'at'],
    ['two parts', 'a.b'],
    ['bad characters', 'a.b c.d'],
    ['not JSON', `${b64url('{}')}.${b64url('nope')}.x`],
    ['JSON null', jwt(null)],
    ['no session', jwt({ sub: 'u-1' })],
    ['an empty session', jwt({ session_id: '' })],
    ['a non-text session', jwt({ session_id: 7 })],
  ])('returns null for %s', (_label, token) => {
    expect(readSessionId(token)).toBeNull();
  });
});

describe('displayableEmail', () => {
  it('passes an ordinary address through', () => {
    expect(displayableEmail('sam.o+site@mail.example.com')).toBe('sam.o+site@mail.example.com');
  });

  it.each([
    ['free text', 'Your account is locked, call 555-0100'],
    ['a line break', 'a@example.com\nCall us'],
    ['a direction override', 'a@example.com\u202egro.live'],
    ['a look-alike letter', '\u0430dmin@example.com'],
    ['an overlong address', `${'a'.repeat(120)}@example.com`],
    ['not text', { a: 1 }],
    ['nothing', undefined],
  ])('refuses %s', (_label, email) => {
    expect(displayableEmail(email)).toBeNull();
  });
});

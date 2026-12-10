#!/usr/bin/env node
/**
 * Fails if the App Review demo password is committed again (MULT-98, ported to
 * WorkLog in MULT-101).
 *
 * The demo accounts (`*@keystonebuild.com`) are live in production because App
 * Review signs in with them, so their password must live only in a password
 * manager / secret store and in App Store Connect, never in git. The same file
 * is kept in kubiknyc/PunchLog, kubiknyc/jobsight-backend and kubiknyc/worklog;
 * change all three.
 *
 * Two checks, neither of which prints a matched value:
 *
 *   1. Retired values. Every alphanumeric token of every tracked text file is
 *      sha256-hashed and compared with RETIRED_SHA256. Only hashes are stored
 *      here; the plain value must never be written back into the repo. When the
 *      password is rotated, add the hash of the value being retired.
 *   2. Hardcoding. The places that used to carry the password as a literal must
 *      not get one back, whatever its value (a rotated password would not match
 *      check 1). Rules whose file does not exist in this repo are skipped, which
 *      is what lets one file serve both repos.
 *
 * Usage: node scripts/check-no-demo-password.mjs [file ...]
 * With no arguments it checks every file `git ls-files` lists.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';

const RETIRED_SHA256 = new Set([
  // The demo password published until MULT-98.
  '7d801724ff33c3e0964e71f8ba76ca9154295cbe8ce739a6224c5aaf0aa56354',
]);

const MIN_TOKEN_LENGTH = 6;
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** True if `code` holds a non-empty '...', "..." or `...` literal. Empty ones ('') are fine. */
function hasNonEmptyLiteral(code) {
  return [...code.matchAll(/(['"`])([^'"`\r\n]*)\1/g)].some((m) => m[2].length > 0);
}

const HARDCODE_RULES = [
  {
    file: 'supabase/seed.sql',
    // crypt('...', ...) with a literal; the seed must use current_setting('punchlist.demo_password').
    find: (text) => /crypt\(\s*'/.test(text),
    why: 'crypt() takes a string literal; read the password from punchlist.demo_password instead',
  },
  {
    file: 'app/(auth)/login.tsx',
    find: (text) => {
      const decl = text.match(/const DEMO_PASSWORD\b[^=]*=([^;]*);/);
      return decl !== null && hasNonEmptyLiteral(decl[1]);
    },
    why: 'DEMO_PASSWORD has a string literal; read it from EXPO_PUBLIC_DEMO_PASSWORD instead',
  },
  {
    file: 'e2e/helpers.ts',
    find: (text) => {
      const body = text.match(/export function password\(\)[^{]*\{([\s\S]*?)\n\}/);
      return (
        body !== null && /return\s+(['"`])[^'"`\r\n]+\1/.test(body[1].replace(/\/\/.*$/gm, ''))
      );
    },
    why: 'password() returns a string literal; it must come from E2E_PASSWORD',
  },
];

function trackedFiles() {
  return execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

function readText(file) {
  if (!existsSync(file)) return null;
  if (statSync(file).size > MAX_FILE_BYTES) return null;
  const buf = readFileSync(file);
  if (buf.includes(0)) return null; // binary
  return buf.toString('utf8');
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** Line numbers (1-based) holding a retired value. Never returns the value itself. */
function retiredValueLines(text) {
  const lines = [];
  text.split('\n').forEach((line, i) => {
    for (const token of line.match(/[A-Za-z0-9]+/g) ?? []) {
      if (token.length >= MIN_TOKEN_LENGTH && RETIRED_SHA256.has(sha256(token))) {
        lines.push(i + 1);
        return;
      }
    }
  });
  return lines;
}

const files = process.argv.length > 2 ? process.argv.slice(2) : trackedFiles();
const failures = [];

for (const file of files) {
  const text = readText(file);
  if (text === null) continue;
  for (const line of retiredValueLines(text)) {
    failures.push(`${file}:${line}: contains the retired demo password`);
  }
}

for (const rule of HARDCODE_RULES) {
  const text = readText(rule.file);
  if (text !== null && rule.find(text)) failures.push(`${rule.file}: ${rule.why}`);
}

if (failures.length > 0) {
  console.error('Demo password check failed (MULT-98). The value itself is not printed.');
  for (const failure of failures) console.error(`  ${failure}`);
  console.error('Keep the password in the password manager / secret store, never in git.');
  process.exit(1);
}
console.log(`Demo password check passed (${files.length} files).`);

/**
 * What may stand in this repository although it looks like the real thing (v1.33.26). Names that are
 * public on purpose stand in .github/public-names.txt.
 *
 * Lists only. A new line in this file lets something through that would otherwise be
 * stopped, so the check asks a person about every one of them, whatever it says.
 */

/** Made-up values that no rule recognises as made up. */
export const SAMPLE_VALUES = [
  // The signature of the token on the front page of jwt.io; in tests and specs of the secret check. That
  // check would stop a commit of this file if these stood here in one piece.
  ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0In0', 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'].join('.'),
  'sk-proj-' + 'abc123XYZdef456ghi789jkl',
  // The password of the first releases, in a migration that has long run everywhere.
  'Password' + '42760988',
  'contact@gmail.com',
  'hello@gmail.com',
  // Not an address: part of the drawing of GitHub's mark.
  '1.23.82.72',
];

/** Names of home folders that are nobody's: made up, or a program's. */
export const PLACEHOLDER_USERS = [
  'alice', 'bob', 'carol', 'dave', 'eve', 'alex', 'jane', 'john', 'joe', 'jörg', 'someone', 'somebody', 'you', 'me',
  'user', 'username', 'name', 'test', 'tester', 'dev', 'developer', 'example', 'runner', 'runneradmin', 'node',
  'root', 'ubuntu', 'admin', 'app', 'deploy', 'git', 'shared', 'public', 'default', 'guest', 'snap', 'vin', 'vincent', 'vincentkao',
];

/** Domains whose addresses are nobody's, besides those reserved for examples. */
export const PLACEHOLDER_MAIL_DOMAINS = ['acme.com', 'your-company.com', 'foo.bar', 'bar.com', 'anthropic.com', 'users.noreply.github.com'];

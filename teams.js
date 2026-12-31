'use strict';
/* Team accounts: one shared login (Gmail + game password) for each team. Only organisers create teams. */
const crypto = require('crypto');
const EMAIL_RE = /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']{2,}$/;
// Gmail ignores dots and +tags, so john.doe+x@gmail.com and johndoe@gmail.com are the same inbox.
function emailKey(e) {
  const m = String(e || '').trim().toLowerCase().match(/^([^@]+)@(.+)$/);
  if (!m) return '';
  let [, local, domain] = m;
  if (domain === 'gmail.com' || domain === 'googlemail.com') { local = local.split('+')[0].replace(/\./g, ''); domain = 'gmail.com'; }
  return local + '@' + domain;
}
const validEmail = (e) => EMAIL_RE.test(e) && e.length <= 120;
function newPassword() {
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  return Array.from({ length: 8 }, () => abc[crypto.randomInt(abc.length)]).join('');
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(String(pw), salt, 32).toString('hex');
}
const DUMMY = hashPassword(crypto.randomBytes(12).toString('hex'));
function checkPassword(pw, stored) {
  const [salt, hash] = String(stored || DUMMY).split(':');
  const got = crypto.scryptSync(String(pw), salt, 32), want = Buffer.from(hash, 'hex');
  return crypto.timingSafeEqual(got, want) && !!stored;
}
module.exports = { emailKey, validEmail, newPassword, hashPassword, checkPassword };

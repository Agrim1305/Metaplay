// The rule for a new password, at sign-up and when it is changed. Never applied
// to signing in, so an older password outside it still works. bcrypt reads only
// the first 72 bytes: past that, two different passwords would be the same one.
const PASSWORD_LENGTH = 'Password must be 8 to 72 characters. Accented letters and emoji count as more than one.';

function validNewPassword(password) {
  if (typeof password !== 'string') return false;
  const bytes = Buffer.byteLength(password);
  return bytes >= 8 && bytes <= 72;
}

module.exports = { PASSWORD_LENGTH, validNewPassword };

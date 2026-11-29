import bcrypt from "bcryptjs";

/**
 * The installer's first password (INITIAL_ADMIN_PASSWORD in /opt/dbbkp/.env, 16 random letters and
 * digits). An admin still using it may choose "Change later" at the first sign-in instead of being forced
 * to set a password on the spot (an owner did, lost it at once, and was locked out). That choice is only
 * offered for this strong random password, never for one a person chose or one set with the reset
 * command, and a banner on every page keeps asking until it is changed.
 */
export const FIRST_PASSWORD_MIN_LENGTH = 16;

const cache = new Map<string, boolean>();

/** Is this stored hash the installer's first password? (bcrypt is slow: cached per hash.) */
export async function usesFirstPassword(passwordHash: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const first = env.INITIAL_ADMIN_PASSWORD || "";
  if (first.length < FIRST_PASSWORD_MIN_LENGTH) return false;
  const key = `${first.length}:${passwordHash}`;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const same = await bcrypt.compare(first, passwordHash);
  if (cache.size > 1000) cache.clear();
  cache.set(key, same);
  return same;
}

/** "Change later" is offered: the change is still asked for, and the password is the installer's own. */
export async function canChangeLater(user: { mustChangePassword: boolean | null; passwordHash: string }, env: NodeJS.ProcessEnv = process.env) {
  return !!user.mustChangePassword && (await usesFirstPassword(user.passwordHash, env));
}

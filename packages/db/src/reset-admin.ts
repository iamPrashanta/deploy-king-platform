import { db, queryClient } from "./index";
import { ResetError, resetAdminPassword } from "./resetAdmin";

/**
 * Resets an admin's password from the server's shell:
 *   docker exec dbbkp-api tsx node_modules/@dbbkp/db/src/reset-admin.ts 'new-password' [user name]
 * Without a user name: the owner (the first admin). The password is not printed back. The admin signs in
 * with it and is then asked to choose a new one. Exits with 1 when nothing was changed.
 */
async function main() {
  const [newPassword, username] = process.argv.slice(2);
  if (!newPassword) {
    console.error("Usage: tsx node_modules/@dbbkp/db/src/reset-admin.ts 'new-password' [user name]");
    return 1;
  }
  try {
    const r = await resetAdminPassword(db, newPassword, username ?? null);
    console.log(`The password of "${r.username}" is reset. ${r.sessionsEnded} session(s) were signed out.`);
    console.log("Sign in with it in the panel; you will be asked to choose a new password.");
    return 0;
  } catch (err: any) {
    console.error(err instanceof ResetError ? `Nothing was changed: ${err.message}` : `Nothing was changed: ${err?.message ?? err}`);
    return 1;
  }
}

main().then(
  async (code) => {
    await queryClient.end({ timeout: 5 }).catch(() => {});
    process.exit(code);
  },
  () => process.exit(1)
);

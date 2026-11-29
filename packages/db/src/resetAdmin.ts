import bcrypt from "bcryptjs";
import { and, asc, eq } from "drizzle-orm";
import { auditLogs, sessions, users } from "./schema";

/**
 * Resets an admin's password from the server's shell (the recovery path when the password is lost).
 * In one transaction: the new password, an audit row, and every session of that admin ended. Either all
 * of it happens or none of it. The admin is asked to choose their own password at the next sign-in (a
 * password typed on a shell can sit in its history), and is not offered "Change later": that is only for
 * the installer's random first password.
 */
export const RESET_MIN_LENGTH = 12;

export class ResetError extends Error {}

export async function resetAdminPassword(db: any, newPassword: string, username?: string | null): Promise<{ username: string; sessionsEnded: number }> {
  if (!newPassword || newPassword.length < RESET_MIN_LENGTH) throw new ResetError(`Use at least ${RESET_MIN_LENGTH} characters.`);
  const passwordHash = await bcrypt.hash(newPassword, 12);
  return db.transaction(async (tx: any) => {
    // The named user, or else the owner: the admin who has been here longest.
    const [admin] = username
      ? await tx.select().from(users).where(and(eq(users.username, username), eq(users.role, "admin"))).limit(1)
      : await tx.select().from(users).where(eq(users.role, "admin")).orderBy(asc(users.createdAt)).limit(1);
    if (!admin) throw new ResetError(username ? `There is no admin called "${username}".` : "There is no admin yet.");
    await tx.update(users).set({ passwordHash, mustChangePassword: true, suspendedAt: null, updatedAt: new Date() }).where(eq(users.id, admin.id));
    await tx.insert(auditLogs).values({ action: "admin_password_reset", actorId: admin.id, actorEmail: admin.email, targetId: admin.id, targetType: "user", targetName: admin.username, metadata: { via: "reset-admin command on the server" }, ip: "127.0.0.1" });
    const ended = await tx.delete(sessions).where(eq(sessions.userId, admin.id)).returning({ id: sessions.id });
    return { username: admin.username as string, sessionsEnded: ended.length };
  });
}

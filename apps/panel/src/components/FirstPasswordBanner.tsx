"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAuth } from "@/components/AuthProvider";

/** On every page while the admin still signs in with the installer's first password ("Change later"). */
export default function FirstPasswordBanner() {
  const { user } = useAuth();
  const pathname = usePathname();
  if (!(user as any)?.usingFirstPassword || pathname === "/setup/password") return null;
  return (
    <div className="notice warn" role="status" style={{ borderRadius: 0, justifyContent: "center" }}>
      You are still using the first password from the install. <Link href="/setup/password" className="link">Change it</Link>
    </div>
  );
}

"use client";

import React, { useState } from "react";
import { trpc } from "@/utils/trpc";
import { Crown } from "@/components/shell/Shell";
import { Spinner } from "@/components/ui";

/**
 * Choosing a new password. Forced at the first sign-in; reached later from the "first password" banner.
 * With the installer's random first password, "Change later" lets the admin in now (the banner stays).
 */
export default function PasswordSetupPage() {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const state = trpc.auth.firstPassword.useQuery(undefined, { retry: false });
  const forced = state.data?.mustChange ?? true;

  const changePassword = trpc.auth.changePassword.useMutation({
    onSuccess: () => {
      setSaved(true);
      // This session stays signed in; a full load starts the panel without the old "change it" state.
      setTimeout(() => (window.location.href = "/"), 2500);
    },
    onError: (err) => setError(/current password/.test(err.message) ? "Your current password is not right." : err.message.startsWith("[") ? "Use at least 12 characters." : err.message),
  });
  const later = trpc.auth.keepFirstPassword.useMutation({
    onSuccess: () => (window.location.href = "/"),
    onError: (err) => setError(err.message),
  });
  const type = show ? "text" : "password";

  return (
    <main className="auth">
      <div className="auth-card" style={{ maxWidth: 420 }}>
        <div className="auth-brand">
          <span style={{ width: 30, height: 30, borderRadius: 8, display: "grid", placeItems: "center", background: "var(--fill-bg)", color: "var(--fill-fg)" }}>
            <Crown size={17} />
          </span>
          Deploy King
        </div>
        <div className="card" style={{ padding: 28 }}>
          <h1>Choose a new password</h1>
          <p className="sub">
            {forced ? "The first sign-in uses a temporary password. Set your own to continue." : "Type your current password, then the new one."}
          </p>
          {saved ? (
            <div className="notice ok" role="status">Saved. Sign in with the new password next time.</div>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                setError("");
                if (password.length < 12) return setError("Use at least 12 characters.");
                if (password !== confirm) return setError("The two passwords are different.");
                changePassword.mutate({ newPassword: password, ...(forced ? {} : { currentPassword: current }) });
              }}
            >
              {/* the user name, so a password manager knows which account to save the password for */}
              <input type="text" name="username" autoComplete="username" hidden readOnly />
              {!forced && (
                <div className="field">
                  <label className="label" htmlFor="pw-current">Current password</label>
                  <input id="pw-current" className="input" type={type} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
                </div>
              )}
              <div className="field">
                <label className="label" htmlFor="pw-new">New password</label>
                <input id="pw-new" className="input" type={type} autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus required />
                <div className="hint">At least 12 characters. Let your password manager save it.</div>
              </div>
              <div className="field">
                <label className="label" htmlFor="pw-confirm">Repeat it</label>
                <input id="pw-confirm" className="input" type={type} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required />
              </div>
              <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 16, fontSize: 13 }}>
                <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} /> Show passwords
              </label>
              {error && <div className="notice bad" style={{ marginBottom: 16 }}>{error}</div>}
              <button type="submit" className="btn btn-primary btn-lg btn-block" disabled={changePassword.isLoading}>
                {changePassword.isLoading ? <Spinner /> : "Save new password"}
              </button>
              {state.data?.canChangeLater && (
                <>
                  <button type="button" className="btn btn-lg btn-block" style={{ marginTop: 10 }} disabled={later.isLoading} onClick={() => later.mutate()}>
                    {later.isLoading ? <Spinner /> : "Change later"}
                  </button>
                  <div className="hint" style={{ marginTop: 8 }}>
                    You keep the first password from the install for now. It is in <code>/opt/dbbkp/.env</code> (INITIAL_ADMIN_PASSWORD) on the server. A note on every page reminds you to change it.
                  </div>
                </>
              )}
            </form>
          )}
        </div>
      </div>
    </main>
  );
}

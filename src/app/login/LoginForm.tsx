"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function LoginForm({ nextPath }: { nextPath: string }) {
  const router = useRouter();
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret, next: nextPath }),
      });
      const body = (await res.json().catch(() => ({}))) as { error?: string; next?: string };
      if (!res.ok) {
        setError(body.error ?? "Authentication failed");
        return;
      }
      router.replace(body.next ?? "/");
      router.refresh();
    } catch {
      setError("Network error while signing in");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className="mt-5 space-y-4">
      <div>
        <label
          htmlFor="owner-secret"
          style={{ color: "var(--dc-panel-ink)" }}
          className="block text-xs font-medium"
        >
          Owner Secret
        </label>
        <input
          id="owner-secret"
          name="secret"
          type="password"
          autoComplete="current-password"
          autoFocus
          required
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
          placeholder="Enter DAVECAL_OWNER_SECRET"
          style={{
            backgroundColor: "var(--dc-input-bg)",
            color: "var(--dc-input-ink)",
            borderColor: "var(--dc-input-border)",
          }}
          className="dc-themed-input mt-1.5 w-full rounded-lg border px-3 py-2 text-sm outline-none"
        />
      </div>

      {error ? (
        <p
          role="alert"
          className="rounded-md border border-rose-500/40 bg-rose-950/90 px-3 py-2 text-xs text-rose-100"
        >
          {error}
        </p>
      ) : null}

      <button
        type="submit"
        disabled={submitting || secret.length === 0}
        style={{
          backgroundColor: "var(--dc-cta-bg)",
          color: "var(--dc-cta-ink)",
        }}
        className="dc-focusable w-full rounded-lg px-4 py-2 text-sm font-semibold transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {submitting ? "Signing in..." : "Unlock davecal"}
      </button>
    </form>
  );
}

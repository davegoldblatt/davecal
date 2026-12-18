import { sanitizeNextPath } from "../../server/auth/request";
import { LoginForm } from "./LoginForm";

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string }>;
}) {
  const resolved = await searchParams;
  const nextPath = sanitizeNextPath(resolved?.next);

  return (
    <main className="relative flex h-screen items-center justify-center bg-[#0b0d12] px-4 text-gray-100">
      <div
        aria-hidden="true"
        className="app-drag-region fixed inset-x-0 top-0 h-11"
      />
      <section className="relative z-10 w-full max-w-sm rounded-2xl border border-white/10 bg-white/[0.04] p-6 shadow-2xl">
        <div className="flex items-center gap-2.5">
          <span className="inline-block h-2.5 w-2.5 rounded-full bg-blue-500" />
          <h1 className="text-base font-semibold tracking-tight">davecal</h1>
        </div>
        <p className="mt-1.5 text-xs text-gray-400">
          Single-owner unified Google Calendar. Enter your owner secret to continue.
        </p>
        <LoginForm nextPath={nextPath} />
      </section>
    </main>
  );
}

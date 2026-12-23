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
    <main
      style={{
        backgroundColor: "var(--dc-app-bg)",
        color: "var(--dc-app-ink)",
        fontFamily: "var(--dc-font-sans)",
      }}
      className="relative flex h-screen items-center justify-center px-4"
    >
      <div
        aria-hidden="true"
        className="app-drag-region fixed inset-x-0 top-0 h-11"
      />
      <section
        style={{
          backgroundColor: "var(--dc-panel-bg)",
          color: "var(--dc-panel-ink)",
          borderColor: "var(--dc-panel-border)",
        }}
        className="relative z-10 w-full max-w-sm rounded-2xl border p-6 shadow-2xl"
      >
        <div className="flex items-center gap-2.5">
          <span
            className="inline-block h-2.5 w-2.5 rounded-full"
            style={{
              backgroundColor: "var(--dc-theme-swatch-core)",
              boxShadow: "0 0 0 1.5px var(--dc-theme-swatch-ring)",
            }}
          />
          <h1 className="text-base font-semibold tracking-tight">davecal</h1>
        </div>
        <p
          style={{ color: "var(--dc-panel-muted)" }}
          className="mt-1.5 text-xs"
        >
          Single-owner unified Google Calendar. Enter your owner secret to continue.
        </p>
        <LoginForm nextPath={nextPath} />
      </section>
    </main>
  );
}

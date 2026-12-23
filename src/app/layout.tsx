import type { Metadata } from "next";
import { THEME_BOOTSTRAP_INLINE_SCRIPT } from "../client/theme/variants";
import "./globals.css";

export const metadata: Metadata = {
  title: "davecal",
  description: "Personal unified multi-Google-account calendar",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html
      lang="en"
      data-davecal-theme="baseline"
      className="dark h-full"
      suppressHydrationWarning
    >
      <head>
        <script
          dangerouslySetInnerHTML={{ __html: THEME_BOOTSTRAP_INLINE_SCRIPT }}
        />
      </head>
      <body className="h-full overflow-hidden bg-[var(--dc-app-bg)] text-[var(--dc-app-ink)] select-none">
        {children}
      </body>
    </html>
  );
}

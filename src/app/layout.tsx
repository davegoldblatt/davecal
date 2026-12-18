import type { Metadata } from "next";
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
    <html lang="en" className="dark h-full">
      <body className="h-full overflow-hidden bg-[#0b0d12] text-gray-100 select-none">
        {children}
      </body>
    </html>
  );
}

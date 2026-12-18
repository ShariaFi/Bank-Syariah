import type { Metadata } from "next";
import { DM_Sans, IBM_Plex_Mono, Plus_Jakarta_Sans } from "next/font/google";
import "./globals.css";
import { getShellBootstrapState } from "@/lib/context";
import { serializeBigInts } from "@/lib/money";
import { AppShell } from "@/components/AppShell";

const plusJakarta = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["500", "600", "700"],
  variable: "--font-plus-jakarta",
  display: "swap",
});

const dmSans = DM_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-dm-sans",
  display: "swap",
});

const ibmPlexMono = IBM_Plex_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-ibm-plex-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Mizan Core Banking",
  description:
    "Islamic Core Banking & Trade Finance Engine with deterministic minor-unit accounting, Firebase Admin server boundary, and Odoo-style operational shell.",
  openGraph: {
    title: "Mizan Core Banking",
    description:
      "Islamic Core Banking & Trade Finance Engine with deterministic minor-unit accounting, Firebase Admin server boundary, and Odoo-style operational shell.",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "Mizan Core Banking",
    description:
      "Islamic Core Banking & Trade Finance Engine with deterministic minor-unit accounting, Firebase Admin server boundary, and Odoo-style operational shell.",
  },
};

export const dynamic = "force-dynamic";

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const bootstrap = await getShellBootstrapState();
  const serializedSnapshot = serializeBigInts(bootstrap.snapshot);

  return (
    <html
      lang="en"
      className={`${plusJakarta.variable} ${dmSans.variable} ${ibmPlexMono.variable}`}
    >
      <body suppressHydrationWarning>
        <AppShell
          initialSnapshot={serializedSnapshot}
          initialFirestoreConnected={bootstrap.firestoreConnected}
          initialHealth={
            bootstrap.initialHealth
              ? {
                  status: "ok",
                  projectId: bootstrap.initialHealth.projectId,
                  databaseId: bootstrap.initialHealth.databaseId,
                  credentialSource: bootstrap.initialHealth.credentialSource,
                  configSource: bootstrap.initialHealth.configSource,
                  latencyMs: bootstrap.initialHealth.latencyMs,
                  firestoreReachable: true,
                }
              : null
          }
        >
          {children}
        </AppShell>
      </body>
    </html>
  );
}

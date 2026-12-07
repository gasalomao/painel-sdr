import type { Metadata } from "next";
import { Inter } from "next/font/google";
import { Toaster } from "sonner";
import { ConfirmDialogHost } from "@/components/ui/confirm-dialog";
import "./globals.css";
import { Sidebar } from "@/components/layout/sidebar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ImpersonationBanner } from "@/components/layout/impersonation-banner";
import { BRAND } from "@/lib/brand";

const inter = Inter({
  subsets: ["latin"],
  variable: "--font-sans",
  display: "swap",
});

export const metadata: Metadata = {
  title: BRAND.name,
  description: "Plataforma de IA conversacional — agentes WhatsApp, automações, follow-ups e base de conhecimento.",
  // favicon.ico, icon.png e apple-icon.png são publicados pelo Next.js.
};

export const viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="pt-BR" className="dark">
      <body className={`${inter.variable} font-sans flex flex-col h-[100dvh] overflow-hidden`}>
        <TooltipProvider>
          <ImpersonationBanner />
          <div className="flex flex-1 min-h-0 overflow-hidden">
            <Sidebar />
            <div className="flex-1 min-w-0 h-full min-h-0 overflow-y-auto pb-[calc(4rem+env(safe-area-inset-bottom,0px))] lg:pb-0">
              {children}
            </div>
          </div>
        </TooltipProvider>
        <ConfirmDialogHost />
        <Toaster richColors position="top-right" theme="dark" />
      </body>
    </html>
  );
}

"use client";

import { usePathname } from "next/navigation";
import { LogOut } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { useClientSession } from "@/lib/use-session";

function isPublicBannerPath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return (
    pathname === "/login" ||
    pathname.startsWith("/login/") ||
    pathname === "/p" ||
    pathname.startsWith("/p/") ||
    pathname === "/proposta" ||
    pathname.startsWith("/proposta/")
  );
}

function ImpersonationBannerContent() {
  const { session } = useClientSession();

  if (!session?.authenticated || !session?.impersonating) return null;

  async function handleStop() {
    try {
      const r = await fetch("/api/admin/stop-impersonate", { method: "POST" });
      if (r.ok) {
        const data = await r.json();
        if (data.redirectedToLogin) {
          window.location.href = "/login";
        } else {
          window.location.href = "/admin/clientes";
        }
      } else {
        toast.error("Erro ao restaurar a sessão de administrador.");
      }
    } catch {
      toast.error("Erro de conexão ao restaurar a sessão.");
    }
  }

  return (
    <div className="w-full bg-[#820ad1] text-white px-4 py-2 flex items-center justify-between text-sm shrink-0 z-50">
      <div className="flex items-center gap-4">
        <Button
          variant="secondary"
          size="sm"
          onClick={handleStop}
          className="bg-[#facc15] hover:bg-[#eab308] text-black font-bold h-8 border-none"
        >
          <LogOut className="w-4 h-4 mr-2" />
          Sair
        </Button>
        <span className="font-bold hidden sm:inline">Modo de apresentação</span>
      </div>

      <div className="flex-1 text-center font-medium px-4 truncate">
        Você está gerenciando a conta de <strong className="font-black">{session.email}</strong>
      </div>

      <div className="w-[100px] hidden sm:block" /> {/* Spacer to balance flex */}
    </div>
  );
}

export function ImpersonationBanner() {
  const pathname = usePathname();
  if (isPublicBannerPath(pathname)) return null;
  return <ImpersonationBannerContent />;
}

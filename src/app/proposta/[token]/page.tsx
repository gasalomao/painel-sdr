import type { Metadata } from "next";
import { AlertCircle } from "lucide-react";
import {
  getProposalDocumentByToken,
  isProposalExpired,
  isValidProposalToken,
  toPublicProposalView,
} from "@/lib/proposals";
import { PublicProposalDocumentView } from "@/components/proposals/proposal-generator-drawer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Proposta Comercial & Contrato Gov.br",
  description: "Proposta comercial transparente e contrato digital pronto para assinatura Gov.br.",
  robots: { index: false, follow: false },
};

interface PublicProposalPageProps {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ tab?: string; print?: string; code?: string }>;
}

export default async function PublicProposalPage({
  params,
  searchParams,
}: PublicProposalPageProps) {
  const { token } = await params;
  const query = await searchParams;

  if (!isValidProposalToken(token)) {
    return (
      <div className="h-full overflow-y-auto bg-[#f6f6f2] text-[#111814] flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-[#dde3dc] bg-[#ffffff] p-8 text-center space-y-3">
          <AlertCircle className="w-8 h-8 text-[#9f2b38] mx-auto" aria-hidden="true" />
          <h1 className="text-xl font-semibold text-[#111814]">Link de proposta inválido</h1>
          <p className="text-sm text-[#425248] leading-relaxed">
            O endereço informado está incompleto ou incorreto. Solicite um novo link diretamente pelo WhatsApp.
          </p>
        </div>
      </div>
    );
  }

  const doc = await getProposalDocumentByToken(token);
  if (!doc) {
    return (
      <div className="h-full overflow-y-auto bg-[#f6f6f2] text-[#111814] flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-[#dde3dc] bg-[#ffffff] p-8 text-center space-y-3">
          <AlertCircle className="w-8 h-8 text-[#9f2b38] mx-auto" aria-hidden="true" />
          <h1 className="text-xl font-semibold text-[#111814]">Proposta não encontrada</h1>
          <p className="text-sm text-[#425248] leading-relaxed">
            Esta proposta não está mais disponível ou o link foi substituído. Entre em contato com o especialista responsável para receber a versão atualizada.
          </p>
        </div>
      </div>
    );
  }

  if (isProposalExpired(doc)) {
    return (
      <div className="h-full overflow-y-auto bg-[#f6f6f2] text-[#111814] flex items-center justify-center p-6">
        <div className="max-w-md w-full rounded-2xl border border-[#dde3dc] bg-[#ffffff] p-8 text-center space-y-3">
          <AlertCircle className="w-8 h-8 text-[#9f2b38] mx-auto" aria-hidden="true" />
          <h1 className="text-xl font-semibold text-[#111814]">Proposta expirada</h1>
          <p className="text-sm text-[#425248] leading-relaxed">
            O prazo de validade desta proposta comercial foi encerrado. Por segurança, os dados contratuais e de pagamento foram ocultados. Solicite uma versão atualizada ao responsável pelo atendimento.
          </p>
        </div>
      </div>
    );
  }

  const publicView = toPublicProposalView(doc, {
    verificationCode: typeof query.code === "string" ? query.code : null,
  });
  const initialTab = query.tab === "contrato" ? "contrato" : "proposta";
  const autoPrint = query.print === "1";

  return (
    <PublicProposalDocumentView
      proposal={publicView}
      initialTab={initialTab}
      autoPrint={autoPrint}
    />
  );
}

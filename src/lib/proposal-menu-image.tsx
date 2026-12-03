import { ImageResponse } from "next/og";
import {
  assertConsolidatedTierPricing,
  clampNumber,
  createDefaultProposalTiers,
  formatBrl,
  roundMoney,
  type ProposalStudioTemplate,
  type ProposalTier,
} from "@/lib/proposals-shared";

export const PROPOSAL_MENU_IMAGE_WIDTH = 1200;
export const PROPOSAL_MENU_IMAGE_HEIGHT = 675;

function computeTierInstallmentMax(price: number, maxInstallments: number, monthlyRatePct: number): number {
  const count = Math.max(1, Math.round(maxInstallments));
  const rate = clampNumber(monthlyRatePct, 0, 15) / 100;
  if (rate <= 0 || count <= 1) {
    return roundMoney(price / count);
  }
  const factor = Math.pow(1 + rate, count);
  return roundMoney((price * (rate * factor)) / (factor - 1));
}

function resolveRenderableTiers(template: ProposalStudioTemplate): ProposalTier[] {
  const rawTiers =
    Array.isArray(template.tiers) && template.tiers.length > 0
      ? template.tiers
      : createDefaultProposalTiers({
          isGenericTenant: template.siteBasePrice === 0,
          siteBasePrice: template.siteBasePrice,
        });

  const validated = assertConsolidatedTierPricing(rawTiers).slice(0, 3);
  while (validated.length < 3) {
    const fallback = createDefaultProposalTiers({
      isGenericTenant: template.siteBasePrice === 0,
      siteBasePrice: template.siteBasePrice,
    })[validated.length];
    validated.push(fallback);
  }

  const hasRec = validated.some((tier) => tier.isRecommended);
  return validated.map((tier, idx) => ({
    ...tier,
    isRecommended: hasRec ? Boolean(tier.isRecommended) : idx === 1,
  }));
}

export async function renderProposalMenuPng(template: ProposalStudioTemplate): Promise<Buffer> {
  const tiers = resolveRenderableTiers(template);
  const deliveryDays = Math.max(1, Math.round(template.contractDeliveryBusinessDays || 7));
  const pixDiscountPercent = clampNumber(template.pixDiscountPercent ?? 10, 0, 80);
  const interestFreeInstallments = Math.max(1, Math.round(template.interestFreeInstallments || 3));
  const maxInstallments = Math.max(interestFreeInstallments, Math.round(template.maxInstallments || 12));
  const monthlyRatePct = clampNumber(template.maxInstallmentMonthlyRatePercent ?? 2.49, 0, 15);
  const studioTitle = (template.studioName || "Proposta Comercial").trim().slice(0, 48);

  const image = new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          backgroundColor: "#0c130f",
          color: "#f2f6f3",
          padding: "36px 42px",
        }}
      >
        {/* Cabeçalho */}
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            borderBottom: "1px solid #24352a",
            paddingBottom: "18px",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", fontSize: 15, color: "#6ee7b7", fontWeight: 700 }}>
              {studioTitle}
            </div>
            <div style={{ display: "flex", fontSize: 30, fontWeight: 700, color: "#ffffff", marginTop: 4 }}>
              Cardápio Comercial — 3 Caminhos
            </div>
          </div>

          <div
            style={{
              display: "flex",
              flexDirection: "row",
              alignItems: "center",
              backgroundColor: "#142920",
              border: "1px solid #2b5a45",
              borderRadius: 999,
              padding: "10px 18px",
              fontSize: 15,
              fontWeight: 700,
              color: "#6ee7b7",
            }}
          >
            {`Prazo oficial: ${deliveryDays} dias úteis`}
          </div>
        </div>

        {/* 3 Caminhos lado a lado */}
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            gap: "18px",
            flex: 1,
            marginTop: "22px",
            marginBottom: "18px",
          }}
        >
          {tiers.map((tier, idx) => {
            const isRec = Boolean(tier.isRecommended) || (!tiers.some((t) => t.isRecommended) && idx === 1);
            const fullPrice = roundMoney(Math.max(0, tier.fullPriceBrl));
            const pixCash = roundMoney(Math.max(0, fullPrice * (1 - pixDiscountPercent / 100)));
            const freeInstallment = roundMoney(fullPrice / interestFreeInstallments);
            const maxInstallmentValue = computeTierInstallmentMax(
              fullPrice,
              maxInstallments,
              monthlyRatePct,
            );
            const badgeText = isRec ? "RECOMENDADO" : tier.badge || `Caminho ${idx + 1}`;
            const highlights = tier.highlights.slice(0, 4);

            return (
              <div
                key={tier.id || idx}
                style={{
                  flex: 1,
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                  backgroundColor: isRec ? "#11241b" : "#141d17",
                  border: isRec ? "2px solid #34d399" : "1px solid #2a382f",
                  borderRadius: 18,
                  padding: "22px 22px",
                }}
              >
                <div style={{ display: "flex", flexDirection: "column" }}>
                  {/* Topo do card */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        fontSize: 22,
                        fontWeight: 700,
                        color: "#ffffff",
                      }}
                    >
                      {tier.name}
                    </div>
                    <div
                      style={{
                        display: "flex",
                        backgroundColor: isRec ? "#34d399" : "#223027",
                        color: isRec ? "#071f14" : "#b8c7bd",
                        borderRadius: 999,
                        padding: "5px 12px",
                        fontSize: 12,
                        fontWeight: 700,
                      }}
                    >
                      {badgeText}
                    </div>
                  </div>

                  {/* Preço cheio consolidado */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      marginTop: 14,
                      paddingBottom: 12,
                      borderBottom: "1px solid #24352a",
                    }}
                  >
                    <div style={{ display: "flex", fontSize: 12, color: "#9eb0a4" }}>
                      Valor cheio consolidado
                    </div>
                    <div
                      style={{
                        display: "flex",
                        fontSize: 34,
                        fontWeight: 700,
                        color: isRec ? "#6ee7b7" : "#ffffff",
                        marginTop: 2,
                      }}
                    >
                      {formatBrl(fullPrice)}
                    </div>
                    <div style={{ display: "flex", fontSize: 14, color: "#6ee7b7", fontWeight: 700, marginTop: 6 }}>
                      {`Pix (-${pixDiscountPercent}%): ${formatBrl(pixCash)}`}
                    </div>
                    <div style={{ display: "flex", fontSize: 13, color: "#c8d4cc", marginTop: 3 }}>
                      {`${interestFreeInstallments}x de ${formatBrl(freeInstallment)} s/ juros · até ${maxInstallments}x de ${formatBrl(maxInstallmentValue)}`}
                    </div>
                  </div>

                  {/* Resumo */}
                  <div
                    style={{
                      display: "flex",
                      fontSize: 13,
                      color: "#b8c7bd",
                      marginTop: 12,
                      lineHeight: 1.35,
                    }}
                  >
                    {tier.summary.slice(0, 120)}
                  </div>

                  {/* Highlights */}
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "7px",
                      marginTop: 12,
                    }}
                  >
                    {highlights.map((item, hIdx) => (
                      <div
                        key={hIdx}
                        style={{
                          display: "flex",
                          flexDirection: "row",
                          alignItems: "flex-start",
                          fontSize: 13,
                          color: "#e6efe9",
                        }}
                      >
                        <div style={{ display: "flex", color: "#34d399", marginRight: 8, fontWeight: 700 }}>
                          •
                        </div>
                        <div style={{ display: "flex", flex: 1 }}>{item.slice(0, 74)}</div>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Rodapé do card */}
                <div
                  style={{
                    display: "flex",
                    paddingTop: 10,
                    borderTop: "1px solid #24352a",
                    fontSize: 12,
                    color: isRec ? "#6ee7b7" : "#9eb0a4",
                    fontWeight: 600,
                  }}
                >
                  {`Entrega em até ${deliveryDays} dias úteis após pagamento`}
                </div>
              </div>
            );
          })}
        </div>

        {/* Rodapé */}
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            justifyContent: "space-between",
            alignItems: "center",
            borderTop: "1px solid #24352a",
            paddingTop: "12px",
            fontSize: 13,
            color: "#9eb0a4",
          }}
        >
          <div style={{ display: "flex" }}>
            {`Valores cheios exatos · Pix -${pixDiscountPercent}% · 2x–${interestFreeInstallments}x sem juros ou até ${maxInstallments}x`}
          </div>
          <div style={{ display: "flex", color: "#6ee7b7", fontWeight: 700 }}>
            {`Entrega formal: ${deliveryDays} dias úteis`}
          </div>
        </div>
      </div>
    ),
    {
      width: PROPOSAL_MENU_IMAGE_WIDTH,
      height: PROPOSAL_MENU_IMAGE_HEIGHT,
    },
  );

  const arrayBuffer = await image.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

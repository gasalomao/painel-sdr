/**
 * Brand assets centralizados — única fonte de verdade para nome/logo/cores white-label.
 * Parametrizável via NEXT_PUBLIC_APP_NAME e NEXT_PUBLIC_APP_LOGO_URL no deploy.
 */

const appName = process.env.NEXT_PUBLIC_APP_NAME?.trim() || "Painel SDR";
const appLogoUrl = process.env.NEXT_PUBLIC_APP_LOGO_URL?.trim() || "/brand/salomao-ai.png";

export const BRAND = {
  name: appName,
  // Original oficial incluído localmente no deploy, sem depender de CDN externa.
  logoUrl: appLogoUrl,
  // Cores da marca (emerald -> cyan).
  colors: {
    primary: "#10b981",   // emerald-500
    secondary: "#06b6d4", // cyan-500
    accent: "#84cc16",    // lime-500
  },
} as const;

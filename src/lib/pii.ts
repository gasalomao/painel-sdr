/**
 * Helpers pra mascarar PII (telefones, JIDs) em logs.
 *
 * Por que existe: console.log com remoteJid completo (5511999998888@s.whatsapp.net)
 * + conteúdo da mensagem do cliente vai parar em log de produção (Easypanel, stdout,
 * arquivos de log). LGPD/GDPR pede que dados pessoais não sejam expostos sem motivo
 * técnico claro.
 *
 * Estratégia: mantém os primeiros 4 dígitos (suficiente pra distinguir país/DDD)
 * e os últimos 2 (suficiente pra agrupar mesmo lead no log) — esconde o miolo.
 *
 * Em modo debug agressivo, pode-se setar DEBUG_PII=1 pra desabilitar a máscara.
 */

const DEBUG_PII = process.env.DEBUG_PII === "1";

/** "5511999998888@s.whatsapp.net" → "5511***88@s.whatsapp.net" */
export function maskJid(jid: string | null | undefined): string {
  if (!jid) return "";
  if (DEBUG_PII) return jid;
  const at = jid.indexOf("@");
  const phone = at > 0 ? jid.slice(0, at) : jid;
  const suffix = at > 0 ? jid.slice(at) : "";
  if (phone.length < 8) return jid; // nada pra mascarar
  const head = phone.slice(0, 4);
  const tail = phone.slice(-2);
  return `${head}***${tail}${suffix}`;
}

/** Trunca texto pra log evitando vazar conversa inteira. */
export function truncForLog(text: string | null | undefined, max = 60): string {
  if (!text) return "";
  if (DEBUG_PII) return text;
  const t = String(text).replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max)}…`;
}

/** Mascara CPF para logs/exibição segura ("123.456.789-01" → "123.***.***-01"). */
export function maskCpf(cpf: string | null | undefined): string {
  if (!cpf) return "";
  if (DEBUG_PII) return cpf;
  const digits = String(cpf).replace(/\D/g, "");
  if (digits.length === 11) {
    return `${digits.slice(0, 3)}.***.***-${digits.slice(9, 11)}`;
  }
  if (digits.length >= 4) {
    return `${digits.slice(0, 2)}***${digits.slice(-2)}`;
  }
  return "***";
}

/** Mascara CNPJ para logs e exibição segura (preserva apenas prefixo e dígito verificador). */
export function maskCnpj(cnpj: string | null | undefined): string {
  if (!cnpj) return "";
  if (DEBUG_PII) return cnpj;
  const digits = String(cnpj).replace(/\D/g, "");
  if (digits.length === 14) {
    return `${digits.slice(0, 2)}.***.***/****-${digits.slice(12, 14)}`;
  }
  if (digits.length >= 4) {
    return `${digits.slice(0, 2)}***${digits.slice(-2)}`;
  }
  return "***";
}

/** Mascara e-mail preservando apenas início do usuário e domínio ("joao@empresa.com" → "jo***@empresa.com"). */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return "";
  if (DEBUG_PII) return email;
  const clean = String(email).trim();
  if (!clean) return "";
  const at = clean.indexOf("@");
  if (at <= 0 || at === clean.length - 1) return "***";
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${visible}***@${domain}`;
}

/** Mascara endereço ocultando números, CEP e miolo do logradouro. */
export function maskAddress(address: string | null | undefined): string {
  if (!address) return "";
  if (DEBUG_PII) return address;
  const clean = String(address).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const redactedDigits = clean.replace(/\d+/g, "***");
  if (redactedDigits.length <= 8) return "***";
  return `${redactedDigits.slice(0, 6).trimEnd()}***${redactedDigits.slice(-6).trimStart()}`;
}

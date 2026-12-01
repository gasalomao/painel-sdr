import { createClient, type SupabaseClient } from "@supabase/supabase-js";

type AdminQueryResult = {
  data: null | unknown[];
  count: number | null;
  error: (Error & { code?: string }) | null;
};

type ChainProxy = Record<string, unknown>;

function isValidHttpUrl(url: string): boolean {
  return url.startsWith("http://") || url.startsWith("https://");
}

function isPlaceholderUrl(url: string): boolean {
  if (!isValidHttpUrl(url)) return true;
  if (url === "url_aqui") return true;
  const lower = url.toLowerCase();
  return lower.includes("placeholder") || lower.includes("example.supabase");
}

function createMissingKeyError(): Error & { code: string } {
  const err = new Error("SUPABASE_SERVICE_ROLE_KEY ausente em produção (fail-closed).") as Error & {
    code: string;
  };
  err.code = "SUPABASE_SERVICE_ROLE_MISSING";
  return err;
}

function createStaticResultChain(makeResult: () => AdminQueryResult): ChainProxy {
  const handler: ProxyHandler<ChainProxy> = {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then") {
        return (
          onFulfilled?: ((value: AdminQueryResult) => unknown) | null,
          onRejected?: ((reason: unknown) => unknown) | null,
        ) => Promise.resolve(makeResult()).then(onFulfilled ?? undefined, onRejected ?? undefined);
      }
      if (prop === "catch") {
        return (onRejected?: ((reason: unknown) => unknown) | null) =>
          Promise.resolve(makeResult()).catch(onRejected ?? undefined);
      }
      if (prop === "finally") {
        return (onFinally?: (() => void) | null) =>
          Promise.resolve(makeResult()).finally(onFinally ?? undefined);
      }
      if (prop === "getPublicUrl") {
        return () => ({ data: { publicUrl: "" } });
      }
      return (..._args: unknown[]) => createStaticResultChain(makeResult);
    },
  };
  return new Proxy({}, handler);
}

function createAdminProxy(mode: "fail_closed" | "test_mock"): SupabaseClient {
  const makeResult = (): AdminQueryResult =>
    mode === "fail_closed"
      ? { data: null, count: null, error: createMissingKeyError() }
      : { data: [], count: 0, error: null };

  const makeSingleResult = (): AdminQueryResult =>
    mode === "fail_closed"
      ? { data: null, count: null, error: createMissingKeyError() }
      : { data: null, count: 0, error: null };

  const storageHandler: ProxyHandler<ChainProxy> = {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
      if (prop === "from") {
        return () => createStaticResultChain(makeResult);
      }
      return (..._args: unknown[]) => Promise.resolve(makeResult());
    },
  };

  const authHandler: ProxyHandler<ChainProxy> = {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
      if (prop === "admin") {
        return new Proxy({}, authHandler);
      }
      return (..._args: unknown[]) =>
        Promise.resolve(
          mode === "fail_closed"
            ? { data: { user: null, session: null }, error: createMissingKeyError() }
            : { data: { user: null, session: null }, error: null },
        );
    },
  };

  const rootHandler: ProxyHandler<ChainProxy> = {
    get(_target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop === "then" || prop === "catch" || prop === "finally") return undefined;
      if (prop === "storage") return new Proxy({}, storageHandler);
      if (prop === "auth") return new Proxy({}, authHandler);
      if (prop === "from" || prop === "rpc" || prop === "schema") {
        return (..._args: unknown[]) => {
          const chain = createStaticResultChain(makeResult);
          return new Proxy(chain, {
            get(target, innerProp) {
              if (innerProp === "single" || innerProp === "maybeSingle") {
                return () => createStaticResultChain(makeSingleResult);
              }
              return Reflect.get(target, innerProp);
            },
          });
        };
      }
      return (..._args: unknown[]) => createStaticResultChain(makeResult);
    },
  };

  return new Proxy({}, rootHandler) as unknown as SupabaseClient;
}

export function createSupabaseAdminClient(): SupabaseClient {
  const supabaseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  const supabaseServiceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  const supabaseAnonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  const isProduction = process.env.NODE_ENV === "production";
  const isTestEnv = process.env.VITEST === "true" || process.env.NODE_ENV === "test";

  if (isProduction) {
    if (!supabaseServiceKey) {
      console.error(
        "[supabase_admin] CRÍTICO: SUPABASE_SERVICE_ROLE_KEY ausente em produção. Fallback para anon key bloqueado (fail-closed).",
      );
      return createAdminProxy("fail_closed");
    }
    if (isPlaceholderUrl(supabaseUrl)) {
      console.error(
        "[supabase_admin] CRÍTICO: NEXT_PUBLIC_SUPABASE_URL inválida/placeholder em produção. Acesso admin bloqueado (fail-closed).",
      );
      return createAdminProxy("fail_closed");
    }
    return createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }

  if (supabaseServiceKey && !isPlaceholderUrl(supabaseUrl)) {
    return createClient(supabaseUrl, supabaseServiceKey, {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    });
  }

  if (isTestEnv || isPlaceholderUrl(supabaseUrl)) {
    if (!isTestEnv) {
      console.warn(
        "⚠️ [supabase_admin] URL placeholder/ausente em desenvolvimento. Usando Proxy mock local.",
      );
    }
    return createAdminProxy("test_mock");
  }

  if (!supabaseServiceKey) {
    console.warn(
      "⚠️ ALERTA: SUPABASE_SERVICE_ROLE_KEY não encontrada no ambiente de desenvolvimento. Usando chave anon apenas fora de produção.",
    );
  }

  if (!supabaseAnonKey) {
    return createAdminProxy("test_mock");
  }

  return createClient(supabaseUrl, supabaseAnonKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export const supabaseAdmin: SupabaseClient = createSupabaseAdminClient();

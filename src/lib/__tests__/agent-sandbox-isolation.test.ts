import { describe, expect, it } from "vitest";
import {
  buildSandboxRemoteJid,
  buildSandboxScopeKey,
  buildSandboxStorageKey,
  clearSandboxMessages,
  MAX_SANDBOX_MESSAGES,
  purgeLegacyUnscopedSandboxKeys,
  readSandboxMessages,
  SANDBOX_STORAGE_PREFIX,
  writeSandboxMessages,
} from "../agent-sandbox-storage";

function createMemoryStorage(initial: Record<string, string> = {}): Storage {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("Isolamento de armazenamento do Sandbox por conta e agente", () => {
  it("exige clientId e agentId positivos para construir chaves de escopo", () => {
    expect(buildSandboxScopeKey(null, 1)).toBeNull();
    expect(buildSandboxScopeKey("", 1)).toBeNull();
    expect(buildSandboxScopeKey("client-a", 0)).toBeNull();
    expect(buildSandboxScopeKey("client-a", -3)).toBeNull();
    expect(buildSandboxScopeKey("client-a", 42)).toBe("client-a:42");

    expect(buildSandboxStorageKey("client-a", 42)).toBe(`${SANDBOX_STORAGE_PREFIX}client-a_42`);
    expect(buildSandboxStorageKey("client-b", 42)).toBe(`${SANDBOX_STORAGE_PREFIX}client-b_42`);
  });

  it("isola mensagens entre contas diferentes mesmo com o mesmo agentId", () => {
    const storage = createMemoryStorage();
    writeSandboxMessages(storage, "conta-a", 7, [
      { role: "user", content: "Conversa secreta da conta A" },
      { role: "agent", content: "Resposta da conta A" },
    ]);

    expect(readSandboxMessages(storage, "conta-a", 7)).toHaveLength(2);
    expect(readSandboxMessages(storage, "conta-b", 7)).toEqual([]);
    expect(readSandboxMessages(storage, "conta-a", 8)).toEqual([]);
  });

  it("nunca lê nem vaza chaves legadas sem clientId (sdr_test_messages_<id>)", () => {
    const storage = createMemoryStorage({
      sdr_test_messages_1: JSON.stringify([{ role: "agent", content: "Vazamento legado 1" }]),
      sdr_test_messages_7: JSON.stringify([{ role: "user", content: "Vazamento legado 7" }]),
      sdr_active_agent_id_conta_a: "7",
      sdr_agent_advanced_conta_a: "1",
    });

    expect(readSandboxMessages(storage, "conta-b", 1)).toEqual([]);
    expect(readSandboxMessages(storage, "conta-b", 7)).toEqual([]);

    const removed = purgeLegacyUnscopedSandboxKeys(storage);
    expect(removed).toBe(2);
    expect(storage.getItem("sdr_test_messages_1")).toBeNull();
    expect(storage.getItem("sdr_test_messages_7")).toBeNull();
    // Preserva chaves de preferência já escopadas por clientId
    expect(storage.getItem("sdr_active_agent_id_conta_a")).toBe("7");
    expect(storage.getItem("sdr_agent_advanced_conta_a")).toBe("1");
  });

  it("limita o histórico em MAX_SANDBOX_MESSAGES e remove legado no clearSandboxMessages", () => {
    const storage = createMemoryStorage({
      sdr_test_messages_9: JSON.stringify([{ role: "user", content: "legado" }]),
    });
    const many = Array.from({ length: MAX_SANDBOX_MESSAGES + 15 }, (_, idx) => ({
      role: idx % 2 === 0 ? ("user" as const) : ("agent" as const),
      content: `msg-${idx}`,
    }));

    writeSandboxMessages(storage, "conta-a", 9, many);
    const loaded = readSandboxMessages(storage, "conta-a", 9);
    expect(loaded).toHaveLength(MAX_SANDBOX_MESSAGES);
    expect(loaded[0].content).toBe("msg-15");

    clearSandboxMessages(storage, "conta-a", 9);
    expect(readSandboxMessages(storage, "conta-a", 9)).toEqual([]);
    expect(storage.getItem("sdr_test_messages_9")).toBeNull();
  });

  it("gera remoteJid de sandbox isolado por canal, cliente e agente", () => {
    expect(buildSandboxRemoteJid("whatsapp", "client-a", 12)).toBe("sandbox_client-a_12");
    expect(buildSandboxRemoteJid("whatsapp", "client-b", 12)).toBe("sandbox_client-b_12");
    expect(buildSandboxRemoteJid("instagram", "client-a", 12)).toBe("ig:sandbox_client-a_12");
  });
});

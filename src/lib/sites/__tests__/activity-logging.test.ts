// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityLogger } from "../activity-logger";
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-11T12:00:00Z")); });
afterEach(() => { vi.useRealTimers(); });
const last = (logger: ActivityLogger) => logger.getEvents().at(-1)!;
describe("activity logging behavior", () => {
  it("delivers events, unsubscribes idempotently and protects the returned list", () => {
    const logger = new ActivityLogger(), callback = vi.fn(), unsubscribe = logger.onActivity(callback);
    logger.info("Preparando");
    expect(callback).toHaveBeenCalledWith(expect.objectContaining({ type: "info", message: "Preparando" }));
    logger.getEvents().pop(); expect(logger.getEvents()).toHaveLength(1);
    unsubscribe(); unsubscribe(); logger.error("Falhou"); expect(callback).toHaveBeenCalledOnce();
    logger.clear(); expect(logger.getEvents()).toEqual([]);
  });
  it.each(["read", "read_files", "write", "create", "patch", "delete", "search", "list", "get_context", "assets", "checkpoint", "restore", "run_validation", "read_design_reference", "record_design_direction", "other"])("records %s correlation, duration and fallback", tool => {
    const logger = new ActivityLogger();
    for (const params of [undefined, { path: "src/App.tsx", paths: ["a", "b"], query: "title", name: "layout" }]) {
      const id = logger.toolStart(tool, params);
      expect(last(logger)).toMatchObject({ type: "tool_start", status: "pending", details: { toolName: tool } });
      vi.advanceTimersByTime(50);
      logger.toolComplete(id, { path: "src/App.tsx", saved: "src/App.tsx", length: 2, passed: true, name: "layout" });
      expect(last(logger)).toMatchObject({ type: "tool_complete", status: "success", duration: 50, details: { originalId: id } });
      logger.toolComplete(logger.toolStart(tool));
      expect(last(logger).message).not.toContain("undefined");
    }
    logger.toolComplete(logger.toolStart("run_validation"), { passed: false, errors: ["syntax"] });
    expect(last(logger).message).toContain("1 erro");
  });
  it("records tool failure and model retry timing without losing cumulative usage", () => {
    const logger = new ActivityLogger(), tool = logger.toolStart("patch");
    vi.advanceTimersByTime(10); logger.toolError(tool, "ambíguo"); expect(last(logger)).toMatchObject({ status: "error", duration: 10 });
    logger.toolError("missing", "missing"); logger.toolComplete("missing"); expect(last(logger).duration).toBeUndefined();
    const model = logger.modelStart("model", "editar");
    logger.modelThinking(model, "inspecionando"); logger.modelRetrying(model, 2, 3, 4);
    expect(last(logger).message).toContain("4s");
    vi.advanceTimersByTime(100); logger.modelError(model, "temporário", 1, 3);
    vi.advanceTimersByTime(100); logger.modelComplete(model, { inputTokens: 10, outputTokens: 5 });
    expect(last(logger).duration).toBe(200);
    logger.modelComplete(logger.modelStart("other"), { inputTokens: 2 });
    logger.modelComplete("missing", { outputTokens: 3 }); logger.modelComplete("missing");
    expect(logger.getTotalUsage()).toEqual({ inputTokens: 12, outputTokens: 8 });
    const failed = logger.modelStart("bad"); logger.modelError(failed, "fatal", 3, 3); logger.modelComplete(failed);
    expect(last(logger).duration).toBeUndefined(); logger.modelError("missing", "fatal");
  });
  it("records validation, build and informational milestones with explicit status", () => {
    const logger = new ActivityLogger();
    for (const type of ["static", "build"] as const) for (const passed of [true, false]) {
      const id = logger.validationStart(type); vi.advanceTimersByTime(1);
      logger.validationComplete(id, { passed, errors: passed ? [] : ["syntax"], warnings: [] });
      expect(last(logger)).toMatchObject({ status: passed ? "success" : "error", duration: 1 });
    }
    logger.validationComplete("missing", { passed: false, errors: [], warnings: [] });
    const build = logger.buildStart(); logger.buildProgress(build, "compilando"); vi.advanceTimersByTime(1); logger.buildComplete(build, true);
    expect(last(logger)).toMatchObject({ duration: 1, details: { screenshots: true } });
    logger.buildComplete("missing"); logger.buildError(logger.buildStart(), "compile"); logger.buildError("missing", "compile");
    logger.checkpointCreated("before"); logger.revisionCreated("123456789"); logger.thinking("inspect"); logger.planning("patch"); logger.info("ready"); logger.error("failed");
    expect(logger.getEvents().slice(-6).map(event => event.type)).toEqual(["checkpoint_created", "revision_created", "thinking", "planning", "info", "error"]);
  });
});

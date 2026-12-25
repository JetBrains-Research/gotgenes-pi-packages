/**
 * Composition-root tests for `subagentsExtension(pi)`.
 *
 * These assert the wiring contract that unit tests cannot see: what the root's
 * `io.createSession` hands to the SDK. The replay logic itself is covered by
 * `test/session/provider-inheritance.test.ts`, but those tests pass whether or
 * not the root calls it — only this file fails if the wiring is removed.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sdk = vi.hoisted(() => {
  interface Recorded {
    native: unknown[];
    configured: Array<[string, unknown]>;
  }
  const childRegistrations: Recorded = { native: [], configured: [] };
  const childRuntime = { marker: "child-runtime" };
  return {
    childRegistrations,
    childRuntime,
    createRuntime: vi.fn(async (_paths: { authPath: string; modelsPath: string }): Promise<unknown> => childRuntime),
    createAgentSession: vi.fn(
      async (_options: Record<string, unknown>): Promise<unknown> => ({
        session: { marker: "session" },
      }),
    ),
    // Stands in for `new ModelRegistry(runtime)`; records what the root replays.
    ModelRegistry: vi.fn(function (this: Record<string, unknown>, runtime: unknown) {
      this.runtimeGivenToRegistry = runtime;
      this.registerProvider = (a: unknown, b?: unknown) => {
        if (b === undefined) childRegistrations.native.push(a);
        else childRegistrations.configured.push([a as string, b]);
      };
    }),
  };
});

vi.mock("@earendil-works/pi-coding-agent", async () => {
  const actual =
    await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
      "@earendil-works/pi-coding-agent",
    );
  return {
    ...actual,
    createAgentSession: sdk.createAgentSession,
    ModelRegistry: sdk.ModelRegistry,
    ModelRuntime: { create: sdk.createRuntime },
  };
});

vi.mock("#src/lifecycle/create-subagent-session", async () => {
  const actual = await vi.importActual<typeof import("#src/lifecycle/create-subagent-session")>(
    "#src/lifecycle/create-subagent-session",
  );
  return { ...actual, createSubagentSession: vi.fn() };
});

import { DefaultResourceLoader } from "@earendil-works/pi-coding-agent";
import subagentsExtension from "#src/index";
import { createSubagentSession } from "#src/lifecycle/create-subagent-session";
import { getSubagentsService } from "#src/service/service";
import { createSettingsDirs, type SettingsDirs } from "#test/helpers/tmp-settings-dirs";
import { makeModel } from "./helpers/make-model";
import { createMockSession, createSubagentSessionStub, toSubagentSession } from "./helpers/mock-session";

function makePi() {
  const tools = new Map<string, any>();
  const handlers = new Map<string, any[]>();
  return {
    pi: {
      registerMessageRenderer: vi.fn(),
      registerTool: vi.fn((tool: any) => tools.set(tool.name, tool)),
      registerCommand: vi.fn(),
      on: vi.fn((event: string, handler: any) => {
        const registered = handlers.get(event);
        if (registered) registered.push(handler);
        else handlers.set(event, [handler]);
      }),
      events: { emit: vi.fn(), on: vi.fn(() => vi.fn()) },
      appendEntry: vi.fn(),
      sendMessage: vi.fn(),
      exec: vi.fn(),
      getAllTools: vi.fn((): { name: string }[] => []),
    } as any,
    tools,
    handlers,
    /**
     * Invoke every handler registered for `event`, in registration order.
     *
     * Pi fans an event out to all of one extension's handlers for it — "A single
     * extension may register multiple handlers for the same event" (the SDK's
     * `ExtensionRunner`). A fixture keyed one-handler-per-event would keep only the
     * last registration, hiding a second one instead of exercising it.
     */
    fire: async (event: string, ...args: any[]) => {
      for (const handler of handlers.get(event) ?? []) {
        await handler(...args);
      }
    },
  };
}

/** The parent registry the root reads runtime registrations from. */
function makeParentRegistry() {
  const native = { id: "native-bridge" };
  const config = { api: "anthropic-messages", apiKey: "not-used" };
  return {
    native,
    config,
    registry: {
      find: vi.fn(),
      getAvailable: vi.fn(() => []),
      getRegisteredProviderIds: vi.fn(() => ["claude-bridge", "native-bridge"]),
      getRegisteredNativeProvider: vi.fn((id: string) => (id === "native-bridge" ? native : undefined)),
      getRegisteredProviderConfig: vi.fn((id: string) => (id === "claude-bridge" ? config : undefined)),
    } as any,
  };
}

/** A UI context that records what the widget registers on it. */
function makeRecordingUI() {
  return { setStatus: vi.fn(), setWidget: vi.fn() };
}

/**
 * Isolated temp-directory + `process.cwd()` spy harness for composition-root tests.
 * Optionally isolates `HOME` and `PI_CODING_AGENT_DIR` so host `~/.pi/agent/`
 * never leaks into tests, and cleans up everything in `dispose()`.
 */
function createTempCwdHarness(
  prefix: string,
  options?: { isolateEnv?: boolean; agentDir?: string; extraDirs?: string[] },
) {
  const cwd = mkdtempSync(join(tmpdir(), prefix));
  const extraDirs = (options?.extraDirs ?? []).map((p) => mkdtempSync(join(tmpdir(), p)));
  const originalHome = process.env.HOME;
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  if (options?.isolateEnv) {
    process.env.HOME = cwd;
    if (options.agentDir !== undefined) process.env.PI_CODING_AGENT_DIR = options.agentDir;
    else delete process.env.PI_CODING_AGENT_DIR;
  } else if (options?.agentDir !== undefined) {
    process.env.PI_CODING_AGENT_DIR = options.agentDir;
  }
  const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
  return {
    cwd,
    extraDirs,
    dispose() {
      cwdSpy.mockRestore();
      if (options?.isolateEnv) {
        if (originalHome == null) delete process.env.HOME;
        else process.env.HOME = originalHome;
      }
      if (options?.isolateEnv || options?.agentDir !== undefined) {
        if (originalAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
      }
      rmSync(cwd, { recursive: true, force: true });
      for (const dir of extraDirs) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** The session context Pi hands a `session_start` handler. */
function makeSessionStartCtx(
  parentRegistry: unknown,
  ui: ReturnType<typeof makeRecordingUI>,
  hasUI = false,
) {
  return {
    hasUI,
    ui,
    cwd: process.cwd(),
    model: undefined,
    modelRegistry: parentRegistry,
    sessionManager: {
      getSessionId: vi.fn(() => "session-1"),
      getSessionFile: vi.fn(() => "/sessions/parent.jsonl"),
      getBranch: vi.fn(() => []),
    },
    getSystemPrompt: vi.fn(() => "parent prompt"),
    isProjectTrusted: vi.fn(() => true),
  } as any;
}

/** Run the extension far enough to capture the deps bag the root assembled. */
async function captureSessionFactoryIO(parentRegistry: unknown) {
  vi.mocked(createSubagentSession).mockResolvedValue(
    toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
  );
  const { pi, tools, fire } = makePi();
  subagentsExtension(pi);
  await fire("session_start", {}, makeSessionStartCtx(parentRegistry, makeRecordingUI()));

  await tools.get("subagent").execute(
    "tool-call-1",
    {
      prompt: "hi",
      description: "child",
      subagent_type: "general-purpose",
      run_in_background: true,
    },
    undefined,
    undefined,
  );

  expect(createSubagentSession).toHaveBeenCalled();
  const [, deps] = vi.mocked(createSubagentSession).mock.calls[0];
  return deps;
}

describe("composition root: io.createSession", () => {
  it("gives the child its own model runtime carrying the parent's runtime-registered providers", async () => {
    sdk.childRegistrations.native.length = 0;
    sdk.childRegistrations.configured.length = 0;
    sdk.createAgentSession.mockClear();
    const { registry, native, config } = makeParentRegistry();

    const io = (await captureSessionFactoryIO(registry)).io;
    await io.createSession({
      cwd: "/tmp/child",
      agentDir: "/mock/agent-dir",
      sessionManager: {} as any,
      settingsManager: {} as any,
      modelRegistry: registry,
      tools: [],
      resourceLoader: {} as any,
    });

    // The child is handed a runtime, not the registry the SDK now ignores.
    expect(sdk.createAgentSession).toHaveBeenCalledTimes(1);
    const [options] = sdk.createAgentSession.mock.calls[0];
    expect(options.modelRuntime).toBe(sdk.childRuntime);
    expect(options).not.toHaveProperty("modelRegistry");

    // Both registration forms are replayed onto the child's own registry.
    expect(sdk.childRegistrations.native).toEqual([native]);
    expect(sdk.childRegistrations.configured).toEqual([["claude-bridge", config]]);
  });

  it("derives the child runtime's auth and models paths from the session's agent dir", async () => {
    sdk.createRuntime.mockClear();
    const { registry } = makeParentRegistry();

    const io = (await captureSessionFactoryIO(registry)).io;
    await io.createSession({
      cwd: "/tmp/child",
      agentDir: "/mock/agent-dir",
      sessionManager: {} as any,
      settingsManager: {} as any,
      modelRegistry: registry,
      tools: [],
      resourceLoader: {} as any,
    });

    expect(sdk.createRuntime).toHaveBeenCalledWith({
      authPath: "/mock/agent-dir/auth.json",
      modelsPath: "/mock/agent-dir/models.json",
    });
  });
});

describe("composition root: message renderers", () => {
  // The shutdown notice (`subagent-shutdown-notice`) is deliberately absent: it
  // is short, carries no result to collapse, and renders with Pi's default.
  it("registers a renderer for every result-carrying message type the extension sends", () => {
    const { pi } = makePi();
    subagentsExtension(pi);

    const registered = vi
      .mocked(pi.registerMessageRenderer)
      .mock.calls.map((call: unknown[]) => call[0] as string);

    expect(registered).toEqual([
      "subagent-notification",
      "subagent-update",
      "subagent-workspace-notice",
    ]);
  });
});

describe("composition root: widget activation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the widget for an agent spawned with no model tool call", async () => {
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const ui = makeRecordingUI();
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, ui, true));

    // The reported path: a command handler spawning through the published
    // service, so nothing in the parent loop ever emits a tool call.
    getSubagentsService()!.spawn("general-purpose", "hi", { description: "child" });

    expect(ui.setWidget).toHaveBeenCalled();

    await fire("session_shutdown", {}, {});
  });

  it("ages a finished agent out of the widget on the parent's next turn", async () => {
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const ui = makeRecordingUI();
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, ui, true));

    getSubagentsService()!.spawn("general-purpose", "hi", { description: "child" });
    await vi.advanceTimersByTimeAsync(300);

    // The run finished within this turn, so the row is seeded at age 0 and still shown.
    expect(ui.setWidget).toHaveBeenLastCalledWith("agents", expect.any(Function), expect.anything());

    await fire("turn_start", {}, { signal: undefined });

    expect(ui.setWidget).toHaveBeenLastCalledWith("agents", undefined);

    await fire("session_shutdown", {}, {});
  });

  it("no longer subscribes to tool_execution_start", () => {
    const { pi, handlers } = makePi();

    subagentsExtension(pi);

    expect(handlers.has("tool_execution_start")).toBe(false);
  });
});

describe("composition root: widget teardown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * Run the extension and drive one background agent to completion, leaving the
   * widget registered and its interval live.
   *
   * The agent must be **terminal** before the shutdown. An agent still running
   * at shutdown is aborted by the lifecycle handler, and the notification that
   * abort settles lands after `manager.dispose()` has emptied the registry — so
   * `update()` takes its idle path into `clearWidget()` and tears the widget
   * down incidentally, whether or not anything called `dispose()`. A completed
   * agent produces no such notification (`disposeSession()` notifies no
   * observer), so the teardown is observable only if it was actually wired.
   */
  async function completeAgentIntoWidget() {
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const ui = makeRecordingUI();
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, ui, true));
    getSubagentsService()!.spawn("general-purpose", "hi", { description: "child" });
    await vi.advanceTimersByTimeAsync(300);

    // The run finished within this turn, so the row lingers and the widget stays up.
    expect(ui.setWidget).toHaveBeenLastCalledWith("agents", expect.any(Function), expect.anything());
    return { ui, fire };
  }

  it("stops the widget's update interval on session_shutdown", async () => {
    const { fire } = await completeAgentIntoWidget();
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    await fire("session_shutdown", {}, {});

    expect(vi.getTimerCount()).toBe(0);
  });

  it("unregisters the widget and status entry on session_shutdown", async () => {
    const { ui, fire } = await completeAgentIntoWidget();

    await fire("session_shutdown", {}, {});

    expect(ui.setWidget).toHaveBeenLastCalledWith("agents", undefined);
    expect(ui.setStatus).toHaveBeenLastCalledWith("subagents", undefined);
  });
});

describe("composition root: prompt-inheritance wiring", () => {
  /**
   * Run the extension through one parent turn and one spawn, and return what
   * the root handed `createSubagentSession`.
   *
   * Only this file fails if the `before_agent_start` capture or the resolver
   * entry is dropped from the deps bag — the unit tests for each half pass
   * whether or not the root wires them together.
   */
  async function spawnAfterParentTurn(systemPromptOptions?: unknown) {
    // The module mock is shared across this file, so drop earlier tests' calls
    // before reading back the one this spawn makes.
    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI()));
    if (systemPromptOptions !== undefined) {
      await fire("before_agent_start", { systemPromptOptions });
    }

    await tools.get("subagent").execute(
      "tool-call-1",
      {
        prompt: "hi",
        description: "child",
        subagent_type: "general-purpose",
        run_in_background: true,
      },
      undefined,
      undefined,
    );

    return vi.mocked(createSubagentSession).mock.calls[0];
  }

  it("captures the parent's prompt options and renders them into the spawn snapshot", async () => {
    // Pi hands over the whole options object, project context included, so the
    // exact assertion is what pins that the snapshot leaves that block behind
    // for each child to resolve against its own directory (#918).
    const [params] = await spawnAfterParentTurn({
      customPrompt: "You are a specialist.",
      contextFiles: [{ path: "/repo/AGENTS.md", content: "Repo rules." }],
    });

    expect(params.snapshot.portablePrompt).toBe("You are a specialist.");
  });

  it("leaves the snapshot's portable parts absent when the parent has run no turn", async () => {
    const [params] = await spawnAfterParentTurn();

    expect(params.snapshot.portablePrompt).toBeUndefined();
  });

  describe("the session factory's inheritance resolver", () => {
    let harness: ReturnType<typeof createTempCwdHarness>;

    beforeEach(() => {
      harness = createTempCwdHarness("pi-root-inherit-");
      mkdirSync(join(harness.cwd, ".pi"), { recursive: true });
      writeFileSync(
        join(harness.cwd, ".pi", "subagents.json"),
        JSON.stringify({ promptInheritance: { "claude-bridge": "portable" } }),
      );
    });

    afterEach(() => {
      harness.dispose();
    });

    it("answers portable for a provider the operator configured", async () => {
      const [, deps] = await spawnAfterParentTurn();

      expect(deps.resolvePromptInheritance("claude-bridge")).toBe("portable");
    });

    it("answers full for a provider the operator did not configure", async () => {
      const [, deps] = await spawnAfterParentTurn();

      expect(deps.resolvePromptInheritance("anthropic")).toBe("full");
    });
  });

  describe("the session factory's project-context loader", () => {
    let workspace: string;

    beforeEach(() => {
      workspace = mkdtempSync(join(tmpdir(), "pi-root-context-"));
      writeFileSync(join(workspace, "AGENTS.md"), "Worktree rules.");
    });

    afterEach(() => {
      rmSync(workspace, { recursive: true, force: true });
    });

    it("reads the directory it is asked about, not the parent's", async () => {
      const [, deps] = await spawnAfterParentTurn();

      expect(deps.io.assemblerIO.loadProjectContext(workspace)).toContain(
        `<project_instructions path="${join(workspace, "AGENTS.md")}">`,
      );
    });
  });
});

describe("composition root: parent tool list", () => {
  it("reads the parent's registered tools when a child asks, not when the extension loads", async () => {
    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI()));
    await tools.get("subagent").execute(
      "tool-call-1",
      { prompt: "hi", description: "child", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
    );
    const [, deps] = vi.mocked(createSubagentSession).mock.calls[0];

    // An MCP server connects in the background, so its tools register after load.
    vi.mocked(pi.getAllTools).mockReturnValue([{ name: "read" }, { name: "mcp__github__get_issue" }]);

    expect(deps.listParentToolNames()).toEqual(["read", "mcp__github__get_issue"]);
  });
});

describe("composition root: child project trust", () => {
  /**
   * Start a parent session whose project trust is `trusted`, spawn one child,
   * and return what the root handed `createSubagentSession`.
   */
  async function spawnUnderParentTrust(trusted: boolean) {
    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);
    const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
    ctx.isProjectTrusted = vi.fn(() => trusted);
    await fire("session_start", {}, ctx);

    await tools.get("subagent").execute(
      "tool-call-1",
      { prompt: "hi", description: "child", subagent_type: "general-purpose", run_in_background: true },
      undefined,
      undefined,
    );

    return vi.mocked(createSubagentSession).mock.calls[0];
  }

  it("carries an untrusted parent's decision into the spawn snapshot", async () => {
    await spawnUnderParentTrust(false);

    expect(createSubagentSession).toHaveBeenCalledWith(
      expect.objectContaining({ snapshot: expect.objectContaining({ projectTrusted: false }) }),
      expect.anything(),
    );
  });

  describe("the child's settings and resources", () => {
    let dirs: SettingsDirs;

    beforeEach(() => {
      dirs = createSettingsDirs("settings.json");
      dirs.writeGlobal({ theme: "solarized" });
      writeSkill(join(dirs.globalDir, "skills"), "global-skill");
      dirs.writeProject({ theme: "dark" });
      mkdirSync(join(dirs.projectDir, ".pi", "extensions"), { recursive: true });
      writeFileSync(
        join(dirs.projectDir, ".pi", "extensions", "project-ext.ts"),
        "export default function () {}\n",
      );
      writeSkill(join(dirs.projectDir, ".pi", "skills"), "project-pi-skill");
      writeSkill(join(dirs.projectDir, ".agents", "skills"), "project-agents-skill");
    });

    afterEach(() => {
      dirs.dispose();
    });

    /**
     * Build a child's settings and resources through the root's own IO, the way
     * `createSubagentSession` composes them, over the fixture directories.
     */
    async function loadChild(projectTrusted: boolean) {
      const [, deps] = await spawnUnderParentTrust(projectTrusted);
      const settings = deps.io.createSettingsManager(dirs.projectDir, dirs.globalDir, { projectTrusted });
      const loader = deps.io.createResourceLoader({
        cwd: dirs.projectDir,
        agentDir: dirs.globalDir,
        settingsManager: deps.io.createLoaderSettingsManager(settings),
      });
      if (!(loader instanceof DefaultResourceLoader)) throw new Error("expected Pi's DefaultResourceLoader");
      await loader.reload();
      return {
        settings,
        loadsProjectExtension: loader
          .getExtensions()
          .extensions.some((extension) => extension.path.endsWith("project-ext.ts")),
        skillNames: loader.getSkills().skills.map((skill) => skill.name),
      };
    }

    it("loads none of an untrusted project's settings, extensions, or skills", async () => {
      const child = await loadChild(false);

      expect(child.settings.isProjectTrusted()).toBe(false);
      expect(child.settings.getProjectSettings()).toEqual({});
      expect(child.loadsProjectExtension).toBe(false);
      // Membership, not the whole list: the host's user-level ~/.agents/skills
      // also loads, and it varies by machine.
      expect(child.skillNames).toContain("global-skill");
      expect(child.skillNames).not.toContain("project-pi-skill");
      expect(child.skillNames).not.toContain("project-agents-skill");
    });

    it("loads a trusted project's settings, extensions, and skills", async () => {
      const child = await loadChild(true);

      expect(child.settings.isProjectTrusted()).toBe(true);
      expect(child.settings.getProjectSettings()).toEqual({ theme: "dark" });
      expect(child.loadsProjectExtension).toBe(true);
      // Membership, for the same host-dependence as above.
      expect(child.skillNames).toContain("project-pi-skill");
      expect(child.skillNames).toContain("project-agents-skill");
    });
  });

  describe("under excludedExtensionPackages", () => {
    let harness: ReturnType<typeof createTempCwdHarness>;
    let settingsDir: string;

    beforeEach(() => {
      // Untrusted sessions ignore project `.pi/subagents.json`, so configure
      // excludedExtensionPackages in the user's global agent dir.
      harness = createTempCwdHarness("pi-root-trust-", { isolateEnv: true });
      settingsDir = harness.cwd;
      process.env.PI_CODING_AGENT_DIR = settingsDir;
      writeFileSync(
        join(settingsDir, "subagents.json"),
        JSON.stringify({ excludedExtensionPackages: ["npm:excluded-pkg"] }),
      );
    });

    afterEach(() => {
      harness.dispose();
    });

    it("keeps the session's untrusted decision in the loader's filtered view", async () => {
      const [, deps] = await spawnUnderParentTrust(false);
      const settings = deps.io.createSettingsManager(settingsDir, settingsDir, { projectTrusted: false });

      const loaderSettings = deps.io.createLoaderSettingsManager(settings);

      expect(loaderSettings).not.toBe(settings);
      expect(loaderSettings.isProjectTrusted()).toBe(false);
    });
  });
});

/** Write a minimal skill named `name` under `skillsDir`. */
function writeSkill(skillsDir: string, name: string): void {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(
    join(skillsDir, name, "SKILL.md"),
    `---\nname: ${name}\ndescription: Fixture skill ${name}\n---\nInstructions.\n`,
  );
}

describe("composition root: shutdown notice", () => {
  it("tells the parent session which running agents a reload stopped", async () => {
    const stub = createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl");
    // The child's turn loop never settles, so it is still running at shutdown.
    stub.runTurnLoop.mockReturnValue(new Promise(() => {}));
    vi.mocked(createSubagentSession).mockResolvedValue(toSubagentSession(stub));
    const { pi, fire } = makePi();
    subagentsExtension(pi);
    await fire("session_start", {}, makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI()));

    const service = getSubagentsService()!;
    const id = service.spawn("general-purpose", "hi", { description: "child" });
    await vi.waitFor(() => {
      expect(service.getRecord(id)?.outputFile).toBe("/sessions/child.jsonl");
    });

    await fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, {});

    expect(pi.sendMessage).toHaveBeenCalledWith(
      {
        customType: "subagent-shutdown-notice",
        content: [
          "`/reload` stopped these subagents before they finished, so their results will not arrive:",
          `- \`${id}\` (general-purpose) "child": was running. Transcript: \`/sessions/child.jsonl\``,
          "Spawn them again if the work is still needed.",
        ].join("\n"),
        display: true,
      },
      { triggerTurn: false },
    );
  });
});

describe("composition root: session cwd sync", () => {
  let harness: ReturnType<typeof createTempCwdHarness>;
  let hostDir: string;
  let projectDir: string;

  beforeEach(() => {
    harness = createTempCwdHarness("pi-root-host-", {
      isolateEnv: true,
      extraDirs: ["pi-root-project-"],
    });
    hostDir = harness.cwd;
    projectDir = harness.extraDirs[0];
    mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
    writeFileSync(
      join(projectDir, ".pi", "subagents.json"),
      JSON.stringify({ promptInheritance: { "claude-bridge": "portable" } }),
    );
    writeFileSync(
      join(projectDir, ".pi", "agents", "session-cwd-fixture-agent.md"),
      "---\nname: session-cwd-fixture-agent\ndescription: Fixture agent in projectDir\n---\nReview the diff.\n",
    );
  });

  afterEach(() => {
    harness.dispose();
  });

  it("reloads settings, custom agents, and the subagent tool when session_start provides a different ctx.cwd", async () => {
    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);

    expect(tools.get("subagent").description).not.toContain("session-cwd-fixture-agent");
    const registerCallsBefore = vi.mocked(pi.registerTool).mock.calls.length;

    const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
    ctx.cwd = projectDir;
    await fire("session_start", {}, ctx);

    expect(vi.mocked(pi.registerTool).mock.calls.length).toBe(registerCallsBefore + 1);
    expect(tools.get("subagent").description).toContain("session-cwd-fixture-agent");

    const prepare = vi.fn(async () => undefined);
    const disposeProvider = getSubagentsService()!.registerWorkspaceProvider({ prepare });
    try {
      await tools.get("subagent").execute(
        "tool-call-1",
        {
          prompt: "hi",
          description: "child",
          subagent_type: "session-cwd-fixture-agent",
          run_in_background: true,
        },
        undefined,
        undefined,
      );
      await vi.waitFor(() => {
        expect(createSubagentSession).toHaveBeenCalled();
      });
      const [params, deps] = vi.mocked(createSubagentSession).mock.calls[0];
      expect(params.type).toBe("session-cwd-fixture-agent");
      expect(deps.registry.resolveAgentConfig("session-cwd-fixture-agent").description).toBe(
        "Fixture agent in projectDir",
      );
      expect(deps.resolvePromptInheritance("claude-bridge")).toBe("portable");
      expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ baseCwd: projectDir }));
    } finally {
      disposeProvider();
      await fire("session_shutdown", {}, {});
    }
  });

  it("skips redundant reloads and tool re-registration when session_start ctx.cwd matches process.cwd() (even with trailing slash)", async () => {
    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const registerCallsBefore = vi.mocked(pi.registerTool).mock.calls.length;
    vi.mocked(pi.events.emit).mockClear();

    const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
    ctx.cwd = `${hostDir}/`;
    await fire("session_start", {}, ctx);

    expect(vi.mocked(pi.registerTool).mock.calls.length).toBe(registerCallsBefore);
    expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:settings_loaded", expect.anything());

    await fire("session_shutdown", {}, {});
  });

  it("skips pi.registerTool() on cwd change when rendered agent tool metadata did not change", async () => {
    const cleanProjectDir = mkdtempSync(join(tmpdir(), "pi-root-clean-"));
    try {
      const { pi, fire } = makePi();
      subagentsExtension(pi);

      const registerCallsBefore = vi.mocked(pi.registerTool).mock.calls.length;
      const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
      ctx.cwd = cleanProjectDir;
      await fire("session_start", {}, ctx);

      expect(vi.mocked(pi.registerTool).mock.calls.length).toBe(registerCallsBefore);

      await fire("session_shutdown", {}, {});
    } finally {
      rmSync(cleanProjectDir, { recursive: true, force: true });
    }
  });

  it("skips project settings and project custom agents when ctx.isProjectTrusted() returns false", async () => {
    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);

    const registerCallsBefore = vi.mocked(pi.registerTool).mock.calls.length;
    const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
    ctx.cwd = projectDir;
    ctx.isProjectTrusted = () => false;
    await fire("session_start", {}, ctx);

    expect(vi.mocked(pi.registerTool).mock.calls.length).toBe(registerCallsBefore);
    expect(tools.get("subagent").description).not.toContain("session-cwd-fixture-agent");

    await tools.get("subagent").execute(
      "tool-call-untrusted",
      {
        prompt: "hi",
        description: "child",
        subagent_type: "session-cwd-fixture-agent",
        run_in_background: true,
      },
      undefined,
      undefined,
    );
    await vi.waitFor(() => {
      expect(createSubagentSession).toHaveBeenCalled();
    });
    const [params, deps] = vi.mocked(createSubagentSession).mock.calls[0];
    // Untrusted project agent was not loaded, so unknown type fell back to general-purpose.
    expect(params.type).toBe("general-purpose");
    expect(deps.resolvePromptInheritance("claude-bridge")).toBe("full");

    await fire("session_shutdown", {}, {});
  });
});

describe("composition root: malformed custom agent warnings (#1191)", () => {
  let harness: ReturnType<typeof createTempCwdHarness>;
  let projectDir: string;

  beforeEach(() => {
    harness = createTempCwdHarness("pi-root-yaml-", { isolateEnv: true });
    projectDir = harness.cwd;
    mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
  });

  afterEach(() => {
    harness.dispose();
  });

  it("notifies once on session_start, deduplicates repeated tool reloads, and re-notifies if fixed then re-broken", async () => {
    const brokenPath = join(projectDir, ".pi", "agents", "broken.md");
    writeFileSync(brokenPath, "---\ndescription: a: b: c\n---\n\nBroken.");
    writeFileSync(
      join(projectDir, ".pi", "agents", "healthy.md"),
      "---\ndescription: Healthy\n---\n\nHealthy.",
    );

    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );
    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);

    const notify = vi.fn();
    const ui = { ...makeRecordingUI(), notify };
    const ctx = makeSessionStartCtx(makeParentRegistry().registry, ui, true);

    await fire("session_start", {}, ctx);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining(brokenPath),
      "warning",
    );
    expect(String(notify.mock.calls[0][0])).not.toContain("\n");

    // Repeated subagent tool execution reloads the registry, but does not spam the same warning.
    await tools.get("subagent").execute(
      "tc-1",
      { prompt: "hi", description: "child", subagent_type: "healthy", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    expect(notify).toHaveBeenCalledTimes(1);

    // Fixing the file clears the warning state; re-breaking it notifies again.
    writeFileSync(brokenPath, "---\ndescription: Fixed\n---\n\nFixed.");
    await tools.get("subagent").execute(
      "tc-2",
      { prompt: "hi", description: "child", subagent_type: "healthy", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    expect(notify).toHaveBeenCalledTimes(1);

    writeFileSync(brokenPath, "---\ndescription: a: b: c\n---\n\nBroken again.");
    await tools.get("subagent").execute(
      "tc-3",
      { prompt: "hi", description: "child", subagent_type: "healthy", run_in_background: true },
      undefined,
      undefined,
      ctx,
    );
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenLastCalledWith(
      expect.stringContaining(brokenPath),
      "warning",
    );

    await fire("session_shutdown", {}, {});
  });

  it("does not latch or emit warnings when ctx.hasUI is false, and re-notifies after session_before_switch", async () => {
    const brokenPath = join(projectDir, ".pi", "agents", "broken.md");
    writeFileSync(brokenPath, "---\ndescription: a: b: c\n---\n\nBroken.");

    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const headlessNotify = vi.fn();
    const headlessCtx = makeSessionStartCtx(
      makeParentRegistry().registry,
      { ...makeRecordingUI(), notify: headlessNotify } as any,
      false,
    );
    await fire("session_start", {}, headlessCtx);
    expect(headlessNotify).not.toHaveBeenCalled();

    // Switching to an interactive UI session still emits the unlatched warning.
    const uiNotify = vi.fn();
    const uiCtx = makeSessionStartCtx(
      makeParentRegistry().registry,
      { ...makeRecordingUI(), notify: uiNotify } as any,
      true,
    );
    await fire("session_start", {}, uiCtx);
    expect(uiNotify).toHaveBeenCalledTimes(1);

    await fire("session_before_switch", {}, {});
    await fire("session_start", {}, uiCtx);
    expect(uiNotify).toHaveBeenCalledTimes(2);

    await fire("session_shutdown", {}, {});
  });

  it("surfaces unclosed frontmatter warnings via the shared notifier (#1196)", async () => {
    const unclosedPath = join(projectDir, ".pi", "agents", "unclosed.md");
    writeFileSync(unclosedPath, "---\ndescription: Missing close\ntools: read\n\nPrompt.");

    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const notify = vi.fn();
    const ui = { ...makeRecordingUI(), notify };
    const ctx = makeSessionStartCtx(makeParentRegistry().registry, ui, true);
    await fire("session_start", {}, ctx);

    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(
      `Skipped custom agent ${unclosedPath}: the frontmatter opened with '---' has no closing '---'`,
      "warning",
    );

    await fire("session_shutdown", {}, {});
  });
});

describe("composition root: --no-session temp session dir cleanup", () => {
  it("keeps child transcripts readable during the session and deletes the temp root only after manager.dispose() finishes", async () => {
    vi.mocked(createSubagentSession).mockClear();
    let childSessionDir: string | undefined;
    let dirExistedDuringDispose: boolean | undefined;

    vi.mocked(createSubagentSession).mockImplementation(async (params, deps) => {
      childSessionDir = deps.io.deriveSessionDir(params.parentSession?.parentSessionFile, "/tmp/project");
      mkdirSync(childSessionDir, { recursive: true });
      const transcript = join(childSessionDir, "child.jsonl");
      writeFileSync(transcript, '{"type":"session"}\n');

      const stub = createSubagentSessionStub(createMockSession(), transcript);
      stub.dispose.mockImplementation(async () => {
        await Promise.resolve();
        dirExistedDuringDispose = existsSync(transcript);
      });
      return toSubagentSession(stub);
    });

    let tempRoot: string | undefined;
    try {
      const { pi, tools, fire } = makePi();
      subagentsExtension(pi);

      const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
      ctx.sessionManager.getSessionFile = vi.fn(() => undefined);
      await fire("session_start", {}, ctx);

      await tools.get("subagent").execute(
        "tc-1",
        { prompt: "hi", description: "child", subagent_type: "general-purpose", run_in_background: true },
        undefined,
        undefined,
      );

      await vi.waitFor(() => {
        expect(childSessionDir).toBeDefined();
      });
      tempRoot = dirname(childSessionDir!);
      expect(existsSync(join(childSessionDir!, "child.jsonl"))).toBe(true);

      await fire("session_shutdown", {}, {});

      expect(dirExistedDuringDispose).toBe(true);
      expect(existsSync(tempRoot)).toBe(false);
    } finally {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("preserves --no-session transcripts on reload and deletes them on final shutdown", async () => {
    vi.mocked(createSubagentSession).mockClear();
    let childSessionDir: string | undefined;

    vi.mocked(createSubagentSession).mockImplementation(async (params, deps) => {
      childSessionDir = deps.io.deriveSessionDir(params.parentSession?.parentSessionFile, "/tmp/project");
      mkdirSync(childSessionDir, { recursive: true });
      const transcript = join(childSessionDir, "child.jsonl");
      writeFileSync(transcript, '{"type":"session"}\n');
      return toSubagentSession(createSubagentSessionStub(createMockSession(), transcript));
    });

    let tempRoot: string | undefined;
    try {
      const first = makePi();
      subagentsExtension(first.pi);

      const ctx = makeSessionStartCtx(makeParentRegistry().registry, makeRecordingUI());
      ctx.sessionManager.getSessionFile = vi.fn(() => undefined);
      await first.fire("session_start", {}, ctx);

      await first.tools.get("subagent").execute(
        "tc-1",
        { prompt: "hi", description: "child", subagent_type: "general-purpose", run_in_background: true },
        undefined,
        undefined,
      );

      await vi.waitFor(() => {
        expect(childSessionDir).toBeDefined();
      });
      tempRoot = dirname(childSessionDir!);
      const transcript = join(childSessionDir!, "child.jsonl");

      await first.fire("session_shutdown", { type: "session_shutdown", reason: "reload" }, {});
      expect(existsSync(transcript)).toBe(true);

      // Reloaded extension instance cleans up preserved roots on final shutdown.
      const reloaded = makePi();
      subagentsExtension(reloaded.pi);
      await reloaded.fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, {});
      expect(existsSync(tempRoot)).toBe(false);
    } finally {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});

describe("composition root: combined Jan 15 stack integration", () => {
  let harness: ReturnType<typeof createTempCwdHarness>;
  let projectDir: string;

  beforeEach(() => {
    harness = createTempCwdHarness("pi-stack-host-", {
      isolateEnv: true,
      extraDirs: ["pi-stack-project-"],
    });
    projectDir = harness.extraDirs[0];
    mkdirSync(join(projectDir, ".pi", "agents"), { recursive: true });
  });

  afterEach(() => {
    harness.dispose();
  });

  it("combines ctx.cwd sync (#1224), YAML/unclosed frontmatter warnings (#1191/#1196), case-override (#07), and --no-session active-run shutdown", async () => {
    const badYamlPath = join(projectDir, ".pi", "agents", "bad-yaml.md");
    const unclosedPath = join(projectDir, ".pi", "agents", "unclosed.md");
    writeFileSync(badYamlPath, "---\ndescription: a: b: c\n---\n\nBroken YAML.");
    writeFileSync(unclosedPath, "---\ndescription: Unclosed\ntools: read\n\nPrompt.");
    writeFileSync(
      join(projectDir, ".pi", "agents", "explore.md"),
      "---\ndescription: Project Lowercase Explore\ntools: read\n---\n\nProject explore.",
    );

    vi.mocked(createSubagentSession).mockClear();
    let childSessionDir: string | undefined;
    let transcriptDuringRunFinish: boolean | undefined;
    let outputFileDuringRunFinish: string | undefined;
    const turnGate = Promise.withResolvers<{ responseText: string; turnBudget: undefined }>();

    vi.mocked(createSubagentSession).mockImplementation(async (params, deps) => {
      childSessionDir = deps.io.deriveSessionDir(params.parentSession?.parentSessionFile, projectDir);
      mkdirSync(childSessionDir, { recursive: true });
      const transcript = join(childSessionDir, "child.jsonl");
      writeFileSync(transcript, '{"type":"session"}\n');

      const stub = createSubagentSessionStub(createMockSession(), transcript);
      stub.runTurnLoop.mockImplementation((_prompt, opts) => {
        opts?.signal?.addEventListener("abort", () => {
          setTimeout(() => turnGate.resolve({ responseText: "aborted", turnBudget: undefined }), 10);
        });
        return turnGate.promise as any;
      });
      return toSubagentSession(stub);
    });

    let tempRoot: string | undefined;
    try {
      const { pi, tools, fire } = makePi();
      subagentsExtension(pi);
      const service = getSubagentsService()!;

      pi.events.emit.mockImplementation((channel: string, data: { id?: string }) => {
        if ((channel === "subagents:failed" || channel === "subagents:completed") && data.id) {
          const rec = service.getRecord(data.id);
          outputFileDuringRunFinish = rec?.outputFile;
          transcriptDuringRunFinish = rec?.outputFile ? existsSync(rec.outputFile) : false;
        }
      });

      const notify = vi.fn();
      const ui = { ...makeRecordingUI(), notify };
      const ctx = makeSessionStartCtx(makeParentRegistry().registry, ui, true);
      ctx.cwd = projectDir;
      ctx.sessionManager.getSessionFile = vi.fn(() => undefined);
      await fire("session_start", {}, ctx);

      // Both #1191 and #1196 warnings surfaced as single-line toasts; #07 replaced Explore in place.
      expect(notify).toHaveBeenCalledTimes(2);
      const messages = notify.mock.calls.map((call) => String(call[0]));
      expect(messages.some((m) => m.includes(badYamlPath) && !m.includes("\n"))).toBe(true);
      expect(messages.some((m) => m.includes(unclosedPath))).toBe(true);
      expect(tools.get("subagent").description).toContain("Project Lowercase Explore");
      expect(tools.get("subagent").description).not.toContain("Available types: general-purpose, Explore");

      // Spawn active background child on overridden lowercase "explore" in --no-session mode.
      await tools.get("subagent").execute(
        "tc-stack",
        { prompt: "scan", description: "child", subagent_type: "Explore", run_in_background: true },
        undefined,
        undefined,
        ctx,
      );

      await vi.waitFor(() => {
        expect(childSessionDir).toBeDefined();
      });
      tempRoot = dirname(childSessionDir!);
      const [spawnParams] = vi.mocked(createSubagentSession).mock.calls[0];
      expect(spawnParams.type).toBe("explore");

      // Shutdown while active: aborted run settles while record & transcript still exist, then tempRoot is removed.
      await fire("session_shutdown", { type: "session_shutdown", reason: "quit" }, {});
      expect(outputFileDuringRunFinish).toBe(join(childSessionDir!, "child.jsonl"));
      expect(transcriptDuringRunFinish).toBe(true);
      expect(existsSync(tempRoot)).toBe(false);
    } finally {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it("suppresses untrusted project agents and warnings when ctx.isProjectTrusted() is false", async () => {
    writeFileSync(join(projectDir, ".pi", "agents", "unclosed.md"), "---\ndescription: Broken\n\nPrompt.");

    const { pi, fire } = makePi();
    subagentsExtension(pi);

    const notify = vi.fn();
    const ui = { ...makeRecordingUI(), notify };
    const ctx = makeSessionStartCtx(makeParentRegistry().registry, ui, true);
    ctx.cwd = projectDir;
    ctx.isProjectTrusted = () => false;
    await fire("session_start", {}, ctx);

    expect(notify).not.toHaveBeenCalled();
    await fire("session_shutdown", {}, {});
  });

  it("enforces #1214 + strict-provider model rules (proxy:ingrazzio/pro, pi-virtual, blank input, unavailable provider)", async () => {
    const parentModel = makeModel({ id: "gpt-6.2-sol", name: "GPT 6.2 Sol", provider: "proxy:ingrazzio" });
    const models = [
      parentModel,
      makeModel({
        id: "claude-opus-5-5-eco",
        name: "Claude Opus 5.5 (Eco)",
        provider: "proxy:ingrazzio",
        api: "pi-virtual",
      }),
      makeModel({
        id: "anthropic/claude-sonnet-4-6",
        name: "Anthropic: Claude Sonnet 4.6",
        provider: "openrouter",
      }),
    ];
    const modelRegistry = {
      find: (provider: string, id: string) => models.find((m) => m.provider === provider && m.id === id),
      getAll: () => models,
      getAvailable: () => models,
    };

    vi.mocked(createSubagentSession).mockClear();
    vi.mocked(createSubagentSession).mockResolvedValue(
      toSubagentSession(createSubagentSessionStub(createMockSession(), "/sessions/child.jsonl")),
    );

    const { pi, tools, fire } = makePi();
    subagentsExtension(pi);

    const ctx = makeSessionStartCtx(modelRegistry, makeRecordingUI(), false);
    ctx.model = parentModel;
    await fire("session_start", {}, ctx);

    // proxy:ingrazzio/pro does not hijack to gpt-6.2-sol
    const proRes = await tools.get("subagent").execute(
      "tc-pro",
      { prompt: "hi", description: "pro", subagent_type: "general-purpose", model: "proxy:ingrazzio/pro" },
      undefined,
      undefined,
      ctx,
    );
    expect(proRes.content[0].text).toContain('Model not found: "proxy:ingrazzio/pro"');

    // pi-virtual model is excluded from fuzzy matching
    const ecoRes = await tools.get("subagent").execute(
      "tc-eco",
      { prompt: "hi", description: "eco", subagent_type: "general-purpose", model: "eco" },
      undefined,
      undefined,
      ctx,
    );
    expect(ecoRes.content[0].text).toContain('Model not found: "eco"');

    // Unavailable explicit anthropic/sonnet does not leak to openrouter
    const leakRes = await tools.get("subagent").execute(
      "tc-leak",
      { prompt: "hi", description: "leak", subagent_type: "general-purpose", model: "anthropic/sonnet" },
      undefined,
      undefined,
      ctx,
    );
    expect(leakRes.content[0].text).toContain('Model not found: "anthropic/sonnet"');

    // Blank model input trims to unset and inherits parentModel
    await tools.get("subagent").execute(
      "tc-blank",
      {
        prompt: "hi",
        description: "blank",
        subagent_type: "general-purpose",
        model: "   ",
        run_in_background: true,
      },
      undefined,
      undefined,
      ctx,
    );
    await vi.waitFor(() => {
      expect(createSubagentSession).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(createSubagentSession).mock.calls[0][0].model).toEqual(parentModel);

    await fire("session_shutdown", {}, {});
  });
});

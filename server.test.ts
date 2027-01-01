import { describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeMessageDispatchHookContext,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin, { parseRuntimeSettings } from "./server.js";

const primaryContext = makePluginAgentConfigurationContext({
  thread: {
    id: "thread-primary",
    title: "Implement feature",
    parentThreadId: null,
    sourceThreadId: null,
  },
  project: {
    id: "project-test",
    kind: "standard",
    name: "Test",
    gitRemoteUrl: null,
  },
  environment: {
    id: "environment-test",
    name: null,
    path: "/workspace",
    workspaceProvisionType: "unmanaged",
    branchName: null,
  },
  host: { id: "host-test", name: "Test host" },
  provider: {
    id: "codex",
    model: "gpt-5.6",
    capabilities: { supportsNativeUserQuestion: false },
  },
  origin: { kind: null, pluginId: null },
});

async function idleThread({ threadId }: { threadId: string }) {
  return makeThreadResponse({
    id: threadId,
    projectId: "project-test",
    environmentId: "environment-test",
    providerId: "codex",
    title: threadId === "thread-primary" ? "Implement feature" : "Advisor",
    status: "idle",
  });
}

function timeline(maxSeq: number) {
  return {
    rows: [{ kind: "conversation", role: "assistant", text: "Implemented it." }],
    maxSeq,
  };
}

async function loadAdvisor(
  output: string,
  storedSettings: Record<string, string | boolean> = {},
) {
  let timelineSeq = 42;
  let currentOutput = output;
  let runningThreads: RunningThread[] = [];
  const spawn = vi.fn(async (_args: { prompt?: string }) =>
    makeThreadResponse({
      id: "thread-advisor",
      projectId: "project-test",
      environmentId: "environment-test",
      providerId: "codex",
      originPluginId: "advisor",
      visibility: "hidden",
      status: "active",
    }),
  );
  const host = createFakePluginHost({
    pluginId: "advisor",
    settings: { autoReview: false, ...storedSettings },
    sdk: {
      threads: {
        timeline: async () => timeline(timelineSeq),
        get: idleThread,
        listRunning: async () =>
          runningThreads.map((thread) => ({ id: thread.id, hostId: "host-test" })),
        list: async (args?: { threadIds?: readonly string[]; parentThreadId?: string }) =>
          runningThreads
            .filter(
              (thread) =>
                (args?.threadIds === undefined || args.threadIds.includes(thread.id)) &&
                (args?.parentThreadId === undefined ||
                  thread.parentThreadId === args.parentThreadId),
            )
            .map((thread) =>
              makeThreadResponse({
                id: thread.id,
                title: thread.title,
                parentThreadId: thread.parentThreadId,
                status: thread.status,
              }),
            ),
        spawn,
        wait: async () => ({ matched: true }),
        output: async () => ({ output: currentOutput }),
        send: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        defaultExecutionOptions: async () => ({
          model: "gpt-5.6",
          serviceTier: "none",
          reasoningLevel: "high",
          permissionMode: "accept-edits",
          source: "client/turn/start",
        }),
      },
    },
  });
  await plugin(host.bb);
  await host.harness.resolveAgentConfiguration(primaryContext);
  return {
    ...host,
    spawn,
    setTimelineSeq(next: number) {
      timelineSeq = next;
    },
    setAdvisorOutput(next: string) {
      currentOutput = next;
    },
    setRunningThreads(next: RunningThread[]) {
      runningThreads = next;
    },
  };
}

function untilAborted({ signal }: { signal?: AbortSignal }): Promise<never> {
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")), {
      once: true,
    });
  });
}

function reviewerApproval(status: "pending" | "resolved") {
  return {
    id: "interaction-1",
    threadId: "thread-advisor",
    turnId: "turn-1",
    providerId: "claude-code",
    providerRequestId: "request-1",
    providerThreadId: "provider-thread-1",
    createdAt: 1,
    resolvedAt: status === "resolved" ? 2 : null,
    status,
    statusReason: null,
    resolution: null,
    payload: {
      kind: "approval" as const,
      availableDecisions: ["allow_once" as const, "deny" as const],
      reason: null,
      subject: {
        kind: "command" as const,
        itemId: "item-1",
        command: "node -e 'console.log(1)'",
        cwd: "/workspace",
        actions: [],
        sessionGrant: null,
      },
    },
  };
}

interface RunningThread {
  id: string;
  title: string;
  parentThreadId: string | null;
  status: "starting" | "active" | "idle";
}

async function loadAutoAdvisor(output: string) {
  const host = await loadAdvisor(output);
  await host.harness.setSettings({ autoReview: true });
  return host;
}

type AdvisorHarness = Awaited<ReturnType<typeof loadAdvisor>>["harness"];

function primaryMessages(harness: AdvisorHarness, threadId: string) {
  return harness.sdk.callsTo("threads.send").flatMap(([call]) => {
    const send = call as {
      threadId: string;
      mode: string;
      input: { text: string; visibility?: string }[];
    };
    return send.threadId === threadId ? [send] : [];
  });
}

async function startTurn(
  harness: AdvisorHarness,
  threadId = "thread-primary",
): Promise<string | null> {
  const before = primaryMessages(harness, threadId).length;
  const thread = makeThreadResponse({
    id: threadId,
    projectId: "project-test",
    environmentId: "environment-test",
    providerId: "codex",
    visibility: "visible",
    status: "active",
  });
  harness.sdk.stub("threads.get", async () => thread);
  await harness.resolveAgentConfiguration({
    ...primaryContext,
    thread: { ...primaryContext.thread, id: threadId },
  });
  const { errors } = await harness.emitThreadEvent("thread.active", { thread });
  harness.sdk.stub("threads.get", idleThread);
  expect(errors).toEqual([]);
  const sent = primaryMessages(harness, threadId);
  return sent.length > before ? sent[sent.length - 1]!.input[0]!.text : null;
}

describe("advisor agent configuration", () => {
  it("requires the advisor gate for primary threads but not plugin-owned reviewers", async () => {
    const { harness } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    const primary = await harness.resolveAgentConfiguration(primaryContext);
    expect(primary.tools.map((tool) => tool.name)).toEqual(["advisor_review"]);
    expect(primary.instructions).toContain("MUST call advisor_review");

    const reviewer = await harness.resolveAgentConfiguration({
      ...primaryContext,
      thread: { ...primaryContext.thread, id: "thread-advisor" },
      origin: { kind: null, pluginId: "advisor" },
    });
    expect(reviewer.tools).toEqual([]);
    expect(reviewer.instructions).toBeNull();
  });
});

describe("per-thread advisor switch", () => {
  const PASS_OUTPUT = `ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`;

  it("reports a thread with no choice of its own as following the default", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);

    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: true, override: null, globalEnabled: true });

    await harness.setSettings({ enabled: false });

    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: false, override: null, globalEnabled: false });
  });

  it("withholds the tool and instructions from a thread switched off", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);

    await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: false,
    });

    const gated = await harness.resolveAgentConfiguration(primaryContext);
    expect(gated.tools).toEqual([]);
    expect(gated.instructions).toBeNull();

    // A sibling thread that never chose is untouched by the other's override.
    const sibling = await harness.resolveAgentConfiguration({
      ...primaryContext,
      thread: { ...primaryContext.thread, id: "thread-other" },
    });
    expect(sibling.tools.map((tool) => tool.name)).toEqual(["advisor_review"]);
  });

  it("runs in a thread switched on while the global default is off", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.setSettings({ enabled: false });

    expect(
      (await harness.resolveAgentConfiguration(primaryContext)).tools,
    ).toEqual([]);

    const state = await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: true,
    });
    expect(state).toEqual({
      enabled: true,
      override: true,
      globalEnabled: false,
    });

    const opted = await harness.resolveAgentConfiguration(primaryContext);
    expect(opted.tools.map((tool) => tool.name)).toEqual(["advisor_review"]);
  });

  it("returns a thread to the default when its override is cleared", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);

    await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: false,
    });
    await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: null,
    });

    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: true, override: null, globalEnabled: true });
    expect(
      (await harness.resolveAgentConfiguration(primaryContext)).tools.map(
        (tool) => tool.name,
      ),
    ).toEqual(["advisor_review"]);
  });

  it("refuses the tool in a thread switched off after the session got it", async () => {
    const { harness, spawn } = await loadAdvisor(PASS_OUTPUT);

    // The tool set is handed to a provider session when it starts, so a thread
    // switched off mid-session is still holding the tool from when it was on.
    await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: false,
    });
    const answer = await harness.callAgentTool(
      "advisor_review",
      { focus: "" },
      { threadId: "thread-primary", projectId: "project-test" },
    );

    expect(spawn).not.toHaveBeenCalled();
    expect(answer).toContain("switched off for this thread");
    // A refusal that reads as a clean bill of health would be worse than no
    // gate at all.
    expect(answer).toContain("not an approval");
  });

  it("controls one thread from the CLI and returns it to the global default", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    expect((await harness.runCli(["disable", "thread-primary"])).exitCode).toBe(0);
    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: false, override: false, globalEnabled: true });
    expect(await harness.callRpc("threadToggle", { threadId: "thread-other" }))
      .toEqual({ enabled: true, override: null, globalEnabled: true });
    await harness.setSettings({ enabled: false });
    expect((await harness.runCli(["enable", "thread-primary"])).exitCode).toBe(0);
    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: true, override: true, globalEnabled: false });
    expect((await harness.runCli(["follow", "thread-primary"])).exitCode).toBe(0);
    expect(await harness.callRpc("threadToggle", { threadId: "thread-primary" }))
      .toEqual({ enabled: false, override: null, globalEnabled: false });
  });

  it("preserves the thread override on archive and removes it on deletion", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    const thread = makeThreadResponse({ id: "thread-primary" });
    await harness.callRpc("setThreadToggle", { threadId: thread.id, enabled: false });
    await harness.emitThreadEvent("thread.archived", { thread });
    expect(await harness.callRpc("threadToggle", { threadId: thread.id }))
      .toEqual({ enabled: false, override: false, globalEnabled: true });
    await harness.emitThreadEvent("thread.deleted", { thread });
    expect(await harness.callRpc("threadToggle", { threadId: thread.id }))
      .toEqual({ enabled: true, override: null, globalEnabled: true });
  });

  it("leaves new threads on the global default independently of existing overrides", async () => {
    const { bb, harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.callRpc("setThreadToggle", { threadId: "thread-primary", enabled: false });
    for (const projectId of ["project-test", "project-other"]) {
      const thread = makeThreadResponse({ id: `new-${projectId}`, projectId });
      await harness.emitThreadEvent("thread.created", { thread });
      expect(await harness.callRpc("threadToggle", { threadId: thread.id }))
        .toEqual({ enabled: true, override: null, globalEnabled: true });
    }
    expect(bb.storage.database().prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'advisor_new_thread_default'",
    ).get()).toBeUndefined();
  });

  it("skips the post-turn review of a thread switched off", async () => {
    const { harness, spawn } = await loadAutoAdvisor(PASS_OUTPUT);

    await harness.callRpc("setThreadToggle", {
      threadId: "thread-primary",
      enabled: false,
    });
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });

    expect(spawn).not.toHaveBeenCalled();
  });
});

describe("advisor storage migrations", () => {
  it("preserves legacy selections and sessions while adding reasoning state", async () => {
    const host = createFakePluginHost({ pluginId: "advisor" });
    const db = host.bb.storage.database();
    db.exec(`
      CREATE TABLE advisor_sessions (
        primary_thread_id TEXT PRIMARY KEY,
        advisor_thread_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE advisor_host_models (
        host_id TEXT PRIMARY KEY,
        provider_id TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO advisor_sessions VALUES (
        'primary', 'reviewer', 'codex', 'gpt-old', 1, 1
      );
      INSERT INTO advisor_host_models VALUES (
        'host-old', 'codex', 'gpt-old', 1
      );
      CREATE TABLE advisor_reviews (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        primary_thread_id TEXT NOT NULL,
        source_seq INTEGER NOT NULL,
        severity TEXT NOT NULL,
        summary TEXT NOT NULL,
        details TEXT NOT NULL,
        normalized TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER
      );
      INSERT INTO advisor_reviews (
        primary_thread_id, source_seq, severity, summary, details,
        normalized, created_at, delivered_at
      ) VALUES (
        'primary', 7, 'concern', 'Legacy finding', 'old details',
        'legacy finding old details', 1, 1
      );
    `);

    await plugin(host.bb);

    expect(
      db
        .prepare(
          `SELECT provider_id, model, reasoning_level
           FROM advisor_host_models WHERE host_id = 'host-old'`,
        )
        .get(),
    ).toEqual({
      provider_id: "codex",
      model: "gpt-old",
      reasoning_level: "default",
    });
    // A legacy session carries no environment, so it can never match a live
    // one and is rebuilt against the primary thread's current environment.
    expect(
      db
        .prepare(
          `SELECT provider_id, model, reasoning_level, environment_id
           FROM advisor_sessions WHERE primary_thread_id = 'primary'`,
        )
        .get(),
    ).toEqual({
      provider_id: "codex",
      model: "gpt-old",
      reasoning_level: "legacy",
      environment_id: "",
    });
    // A pre-existing review survives with defaults the surfaces can render:
    // no repeat lineage, and empty provenance rather than a bogus model name.
    expect(
      db
        .prepare(
          `SELECT severity, repeat_of, provider_id, model, reasoning_level,
                  advisor_thread_id, resolved_at, resolved_reason
           FROM advisor_reviews WHERE primary_thread_id = 'primary'`,
        )
        .get(),
    ).toEqual({
      severity: "concern",
      repeat_of: null,
      provider_id: "",
      model: "",
      reasoning_level: "",
      advisor_thread_id: "",
      resolved_at: null,
      resolved_reason: "",
    });
  });
});

describe("advisor settings compatibility", () => {
  it("exposes auto-continue as an opt-in native settings control", async () => {
    const { harness } = await loadAdvisor("severity: pass\nsummary: fine");
    expect(harness.registrations.settingsDescriptors.autoContinue).toMatchObject(
      {
        type: "boolean",
        label: "Auto-continue on late findings",
        default: false,
      },
    );
  });

  it("uses the native language setting in the actual reviewer prompt", async () => {
    const { harness, spawn } = await loadAdvisor("severity: pass\nsummary: fine", {
      findingsLanguage: "  简体中文  ",
    });
    expect(harness.registrations.settingsDescriptors.findingsLanguage).toMatchObject({
      type: "string",
      label: "Findings language",
      default: "",
    });
    await harness.callAgentTool("advisor_review", { focus: "" }, { threadId: "thread-primary", projectId: "project-test" });
    expect(spawn.mock.calls[0]?.[0].prompt).toContain('Findings language (JSON data): "简体中文"');
    await harness.lifecycle.dispose();
  });

  it("appends the additional-instructions setting to the real reviewer prompt", async () => {
    const extra = "Only report defects that change behaviour.";
    const { harness, spawn } = await loadAdvisor("severity: pass\nsummary: fine", {
      additionalInstructions: `  ${extra}  `,
    });
    expect(
      harness.registrations.settingsDescriptors.additionalInstructions,
    ).toMatchObject({
      type: "string",
      label: "Additional instructions",
      experimental_multiline: true,
      default: "",
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "" },
      { threadId: "thread-primary", projectId: "project-test" },
    );
    const prompt = spawn.mock.calls[0]?.[0].prompt ?? "";
    expect(prompt).toContain(extra);
    // Trimmed, appended after the format, and fenced.
    expect(prompt).toContain(`<<<\n${extra}\n>>>`);
    expect(prompt.indexOf(extra)).toBeGreaterThan(
      prompt.indexOf("END_ADVISOR_RESULT"),
    );
    await harness.lifecycle.dispose();
  });

  it("leaves the reviewer prompt untouched when the setting is empty", async () => {
    const { harness, spawn } = await loadAdvisor("severity: pass\nsummary: fine", {
      additionalInstructions: "   ",
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "" },
      { threadId: "thread-primary", projectId: "project-test" },
    );
    const prompt = spawn.mock.calls[0]?.[0].prompt ?? "";
    expect(prompt).not.toContain("Additional instructions from the operator");
    await harness.lifecycle.dispose();
  });

  it("maps a legacy stored timeout value to the new labeled setting", async () => {
    const common = {
      enabled: true,
      autoReview: false,
      autoContinue: false,
      advisorReasoning: "inherit",
      severityThreshold: "nit",
      watchdogFile: "WATCHDOG.md",
    };
    expect(
      parseRuntimeSettings({
        ...common,
        timeoutSeconds: "30",
        transcriptSize: "20000",
      }),
    ).toMatchObject({ timeoutSeconds: 30, transcriptSize: 20_000 });
    expect(
      parseRuntimeSettings({
        ...common,
        timeoutSeconds: "30 seconds",
        transcriptSize: "20,000 characters",
      }),
    ).toMatchObject({ timeoutSeconds: 30, transcriptSize: 20_000 });
    expect(
      parseRuntimeSettings({
        ...common,
        timeoutSeconds: "obsolete",
        transcriptSize: "obsolete",
      }),
    ).toMatchObject({ timeoutSeconds: 120, transcriptSize: 60_000 });
  });

  // Parsing legacy values is not enough on its own: the host reads stored
  // settings in apps/server/src/services/plugins/plugin-settings.ts and drops
  // any select value missing from `options`, substituting the default before
  // the plugin ever sees it. These strings are already on disk from earlier
  // versions and are historical facts, so they must stay declared.
  const LEGACY_PERSISTED_SELECT_VALUES = {
    timeoutSeconds: ["30", "60", "120", "300", "600"],
    transcriptSize: ["20000", "60000", "120000"],
  } as const;

  it("still declares every legacy value it claims to accept", async () => {
    const { harness } = await loadAdvisor("severity: pass\nsummary: fine");
    for (const [key, legacyValues] of Object.entries(
      LEGACY_PERSISTED_SELECT_VALUES,
    )) {
      const descriptor = harness.registrations.settingsDescriptors[key];
      expect(descriptor?.type).toBe("select");
      const options = descriptor?.type === "select" ? descriptor.options : [];
      for (const legacy of legacyValues) {
        expect(options).toContain(legacy);
      }
    }
  });

  it("honours a legacy stored timeout through the host's select filter", async () => {
    // End-to-end past the filter above — the unit test on parseRuntimeSettings
    // cannot see a value the host already replaced with the default.
    const { harness } = await loadAdvisor(
      `ADVISOR_RESULT
severity: pass
summary: fine
details:
none
END_ADVISOR_RESULT`,
      { timeoutSeconds: "30" },
    );
    await harness.callAgentTool(
      "advisor_review",
      { focus: "" },
      { threadId: "thread-primary", projectId: "project-test" },
    );
    expect(harness.sdk.callsTo("threads.wait")).toEqual([
      [expect.objectContaining({ timeoutMs: 30_000 })],
    ]);
  });
});

describe("advisor review gate", () => {
  it("gives the reviewer a bounded deadline and requires a final-only response", async () => {
    const { harness, spawn } = await loadAdvisor(
      `ADVISOR_RESULT
severity: pass
key: none
summary: Looks correct
details:
- none
resolved: none
END_ADVISOR_RESULT`,
      { timeoutSeconds: "2 minutes" },
    );

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Check the focused change." },
      { threadId: "thread-primary", projectId: "project-test" },
    );

    const prompt = spawn.mock.lastCall?.[0].prompt;
    expect(prompt).toBeDefined();
    expect(prompt).toContain("stops this review after 120 seconds");
    expect(prompt).toContain("reserve the final 30 seconds");
    expect(prompt).toContain("Do not send progress updates");
    expect(prompt).toContain("at most 6 read-only inspection or command actions");
    expect(prompt).toContain("Do not rerun broad test suites or builds");
    expect(prompt).toContain("has not written its final answer yet");
    expect(prompt).toContain("must never be reported as a missing-answer finding");
  });

  it("scales a 30-second review budget and steers finalization before cutoff", async () => {
    vi.useFakeTimers();
    try {
      const { harness, spawn } = await loadAdvisor(
        `ADVISOR_RESULT
severity: pass
key: none
summary: Looks correct
details:
- none
resolved: none
END_ADVISOR_RESULT`,
        { timeoutSeconds: "30 seconds" },
      );
      const send = vi.fn(async () => ({ ok: true as const }));
      harness.sdk.stub("threads.send", send);
      harness.sdk.stub(
        "threads.wait",
        async () =>
          await new Promise<{ matched: true }>((resolve) => {
            setTimeout(() => resolve({ matched: true }), 22_500);
          }),
      );

      const result = harness.callAgentTool(
        "advisor_review",
        { focus: "Check the focused change." },
        { threadId: "thread-primary", projectId: "project-test" },
      );
      await vi.advanceTimersByTimeAsync(22_000);

      const prompt = spawn.mock.lastCall?.[0].prompt;
      expect(prompt).toContain("stops this review after 30 seconds");
      expect(prompt).toContain("reserve the final 8 seconds");
      expect(prompt).toContain("at most 1 read-only inspection or command actions");
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "thread-advisor",
          mode: "steer-if-active",
        }),
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toContain("Advisor pass");
    } finally {
      vi.useRealTimers();
    }
  });

  it("spawns a hidden review-only reviewer in the same environment", async () => {
    const { harness, spawn } = await loadAdvisor(`ADVISOR_RESULT
severity: concern
summary: Verification is incomplete
details:
- Run the focused integration test.
END_ADVISOR_RESULT`);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          // Wider modes are also on offer: the reviewer must take the
          // narrowest one it accepts.
          capabilities: {
            permissionModes: ["accept-edits", "auto", "full"],
          },
        },
      ],
      models: [],
      modelLoadError: null,
    }));

    await expect(
      harness.callAgentTool(
        "advisor_review",
        { focus: "Implemented the route and ran typecheck." },
        { threadId: "thread-primary", projectId: "project-test" },
      ),
    ).resolves.toContain("Advisor concern: Verification is incomplete");

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "project-test",
        providerId: "codex",
        model: "gpt-5.6",
        permissionMode: "accept-edits",
        environment: { type: "reuse", environmentId: "environment-test" },
        visibility: "hidden",
        lifecycleOwnerThreadId: "thread-primary",
      }),
    );
    expect(harness.sdk.callsTo("threads.wait")).toEqual([
      [expect.objectContaining({ threadId: "thread-advisor", status: "idle" })],
    ]);
  });

  it("deduplicates a review of the same timeline sequence", async () => {
    const { harness, spawn } = await loadAdvisor(`ADVISOR_RESULT
severity: nit
summary: Rename the helper
details:
- The current name is ambiguous.
END_ADVISOR_RESULT`);

    const first = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review naming." },
      { threadId: "thread-primary" },
    );
    const second = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review naming again." },
      { threadId: "thread-primary" },
    );

    expect(second).toBe(first);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(harness.sdk.callsTo("threads.output")).toHaveLength(1);
  });
});

describe("post-turn advisor", () => {
  it("queues actionable advice behind the next primary turn as the reviewer", async () => {
    const { harness } = await loadAutoAdvisor(`ADVISOR_RESULT
severity: blocker
summary: The claimed test did not run
details:
- Run the integration test and report its actual result.
END_ADVISOR_RESULT`);

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });

    const nextTurn = await startTurn(harness);
    expect(primaryMessages(harness, "thread-primary")).toMatchObject([{
      mode: "queue-if-active",
      senderThreadId: "thread-advisor",
      input: [{ visibility: "agent-only" }],
    }]);
    expect(nextTurn).toContain("late independent review");
    expect(nextTurn).toContain("The claimed test did not run");
    // A running session ignores changed instructions, so they never carry it.
    expect((await harness.resolveAgentConfiguration(primaryContext)).instructions)
      .not.toContain("late independent review");

    expect(await startTurn(harness)).toBeNull();
  });

  it("does not review hidden worker threads", async () => {
    const { harness, spawn } = await loadAutoAdvisor(`ADVISOR_RESULT
severity: pass
summary: Fine
details:
none
END_ADVISOR_RESULT`);

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "hidden-worker",
        visibility: "hidden",
        originPluginId: "workflows",
      }),
      lastAssistantText: "Worker finished.",
    });

    expect(spawn).not.toHaveBeenCalled();
  });
});

const BLOCKER_OUTPUT = `ADVISOR_RESULT
severity: blocker
summary: The claimed test did not run
details:
- Run the integration test and report its actual result.
END_ADVISOR_RESULT`;

describe("manual advisor review", () => {
  it("returns started:false while a review is already in flight", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    let releaseWait: (() => void) | undefined;
    const wait = vi.fn(
      async () =>
        await new Promise<{ matched: true }>((resolve) => {
          releaseWait = () => resolve({ matched: true });
        }),
    );
    harness.sdk.stub("threads.wait", wait);

    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: true, waiting: false });
    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: false, waiting: false });

    const during = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { reviewing: boolean };
    expect(during.reviewing).toBe(true);

    await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
    releaseWait!();
    await vi.waitFor(async () => {
      const after = (await harness.callRpc("threadReviews", {
        threadId: "thread-primary",
      })) as { reviewing: boolean; reviews: unknown[] };
      expect(after.reviewing).toBe(false);
      expect(after.reviews).toHaveLength(1);
    });

    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { severity: string } | null };
    expect(pending.advice?.severity).toBe("blocker");
  });

  it("waits for an active turn instead of reviewing an incomplete answer", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    let primaryStatus: "active" | "idle" = "active";
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: threadId === "thread-primary" ? "visible" : "hidden",
        status: threadId === "thread-primary" ? primaryStatus : "idle",
      }),
    );

    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: false, waiting: true });
    const waiting = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { lifecycle: string };
    expect(waiting.lifecycle).toBe("waiting");
    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);

    primaryStatus = "idle";
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
        status: "idle",
      }),
      lastAssistantText: "The completed public answer.",
    });
    const completed = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { lifecycle: string };
    expect(completed.lifecycle).toBe("changes-requested");
  });

  it("does not mistake an older output for completion of a cancelled latest turn", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub(
      "threads.timeline",
      async () =>
        ({
          rows: [
            {
              kind: "conversation",
              role: "assistant",
              turnId: "turn-1",
              text: "Older completed answer.",
            },
            {
              kind: "conversation",
              role: "user",
              turnId: "turn-2",
              text: "New request whose turn was cancelled.",
            },
          ],
          maxSeq: 43,
        }) as never,
    );

    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: false, waiting: true });
    expect(harness.sdk.callsTo("threads.spawn")).toHaveLength(0);
  });

  it("settles a waiting review when the primary turn fails", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: threadId === "thread-primary" ? "visible" : "hidden",
        status: threadId === "thread-primary" ? "active" : "idle",
      }),
    );

    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: false, waiting: true });
    await harness.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
        status: "idle",
      }),
      error: "provider stopped",
    });

    const settled = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { lifecycle: string; latestUnavailableReason: string | null };
    expect(settled.lifecycle).toBe("unavailable");
    expect(settled.latestUnavailableReason).toContain("primary turn failed");
  });

  it("settles a waiting review when idle arrives without a public answer", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) =>
      makeThreadResponse({
        id: threadId,
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: threadId === "thread-primary" ? "visible" : "hidden",
        status: threadId === "thread-primary" ? "active" : "idle",
      }),
    );

    await expect(
      harness.callRpc("requestReview", { threadId: "thread-primary" }),
    ).resolves.toEqual({ started: false, waiting: true });
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
        status: "idle",
      }),
      lastAssistantText: null,
    });

    const settled = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { lifecycle: string; latestUnavailableReason: string | null };
    expect(settled.lifecycle).toBe("unavailable");
    expect(settled.latestUnavailableReason).toContain(
      "without a completed public answer",
    );
  });
});

describe("late-finding continuation", () => {
  it.each([
    { name: "thread switched off", globalEnabled: true, override: false, sends: 0 },
    { name: "default switched off", globalEnabled: false, override: null, sends: 0 },
    { name: "thread on despite disabled default", globalEnabled: false, override: true, sends: 1 },
  ])("rechecks the effective setting after review: $name", async ({ globalEnabled, override, sends }) => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.setSettings({ autoContinue: true });
    harness.sdk.stub("threads.wait", async () => {
      await harness.setSettings({ enabled: globalEnabled });
      await harness.callRpc("setThreadToggle", {
        threadId: "thread-primary", enabled: override,
      });
      return { matched: true };
    });

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-primary", visibility: "visible" }),
      lastAssistantText: "Done.",
    });

    const panel = await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    }) as { reviews: { id: number; continuedAt: number | null }[] };
    expect(panel.reviews).toHaveLength(1);
    const primarySends = () => harness.sdk.callsTo("threads.send").filter(
      ([call]) => (call as { threadId: string }).threadId === "thread-primary",
    );
    expect(primarySends()).toHaveLength(sends);
    if (sends === 0) {
      expect(panel.reviews[0]!.continuedAt).toBeNull();
      // Skipping automatic continuation must not consume the user's explicit fix.
      await expect(harness.callRpc("continueFinding", {
        threadId: "thread-primary", reviewId: panel.reviews[0]!.id,
      })).resolves.toEqual({ started: true, reason: "started" });
      expect(primarySends()).toHaveLength(1);
    }
  });

  it("allows an explicit review while off without automatically starting a fix", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.setSettings({ autoContinue: true });
    await harness.callRpc("setThreadToggle", { threadId: "thread-primary", enabled: false });
    await expect(harness.callRpc("requestReview", {
      threadId: "thread-primary",
    })).resolves.toEqual({ started: true, waiting: false });

    await vi.waitFor(async () => {
      const panel = await harness.callRpc("threadReviews", {
        threadId: "thread-primary",
      }) as { reviews: unknown[]; reviewing: boolean };
      expect(panel.reviewing).toBe(false);
      expect(panel.reviews).toHaveLength(1);
    });
    expect(harness.sdk.callsTo("threads.send").filter(
      ([call]) => (call as { threadId: string }).threadId === "thread-primary",
    )).toHaveLength(0);
  });

  it("starts one agent-only corrective turn and is idempotent per review round", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { id: number }[] };
    const reviewId = panel.reviews[0]!.id;

    await expect(
      harness.callRpc("continueFinding", {
        threadId: "thread-primary",
        reviewId,
      }),
    ).resolves.toEqual({ started: true, reason: "started" });
    await expect(
      harness.callRpc("continueFinding", {
        threadId: "thread-primary",
        reviewId,
      }),
    ).resolves.toEqual({ started: false, reason: "already-started" });

    const primarySends = harness.sdk
      .callsTo("threads.send")
      .filter(
        ([call]) =>
          (call as { threadId: string }).threadId === "thread-primary",
      );
    expect(primarySends).toHaveLength(1);
    expect(primarySends[0]?.[0]).toMatchObject({
      mode: "queue-if-active",
      input: [
        expect.objectContaining({
          visibility: "agent-only",
          text: expect.stringContaining("requested changes"),
        }),
      ],
    });
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).toBeNull();
  });

  it("auto-continues at most once for a persistent finding chain", async () => {
    const { harness, setTimelineSeq } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.setSettings({ autoContinue: true });

    const idle = () =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: "Done.",
      });
    await idle();
    setTimelineSeq(43);
    await idle();

    const primarySends = harness.sdk
      .callsTo("threads.send")
      .filter(
        ([call]) =>
          (call as { threadId: string }).threadId === "thread-primary",
      );
    expect(primarySends).toHaveLength(1);
  });
});

describe("pending finding queue", () => {
  const finding = (
    severity: "concern" | "blocker",
    key: string,
    summary: string,
  ) => `ADVISOR_RESULT
severity: ${severity}
key: ${key}
summary: ${summary}
details:
- Correct ${key}.
resolved: none
END_ADVISOR_RESULT`;

  it("queues findings together in one follow-up and marks each sent", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      finding("blocker", "first-open", "First queued finding"),
    );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });

    await idle("First turn.");
    setTimelineSeq(43);
    setAdvisorOutput(
      finding("concern", "second-open", "Second queued finding"),
    );
    await idle("Second turn.");

    const nextTurn = await startTurn(harness);
    expect(nextTurn).toContain("First queued finding");
    expect(nextTurn).toContain("Second queued finding");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { summary: string; sentAt: number | null }[] };
    expect(
      panel.reviews
        .filter((review) => review.summary.includes("queued finding"))
        .map((review) => review.sentAt),
    ).toEqual([expect.any(Number), expect.any(Number)]);

    expect(await startTurn(harness)).toBeNull();
  });

  it("checks the current threshold for each queued finding and keeps withheld advice unsent", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      finding("concern", "minor", "Withheld concern"),
    );
    const idle = () => harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-primary", visibility: "visible" }),
      lastAssistantText: "Done.",
    });
    await idle();
    setTimelineSeq(43);
    setAdvisorOutput(finding("blocker", "major", "Eligible blocker"));
    await idle();
    await harness.setSettings({ severityThreshold: "blocker" });
    const text = await startTurn(harness);
    expect(text).toContain("Eligible blocker");
    expect(text).not.toContain("Withheld concern");
    expect(await harness.callRpc("pendingAdvice", { threadId: "thread-primary" }))
      .toEqual({ advice: null });
    expect(await startTurn(harness)).toBeNull();
    await harness.setSettings({ severityThreshold: "concern" });
    expect(await startTurn(harness)).toContain("Withheld concern");
    expect(await startTurn(harness)).toBeNull();
  });

  it("does not bulk-retire an older finding when a tool review returns another", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      finding("blocker", "older-open", "Older queued finding"),
    );
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "First turn.",
    });

    setTimelineSeq(43);
    setAdvisorOutput(
      finding("concern", "current-tool", "Current tool finding"),
    );
    expect(
      await harness.callAgentTool(
        "advisor_review",
        { focus: "Review current work." },
        { threadId: "thread-primary" },
      ),
    ).toContain("Current tool finding");

    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { summary: string } | null };
    expect(pending.advice?.summary).toBe("Older queued finding");
    expect(await startTurn(harness)).toContain("Older queued finding");
  });
});

describe("turn briefing", () => {
  const PASS_OUTPUT = `ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`;

  async function postTurnFinding() {
    const host = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await host.harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thread-primary", visibility: "visible" }),
      lastAssistantText: "Everything passes.",
    });
    return host;
  }

  function firstMessage(harness: AdvisorHarness, threadId: string) {
    const dispatch = harness.registrations.hooks["message.dispatch"];
    expect(dispatch).not.toBeNull();
    return dispatch!(makeMessageDispatchHookContext({
      thread: { id: threadId, status: "pending", originPluginId: null },
      attempt: "start-turn",
    }));
  }

  it("briefs a running session once after Advisor is switched on for its thread", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.setSettings({ enabled: false });
    expect(await startTurn(harness)).toBeNull();

    await harness.callRpc("setThreadToggle", { threadId: "thread-primary", enabled: true });
    const briefing = await startTurn(harness);
    expect(briefing).toContain("switched on for this thread");
    expect(briefing).toContain("MUST call advisor_review");
    expect(primaryMessages(harness, "thread-primary").at(-1)?.input[0]?.visibility).toBe("agent-only");

    expect(await startTurn(harness)).toBeNull();
  });

  it("briefs threads that follow the default when the default is switched on", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.setSettings({ enabled: false });
    await harness.setSettings({ enabled: true });

    expect(await startTurn(harness, "thread-other")).toContain("switched on for this thread");
  });

  it("does not brief a session that started with Advisor on", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.setSettings({ enabled: false });
    await harness.callRpc("setThreadToggle", { threadId: "thread-new", enabled: true });

    // Its first message builds the session with the policy already in place.
    expect(await firstMessage(harness, "thread-new")).toEqual({ action: "proceed" });
    expect(await startTurn(harness, "thread-new")).toBeNull();
  });

  it("sends nothing to a thread whose Advisor is off", async () => {
    const { harness } = await postTurnFinding();
    await harness.callRpc("setThreadToggle", { threadId: "thread-primary", enabled: false });

    expect(await startTurn(harness)).toBeNull();
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).not.toBeNull();
  });

  it("keeps late advice out of a simultaneous policy steer", async () => {
    const { harness } = await postTurnFinding();
    await harness.setSettings({ enabled: false });
    await harness.setSettings({ enabled: true });
    await startTurn(harness);
    const messages = primaryMessages(harness, "thread-primary");
    expect(messages.map((message) => message.mode)).toEqual(["steer", "queue-if-active"]);
    expect(messages[0]?.input[0]?.text).toContain("switched on");
    expect(messages[0]?.input[0]?.text).not.toContain("The claimed test did not run");
    expect(messages[1]?.input[0]?.text).toContain("The claimed test did not run");
  });

  it("keeps findings queued when the turn is over before the briefing goes out", async () => {
    const { harness } = await postTurnFinding();

    // A steer to an idle thread would start a turn of its own.
    await harness.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({ id: "thread-primary", visibility: "visible", status: "active" }),
    });
    expect(primaryMessages(harness, "thread-primary")).toEqual([]);
    expect(await startTurn(harness)).toContain("The claimed test did not run");
  });

  it("keeps a briefing out of a compaction turn and sends it in the next real turn", async () => {
    const { harness } = await postTurnFinding();
    const compaction = {
      seq: 51,
      type: "client/turn/requested",
      data: {
        input: [
          {
            type: "text",
            text: "/compact",
            mentions: [
              { resource: { kind: "command", origin: "builtin", name: "compact" } },
            ],
          },
        ],
      },
    };
    harness.sdk.stub("threads.events.list", async () => [compaction]);

    expect(await startTurn(harness)).toBeNull();
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).not.toBeNull();

    harness.sdk.stub("threads.events.list", async () => [
      { seq: 60, type: "client/turn/requested", data: { input: [{ type: "text", text: "Go on" }] } },
      { seq: 55, type: "turn/completed", data: { status: "completed" } },
      compaction,
    ]);
    expect(await startTurn(harness)).toContain("The claimed test did not run");
  });

  it("keeps findings unsent when the briefing fails to reach the agent", async () => {
    const { harness } = await postTurnFinding();
    harness.sdk.stub("threads.send", async () => {
      throw new Error("host offline");
    });
    await startTurn(harness);

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { sentAt: number | null }[] };
    expect(panel.reviews[0]?.sentAt).toBeNull();
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).not.toBeNull();
  });

  it("leaves hidden and plugin-owned threads alone", async () => {
    const { harness } = await loadAdvisor(PASS_OUTPUT);
    await harness.setSettings({ enabled: false });
    await harness.setSettings({ enabled: true });

    for (const thread of [
      makeThreadResponse({ id: "thread-hidden", visibility: "hidden", status: "active" }),
      makeThreadResponse({ id: "thread-worker", originPluginId: "workflows", status: "active" }),
    ]) {
      harness.sdk.stub("threads.get", async () => thread);
      await harness.emitThreadEvent("thread.active", { thread });
      expect(primaryMessages(harness, thread.id)).toEqual([]);
    }
  });
});

describe("repeated advice", () => {
  it("keeps the severity of an unresolved repeat instead of passing it", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);

    const first = await harness.callAgentTool(
      "advisor_review",
      { focus: "First review." },
      { threadId: "thread-primary" },
    );
    setTimelineSeq(43);
    const second = await harness.callAgentTool(
      "advisor_review",
      { focus: "Second review after ignoring the advice." },
      { threadId: "thread-primary" },
    );

    expect(first).toContain("Advisor blocker: The claimed test did not run");
    expect(second).toContain("Advisor blocker: The claimed test did not run");
    expect(second).not.toContain("Advisor pass");
    expect(second).toContain("still considers it open");
  });
});

describe("advisor session environment binding", () => {
  it("spawns the reviewer in the narrowest mode the provider offers", async () => {
    // The mode is negotiated against the advertised list, not pinned, so a bb
    // that reintroduces a narrower mode is picked up without a code change.
    const { harness, spawn } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: {
            permissionModes: ["accept-edits", "auto", "full"],
          },
        },
      ],
      models: [],
      modelLoadError: null,
    }));

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with several modes on offer." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ permissionMode: "accept-edits" }),
    );
  });

  /**
   * Seeds a session row that matches the primary thread on every reuse key
   * except `permission_mode`, so a test can attribute reuse or respawn to that
   * column alone.
   */
  function seedSession(
    bb: { storage: { database(): { prepare(sql: string): { run(...args: unknown[]): unknown } } } },
    permissionMode: string,
  ) {
    const now = Date.now();
    bb.storage
      .database()
      .prepare(
        `INSERT INTO advisor_sessions (
           primary_thread_id, advisor_thread_id, provider_id, model,
           reasoning_level, environment_id, permission_mode, created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "thread-primary",
        "thread-advisor",
        "codex",
        "gpt-5.6",
        "default",
        "environment-test",
        permissionMode,
        now,
        now,
      );
  }

  const NEGOTIABLE_CATALOG = {
    providers: [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
    ],
    models: [],
    modelLoadError: null,
  };

  it("reuses a stored session that already runs in the negotiated mode", async () => {
    // The control for the respawn test below: with every reuse key matching,
    // the stored session is kept and no reviewer is spawned.
    const { bb, harness, spawn } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.models", async () => NEGOTIABLE_CATALOG);
    seedSession(bb, "accept-edits");

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with a reusable session." },
      { threadId: "thread-primary" },
    );

    expect(spawn).not.toHaveBeenCalled();
  });

  it("respawns a reviewer stored under a mode this bb no longer negotiates", async () => {
    // Every install that ran a pre-0.40 build has a session row stored under
    // the removed `readonly` mode. Reusing it would keep the reviewer pinned to
    // a mode the host can no longer validate, so it must be respawned. Only
    // `permission_mode` differs from the reused row above.
    const { bb, harness, spawn } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.models", async () => NEGOTIABLE_CATALOG);
    seedSession(bb, "readonly");

    await harness.callAgentTool(
      "advisor_review",
      { focus: "First review after the upgrade." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({ permissionMode: "accept-edits" }),
    );
  });

  it("still spawns a reviewer when the catalog cannot be read", async () => {
    // A transient catalog outage must not disable reviews, and must not
    // silently hand the reviewer a wider mode than the host would have.
    const attempted: string[] = [];
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.models", async () => {
      throw new Error("catalog unavailable");
    });
    harness.sdk.stub("threads.spawn", async (args: { permissionMode: string }) => {
      attempted.push(args.permissionMode);
      return makeThreadResponse({
        id: "thread-advisor",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        originPluginId: "advisor",
        visibility: "hidden",
        status: "active",
      });
    });

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review during a catalog outage." },
      { threadId: "thread-primary" },
    );

    // The whole preference list is probed narrowest-first; no wider mode is
    // assumed on the plugin's own initiative.
    expect(attempted).toEqual(["accept-edits"]);
  });

  it("respawns the reviewer when the primary thread changes environment", async () => {
    const { harness, spawn, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review in the original environment." },
      { threadId: "thread-primary" },
    );
    expect(spawn).toHaveBeenCalledTimes(1);

    await harness.resolveAgentConfiguration({
      ...primaryContext,
      environment: { ...primaryContext.environment, id: "environment-moved" },
    });
    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review after moving the thread." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        environment: { type: "reuse", environmentId: "environment-moved" },
      }),
    );
  });
});

describe("advisor unavailability", () => {
  it("reports unavailable when the primary provider cannot host a reviewer", async () => {
    const { harness, spawn } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["full"] },
        },
      ],
      models: [],
      modelLoadError: null,
    }));

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review on an incompatible provider." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("cannot host a reviewer");
    expect(result).toContain("accept-edits mode");
    expect(result).toContain("NOT an approval");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports a timeout as unavailable rather than throwing or passing", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    const stop = vi.fn(async () => ({ ok: true }));
    harness.sdk.stub("threads.stop", stop);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review that never finishes." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("did not finish within");
    expect(result).not.toContain("Advisor pass");
    expect(stop).toHaveBeenCalledWith({ threadId: "thread-advisor" });
  });

  it.each(["reviewer failure", "grace timeout"] as const)(
    "reports an unreachable reviewer after %s",
    async (graceResult) => {
      const { harness } = await loadAutoAdvisor("");
      const failure = Object.assign(
        new Error("The reviewer thread is in status error and will not reach idle by waiting alone."),
        { name: "ThreadWaitUnreachableError" },
      );
      const graceError = graceResult === "grace timeout"
        ? new Error("ThreadWaitTimeoutError: timed out")
        : failure;
      const wait = vi.fn()
        .mockRejectedValueOnce(failure)
        .mockRejectedValue(graceError);
      harness.sdk.stub("threads.wait", wait);
      harness.sdk.stub("threads.interactions.list", async () => []);
      harness.sdk.stub("threads.timeline", async ({ threadId }: { threadId: string }) =>
        threadId === "thread-advisor" ? { rows: [], maxSeq: 0 } : timeline(42),
      );

      await harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          projectId: "project-test",
          environmentId: "environment-test",
          providerId: "codex",
          visibility: "visible",
        }),
        lastAssistantText: "Implementation complete.",
      });

      const expectedReason = `the wait for the reviewer failed (${String(failure)})`;
      expect(await harness.callRpc("reviewLedger", { threadId: "thread-primary" })).toMatchObject({
        runs: [{
          trigger: "post-turn",
          outcome: "unavailable",
          reason: expectedReason,
          advisorThreadId: "thread-advisor",
        }],
      });
      expect(harness.logEntries).toContainEqual(expect.objectContaining({
        level: "warn",
        message: `Advisor review stopped: ${expectedReason}`,
      }));
    },
  );

  it("settles a review at once when the reviewer waits for a command approval", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    const stop = vi.fn(async () => ({ ok: true }));
    harness.sdk.stub("threads.stop", stop);
    harness.sdk.stub("threads.wait", untilAborted);
    harness.sdk.stub("threads.interactions.list", async () => [
      reviewerApproval("pending"),
    ]);

    const startedAt = Date.now();
    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review that needs a shell command." },
      { threadId: "thread-primary" },
    );

    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect(result).toContain(
      "Advisor unavailable: the reviewer asked for a command approval (`node -e 'console.log(1)'`), which Advisor never gives, so the review was stopped.",
    );
    expect(result).toContain("Show the reviewer's work");
    expect(result).toContain("NOT an approval");
    expect(result).not.toContain("did not finish within");
    expect(stop).toHaveBeenCalledWith({ threadId: "thread-advisor" });
    expect(harness.sdk.callsTo("threads.interactions.resolve")).toHaveLength(0);

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: unknown[];
      incidents: { reason: string; advisorThreadId: string | null }[];
    };
    expect(panel.reviews).toHaveLength(0);
    expect(panel.incidents).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("asked for a command approval"),
        advisorThreadId: "thread-advisor",
      }),
    ]);
    const ledger = (await harness.callRpc("reviewLedger", {
      threadId: "thread-primary",
    })) as { runs: { outcome: string; reason: string; advisorThreadId: string }[] };
    expect(ledger.runs[0]).toMatchObject({
      outcome: "unavailable",
      reason: expect.stringContaining("the reviewer asked for a command approval"),
      advisorThreadId: "thread-advisor",
    });
    await expect(
      harness.callRpc("reviewerThreadAvailable", {
        threadId: "thread-primary",
        advisorThreadId: "thread-advisor",
      }),
    ).resolves.toEqual({ available: true });
  });

  it("settles a review when a reviewer request arrives as an event", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    let waiting!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    harness.sdk.stub("threads.wait", (args: { signal?: AbortSignal }) => {
      waiting();
      return untilAborted(args);
    });
    harness.sdk.stub("threads.interactions.list", async () => [
      reviewerApproval("resolved"),
    ]);

    const review = harness.callAgentTool(
      "advisor_review",
      { focus: "Review that asks a question." },
      { threadId: "thread-primary" },
    );
    await waitStarted;
    await harness.emitThreadEvent("interaction.pending", {
      thread: await idleThread({ threadId: "thread-other" }),
      interaction: reviewerApproval("pending"),
    });
    await harness.emitThreadEvent("interaction.pending", {
      thread: await idleThread({ threadId: "thread-advisor" }),
      interaction: {
        ...reviewerApproval("pending"),
        payload: {
          kind: "user_question",
          questions: [
            {
              id: "q1",
              prompt: "Which file?",
              allowFreeText: true,
              multiSelect: false,
              required: true,
            },
          ],
        },
        resolution: null,
      },
    });

    const result = await review;
    expect(result).toContain(
      "Advisor unavailable: the reviewer asked for an answer to its question",
    );
    expect(result).not.toContain("did not finish within");
  });

  it("stops the reviewer when the primary turn is cancelled", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    const controller = new AbortController();
    const stop = vi.fn(async () => ({ ok: true }));
    harness.sdk.stub("threads.stop", stop);
    harness.sdk.stub("threads.wait", async () => {
      controller.abort();
      throw new Error("aborted");
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review interrupted by the user." },
      { threadId: "thread-primary", signal: controller.signal },
    );

    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("cancelled");
    expect(stop).toHaveBeenCalledWith({ threadId: "thread-advisor" });
  });

  it("leaves pending advice undelivered when the advisor could not run", async () => {
    const { harness, setTimelineSeq } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });
    // A later turn, so the tool runs a fresh review instead of reusing the
    // post-turn review already cached for sequence 42.
    setTimelineSeq(43);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review that times out." },
      { threadId: "thread-primary" },
    );
    expect(result).toContain("Advisor unavailable");

    expect(await startTurn(harness)).toContain("The claimed test did not run");
  });

  it("retries a dead wait connection instead of losing the review", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    let waits = 0;
    harness.sdk.stub("threads.wait", async () => {
      waits += 1;
      if (waits === 1) {
        throw new Error("Client connection prematurely closed.");
      }
      return { matched: true };
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review behind a flaky connection." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor blocker:");
    expect(waits).toBe(2);
  });

  it("reads back the emitted verdict when the wait fails after the reply", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });
    harness.sdk.stub(
      "threads.timeline",
      async ({ threadId }: { threadId: string }) =>
        threadId === "thread-advisor"
          ? {
              rows: [
                {
                  kind: "conversation",
                  role: "assistant",
                  text: BLOCKER_OUTPUT,
                  createdAt: Date.now(),
                },
              ],
              maxSeq: 5,
            }
          : timeline(42),
    );

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review whose reply outlives its wait." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor blocker:");
    expect(result).not.toContain("unavailable");
  });

  it("skips a fresh reply without a verdict when an earlier one has it", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });
    harness.sdk.stub(
      "threads.timeline",
      async ({ threadId }: { threadId: string }) =>
        threadId === "thread-advisor"
          ? {
              rows: [
                {
                  kind: "conversation",
                  role: "assistant",
                  text: BLOCKER_OUTPUT,
                  createdAt: Date.now(),
                },
                {
                  kind: "conversation",
                  role: "assistant",
                  text: "Already returned the ADVISOR_RESULT block above.",
                  createdAt: Date.now() + 1_000,
                },
              ],
              maxSeq: 6,
            }
          : timeline(42),
    );

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with a steer reply after the verdict." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor blocker:");
    expect(result).not.toContain("unavailable");
  });

  it("ignores a reply older than this round's prompt", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });
    harness.sdk.stub(
      "threads.timeline",
      async ({ threadId }: { threadId: string }) =>
        threadId === "thread-advisor"
          ? {
              rows: [
                {
                  kind: "conversation",
                  role: "assistant",
                  text: BLOCKER_OUTPUT,
                  createdAt: Date.now() - 60_000,
                },
              ],
              maxSeq: 5,
            }
          : timeline(42),
    );

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with only a stale reply." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("did not finish within");
  });

  it("resends the prompt when the reviewer is still finishing an earlier round", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "First round." },
      { threadId: "thread-primary" },
    );

    setTimelineSeq(43);
    let starts = 0;
    harness.sdk.stub("threads.send", async (args: { mode?: string }) => {
      if (args.mode === "start") {
        starts += 1;
        if (starts === 1) {
          const error = new Error("HTTP 409: Thread is already active");
          (error as { body?: unknown }).body = {
            code: "thread_not_writable",
            details: { reason: "already_active" },
          };
          throw error;
        }
      }
      return { ok: true };
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Second round." },
      { threadId: "thread-primary" },
    );

    expect(result).toContain("Advisor blocker:");
    expect(starts).toBe(2);
  });
});

describe("post-turn review scope", () => {
  it.each([
    { move: "successful", status: "completed", earlier: false, reviewsAtHandoff: 0 },
    { move: "failed", status: "failed", earlier: false, reviewsAtHandoff: 1 },
    { move: "earlier", status: "completed", earlier: true, reviewsAtHandoff: 1 },
  ])("schedules post-turn reviews around a $move directory update", async ({
    status,
    earlier,
    reviewsAtHandoff,
  }) => {
    const { harness, spawn } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    const primary = makeThreadResponse({
      id: "thread-primary",
      projectId: "project-test",
      environmentId: "environment-test",
      providerId: "codex",
      visibility: "visible",
    });
    const previousScope = { kind: "turn", turnId: "turn-previous" };
    const handoffScope = { kind: "turn", turnId: "turn-handoff" };
    const continuationScope = { kind: "turn", turnId: "turn-continuation" };
    const handoffAnswer = "The checkout is ready. Implementation continues in the next turn.";
    const completedAnswer = "Implemented the change and ran the regression tests.";
    const events = [
      { seq: 42, type: "turn/completed", scope: handoffScope, data: { status: "completed" } },
      { seq: 30, type: "turn/started", scope: handoffScope, data: {} },
      {
        seq: earlier ? 26 : 36,
        type: "system/operation",
        scope: earlier ? previousScope : handoffScope,
        data: { operation: "environment_directory_update", status },
      },
    ];
    if (earlier) {
      events.push({ seq: 28, type: "turn/completed", scope: previousScope, data: { status: "completed" } });
    }
    events.sort((a, b) => b.seq - a.seq);
    const rows = [{
      kind: "conversation",
      role: "assistant",
      text: handoffAnswer,
      sourceSeqStart: 41,
      sourceSeqEnd: 41,
    }];
    harness.sdk.stub("threads.events.list", async ({
      threadId,
      types,
      beforeSeq,
      limit,
    }: { threadId: string; types?: readonly string[]; beforeSeq?: string; limit?: string }) =>
      threadId === primary.id
        ? events
          .filter((event) => (
            (beforeSeq === undefined || event.seq < Number(beforeSeq)) &&
            (types === undefined || types.includes(event.type))
          ))
          .slice(0, Number(limit ?? 100))
        : [],
    );
    harness.sdk.stub("threads.timeline", async () => ({
      rows,
      maxSeq: events[0]?.seq ?? 0,
    }));

    await harness.emitThreadEvent("thread.idle", { thread: primary, lastAssistantText: handoffAnswer });
    expect(spawn).toHaveBeenCalledTimes(reviewsAtHandoff);

    events.unshift(
      { seq: 59, type: "turn/completed", scope: continuationScope, data: { status: "completed" } },
      { seq: 45, type: "turn/started", scope: continuationScope, data: {} },
    );
    rows.push({
      kind: "conversation",
      role: "assistant",
      text: completedAnswer,
      sourceSeqStart: 58,
      sourceSeqEnd: 58,
    });
    await harness.emitThreadEvent("thread.idle", { thread: primary, lastAssistantText: completedAnswer });

    const ledger = await harness.callRpc("reviewLedger", { threadId: primary.id });
    expect(ledger).toMatchObject({
      runs: [
        { outcome: "reviewed", sourceSeq: 59, carriedTurns: 1 - reviewsAtHandoff },
        { outcome: reviewsAtHandoff === 0 ? "skipped" : "reviewed", sourceSeq: 42 },
      ],
    });
    if (reviewsAtHandoff === 0) {
      expect(spawn.mock.calls[0]?.[0].prompt).toContain(handoffAnswer);
      expect(spawn.mock.calls[0]?.[0].prompt).toContain(completedAnswer);
    }
  });

  it("skips a visible thread owned by another plugin", async () => {
    const { harness, spawn } = await loadAutoAdvisor(BLOCKER_OUTPUT);

    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "workflow-thread",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
        originPluginId: "workflows",
      }),
      lastAssistantText: "Workflow finished.",
    });

    expect(spawn).not.toHaveBeenCalled();
  });

  it("does not hand a later turn the review of an earlier one", async () => {
    const { harness, setTimelineSeq } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    let releaseFirstWait: () => void = () => {};
    let waits = 0;
    harness.sdk.stub("threads.wait", async () => {
      waits += 1;
      if (waits === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstWait = resolve;
        });
      }
      return { matched: true };
    });

    const postTurn = harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Turn one done.",
    });
    await vi.waitFor(() =>
      expect(harness.sdk.callsTo("threads.timeline")).toHaveLength(2),
    );

    // The next turn starts while the post-turn review of turn one is still running.
    setTimelineSeq(43);
    const toolResult = harness.callAgentTool(
      "advisor_review",
      { focus: "Review turn two." },
      { threadId: "thread-primary" },
    );
    releaseFirstWait();
    await postTurn;
    const result = await toolResult;

    // A second review really ran, and it is the later turn's own review — a
    // joined earlier-turn review would not be recorded as a repeat.
    expect(harness.sdk.callsTo("threads.output")).toHaveLength(2);
    expect(result).toContain("Advisor blocker:");
    // Turn one's review was still queued, so the agent was never told it.
    expect(result).not.toContain("still considers it open");
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { repeatCount: number }[] };
    expect(panel.reviews[0]?.repeatCount).toBe(2);
  });

  it("does not re-review a turn the advisor tool already reviewed", async () => {
    const { harness, setTimelineSeq } = await loadAutoAdvisor(BLOCKER_OUTPUT);

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Reviewed during the turn." },
      { threadId: "thread-primary" },
    );
    setTimelineSeq(43);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Done.",
    });

    expect(harness.sdk.callsTo("threads.output")).toHaveLength(1);
  });

  it("clears the tool-review suppression flag while auto-review is off", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Reviewed while auto-review is disabled." },
      { threadId: "thread-primary" },
    );
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "First turn done.",
    });

    await harness.setSettings({ autoReview: true });
    setTimelineSeq(43);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "Second turn done.",
    });

    expect(harness.sdk.callsTo("threads.output")).toHaveLength(2);
  });
});

describe("thread surfaces", () => {
  it("collapses a repeat chain into one row carrying its count and origin", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "First." },
      { threadId: "thread-primary" },
    );
    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Second." },
      { threadId: "thread-primary" },
    );

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: {
        severity: string;
        repeatCount: number;
        firstSourceSeq: number;
        sourceSeq: number;
        model: string;
      }[];
      advisorThreadId: string | null;
    };

    expect(panel.reviews).toHaveLength(1);
    expect(panel.reviews[0]).toMatchObject({
      severity: "blocker",
      repeatCount: 2,
      firstSourceSeq: 42,
      sourceSeq: 43,
      model: "gpt-5.6",
    });
    expect(panel.advisorThreadId).toBe("thread-advisor");

    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { latest: { severity: string; repeatCount: number } | null };
    expect(badge.latest).toMatchObject({ severity: "blocker", repeatCount: 2 });
  });

  it("keeps an open blocker in the badge after a later passing verdict", async () => {
    let output = BLOCKER_OUTPUT;
    const { harness, setTimelineSeq } = await loadAdvisor(output);
    harness.sdk.stub("threads.output", async () => ({ output }));

    await harness.callAgentTool(
      "advisor_review",
      { focus: "First review." },
      { threadId: "thread-primary" },
    );
    output = `ADVISOR_RESULT
severity: pass
key: none
summary: Latest work looks correct
details:
none
END_ADVISOR_RESULT`;
    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Later review." },
      { threadId: "thread-primary" },
    );

    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as {
      open: { severity: string; summary: string } | null;
      latest: { severity: string; summary: string } | null;
    };
    expect(badge.open).toMatchObject({
      severity: "blocker",
      summary: "The claimed test did not run",
    });
    expect(badge.latest).toMatchObject({
      severity: "pass",
      summary: "Latest work looks correct",
    });
  });

  it("records a failed review as an incident, never as a verdict", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Times out." },
      { threadId: "thread-primary" },
    );

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: unknown[]; incidents: { reason: string }[] };
    expect(panel.reviews).toHaveLength(0);
    expect(panel.incidents).toHaveLength(1);
    expect(panel.incidents[0]?.reason).toContain("did not finish within");

    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { latest: unknown; unavailableCount: number };
    expect(badge.latest).toBeNull();
    expect(badge.unavailableCount).toBe(1);
  });

  it("exposes pending advice to the composer and retires it on dismiss", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });

    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number; summary: string } | null };
    expect(before.advice?.summary).toBe("The claimed test did not run");

    await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: before.advice!.id,
    });

    const after = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(after.advice).toBeNull();

    // Dismissing must retire the advice, not defer it to the next turn.
    expect(await startTurn(harness)).toBeNull();
  });

  const keyedFinding = (
    severity: "concern" | "blocker",
    key: string,
    summary: string,
  ) => `ADVISOR_RESULT
severity: ${severity}
key: ${key}
summary: ${summary}
details:
- Correct ${key}.
resolved: none
END_ADVISOR_RESULT`;

  it("keeps a dismissed chain settled when the advisor re-raises it at the same severity", async () => {
    const { harness, spawn, setTimelineSeq, setAdvisorOutput } =
      await loadAutoAdvisor(
        keyedFinding("blocker", "dismiss-me", "First dismissed finding"),
      );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });
    await idle("First turn.");
    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };
    await expect(
      harness.callRpc("dismissAdvice", {
        threadId: "thread-primary",
        adviceId: before.advice!.id,
      }),
    ).resolves.toEqual({ ok: true, dismissed: true });

    setTimelineSeq(43);
    setAdvisorOutput(
      keyedFinding("blocker", "dismiss-me", "First dismissed finding"),
    );
    await idle("Second turn.");

    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).toBeNull();
    expect(await startTurn(harness)).toBeNull();
    // The reviewer must not be told the dismissed finding is still open.
    const prompt = spawn.mock.lastCall?.[0].prompt;
    expect(prompt).toBeDefined();
    expect(prompt).toContain("still open:\nNone.");
  });

  it("returns no unresolved findings from the advisor tool after a dismiss", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      keyedFinding("blocker", "tool-dismiss", "Tool dismissed finding"),
    );
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "First turn.",
    });
    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };
    await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: before.advice!.id,
    });

    setTimelineSeq(43);
    setAdvisorOutput(
      keyedFinding("blocker", "tool-dismiss", "Tool dismissed finding"),
    );
    await expect(
      harness.callAgentTool(
        "advisor_review",
        { focus: "Second pass." },
        { threadId: "thread-primary" },
      ),
    ).resolves.toBe("Advisor pass: no unresolved findings.");
  });

  it("reopens a dismissed chain when the advisor re-raises it at a higher severity", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      keyedFinding("concern", "escalate-me", "Dismissed concern"),
    );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });
    await idle("First turn.");
    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };
    await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: before.advice!.id,
    });
    // Only a dismissal that settled the chain can be reopened by an escalation.
    const dismissed = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { resolvedAt: number | null }[] };
    expect(dismissed.reviews[0]?.resolvedAt).toEqual(expect.any(Number));

    setTimelineSeq(43);
    setAdvisorOutput(keyedFinding("blocker", "escalate-me", "Dismissed concern"));
    await idle("Second turn.");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { resolvedAt: number | null; repeatCount: number }[];
    };
    expect(panel.reviews[0]).toMatchObject({
      resolvedAt: null,
      repeatCount: 2,
    });
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { severity: string; summary: string } | null };
    expect(pending.advice).toMatchObject({
      severity: "blocker",
      summary: "Dismissed concern",
    });
  });

  it("sends only the escalated round after rounds raised while dismissed", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      keyedFinding("concern", "quiet-repeats", "First concern round"),
    );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });
    await idle("First turn.");
    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };
    await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: before.advice!.id,
    });

    setTimelineSeq(43);
    setAdvisorOutput(
      keyedFinding("concern", "quiet-repeats", "Quiet concern round"),
    );
    await idle("Second turn.");
    setTimelineSeq(44);
    setAdvisorOutput(
      keyedFinding("blocker", "quiet-repeats", "Escalated blocker round"),
    );
    await idle("Third turn.");

    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { summary: string; repeatCount: number; toldBefore: boolean } | null };
    // Raised three times, but the agent never saw any of the rounds.
    expect(pending.advice).toMatchObject({
      summary: "Escalated blocker round",
      repeatCount: 3,
      toldBefore: false,
    });
    const briefing = await startTurn(harness);
    expect(briefing).toContain("Escalated blocker round");
    expect(briefing).not.toContain("Quiet concern round");
    expect(briefing).not.toContain("First concern round");
    expect(briefing).not.toContain("Advisor gave this advice earlier");
  });

  it("tells the agent a finding repeats only after an earlier round reached it", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      keyedFinding("concern", "told-once", "Told concern"),
    );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });
    await idle("First turn.");
    const first = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { toldBefore: boolean } | null };
    expect(first.advice?.toldBefore).toBe(false);
    expect(await startTurn(harness)).not.toContain("Advisor gave this advice earlier");

    setTimelineSeq(43);
    await idle("Second turn.");
    const repeat = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { repeatCount: number; toldBefore: boolean } | null };
    expect(repeat.advice).toMatchObject({ repeatCount: 2, toldBefore: true });
    expect(await startTurn(harness)).toContain("Advisor gave this advice earlier");
  });

  it("shows a dismissed chain in the panel as resolved with no decision", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "First turn.",
    });
    const before = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };
    await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: before.advice!.id,
    });

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: {
        resolvedAt: number | null;
        resolvedReason: string;
        decision: string;
      }[];
    };
    expect(panel.reviews[0]).toMatchObject({
      resolvedAt: expect.any(Number),
      resolvedReason: "",
      decision: "",
    });
  });

  it("keeps a panel-resolved chain settled when the advisor re-raises it at a higher severity", async () => {
    const { harness, setTimelineSeq, setAdvisorOutput } = await loadAutoAdvisor(
      keyedFinding("concern", "stay-closed", "Panel resolved concern"),
    );
    const idle = (text: string) =>
      harness.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({
          id: "thread-primary",
          visibility: "visible",
        }),
        lastAssistantText: text,
      });
    await idle("First turn.");
    const before = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { chainId: number }[] };
    await harness.callRpc("resolveFinding", {
      threadId: "thread-primary",
      chainId: before.reviews[0]!.chainId,
      resolved: true,
      reason: "Not an issue.",
      decision: "not-an-issue",
    });

    setTimelineSeq(43);
    setAdvisorOutput(
      keyedFinding("blocker", "stay-closed", "Panel resolved concern"),
    );
    await idle("Second turn.");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: {
        resolvedAt: number | null;
        decision: string;
        repeatCount: number;
      }[];
    };
    expect(panel.reviews[0]).toMatchObject({
      resolvedAt: expect.any(Number),
      decision: "not-an-issue",
      repeatCount: 2,
    });
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(pending.advice).toBeNull();
    expect(await startTurn(harness)).toBeNull();
  });

  it("resolves a chain, removes it from the badge, and clears pending advice", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });
    const before = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { chainId: number; resolvedAt: number | null }[];
    };

    await expect(
      harness.callRpc("resolveFinding", {
        threadId: "thread-primary",
        chainId: before.reviews[0]!.chainId,
        resolved: true,
        reason: "The advisor misread the test output.",
      }),
    ).resolves.toEqual({ ok: true, resolved: true });

    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: unknown };
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    const after = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { resolvedAt: number | null; resolvedReason: string }[];
    };
    expect(badge.open).toBeNull();
    expect(pending.advice).toBeNull();
    expect(after.reviews[0]?.resolvedAt).toEqual(expect.any(Number));
    expect(after.reviews[0]?.resolvedReason).toBe(
      "The advisor misread the test output.",
    );

    expect(await startTurn(harness)).toBeNull();
  });

  it("records what the user decided, and reopening clears every trace", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });
    const before = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { chainId: number }[] };
    const chainId = before.reviews[0]!.chainId;

    // Users may overrule a finding, but cannot self-certify a fix.
    await harness.callRpc("resolveFinding", {
      threadId: "thread-primary",
      chainId,
      resolved: true,
      reason: "The finding does not apply here.",
      decision: "not-an-issue",
    });
    const decided = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { decision: string; resolvedAt: number | null }[] };
    expect(decided.reviews[0]?.decision).toBe("not-an-issue");

    await harness.callRpc("resolveFinding", {
      threadId: "thread-primary",
      chainId,
      resolved: false,
    });
    const reopened = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: {
        decision: string;
        resolvedAt: number | null;
        resolvedReason: string;
        closedAt: number | null;
        closedSeq: number | null;
      }[];
    };
    expect(reopened.reviews[0]).toMatchObject({
      decision: "",
      resolvedAt: null,
      resolvedReason: "",
      closedAt: null,
      closedSeq: null,
    });
  });

  it("marks a finding sent only when it actually reaches the agent", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        visibility: "visible",
      }),
      lastAssistantText: "Everything passes.",
    });
    const queued = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { sentAt: number | null }[] };
    // Found but not yet handed over: the bulk pending sweep must not claim it.
    expect(queued.reviews[0]?.sentAt).toBeNull();

    await startTurn(harness);
    const sent = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { sentAt: number | null }[] };
    expect(sent.reviews[0]?.sentAt).toEqual(expect.any(Number));
  });

  it("closes a finding the advisor says it verified, and raises a recurrence as a new finding", async () => {
    const keyed = (severity: string, resolved: string) => `ADVISOR_RESULT
severity: ${severity}
key: missing-test-run
summary: The claimed test did not run
details:
- Run the integration test and report its actual result.
resolved: ${resolved}
END_ADVISOR_RESULT`;

    const { harness, setTimelineSeq, setAdvisorOutput } =
      await loadAdvisor(keyed("blocker", "none"));
    await harness.callAgentTool(
      "advisor_review",
      { focus: "First pass." },
      { threadId: "thread-primary" },
    );
    const raised = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { chainId: number } | null };
    expect(raised.open).not.toBeNull();

    // A later review states it re-checked that key and it is now addressed.
    setTimelineSeq(43);
    setAdvisorOutput(`ADVISOR_RESULT
severity: pass
key: none
summary: All clear
details:
- none
resolved: missing-test-run
END_ADVISOR_RESULT`);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Second pass." },
      { threadId: "thread-primary" },
    );
    const closed = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: unknown };
    const closedRows = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { closedAt: number | null; closedSeq: number | null }[] };
    expect(closed.open).toBeNull();
    expect(
      closedRows.reviews.some(
        (row) => row.closedAt !== null && row.closedSeq === 43,
      ),
    ).toBe(true);

    setTimelineSeq(44);
    setAdvisorOutput(keyed("blocker", "none"));
    const recurrence = await harness.callAgentTool(
      "advisor_review",
      { focus: "Third pass." },
      { threadId: "thread-primary" },
    );
    const regressed = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { severity: string; chainId: number; repeatCount: number } | null };
    expect(regressed.open).toMatchObject({ severity: "blocker", repeatCount: 1 });
    expect(regressed.open?.chainId).not.toBe(raised.open?.chainId);
    expect(recurrence).not.toContain("Advisor gave this advice earlier");
  });

  it("ignores a close for a key that is not open on the thread", async () => {
    // Otherwise an advisor could retire findings it never raised or checked.
    const { harness } = await loadAdvisor(`ADVISOR_RESULT
severity: blocker
key: real-defect
summary: The claimed test did not run
details:
- Run it.
resolved: some-other-thread-key, real-defect
END_ADVISOR_RESULT`);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Only pass." },
      { threadId: "thread-primary" },
    );

    // Including its own key must not let it raise and close in one breath.
    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { severity: string } | null };
    expect(badge.open?.severity).toBe("blocker");
  });

  it("records a repeat on a resolved chain without resurfacing it", async () => {
    const { harness, setTimelineSeq } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    const thread = makeThreadResponse({
      id: "thread-primary",
      visibility: "visible",
    });
    await harness.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "First turn done.",
    });
    const first = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { chainId: number }[] };
    await harness.callRpc("resolveFinding", {
      threadId: "thread-primary",
      chainId: first.reviews[0]!.chainId,
      resolved: true,
      reason: "False positive.",
    });

    setTimelineSeq(43);
    await harness.emitThreadEvent("thread.idle", {
      thread,
      lastAssistantText: "Second turn done.",
    });

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { repeatCount: number; resolvedAt: number | null }[];
    };
    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: unknown };
    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(panel.reviews[0]).toMatchObject({ repeatCount: 2 });
    expect(panel.reviews[0]?.resolvedAt).toEqual(expect.any(Number));
    expect(badge.open).toBeNull();
    expect(pending.advice).toBeNull();
    expect(await startTurn(harness)).toBeNull();
  });

  it("reopens a resolved chain", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review." },
      { threadId: "thread-primary" },
    );
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { chainId: number }[] };
    const chainId = panel.reviews[0]!.chainId;
    await harness.callRpc("resolveFinding", {
      threadId: "thread-primary",
      chainId,
      resolved: true,
      reason: "Override.",
    });

    await expect(
      harness.callRpc("resolveFinding", {
        threadId: "thread-primary",
        chainId,
        resolved: false,
      }),
    ).resolves.toEqual({ ok: true, resolved: false });

    const badge = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { chainId: number; severity: string } | null };
    const reopened = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { resolvedAt: number | null; resolvedReason: string }[];
    };
    expect(badge.open).toMatchObject({ chainId, severity: "blocker" });
    expect(reopened.reviews[0]).toMatchObject({
      resolvedAt: null,
      resolvedReason: "",
    });
  });
});

const NIT_REPEAT_OUTPUT = `ADVISOR_RESULT
severity: nit
summary: The claimed test did not run
details:
- Run the integration test and report its actual result.
END_ADVISOR_RESULT`;

describe("review-workflow regressions", () => {
  it("does not let a reworded repeat soften an unresolved finding", async () => {
    let output = BLOCKER_OUTPUT;
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.output", async () => ({ output }));

    await harness.callAgentTool(
      "advisor_review",
      { focus: "First." },
      { threadId: "thread-primary" },
    );
    // Same advice, restated as a nit. normalizeAdvice ignores severity, so this
    // matches the chain and must not downgrade it.
    output = NIT_REPEAT_OUTPUT;
    setTimelineSeq(43);
    const second = await harness.callAgentTool(
      "advisor_review",
      { focus: "Second." },
      { threadId: "thread-primary" },
    );

    expect(second).toContain("Advisor blocker:");
    expect(second).not.toContain("Advisor nit:");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { severity: string; repeatCount: number }[] };
    expect(panel.reviews[0]).toMatchObject({
      severity: "blocker",
      repeatCount: 2,
    });
  });

  it("chains a short reworded finding by key and keeps its severity", async () => {
    let output = `ADVISOR_RESULT
severity: blocker
key: server-ts-timeout-untested
summary: Timeout untested
details:
- Add a test.
END_ADVISOR_RESULT`;
    const { harness, setTimelineSeq } = await loadAdvisor(output);
    harness.sdk.stub("threads.output", async () => ({ output }));

    await harness.callAgentTool(
      "advisor_review",
      { focus: "First." },
      { threadId: "thread-primary" },
    );

    // Same defect, different wording, softer severity, and short enough that
    // text matching would never have chained it.
    output = `ADVISOR_RESULT
severity: nit
key: server-ts-timeout-untested
summary: Maybe cover the timeout
details:
- Optional.
END_ADVISOR_RESULT`;
    setTimelineSeq(43);
    const second = await harness.callAgentTool(
      "advisor_review",
      { focus: "Second." },
      { threadId: "thread-primary" },
    );

    expect(second).toContain("Advisor blocker:");
    expect(second).toContain("still considers it open");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { severity: string; repeatCount: number }[] };
    expect(panel.reviews).toHaveLength(1);
    expect(panel.reviews[0]).toMatchObject({
      severity: "blocker",
      repeatCount: 2,
    });
  });

  it("chains a keyed finding onto a legacy keyless one instead of softening it", async () => {
    const body = `summary: The claimed integration test did not run at all
details:
- Run the focused integration test and report its actual output.`;
    let output = `ADVISOR_RESULT
severity: blocker
${body}
END_ADVISOR_RESULT`;
    const { harness, setTimelineSeq } = await loadAdvisor(output);
    harness.sdk.stub("threads.output", async () => ({ output }));

    // Round one predates keys, exactly like every row already in the database.
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Legacy round." },
      { threadId: "thread-primary" },
    );

    // Round two carries a key and a softer severity. It must still find the
    // legacy chain through the text fallback.
    output = `ADVISOR_RESULT
severity: nit
key: server-ts-integration-test-not-run
${body}
END_ADVISOR_RESULT`;
    setTimelineSeq(43);
    const second = await harness.callAgentTool(
      "advisor_review",
      { focus: "Keyed round." },
      { threadId: "thread-primary" },
    );

    expect(second).toContain("Advisor blocker:");
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { severity: string; repeatCount: number }[] };
    expect(panel.reviews).toHaveLength(1);
    expect(panel.reviews[0]).toMatchObject({
      severity: "blocker",
      repeatCount: 2,
    });
  });

  it("withholds findings below the configured threshold from the tool too", async () => {
    const { harness } = await loadAdvisor(`ADVISOR_RESULT
severity: nit
key: some-minor-thing
summary: Rename a helper for clarity
details:
- Cosmetic only.
END_ADVISOR_RESULT`);
    await harness.setSettings({ severityThreshold: "blocker" });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review." },
      { threadId: "thread-primary" },
    );
    expect(result).toContain("Advisor pass");
    expect(result).not.toContain("Rename a helper");
  });

  it("treats a reply with no verdict as the advisor not having run", async () => {
    const { harness } = await loadAdvisor("I had a look and it seems fine.");

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Review." },
      { threadId: "thread-primary" },
    );
    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("no verdict");
    expect(result).not.toContain("Advisor concern");

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: unknown[]; incidents: unknown[] };
    expect(panel.reviews).toHaveLength(0);
    expect(panel.incidents).toHaveLength(1);
  });

  it("keeps review history when a thread is archived, drops it when deleted", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review." },
      { threadId: "thread-primary" },
    );
    expect(
      ((await harness.callRpc("threadReviews", {
        threadId: "thread-primary",
      })) as { reviews: unknown[] }).reviews,
    ).toHaveLength(1);

    const archivedThread = makeThreadResponse({
      id: "thread-primary",
      projectId: "project-test",
      environmentId: "environment-test",
      providerId: "codex",
      visibility: "visible",
    });

    // Archiving is reversible, so the history must survive it.
    await harness.emitThreadEvent("thread.archived", { thread: archivedThread });
    const archived = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: unknown[] };
    expect(archived.reviews).toHaveLength(1);
    expect(harness.sdk.callsTo("threads.archive")).toEqual([
      [{ threadId: "thread-advisor" }],
    ]);

    // Deletion is not reversible, so it takes the advisor state with it.
    await harness.emitThreadEvent("thread.deleted", { thread: archivedThread });
    const deleted = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: unknown[]; advisorThreadId: string | null };
    expect(deleted.reviews).toHaveLength(0);
    expect(deleted.advisorThreadId).toBeNull();
  });

  it("refuses to dismiss advice the banner never showed", async () => {
    const { harness } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-primary",
        projectId: "project-test",
        environmentId: "environment-test",
        providerId: "codex",
        visibility: "visible",
      }),
      lastAssistantText: "Done.",
    });

    const pending = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: { id: number } | null };

    // A stale click carrying an older advice id must not retire the current one.
    const result = (await harness.callRpc("dismissAdvice", {
      threadId: "thread-primary",
      adviceId: pending.advice!.id - 1,
    })) as { dismissed: boolean };
    expect(result.dismissed).toBe(false);

    const still = (await harness.callRpc("pendingAdvice", {
      threadId: "thread-primary",
    })) as { advice: unknown };
    expect(still.advice).not.toBeNull();

    expect(await startTurn(harness)).toContain("The claimed test did not run");
  });

  it("records an incident when the transcript cannot be read", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.timeline", async () => {
      throw new Error("transcript unavailable");
    });

    const result = await harness.callAgentTool(
      "advisor_review",
      { focus: "Timeline fails." },
      { threadId: "thread-primary" },
    );
    expect(result).toContain("Advisor unavailable");
    expect(result).toContain("NOT an approval");

    // The failure must reach the panel, not vanish into a thrown tool error.
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { incidents: { reason: string }[] };
    expect(panel.incidents).toHaveLength(1);
    expect(panel.incidents[0]?.reason).toContain("transcript could not be read");
  });

  it("stops advertising an older verdict once a later review fails", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: All good
details:
none
END_ADVISOR_RESULT`);

    await harness.callAgentTool(
      "advisor_review",
      { focus: "Passing review." },
      { threadId: "thread-primary" },
    );
    const passing = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { latest: { severity: string } | null; latestIsUnavailable: boolean };
    expect(passing.latest?.severity).toBe("pass");
    expect(passing.latestIsUnavailable).toBe(false);

    setTimelineSeq(43);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Failing review." },
      { threadId: "thread-primary" },
    );

    const after = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { latestIsUnavailable: boolean; unavailableCount: number };
    expect(after.latestIsUnavailable).toBe(true);
    expect(after.unavailableCount).toBe(1);
  });

  it("attributes each review to the reviewer thread that produced it", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review." },
      { threadId: "thread-primary" },
    );

    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { advisorThreadId: string | null }[] };
    expect(panel.reviews[0]?.advisorThreadId).toBe("thread-advisor");
  });
});

describe("rpc boundary and isolation", () => {
  it("rejects malformed input and isolates threads from each other", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review thread one." },
      { threadId: "thread-primary" },
    );

    await expect(
      harness.callRpc("threadReviews", { threadId: "" }),
    ).rejects.toThrow();
    await expect(
      harness.callRpc("threadReviews", {
        threadId: "thread-primary",
        extra: true,
      }),
    ).rejects.toThrow();
    await expect(
      harness.callRpc("dismissAdvice", { threadId: "thread-primary" }),
    ).rejects.toThrow();

    const owned = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { chainId: number }[] };
    await expect(
      harness.callRpc("resolveFinding", {
        threadId: "thread-other",
        chainId: owned.reviews[0]!.chainId,
        resolved: true,
        reason: "Cross-thread attempt.",
      }),
    ).resolves.toEqual({ ok: true, resolved: false });
    const isolated = (await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { chainId: number } | null };
    expect(isolated.open?.chainId).toBe(owned.reviews[0]!.chainId);

    // An unknown thread is empty, never another thread's history.
    const unknown = (await harness.callRpc("threadReviews", {
      threadId: "thread-does-not-exist",
    })) as { reviews: unknown[]; incidents: unknown[]; advisorThreadId: null };
    expect(unknown.reviews).toHaveLength(0);
    expect(unknown.incidents).toHaveLength(0);
    expect(unknown.advisorThreadId).toBeNull();

    setTimelineSeq(43);
    await harness.resolveAgentConfiguration({
      ...primaryContext,
      thread: { ...primaryContext.thread, id: "thread-other" },
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review thread two." },
      { threadId: "thread-other" },
    );
    const first = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: unknown[] };
    const second = (await harness.callRpc("threadReviews", {
      threadId: "thread-other",
    })) as { reviews: unknown[] };
    expect(first.reviews).toHaveLength(1);
    expect(second.reviews).toHaveLength(1);
  });

  it("does not chain terse advice that merely repeats generic wording", async () => {
    const terse = `ADVISOR_RESULT
severity: nit
summary: Rename it
details:
none
END_ADVISOR_RESULT`;
    const { harness, setTimelineSeq } = await loadAdvisor(terse);

    await harness.callAgentTool(
      "advisor_review",
      { focus: "First." },
      { threadId: "thread-primary" },
    );
    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Second." },
      { threadId: "thread-primary" },
    );

    // Two separate findings, not one chain that could inherit a severity.
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { repeatCount: number; chainId: number }[] };
    expect(panel.reviews).toHaveLength(2);
    expect(panel.reviews.every((review) => review.repeatCount === 1)).toBe(true);
  });

  it("keeps a chain id stable across repeat rounds", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "First." },
      { threadId: "thread-primary" },
    );
    const before = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { id: number; chainId: number }[] };

    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Second." },
      { threadId: "thread-primary" },
    );
    const after = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { reviews: { id: number; chainId: number }[] };

    expect(after.reviews[0]?.chainId).toBe(before.reviews[0]?.chainId);
    expect(after.reviews[0]?.id).not.toBe(before.reviews[0]?.id);
  });

  it("caps stored incidents per thread", async () => {
    const { harness, setTimelineSeq } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.wait", async () => {
      throw new Error("ThreadWaitTimeoutError: timed out");
    });
    for (let seq = 100; seq < 155; seq += 1) {
      setTimelineSeq(seq);
      await harness.callAgentTool(
        "advisor_review",
        { focus: `Failure ${seq}.` },
        { threadId: "thread-primary" },
      );
    }
    const panel = (await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as { incidents: unknown[] };
    expect(panel.incidents).toHaveLength(50);
  });
});

describe("machine-scoped model selection", () => {
  function discoveryProvider(id: string) {
    return { id, displayName: id, available: true,
      capabilities: { permissionModes: ["accept-edits"] } };
  }
  const discoveryCatalog = {
    providers: [], modelLoadError: null,
    models: [{ model: "review-model", displayName: "Review model", isDefault: true,
      supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
      defaultReasoningEffort: "medium" }],
  };

  const bot = { threadId: "thread-bot", projectId: "proj_personal" };
  const reviewBot = (h: Awaited<ReturnType<typeof loadAdvisor>>["harness"]) =>
    h.callAgentTool("advisor_review", { focus: "Check this answer." }, bot);

  async function botHost(hostlessHostId = "") {
    const fixture = await loadAdvisor(BLOCKER_OUTPUT, { hostlessHostId });
    const { harness } = fixture;
    harness.sdk.stub("threads.get", async (args: { threadId: string }) => args.threadId === bot.threadId
      ? { ...await idleThread(args), projectId: bot.projectId, environmentId: null, providerId: "bb--bots" }
      : idleThread(args));
    harness.sdk.stub("projects.get", async () => ({ id: bot.projectId, kind: "personal" }));
    harness.sdk.stub("providers.list", async () => [
      { ...discoveryProvider("bb--bots"), placement: "server", capabilities: { permissionModes: ["full"] } },
      discoveryProvider("codex"),
    ]);
    harness.sdk.stub("providers.models", async () => ({
      ...discoveryCatalog, providers: [discoveryProvider("codex")],
    }));
    await harness.callRpc("setHostModel", { hostId: "host-test",
      selection: { providerId: "codex", model: "review-model", reasoningLevel: "medium" } });
    return fixture;
  }

  it("configures null bot context without borrowing a machine", async () => {
    const { harness, spawn } = await botHost();
    await harness.resolveAgentConfiguration({
      ...primaryContext, thread: { ...primaryContext.thread, id: bot.threadId },
      project: { ...primaryContext.project, id: bot.projectId, kind: "personal" },
      provider: { ...primaryContext.provider, id: "bb--bots" },
      environment: null, host: null,
    } as unknown as typeof primaryContext);
    expect(await reviewBot(harness)).toContain("Hostless reviewer machine");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reviews a cold bot transcript on the explicitly selected personal host", async () => {
    const { harness, spawn } = await botHost("host-test");
    expect(await reviewBot(harness)).toContain("Advisor blocker");
    expect(spawn).toHaveBeenCalledWith(expect.objectContaining({
      projectId: bot.projectId, lifecycleOwnerThreadId: bot.threadId, visibility: "hidden",
      providerId: "codex", permissionMode: "accept-edits",
      environment: { type: "host", hostId: "host-test", workspace: { type: "personal" } },
      prompt: expect.stringContaining("Transcript-only"),
    }));
    expect(spawn.mock.calls[0][0].prompt).not.toContain("WATCHDOG.md");
  });

  it.each(["host", "project"])("rejects unsafe hostless routing: %s", async (kind) => {
    const { harness, spawn } = await botHost("host-test");
    if (kind === "host") {
      harness.sdk.stub("providers.list", async () => [discoveryProvider("bb--bots")]);
    } else {
      harness.sdk.stub("projects.get", async () => ({ kind: "standard" }));
    }
    expect(await reviewBot(harness)).toContain("Only personal server threads");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("never falls back to a full-access bot when the machine model disappears", async () => {
    const { harness, spawn } = await botHost("host-test");
    harness.sdk.stub("providers.models", async () => ({ ...discoveryCatalog, providers: [] }));
    expect(await reviewBot(harness)).toContain("configured reviewer");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("bounds a stuck provider without dropping healthy models on either machine", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
      { id: "host-other", name: "Server", status: "connected" },
    ]);
    harness.sdk.stub("providers.list", async () => [discoveryProvider("codex"), discoveryProvider("stuck")]);
    let stuckSignal: AbortSignal | undefined;
    harness.sdk.stub("providers.models", async ({ hostId, providerId, signal }) => {
      if (hostId === "host-test" && providerId === "stuck") {
        stuckSignal = signal;
        return new Promise(() => {}); // Deliberately ignores cancellation.
      }
      return discoveryCatalog;
    });
    vi.useFakeTimers();
    try {
      const pending = harness.callRpc("modelConfiguration", null);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending as { hosts: Array<{ options: unknown[]; error: string | null }> };
      expect(result.hosts[0]?.options).toHaveLength(1);
      expect(result.hosts[0]?.error).toContain("stuck: Model discovery timed out");
      expect(result.hosts[1]?.options).toHaveLength(2);
      expect(result.hosts[1]?.error).toBeNull();
      expect(stuckSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(["reject", "fallback"])("retains healthy options when another provider reports %s", async (failure) => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("hosts.list", async () => [{ id: "host-test", name: "Laptop", status: "connected" }]);
    harness.sdk.stub("providers.list", async () => [discoveryProvider("codex"), discoveryProvider("broken")]);
    harness.sdk.stub("providers.models", async ({ providerId }) => {
      if (providerId === "codex") return discoveryCatalog;
      if (failure === "reject") throw new Error("provider disconnected");
      return { ...discoveryCatalog, modelLoadError: { providerId, code: "auth_required" } };
    });
    const result = await harness.callRpc("modelConfiguration", null);
    expect(result).toMatchObject({ hosts: [{
      options: [{ providerId: "codex", model: "review-model" }],
      error: expect.stringContaining("broken:"),
    }] });
  });

  it("bounds provider enumeration and keeps another machine usable", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
      { id: "host-other", name: "Server", status: "connected" },
    ]);
    harness.sdk.stub("providers.list", async ({ hostId }) => hostId === "host-test"
      ? new Promise(() => {}) : [discoveryProvider("codex")]);
    harness.sdk.stub("providers.models", async () => discoveryCatalog);
    vi.useFakeTimers();
    try {
      const pending = harness.callRpc("modelConfiguration", null);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pending).toMatchObject({ hosts: [
        { options: [], error: expect.stringContaining("timed out") },
        { options: [{ providerId: "codex" }], error: null },
      ] });
    } finally { vi.useRealTimers(); }
  });

  it("validates only the chosen provider when saving and preserves its selection", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("providers.list", async () => [discoveryProvider("codex"), discoveryProvider("stuck")]);
    harness.sdk.stub("providers.models", async ({ providerId }) => {
      if (providerId === "stuck") return new Promise(() => {});
      return discoveryCatalog;
    });
    const selection = { providerId: "codex", model: "review-model", reasoningLevel: "medium" };
    await harness.callRpc("setHostModel", { hostId: "host-test", selection });
    expect(harness.sdk.callsTo("providers.models")).toHaveLength(1);
    expect(harness.sdk.callsTo("providers.models")[0]?.[0]).toMatchObject({ providerId: "codex" });
    harness.sdk.stub("hosts.list", async () => [{ id: "host-test", name: "Laptop", status: "disconnected" }]);
    expect(await harness.callRpc("modelConfiguration", null)).toMatchObject({ hosts: [{ selection }] });
  });

  it("cancels pending discovery when the plugin is unloaded", async () => {
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("hosts.list", async () => new Promise(() => {}));
    const pending = harness.callRpc("modelConfiguration", null);
    const rejected = expect(pending).rejects.toThrow();
    await harness.lifecycle.dispose();
    await rejected;
  });

  it("discovers each machine's live catalog and uses that machine's saved model", async () => {
    const { harness, spawn, setTimelineSeq } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
      { id: "host-remote", name: "Server", status: "disconnected" },
    ]);
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: [
        {
          model: "gpt-primary",
          displayName: "GPT Primary",
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "medium" },
          ],
          defaultReasoningEffort: "medium",
        },
        {
          model: "gpt-advisor",
          displayName: "GPT Advisor",
          isDefault: false,
          supportedReasoningEfforts: [
            { reasoningEffort: "high" },
            { reasoningEffort: "xhigh" },
          ],
          defaultReasoningEffort: "high",
        },
      ],
      modelLoadError: null,
    }));

    const configuration = await harness.callRpc("modelConfiguration", null);
    expect(configuration).toMatchObject({
      hosts: [
        {
          hostId: "host-test",
          hostName: "Laptop",
          connected: true,
          selection: null,
          error: null,
          options: [
            {
              providerId: "codex",
              model: "gpt-advisor",
              supportedReasoningLevels: ["high", "xhigh"],
              defaultReasoningLevel: "high",
            },
            {
              providerId: "codex",
              model: "gpt-primary",
              supportedReasoningLevels: ["low", "medium"],
              defaultReasoningLevel: "medium",
            },
          ],
        },
        {
          hostId: "host-remote",
          connected: false,
          options: [],
        },
      ],
    });

    await expect(
      harness.callRpc("setHostModel", {
        hostId: "host-test",
        selection: {
          providerId: "codex",
          model: "gpt-advisor",
          reasoningLevel: "ultracode",
        },
      }),
    ).rejects.toThrow("not available");

    await harness.callRpc("setHostModel", {
      hostId: "host-test",
      selection: {
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "xhigh",
      },
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review the implementation." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "xhigh",
        environment: { type: "reuse", environmentId: "environment-test" },
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          permissionMode: "explicit",
          reasoningLevel: "explicit",
        },
      }),
    );

    await harness.callRpc("setHostModel", {
      hostId: "host-test",
      selection: {
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "high",
      },
    });
    setTimelineSeq(43);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review after changing reasoning." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "high",
        executionInputSources: expect.objectContaining({
          reasoningLevel: "explicit",
        }),
      }),
    );
  });

  it("marks the catalog default it resolved for a saved default reasoning level as explicit", async () => {
    const { harness, spawn } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: [
        {
          model: "gpt-advisor",
          displayName: "GPT Advisor",
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: "medium" },
            { reasoningEffort: "xhigh" },
          ],
          defaultReasoningEffort: "xhigh",
        },
      ],
      modelLoadError: null,
    }));

    await harness.callRpc("setHostModel", {
      hostId: "host-test",
      selection: {
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "default",
      },
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with the model's default reasoning." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-advisor",
        reasoningLevel: "xhigh",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          permissionMode: "explicit",
          reasoningLevel: "explicit",
        },
      }),
    );
  });

  it("passes a reasoning level newer than this plugin through from the catalog", async () => {
    const { harness, spawn } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
    ]);
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: [
        {
          model: "gpt-advisor",
          displayName: "GPT Advisor",
          isDefault: true,
          supportedReasoningEfforts: [
            { reasoningEffort: "hyper" },
            { reasoningEffort: "default" },
          ],
          defaultReasoningEffort: "hyper",
        },
      ],
      modelLoadError: null,
    }));

    // A literal "default" level would collide with the saved model-default
    // sentinel, so only the unambiguous level is offered.
    expect(await harness.callRpc("modelConfiguration", null)).toMatchObject({
      hosts: [{
        options: [{ supportedReasoningLevels: ["hyper"], defaultReasoningLevel: "hyper" }],
        error: null,
      }],
    });
    await harness.callRpc("setHostModel", {
      hostId: "host-test",
      selection: {
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "hyper",
      },
    });
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with a new reasoning level." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ reasoningLevel: "hyper" }),
    );
  });

  it("reads the provider capability field this bb actually publishes", async () => {
    // BM-9: the plugin read the pre-0.40 `supportedPermissionModes`. That field
    // is absent on bb 0.40, so the filter called `.find` on undefined and every
    // connected machine reported "Could not load models: TypeError ...".
    const { harness } = await loadAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
    ]);
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        // Exactly what bb 0.40 publishes: `permissionModes`, and no
        // `supportedPermissionModes` key at all.
        capabilities: { permissionModes: ["accept-edits", "auto", "full"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [],
      models: [
        {
          model: "gpt-advisor",
          displayName: "GPT Advisor",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
        },
      ],
      modelLoadError: null,
    }));

    const configuration = await harness.callRpc("modelConfiguration", null);

    expect(configuration).toEqual({
      hosts: [
        {
          hostId: "host-test",
          hostName: "Laptop",
          connected: true,
          selection: null,
          error: null,
          options: [
            {
              providerId: "codex",
              providerName: "Codex",
              model: "gpt-advisor",
              modelName: "GPT Advisor",
              isDefault: true,
              supportedReasoningLevels: ["high"],
              defaultReasoningLevel: "high",
            },
          ],
        },
      ],
    });
  });

  it("excludes incompatible providers and unverified fallback catalogs", async () => {
    const { harness } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    harness.sdk.stub("hosts.list", async () => [
      { id: "host-test", name: "Laptop", status: "connected" },
    ]);
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits"] },
      },
      {
        id: "pi",
        displayName: "Pi",
        available: true,
        capabilities: { permissionModes: ["full"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: [
        {
          model: "fallback-model",
          displayName: "Fallback model",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }],
          defaultReasoningEffort: "medium",
        },
      ],
      modelLoadError: { providerId: "codex", code: "timeout" },
    }));

    await expect(
      harness.callRpc("setHostModel", {
        hostId: "host-test",
        selection: {
          providerId: "pi",
          model: "pi-model",
          reasoningLevel: "default",
        },
      }),
    ).rejects.toThrow("not available");
    await expect(
      harness.callRpc("setHostModel", {
        hostId: "host-test",
        selection: {
          providerId: "codex",
          model: "fallback-model",
          reasoningLevel: "default",
        },
      }),
    ).rejects.toThrow("not available");
  });

  it("falls back to the primary model when a saved configuration becomes unavailable", async () => {
    const { harness, spawn } = await loadAdvisor(`ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`);
    let catalogAvailable = true;
    harness.sdk.stub("providers.list", async () => [
      {
        id: "codex",
        displayName: "Codex",
        available: true,
        capabilities: { permissionModes: ["accept-edits"] },
      },
    ]);
    harness.sdk.stub("providers.models", async () => ({
      providers: [
        {
          id: "codex",
          displayName: "Codex",
          available: true,
          capabilities: { permissionModes: ["accept-edits"] },
        },
      ],
      models: [
        {
          model: "gpt-advisor",
          displayName: "GPT Advisor",
          isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: "high" }],
          defaultReasoningEffort: "high",
        },
      ],
      modelLoadError: catalogAvailable
        ? null
        : { providerId: "codex", code: "timeout" },
    }));

    await harness.callRpc("setHostModel", {
      hostId: "host-test",
      selection: {
        providerId: "codex",
        model: "gpt-advisor",
        reasoningLevel: "high",
      },
    });
    catalogAvailable = false;
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review with a stale selection." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: "codex", model: "gpt-5.6" }),
    );
    const request = harness.sdk.callsTo("threads.spawn")[0]?.[0];
    expect(request).not.toHaveProperty("reasoningLevel");
    expect(request).toHaveProperty("executionInputSources", {
      providerId: "explicit",
      model: "explicit",
      permissionMode: "explicit",
    });
  });

  it("marks a configured fallback reasoning level as explicit", async () => {
    const { spawn, harness } = await loadAdvisor(
      `ADVISOR_RESULT
severity: pass
summary: Looks correct
details:
none
END_ADVISOR_RESULT`,
      { advisorReasoning: "xhigh" },
    );
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Review on the primary model." },
      { threadId: "thread-primary" },
    );

    expect(spawn).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gpt-5.6",
        reasoningLevel: "xhigh",
        executionInputSources: {
          providerId: "explicit",
          model: "explicit",
          permissionMode: "explicit",
          reasoningLevel: "explicit",
        },
      }),
    );
  });
});

describe("advisor_review registration", () => {
  it("declares its row labels under presentation.label, not experimental_statusLabels", async () => {
    const { bb } = createFakePluginHost({ pluginId: "advisor" });
    const registrations: Record<string, unknown>[] = [];
    const registerTool = bb.agents.registerTool.bind(bb.agents);
    bb.agents.registerTool = ((tool: Record<string, unknown>) => {
      registrations.push(tool);
      return (registerTool as (raw: unknown) => void)(tool);
    }) as unknown as typeof bb.agents.registerTool;

    await plugin(bb);

    const tool = registrations.find(
      (registered) => registered.name === "advisor_review",
    );

    expect(tool).toBeDefined();
    expect(tool).not.toHaveProperty("experimental_statusLabels");
    expect(tool?.presentation).toEqual({
      label: {
        pending: "Consulting advisor",
        completed: "Consulted advisor",
      },
    });
  });
});

describe("child threads still running (#25)", () => {
  const primary = makeThreadResponse({
    id: "thread-primary",
    projectId: "project-test",
    environmentId: "environment-test",
    providerId: "codex",
    visibility: "visible",
  });
  const closureReviewer: RunningThread = {
    id: "thread-closure",
    title: "Closure reviewer",
    parentThreadId: "thread-primary",
    status: "active",
  };

  async function lifecycle(harness: AdvisorHarness) {
    return ((await harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { lifecycle: string }).lifecycle;
  }

  it("waits instead of reviewing a turn that ended while its child threads run", async () => {
    const { harness, spawn, setRunningThreads } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    setRunningThreads([
      closureReviewer,
      { id: "thread-elsewhere", title: "Unrelated", parentThreadId: "thread-other", status: "active" },
    ]);
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "Both reviewers are still running; bb will wake me when they report.",
    });

    expect(spawn).not.toHaveBeenCalled();
    expect(await lifecycle(harness)).toBe("waiting-for-children");
    expect(
      ((await harness.callRpc("pendingAdvice", { threadId: "thread-primary" })) as {
        advice: unknown;
      }).advice,
    ).toBeNull();
  });

  it("ignores children that are idle or belong to another thread", async () => {
    const { harness, spawn, setRunningThreads } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    setRunningThreads([
      { ...closureReviewer, status: "idle" },
      { id: "thread-elsewhere", title: "Unrelated", parentThreadId: "thread-other", status: "active" },
    ]);
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "Done.",
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await lifecycle(harness)).toBe("changes-requested");
  });

  it("stops waiting when the last child settles, without reviewing the waiting answer", async () => {
    const { harness, spawn, setRunningThreads } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    setRunningThreads([closureReviewer]);
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "The closure reviewer is still running.",
    });
    expect(await lifecycle(harness)).toBe("waiting-for-children");

    setRunningThreads([]);
    await harness.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thread-closure",
        parentThreadId: "thread-primary",
        originPluginId: "other-plugin",
      }),
      lastAssistantText: "No problems found.",
    });

    expect(await lifecycle(harness)).toBe("unreviewed");
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reviews the turn that ends after the children reported", async () => {
    const { harness, spawn, setRunningThreads, setTimelineSeq } =
      await loadAutoAdvisor(BLOCKER_OUTPUT);
    setRunningThreads([closureReviewer]);
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "The closure reviewer is still running.",
    });

    setRunningThreads([]);
    await harness.emitThreadEvent("thread.active", { thread: primary });
    expect(await lifecycle(harness)).not.toBe("waiting-for-children");
    setTimelineSeq(50);
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "The closure reviewer found no problems; the plan is done.",
    });

    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await lifecycle(harness)).toBe("changes-requested");
  });

  it("reviews as before when the child threads cannot be listed", async () => {
    const { harness, spawn } = await loadAutoAdvisor(BLOCKER_OUTPUT);
    harness.sdk.stub("threads.list", async () => {
      throw new Error("listing is down");
    });
    await harness.emitThreadEvent("thread.idle", {
      thread: primary,
      lastAssistantText: "Done.",
    });

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it("tells a tool review which child threads are still running", async () => {
    const { harness, spawn, setRunningThreads } = await loadAdvisor(BLOCKER_OUTPUT);
    setRunningThreads([closureReviewer]);
    await harness.callAgentTool(
      "advisor_review",
      { focus: "Plan revised; reviewer running." },
      { threadId: "thread-primary" },
    );

    const prompt = spawn.mock.calls[0]![0].prompt ?? "";
    expect(prompt).toContain('- "Closure reviewer" (thread-closure)');
    expect(prompt).toContain("is the correct state and is not a finding");
  });
});

describe("separate occurrences of one kind of finding (#26)", () => {
  const verdict = (severity: string, summary: string, resolved: string) => `ADVISOR_RESULT
severity: ${severity}
key: ${severity === "pass" ? "none" : "plan-review-incomplete"}
summary: ${summary}
details:
- Wait for the reviewers and act on what they report.
resolved: ${resolved}
END_ADVISOR_RESULT`;

  async function round(
    host: Awaited<ReturnType<typeof loadAdvisor>>,
    seq: number,
    output: string,
  ): Promise<string> {
    host.setTimelineSeq(seq);
    host.setAdvisorOutput(output);
    return (await host.harness.callAgentTool(
      "advisor_review",
      { focus: `Round at ${seq}.` },
      { threadId: "thread-primary" },
    )) as string;
  }

  async function chains(harness: AdvisorHarness) {
    return ((await harness.callRpc("threadReviews", {
      threadId: "thread-primary",
    })) as {
      reviews: { chainId: number; repeatCount: number; closedSeq: number | null; summary: string }[];
    }).reviews;
  }

  it("still chains the same unresolved occurrence and says the agent was told", async () => {
    const host = await loadAdvisor(verdict("concern", "The closure review is still running", "none"));
    await round(host, 42, verdict("concern", "The closure review is still running", "none"));
    const second = await round(host, 43, verdict("concern", "The closure review is still running, still", "none"));

    expect(second).toContain("Advisor gave this advice earlier in this thread");
    expect((await chains(host.harness))[0]).toMatchObject({ repeatCount: 2 });
  });

  it("starts a new finding when the reviewer resolves the old occurrence and raises the same key", async () => {
    const host = await loadAdvisor(verdict("concern", "The closure review is still running", "none"));
    await round(host, 42, verdict("concern", "The closure review is still running", "none"));
    const second = await round(
      host,
      43,
      verdict("concern", "The revised plan's review is still in progress", "plan-review-incomplete"),
    );

    expect(second).not.toContain("Advisor gave this advice earlier");
    const rows = await chains(host.harness);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      summary: "The revised plan's review is still in progress",
      repeatCount: 1,
      closedSeq: null,
    });
    expect(rows[1]).toMatchObject({
      summary: "The closure review is still running",
      closedSeq: 43,
    });
    const badge = (await host.harness.callRpc("threadBadge", {
      threadId: "thread-primary",
    })) as { open: { chainId: number; repeatCount: number } | null };
    expect(badge.open).toMatchObject({ chainId: rows[0]!.chainId, repeatCount: 1 });
  });

  it("starts a new finding when the same key comes back after the advisor closed it", async () => {
    const host = await loadAdvisor(verdict("concern", "The closure review is still running", "none"));
    await round(host, 42, verdict("concern", "The closure review is still running", "none"));
    await round(host, 43, verdict("pass", "All reviewers reported", "plan-review-incomplete"));
    const recurrence = await round(
      host,
      44,
      verdict("concern", "The rollback section's review is still running", "none"),
    );

    expect(recurrence).not.toContain("Advisor gave this advice earlier");
    const rows = (await chains(host.harness)).filter((row) => row.summary !== "All reviewers reported");
    expect(rows.map((row) => [row.summary, row.repeatCount, row.closedSeq])).toEqual([
      ["The rollback section's review is still running", 1, null],
      ["The closure review is still running", 1, 43],
    ]);
  });
});


import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { fauxAssistantMessage, type Message } from "@earendil-works/pi-ai";
import type { ExtensionUIContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { createPiAt, DISPATCH_GRACE_MS, STATUS_KEY } from "../index.ts";
import { RECORD_TYPE } from "../src/record.ts";
import { FakeClock } from "./support/clock.ts";
import { createTestHost, type TestHost } from "./support/host.ts";

process.env.TZ = "America/Los_Angeles";

const HOUR = 3_600_000;
const START = Date.parse("2026-10-28T13:00:00-07:00");

function recordingUi() {
  const ui = {
    notifications: [] as Array<{ message: string; type: string | undefined }>,
    statuses: new Map<string, string | undefined>(),
    editorText: "",
    get messages() {
      return this.notifications.map(({ message }) => message);
    },
    get status() {
      return this.statuses.get(STATUS_KEY);
    },
    context: undefined as unknown as ExtensionUIContext,
  };
  ui.context = {
    notify(message: string, type?: string) {
      ui.notifications.push({ message, type });
    },
    setStatus(key: string, text: string | undefined) {
      ui.statuses.set(key, text);
    },
    getEditorText: () => ui.editorText,
    setEditorText(text: string) {
      ui.editorText = text;
    },
    onTerminalInput: () => () => {},
  } as unknown as ExtensionUIContext;
  return ui;
}

function userText(message: Message | undefined): string {
  if (message?.role !== "user") return "";
  const { content } = message;
  return typeof content === "string"
    ? content
    : content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** Answer each model request, recording the user prompt it was given. */
function recordPrompts(host: TestHost, count: number): string[] {
  const prompts: string[] = [];
  host.faux.setResponses(
    Array.from({ length: count }, () => (context: { messages: Message[] }) => {
      prompts.push(userText(context.messages.at(-1)));
      return fauxAssistantMessage("done");
    }),
  );
  return prompts;
}

async function waitFor(condition: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function startHost(options: {
  prompts?: Record<string, string>;
  skills?: Record<string, string>;
  extensions?: InlineExtension[];
} = {}) {
  const clock = new FakeClock(START);
  const { extensions = [], ...resources } = options;
  const host = await createTestHost([{ name: "pi-at", factory: createPiAt({ clock }) }, ...extensions], {
    extensionPaths: [],
    ...resources,
  });
  const ui = recordingUi();
  const errors: string[] = [];
  await host.session.bindExtensions({
    mode: "tui",
    uiContext: ui.context,
    onError: ({ event, error }) => errors.push(`${event}: ${error}`),
  });
  return { clock, host, ui, errors };
}

test("loads the packaged extension without errors", async () => {
  const host = await createTestHost();
  try {
    assert.deepEqual(host.extensionsResult.errors, []);
    const path = fileURLToPath(new URL("../index.ts", import.meta.url));
    const extension = host.extensionsResult.extensions.find((candidate) => candidate.resolvedPath === path);
    assert.ok(extension?.commands.has("at"));
  } finally {
    host.cleanup();
  }
});

test("a scheduled prompt reaches the model when it falls due", async () => {
  const { clock, host, ui } = await startHost();
  const asked = recordPrompts(host, 1);
  try {
    await host.session.prompt("/at 1h summarize the build log");
    assert.equal(ui.messages.at(-1), "Scheduled #1 for 2:00pm (in 1h): summarize the build log");
    assert.equal(ui.status, "◷ at 2:00pm");
    assert.equal(host.faux.state.callCount, 0);

    clock.advance(HOUR - 1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.faux.state.callCount, 0);
    clock.advance(1);
    await waitFor(() => asked.length === 1, "the scheduled prompt");
    await host.session.waitForIdle();
    assert.deepEqual(asked, ["summarize the build log"]);
    assert.equal(ui.status, undefined);
  } finally {
    host.cleanup();
  }
});

test("scheduled prompts survive a real /reload on upstream Pi's active branch", async () => {
  const { clock, host, ui } = await startHost();
  const asked = recordPrompts(host, 1);
  try {
    // Upstream Pi lacks the fork's indexed lookup, so this exercises the bounded branch walk.
    assert.equal("getLatestCustomEntry" in host.sessionManager, false);
    await host.session.prompt("/at 1h after the reload");
    await host.session.prompt("/at 2h cancelled before the reload");
    await host.session.prompt("/at cancel 2");
    await host.session.reload();
    assert.equal(ui.messages.at(-1), "Restored 1 scheduled prompt; next at 2:00pm");

    clock.advance(HOUR);
    await waitFor(() => asked.length === 1, "the restored prompt");
    await host.session.waitForIdle();
    assert.deepEqual(asked, ["after the reload"]);
    clock.advance(2 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(host.faux.state.callCount, 1);
  } finally {
    host.cleanup();
  }
});

test("scheduled templates and extension commands run as if typed", async () => {
  const { clock, host, ui } = await startHost({ prompts: { "review.md": "Review $@ for regressions." } });
  const asked = recordPrompts(host, 2);
  try {
    await host.session.prompt("/at 1h /review the parser");
    await host.session.prompt("/at 2h /at 1h nested follow-up");

    clock.advance(HOUR);
    await waitFor(() => asked.length === 1, "the template prompt");
    await host.session.waitForIdle();
    assert.deepEqual(asked, ["Review the parser for regressions."]);

    clock.advance(HOUR);
    await waitFor(() => ui.messages.includes("Scheduled #3 for 4:00pm (in 1h): nested follow-up"), "the nested /at");
    assert.equal(host.faux.state.callCount, 1);
    // Pi's TUI replaces consecutive notices, so a command's own output must come last.
    assert.deepEqual(ui.messages.slice(-2), [
      "Sending scheduled prompt #2: /at 1h nested follow-up",
      "Scheduled #3 for 4:00pm (in 1h): nested follow-up",
    ]);

    clock.advance(HOUR);
    await waitFor(() => asked.length === 2, "the nested prompt");
    await host.session.waitForIdle();
    assert.deepEqual(asked, ["Review the parser for regressions.", "nested follow-up"]);
  } finally {
    host.cleanup();
  }
});

async function commandHost() {
  const calls: string[] = [];
  const runtime = await startHost({
    extensions: [{
      name: "test-goals",
      factory(pi) {
        pi.registerCommand("goal-resume", {
          handler: async (args) => {
            calls.push(args);
            if (args === "denied") throw new Error("Not authorized by test command");
          },
        });
      },
    }],
  });
  return { ...runtime, calls };
}

test("native calendar commands survive midnight and reload, wait out a real run and fire only once", async () => {
  const { host, clock, calls, ui, errors } = await commandHost();
  try {
    await host.session.prompt("/at tomorrow 9am /goal-resume continue with the tests");
    await host.session.prompt("/at 12pm tomorrow /goal-resume");
    await host.session.prompt("/at tomorrow 10am /goal-resume cancelled");
    await host.session.prompt("/at cancel 3");
    clock.advance(12 * HOUR);
    await host.session.reload();
    assert.equal(ui.messages.at(-1), "Restored 2 scheduled prompts; next at 9:00am");

    clock.advance(8 * HOUR - 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, []);
    assert.equal(host.faux.state.callCount, 0);
    clock.advance(1);
    await waitFor(() => calls.length === 1, "9am command");
    assert.deepEqual(calls, ["continue with the tests"]);
    clock.advance(3 * HOUR - 1);
    assert.equal(host.faux.state.callCount, 0);

    // Cross noon inside an actual model call, including a full busy retry.
    let duringRun: string[] | undefined;
    const asked: string[] = [];
    host.faux.setResponses([async ({ messages }) => {
      asked.push(userText(messages.at(-1)));
      clock.advance(1_001);
      await new Promise<void>((resolve) => setImmediate(resolve));
      duringRun = [...calls];
      return fauxAssistantMessage("done");
    }]);
    await host.session.prompt("keep busy");
    assert.deepEqual(duringRun, ["continue with the tests"]);
    await host.session.waitForIdle();
    await waitFor(() => calls.length === 2, "noon command after settling");
    await host.session.reload();
    clock.advance(24 * HOUR);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, ["continue with the tests", ""]);
    assert.deepEqual(asked, ["keep busy"]);
    assert.equal(host.faux.state.callCount, 1);
    assert.deepEqual(errors, []);
  } finally {
    host.cleanup();
  }
});

test("Pi hands back commands missed while closed and reports native command errors without model fallback", async () => {
  const { host, clock, calls, errors } = await commandHost();
  try {
    await host.session.prompt("/at tomorrow 9am /goal-resume denied");
    clock.advance(20 * HOUR);
    await waitFor(() => errors.length > 0, "command rejection");
    assert.deepEqual(errors, ["command: Not authorized by test command"]);
    await host.session.prompt("/at 12pm today /goal-resume missed");
    const resumed = await host.replaceSession("resume", () => clock.advance(4 * HOUR));
    const ui = recordingUi();
    await resumed.bindExtensions({ mode: "tui", uiContext: ui.context });
    assert.match(ui.messages.at(-1)!, /Missed 1 scheduled prompt/);
    assert.equal(ui.editorText, "/goal-resume missed");
    await resumed.reload();
    clock.advance(24 * HOUR);
    assert.deepEqual(calls, ["denied"]);
    assert.equal(host.faux.state.callCount, 0);
  } finally {
    host.cleanup();
  }
});

test("calendar schedules dispatch nested /at and expand a real local skill", async () => {
  const { host, clock, ui } = await startHost({ skills: { "system-health": "Summarize the test machine." } });
  const asked = recordPrompts(host, 2);
  try {
    await host.session.prompt("/at Friday noon /skill:system-health");
    await host.session.prompt("/at tomorrow noon /at 30m check the build");
    clock.advance(23 * HOUR);
    await waitFor(() => ui.messages.includes("Scheduled #3 for 12:30pm (in 30m): check the build"), "nested /at");
    assert.equal(host.faux.state.callCount, 0);
    clock.advance(HOUR / 2);
    await waitFor(() => asked.length === 1, "nested prompt");
    await host.session.waitForIdle();
    assert.deepEqual(asked, ["check the build"]);
    clock.advance(23.5 * HOUR);
    await waitFor(() => asked.length === 2, "expanded skill");
    await host.session.waitForIdle();
    assert.match(asked[1]!, /^<skill name="system-health" .*Summarize the test machine\.\n<\/skill>$/s);
    assert.equal(host.faux.state.callCount, 2);
  } finally {
    host.cleanup();
  }
});

test("a fork cannot revive a prompt its parent cancelled after the fork point", async () => {
  const { clock, host } = await startHost();
  const asked = recordPrompts(host, 3);
  try {
    await host.session.prompt("first message");
    await host.session.prompt("/at 1h deploy the release branch to production");
    const scheduled = host.sessionManager.getLeafId()!;
    await host.session.prompt("second message");
    await host.session.prompt("/at cancel 1");

    // Forking from "second message" copies everything before it, including the scheduling record.
    const fork = await host.replaceSession("fork", () => host.sessionManager.createBranchedSession(scheduled));
    const forkUi = recordingUi();
    await fork.bindExtensions({ mode: "tui", uiContext: forkUi.context });
    assert.deepEqual(forkUi.messages, []);
    assert.equal(forkUi.status, undefined);

    clock.advance(2 * HOUR);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fork.waitForIdle();
    assert.deepEqual(asked, ["first message", "second message"]);
  } finally {
    host.cleanup();
  }
});

test("a prompt Pi rejects before its run starts goes back to the editor", async () => {
  const { clock, host, ui, errors } = await startHost();
  try {
    await host.session.prompt("/at 1h re-run the integration suite and file issues for new failures");
    ui.editorText = "draft";
    // By the time it is due, no model is available, so Pi refuses the prompt and reports why.
    (host.session.agent.state as { model: unknown }).model = undefined;
    clock.advance(HOUR);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.match(errors.join("\n"), /No model selected/);

    clock.advance(DISPATCH_GRACE_MS);
    assert.equal(ui.editorText, "re-run the integration suite and file issues for new failures\n\ndraft");
    assert.equal(
      ui.messages.at(-1),
      "1 scheduled prompt did not start; its text is in the editor:\n" +
        "#1 due 2:00pm: re-run the integration suite and file issues for new failur…",
    );
    assert.equal(host.faux.state.callCount, 0);
  } finally {
    host.cleanup();
  }
});

test("refuses built-in commands using the live command list", async () => {
  const { host, ui } = await startHost();
  try {
    await host.session.prompt("/at 1h /compact");
    assert.deepEqual(ui.notifications.at(-1)?.type, "error");
    assert.match(ui.messages.at(-1)!, /^\/compact is a built-in Pi command/);
    const records = host.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === RECORD_TYPE);
    assert.deepEqual(records, []);
  } finally {
    host.cleanup();
  }
});

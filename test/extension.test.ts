import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { discoverAndLoadExtensions, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Model, Provider } from "@earendil-works/pi-ai";
import codexAccounts from "../src/index.ts";
import { ADD_ACCOUNT, type PickerChoice } from "../src/picker.ts";
import { providerFor } from "../src/accounts.ts";
import { CLAUDE } from "../src/claude.ts";

test("loads through Pi without a local pi-ai, as a git install does", async t => {
  const dir = mkdtempSync(join(tmpdir(), "pi-accounts-load-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(new URL("../src", import.meta.url), join(dir, "src"), { recursive: true });
  cpSync(new URL("../package.json", import.meta.url), join(dir, "package.json"));
  const { errors, extensions } = await discoverAndLoadExtensions([join(dir, "src/index.ts")], dir, join(dir, "agent"));
  assert.deepEqual(errors, []);
  assert.equal(extensions.length, 1);
});

type HarnessOptions = {
  hub?: boolean;
  headless?: boolean;
  claude?: boolean;
  claudeModels?: string[];
  claudeProviders?: string[];
  branch?: unknown[];
  readClaudeAccount?: () => Promise<any>;
  readClaudeCredential?: () => Promise<any>;
  now?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
  random?: () => number;
  onCustom?: (index: number, ctx: ExtensionCommandContext, setIdle: (value: boolean) => void) => void;
};

function harness(t: TestContext, options: HarnessOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pi-accounts-test-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const previousHub = process.env.PI_AGENT_HUB_DIR;
  process.env.PI_AGENT_HUB_DIR = join(dir, "hub");
  if (options.hub) mkdirSync(join(dir, "hub"));
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(() => {
    handlers.get("session_shutdown")?.({}, ctx);
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    if (previousHub === undefined) delete process.env.PI_AGENT_HUB_DIR;
    else process.env.PI_AGENT_HUB_DIR = previousHub;
    rmSync(dir, { recursive: true, force: true });
  });
  const auth = Object.fromEntries([1, 2].map(slot => [providerFor(slot), {
    type: "oauth", access: `x.${Buffer.from(JSON.stringify({ email: `account${slot}@example.com` })).toString("base64url")}.x`,
    accountId: String(slot), refresh: "test", expires: Date.now() + 60000,
  }]));
  writeFileSync(join(dir, "auth.json"), JSON.stringify(auth));
  const providers: Provider[] = [];
  const notifications: string[] = [];
  const statuses: (string | undefined)[] = [];
  const switched: Model<any>[] = [];
  const sent: unknown[] = [];
  const handlers = new Map<string, (...args: any[]) => unknown>();
  let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
  let commandName = "";
  let choices: (PickerChoice | undefined)[] = [];
  let idle = true;
  let customCount = 0;
  let editor = "";
  const rendered: string[] = [];
  const ctx = {
    cwd: dir, mode: options.headless ? "rpc" : "tui", isIdle: () => idle, model: { provider: providerFor(1), id: "gpt-test" }, scopedModels: [],
    modelRegistry: {
      getAvailable: () => [...[1, 2].map(slot => ({ provider: providerFor(slot), id: "gpt-test" })),
        ...(options.claude ? (options.claudeProviders ?? [CLAUDE]).flatMap(provider => (options.claudeModels ?? ["claude-test"]).map(id => ({ provider, id }))) : [])],
      getProviderAuth: async () => undefined,
      getAll: () => [],
    },
    sessionManager: { getBranch: () => options.branch ?? [], getSessionDir: () => join(dir, "sessions/--test--") },
    ui: {
      theme: { fg: (_color: string, text: string) => text },
      custom: async (factory: (...args: any[]) => { render(width: number): string[]; dispose?(): void }) => {
        const component = factory({ requestRender() {} }, { fg: (_: string, text: string) => text, bold: (text: string) => text }, {}, () => {});
        rendered.push(component.render(120).join("\n"));
        component.dispose?.();
        const choice = choices.shift();
        options.onCustom?.(customCount++, ctx, value => { idle = value; });
        return choice;
      },
      notify: (text: string) => notifications.push(text),
      setStatus: (_key: string, text?: string) => statuses.push(text),
      getEditorText: () => editor,
      setEditorText: (value: string) => { editor = value; },
    },
  } as unknown as ExtensionCommandContext;
  codexAccounts({
    registerProvider: (provider: Provider) => providers.push(provider),
    registerCommand: (name: string, config: { handler: typeof command }) => { commandName = name; command = config.handler; },
    on: (name: string, handler: (...args: any[]) => unknown) => handlers.set(name, handler),
    setModel: async (model: Model<any>) => { switched.push(model); ctx.model = model; return true; },
    sendUserMessage: (content: unknown) => { sent.push(content); },
  } as unknown as ExtensionAPI, options.claude || options.now || options.setTimeout ? {
    readClaudeAccount: options.readClaudeAccount ?? (async () => ({ kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId: "claude-id" })),
    readClaudeCredential: options.readClaudeCredential ?? (async () => undefined),
    now: options.now ?? Date.now,
    setTimeout: options.setTimeout ?? setTimeout,
    clearTimeout: options.clearTimeout ?? clearTimeout,
    random: options.random,
  } : undefined);
  handlers.get("session_start")?.({}, ctx);
  return {
    dir, auth, ctx, providers, notifications, statuses, switched, sent, handlers, commandName, rendered,
    run: async (...next: (PickerChoice | undefined)[]) => { choices = next; await command("", ctx); },
    busy: () => { idle = false; },
    idle: () => { idle = true; },
    getEditor: () => editor,
    setEditor: (value: string) => { editor = value; },
  };
}

test("command switches only on explicit choice and preserves model ID", async t => {
  const h = harness(t);
  assert.equal(h.commandName, "accounts");
  await h.handlers.get("session_start")?.({}, h.ctx);
  assert.equal(h.switched.length, 0);
  assert.equal(h.providers.length, 1);
  await h.run();
  assert.equal(h.switched.length, 0);
  await h.run(providerFor(2));
  assert.deepEqual(h.switched.map(model => [model.provider, model.id]), [[providerFor(2), "gpt-test"]]);
  assert.match(h.statuses.at(-1)!, /●2/);
  assert.ok(!h.statuses.at(-1)!.includes("@"));
  await h.run(providerFor(2));
  assert.equal(h.switched.length, 1);
});

test("cross-provider switching uses branch history or a picked model", async t => {
  const fromHistory = harness(t, { claude: true, branch: [{ type: "model_change", provider: CLAUDE, modelId: "claude-test" }] });
  await fromHistory.run(CLAUDE);
  assert.deepEqual(fromHistory.switched.at(-1), { provider: CLAUDE, id: "claude-test" });

  const picked = harness(t, { claude: true });
  await picked.run(CLAUDE, { provider: CLAUDE, model: "claude-test" });
  assert.deepEqual(picked.switched.at(-1), { provider: CLAUDE, id: "claude-test" });
  picked.ctx.model = { provider: CLAUDE, id: "claude-test" } as Model<any>;
  await picked.run(providerFor(1), { provider: providerFor(1), model: "gpt-test" });
  assert.deepEqual(picked.switched.at(-1), { provider: providerFor(1), id: "gpt-test" });

  const scoped = harness(t, {
    claude: true, claudeModels: ["claude-old", "claude-test"],
    branch: [{ type: "model_change", provider: CLAUDE, modelId: "claude-old" }],
  });
  scoped.ctx.scopedModels = [{ model: { provider: CLAUDE, id: "claude-test" } as Model<any> }];
  await scoped.run(CLAUDE, { provider: CLAUDE, model: "claude-test" });
  assert.deepEqual(scoped.switched.at(-1), { provider: CLAUDE, id: "claude-test" });
});

test("Codex switch stops when a response starts during account revalidation", async t => {
  let reads = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = harness(t, {
    claude: true,
    readClaudeAccount: async () => {
      if (++reads === 3) await blocked;
      return { kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId: "claude-id" };
    },
  });
  const running = h.run(providerFor(2));
  while (reads < 3) await new Promise(resolve => setImmediate(resolve));
  h.busy();
  release();
  await running;
  assert.equal(h.switched.length, 0);
  assert.match(h.notifications.at(-1)!, /response started/);
});

test("history-resolved switch stops when a response starts during account revalidation", async t => {
  let reads = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = harness(t, {
    claude: true,
    branch: [{ type: "model_change", provider: CLAUDE, modelId: "claude-test" }],
    readClaudeAccount: async () => {
      if (++reads === 3) await blocked;
      return { kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId: "claude-id" };
    },
  });
  const running = h.run(CLAUDE);
  while (reads < 3) await new Promise(resolve => setImmediate(resolve));
  h.busy();
  release();
  await running;
  assert.equal(h.switched.length, 0);
  assert.match(h.notifications.at(-1)!, /response started/);
});

test("default write stops when a response starts during account revalidation", async t => {
  let reads = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const h = harness(t, {
    claude: true,
    readClaudeAccount: async () => {
      if (++reads === 3) await blocked;
      return { kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId: "claude-id" };
    },
  });
  const path = join(h.dir, "settings.json");
  writeFileSync(path, JSON.stringify({ theme: "test-theme" }));
  const running = h.run({ defaultProvider: providerFor(2) });
  while (reads < 3) await new Promise(resolve => setImmediate(resolve));
  h.busy();
  release();
  await running;
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { theme: "test-theme" });
  assert.match(h.notifications.at(-1)!, /response started/);
});

test("model picker revalidates idle state and model scope before switching", async t => {
  const busy = harness(t, { claude: true, onCustom: (index, _ctx, setIdle) => { if (index === 1) setIdle(false); } });
  await busy.run(CLAUDE, { provider: CLAUDE, model: "claude-test" });
  assert.equal(busy.switched.length, 0);
  assert.match(busy.notifications.at(-1)!, /model picker/);

  const scoped = harness(t, { claude: true, onCustom: (index, ctx) => {
    if (index === 1) ctx.scopedModels = [{ model: { provider: providerFor(1), id: "gpt-test" } as Model<any> }];
  } });
  await scoped.run(CLAUDE, { provider: CLAUDE, model: "claude-test" });
  assert.equal(scoped.switched.length, 0);
  assert.match(scoped.notifications.at(-1)!, /scope/);
});

test("model picker revalidates account identity before switching", async t => {
  let accountId = "claude-id";
  const h = harness(t, {
    claude: true,
    readClaudeAccount: async () => ({ kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId }),
    onCustom: index => { if (index === 1) accountId = "replacement"; },
  });
  await h.run(CLAUDE, { provider: CLAUDE, model: "claude-test" });
  assert.equal(h.switched.length, 0);
  assert.match(h.notifications.at(-1)!, /Account changed while the model picker/);
});

test("cross-provider default resolves a model without switching", async t => {
  const h = harness(t, { claude: true });
  await h.run({ defaultProvider: CLAUDE }, { defaultProvider: CLAUDE, model: "claude-test" });
  const { readFileSync } = await import("node:fs");
  const saved = JSON.parse(readFileSync(join(h.dir, "settings.json"), "utf8"));
  assert.equal(saved.defaultProvider, CLAUDE);
  assert.equal(saved.defaultModel, "claude-test");
  assert.equal(h.switched.length, 0);
});

test("making an account default persists Pi defaults without switching this session", async t => {
  const h = harness(t);
  const path = join(h.dir, "settings.json");
  writeFileSync(path, JSON.stringify({ theme: "test-theme", packages: ["test-package"] }));
  await h.run({ defaultProvider: providerFor(2) });
  const { readFileSync } = await import("node:fs");
  const beforeSwitch = readFileSync(path, "utf8");
  const saved = JSON.parse(beforeSwitch);
  assert.equal(saved.defaultProvider, providerFor(2));
  assert.equal(saved.defaultModel, "gpt-test");
  assert.equal(saved.theme, "test-theme");
  assert.deepEqual(saved.packages, ["test-package"]);
  assert.equal(h.ctx.model?.provider, providerFor(1));
  assert.equal(h.switched.length, 0);
  await h.run(providerFor(2));
  assert.equal(readFileSync(path, "utf8"), beforeSwitch);
});

test("invalid settings are preserved and default selection does not claim success", async t => {
  const h = harness(t);
  const path = join(h.dir, "settings.json");
  writeFileSync(path, "{invalid");
  await h.run({ defaultProvider: providerFor(2) });
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(path, "utf8"), "{invalid");
  assert.match(h.notifications.at(-1)!, /Could not save/);
  assert.equal(h.switched.length, 0);
});

test("busy and scoped sessions cannot switch through the picker", async t => {
  const h = harness(t);
  h.ctx.scopedModels = [{ model: h.ctx.model! }] as ExtensionCommandContext["scopedModels"];
  await h.run(providerFor(2));
  assert.equal(h.switched.length, 0);
  assert.match(h.notifications.at(-1)!, /scope/);
  h.busy();
  await h.run(providerFor(2));
  assert.equal(h.switched.length, 0);
  assert.match(h.notifications.at(-1)!, /finish/);
});

test("add reuses an unsigned provider and never writes auth or replaces a draft", async t => {
  const h = harness(t);
  await h.run(ADD_ACCOUNT);
  assert.equal(h.getEditor(), "/login openai-codex-account-3");
  assert.equal(h.providers.length, 2);
  h.setEditor("my draft");
  await h.run(ADD_ACCOUNT);
  assert.equal(h.getEditor(), "my draft");
  assert.equal(h.providers.length, 2);
  const { readFileSync } = await import("node:fs");
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "auth.json"), "utf8")), h.auth);
});

test("Codex sign out prepares native Pi logout without changing credentials or defaults", async t => {
  const h = harness(t);
  const { readFileSync } = await import("node:fs");
  const settingsPath = join(h.dir, "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ defaultProvider: providerFor(2), defaultModel: "gpt-test" }));
  h.ctx.model = undefined;

  await h.run({ logoutProvider: providerFor(1) });
  assert.equal(h.getEditor(), "/logout");
  assert.match(h.notifications.at(-1)!, /Press Enter, then choose OpenAI Codex\./);
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "auth.json"), "utf8")), h.auth);
  assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), { defaultProvider: providerFor(2), defaultModel: "gpt-test" });

  h.setEditor("");
  await h.run({ logoutProvider: providerFor(2) });
  assert.equal(h.getEditor(), "/logout");
  assert.match(h.notifications.at(-1)!, /OpenAI Codex · Account 2/);
});

test("sign out preserves drafts, gives Claude terminal-only instructions, and obeys the busy guard", async t => {
  const codex = harness(t);
  codex.setEditor("keep this draft");
  await codex.run({ logoutProvider: providerFor(2) });
  assert.equal(codex.getEditor(), "keep this draft");
  assert.match(codex.notifications.at(-1)!, /Run \/logout manually.*OpenAI Codex · Account 2/);

  const claude = harness(t, { claude: true });
  claude.setEditor("keep Claude draft");
  await claude.run({ logoutProvider: CLAUDE });
  assert.equal(claude.getEditor(), "keep Claude draft");
  assert.equal(claude.notifications.at(-1), "Run `claude auth logout` in a terminal to sign out of Claude Code.");

  const busy = harness(t, { onCustom: (_index, _ctx, setIdle) => setIdle(false) });
  await busy.run({ logoutProvider: providerFor(1) });
  assert.equal(busy.getEditor(), "");
  assert.match(busy.notifications.at(-1)!, /response started/);
});

test("non-Codex models and non-TUI clients are not silently retargeted", async t => {
  const h = harness(t);
  h.ctx.model = { ...h.ctx.model!, provider: "anthropic" };
  await h.run(providerFor(2));
  assert.equal(h.switched.length, 0);
  h.ctx.mode = "rpc";
  await h.run(providerFor(2));
  assert.match(h.notifications.at(-1)!, /terminal UI/);
});

test("corrupt auth reports the problem without exposing credential fragments", async t => {
  const h = harness(t);
  writeFileSync(join(h.dir, "auth.json"), '{"access":"secret-token",broken');
  await h.run(providerFor(2));
  assert.match(h.notifications.at(-1)!, /invalid JSON/);
  assert.ok(!h.notifications.at(-1)!.includes("secret-token"));
  assert.equal(h.switched.length, 0);
});

test("Claude account appears only when bridge models and credentials are both available", async t => {
  const missingCredential = harness(t, { claude: true, readClaudeAccount: async () => undefined });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!missingCredential.statuses.at(-1)?.includes("Claude"));

  const noBridge = harness(t);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!noBridge.statuses.at(-1)?.includes("Claude"));

  const found = harness(t, { claude: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.match(found.statuses.at(-1)!, /Claude/);
});

test("Claude account uses pi-claude-bridge when pi-claude-code is absent, and the active Claude provider when both exist", async t => {
  const bridge = harness(t, { claude: true, claudeProviders: ["claude-bridge"], branch: [{ type: "model_change", provider: "claude-bridge", modelId: "claude-test" }] });
  await bridge.run("claude-bridge");
  assert.deepEqual(bridge.switched.at(-1), { provider: "claude-bridge", id: "claude-test" });

  const both = harness(t, { claude: true, claudeProviders: ["claude-bridge", CLAUDE], branch: [{ type: "model_change", provider: CLAUDE, modelId: "claude-test" }] });
  await both.run(CLAUDE);
  assert.deepEqual(both.switched.at(-1), { provider: CLAUDE, id: "claude-test" });
  both.ctx.model = { provider: "claude-bridge", id: "claude-test" } as Model<any>;
  await both.run({ defaultProvider: "claude-bridge" }, { defaultProvider: "claude-bridge", model: "claude-test" });
  assert.match(both.notifications.at(-1)!, /Claude is now the default/);
});

test("Claude discovery failure keeps Codex accounts and reports the isolated error", async t => {
  const h = harness(t, { claude: true, readClaudeAccount: async () => { throw new Error("credential file unreadable"); } });
  await new Promise(resolve => setImmediate(resolve));
  const status = h.statuses.at(-1)!;
  assert.match(status, /Codex/);
  assert.match(status, /●1/);
  assert.match(status, /Claude unavailable/);
  assert.ok(!status.includes("auth.json"));
});

test("Claude response refresh is deferred, coalesced, and cleared on shutdown", async t => {
  let now = 1000;
  let credentialReads = 0;
  const scheduled: { callback: () => void; delay: number; cleared: boolean }[] = [];
  const fakeSetTimeout = ((callback: () => void, delay?: number) => {
    const item = { callback, delay: delay ?? 0, cleared: false };
    scheduled.push(item);
    return { unref() {} } as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
    const index = scheduled.findIndex(item => (item as any).handle === handle);
    if (index >= 0) scheduled[index].cleared = true;
  }) as typeof clearTimeout;
  // Associate handles after creation without relying on Node timer internals.
  const handles: ReturnType<typeof setTimeout>[] = [];
  const trackedSetTimeout = ((callback: () => void, delay?: number) => {
    const handle = fakeSetTimeout(callback, delay);
    handles.push(handle);
    (scheduled.at(-1) as any).handle = handle;
    return handle;
  }) as typeof setTimeout;
  const h = harness(t, {
    claude: true, now: () => now, setTimeout: trackedSetTimeout, clearTimeout: fakeClearTimeout,
    readClaudeCredential: async () => { credentialReads++; return undefined; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(credentialReads, 1);
  h.ctx.model = { provider: CLAUDE, id: "claude-test" } as Model<any>;
  h.handlers.get("after_provider_response")?.({}, h.ctx);
  h.handlers.get("after_provider_response")?.({}, h.ctx);
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].delay, 60000);
  now = 61000;
  scheduled[0].callback();
  // The refresh reads the shared ledger file before the credential, so it finishes after file I/O, not one tick.
  for (let i = 0; i < 200 && credentialReads < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(credentialReads, 2);
  h.handlers.get("after_provider_response")?.({}, h.ctx);
  assert.equal(scheduled.length, 2);
  h.handlers.get("session_shutdown")?.({}, h.ctx);
  assert.equal(scheduled[1].cleared, true);
});

test("late and overlapping discovery cannot overwrite newer lifecycle state", async t => {
  const resolvers: ((account: any) => void)[] = [];
  const h = harness(t, { claude: true, readClaudeAccount: () => new Promise(resolve => { resolvers.push(resolve); }) });
  h.handlers.get("model_select")?.({}, h.ctx);
  h.handlers.get("model_select")?.({}, h.ctx);
  assert.equal(resolvers.length, 3);
  resolvers[2]({ kind: "claude", slot: 1, provider: CLAUDE, label: "Claude", accountId: "current" });
  await new Promise(resolve => setImmediate(resolve));
  const current = h.statuses.at(-1);
  assert.match(current!, /Claude/);
  resolvers[1](undefined);
  resolvers[0](undefined);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.statuses.at(-1), current);
  h.handlers.get("model_select")?.({}, h.ctx);
  assert.equal(resolvers.length, 4);
  h.handlers.get("session_shutdown")?.({}, h.ctx);
  const stoppedAt = h.statuses.length;
  resolvers[3]({ kind: "claude", slot: 1, provider: CLAUDE, label: "Late", accountId: "late" });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.statuses.length, stoppedAt);
  assert.equal(h.statuses.at(-1), undefined);
});

test("background readings update bars, stay visible off Codex, and clean up on shutdown", async t => {
  const listeners = process.stdout.listenerCount("resize");
  const h = harness(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 20, reset_after_seconds: 3600 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 40, reset_after_seconds: 86400 },
    } });
  });
  h.ctx.modelRegistry.getProviderAuth = async provider => ({ auth: { apiKey: `x.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: provider === providerFor(1) ? "1" : "2" },
  })).toString("base64url")}.x` } });
  await h.handlers.get("session_start")?.({}, h.ctx);
  // Each load first reads the shared ledger file, so fetches start after file I/O, not one tick.
  for (let i = 0; i < 200 && calls < 2; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(calls, 2);
  assert.match(h.statuses.at(-1)!, /●1 ▰▰▰▰▱ 1h ▰▰▰▱▱ 1d/);
  process.stdout.emit("resize");
  assert.equal(calls, 2);
  h.ctx.model = { ...h.ctx.model!, provider: "anthropic" };
  await h.handlers.get("model_select")?.({}, h.ctx);
  assert.match(h.statuses.at(-1)!, /Codex 1/);
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  assert.equal(process.stdout.listenerCount("resize"), listeners);

  h.ctx.mode = "rpc";
  h.ctx.model = { ...h.ctx.model!, provider: providerFor(1) };
  await h.handlers.get("session_start")?.({}, h.ctx);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.equal(process.stdout.listenerCount("resize"), listeners);
});


test("TUI publishes retained quota errors and account removal; headless publishes nothing", async t => {
  let now = Date.now();
  const h = harness(t, { hub: true, claude: true, now: () => now, readClaudeCredential: async () => ({ accessToken: "private", subscriptionType: "max" }) });
  const original = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600000).toISOString() } }));
  t.after(() => { globalThis.fetch = original; });
  await h.handlers.get("model_select")?.({}, h.ctx);
  await new Promise(resolve => setTimeout(resolve, 1150));
  const path = join(h.dir, "hub/usage/pi-accounts-limits.json");
  const first = JSON.parse(readFileSync(path, "utf8"));
  const claude = first.accounts.find((a: any) => a.id === "claude");
  assert.equal(claude.label, "Claude 1");
  assert.equal(claude.windows[0].remainingPercent, 80);
  assert.ok(claude.fetchedAt);
  assert.doesNotMatch(JSON.stringify(first), /@|private|accountId/);
  globalThis.fetch = async () => new Response("", { status: 401 });
  now += 60001;
  h.ctx.model = { provider: CLAUDE, id: "claude-test" } as Model<any>;
  await h.handlers.get("after_provider_response")?.({}, h.ctx);
  await new Promise(resolve => setTimeout(resolve, 1150));
  const failed = JSON.parse(readFileSync(path, "utf8")).accounts.find((a: any) => a.id === "claude");
  assert.equal(failed.fetchedAt, claude.fetchedAt);
  assert.equal(failed.checkedAt, now);
  assert.deepEqual(failed.windows, claude.windows);
  assert.match(failed.error, /Claude login expired/);
  writeFileSync(join(h.dir, "auth.json"), "{}");
  h.ctx.modelRegistry.getAvailable = () => [];
  await h.handlers.get("model_select")?.({}, h.ctx);
  await new Promise(resolve => setTimeout(resolve, 1150));
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).accounts, []);
  h.handlers.get("session_shutdown")?.({}, h.ctx);
  const headless = harness(t, { hub: true, headless: true });
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(existsSync(join(headless.dir, "hub/usage")), false);
});


test("history startup and agent-end timers coalesce and shutdown clears all timers", async t => {
  const pending = new Map<any, { callback: () => void; delay: number }>();
  let unrefs = 0;
  const h = harness(t, { hub: true, claude: true,
    setTimeout: ((callback: () => void, delay: number) => { const timer = { unref: () => { unrefs++; } }; pending.set(timer, { callback, delay }); return timer; }) as any,
    clearTimeout: ((timer: any) => { pending.delete(timer); }) as any,
  });
  mkdirSync(join(h.dir, "sessions/--test--"), { recursive: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal([...pending.values()].filter(x => x.delay === 10000).length, 1);
  h.handlers.get("agent_end")?.({}, h.ctx); h.handlers.get("agent_end")?.({}, h.ctx);
  assert.equal([...pending.values()].filter(x => x.delay === 60000).length, 1);
  const startup = [...pending.entries()].find(([, x]) => x.delay === 10000)!;
  pending.delete(startup[0]); startup[1].callback();
  const path = join(h.dir, "hub/usage/pi-accounts-history.json");
  for (let i = 0; i < 100 && !existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(JSON.parse(readFileSync(path, "utf8")).history.source, `pi-sessions:${h.dir.replace(/^\/var\//, "/private/var/")}/sessions`);
  assert.ok(unrefs >= 3);
  h.handlers.get("session_shutdown")?.({}, h.ctx);
  assert.equal(pending.size, 0);
});

type Timer = { callback: () => void; delay: number; cleared: boolean };
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

// Codex account 1 is active; quota reports an exhausted 5h window resetting in one hour unless `remaining` changes.
async function resumeHarness(t: TestContext, options: { on?: boolean; remaining?: () => number; response?: () => unknown; mode?: "tui" | "rpc" } = {}) {
  // Quota parsing stamps resets with the real clock, so the fake clock starts there.
  let now = Date.now();
  const timers: Timer[] = [];
  const fakeSetTimeout = ((callback: () => void, delay?: number) => {
    const timer: Timer = { callback, delay: delay ?? 0, cleared: false };
    timers.push(timer);
    return { unref() {}, timer } as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  const fakeClearTimeout = ((handle: any) => { if (handle?.timer) handle.timer.cleared = true; }) as typeof clearTimeout;
  const h = harness(t, { now: () => now, setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout, random: () => 0.5, headless: options.mode === "rpc" });
  let fetches = 0;
  let fetchedAt = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetches++;
    fetchedAt = Date.now();
    if (options.response) return Response.json(options.response());
    return Response.json({ rate_limit: {
      primary_window: { limit_window_seconds: 18000, used_percent: 100 - (options.remaining?.() ?? 0), reset_after_seconds: 3600 },
      secondary_window: { limit_window_seconds: 604800, used_percent: 40, reset_after_seconds: 86400 },
    } });
  });
  h.ctx.modelRegistry.getProviderAuth = async provider => ({ auth: { apiKey: `x.${Buffer.from(JSON.stringify({
    "https://api.openai.com/auth": { chatgpt_account_id: provider === providerFor(1) ? "1" : "2" },
  })).toString("base64url")}.x` } });
  if (options.on) {
    mkdirSync(join(h.dir, "pi-accounts"));
    writeFileSync(join(h.dir, "pi-accounts/config.json"), JSON.stringify({ autoResume: true }));
  }
  await h.handlers.get("session_start")?.({}, h.ctx);
  await settle();
  await h.handlers.get("agent_start")?.({}, h.ctx);
  const fail = async () => {
    await h.handlers.get("agent_start")?.({}, h.ctx);
    now += 1000;
    await h.handlers.get("agent_before_settle")?.({ type: "agent_before_settle", outcome: "error", entries: [], continue: false }, h.ctx);
    now += 1000;
    await h.handlers.get("agent_settled")?.({ type: "agent_settled" }, h.ctx);
    await settle();
  };
  const succeed = async () => {
    assert.equal(await h.handlers.get("agent_before_settle")?.({ type: "agent_before_settle", outcome: "completed", entries: [], continue: false }, h.ctx), undefined);
    await h.handlers.get("agent_settled")?.({ type: "agent_settled" }, h.ctx);
  };
  const armed = () => timers.filter(timer => !timer.cleared);
  const fire = async () => { const timer = armed().at(-1)!; timer.cleared = true; now += timer.delay; timer.callback(); await settle(); };
  return { ...h, timers, armed, fail, succeed, fire, fetches: () => fetches, fetchedAt: () => fetchedAt, setNow: (value: number) => { now = value; }, now: () => now };
}

test("auto-resume is off by default: a usage-limit error arms nothing", async t => {
  const h = await resumeHarness(t);
  await h.fail();
  assert.equal(h.armed().length, 0);
  assert.equal(h.sent.length, 0);
  assert.ok(!h.notifications.some(text => /Auto-resume/.test(text)));
});

test("an exhausted window arms one resume after the reset, shows it, and sends the continue message once", async t => {
  const h = await resumeHarness(t, { on: true });
  const fetchesBefore = h.fetches();
  await h.fail();
  assert.equal(h.fetches(), fetchesBefore + 1, "a reading taken after the failure is requested");
  assert.equal(h.armed().length, 1);
  // Reset one hour after the real-clock reading, plus a 60 s buffer and half of the 60 s jitter.
  const reset = h.fetchedAt() + 3600000;
  assert.ok(Math.abs(h.now() + h.armed()[0].delay - (reset + 60000 + 30000)) < 1000);
  assert.match(h.notifications.at(-1)!, /^Usage limit reached\. Auto-resume at \d\d:\d\d \(in 1h 2m\)\.$/);
  assert.match(h.statuses.at(-1)!, /│  ↻ \d\d:\d\d$/);
  await h.fire();
  assert.deepEqual(h.sent, ["Continue where you left off. The usage limit has reset."]);
  assert.doesNotMatch(h.statuses.at(-1)!, /↻ \d/);
  assert.equal(h.switched.length, 0, "auto-resume never switches account or model");
});

test("a credit reset beyond the longest Node timer is waited for in steps", async t => {
  const day = 86400000;
  const h = await resumeHarness(t, { on: true, response: () => ({ rate_limit: null,
    spend_control: { individual_limit: { remaining_percent: 0, reset_after_seconds: 30 * 86400 } } }) });
  await h.fail();
  assert.equal(h.armed()[0].delay, 2 ** 31 - 1);
  const start = h.now();
  await h.fire();
  assert.equal(h.sent.length, 0);
  assert.equal(h.armed().length, 1);
  assert.match(h.statuses.at(-1)!, /↻ /);
  await h.fire();
  assert.ok(Math.abs(h.now() - start - 30 * day - 90000) < 5000);
  assert.equal(h.sent.length, 1);

  await h.fail();
  await h.fire();
  await h.handlers.get("model_select")?.({}, h.ctx);
  assert.equal(h.armed().length, 0, "a later step is cancelled too");
});

test("errors without an exhausted window, aborted runs, completed runs and headless sessions never arm", async t => {
  const left = await resumeHarness(t, { on: true, remaining: () => 30 });
  await left.fail();
  assert.equal(left.armed().length, 0);

  const h = await resumeHarness(t, { on: true });
  await h.succeed();
  // Abort can occur after our boundary handler ran, for example while a later extension awaits.
  await h.handlers.get("agent_before_settle")?.({ outcome: "error" }, h.ctx);
  await h.handlers.get("agent_settled")?.({ type: "agent_settled", aborted: true }, h.ctx);
  await settle();
  assert.equal(h.armed().length, 0);

  const rpc = await resumeHarness(t, { on: true, mode: "rpc" });
  await rpc.fail();
  assert.equal(rpc.armed().length, 0);
});

test("user input, model changes, shutdown and turning auto-resume off cancel a pending resume", async t => {
  const h = await resumeHarness(t, { on: true });
  await h.fail();
  await h.handlers.get("input")?.({ type: "input", text: "hi", source: "extension" }, h.ctx);
  assert.equal(h.armed().length, 1, "the extension's own message does not cancel");
  await h.handlers.get("input")?.({ type: "input", text: "hi", source: "interactive" }, h.ctx);
  assert.equal(h.armed().length, 0);
  assert.doesNotMatch(h.statuses.at(-1)!, /↻ \d/);

  await h.fail();
  await h.handlers.get("model_select")?.({}, h.ctx);
  assert.equal(h.armed().length, 0);

  await h.fail();
  await h.handlers.get("session_shutdown")?.({}, h.ctx);
  assert.equal(h.armed().length, 0);
  await h.handlers.get("session_start")?.({}, h.ctx);
  await settle();

  await h.fail();
  const timer = h.armed()[0];
  timer.cleared = true;
  writeFileSync(join(h.dir, "pi-accounts/config.json"), JSON.stringify({ autoResume: false }));
  timer.callback();
  await settle();
  assert.equal(h.sent.length, 0, "turning auto-resume off before the reset sends nothing");
});

test("a cancel during detection cannot re-arm, and a busy session or changed login at fire time sends nothing", async t => {
  const h = await resumeHarness(t, { on: true });
  await h.handlers.get("agent_before_settle")?.({ type: "agent_before_settle", outcome: "error", entries: [], continue: false }, h.ctx);
  const settling = h.handlers.get("agent_settled")?.({ type: "agent_settled" }, h.ctx);
  h.handlers.get("model_select")?.({}, h.ctx);
  await settling;
  await settle();
  assert.equal(h.armed().length, 0);

  await h.fail();
  h.busy();
  await h.fire();
  assert.equal(h.sent.length, 0);
  h.idle();

  await h.fail();
  const auth = JSON.parse(readFileSync(join(h.dir, "auth.json"), "utf8"));
  auth[providerFor(1)].accountId = "replaced";
  writeFileSync(join(h.dir, "auth.json"), JSON.stringify(auth));
  await h.fire();
  assert.equal(h.sent.length, 0, "a different login in the same slot is not resumed");
});

test("an account switch while a request is running cannot assign its error to the new account", async t => {
  const h = await resumeHarness(t, { on: true });
  await h.handlers.get("agent_start")?.({}, h.ctx);
  h.ctx.model = { ...h.ctx.model!, provider: providerFor(2) };
  await h.handlers.get("model_select")?.({}, h.ctx);
  await h.handlers.get("agent_before_settle")?.({ outcome: "error" }, h.ctx);
  await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
  assert.equal(h.armed().length, 0);
  assert.equal(h.sent.length, 0);
  // A later request really made on account 2 may resume that account.
  await h.fail();
  assert.equal(h.armed().length, 1);
});

test("cancellation between the boundary and settlement cannot resume a newly selected account", async t => {
  const h = await resumeHarness(t, { on: true });
  for (const source of ["model", "input", "start"]) {
    await h.handlers.get("agent_before_settle")?.({ outcome: "error" }, h.ctx);
    if (source === "model") {
      h.ctx.model = { ...h.ctx.model!, provider: providerFor(2) };
      await h.handlers.get("model_select")?.({}, h.ctx);
    } else if (source === "input") {
      await h.handlers.get("input")?.({ source: "interactive", text: "stop" }, h.ctx);
    } else {
      await h.handlers.get("agent_start")?.({}, h.ctx);
    }
    await h.handlers.get("agent_settled")?.({ aborted: false }, h.ctx);
    assert.equal(h.armed().length, 0);
  }
});

test("a reading cached before the failure that shows quota left does not hide the exhausted limit", async t => {
  let remaining = 30;
  const h = await resumeHarness(t, { on: true, remaining: () => remaining });
  assert.match(h.statuses.at(-1)!, /●1~? ▰▰▱▱▱/);
  remaining = 0;
  await h.fail();
  assert.equal(h.armed().length, 1);
});

test("three consecutive resumes that fail again stop with a notice; a successful run resets the count", async t => {
  const h = await resumeHarness(t, { on: true });
  for (let i = 0; i < 3; i++) { await h.fail(); await h.fire(); }
  assert.equal(h.sent.length, 3);
  await h.fail();
  assert.equal(h.armed().length, 0);
  assert.equal(h.notifications.at(-1), "Auto-resume stopped after 3 attempts.");
  await h.fail();
  assert.equal(h.notifications.filter(text => /stopped after/.test(text)).length, 1);
  await h.succeed();
  await h.fail();
  assert.equal(h.armed().length, 1);
});

test("a in /accounts saves the global auto-resume switch and reopens the picker with the new state", async t => {
  const h = harness(t);
  await h.run({ toggleAutoResume: true }, { toggleAutoResume: true }, undefined);
  assert.match(h.rendered[0], /Auto-resume: off/);
  assert.match(h.rendered[1], /Auto-resume: on/);
  assert.match(h.rendered[2], /Auto-resume: off/);
  assert.deepEqual(h.notifications.slice(-2), ["Auto-resume on for all sessions.", "Auto-resume off for all sessions."]);
  assert.deepEqual(JSON.parse(readFileSync(join(h.dir, "pi-accounts/config.json"), "utf8")), { autoResume: false });
  assert.equal(h.switched.length, 0);
});

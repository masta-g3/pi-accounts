import { join } from "node:path";
import { existsSync } from "node:fs";
import type { Provider } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, SettingsManager, type ExtensionAPI, type ExtensionContext, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { NATIVE, activeProviderFor, duration, lastModel, providerFor, readAccounts, resetAt, slotFor, switchTarget, type Account } from "./accounts.ts";
import { CLAUDE_PROVIDERS, isClaude, readClaudeAccount, readClaudeCredential } from "./claude.ts";
import { accountProvider } from "./provider.ts";
import { ADD_ACCOUNT, createModelPicker, createPicker, type PickerChoice } from "./picker.ts";
import { fetchClaudeUsage, fetchCodexUsage } from "./quota.ts";
import { UsageMonitor } from "./monitor.ts";
import { quotaStatus } from "./status.ts";
import { hubDirectory, ledgerQuota, publishLimits, readLedger } from "./snapshot.ts";
import { indexHistory, sessionRoot } from "./history.ts";
import { MAX_TIMEOUT_MS, RESUME_MAX_ATTEMPTS, RESUME_MESSAGE, readAutoResume, resumeAt, writeAutoResume } from "./resume.ts";

const kindOf = (provider: string | undefined) => isClaude(provider) ? "claude" : slotFor(provider ?? "") ? "codex" : undefined;

export type AccountsDependencies = {
  readClaudeAccount: typeof readClaudeAccount;
  readClaudeCredential: typeof readClaudeCredential;
  now: () => number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  random?: () => number;
};

export default function accountsExtension(pi: ExtensionAPI, dependencies: AccountsDependencies = {
  readClaudeAccount, readClaudeCredential, now: Date.now, setTimeout, clearTimeout,
}): void {
  // Pi's extension loader resolves providers/all but not the individual provider modules.
  const native = builtinProviders().find(provider => provider.id === NATIVE) as Provider<"openai-codex-responses"> | undefined;
  if (!native) throw new Error("This Pi version has no built-in openai-codex provider.");
  const registered = new Set<string>();
  const codexAccounts = () => readAccounts(join(getAgentDir(), "auth.json"));
  const register = (slot: number) => {
    const provider = providerFor(slot);
    if (provider === NATIVE || registered.has(provider)) return;
    pi.registerProvider(accountProvider(native, provider, `OpenAI Codex · Account ${slot}`));
    registered.add(provider);
  };
  const syncCodex = () => { const found = codexAccounts(); found.forEach(account => register(account.slot)); return found; };
  const discover = async (ctx: ExtensionContext): Promise<{ accounts: Account[]; claudeError: boolean }> => {
    const accounts = syncCodex();
    const available = new Set(ctx.modelRegistry.getAvailable().map(model => model.provider));
    const provider = isClaude(ctx.model?.provider) && available.has(ctx.model!.provider) ? ctx.model!.provider
      : CLAUDE_PROVIDERS.find(id => available.has(id));
    if (!provider) return { accounts, claudeError: false };
    try {
      const claude = await dependencies.readClaudeAccount();
      if (claude) accounts.push({ ...claude, provider });
      return { accounts, claudeError: false };
    } catch {
      return { accounts, claudeError: true };
    }
  };
  let visibleAccounts: Account[] = [];
  let sessionContext: ExtensionContext | undefined;
  let monitor: UsageMonitor | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let deferredClaude: ReturnType<typeof setTimeout> | undefined;
  let limitsTimer: ReturnType<typeof setTimeout> | undefined;
  let historyStart: ReturnType<typeof setTimeout> | undefined;
  let historyAfterEnd: ReturnType<typeof setTimeout> | undefined;
  let historyInterval: ReturnType<typeof setInterval> | undefined;
  let historyRunning = false;
  const publishHistory = async () => {
    const ctx = sessionContext;
    if (!ctx || ctx.mode !== "tui" || historyRunning || !existsSync(hubDirectory(getAgentDir()))) return;
    historyRunning = true;
    try {
      await indexHistory({ root: sessionRoot(ctx.sessionManager.getSessionDir(), getAgentDir()), agentDir: getAgentDir(),
        hubDir: hubDirectory(getAgentDir()), models: ctx.modelRegistry.getAll(), now: dependencies.now() });
    } catch {
      if (ctx === sessionContext) ctx.ui.notify("Could not publish Hub usage history.", "warning");
    } finally { historyRunning = false; }
  };
  const scheduleLimits = () => {
    if (sessionContext?.mode !== "tui" || !existsSync(hubDirectory(getAgentDir()))) return;
    if (limitsTimer) dependencies.clearTimeout(limitsTimer);
    limitsTimer = dependencies.setTimeout(() => {
      limitsTimer = undefined;
      void publishLimits(hubDirectory(getAgentDir()), visibleAccounts, account => monitor?.snapshot(account), dependencies.now())
        .catch(() => sessionContext?.ui.notify("Could not publish Hub quota snapshot.", "warning"));
    }, 1000);
    limitsTimer.unref();
  };
  // Auto-resume: a timer armed after a usage-limit error; every cancel bumps the generation so in-flight work cannot re-arm it.
  let run: { account?: Account; generation: number } | undefined;
  let settled: { outcome: string; at: number; account?: Account; generation: number } | undefined;
  let resume: { timer: ReturnType<typeof setTimeout>; at: number } | undefined;
  let resumeGeneration = 0;
  let resumeAttempts = 0;
  let capNotified = false;
  const cancelResume = () => {
    settled = undefined;
    resumeGeneration++;
    if (resume) dependencies.clearTimeout(resume.timer);
    const shown = resume !== undefined;
    resume = undefined;
    if (shown) status();
  };
  const sameAccount = (a: Account, b: Account | undefined) => b?.provider === a.provider && b.accountId === a.accountId && b.label === a.label;
  const fireResume = async (account: Account, generation: number) => {
    const valid = () => generation === resumeGeneration && sessionContext !== undefined;
    const on = await readAutoResume(getAgentDir());
    if (!valid()) return;
    const ctx = sessionContext!;
    const found = on && ctx.isIdle() ? (await discover(ctx)).accounts : [];
    if (!valid()) return;
    resume = undefined;
    status();
    if (!ctx.isIdle() || !sameAccount(account, found.find(item => item.provider === activeProviderFor(found, ctx.model?.provider)))) return;
    resumeAttempts++;
    pi.sendUserMessage(RESUME_MESSAGE);
  };
  const armResume = async (ctx: ExtensionContext, account: Account, notBefore: number, generation: number) => {
    if (!await readAutoResume(getAgentDir()) || generation !== resumeGeneration) return;
    if (resumeAttempts >= RESUME_MAX_ATTEMPTS) {
      if (!capNotified) ctx.ui.notify(`Auto-resume stopped after ${RESUME_MAX_ATTEMPTS} attempts.`, "warning");
      capNotified = true;
      return;
    }
    if (!monitor) return;
    const usage = await monitor.load(account, true, notBefore).catch(() => undefined);
    const now = dependencies.now();
    const at = resumeAt(usage, now, dependencies.random ?? Math.random);
    if (at === undefined || generation !== resumeGeneration || !ctx.isIdle()) return;
    cancelResume();
    const armed = resumeGeneration;
    const wait = (from: number) => {
      const timer = dependencies.setTimeout(() => {
        if (at - from > MAX_TIMEOUT_MS) return wait(dependencies.now());
        void fireResume(account, armed).catch(() => sessionContext?.ui.notify("Auto-resume could not continue the session. Check /accounts.", "error"));
      }, Math.min(at - from, MAX_TIMEOUT_MS));
      timer.unref();
      resume = { timer, at };
    };
    wait(now);
    status();
    ctx.ui.notify(`Usage limit reached. Auto-resume at ${resetAt(at, now)} (in ${duration(at - now)}).`, "info");
  };
  let lastClaudeCheck = 0;
  let tickGeneration = 0;
  let claudeDiscoveryError = false;
  const status = (ctx = sessionContext) => {
    if (!ctx || ctx.mode !== "tui") return;
    const width = process.stdout.columns ?? 80;
    const warning = claudeDiscoveryError ? ctx.ui.theme.fg("error", "Claude unavailable") : "";
    const extras = [...(resume ? [ctx.ui.theme.fg("accent", `↻ ${resetAt(resume.at, dependencies.now())}`)] : []), ...(warning ? [warning] : [])];
    const separator = ctx.ui.theme.fg("dim", "  │  ");
    const suffix = extras.map(text => separator + text).join("");
    const quota = quotaStatus(visibleAccounts, activeProviderFor(visibleAccounts, ctx.model?.provider), account => monitor?.snapshot(account),
      ctx.ui.theme, Math.max(0, width - visibleWidth(suffix)));
    const text = quota ? quota + suffix : extras.join(separator) || undefined;
    ctx.ui.setStatus("accounts", text ? truncateToWidth(text, width) : undefined);
  };
  const tick = async () => {
    const ctx = sessionContext;
    if (!ctx || ctx.mode !== "tui") return;
    const generation = ++tickGeneration;
    if (resume) {
      const armed = resumeGeneration;
      void readAutoResume(getAgentDir()).then(on => { if (!on && armed === resumeGeneration) cancelResume(); }, () => {});
    }
    let result: { accounts: Account[]; claudeError: boolean };
    try { result = await discover(ctx); }
    catch {
      if (generation !== tickGeneration || sessionContext !== ctx) return;
      visibleAccounts = [];
      monitor?.retain([]);
      scheduleLimits();
      ctx.ui.setStatus("accounts", "Accounts · quota unavailable · check auth.json");
      return;
    }
    if (generation !== tickGeneration || sessionContext !== ctx) return;
    visibleAccounts = result.accounts;
    claudeDiscoveryError = result.claudeError;
    monitor?.retain(visibleAccounts);
    status(ctx);
    scheduleLimits();
    for (const account of visibleAccounts) {
      if (account.kind === "claude") {
        const state = monitor?.snapshot(account);
        if (!state || dependencies.now() - state.checkedAt >= 5 * 60000 || state.usage?.windows.some(window => window.reset <= dependencies.now())) lastClaudeCheck = dependencies.now();
      }
      void monitor?.load(account).catch(() => {});
    }
  };
  const refreshClaude = () => {
    const account = visibleAccounts.find(item => item.kind === "claude");
    if (!account || !monitor) return;
    lastClaudeCheck = dependencies.now();
    void monitor.load(account, true).catch(() => {});
  };
  const resize = () => status();
  const stop = () => {
    if (timer) clearInterval(timer);
    if (deferredClaude) dependencies.clearTimeout(deferredClaude);
    if (limitsTimer) dependencies.clearTimeout(limitsTimer);
    if (historyStart) dependencies.clearTimeout(historyStart);
    if (historyAfterEnd) dependencies.clearTimeout(historyAfterEnd);
    if (historyInterval) clearInterval(historyInterval);
    historyStart = undefined; historyAfterEnd = undefined; historyInterval = undefined;
    cancelResume();
    run = undefined; settled = undefined; resumeAttempts = 0; capNotified = false;
    limitsTimer = undefined;
    timer = undefined; deferredClaude = undefined;
    tickGeneration++;
    claudeDiscoveryError = false;
    process.stdout.off("resize", resize);
    monitor?.stop(); monitor = undefined; sessionContext = undefined;
  };

  syncCodex();
  pi.on("session_start", (_event, ctx) => {
    stop();
    sessionContext = ctx;
    monitor = new UsageMonitor((account, signal) => account.kind === "claude"
      ? fetchClaudeUsage(dependencies.readClaudeCredential, signal)
      : fetchCodexUsage(account, async provider => (await ctx.modelRegistry.getProviderAuth(provider))?.auth.apiKey, signal), () => { status(); scheduleLimits(); }, dependencies.now,
      async account => ledgerQuota(await readLedger(hubDirectory(getAgentDir())), account));
    if (ctx.mode !== "tui") return;
    void tick();
    timer = setInterval(() => { void tick(); }, 30000); timer.unref();
    if (existsSync(hubDirectory(getAgentDir()))) {
      historyStart = dependencies.setTimeout(() => { historyStart = undefined; void publishHistory(); }, 10000);
      historyStart.unref();
      historyInterval = setInterval(() => { void publishHistory(); }, 300000); historyInterval.unref();
    }
    process.stdout.on("resize", resize);
  });
  pi.on("model_select", (_event, ctx) => { sessionContext = ctx; cancelResume(); void tick(); });
  pi.on("input", event => {
    if (event.source === "extension") return;
    cancelResume();
    resumeAttempts = 0; capNotified = false;
  });
  pi.on("agent_start", (_event, ctx) => {
    settled = undefined;
    run = { generation: resumeGeneration,
      account: visibleAccounts.find(item => item.provider === activeProviderFor(visibleAccounts, ctx.model?.provider)) };
  });
  pi.on("agent_before_settle", event => {
    settled = run && run.generation === resumeGeneration ? { ...run, outcome: event.outcome, at: dependencies.now() } : undefined;
  });
  pi.on("agent_settled", (event, ctx) => {
    const last = settled;
    settled = undefined;
    if (event.aborted) { cancelResume(); return; }
    if (ctx.mode !== "tui" || !last || last.generation !== resumeGeneration) return;
    if (last.outcome === "error") return last.account ? armResume(ctx, last.account, last.at, last.generation) : undefined;
    resumeAttempts = 0; capNotified = false;
  });
  pi.on("after_provider_response", (_event, ctx) => {
    if (!isClaude(ctx.model?.provider) || ctx.mode !== "tui") return;
    const wait = 60000 - (dependencies.now() - lastClaudeCheck);
    if (wait <= 0) {
      if (deferredClaude) dependencies.clearTimeout(deferredClaude);
      deferredClaude = undefined;
      refreshClaude();
    } else if (!deferredClaude) {
      deferredClaude = dependencies.setTimeout(() => { deferredClaude = undefined; refreshClaude(); }, wait);
      deferredClaude.unref();
    }
  });
  pi.on("agent_end", (_event, ctx) => {
    if (ctx.mode !== "tui" || !existsSync(hubDirectory(getAgentDir()))) return;
    if (historyAfterEnd) dependencies.clearTimeout(historyAfterEnd);
    historyAfterEnd = dependencies.setTimeout(() => { historyAfterEnd = undefined; void publishHistory(); }, 60000);
    historyAfterEnd.unref();
  });
  pi.on("session_shutdown", (_event, ctx) => { stop(); ctx.ui.setStatus("accounts", undefined); });

  const availableFor = (ctx: ExtensionCommandContext, provider: string) => ctx.modelRegistry.getAvailable().filter(model =>
    model.provider === provider && (!ctx.scopedModels.length || ctx.scopedModels.some(item => item.model.provider === provider && item.model.id === model.id)));
  const pickModel = async (ctx: ExtensionCommandContext, provider: string, makeDefault: boolean) => {
    const models = availableFor(ctx, provider);
    if (!models.length) throw new Error(`No ${isClaude(provider) ? "Claude" : "Codex"} models available. Check ${isClaude(provider) ? "pi-claude-code and " : ""}/scoped-models.`);
    return ctx.ui.custom<PickerChoice | undefined>((tui, theme, _keys, done) =>
      createModelPicker(provider, models, makeDefault, theme, () => tui.requestRender(), done));
  };

  pi.registerCommand("accounts", {
    description: "Choose an account, inspect quota, add Codex, or sign out",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") { ctx.ui.notify("/accounts requires Pi's terminal UI. Use /model and /login in other interactive clients.", "warning"); return; }
      if (!ctx.isIdle()) { ctx.ui.notify("Wait for the current response to finish before switching accounts.", "info"); return; }
      try {
        while (true) {
          const discovery = await discover(ctx);
          const found = discovery.accounts;
          visibleAccounts = found; claudeDiscoveryError = discovery.claudeError; monitor?.retain(found); status(ctx); scheduleLimits();
          const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: false });
          const autoResume = await readAutoResume(getAgentDir());
          let chosen = await ctx.ui.custom<PickerChoice | undefined>((tui, theme, _keys, done) =>
            createPicker(found, activeProviderFor(found, ctx.model?.provider), theme, () => tui.requestRender(), done,
              account => monitor!.load(account, true), settings.getGlobalSettings().defaultProvider, autoResume));
          if (!chosen) return;
          if (typeof chosen !== "string" && "toggleAutoResume" in chosen) {
            await writeAutoResume(getAgentDir(), !autoResume);
            if (autoResume) cancelResume();
            ctx.ui.notify(`Auto-resume ${autoResume ? "off" : "on"} for all sessions.`, "info");
            continue;
          }
          if (chosen === ADD_ACCOUNT) {
            let slot = 1; while (found.some(account => account.kind === "codex" && account.slot === slot)) slot++;
            register(slot); const command = `/login ${providerFor(slot)}`; const hasDraft = Boolean(ctx.ui.getEditorText().trim());
            if (!hasDraft) ctx.ui.setEditorText(command);
            ctx.ui.notify(`${hasDraft ? `Run ${command}` : "Press Enter"} to sign in, then reopen /accounts. Choose the intended account in your browser.`, "info"); return;
          }
          if (!ctx.isIdle()) throw new Error("A response started while the picker was open. Try /accounts when it finishes.");
          if (typeof chosen !== "string" && "logoutProvider" in chosen) {
            const logoutProvider = chosen.logoutProvider;
            const selected = found.find(account => account.provider === logoutProvider);
            const current = (await discover(ctx)).accounts.find(account => account.provider === logoutProvider);
            if (!ctx.isIdle()) throw new Error("A response started while the picker was open. Try /accounts when it finishes.");
            if (!selected || !current || current.accountId !== selected.accountId || current.label !== selected.label) {
              throw new Error("Account changed while the picker was open. Reopen /accounts.");
            }
            if (selected.kind === "claude") {
              ctx.ui.notify("Run `claude auth logout` in a terminal to sign out of Claude Code.", "info"); return;
            }
            const command = "/logout";
            const hasDraft = Boolean(ctx.ui.getEditorText().trim());
            if (!hasDraft) ctx.ui.setEditorText(command);
            const accountName = selected.provider === NATIVE ? "OpenAI Codex" : `OpenAI Codex · Account ${selected.slot}`;
            ctx.ui.notify(`${hasDraft ? `Run ${command} manually` : "Press Enter"}, then choose ${accountName}.`, "info"); return;
          }
          const makeDefault = typeof chosen !== "string" && "defaultProvider" in chosen;
          const provider = typeof chosen === "string" ? chosen : "defaultProvider" in chosen ? chosen.defaultProvider : chosen.provider;
          const selected = found.find(account => account.provider === provider)!;
          const current = (await discover(ctx)).accounts.find(account => account.provider === provider);
          if (!ctx.isIdle()) throw new Error("A response started while the picker was open. Try /accounts when it finishes.");
          if (!current || current.accountId !== selected.accountId || current.label !== selected.label) throw new Error("Account changed while the picker was open. Reopen /accounts.");
          if (!makeDefault && provider === ctx.model?.provider) return;
          let target;
          if (selected.kind === "codex" && kindOf(ctx.model?.provider) === "codex") target = switchTarget(ctx.model, provider, ctx.modelRegistry.getAvailable(), makeDefault ? [] : ctx.scopedModels);
          else if (selected.kind === "claude" && provider === ctx.model?.provider) target = ctx.model;
          else {
            target = lastModel(ctx.sessionManager.getBranch(), provider, ctx.modelRegistry.getAvailable(), ctx.scopedModels);
            if (!target) {
              chosen = await pickModel(ctx, provider, makeDefault);
              if (!chosen) continue;
              if (!ctx.isIdle()) throw new Error("A response started while the model picker was open. Try /accounts when it finishes.");
              const latest = (await discover(ctx)).accounts.find(account => account.provider === provider);
              if (!ctx.isIdle()) throw new Error("A response started while the model picker was open. Try /accounts when it finishes.");
              if (!latest || latest.accountId !== selected.accountId || latest.label !== selected.label) {
                throw new Error("Account changed while the model picker was open. Reopen /accounts.");
              }
              const modelId = typeof chosen === "string" || !("model" in chosen) ? undefined : chosen.model;
              target = availableFor(ctx, provider).find(model => model.id === modelId);
              if (!target) throw new Error("The selected model is no longer available or is outside the model scope.");
            }
          }
          if (makeDefault) {
            settings.setDefaultModelAndProvider(target.provider, target.id); await settings.flush();
            if (settings.drainErrors().length) throw new Error("Could not save Pi's default account. Check settings.json permissions and syntax.");
            ctx.ui.notify(`${selected.kind === "codex" ? `Account ${selected.slot}` : "Claude"} is now the default for new sessions (${target.id}). Existing sessions are unchanged.`, "info"); return;
          }
          if (!await pi.setModel(target)) throw new Error(`Could not switch accounts. ${selected.kind === "codex" ? "Sign in again with /login." : "Run Claude Code to sign in again."}`);
          status(ctx); ctx.ui.notify(`Using ${selected.label} (${target.id}).`, "info"); return;
        }
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "Could not open accounts.", "error"); }
    },
  });
}

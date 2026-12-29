import assert from "node:assert/strict";
process.env.TZ = "UTC";
import { test } from "node:test";
import { accountsFromAuth, activeProviderFor, lastModel, providerFor, slotFor, parseUsage, usageDetails, usageText, switchTarget } from "../src/accounts.ts";

const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.x`;
const credential = (email: string, accountId: string) => ({ type: "oauth", access: jwt({ email, "https://api.openai.com/auth": { chatgpt_account_id: accountId } }), refresh: "test", expires: 9999999999999 });

test("discovers only our OAuth accounts, sorts them, and keeps tokens out of UI data", () => {
  const accounts = accountsFromAuth({
    [providerFor(3)]: credential("second@example.com", "b"),
    "openai": credential("ignore@example.com", "c"),
    "openai-codex-2": credential("foreign@example.com", "d"),
    [providerFor(1)]: credential("first@example.com", "a"),
    [providerFor(2)]: { type: "api_key", key: "not-oauth" },
  });
  assert.deepEqual(accounts.map(a => [a.slot, a.label, a.accountId]), [[1, "first@example.com", "a"], [3, "second@example.com", "b"]]);
  assert.ok(!JSON.stringify(accounts).includes("refresh"));
  assert.equal(slotFor("openai-codex-account-0"), undefined);
  assert.equal(slotFor("openai-codex-account-02"), undefined);
  assert.equal(slotFor("openai-codex-account-1"), undefined);
});

test("account labels cannot inject terminal control sequences", () => {
  const [account] = accountsFromAuth({ [providerFor(1)]: credential("a\u001b[31m\n@example.com", "a") });
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(account.label));
  assert.ok(account.label.length <= 48);
});

test("malformed auth is reported rather than treated as no accounts", () => {
  assert.throws(() => accountsFromAuth([]), /auth.json/);
  const [account] = accountsFromAuth({ [providerFor(1)]: { type: "oauth", access: "invalid", refresh: "r", expires: 1 } });
  assert.equal(account.label, "Account 1");
  assert.equal(account.accountId, undefined);
});

const now = 1_800_000_000_000;
const window = (seconds: number, used: number, reset = now / 1000 + 3600) => ({ limit_window_seconds: seconds, used_percent: used, reset_at: reset });

test("five-hour and weekly quotas stay separately labeled", () => {
  const usage = parseUsage({ plan_type: "plus", rate_limit: { primary_window: window(18000, 100), secondary_window: window(604800, 36) } }, now);
  assert.equal(usage.tier, "plus");
  assert.equal(usageText(usage, now), "5h blocked · resets in 1h · week 64% left");
});

test("details give each window's local reset time and remaining duration", () => {
  // now is Friday 08:00 UTC.
  const usage = { tier: "pro", windows: [
    { label: "5h" as const, remaining: 98, reset: now + (3 * 60 + 12) * 60000 },
    { label: "week" as const, remaining: 0, reset: now + (5 * 24 + 2) * 3600000 },
  ] };
  assert.deepEqual(usageDetails(usage, now), [
    "pro",
    "5h 98% left · resets 11:12 (in 3h 12m)",
    "week blocked · resets Wed 10:00 (in 5d 2h)",
  ]);
  assert.deepEqual(usageDetails({ windows: [usage.windows[0]] }, now + 4 * 3600000), ["5h reset · reopen to refresh"]);
});

test("supports accounts with only a five-hour quota without inventing a weekly value", () => {
  const usage = parseUsage({ rate_limit: { primary_window: window(18000, 25) } }, now);
  assert.equal(usageText(usage, now), "5h 75% left");
  assert.throws(() => parseUsage({ rate_limit: { primary_window: window(18000, -5) } }, now), /quota/);
  assert.throws(() => parseUsage({ rate_limit: {} }, now), /quota/);
});

const creditLimit = (over: object = {}) => ({ reached: false, individual_limit: {
  source: "account_user_spend_controls", unit: "credit", limit: "100000", used: "3000.5", remaining: "96999.5",
  used_percent: 3, remaining_percent: 97, reset_after_seconds: 1728000, reset_at: now / 1000 + 1728000, ...over,
} });

test("a Codex credit limit is a quota window, alone or after the rate limits", () => {
  const usage = parseUsage({ plan_type: "business", rate_limit: null, spend_control: creditLimit() }, now);
  assert.deepEqual(usage, { tier: "business", windows: [{ label: "credits", remaining: 97, reset: now + 20 * 86400000 }], resets: undefined });
  assert.deepEqual(usageDetails(usage, now), ["business", "credits 97% left · resets Feb 4 08:00 (in 20d)"]);
  const both = parseUsage({ rate_limit: { primary_window: window(18000, 25) }, spend_control: creditLimit({ reset_at: undefined }) }, now);
  assert.deepEqual(both.windows.map(w => [w.label, w.reset - now]), [["5h", 3600000], ["credits", 20 * 86400000]]);
  assert.throws(() => parseUsage({ rate_limit: null, spend_control: { reached: false, individual_limit: null } }, now), /unrecognized/);
  assert.throws(() => parseUsage({ rate_limit: null, spend_control: creditLimit({ remaining_percent: 101 }) }, now), /quota/);
  assert.throws(() => parseUsage({ rate_limit: null }, now), /unrecognized/);
});

test("expired snapshots are not presented as current quota", () => {
  const usage = parseUsage({ rate_limit: { primary_window: window(18000, 100) } }, now);
  assert.equal(usageText(usage, now + 3600_000), "5h reset · reopen to refresh");
});

test("last model uses the newest provider entry and rejects unavailable or out-of-scope history", () => {
  const models = [{ provider: "claude-bridge", id: "sonnet" }, { provider: "claude-bridge", id: "opus" }];
  const branch = [
    { type: "message", message: { role: "assistant", provider: "claude-bridge", model: "sonnet" } },
    { type: "model_change", provider: "claude-bridge", modelId: "opus" },
  ];
  assert.equal(lastModel(branch, "claude-bridge", models, [])?.id, "opus");
  assert.equal(lastModel(branch, "claude-bridge", models, [{ model: models[0] }]), undefined);
  assert.equal(lastModel([...branch, { type: "model_change", provider: "claude-bridge", modelId: "missing" }], "claude-bridge", models, []), undefined);
});

test("switch preserves the model, uses the registry, and obeys exact scope", () => {
  const model = { id: "gpt-test", provider: providerFor(1) };
  const target = { ...model, provider: providerFor(2), contextWindow: 1000 };
  assert.equal(switchTarget(model, providerFor(2), [target], []), target);
  assert.throws(() => switchTarget(model, providerFor(2), [target], [{ model }]), /scope/);
  assert.throws(() => switchTarget(model, providerFor(2), [], []), /available/);
  assert.throws(() => switchTarget({ ...model, provider: "anthropic" }, providerFor(2), [target], []), /Codex model/);
});

test("reads the owned rate-limit reset count", () => {
  const rate_limit = { primary_window: window(604800, 67) };
  assert.equal(parseUsage({ rate_limit, rate_limit_reset_credits: { available_count: 2, applicable_available_count: 0 } }, now).resets, 2);
  assert.equal(parseUsage({ rate_limit }, now).resets, undefined);
});

test("openai chat marks the Codex account only when exactly one exists", () => {
  const one = accountsFromAuth({ [providerFor(1)]: credential("a@example.com", "a") });
  const two = accountsFromAuth({ [providerFor(1)]: credential("a@example.com", "a"), [providerFor(2)]: credential("b@example.com", "b") });
  assert.equal(activeProviderFor(one, "openai"), providerFor(1));
  assert.equal(activeProviderFor(two, "openai"), "openai");
  assert.equal(activeProviderFor(two, providerFor(2)), providerFor(2));
  assert.equal(activeProviderFor(one, undefined), undefined);
});

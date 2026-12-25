import assert from "node:assert/strict";
import test from "node:test";
import {
  detectRateLimitStop,
  inferWindowKindFromText,
  isRateLimitFailureText,
  isVetoedRateLimitFailure,
  parseResetInstant,
  resolveFailureKind,
} from "./rate-limit";

const NOW = Date.parse("2026-12-24T13:00:00.000Z");

test("detectRateLimitStop recognizes mainstream Claude, Codex, Gemini, OMP, and 429 stops", () => {
  const positives: Array<{ message: string; code?: string; windowKind?: string }> = [
    { message: "You've hit your limit · resets 1am (Asia/Shanghai)" },
    { message: "You have reached your 5-hour usage limit", windowKind: "session" },
    { message: "You've reached your weekly usage limit", windowKind: "weekly" },
    { message: "Claude usage limit reached. Your limit will reset at 3pm." },
    { message: "Request failed", code: "usage_limit_reached" },
    { message: "Rate limit exceeded for gpt-6.3-astra" },
    { message: "Number of request tokens has exceeded your per-minute rate limit" },
    { message: "You have exhausted your capacity on this model. Your quota will reset after 4h23m." },
    { message: "RESOURCE_EXHAUSTED (code 429): Quota exceeded for metric" },
    { message: "Resource has been exhausted (e.g. check quota)." },
    { message: "You have exceeded your monthly Google AI Ultra allowance", windowKind: "monthly" },
    { message: "API error: 429 Too Many Requests" },
    { message: "HTTP 429 rate limited" },
    { message: "HTTP/1.1 429" },
    { message: "Rate limited. Retry after 60 seconds." },
    { message: "Request rejected with status code 429" },
  ];

  for (const sample of positives) {
    const detected = detectRateLimitStop({
      outcome: {
        kind: "failed",
        error: { message: sample.message, ...(sample.code ? { code: sample.code } : {}) },
      },
      errorMessages: [],
      closingAssistantText: "",
      nowMs: NOW,
    });
    assert.ok(detected, `Expected rate-limit match for: ${sample.message} (${sample.code ?? "no code"})`);
    if (sample.windowKind) {
      assert.equal(detected.windowKind, sample.windowKind, `windowKind mismatch for: ${sample.message}`);
    }
    if (!sample.code) {
      assert.equal(
        isRateLimitFailureText(sample.message),
        true,
        `isRateLimitFailureText should match: ${sample.message}`,
      );
    }
  }
});

test("detectRateLimitStop and isRateLimitFailureText never misclassify ordinary limit, disk, crash, policy, billing, or auth errors", () => {
  const negatives: Array<{ message: string; code?: string; errorMessages?: string[] }> = [
    { message: "Memory limit exceeded" },
    { message: "Memory usage limit exceeded" },
    { message: "JavaScript heap limit reached (4096 MB)" },
    { message: "Maximum recursion limit exceeded" },
    { message: "File size limit exceeded (10 MiB)" },
    { message: "Context length limit exceeded" },
    { message: "Token limit exceeded: prompt is too long" },
    { message: "Timeout limit reached after 30s" },
    { message: "Retry limit exceeded while connecting" },
    { message: "EDQUOT: disk quota exceeded" },
    { message: "ENOSPC: no space left on device" },
    { message: "HTTP 429", code: "ENOSPC" },
    { message: "HTTP 429", errorMessages: ["write failed: EDQUOT"] },
    { message: "Process exited with code 429" },
    { message: "command failed with exit status 429" },
    { message: "Command terminated (code 429)" },
    { message: "Process exited with code 1", errorMessages: ["HTTP 429 Too Many Requests"] },
    { message: "HTTP 429 Too Many Requests", errorMessages: ["ENOSPC: no space left on device"] },
    { message: "HTTP 429", code: "cyber_policy" },
    { message: "HTTP 429", code: "insufficient_quota" },
    { message: "Request flagged for possible cybersecurity risk (429)" },
    { message: "Apply for Daybreak access at https://platform.openai.com/settings/organization/status-and-access" },
    { message: "You exceeded your current quota, please check your plan and billing details" },
    { message: "No credits remaining on this account" },
    { message: "401 Unauthorized: invalid_api_key" },
    { message: "503 Service Unavailable: overloaded_error" },
    { message: "Syntax error on line 429 of src/index.ts" },
    { message: "限额中断且含未落盘高风险操作（git push），已暂停自动切模与恢复：You've hit your limit" },
    { message: "磁盘空间不足（仅剩 120 MB）" },
  ];

  for (const sample of negatives) {
    const detected = detectRateLimitStop({
      outcome: {
        kind: "failed",
        error: { message: sample.message, ...(sample.code ? { code: sample.code } : {}) },
      },
      errorMessages: sample.errorMessages ?? [],
      closingAssistantText: "",
      nowMs: NOW,
    });
    assert.equal(detected, null, `Should NOT match rate limit: ${sample.message}`);
    if (!sample.code && !sample.errorMessages?.length) {
      assert.equal(
        isRateLimitFailureText(sample.message),
        false,
        `isRateLimitFailureText should reject: ${sample.message}`,
      );
    }
  }
});

test("resolveFailureKind enforces hard-fault precedence over explicit or text rate-limit signals", () => {
  assert.equal(
    resolveFailureKind({
      explicit: "rate_limit",
      message: "You've hit your 5-hour usage limit",
      retrySummary: { disposition: "side_effect_blocked", category: "side_effect_blocked" },
    }),
    "error",
  );
  assert.equal(
    resolveFailureKind({
      explicit: "rate_limit",
      message: "HTTP 429",
      retrySummary: { disposition: "low_disk", category: "low_disk" },
    }),
    "error",
  );
  assert.equal(
    resolveFailureKind({
      explicit: "rate_limit",
      message: "HTTP 429",
      retrySummary: { disposition: "exhausted", category: "process_exit" },
    }),
    "error",
  );
  assert.equal(
    resolveFailureKind({
      explicit: "error",
      message: "You've hit your limit",
    }),
    "error",
  );
  // Mixed-version compatibility: older smart-router wrote non_retryable summary for bot/blocked rate-limit.
  assert.equal(
    resolveFailureKind({
      message: "You've hit your 5-hour usage limit",
      retrySummary: { disposition: "non_retryable", category: "non_retryable" },
    }),
    "rate_limit",
  );
  // Mixed-version compatibility: wrapped smart-router Chinese quota escalations.
  for (const wrapped of [
    "自动续跑已达 3 次上限，仍触发配额限制：HTTP 429",
    "已通知 Flow 处理限额切换，但超时未恢复，请手动查看：limit reached",
    "连续 6 次无法核验 claude 实时配额余量，已停止自动续跑：limit reached",
    "配额等待超过 50 分钟且无自动候选，交回 Bot 处理失败（offline）：limit reached",
    "检测到 Free 计划或受保护 credits 账户，跳过自动续跑以防误扣",
  ]) {
    assert.equal(resolveFailureKind({ message: wrapped }), "rate_limit", `Expected wrapped quota match: ${wrapped}`);
  }
});

test("detectRateLimitStop ignores normal completed prose mentioning 429 and exposes explicit vetoes", () => {
  assert.equal(
    detectRateLimitStop({
      outcome: { kind: "completed" },
      errorMessages: [],
      closingAssistantText: "Fixed handling of status code 429. All tests pass.",
      nowMs: NOW,
    }),
    null,
  );
  assert.ok(
    detectRateLimitStop({
      outcome: { kind: "completed" },
      errorMessages: [],
      closingAssistantText: "You've hit your limit · resets 8pm (Asia/Shanghai)",
      nowMs: NOW,
    }),
  );
  assert.ok(
    detectRateLimitStop({
      outcome: { kind: "completed" },
      errorMessages: [],
      closingAssistantText: "HTTP 429: too many requests",
      nowMs: NOW,
    }),
  );
  assert.equal(isVetoedRateLimitFailure({ code: "insufficient_quota", message: "HTTP 429" }), true);
  assert.equal(isVetoedRateLimitFailure({ code: "cyberPolicy", message: "HTTP 429" }), true);
  assert.equal(isVetoedRateLimitFailure({ code: "context_length_exceeded", message: "HTTP 429" }), true);
  assert.equal(isVetoedRateLimitFailure({ code: "ENOSPC", message: "HTTP 429" }), true);
  assert.equal(
    isVetoedRateLimitFailure({ message: "HTTP 429", errorMessages: ["write failed: EDQUOT"] }),
    true,
  );
  assert.equal(isVetoedRateLimitFailure({ code: "rate_limit_exceeded", message: "HTTP 429" }), false);
});

test("inferWindowKindFromText and parseResetInstant handle hyphenated 5-hour and reset timestamps", () => {
  assert.equal(inferWindowKindFromText("You have reached your 5-hour usage limit"), "session");
  assert.equal(inferWindowKindFromText("5h quota exhausted"), "session");
  assert.equal(inferWindowKindFromText("weekly limit reached"), "weekly");
  assert.equal(inferWindowKindFromText("monthly Google AI Ultra allowance"), "monthly");
  assert.equal(parseResetInstant("Your quota will reset after 2h 30m.", NOW), NOW + 150 * 60_000);
});

test("parseResetInstant handles US DST transitions accurately and parses 'and'/comma compound durations (CM-3)", () => {
  // Spring forward (2026-03-08: America/New_York skips 02:00->03:00; 06:30Z = 01:30 EST -> 04:00 EDT = 08:00Z).
  assert.equal(
    parseResetInstant("resets 4am (America/New_York)", Date.parse("2026-03-08T06:30:00.000Z")),
    Date.parse("2026-03-08T08:00:00.000Z"),
  );
  // Fall back (2026-11-01: America/New_York repeats 01:xx; 04:30Z = 00:30 EDT -> 04:00 EST = 09:00Z).
  assert.equal(
    parseResetInstant("resets 4am (America/New_York)", Date.parse("2026-11-01T04:30:00.000Z")),
    Date.parse("2026-11-01T09:00:00.000Z"),
  );
  // Ambiguous fall-back repeated hour: at 01:45 EDT (05:45Z), next 1:30am is 01:30 EST (06:30Z).
  assert.equal(
    parseResetInstant("resets 1:30am (America/New_York)", Date.parse("2026-11-01T05:45:00.000Z")),
    Date.parse("2026-11-01T06:30:00.000Z"),
  );
  // Non-DST control (2026-03-07: 06:30Z = 01:30 EST -> 04:00 EST = 09:00Z).
  assert.equal(
    parseResetInstant("resets 4am (America/New_York)", Date.parse("2026-03-07T06:30:00.000Z")),
    Date.parse("2026-03-07T09:00:00.000Z"),
  );

  // Compound relative durations with "and", ",", ", and", compact, and decimal forms.
  assert.equal(
    parseResetInstant("Your quota will reset in 4 hours and 23 minutes.", NOW),
    NOW + (4 * 60 + 23) * 60_000,
  );
  assert.equal(
    parseResetInstant("Try again in 1 day, 4 hours.", NOW),
    NOW + 28 * 3_600_000,
  );
  assert.equal(
    parseResetInstant("Try again in 1 day, 4 hours, and 23 minutes.", NOW),
    NOW + ((28 * 60 + 23) * 60_000),
  );
  assert.equal(
    parseResetInstant("Your quota will reset after 4h23m.", NOW),
    NOW + (4 * 60 + 23) * 60_000,
  );
  assert.equal(
    parseResetInstant("Try again in 1.5 hours.", NOW),
    NOW + 90 * 60_000,
  );
});

test("detectRateLimitStop rejects completed prose mentioning allowance in third-party apps while keeping real notices (CM-4)", () => {
  for (const prose of [
    "Google limits the allowance in third-party apps to prevent abuse.",
    "Google sets a monthly Google AI Ultra allowance for subscribers.",
    "Your allowance in third-party apps is separate from the Gemini app and resets monthly.",
    "Allowance in third-party apps is configured under Settings > Usage.",
    "Monthly Google AI Ultra allowance covers Antigravity; see the pricing page.",
  ]) {
    assert.equal(
      detectRateLimitStop({
        outcome: { kind: "completed" },
        errorMessages: [],
        closingAssistantText: prose,
        nowMs: NOW,
      }),
      null,
      `Should NOT treat normal prose as a limit stop: ${prose}`,
    );
  }

  for (const realNotice of [
    "You've reached your monthly Google AI Ultra allowance in third-party apps.",
    "You have exceeded your monthly Google AI Ultra allowance.",
    "Your allowance in third-party apps has been reached.",
    "Monthly Google AI Ultra allowance exhausted.",
  ]) {
    const detected = detectRateLimitStop({
      outcome: { kind: "completed" },
      errorMessages: [],
      closingAssistantText: realNotice,
      nowMs: NOW,
    });
    assert.ok(detected, `Expected real allowance notice to match: ${realNotice}`);
    assert.equal(detected.transient, false);
  }
});

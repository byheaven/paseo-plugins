import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEEPSEEK_USAGE_SOURCE_ID,
  createDeepSeekUsageSource,
} from "./deepseek-usage-source";

const TEST_SECRET = "sk-deepseek-test-secret-9876543210abcdef";
const OTHER_SECRET = "sk-deepseek-other-secret-0000000000fedcba";

type MockRoute = (req: Request) => Response | Promise<Response>;

let server: ReturnType<typeof Bun.serve>;
let serverUrl = "";
let requestCount = 0;
let redirectTargetHits = 0;
let activeHandler: MockRoute = () =>
  new Response(
    JSON.stringify({
      is_available: true,
      balance_infos: [
        {
          currency: "CNY",
          total_balance: "30.89",
          granted_balance: "0.00",
          topped_up_balance: "30.89",
        },
      ],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/redirect-target") {
        redirectTargetHits += 1;
        return new Response(JSON.stringify({ is_available: true, balance_infos: [] }), {
          status: 200,
        });
      }
      requestCount += 1;
      return activeHandler(req);
    },
  });
  serverUrl = `http://127.0.0.1:${server.port}/user/balance`;
});

afterAll(() => {
  server.stop(true);
});

async function makeTempHome(): Promise<string> {
  return mkdtemp(join(tmpdir(), "ds-usage-home-"));
}

async function writePrivateCredentials(
  homeDir: string,
  content: string,
  options?: { dirMode?: number; fileMode?: number },
): Promise<string> {
  const aiRoot = join(homeDir, ".ai-accounts");
  const dsDir = join(aiRoot, "deepseek");
  await mkdir(aiRoot, { recursive: true, mode: 0o700 });
  await chmod(aiRoot, 0o700);
  await mkdir(dsDir, { recursive: true, mode: options?.dirMode ?? 0o700 });
  await chmod(dsDir, options?.dirMode ?? 0o700);
  const credPath = join(dsDir, "credentials.json");
  await writeFile(credPath, content, { mode: options?.fileMode ?? 0o600 });
  await chmod(credPath, options?.fileMode ?? 0o600);
  return credPath;
}

describe("createDeepSeekUsageSource", () => {
  test("discovery returns empty when neither env nor private credentials file exists and makes zero network calls", async () => {
    const homeDir = await makeTempHome();
    try {
      const beforeHits = requestCount;
      const source = createDeepSeekUsageSource({
        homeDir,
        baseEnv: {},
        endpointUrl: serverUrl,
      });

      expect(source.id).toBe(DEEPSEEK_USAGE_SOURCE_ID);
      expect(source.label).toBe("DeepSeek");
      expect(source.providers).toBeUndefined();
      expect(await source.discover({ kind: "global" })).toEqual([]);
      expect(
        await source.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: {},
        }),
      ).toEqual([]);
      expect(requestCount).toBe(beforeHits);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("discovery resolves env and private file with stable key, deduplicates env over file, and never exposes secrets", async () => {
    const homeDir = await makeTempHome();
    try {
      await writePrivateCredentials(
        homeDir,
        JSON.stringify({ apiKey: OTHER_SECRET, label: "File Account" }),
      );

      const fileOnly = createDeepSeekUsageSource({
        homeDir,
        baseEnv: {},
        endpointUrl: serverUrl,
      });
      const fileAccounts = await fileOnly.discover({ kind: "global" });
      expect(fileAccounts).toEqual([
        { key: "default", label: "File Account", input: { store: "file" } },
      ]);
      expect(JSON.stringify(fileAccounts)).not.toContain(OTHER_SECRET);

      const envWins = createDeepSeekUsageSource({
        homeDir,
        baseEnv: { DEEPSEEK_API_KEY: `  ${TEST_SECRET}  ` },
        endpointUrl: serverUrl,
      });
      const envAccounts = await envWins.discover({ kind: "global" });
      expect(envAccounts).toEqual([{ key: "default", input: { store: "env" } }]);
      expect(JSON.stringify(envAccounts)).not.toContain(TEST_SECRET);
      expect(JSON.stringify(envAccounts)).not.toContain(OTHER_SECRET);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("session discovery matches only allowlisted multi-provider harnesses targeting deepseek/* and prevents cross-account misattribution", async () => {
    const homeDir = await makeTempHome();
    try {
      await writePrivateCredentials(homeDir, JSON.stringify({ apiKey: TEST_SECRET }));

      const fileBacked = createDeepSeekUsageSource({
        homeDir,
        baseEnv: {},
        endpointUrl: serverUrl,
      });

      // Matches omp, custom omp-*, pi, opencode when model is deepseek/*
      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: {},
          offline: true,
        }),
      ).toEqual([{ key: "default", input: { store: "file" } }]);

      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "omp-work",
          model: "deepseek/deepseek-reasoner",
          env: {},
        }),
      ).toEqual([{ key: "default", input: { store: "file" } }]);

      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "opencode",
          model: "deepseek/deepseek-chat",
          env: {},
        }),
      ).toEqual([{ key: "default", input: { store: "file" } }]);

      // Rejects non-deepseek model or non-allowlisted provider
      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "omp",
          model: "google-ai-ultra/gemini-4-neon",
          env: {},
        }),
      ).toEqual([]);
      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "deepseek",
          model: "deepseek/deepseek-flash",
          env: {},
        }),
      ).toEqual([]);
      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "claude",
          model: "deepseek/deepseek-flash",
          env: {},
        }),
      ).toEqual([]);

      // Session overriding DEEPSEEK_API_KEY must NOT fall back to host file store
      expect(
        await fileBacked.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: { DEEPSEEK_API_KEY: OTHER_SECRET },
        }),
      ).toEqual([]);

      // Host env-backed: session must match the exact host env key (never fall back to file)
      const envBacked = createDeepSeekUsageSource({
        homeDir,
        baseEnv: { DEEPSEEK_API_KEY: TEST_SECRET },
        endpointUrl: serverUrl,
      });
      expect(
        await envBacked.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: { DEEPSEEK_API_KEY: TEST_SECRET },
        }),
      ).toEqual([{ key: "default", input: { store: "env" } }]);
      expect(
        await envBacked.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: { DEEPSEEK_API_KEY: OTHER_SECRET },
        }),
      ).toEqual([]);
      expect(
        await envBacked.discover({
          kind: "session",
          provider: "omp",
          model: "deepseek/deepseek-flash",
          env: {},
        }),
      ).toEqual([]);
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("rejects world-readable file, loose parent directory, symlink, FIFO, and oversized/malformed credentials without leaking paths or secrets", async () => {
    if (process.platform === "win32") return;

    // 1. Loose file mode (0644)
    {
      const homeDir = await makeTempHome();
      try {
        await writePrivateCredentials(homeDir, JSON.stringify({ apiKey: TEST_SECRET }), {
          fileMode: 0o644,
        });
        const source = createDeepSeekUsageSource({
          homeDir,
          baseEnv: {},
          endpointUrl: serverUrl,
        });
        const accounts = await source.discover({ kind: "global" });
        expect(accounts).toEqual([{ key: "default", input: { store: "file" } }]);
        const report = await source.fetch({ store: "file" });
        expect(report.status).toBe("error");
        if (report.status === "error") {
          expect(report.error).toContain("~/.ai-accounts/deepseek/credentials.json");
          expect(report.error).toContain("0600");
          expect(report.error).not.toContain(homeDir);
          expect(report.error).not.toContain(TEST_SECRET);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    }

    // 2. Loose parent dir mode (0755)
    {
      const homeDir = await makeTempHome();
      try {
        await writePrivateCredentials(homeDir, JSON.stringify({ apiKey: TEST_SECRET }), {
          dirMode: 0o755,
          fileMode: 0o600,
        });
        const source = createDeepSeekUsageSource({
          homeDir,
          baseEnv: {},
          endpointUrl: serverUrl,
        });
        const accounts = await source.discover({ kind: "global" });
        expect(accounts).toEqual([{ key: "default", input: { store: "file" } }]);
        const report = await source.fetch({ store: "file" });
        expect(report.status).toBe("error");
        if (report.status === "error") {
          expect(report.error).toContain("0700");
          expect(report.error).not.toContain(homeDir);
          expect(report.error).not.toContain(TEST_SECRET);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    }

    // 3. Symlink credentials.json
    {
      const homeDir = await makeTempHome();
      try {
        const outsideTarget = join(homeDir, "outside-secret.json");
        await writeFile(outsideTarget, JSON.stringify({ apiKey: TEST_SECRET }), { mode: 0o600 });
        const dsDir = join(homeDir, ".ai-accounts", "deepseek");
        await mkdir(join(homeDir, ".ai-accounts"), { recursive: true, mode: 0o700 });
        await chmod(join(homeDir, ".ai-accounts"), 0o700);
        await mkdir(dsDir, { recursive: true, mode: 0o700 });
        await chmod(dsDir, 0o700);
        await symlink(outsideTarget, join(dsDir, "credentials.json"));

        const source = createDeepSeekUsageSource({
          homeDir,
          baseEnv: {},
          endpointUrl: serverUrl,
        });
        const accounts = await source.discover({ kind: "global" });
        expect(accounts).toEqual([{ key: "default", input: { store: "file" } }]);
        const report = await source.fetch({ store: "file" });
        expect(report.status).toBe("error");
        if (report.status === "error") {
          expect(report.error).not.toContain(homeDir);
          expect(report.error).not.toContain(TEST_SECRET);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    }

    // 4. FIFO at credentials.json must fail promptly (O_NONBLOCK) without hanging
    {
      const homeDir = await makeTempHome();
      try {
        const dsDir = join(homeDir, ".ai-accounts", "deepseek");
        await mkdir(join(homeDir, ".ai-accounts"), { recursive: true, mode: 0o700 });
        await chmod(join(homeDir, ".ai-accounts"), 0o700);
        await mkdir(dsDir, { recursive: true, mode: 0o700 });
        await chmod(dsDir, 0o700);
        const fifoPath = join(dsDir, "credentials.json");
        execFileSync("mkfifo", ["-m", "0600", fifoPath]);

        const source = createDeepSeekUsageSource({
          homeDir,
          baseEnv: {},
          endpointUrl: serverUrl,
        });
        const started = Date.now();
        const report = await source.fetch({ store: "file" });
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(report.status).toBe("error");
        if (report.status === "error") {
          expect(report.error).not.toContain(homeDir);
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    }

    // 5. Oversized / malformed JSON
    {
      const homeDir = await makeTempHome();
      try {
        await writePrivateCredentials(homeDir, `{ "apiKey": "${"x".repeat(20_000)}" }`);
        const source = createDeepSeekUsageSource({
          homeDir,
          baseEnv: {},
          endpointUrl: serverUrl,
        });
        const report = await source.fetch({ store: "file" });
        expect(report.status).toBe("error");
        if (report.status === "error") {
          expect(report.error).not.toContain(homeDir);
          expect(report.error).not.toContain("xxxx");
        }
      } finally {
        await rm(homeDir, { recursive: true, force: true });
      }
    }
  });

  test("maps CNY and other non-USD ISO currencies to native UsageBalance (unit: credits, ISO shortLabel) with no duplicate detail row and conditional breakdown", async () => {
    const homeDir = await makeTempHome();
    try {
      let seenAuthHeader: string | null = null;
      activeHandler = (req) => {
        seenAuthHeader = req.headers.get("authorization");
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "30.89",
                granted_balance: "0.00",
                topped_up_balance: "30.89",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      };

      const source = createDeepSeekUsageSource({
        homeDir,
        baseEnv: { DEEPSEEK_API_KEY: TEST_SECRET },
        endpointUrl: serverUrl,
      });

      const report = await source.fetch({ store: "env" });
      expect(seenAuthHeader).toBe(`Bearer ${TEST_SECRET}`);
      expect(report.status).toBe("available");
      if (report.status === "available") {
        expect(report.planLabel).toBeUndefined();
        expect(report.windows).toEqual([]);
        expect(report.balances).toEqual([
          {
            id: "balance_cny",
            label: "Balance (CNY)",
            shortLabel: "CNY",
            remaining: 30.89,
            unit: "credits",
            tone: "ok",
          },
        ]);
        expect(report.details).toEqual([]);
      }

      // Non-zero granted balance shows breakdown without duplicating Balance (CNY); low balance (< 10 CNY) gets warning tone + Status row
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "8.50",
                granted_balance: "3.50",
                topped_up_balance: "5.00",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      const splitReport = await source.fetch({ store: "env" });
      expect(splitReport.status).toBe("available");
      if (splitReport.status === "available") {
        expect(splitReport.balances).toEqual([
          {
            id: "balance_cny",
            label: "Balance (CNY)",
            shortLabel: "CNY",
            remaining: 8.5,
            unit: "credits",
            tone: "warning",
          },
        ]);
        expect(splitReport.details).toEqual([
          { id: "api_status", label: "Status", value: "Low balance", tone: "warning" },
          { id: "topped_up_cny", label: "Topped up (CNY)", value: "¥5.00" },
          { id: "granted_cny", label: "Granted (CNY)", value: "¥3.50" },
        ]);
      }

      // Other non-USD 3-letter ISO currencies (normalized to uppercase) also emit unit: "credits" with ISO shortLabel
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "eur",
                total_balance: "4.50",
                granted_balance: "1.50",
                topped_up_balance: "3.00",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      const eurReport = await source.fetch({ store: "env" });
      expect(eurReport.status).toBe("available");
      if (eurReport.status === "available") {
        expect(eurReport.balances).toEqual([
          {
            id: "balance_eur",
            label: "Balance (EUR)",
            shortLabel: "EUR",
            remaining: 4.5,
            unit: "credits",
            tone: "warning",
          },
        ]);
        expect(eurReport.details).toEqual([
          { id: "api_status", label: "Status", value: "Low balance", tone: "warning" },
          { id: "topped_up_eur", label: "Topped up (EUR)", value: "EUR 3.00" },
          { id: "granted_eur", label: "Granted (EUR)", value: "EUR 1.50" },
        ]);
      }

      // Low USD balance (< $2) stays on unit: "usd" and emits a visible Low balance status detail
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "USD",
                total_balance: "1.50",
                granted_balance: "0.00",
                topped_up_balance: "1.50",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      const lowUsd = await source.fetch({ store: "env" });
      expect(lowUsd.status).toBe("available");
      if (lowUsd.status === "available") {
        expect(lowUsd.balances).toEqual([
          {
            id: "balance_usd",
            label: "Balance (USD)",
            shortLabel: "",
            remaining: 1.5,
            unit: "usd",
            tone: "warning",
          },
        ]);
        expect(lowUsd.details).toEqual([
          { id: "api_status", label: "Status", value: "Low balance", tone: "warning" },
        ]);
      }
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("maps multi-currency USD (unit: usd) and CNY (unit: credits), deduplicates currencies, and handles negative / zero / insufficient states cleanly", async () => {
    const homeDir = await makeTempHome();
    try {
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "USD",
                total_balance: "12.50",
                granted_balance: "2.50",
                topped_up_balance: "10.00",
              },
              {
                currency: "CNY",
                total_balance: "25.00",
                granted_balance: "0.00",
                topped_up_balance: "25.00",
              },
              {
                currency: "USD",
                total_balance: "99.99",
                granted_balance: "0.00",
                topped_up_balance: "99.99",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );

      const source = createDeepSeekUsageSource({
        homeDir,
        baseEnv: { DEEPSEEK_API_KEY: TEST_SECRET },
        endpointUrl: serverUrl,
      });

      const dual = await source.fetch({ store: "env" });
      expect(dual.status).toBe("available");
      if (dual.status === "available") {
        expect(dual.balances).toEqual([
          {
            id: "balance_usd",
            label: "Balance (USD)",
            shortLabel: "",
            remaining: 12.5,
            unit: "usd",
            tone: "ok",
          },
          {
            id: "balance_cny",
            label: "Balance (CNY)",
            shortLabel: "CNY",
            remaining: 25,
            unit: "credits",
            tone: "ok",
          },
        ]);
        expect(dual.details).toEqual([
          { id: "topped_up_usd", label: "Topped up (USD)", value: "$10.00" },
          { id: "granted_usd", label: "Granted (USD)", value: "$2.50" },
        ]);
      }

      // Insufficient negative CNY balance stays in balances with danger tone and explicit Status row
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: false,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "-1.25",
                granted_balance: "0.00",
                topped_up_balance: "-1.25",
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      const depleted = await source.fetch({ store: "env" });
      expect(depleted.status).toBe("available");
      if (depleted.status === "available") {
        expect(depleted.balances).toEqual([
          {
            id: "balance_cny",
            label: "Balance (CNY)",
            shortLabel: "CNY",
            remaining: -1.25,
            unit: "credits",
            tone: "danger",
          },
        ]);
        expect(depleted.details).toEqual([
          { id: "api_status", label: "Status", value: "Insufficient balance", tone: "danger" },
        ]);
      }

      // Depleted (0.00 / -0.00) even if is_available is true emits normalized 0 remaining and visible Depleted status
      for (const rawZero of ["0.00", "-0.00"]) {
        activeHandler = () =>
          new Response(
            JSON.stringify({
              is_available: true,
              balance_infos: [
                {
                  currency: "CNY",
                  total_balance: rawZero,
                  granted_balance: "0.00",
                  topped_up_balance: rawZero,
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        const zeroCny = await source.fetch({ store: "env" });
        expect(zeroCny.status).toBe("available");
        if (zeroCny.status === "available") {
          expect(zeroCny.balances).toEqual([
            {
              id: "balance_cny",
              label: "Balance (CNY)",
              shortLabel: "CNY",
              remaining: 0,
              unit: "credits",
              tone: "danger",
            },
          ]);
          expect(Object.is(zeroCny.balances?.[0]?.remaining, 0)).toBe(true);
          expect(zeroCny.details).toEqual([
            { id: "api_status", label: "Status", value: "Depleted", tone: "danger" },
          ]);
        }
      }

      // Empty balance_infos + is_available: false -> unavailable(no_quota)
      activeHandler = () =>
        new Response(JSON.stringify({ is_available: false, balance_infos: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const noQuota = await source.fetch({ store: "env" });
      expect(noQuota).toEqual({
        status: "unavailable",
        problem: { kind: "no_quota", detail: "Insufficient DeepSeek API balance." },
      });

      // Empty balance_infos + is_available: true -> error (malformed/unexpected)
      activeHandler = () =>
        new Response(JSON.stringify({ is_available: true, balance_infos: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const emptyAvailable = await source.fetch({ store: "env" });
      expect(emptyAvailable.status).toBe("error");
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });

  test("strictly rejects malformed numeric strings, bad currencies, 401/403, 429 Retry-After, 5xx, redirects, timeouts, and oversized bodies without leaking secrets", async () => {
    const homeDir = await makeTempHome();
    try {
      const fixedNow = Date.parse("2026-12-18T00:00:00.000Z");
      const source = createDeepSeekUsageSource({
        homeDir,
        baseEnv: { DEEPSEEK_API_KEY: TEST_SECRET },
        endpointUrl: serverUrl,
        timeoutMs: 150,
        now: () => fixedNow,
      });

      // Empty / whitespace / scientific balance strings must NOT become ¥0.00
      for (const badBalance of ["", "   ", "1e3", "NaN", "Infinity"]) {
        activeHandler = () =>
          new Response(
            JSON.stringify({
              is_available: true,
              balance_infos: [{ currency: "CNY", total_balance: badBalance }],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        const badRes = await source.fetch({ store: "env" });
        expect(badRes.status).toBe("error");
      }

      // Invalid currency code
      activeHandler = () =>
        new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [{ currency: "RMB!", total_balance: "10.00" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      expect((await source.fetch({ store: "env" })).status).toBe("error");

      // 401 & 403 -> unavailable(rejected), never leaks secret echoed by upstream
      for (const code of [401, 403] as const) {
        activeHandler = () =>
          new Response(`Unauthorized for token ${TEST_SECRET}`, { status: code });
        const rejected = await source.fetch({ store: "env" });
        expect(rejected).toEqual({
          status: "unavailable",
          problem: { kind: "rejected", status: code },
        });
        expect(JSON.stringify(rejected)).not.toContain(TEST_SECRET);
      }

      // 429 with numeric Retry-After (120s), clamped upper bound, and empty string default (5m)
      activeHandler = () =>
        new Response(`rate limited ${TEST_SECRET}`, {
          status: 429,
          headers: { "retry-after": "120" },
        });
      const rateLimited = await source.fetch({ store: "env" });
      expect(rateLimited.status).toBe("error");
      if (rateLimited.status === "error") {
        expect(rateLimited.retryAt).toBe(new Date(fixedNow + 120_000).toISOString());
        expect(rateLimited.error).not.toContain(TEST_SECRET);
      }

      activeHandler = () =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "   " },
        });
      const rateLimitedBlank = await source.fetch({ store: "env" });
      expect(rateLimitedBlank.status).toBe("error");
      if (rateLimitedBlank.status === "error") {
        expect(rateLimitedBlank.retryAt).toBe(new Date(fixedNow + 300_000).toISOString());
      }

      activeHandler = () =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "Fri, 18 Dec 2026 00:03:00 GMT" },
        });
      const rateLimitedDate = await source.fetch({ store: "env" });
      expect(rateLimitedDate.status).toBe("error");
      if (rateLimitedDate.status === "error") {
        expect(rateLimitedDate.retryAt).toBe(new Date(fixedNow + 180_000).toISOString());
      }

      activeHandler = () =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "999999" },
        });
      const rateLimitedClamped = await source.fetch({ store: "env" });
      expect(rateLimitedClamped.status).toBe("error");
      if (rateLimitedClamped.status === "error") {
        expect(rateLimitedClamped.retryAt).toBe(new Date(fixedNow + 3_600_000).toISOString());
      }

      // 500 echoing secret must sanitize
      activeHandler = () =>
        new Response(`Internal error with key ${TEST_SECRET}`, { status: 500 });
      const serverErr = await source.fetch({ store: "env" });
      expect(serverErr).toEqual({
        status: "error",
        error: "DeepSeek usage API returned HTTP 500.",
      });

      // 302 redirect must be rejected by redirect: "error" without following
      const beforeRedirectHits = redirectTargetHits;
      activeHandler = () =>
        new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${server.port}/redirect-target` },
        });
      const redirected = await source.fetch({ store: "env" });
      expect(redirected.status).toBe("error");
      expect(redirectTargetHits).toBe(beforeRedirectHits);
      expect(JSON.stringify(redirected)).not.toContain(TEST_SECRET);

      // Timeout
      activeHandler = async () => {
        await Bun.sleep(400);
        return new Response("{}", { status: 200 });
      };
      const timedOut = await source.fetch({ store: "env" });
      expect(timedOut).toEqual({
        status: "error",
        error: "DeepSeek usage request timed out.",
      });

      // Oversized body (> 64 KiB)
      activeHandler = () =>
        new Response(`{"is_available":true,"pad":"${"a".repeat(80_000)}","balance_infos":[]}`, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      const oversized = await source.fetch({ store: "env" });
      expect(oversized).toEqual({
        status: "error",
        error: "DeepSeek usage API returned an unexpected response.",
      });
    } finally {
      await rm(homeDir, { recursive: true, force: true });
    }
  });
});

import { Encoder, Profile } from "@garmin/fitsdk";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { zipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../src";
import { GARMIN, fakeJwt } from "./helpers";

// The Garmin client keeps the `fetch` it saw when the session opened, and a session
// outlives a single test, so one replacement is installed here and tests swap its handler.
type Handler = (url: URL) => Response;
const realFetch = globalThis.fetch;
let handler: Handler | undefined;
let calls: URL[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.origin !== GARMIN) return realFetch(input, init);
  calls.push(url);
  if (url.pathname.endsWith("/personal-api-key/token")) return new Response(fakeJwt());
  return handler?.(url) ?? new Response("not mocked", { status: 500 });
}) as typeof fetch;

function mockGarmin(next: Handler) {
  const own: URL[] = (calls = []);
  handler = next;
  return { calls: own, restore: () => void (handler = undefined) };
}

const BASE = "https://garmin-mcp.example.com";
const REDIRECT = "https://client.example.com/callback";

async function call(path: string, init?: RequestInit): Promise<Response> {
  const ctx = createExecutionContext();
  // Requests reaching a Worker carry incoming `cf` properties; these tests don't need any.
  const request = new Request(`${BASE}${path}`, init) as Request<unknown, IncomingRequestCfProperties>;
  const response = await worker.fetch(request, env as any, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** Run the whole OAuth flow (DCR, consent, PKCE token exchange) and return an access token. */
async function authorize(password = "test-password"): Promise<string | Response> {
  const client = await (
    await call("/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }),
    })
  ).json<{ client_id: string }>();

  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "state-1",
    resource: `${BASE}/mcp`,
  });

  const consent = await call(`/authorize?${query}`);
  const html = await consent.text();
  const state = html.match(/name="state" value="([^"]+)"/)?.[1] ?? "";

  const approval = await call(`/authorize?${query}`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ state, password }),
  });
  if (approval.status !== 302) return approval;

  const code = new URL(approval.headers.get("location")!).searchParams.get("code")!;
  const token = await (
    await call("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT,
        client_id: client.client_id,
        code_verifier: verifier,
        resource: `${BASE}/mcp`,
      }),
    })
  ).json<{ access_token: string }>();
  return token.access_token;
}

let accessToken: string;
let rpcId = 0;

let sessionId = "";

async function rpc<T = any>(method: string, params: object = {}): Promise<T> {
  const response = await call("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-11-25",
      ...(sessionId && { "mcp-session-id": sessionId }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  sessionId = response.headers.get("mcp-session-id") ?? sessionId;
  const text = await response.text();
  const json = text.startsWith("{") ? text : text.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
  return JSON.parse(json).result as T;
}

const callTool = (name: string, args: object = {}) =>
  rpc<{ content: Array<{ text: string }>; isError?: boolean }>("tools/call", { name, arguments: args });

describe("OAuth", () => {
  it("challenges unauthenticated MCP requests", async () => {
    const response = await call("/mcp", { method: "POST", body: "{}" });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("resource_metadata=");
  });

  it("refuses the wrong password", async () => {
    const response = await authorize("wrong");
    expect(response).toBeInstanceOf(Response);
    expect((response as Response).status).toBe(401);
  });
});

describe("MCP server", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;

  beforeAll(async () => {
    const token = await authorize();
    if (typeof token !== "string") throw new Error(`authorization failed: ${token.status}`);
    accessToken = token;
    await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  });

  afterEach(() => garmin?.restore());

  it("exposes the Garmin tools, the workout tools and nothing from the old Intervals readers", async () => {
    const { tools } = await rpc<{ tools: Array<{ name: string; annotations?: Record<string, boolean> }> }>("tools/list");
    const garminTools = tools.filter((tool) => tool.name.startsWith("garmin_"));
    expect(garminTools).toHaveLength(28);
    expect(garminTools.every((tool) => tool.annotations?.readOnlyHint)).toBe(true);
    expect(tools.filter((tool) => !tool.name.startsWith("garmin_")).map((tool) => tool.name).sort()).toEqual([
      "createWorkout", "deleteEvent", "garminGet", "garminStatus", "listUpcomingEvents", "updateWorkout",
    ]);
  });

  it("summarises real-shaped sleep and run records, including a night that has not synced", async () => {
    garmin = mockGarmin((url) =>
      url.pathname.includes("dailySleepSummariesByDate")
        ? Response.json([
            { calendarDate: "2026-12-30", sleepTimeSeconds: 27978, deepSleepSeconds: 3900, lightSleepSeconds: 17820, remSleepSeconds: 6300, awakeSleepSeconds: 540, sleepScores: { overall: { value: 89, qualifierKey: "GOOD" } }, sleepNeed: { baseline: 420, actual: 390 } },
            { id: null, calendarDate: null, sleepTimeSeconds: null, sleepNeed: { calendarDate: "2026-12-31", baseline: 420, actual: 420 } },
          ])
        : Response.json([{ activityId: 25521238280, startTimeLocal: "2026-12-27 12:02:10", activityType: { typeKey: "running" }, distance: 5015.48, duration: 2061.08, averageHR: 161 }]),
    );
    const sleep = await callTool("garmin_get_sleep_history", { startDate: "2026-12-30", endDate: "2026-12-31" });
    expect(sleep.isError).toBeFalsy();
    console.log(sleep.content.at(-1)!.text);
    expect(JSON.stringify(sleep)).toContain("89");
    const runs = await callTool("garmin_search_activities", { activityType: "running" });
    console.log(runs.content.at(-1)!.text);
    expect(JSON.parse(runs.content.at(-1)!.text)[0]).toMatchObject({ distance: 5015.48 });
  });

  it("works out today on every call, so an open session survives midnight", async () => {
    garmin = mockGarmin(() => Response.json({ ok: 1 }));
    const RealDate = Date;
    const at = (iso: string) => {
      vi.stubGlobal("Date", class extends RealDate { constructor(...args: any[]) { super(...((args.length ? args : [iso]) as [string])); } });
    };
    try {
      at("2026-12-31T22:00:00Z");
      await callTool("garmin_get_sleep");
      at("2027-01-01T09:00:00Z");
      await callTool("garmin_get_sleep");
    } finally {
      vi.unstubAllGlobals();
    }
    const dates = garmin.calls.filter((url) => url.pathname.includes("dailySleep")).map((url) => url.searchParams.get("date"));
    expect(dates).toEqual(["2026-12-31", "2027-01-01"]);
  });

  it("creates, lists, edits and deletes workouts through Intervals.icu", async () => {
    const seen: Array<{ method: string; path: string; body: any; auth: string | null }> = [];
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://intervals.icu");
      seen.push({ method: init?.method ?? "GET", path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init?.headers).get("authorization") });
      return Response.json({ id: 42 });
    });
    try {
      await callTool("createWorkout", { date: "2027-01-02", name: "Easy 5k", type: "Run", description: "- 5km Z2 HR" });
      await callTool("listUpcomingEvents", { days: 7 });
      await callTool("updateWorkout", { eventId: 42, date: "2027-01-03" });
      await callTool("deleteEvent", { eventId: 42 });
    } finally {
      spy.mockRestore();
    }
    expect(seen.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/api/v1/athlete/i1/events"],
      ["GET", "/api/v1/athlete/i1/events"],
      ["PUT", "/api/v1/athlete/i1/events/42"],
      ["DELETE", "/api/v1/athlete/i1/events/42"],
    ]);
    expect(seen[0]!.body).toEqual({ start_date_local: "2027-01-02T00:00:00", category: "WORKOUT", type: "Run", name: "Easy 5k", description: "- 5km Z2 HR" });
    expect(seen[2]!.body).toEqual({ start_date_local: "2027-01-03T00:00:00" });
    expect(seen[0]!.auth).toBe(`Basic ${btoa("API_KEY:test-icu")}`);
  });

  it("splits long ranges into Garmin's per-request windows", async () => {
    garmin = mockGarmin((url) => {
      const [, , , , , from] = url.pathname.split("/");
      return Response.json([{ calendarDate: from, totalSteps: 1000, stepGoal: null }]);
    });
    const result = await callTool("garmin_get_steps", { startDate: "2026-01-01", endDate: "2026-02-15" });

    const stepCalls = garmin.calls.filter((url) => url.pathname.includes("/stats/steps/"));
    expect(stepCalls.map((url) => url.pathname)).toEqual([
      "/usersummary-service/stats/steps/daily/2026-01-01/2026-01-28",
      "/usersummary-service/stats/steps/daily/2026-01-29/2026-02-15",
    ]);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { calendarDate: "2026-01-01", totalSteps: 1000 },
      { calendarDate: "2026-01-29", totalSteps: 1000 },
    ]);
  });

  it("leaves sample arrays out unless asked", async () => {
    garmin = mockGarmin(() => Response.json({ restingHeartRate: 48, heartRateValues: [[0, 50]] }));
    const lean = await callTool("garmin_get_heart_rate", { date: "2026-11-01" });
    expect(JSON.parse(lean.content.at(-1)!.text)).toEqual({ restingHeartRate: 48 });

    const full = await callTool("garmin_get_heart_rate", { date: "2026-11-01", includeSamples: true });
    expect(JSON.parse(full.content.at(-1)!.text)).toHaveProperty("heartRateValues");
  });

  it("maps search filters to Garmin's query parameters", async () => {
    garmin = mockGarmin(() => Response.json([{ activityId: 1, ownerFullName: "Me", distance: 5000 }]));
    const result = await callTool("garmin_search_activities", {
      activityType: "running",
      favoritesOnly: true,
      boundingBox: { north: 43, south: 42, east: -8, west: -9 },
      limit: 1,
    });

    const url = garmin.calls.find((call) => call.pathname.includes("/activities/search/"))!;
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      activityType: "running",
      favorite: "1",
      upperLatitude: "43",
      leftLongitude: "-9",
      excludeChildren: "true",
      limit: "1",
    });
    expect(result.content[0]!.text).toContain("start=1");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([{ activityId: 1, distance: 5000 }]);
  });

  it("reports weights in kilograms although Garmin sends grams", async () => {
    garmin = mockGarmin(() =>
      Response.json([{ calendarDate: "2026-01-15", weight: 70500, muscleMass: 55000, bodyFat: 21, metabolicAge: 1199163188000 }]),
    );
    const result = await callTool("garmin_get_weigh_ins", { startDate: "2026-01-01", endDate: "2026-01-31" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { calendarDate: "2026-01-15", weight: 70.5, muscleMass: 55, bodyFat: 21 },
    ]);
  });

  it("pages through every match to total activities", async () => {
    // 150 runs of 5 km in January: two pages of up to 100.
    garmin = mockGarmin((url) => {
      const start = Number(url.searchParams.get("start"));
      const count = Math.max(0, Math.min(100, 150 - start));
      return Response.json(
        Array.from({ length: count }, (_, index) => ({
          activityId: start + index,
          startTimeLocal: "2026-01-15 08:00:00",
          activityType: { typeKey: "running" },
          distance: 5000,
          duration: 1500,
        })),
      );
    });
    const result = await callTool("garmin_search_activities", { startDate: "2026-01-01", groupBy: "month" });
    expect(garmin.calls.filter((url) => url.pathname.includes("/search/")).map((url) => url.searchParams.get("start"))).toEqual(["0", "100"]);
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      expect.objectContaining({ month: "2026-01", sport: "running", count: 150, distanceKm: 750 }),
      expect.objectContaining({ month: "2026-01", sport: "all", count: 150 }),
    ]);
    expect(result.content[0]!.text).toContain("150 activities in total: 750 km");
  });

  it("averages weigh-ins per month with min and max", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { calendarDate: "2026-02-20", weight: 75000, samplePk: 2 },
        { calendarDate: "2026-02-01", weight: 77000, samplePk: 1 },
      ]),
    );
    const result = await callTool("garmin_get_weigh_ins", { startDate: "2026-02-01", endDate: "2026-02-28", period: "month" });
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { month: "2026-02", weighIns: 2, weight: 76, weightMin: 75, weightMax: 77 },
    ]);
  });

  const vo2 = (calendarDate: string, vo2MaxPreciseValue: number | null, vo2MaxValue: number) => ({
    calendarDate,
    vo2MaxPreciseValue,
    vo2MaxValue,
  });

  it("flattens VO2 max for a whole year in one request", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { generic: vo2("2026-01-10", 50.4, 50), cycling: null, rowing: null },
        { generic: null, cycling: vo2("2026-01-20", null, 47), rowing: null },
      ]),
    );
    const result = await callTool("garmin_get_vo2_max", {
      startDate: "2026-01-01",
      endDate: "2027-01-01",
      sport: ["RUNNING", "CYCLING"],
    });
    const calls = garmin.calls.filter((url) => url.pathname.includes("/maxmet/"));
    expect(calls.map((url) => url.pathname)).toEqual(["/metrics-service/metrics/maxmet/daily/2026-01-01/2027-01-01"]);
    expect(calls[0]!.searchParams.getAll("sport")).toEqual(["RUNNING", "CYCLING"]);
    expect(result.content[0]!.text).toContain("generic 50.4 on 2026-01-10; cycling 47 on 2026-01-20");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual([
      { calendarDate: "2026-01-10", generic: 50.4 },
      { calendarDate: "2026-01-20", cycling: 47 },
    ]);
  });

  it("averages VO2 max per month and explains empty ranges", async () => {
    garmin = mockGarmin(() =>
      Response.json([{ generic: vo2("2026-01-10", 50, 50) }, { generic: vo2("2026-01-20", 51, 51) }]),
    );
    const range = { startDate: "2026-01-01", endDate: "2026-01-31" };
    const monthly = await callTool("garmin_get_vo2_max", { ...range, period: "month" });
    expect(JSON.parse(monthly.content.at(-1)!.text)).toEqual([
      { month: "2026-01", readings: 2, generic: 50.5, genericMin: 50, genericMax: 51 },
    ]);
    garmin.restore();

    garmin = mockGarmin(() => Response.json([]));
    const empty = await callTool("garmin_get_vo2_max", range);
    expect(empty.isError).toBeFalsy();
    expect(empty.content[0]!.text).toMatch(/No VO2 max estimates/);
  });

  it("groups activity types under their parents", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        { key: "other", parent: null },
        { key: "running", parent: null },
        { key: "street_running", parent: "running" },
        { key: "trail_running", parent: "running" },
      ]),
    );
    const result = await callTool("garmin_get_activity_types");
    expect(JSON.parse(result.content.at(-1)!.text)).toEqual({ other: [], running: ["street_running", "trail_running"] });
  });

  it("labels Body Battery levels with local times", async () => {
    garmin = mockGarmin(() =>
      Response.json([
        {
          date: "2026-01-15",
          startTimestampGMT: "2026-01-14T23:00:00.0",
          startTimestampLocal: "2026-01-15T00:00:00.0",
          endTimestampGMT: "2026-01-15T23:00:00.0",
          bodyBatteryValuesArray: [[1768452660000, 50], [1768457340000, null]],
          bodyBatteryValueDescriptorDTOList: [{ bodyBatteryValueDescriptorKey: "timestamp" }],
        },
      ]),
    );
    const result = await callTool("garmin_get_body_battery", { startDate: "2026-01-15", endDate: "2026-01-15", chunks: 24 });
    const [report] = JSON.parse(result.content.at(-1)!.text);
    expect(report.intervals).toEqual([{ start: "2026-01-15T05:00", end: "2026-01-15T06:00", min: 50, max: 50 }]);
    expect(report).not.toHaveProperty("bodyBatteryValuesArray");
  });

  it("returns Garmin errors as tool errors", async () => {
    garmin = mockGarmin(() => new Response(null, { status: 404 }));
    const result = await callTool("garmin_get_activity", { activityId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/nothing at this address/);
  });

  it("rejects ranges that run backwards", async () => {
    const result = await callTool("garmin_get_sleep_history", { startDate: "2026-02-01", endDate: "2026-01-01" });
    expect(result.isError).toBe(true);
  });
});

describe("activity files", () => {
  let garmin: ReturnType<typeof mockGarmin> | undefined;
  afterEach(() => garmin?.restore());

  /** A small FIT activity: 600 one-second records at a fixed test location, one lap, one session. */
  function fitActivity(): Uint8Array {
    const start = new Date("2026-11-01T08:00:00Z");
    const at = (seconds: number) => new Date(start.getTime() + seconds * 1000);
    const semicircles = (degrees: number) => Math.round(degrees * (2 ** 31 / 180));
    const mesgNum = Profile.MesgNum as Record<"FILE_ID" | "RECORD" | "LAP" | "SESSION" | "ACTIVITY", number>;
    const encoder = new Encoder();
    // Generic so each message literal keeps its own fields; onMesg() is typed with the base Mesg.
    const write = <T extends object>(num: number, mesg: T) => encoder.onMesg(num, mesg);
    write(mesgNum.FILE_ID, { type: "activity", manufacturer: "development", product: 1, timeCreated: start });
    for (let second = 0; second < 600; second++) {
      write(mesgNum.RECORD, {
        timestamp: at(second),
        heartRate: 140,
        distance: second * 3,
        positionLat: semicircles(48.8584),
        positionLong: semicircles(2.2945),
      });
    }
    const totals = { startTime: start, totalElapsedTime: 600, totalTimerTime: 600, totalDistance: 1800 };
    write(mesgNum.LAP, { timestamp: at(600), ...totals });
    write(mesgNum.SESSION, { timestamp: at(600), sport: "running", avgHeartRate: 140, ...totals });
    write(mesgNum.ACTIVITY, { timestamp: at(600), numSessions: 1, totalTimerTime: 600 });
    return encoder.close();
  }

  it("unzips and decodes the FIT file, downsampling the timeline", async () => {
    const archive = zipSync({ "123_ACTIVITY.fit": fitActivity() });
    garmin = mockGarmin(() => new Response(archive, { headers: { "content-type": "application/x-zip-compressed" } }));

    const result = await callTool("garmin_get_activity_fit", { activityId: 123, includeRecords: true, maxRecords: 50 });
    const decoded = JSON.parse(result.content.at(-1)!.text);

    expect(decoded.fileName).toBe("123_ACTIVITY.fit");
    expect(decoded.sessions[0]).toMatchObject({ sport: "running", totalDistance: 1800, avgHeartRate: 140 });
    expect(decoded.laps).toHaveLength(1);
    expect(decoded.recordCount).toBe(600);
    // 3 m/s for 600 s: one full kilometre and an 800 m remainder, at 5:33/km.
    expect(decoded.distanceSplits).toEqual([
      { split: 1, distanceMeters: 1000, seconds: 333, pacePerKm: "5:33", avgHeartRate: 140 },
      { split: 2, distanceMeters: 797, seconds: 266, pacePerKm: "5:33", avgHeartRate: 140 },
    ]);
    const { columns, rows } = decoded.records;
    expect(columns).toEqual(["elapsedSeconds", "distance", "heartRate", "lat", "lon"]);
    expect(rows).toHaveLength(50);
    expect(rows.at(-1)[0]).toBe(599);
    expect(rows[0][columns.indexOf("lat")]).toBeCloseTo(48.8584, 4);
    expect(rows[0][columns.indexOf("lon")]).toBeCloseTo(2.2945, 4);
  });

  it("explains archives without FIT data", async () => {
    garmin = mockGarmin(() => new Response(zipSync({ "activity.gpx": new TextEncoder().encode("<gpx/>") })));
    const result = await callTool("garmin_get_activity_fit", { activityId: 123 });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/no FIT data/);
  });
});

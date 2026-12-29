import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CAMERAS } from "../lib/camera/cameras";
import { CAMERA_KEY, type Reading } from "../lib/camera/state";
import { SNAPSHOT_KEY, type Snapshot } from "../lib/snapshot/schema";
import { CAMERA_CRON, runCameraJob } from "./camera-job";

const NOW = new Date("2026-12-29T12:17:00+09:00");
const minutesBefore = (minutes: number, from = NOW) => new Date(from.getTime() - minutes * 60_000);
const FIRST = CAMERAS[0];

const snapshot = (sun: { sunrise: string | null; sunset: string | null }): Snapshot => ({
  writtenAt: NOW.toISOString(),
  lakes: [],
  observations: [],
  observationsCheckedAt: null,
  spots: { cameras: [], candidates: [], cameraCheckedAt: null },
  ...sun,
});
const DAY = snapshot({ sunrise: "2026-12-29T06:50:00+09:00", sunset: "2026-12-29T16:37:00+09:00" });

const reading = (cameraId: string, imageUpdatedAt: Date, extra: Partial<Reading> = {}): Reading => ({
  cameraId,
  imageUpdatedAt: imageUpdatedAt.toISOString(),
  judgedAt: imageUpdatedAt.toISOString(),
  status: "judged",
  problem: null,
  cover: "none",
  grade: "perfect",
  ...extra,
});

function fakeKv(options: { snapshot?: Snapshot | null; readings?: Reading[]; readError?: boolean; writeError?: boolean } = {}) {
  const stored = new Map<string, unknown>();
  if (options.snapshot !== null) stored.set(SNAPSHOT_KEY, options.snapshot ?? DAY);
  if (options.readings) stored.set(CAMERA_KEY, options.readings);
  const put = vi.fn(async (key: string, value: string) => {
    if (options.writeError) throw new Error("kv write down");
    stored.set(key, JSON.parse(value));
  });
  const kv = {
    async get(key: string) {
      if (options.readError && key === CAMERA_KEY) throw new Error("kv read down");
      return stored.get(key) ?? null;
    },
    put,
  } as unknown as KVNamespace;
  return { kv, put, readings: () => stored.get(CAMERA_KEY) as Reading[] };
}

const answer = (grade: string) => ({
  model: "gpt-6.2-sol",
  status: "completed",
  usage: { input_tokens: 100, output_tokens: 10 },
  output: [{ content: [{ type: "output_text", text: JSON.stringify({ usable: true, problem: null, cover: "summit", grade }) }] }],
});

// 이미지 서버에는 HEAD만, OpenAI에는 POST만 간다. 다른 요청은 테스트를 깨뜨린다.
function stubFetch(options: { head?: (url: string, nth: number) => Response; judge?: (imageUrl: string) => Response } = {}) {
  const heads = new Map<string, number>();
  const judged: string[] = [];
  const sent: string[] = [];
  const inFlight = { now: 0, max: 0 };
  const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "https://api.openai.com/v1/responses") {
      // 캐시를 피하려고 붙인 t를 떼고 본다. 떼기 전 주소는 sent에 남긴다.
      const imageUrl = new URL(JSON.parse(String(init?.body)).input[0].content[0].image_url as string);
      sent.push(String(imageUrl));
      imageUrl.searchParams.delete("t");
      judged.push(String(imageUrl));
      inFlight.now += 1;
      inFlight.max = Math.max(inFlight.max, inFlight.now);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight.now -= 1;
      return options.judge?.(String(imageUrl)) ?? Response.json(answer("cloudy"));
    }
    if (init?.method !== "HEAD") throw new Error(`unexpected fetch ${init?.method} ${url}`);
    const nth = (heads.get(url) ?? 0) + 1;
    heads.set(url, nth);
    return options.head?.(url, nth) ?? photo(minutesBefore(5));
  });
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock, judged, sent, inFlight };
}

const photo = (updatedAt: Date | null, header = "Last-Modified") =>
  new Response(null, { headers: { "Content-Type": "image/jpeg", ...(updatedAt && { [header]: updatedAt.toUTCString() }) } });

const env = (kv: KVNamespace) => ({ SNAPSHOT_KV: kv, OPENAI_API_KEY: "sk-test", DATABASE_URL: "postgresql://test" });

let log: ReturnType<typeof vi.spyOn>;
const lastLog = () => JSON.parse(String(log.mock.calls.at(-1)?.[0]));
beforeEach(() => {
  log = vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("CAMERA_CRON", () => {
  it("is registered in wrangler.jsonc on a minute no other job uses", () => {
    const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
    expect(config.triggers.crons).toContain(CAMERA_CRON);
    const minute = Number(CAMERA_CRON.split(" ")[0]);
    expect(minute % 5).not.toBe(0);
    expect(minute).not.toBe(1);
  });
});

describe("runCameraJob", () => {
  it.each([
    ["at night", DAY, new Date("2026-12-29T20:17:00+09:00"), "sk-test", "night"],
    ["without a snapshot", null, NOW, "sk-test", "no-sun-times"],
    ["without sun times", snapshot({ sunrise: null, sunset: null }), NOW, "sk-test", "no-sun-times"],
    ["with unreadable sun times", snapshot({ sunrise: "", sunset: "" }), NOW, "sk-test", "no-sun-times"],
    // 스냅샷 작업이 어제 멈췄다. 밤이라고 적으면 진짜 이유가 가려진다.
    ["with yesterday's sun times", snapshot({ sunrise: "2026-12-28T06:50:00+09:00", sunset: "2026-12-28T16:36:00+09:00" }), NOW, "sk-test", "no-sun-times"],
    ["without a key", DAY, NOW, undefined, "no-key"],
  ])("never calls out %s", async (_name, snap, now, key, skipped) => {
    const { fetchMock } = stubFetch();
    const { kv, put } = fakeKv({ snapshot: snap });
    await runCameraJob({ ...env(kv), OPENAI_API_KEY: key }, now, vi.fn());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(lastLog()).toMatchObject({ event: "camera", written: false, skipped });
  });

  it("stores a fresh judgement for each camera and saves the same facts", async () => {
    stubFetch({ head: (url) => photo(minutesBefore(5), url === FIRST.imageUrl ? "X-Cam-Time" : "Last-Modified") });
    const { kv, readings } = fakeKv();
    const save = vi.fn(async () => {});
    await runCameraJob(env(kv), NOW, save);
    expect(readings()).toEqual(
      CAMERAS.map((camera) => ({
        cameraId: camera.id,
        imageUpdatedAt: minutesBefore(5).toISOString(),
        judgedAt: NOW.toISOString(),
        status: "judged",
        problem: null,
        cover: "summit",
        grade: "cloudy",
      })),
    );
    expect(save).toHaveBeenCalledWith(
      "postgresql://test",
      CAMERAS.map((camera) =>
        expect.objectContaining({ cameraId: camera.id, lake: camera.lake, imageUpdatedAt: minutesBefore(5), judgedAt: NOW, model: "gpt-6.2-sol" }),
      ),
    );
  });

  it.each([
    ["frozen", minutesBefore(31)],
    ["undated", null],
    ["future-dated", minutesBefore(-6)],
  ])("never grades a %s photo, even after a good one", async (_name, updatedAt) => {
    const { judged } = stubFetch({ head: () => photo(updatedAt) });
    const { kv, readings } = fakeKv({ readings: [reading(FIRST.id, minutesBefore(31))] });
    const save = vi.fn();
    await runCameraJob(env(kv), NOW, save);
    expect(judged).toEqual([]);
    expect(readings()).toHaveLength(CAMERAS.length);
    for (const entry of readings()) expect(entry).toMatchObject({ status: "stale", grade: null, cover: null });
    expect(save).not.toHaveBeenCalled();
  });

  it("waits when the photo was taken before sunrise", async () => {
    const morning = new Date("2026-12-29T07:02:00+09:00");
    const { judged } = stubFetch({ head: () => photo(minutesBefore(18, morning)) });
    const { kv, readings } = fakeKv();
    await runCameraJob(env(kv), morning, vi.fn());
    expect(judged).toEqual([]);
    expect(readings()).toEqual([]);
  });

  it("does not pay twice for the same photo", async () => {
    const { judged } = stubFetch();
    const before = reading(FIRST.id, minutesBefore(5));
    const { kv, readings } = fakeKv({ readings: [before] });
    await runCameraJob(env(kv), NOW, vi.fn(async () => {}));
    expect(judged).not.toContain(FIRST.imageUrl);
    expect(readings()).toContainEqual(before);
  });

  it("discards the answer when a stalled camera came back meanwhile", async () => {
    stubFetch({ head: (url, nth) => photo(minutesBefore(url !== FIRST.imageUrl ? 5 : nth === 1 ? 20 : 0)) });
    const before = reading(FIRST.id, minutesBefore(60));
    const { kv, readings } = fakeKv({ readings: [before] });
    const save = vi.fn<(url: string, rows: readonly { cameraId: string }[]) => Promise<void>>(async () => {});
    await runCameraJob(env(kv), NOW, save);
    expect(readings()).toContainEqual(before);
    expect(save.mock.calls[0][1].map((row) => row.cameraId)).not.toContain(FIRST.id);
    // 버려도 돈은 들었다. 이번에 매기지 않은 등급은 이번 것과 구분한다.
    expect(lastLog()).toMatchObject({ judged: CAMERAS.length - 1, inputTokens: 100 * CAMERAS.length, errors: [`${FIRST.id}: photo changed while judging`] });
    expect(lastLog().results[0]).toBe(`${FIRST.id}:perfect(previous)`);
  });

  // 제공자들은 1~10분마다 사진을 바꾼다. 이것까지 버리면 기록이 자주 빈다.
  it("keeps the answer when the photo was replaced on schedule", async () => {
    stubFetch({ head: (_url, nth) => photo(minutesBefore(nth === 2 ? 2 : 12)) });
    const { kv, readings } = fakeKv();
    await runCameraJob(env(kv), NOW, vi.fn(async () => {}));
    expect(readings()).toHaveLength(CAMERAS.length);
    expect(readings()[0]).toMatchObject({ grade: "cloudy", imageUpdatedAt: minutesBefore(12).toISOString() });
  });

  it("keeps the previous reading of one failed camera and still judges the others", async () => {
    stubFetch({ judge: (url) => (url === FIRST.imageUrl ? Response.json({}, { status: 429 }) : Response.json(answer("cloudy"))) });
    const before = reading(FIRST.id, minutesBefore(60));
    const { kv, readings } = fakeKv({ readings: [before] });
    await runCameraJob(env(kv), NOW, vi.fn(async () => {}));
    expect(readings()).toContainEqual(before);
    expect(readings().filter((entry) => entry.grade === "cloudy")).toHaveLength(CAMERAS.length - 1);
    expect(lastLog().errors).toEqual([`${FIRST.id}: openai 429`]);
  });

  it("keeps every previous reading and leaves the database asleep when the budget runs out", async () => {
    stubFetch({ judge: () => Response.json({ error: { code: "credit_balance_exhausted" } }, { status: 429 }) });
    const before = CAMERAS.map((camera) => reading(camera.id, minutesBefore(60)));
    const { kv, readings } = fakeKv({ readings: before });
    const save = vi.fn();
    await runCameraJob(env(kv), NOW, save);
    expect(readings()).toEqual(before);
    expect(save).not.toHaveBeenCalled();
    expect(lastLog().errors).toHaveLength(CAMERAS.length);
  });

  it("skips the run when the previous readings cannot be read", async () => {
    const { fetchMock } = stubFetch();
    const { kv, put } = fakeKv({ readError: true });
    await runCameraJob(env(kv), NOW, vi.fn());
    expect(fetchMock).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(lastLog()).toMatchObject({ skipped: "kv-read" });
  });

  it("writes the page and the history independently", async () => {
    stubFetch();
    const save = vi.fn(async () => {});
    await runCameraJob(env(fakeKv({ writeError: true }).kv), NOW, save);
    expect(save).toHaveBeenCalledOnce();
    expect(lastLog()).toMatchObject({ written: false, saved: true });

    stubFetch();
    const { kv, readings } = fakeKv();
    await runCameraJob(env(kv), NOW, async () => {
      throw new Error("neon down");
    });
    expect(readings()).toHaveLength(CAMERAS.length);
    expect(lastLog()).toMatchObject({ written: true, saved: false });
  });

  // 운영에서는 엣지가 .jpg를 캐시해 한 시간 전 사진 시각을 돌려줄 수 있다. 로컬에서는 드러나지 않는다.
  it("bypasses caches on the way to the photo", async () => {
    const { fetchMock, sent } = stubFetch();
    await runCameraJob(env(fakeKv().kv), NOW, vi.fn(async () => {}));
    const heads = fetchMock.mock.calls.filter(([, init]) => init?.method === "HEAD");
    expect(heads.every(([, init]) => init?.cache === "no-store")).toBe(true);
    for (const url of sent) expect(new URL(url).searchParams.get("t")).toBe(String(minutesBefore(5).getTime()));
  });

  // 워커는 응답을 기다리는 연결을 여섯 개까지만 연다. 넘치면 줄을 서는 동안 제한 시간이 흐른다.
  it("judges at most five cameras at a time", async () => {
    const { inFlight } = stubFetch();
    await runCameraJob(env(fakeKv().kv), NOW, vi.fn(async () => {}));
    expect(inFlight.max).toBeLessThanOrEqual(5);
  });

  it("keeps the valid readings when one stored entry has an old shape", async () => {
    stubFetch({ judge: () => Response.json({}, { status: 429 }) });
    const before = reading(CAMERAS[1].id, minutesBefore(60));
    const { kv, readings } = fakeKv({ readings: [{ ...reading(FIRST.id, minutesBefore(60)), cover: "renamed" } as unknown as Reading, before] });
    await runCameraJob(env(kv), NOW, vi.fn());
    expect(readings()).toEqual([before]);
  });

  it("drops readings of cameras no longer listed", async () => {
    stubFetch();
    const { kv, readings } = fakeKv({ readings: [reading("removed-camera", minutesBefore(10))] });
    await runCameraJob(env(kv), NOW, vi.fn(async () => {}));
    expect(readings().map((entry) => entry.cameraId)).toEqual(CAMERAS.map((camera) => camera.id));
  });
});

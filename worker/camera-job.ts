import { CAMERAS, type StillCamera } from "../lib/camera/cameras";
import { JUDGE_MODEL, judgeImage, PROMPT_VERSION, type CameraJudgement } from "../lib/camera/judge";
import { readReadings, writeReadings, type Reading } from "../lib/camera/state";
import { insertJudgements } from "../lib/db/camera";
import { createDb, describeError } from "../lib/db/client";
import { readSnapshot } from "../lib/snapshot/store";
import { isDaylight } from "../lib/view";

// wrangler.jsonc의 triggers.crons에 같은 문자열이 있어야 돈다. 17분으로 둔 이유는 설계 문서(2026-12-29) "예약 작업"에 있다.
export const CAMERA_CRON = "17 * * * *";
export const STALE_PHOTO_MS = 30 * 60 * 1000;
export const FUTURE_PHOTO_MS = 5 * 60 * 1000;
// 제공자들은 1~10분마다 사진을 바꾼다. 판정하는 사이 그만큼 새로워지는 것은 등급과 시간대에 영향이 없다.
export const PHOTO_DRIFT_MS = 15 * 60 * 1000;
const HEAD_TIMEOUT_MS = 10_000;
const JUDGE_TIMEOUT_MS = 60_000;
// 스냅샷은 일출·일몰을 5분마다 새로 쓴다. 일몰이 이보다 오래됐으면 밤이 아니라 스냅샷 작업이 멈춘 것이다.
const OLD_SUNSET_MS = 12 * 60 * 60 * 1000;
// 워커는 한 실행에서 응답을 기다리는 연결을 여섯 개까지만 연다. 넘치면 줄을 서는 동안에도 제한 시간이 흐른다.
const CONCURRENCY = 5;

export type CameraEnv = { SNAPSHOT_KV: KVNamespace; OPENAI_API_KEY?: string; DATABASE_URL?: string };
type Save = (databaseUrl: string, rows: readonly CameraJudgement[]) => Promise<void>;
type Tokens = { inputTokens: number; outputTokens: number };
type Outcome = { reading: Reading | null; row?: CameraJudgement; tokens?: Tokens; error?: string };

export async function saveJudgements(databaseUrl: string, rows: readonly CameraJudgement[]): Promise<void> {
  await insertJudgements(createDb(databaseUrl), rows);
}

// 사진을 내려받지 않고 시각만 본다. 이미지 본문을 다루면 무료 플랜의 CPU 한도에 걸린다.
// Fujiyama.TV는 Last-Modified 대신 X-Cam-Time을 준다.
// MLIT와 KTV는 Cache-Control을 주지 않아, no-store가 없으면 Cloudflare 엣지가 .jpg의 옛 응답을 몇 시간 돌려줄 수 있다.
async function photoTimeOf(camera: StillCamera): Promise<Date | null> {
  const response = await fetch(camera.imageUrl, { method: "HEAD", cache: "no-store", signal: AbortSignal.timeout(HEAD_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`image ${response.status}`);
  if (!response.headers.get("Content-Type")?.startsWith("image/")) throw new Error("not an image");
  const time = new Date(response.headers.get("Last-Modified") ?? response.headers.get("X-Cam-Time") ?? "");
  return Number.isNaN(time.getTime()) ? null : time;
}

// 주소가 늘 같아서 OpenAI 쪽 캐시가 옛 사진을 줄 수 있다. 사진 시각을 붙여 새 주소로 만든다. 세 제공자 모두 t를 무시한다(2026-12-29 확인).
function freshUrl(camera: StillCamera, updatedAt: Date): string {
  const url = new URL(camera.imageUrl);
  url.searchParams.set("t", String(updatedAt.getTime()));
  return String(url);
}

async function readCamera(
  camera: StillCamera,
  previous: Reading | null,
  context: { now: Date; apiKey: string; sunrise: string | null; sunset: string | null },
): Promise<Outcome> {
  const { now, apiKey, sunrise, sunset } = context;
  const base = { cameraId: camera.id, judgedAt: now.toISOString() };
  const updatedAt = await photoTimeOf(camera);
  const age = updatedAt === null ? Number.NaN : now.getTime() - updatedAt.getTime();

  // 같은 사진인지보다 먼저 본다. 순서를 바꾸면 멈춘 카메라가 옛 등급을 계속 들고 있는다.
  if (updatedAt === null || age > STALE_PHOTO_MS || age < -FUTURE_PHOTO_MS) {
    return {
      reading: { ...base, imageUpdatedAt: updatedAt?.toISOString() ?? null, status: "stale", problem: null, cover: null, grade: null },
    };
  }
  if (!isDaylight(updatedAt, sunrise, sunset)) return { reading: previous };
  const imageUpdatedAt = updatedAt.toISOString();
  if (previous?.imageUpdatedAt === imageUpdatedAt && previous.status !== "stale") return { reading: previous };

  const { judgement, model, ...tokens } = await judgeImage(
    { imageUrl: freshUrl(camera, updatedAt), clearView: camera.clearView },
    apiKey,
    AbortSignal.timeout(JUDGE_TIMEOUT_MS),
  );
  // AI가 어느 사진을 받아 갔는지 알 수 없다. 멈췄던 카메라가 그 사이 되살아났으면 시각과 등급이 어긋나므로 버린다. 돈은 들었으므로 토큰은 센다.
  const latest = await photoTimeOf(camera);
  if (latest === null || Math.abs(latest.getTime() - updatedAt.getTime()) > PHOTO_DRIFT_MS) {
    return { reading: previous, tokens, error: "photo changed while judging" };
  }

  const { usable, problem, cover, grade } = judgement;
  return {
    reading: { ...base, imageUpdatedAt, status: usable ? "judged" : "unusable", problem, cover, grade },
    row: { cameraId: camera.id, lake: camera.lake, imageUpdatedAt: updatedAt, judgedAt: now, judgement, model, promptVersion: PROMPT_VERSION },
    tokens,
  };
}

export async function runCameraJob(env: CameraEnv, now: Date, save: Save = saveJudgements): Promise<void> {
  const log = (result: Record<string, unknown>) => console.log(JSON.stringify({ event: "camera", ...result }));
  const skip = (skipped: string) => log({ written: false, skipped });

  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) return skip("no-key");
  const { sunrise = null, sunset = null } = (await readSnapshot(env.SNAPSHOT_KV)) ?? {};
  if (Number.isNaN(Date.parse(sunrise ?? "")) || Number.isNaN(Date.parse(sunset ?? ""))) return skip("no-sun-times");
  if (now.getTime() - Date.parse(sunset ?? "") > OLD_SUNSET_MS) return skip("no-sun-times");
  if (!isDaylight(now, sunrise, sunset)) return skip("night");

  let previous: Reading[];
  try {
    previous = await readReadings(env.SNAPSHOT_KV);
  } catch {
    return skip("kv-read");
  }
  const previousOf = (camera: StillCamera) => previous.find((reading) => reading.cameraId === camera.id) ?? null;

  const errors: string[] = [];
  const outcomes: Outcome[] = [];
  const queue = [...CAMERAS.entries()];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [index, camera] = next;
        outcomes[index] = await readCamera(camera, previousOf(camera), { now, apiKey, sunrise, sunset }).catch((error) => ({
          reading: previousOf(camera),
          error: describeError(error),
        }));
        if (outcomes[index].error) errors.push(`${camera.id}: ${outcomes[index].error}`);
      }
    }),
  );
  const readings = outcomes.flatMap((outcome) => outcome.reading ?? []);
  const rows = outcomes.flatMap((outcome) => outcome.row ?? []);

  // 한쪽이 실패해도 다른 쪽은 쓴다. 다시 시도하지 않는다.
  const attempt = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
      return true;
    } catch (error) {
      errors.push(`${name}: ${describeError(error)}`);
      return false;
    }
  };
  const written = await attempt("kv", () => writeReadings(env.SNAPSHOT_KV, readings));
  // 새 판정이 없으면 부르지 않아 Neon을 깨우지 않는다.
  const { DATABASE_URL: databaseUrl } = env;
  const saved = databaseUrl !== undefined && rows.length > 0 && (await attempt("neon", () => save(databaseUrl, rows)));

  const sum = (pick: (tokens: Tokens) => number) => outcomes.reduce((acc, { tokens }) => acc + (tokens ? pick(tokens) : 0), 0);
  log({
    written,
    saved,
    model: JUDGE_MODEL,
    results: readings.map(
      ({ cameraId, grade, problem, status, judgedAt }) =>
        `${cameraId}:${grade ?? problem ?? status}${judgedAt === now.toISOString() ? "" : "(previous)"}`,
    ),
    judged: rows.length,
    inputTokens: sum((tokens) => tokens.inputTokens),
    outputTokens: sum((tokens) => tokens.outputTokens),
    errors,
  });
}

import { z } from "zod";
import { VISIBILITY_GRADES } from "../visibility";
import { COVERS, PROBLEMS } from "./judge";

// 스냅샷과 키를 나눈다. 두 예약 작업이 한 키를 읽고 고쳐 쓰면 서로의 값을 덮는다.
export const CAMERA_KEY = "camera:v1";
export const CAMERA_TTL_SECONDS = 24 * 60 * 60;

const readingSchema = z.object({
  cameraId: z.string(),
  imageUpdatedAt: z.string().datetime().nullable(),
  judgedAt: z.string().datetime(),
  // stale은 사진이 오래됐거나 시각이 이상해 AI에 묻지 않은 것이다.
  status: z.enum(["judged", "unusable", "stale"]),
  problem: z.enum(PROBLEMS).nullable(),
  cover: z.enum(COVERS).nullable(),
  grade: z.enum(VISIBILITY_GRADES).nullable(),
});

export type Reading = z.infer<typeof readingSchema>;

// KV 오류는 그대로 던진다. 빈 목록으로 돌려주면 예약 작업이 다른 카메라의 결과까지 지우고 덮어쓴다.
export async function readReadings(kv: KVNamespace): Promise<Reading[]> {
  const stored = await kv.get(CAMERA_KEY, "json");
  if (!Array.isArray(stored)) return [];
  // 하나씩 본다. 형식이 바뀐 결과 하나 때문에 나머지까지 버리지 않게 한다.
  return stored.flatMap((entry) => {
    const result = readingSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  });
}

export async function writeReadings(kv: KVNamespace, readings: readonly Reading[]): Promise<void> {
  await kv.put(CAMERA_KEY, JSON.stringify(readings), { expirationTtl: CAMERA_TTL_SECONDS });
}

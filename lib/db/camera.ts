import { asc, desc, sql } from "drizzle-orm";
import type { CameraJudgement } from "../camera/judge";
import type { VisibilityGrade } from "../visibility";
import type { Db } from "./client";
import { cameraJudgement, humanReport } from "./schema";

// 같은 사진을 다시 판정해도 먼저 쓴 값을 둔다. 예약 작업이 겹쳐 돌아도 안전하다.
export async function insertJudgements(db: Db, rows: readonly CameraJudgement[]): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(cameraJudgement)
    .values(rows.map(({ judgement, ...row }) => ({ ...row, ...judgement })))
    .onConflictDoNothing();
}

// 통계처럼 같은 호수·같은 시간대의 가장 늦은 사람 실측을 붙인다.
export async function recentJudgements(db: Db, limit: number) {
  return db
    .select({
      cameraId: cameraJudgement.cameraId,
      imageUpdatedAt: cameraJudgement.imageUpdatedAt,
      grade: cameraJudgement.grade,
      problem: cameraJudgement.problem,
      cover: cameraJudgement.cover,
      humanGrade: sql<VisibilityGrade | null>`(
        select ${humanReport.grade} from ${humanReport}
        where ${humanReport.place} = ${cameraJudgement.lake}
          and date_trunc('hour', ${humanReport.observedAt}) = date_trunc('hour', ${cameraJudgement.imageUpdatedAt})
        order by ${humanReport.observedAt} desc, ${humanReport.id} desc
        limit 1
      )`,
    })
    .from(cameraJudgement)
    .orderBy(desc(cameraJudgement.imageUpdatedAt), asc(cameraJudgement.cameraId))
    .limit(limit);
}

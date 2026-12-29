import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CameraJudgement } from "../camera/judge";
import type { VisibilityGrade } from "../visibility";
import { insertJudgements, recentJudgements } from "./camera";
import type { Db } from "./client";
import * as schema from "./schema";

const pglite = drizzle(new PGlite(), { schema });
const db = pglite as unknown as Db;

const at = (time: string) => new Date(`2026-12-29T${time}:00+09:00`);
const judged = (grade: VisibilityGrade, extra: Partial<CameraJudgement> = {}): CameraJudgement => ({
  cameraId: "lakeside",
  lake: "kawaguchiko",
  imageUpdatedAt: at("12:10"),
  judgedAt: at("12:17"),
  judgement: { usable: true, problem: null, cover: "summit", grade },
  model: "gpt-6.2-sol",
  promptVersion: 3,
  ...extra,
});

beforeAll(async () => {
  await migrate(pglite, { migrationsFolder: "drizzle" });
});
beforeEach(async () => {
  await pglite.delete(schema.cameraJudgement);
  await pglite.delete(schema.humanReport);
});

describe("camera judgements", () => {
  it("keeps the first judgement of the same photo", async () => {
    await insertJudgements(db, [judged("cloudy")]);
    await insertJudgements(db, [judged("perfect")]);
    expect((await recentJudgements(db, 10)).map((row) => row.grade)).toEqual(["cloudy"]);
  });

  it("pairs a lake judgement with the latest human report of the same hour, without multiplying rows", async () => {
    await insertJudgements(db, [judged("cloudy"), judged("bad", { cameraId: "inland", lake: null })]);
    await pglite.insert(schema.humanReport).values([
      { place: "kawaguchiko", observedAt: at("12:05"), grade: "bad" },
      { place: "kawaguchiko", observedAt: at("12:50"), grade: "clear" },
      { place: "kawaguchiko", observedAt: at("13:01"), grade: "perfect" },
    ]);
    const rows = await recentJudgements(db, 10);
    expect(rows.map(({ cameraId, humanGrade }) => ({ cameraId, humanGrade }))).toEqual([
      { cameraId: "inland", humanGrade: null },
      { cameraId: "lakeside", humanGrade: "clear" },
    ]);
  });

  it("records why a photo could not be judged", async () => {
    const judgement = { usable: false, problem: "maintenance", cover: null, grade: null } as const;
    await insertJudgements(db, [{ ...judged("bad"), judgement }]);
    expect(await recentJudgements(db, 10)).toMatchObject([{ grade: null, problem: "maintenance", imageUpdatedAt: at("12:10") }]);
  });
});

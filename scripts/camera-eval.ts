// 과거 사진으로 AI 가시성 판정을 검증한다. 로컬에서 실행한다. 순서와 통과 기준은 설계 문서(2026-12-29) "검증"에 있다.
//   pnpm camera:eval pick [등급별 개수]   예보 등급이 섞이게 사진을 골라 받는다 (.env.local의 DATABASE_URL)
//   pnpm camera:eval label [등급,등급]    브라우저에서 등급을 매긴다. 등급을 주면 지금 그 등급인 사진만 다시 매긴다
//   pnpm camera:eval run <모델>           같은 사진을 AI가 판정하고 대조한다 (.env.local의 OPENAI_API_KEY)
//   pnpm camera:eval probe <모델>         운영 카메라와 이상 사진을 한 번씩 판정한다
// 사진 출처: 環境省 インターネット自然研究所(公共データ利用規約 1.0). work/는 커밋되지 않는다.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { CAMERAS } from "../lib/camera/cameras";
import { evaluate, type LabeledPair } from "../lib/camera/evaluate";
import {
  buildPrompt,
  judgeImage,
  JUDGE_MODEL,
  JudgeAnswerError,
  OpenAiError,
  PROMPT_VERSION,
  type Judgement,
  type JudgeTarget,
} from "../lib/camera/judge";
import { createDb, describeError } from "../lib/db/client";
import { GRADE_DESCRIPTION, GRADE_LABEL, VISIBILITY_GRADES, type VisibilityGrade } from "../lib/visibility";
import { requireDatabaseUrl } from "./env";

const DIR = join("work", "camera-eval");
const PHOTO_DIR = join(DIR, "photos");
const PHOTOS_FILE = join(DIR, "photos.json");
const LABELS_FILE = join(DIR, "labels.json");
const LABEL_PORT = 4599;
const FIRST_DAY = "2026-10-01";
const CLEAR_VIEW = "숲 위로 정상과 산허리가 크게 보인다";
const JUDGE_TIMEOUT_MS = 90_000;
const CONCURRENCY = 4;

// 100만 토큰당 달러. https://developers.openai.com/api/docs/pricing (2026-12-29)
const PRICES: Record<string, { input: number; output: number }> = {
  "gpt-6-luna": { input: 0.1, output: 0.5 },
  "gpt-6.1-terra": { input: 1, output: 5 },
  "gpt-6.2-sol": { input: 2, output: 10 },
  "gpt-6.3-astra": { input: 8, output: 40 },
};
// 카메라 10대 기준: 평균 달 하루 12회 × 30일, 낮이 가장 긴 달 하루 15회 × 31일
const AVERAGE_MONTH = 3_600;
const LONGEST_MONTH = 4_650;

type Photo = { id: string; forecast: VisibilityGrade };
type Labels = Record<string, VisibilityGrade | "unusable">;
type Answer = { judgement: Judgement; inputTokens: number; outputTokens: number } | { invalid: string };
type ResultFile = { model: string; promptVersion: number; prompt: string; answers: Record<string, Answer> };

const labelsSchema = z.record(z.string(), z.enum([...VISIBILITY_GRADES, "unusable"]));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
// 쓰는 도중에 꺼져도 사람이 매긴 등급이 잘리지 않게 새 파일로 쓰고 바꿔 넣는다.
function writeJson(file: string, value: unknown) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}

function fail(message: string): never {
  console.error(`[camera-eval] ${message}`);
  process.exit(1);
}

// id는 일본 시각 YYYYMMDDHH다.
const archiveUrl = (id: string) =>
  `https://www.sizenken.biodic.go.jp/camera_img/117_c/image/${id.slice(0, 4)}/${id.slice(4, 6)}/${id.slice(6, 8)}/NCS${id}000000.jpg`;

function requirePhotos(): Photo[] {
  if (!existsSync(PHOTOS_FILE)) fail("사진이 없다. 먼저 pnpm camera:eval pick");
  return readJson<Photo[]>(PHOTOS_FILE);
}

function requireApiKey(): string {
  try {
    process.loadEnvFile(".env.local");
  } catch {}
  return process.env.OPENAI_API_KEY || fail("OPENAI_API_KEY가 없다 (.env.local)");
}

async function pick(perGradeArg: string | undefined) {
  if (existsSync(PHOTOS_FILE) && perGradeArg === undefined) {
    fail(`사진 ${requirePhotos().length}장이 이미 있다. 받다 끊겼으면 pick 12로 이어 하고, 더 고르려면 더 큰 수를 준다`);
  }
  const perGrade = perGradeArg === undefined ? 12 : Number(perGradeArg);
  if (!Number.isInteger(perGrade) || perGrade < 1) fail("등급별 개수는 1 이상의 정수다");

  const db = createDb(requireDatabaseUrl("camera-eval"));
  const result = await db.execute(sql`
    select to_char(time at time zone 'Asia/Tokyo', 'YYYYMMDDHH24') as id, grade::text as forecast
    from weather_hourly
    where point = 'kawaguchiko' and daylight and grade is not null
      and time >= ${`${FIRST_DAY}T00:00:00+09:00`}::timestamptz
      and time < date_trunc('day', now() at time zone 'Asia/Tokyo') at time zone 'Asia/Tokyo'
    order by md5(time::text)
  `);
  const candidates = z.array(z.object({ id: z.string().regex(/^\d{10}$/), forecast: z.enum(VISIBILITY_GRADES) })).parse(result.rows);

  mkdirSync(PHOTO_DIR, { recursive: true });
  const photos = existsSync(PHOTOS_FILE) ? readJson<Photo[]>(PHOTOS_FILE) : [];
  // regrade로 DB의 등급이 바뀌면 이미 받은 사진이 다른 등급의 후보로 다시 나온다.
  const picked = new Set(photos.map((photo) => photo.id));
  for (const grade of VISIBILITY_GRADES) {
    const days = new Set(photos.filter((photo) => photo.forecast === grade).map((photo) => photo.id.slice(0, 8)));
    for (const candidate of candidates) {
      if (days.size >= perGrade) break;
      if (candidate.forecast !== grade || picked.has(candidate.id) || days.has(candidate.id.slice(0, 8))) continue;
      const response = await fetch(archiveUrl(candidate.id), { signal: AbortSignal.timeout(20_000) });
      await sleep(1_000);
      if (response.status === 404) continue;
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) fail(`${archiveUrl(candidate.id)} ${response.status}`);
      writeFileSync(join(PHOTO_DIR, `${candidate.id}.jpg`), Buffer.from(await response.arrayBuffer()));
      photos.push(candidate);
      picked.add(candidate.id);
      days.add(candidate.id.slice(0, 8));
      writeJson(PHOTOS_FILE, photos);
    }
    console.log(`[camera-eval] 예보 ${GRADE_LABEL[grade]}: ${days.size}장`);
  }
  console.log(`[camera-eval] 모두 ${photos.length}장`);
}

// 예보 등급을 화면에 보내지 않는다. 보이면 사람의 등급이 거기에 끌려간다.
function labelPage(ids: string[], labels: Labels): string {
  const buttons = [
    ...VISIBILITY_GRADES.map((grade) => ({ value: grade as string, label: GRADE_LABEL[grade], hint: GRADE_DESCRIPTION[grade] })),
    { value: "unusable", label: "판정 불가", hint: "어둡거나, 렌즈가 가렸거나, 화면이 깨져서 가를 수 없다" },
  ];
  return `<!doctype html><html lang="ko"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>사진 등급 매기기</title>
<style>body{font-family:sans-serif;margin:0 auto;max-width:960px;padding:16px;background:#eaf1f2;color:#163341}
img{display:block;width:100%;max-height:64vh;object-fit:contain;background:#000;border-radius:12px}
.buttons{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin-top:12px}
button{font:inherit;padding:12px;border:1px solid #cbdde0;border-radius:12px;background:#fff;cursor:pointer;text-align:left}
button small{display:block;margin-top:4px;color:#58717b}button[aria-pressed=true]{border-color:#133f50;box-shadow:inset 0 0 0 2px #133f50}
nav{display:flex;justify-content:space-between;align-items:center;margin:12px 0}</style>
<nav><button id="prev">← 이전</button><strong id="count"></strong><button id="next">다음 →</button></nav>
<img id="photo" alt="등급을 매길 사진"><p>이 카메라에 맑은 날 보이는 범위: ${CLEAR_VIEW}. 숫자 키 1~6으로도 고를 수 있다.</p>
<div class="buttons" id="buttons"></div><p id="status" role="status"></p>
<script>
const ids=${JSON.stringify(ids)},labels=${JSON.stringify(labels)},options=${JSON.stringify(buttons)};
let i=Math.max(0,ids.findIndex((id)=>!labels[id])),saving=false;
const $=(id)=>document.getElementById(id);
options.forEach((o,n)=>{const b=document.createElement("button");b.dataset.value=o.value;b.append((n+1)+". "+o.label);
const s=document.createElement("small");s.textContent=o.hint;b.append(s);b.onclick=()=>choose(o.value);$("buttons").append(b)});
function draw(){$("photo").src="/photos/"+ids[i]+".jpg";const done=ids.filter((id)=>labels[id]).length;
$("count").textContent=(i+1)+" / "+ids.length+" (끝낸 사진 "+done+")";
if(done===ids.length)$("status").textContent="모두 끝났다. 창을 닫아도 된다.";
document.querySelectorAll("#buttons button").forEach((b)=>b.setAttribute("aria-pressed",String(labels[ids[i]]===b.dataset.value)))}
async function choose(value){if(saving)return;saving=true;const id=ids[i];
const r=await fetch("/labels",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id,value})}).catch(()=>null);saving=false;
if(!r||!r.ok){$("status").textContent="저장하지 못했다. 터미널이 켜져 있는지 확인한다.";return}
$("status").textContent="";labels[id]=value;if(i<ids.length-1)i++;draw()}
$("prev").onclick=()=>{if(!saving&&i>0)i--;draw()};$("next").onclick=()=>{if(!saving&&i<ids.length-1)i++;draw()};
document.onkeydown=(e)=>{if(e.repeat||e.ctrlKey||e.metaKey||e.altKey)return;const o=options[Number(e.key)-1];if(o)choose(o.value);else if(e.key==="ArrowLeft")$("prev").click();else if(e.key==="ArrowRight")$("next").click()};
draw();
</script></html>`;
}

function label(onlyArg: string | undefined) {
  // 고른 차례는 예보 등급 순서라 그대로 보여주면 등급이 짐작된다. 시각의 끝자리부터 비교해 섞는다.
  const reversed = (id: string) => [...id].reverse().join("");
  const parsed = z.array(z.enum(VISIBILITY_GRADES)).safeParse(onlyArg?.split(","));
  if (onlyArg !== undefined && !parsed.success) fail(`등급은 ${VISIBILITY_GRADES.join(", ")} 가운데 쉼표로 적는다`);
  const only = parsed.success ? parsed.data : null;
  const saved: Labels = existsSync(LABELS_FILE) ? labelsSchema.parse(readJson(LABELS_FILE)) : {};
  const ids = requirePhotos()
    .map((photo) => photo.id)
    .filter((id) => only === null || only.some((grade) => grade === saved[id]))
    .sort((a, b) => reversed(a).localeCompare(reversed(b)));
  if (ids.length === 0) fail("그 등급인 사진이 없다");
  const known = new Set(ids);
  // 다시 매길 때는 먼저 매긴 등급을 보여주지 않는다. 새로 누르기 전까지 파일의 값은 그대로다.
  const shown: Labels = only === null ? { ...saved } : {};
  const entrySchema = z.object({ id: z.string().refine((id) => known.has(id)), value: z.enum([...VISIBILITY_GRADES, "unusable"]) });

  // 다른 사이트가 자기 도메인을 127.0.0.1로 돌려 등급을 바꾸지 못하게 Host를 본다.
  const hosts = [`localhost:${LABEL_PORT}`, `127.0.0.1:${LABEL_PORT}`];
  const server = createServer((request, response) => {
    if (!hosts.includes(request.headers.host ?? "")) {
      response.writeHead(403).end();
      return;
    }
    const photo = /^\/photos\/(\d{10})\.jpg$/.exec(request.url ?? "")?.[1];
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(labelPage(ids, shown));
    } else if (request.method === "GET" && photo && known.has(photo) && existsSync(join(PHOTO_DIR, `${photo}.jpg`))) {
      response.writeHead(200, { "Content-Type": "image/jpeg" }).end(readFileSync(join(PHOTO_DIR, `${photo}.jpg`)));
    } else if (request.method === "POST" && request.url === "/labels" && request.headers["content-type"] === "application/json") {
      let text = "";
      request.on("data", (chunk) => (text += chunk));
      request.on("end", () => {
        try {
          const entry = entrySchema.parse(JSON.parse(text));
          shown[entry.id] = saved[entry.id] = entry.value;
          writeJson(LABELS_FILE, saved);
          response.writeHead(204).end();
        } catch {
          response.writeHead(400).end();
        }
      });
    } else {
      response.writeHead(404).end();
    }
  });
  server.on("error", (error) => fail(describeError(error)));
  server.listen(LABEL_PORT, "127.0.0.1", () => {
    console.log(`[camera-eval] http://localhost:${LABEL_PORT} 에서 ${ids.length}장에 등급을 매긴다. 누를 때마다 저장된다. 끝나면 Ctrl+C`);
    if (only !== null) console.log("[camera-eval] 다시 매기기는 끄면 진행 표시가 사라져 처음부터 다시 나온다. 매긴 등급은 남는다");
  });
}

// 쓸 수 없는 답은 invalid로 남겨 다시 묻지 않는다. 호출 자체의 실패는 던진다.
async function ask(target: JudgeTarget, apiKey: string, model: string): Promise<Answer> {
  try {
    const { judgement, inputTokens, outputTokens } = await judgeImage(target, apiKey, AbortSignal.timeout(JUDGE_TIMEOUT_MS), model);
    return { judgement, inputTokens, outputTokens };
  } catch (error) {
    if (error instanceof JudgeAnswerError) return { invalid: error.message };
    throw error;
  }
}

const describeAnswer = (answer: Answer) =>
  "invalid" in answer
    ? `버림 (${answer.invalid})`
    : answer.judgement.usable
      ? `${GRADE_LABEL[answer.judgement.grade]} / ${answer.judgement.cover}`
      : `판정 불가 / ${answer.judgement.problem}`;

function printCost(model: string, answers: Answer[]) {
  const paid = answers.filter((answer) => "judgement" in answer);
  if (paid.length === 0) return;
  const input = paid.reduce((acc, answer) => acc + answer.inputTokens, 0) / paid.length;
  const output = paid.reduce((acc, answer) => acc + answer.outputTokens, 0) / paid.length;
  console.log(`[camera-eval] 한 장 평균: 입력 ${Math.round(input)}, 출력 ${Math.round(output)} 토큰`);
  const price = PRICES[model];
  if (!price) return;
  const each = (input * price.input + output * price.output) / 1_000_000;
  const dollars = (count: number) => `$${(each * count).toFixed(2)}`;
  console.log(`[camera-eval] 비용(버린 답은 빼고): 지금까지 판정한 ${paid.length}장 ${dollars(paid.length)}, 평균 달 ${dollars(AVERAGE_MONTH)}, 가장 긴 달 ${dollars(LONGEST_MONTH)}`);
}

async function run(model: string) {
  const photos = requirePhotos();
  const apiKey = requireApiKey();
  const prompt = buildPrompt(CLEAR_VIEW);
  const file = join(DIR, `result-${model}-v${PROMPT_VERSION}.json`);
  const result: ResultFile = existsSync(file) ? readJson<ResultFile>(file) : { model, promptVersion: PROMPT_VERSION, prompt, answers: {} };
  if (result.prompt !== prompt) fail(`${file}의 질문이 지금과 다르다. PROMPT_VERSION을 올려라`);

  const queue = photos.filter((photo) => !(photo.id in result.answers));
  console.log(`[camera-eval] ${model} v${PROMPT_VERSION}: ${queue.length}장을 판정한다 (이미 한 것 ${photos.length - queue.length}장)`);
  // 400은 그 사진만의 문제다(주소를 읽지 못함). 멈추면 그 한 장 때문에 대조가 끝나지 않는다. 한도·키·네트워크는 멈춘다.
  const unread: string[] = [];
  let failed: unknown = null;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let photo = queue.shift(); photo && failed === null; photo = queue.shift()) {
        try {
          result.answers[photo.id] = await ask({ imageUrl: archiveUrl(photo.id), clearView: CLEAR_VIEW }, apiKey, model);
          writeJson(file, result);
        } catch (error) {
          if (error instanceof OpenAiError && error.status === 400) unread.push(`${photo.id} (${error.message})`);
          else failed = error;
        }
      }
    }),
  );
  if (failed !== null) fail(`멈췄다: ${describeError(failed)}. 다시 실행하면 남은 사진부터 이어 한다`);

  if (unread.length > 0) console.log(`[camera-eval] 읽지 못한 사진 ${unread.length}장, 판정 불가로 센다: ${unread.join(", ")}`);
  const answers = photos.flatMap((photo) => result.answers[photo.id] ?? []);
  printCost(model, answers);
  const count = (test: (answer: Answer) => boolean) => answers.filter(test).length;
  console.log(
    `[camera-eval] 등급 ${count((a) => "judgement" in a && a.judgement.usable)}, 판정 불가 ${count((a) => "judgement" in a && !a.judgement.usable)}, 버린 답 ${count((a) => "invalid" in a)}`,
  );

  if (!existsSync(LABELS_FILE)) {
    console.log("[camera-eval] labels.json이 없어 대조하지 않았다. pnpm camera:eval label");
    return;
  }
  const labels: Labels = labelsSchema.parse(readJson(LABELS_FILE));
  const pairs: LabeledPair[] = [];
  let unlabeled = 0, humanUnusable = 0;
  for (const photo of photos) {
    const human = labels[photo.id];
    if (human === undefined) unlabeled += 1;
    else if (human === "unusable") humanUnusable += 1;
    else {
      const answer = result.answers[photo.id] ?? { invalid: "읽지 못함" };
      const ai = "judgement" in answer ? answer.judgement.grade : null;
      pairs.push({ human, ai });
      if (ai !== human) console.log(`  ${photo.id}  사람 ${GRADE_LABEL[human]}  AI ${describeAnswer(answer)}`);
    }
  }
  if (unlabeled > 0) console.log(`[camera-eval] 등급을 매기지 않은 사진 ${unlabeled}장은 뺐다`);
  if (humanUnusable > 0) console.log(`[camera-eval] 사람이 판정 불가로 둔 사진 ${humanUnusable}장은 뺐다`);
  console.log(evaluate(pairs));
}

async function probe(model: string) {
  const apiKey = requireApiKey();
  const targets: (JudgeTarget & { name: string })[] = [
    ...CAMERAS.map((camera) => ({ name: camera.id, imageUrl: camera.imageUrl, clearView: camera.clearView })),
    ...["2026120520", "2026121020", "2026122020"].map((id) => ({ name: `어두움 ${id}`, imageUrl: archiveUrl(id), clearView: CLEAR_VIEW })),
    {
      // 2026-12-29에는 점검 화면이었다. 돌리기 전에 열어 보고 평소 화면이면 결과를 그렇게 읽는다.
      name: "시즈오카현 후지노미야",
      imageUrl: "https://www.pref.shizuoka.jp/~live/fujinomiya/12/xl.jpg",
      clearView: "정면에 정상부터 산기슭까지 보인다",
    },
  ];
  const answers = await Promise.all(
    targets.map(async (target) => {
      try {
        const answer = await ask(target, apiKey, model);
        console.log(`  ${target.name}: ${describeAnswer(answer)}`);
        return answer;
      } catch (error) {
        console.log(`  ${target.name}: 실패 ${describeError(error)}`);
        return null;
      }
    }),
  );
  printCost(model, answers.filter((answer) => answer !== null));
}

const [command, argument] = process.argv.slice(2);
try {
  if (command === "pick") await pick(argument);
  else if (command === "label") label(argument);
  else if (command === "run") await run(argument ?? JUDGE_MODEL);
  else if (command === "probe") await probe(argument ?? JUDGE_MODEL);
  else fail("명령은 pick, label, run, probe다");
} catch (error) {
  fail(describeError(error));
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { judgeImage, JudgeAnswerError, OpenAiError, parseJudgeResponse } from "./judge";

const body = (answer: unknown, extra = {}) => ({
  model: "gpt-6.2-sol",
  status: "completed",
  usage: { input_tokens: 3200, output_tokens: 90 },
  output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: JSON.stringify(answer) }] }],
  ...extra,
});
const seen = { usable: true, problem: null, cover: "summit", grade: "cloudy" };

afterEach(() => vi.unstubAllGlobals());

describe("parseJudgeResponse", () => {
  it("returns the judgement with the model and token counts", () => {
    expect(parseJudgeResponse(body(seen))).toEqual({ judgement: seen, model: "gpt-6.2-sol", inputTokens: 3200, outputTokens: 90 });
  });

  it.each([
    ["usable without a grade", body({ ...seen, grade: null })],
    ["unusable with a grade", body({ usable: false, problem: "maintenance", cover: null, grade: "perfect" })],
    ["unusable without a reason", body({ usable: false, problem: null, cover: null, grade: null })],
    ["fully covered but visible", body({ ...seen, cover: "all", grade: "clear" })],
    ["nothing covered but hidden", body({ ...seen, cover: "none", grade: "bad" })],
    ["mostly covered but perfect", body({ ...seen, cover: "most", grade: "perfect" })],
    ["summit covered but perfect", body({ ...seen, cover: "summit", grade: "perfect" })],
    ["unknown grade", body({ ...seen, grade: "great" })],
    ["cut off", body(seen, { status: "incomplete" })],
    ["refusal inside a completed response", body(seen, { output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }] })],
    ["text that is not JSON", body(seen, { output: [{ type: "message", content: [{ type: "output_text", text: "{oops" }] }] })],
  ])("discards an answer that is %s", (_name, response) => {
    expect(() => parseJudgeResponse(response)).toThrow(JudgeAnswerError);
  });

  // 버린 답과 달리 다시 물어볼 만한 실패다. 검증 스크립트가 이 둘을 갈라 저장한다.
  it.each([
    ["a failed run", body(seen, { status: "failed" })],
    ["an unknown response shape", { hello: "world" }],
  ])("does not treat %s as an answer", (_name, response) => {
    let thrown: unknown;
    try {
      parseJudgeResponse(response);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).not.toBeInstanceOf(JudgeAnswerError);
  });
});

describe("judgeImage", () => {
  const target = { imageUrl: "https://example.com/a.jpg", clearView: "정상" };

  it("reports only the status and error code when the call fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ error: { code: "invalid_api_key", message: "bad key sk-secret" } }, { status: 401 })),
    );
    const error = await judgeImage(target, "sk-secret", AbortSignal.timeout(1000)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAiError);
    expect(error).toMatchObject({ message: "openai 401 invalid_api_key", status: 401 });
  });

  it("refuses a malformed key without repeating it", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const error = await judgeImage(target, "sk-sec\nret", AbortSignal.timeout(1000)).catch((e: unknown) => e);
    expect(String(error)).not.toContain("sk-");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

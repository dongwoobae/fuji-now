import { describe, expect, it } from "vitest";
import type { VisibilityGrade } from "../visibility";
import { evaluate } from "./evaluate";

const times = (n: number, human: VisibilityGrade, ai: VisibilityGrade | null) => Array.from({ length: n }, () => ({ human, ai }));

describe("evaluate", () => {
  it("counts only the hidden-but-called-visible direction as false visible", () => {
    const pairs = [...times(1, "bad", "cloudy"), ...times(1, "cloudy", "obscured"), ...times(1, "perfect", "perfect"), ...times(1, "clear", "perfect")];
    expect(evaluate(pairs)).toMatchObject({
      labeled: 4,
      hidden: 1,
      refused: 0,
      visibleAgreement: 0.5,
      falseVisible: 1,
      missedClear: 0,
      meanAbsError: 1,
      enough: false,
      passed: false,
    });
  });

  // 60장: 보이는 사진 40, 가려진 사진 20. 각 줄은 조건 하나만 경계에 놓는다.
  it.each([
    ["all correct", [...times(40, "clear", "clear"), ...times(20, "bad", "bad")], true],
    ["2 false visible", [...times(40, "clear", "clear"), ...times(18, "bad", "bad"), ...times(2, "obscured", "cloudy")], true],
    ["3 false visible", [...times(40, "clear", "clear"), ...times(17, "bad", "bad"), ...times(3, "obscured", "cloudy")], false],
    ["2 clear photos called hidden", [...times(38, "clear", "clear"), ...times(2, "perfect", "obscured"), ...times(20, "bad", "bad")], true],
    ["3 clear photos called hidden", [...times(37, "clear", "clear"), ...times(3, "clear", "bad"), ...times(20, "bad", "bad")], false],
    ["one grade stricter than the human throughout", [...times(20, "perfect", "clear"), ...times(10, "clear", "cloudy"), ...times(10, "cloudy", "obscured"), ...times(20, "obscured", "bad")], true],
    ["5% refused", [...times(37, "clear", "clear"), ...times(3, "clear", null), ...times(20, "bad", "bad")], true],
    ["over 5% refused", [...times(36, "clear", "clear"), ...times(4, "clear", null), ...times(20, "bad", "bad")], false],
    ["too few photos", [...times(34, "clear", "clear"), ...times(15, "bad", "bad")], false],
    ["too few hidden photos", [...times(46, "clear", "clear"), ...times(14, "bad", "bad")], false],
  ])("%s", (_name, pairs, passed) => {
    expect(evaluate(pairs).passed).toBe(passed);
  });
});

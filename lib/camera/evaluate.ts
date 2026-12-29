import { VISIBLE_GRADES } from "../stats";
import { VISIBILITY_GRADES, type VisibilityGrade } from "../visibility";

// ai가 null이면 사람은 등급을 매겼는데 AI가 판정하지 못한 사진이다.
export type LabeledPair = { human: VisibilityGrade; ai: VisibilityGrade | null };

export type Evaluation = {
  labeled: number;
  hidden: number;
  refused: number;
  visibleAgreement: number;
  falseVisible: number;
  missedClear: number;
  meanAbsError: number;
  enough: boolean;
  passed: boolean;
};

const CLEAR_GRADES: readonly VisibilityGrade[] = ["perfect", "clear"];
const visible = (grade: VisibilityGrade) => VISIBLE_GRADES.includes(grade);

// 기준값의 근거는 설계 문서(2026-12-29) "검증"에 있다.
export function evaluate(pairs: readonly LabeledPair[]): Evaluation {
  const labeled = pairs.length;
  const hidden = pairs.filter((pair) => !visible(pair.human)).length;
  let refused = 0, agree = 0, falseVisible = 0, missedClear = 0, distance = 0;
  for (const { human, ai } of pairs) {
    if (ai === null) {
      refused += 1;
      continue;
    }
    if (visible(human) === visible(ai)) agree += 1;
    else if (visible(ai)) falseVisible += 1;
    else if (CLEAR_GRADES.includes(human)) missedClear += 1;
    distance += Math.abs(VISIBILITY_GRADES.indexOf(human) - VISIBILITY_GRADES.indexOf(ai));
  }
  const answered = labeled - refused;
  const visibleAgreement = answered === 0 ? 0 : agree / answered;
  const meanAbsError = answered === 0 ? 0 : distance / answered;
  const enough = labeled >= 50 && hidden >= 15;
  return {
    labeled,
    hidden,
    refused,
    visibleAgreement,
    falseVisible,
    missedClear,
    meanAbsError,
    enough,
    passed: enough && refused / labeled <= 0.05 && falseVisible <= 2 && missedClear <= 2,
  };
}

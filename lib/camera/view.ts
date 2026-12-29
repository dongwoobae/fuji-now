import type { Cover, Problem } from "./judge";

export const COVER_TEXT: Record<Cover, string> = {
  none: "가린 구름 없음",
  summit: "정상에 구름",
  middle: "중턱에 구름",
  base: "산기슭에 구름",
  most: "대부분 구름",
  all: "구름에 완전히 가림",
  haze: "연무로 흐림",
};

export const PROBLEM_TEXT: Record<Problem, string> = {
  maintenance: "카메라 점검 중",
  too_dark: "어두워서 판정 불가",
  lens_blocked: "렌즈가 가려짐",
  wrong_view: "카메라가 다른 곳을 봄",
  broken: "카메라 화면 이상",
};

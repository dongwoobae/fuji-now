import type { LakeId } from "../lakes";

// 방향은 정상에서 본 위치다. 쇼지코·모토스코를 서쪽에 둔 이유는 설계 문서(2026-12-29) "방향과 카메라"에 있다.
export const DIRECTIONS = [
  { id: "north", name: "북", places: "가와구치코·사이코" },
  { id: "east", name: "동", places: "야마나카코·고텐바" },
  { id: "west", name: "서", places: "쇼지코·모토스코·아사기리" },
  { id: "south", name: "남", places: "후지노미야·후지" },
] as const;
export type DirectionId = (typeof DIRECTIONS)[number]["id"];

export type StillCamera = {
  // 다시 쓰지 않는다. 카메라가 옮겨지거나 방향이 바뀌거나 clearView를 고치면 새 id를 준다.
  // 사진을 남기지 않아 같은 id를 이어 쓰면 바뀌기 전 판정을 가려낼 수 없다.
  id: string;
  direction: DirectionId;
  name: string;
  provider: "mlit" | "ktv" | "fujiyama-tv";
  // 호숫가 카메라만. 있으면 판정이 그 호수의 카메라 실측이 된다.
  lake: LakeId | null;
  imageUrl: string;
  pageUrl: string;
  // 맑은 날 이 카메라에 보이는 범위. 질문에 그대로 들어간다.
  clearView: string;
};

const mlit = (camera: Pick<StillCamera, "id" | "direction" | "name" | "clearView">, no: number): StillCamera => ({
  ...camera,
  provider: "mlit",
  lake: null,
  imageUrl: `https://www.cbr.mlit.go.jp/fujisabo/camera/images/000${no}.jpg`,
  pageUrl: `https://www.cbr.mlit.go.jp/fujisabo/camera/cctv.html?cctv=f${no}`,
});

const ktv = (camera: Omit<StillCamera, "provider" | "imageUrl" | "pageUrl">, image: string, page: string): StillCamera => ({
  ...camera,
  provider: "ktv",
  imageUrl: `https://www.lcnet.jp/~live-cam/${image}.jpg`,
  pageUrl: `https://www.kawaguchiko.ne.jp/disaster/chiku/${page}.html`,
});

// 이 순서가 화면 순서다. 같은 방향에서 등급이 같으면 앞의 카메라가 대표가 된다.
// 넣을 수 있는 카메라의 조건은 설계 문서(2026-12-29) "이용 조건"에 있다.
export const CAMERAS: readonly StillCamera[] = [
  ktv(
    {
      id: "ktv-kawaguchiko",
      direction: "north",
      name: "가와구치코 호반",
      lake: "kawaguchiko",
      clearView: "호수 건너로 정상과 산허리가 보이고 산기슭은 앞산과 건물에 일부 가린다",
    },
    "kawaguchiko/kawaguchiko",
    "kawaguchiko",
  ),
  ktv(
    {
      id: "ktv-saiko",
      direction: "north",
      name: "사이코 호반",
      lake: "saiko",
      clearView: "앞산 능선 위로 정상과 산 윗부분만 보인다. 전깃줄이 산 앞을 지난다",
    },
    "saiko/saiko",
    "saiko",
  ),
  mlit({ id: "mlit-narusawa", direction: "north", name: "나루사와", clearView: "밭과 숲 너머 정면에 정상부터 산기슭까지 보인다" }, 57),
  ktv(
    { id: "ktv-yamanakako", direction: "east", name: "야마나카코 호반", lake: "yamanakako", clearView: "호수 건너로 정상부터 산기슭까지 보인다" },
    "yamanakako/yamanakako",
    "yamanakako",
  ),
  mlit(
    { id: "mlit-gotemba", direction: "east", name: "고텐바 시청", clearView: "시가지 너머로 정상과 산허리가 보이고 산기슭은 앞 능선에 가린다" },
    45,
  ),
  ktv(
    {
      id: "ktv-shojiko",
      direction: "west",
      name: "쇼지코 호반",
      lake: "shojiko",
      clearView: "호수 건너로 정상과 산허리가 보이고 아래 가운데는 앞의 낮은 산이 가린다",
    },
    "shoji/shoji-capt",
    "shoji",
  ),
  {
    id: "fujiyama-motosuko",
    direction: "west",
    name: "모토스코 호반",
    provider: "fujiyama-tv",
    lake: "motosuko",
    imageUrl: "https://fujiyama.tv/live/camimg.php?n=5&img=cam.jpg",
    pageUrl: "https://fujiyama.tv/live/?n=5&b=0",
    clearView: "호수 건너로 정상과 산허리가 보이고 산기슭은 앞산에 가린다",
  },
  mlit({ id: "mlit-asagiri", direction: "west", name: "아사기리 고원", clearView: "초원 너머로 정상부터 산기슭까지 크게 보인다" }, 23),
  mlit(
    {
      id: "mlit-fujinomiya",
      direction: "south",
      name: "후지노미야 하코아레자와",
      clearView: "숲 위로 정상과 산허리가 크게 보이고 산기슭은 나무에 가린다",
    },
    27,
  ),
  mlit({ id: "mlit-fuji-city", direction: "south", name: "후지 시청", clearView: "시가지 너머 멀리 정상부터 산기슭까지 작게 보인다" }, 24),
];

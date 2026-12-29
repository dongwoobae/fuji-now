// 裾野市役所 정점 카메라의 과거 사진(연도별 zip, CC BY 4.0, ©susonocity)에서 필요한 사진만 꺼낸다.
// https://www.city.susono.shizuoka.jp/soshiki/3/3/website/mtfuji_pic/index.html
// zip 하나가 약 400MB라 Range 요청으로 목록과 그 사진 부분만 받는다.
import { inflateRawSync } from "node:zlib";

const END_SIGNATURE = 0x06054b50;
const ENTRY_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
// 끝 레코드 22바이트에 주석이 최대 65,535바이트까지 붙는다.
const TAIL_BYTES = 22 + 65_535;
// 파일마다 목록과 별도로 붙는 헤더. 이름과 추가 필드 길이는 그 안에 적혀 있어 넉넉히 받는다.
const LOCAL_HEADER_BYTES = 1_024;

type Entry = { offset: number; size: number; method: number };

const zipUrl = (year: string) => `https://www2.city.susono.shizuoka.jp/data/opendata/mtfuji/${year}.zip`;

async function fetchRange(url: string, range: string): Promise<Buffer> {
  const response = await fetch(url, { headers: { Range: `bytes=${range}` }, signal: AbortSignal.timeout(60_000) });
  if (response.status !== 206) throw new Error(`${url} ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function readIndex(year: string): Promise<Map<string, Entry>> {
  const tail = await fetchRange(zipUrl(year), `-${TAIL_BYTES}`);
  let end = tail.length - 22;
  while (end >= 0 && tail.readUInt32LE(end) !== END_SIGNATURE) end -= 1;
  if (end < 0) throw new Error(`${year}.zip has no central directory`);
  const size = tail.readUInt32LE(end + 12);
  const start = tail.readUInt32LE(end + 16);
  const directory = await fetchRange(zipUrl(year), `${start}-${start + size - 1}`);

  const entries = new Map<string, Entry>();
  for (let at = 0; at + 46 <= directory.length && directory.readUInt32LE(at) === ENTRY_SIGNATURE; ) {
    const nameLength = directory.readUInt16LE(at + 28);
    const id = /(\d{10})\.jpe?g$/i.exec(directory.toString("latin1", at + 46, at + 46 + nameLength))?.[1];
    if (id) entries.set(id, { method: directory.readUInt16LE(at + 10), size: directory.readUInt32LE(at + 20), offset: directory.readUInt32LE(at + 42) });
    at += 46 + nameLength + directory.readUInt16LE(at + 30) + directory.readUInt16LE(at + 32);
  }
  return entries;
}

const indexes = new Map<string, Promise<Map<string, Entry>>>();

// id는 일본 시각 YYYYMMDDHH다. 그 시각의 사진이 없으면 null.
export async function readSusonoPhoto(id: string): Promise<Buffer | null> {
  const year = id.slice(0, 4);
  if (!indexes.has(year)) indexes.set(year, readIndex(year));
  const entry = (await indexes.get(year)!).get(id);
  if (!entry) return null;
  const bytes = await fetchRange(zipUrl(year), `${entry.offset}-${entry.offset + LOCAL_HEADER_BYTES + entry.size - 1}`);
  if (bytes.readUInt32LE(0) !== LOCAL_SIGNATURE) throw new Error(`${id} has no local header`);
  const start = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
  const data = bytes.subarray(start, start + entry.size);
  const photo = entry.method === 0 ? data : inflateRawSync(data, { maxOutputLength: 20_000_000 });
  if (photo[0] !== 0xff || photo[1] !== 0xd8) throw new Error(`${id} is not a JPEG`);
  return photo;
}

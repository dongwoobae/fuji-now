import { expect, it } from "vitest";
import { createDb, describeError } from "./client";

// 드라이버의 오류 문구에는 연결 문자열이 통째로 들어가고, 부르는 쪽은 그 문구를 로그에 남긴다.
it("does not repeat a malformed connection string", () => {
  let thrown: unknown;
  try {
    createDb("psql 'postgresql://user:secret@host/db'");
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(Error);
  expect(describeError(thrown)).not.toContain("secret");
});

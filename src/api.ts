import { requestUrl, RequestUrlResponse } from "obsidian";
import { DailyReview, ReadwiseBook } from "./types";

const BASE_URL = "https://readwise.io/api/v2";
/** 요청 한도(429)에 걸렸을 때 기다렸다 다시 해 보는 횟수 */
const MAX_RATE_WAITS = 5;

export class ReadwiseAuthError extends Error {}
export class ReadwiseRateLimitError extends Error {
  constructor(public retryAfterSec: number) {
    super(`Readwise API rate limit (재시도까지 ${retryAfterSec}s)`);
  }
}
export class ReadwiseApiError extends Error {}

/** 토큰 문제일 때 덧붙이는 「다음 할 일」 */
export const TOKEN_HELP = "설정 → A4P Readwise Search에서 토큰을 다시 붙여 넣어 주세요 (readwise.io/access_token).";

/** 서버가 오류로 답했을 때 — 화면에는 쉬운 말만, 응답 원문(대개 HTML)은 콘솔에 남긴다 */
function serverError(what: string, res: RequestUrlResponse): ReadwiseApiError {
  let body = "";
  try {
    body = res.text?.slice(0, 300) ?? "";
  } catch {
    body = "";
  }
  console.warn(`[A4P Readwise] ${what} 실패 (${res.status})`, body);
  const hint =
    res.status >= 500
      ? "Readwise 서버가 잠시 응답하지 않습니다. 잠시 뒤 다시 시도해 주세요."
      : "잠시 뒤 다시 시도해 주세요. 계속되면 Readwise 웹에 로그인되는지 확인해 주세요.";
  return new ReadwiseApiError(`${what}에 실패했습니다 (오류 ${res.status}). ${hint}`);
}

/** 요청이 서버에 닿지도 못한 오류(인터넷 끊김 등)를 쉬운 말로 */
export function describeRequestError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e ?? "");
  if (/net::|ERR_|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|Failed to fetch|network|offline|timed? ?out/i.test(raw)) {
    return "Readwise에 연결하지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요.";
  }
  return raw ? `요청에 실패했습니다: ${raw}` : "요청에 실패했습니다 (알 수 없는 오류).";
}
/** Readwise에 (오늘의) Daily Review가 없음 — API가 404 "Review not found."로 알린다 */
export class ReadwiseNoReviewError extends Error {}

export type ProgressCallback = (info: {
  pages: number;
  books: number;
  highlights: number;
  /** 요청 한도에 걸려 기다리는 중이면 남은 초 */
  waitSec?: number;
}) => void;

export class ReadwiseClient {
  constructor(private token: string) {}

  private headers() {
    return { Authorization: `Token ${this.token}` };
  }

  async verifyToken(): Promise<boolean> {
    if (!this.token) {
      throw new ReadwiseAuthError("토큰이 비어 있습니다. 설정에서 입력해주세요.");
    }
    const res = await this.request(`${BASE_URL}/auth/`, "GET");
    if (res.status === 204) return true;
    if (res.status === 401) {
      throw new ReadwiseAuthError("토큰이 올바르지 않습니다.");
    }
    throw serverError("토큰 확인", res);
  }

  async exportAll(
    updatedAfter: string | null,
    onProgress?: ProgressCallback,
  ): Promise<ReadwiseBook[]> {
    const collected: ReadwiseBook[] = [];
    let pageCursor: string | null = null;
    let pages = 0;
    let highlightCount = 0;
    let waits = 0;

    while (true) {
      const url = new URL(`${BASE_URL}/export/`);
      if (updatedAfter) url.searchParams.set("updatedAfter", updatedAfter);
      if (pageCursor) url.searchParams.set("pageCursor", pageCursor);
      // Readwise에서 지운 하이라이트를 is_deleted 톰스톤으로 받는다 — 이게 없으면
      // 삭제만 일어난 책은 updatedAfter 응답에 아예 안 온다 (2026-09-20 실측, v0.2.4)
      url.searchParams.set("includeDeleted", "true");

      const res = await this.request(url.toString(), "GET");

      if (res.status === 429) {
        // 한도에 걸리면 Readwise가 알려 준 시간만큼 쉬었다가 이어 받는다 — 멈춘 것처럼 보이지 않게 알린다
        const asked = parseInt(res.headers["retry-after"] ?? "60", 10);
        const retryAfter = Number.isFinite(asked) && asked > 0 ? Math.min(asked, 300) : 60;
        // 한도가 풀리지 않으면 끝없이 기다리지 않는다 — 동기화가 「진행 중」으로 굳어 버린다
        if (++waits > MAX_RATE_WAITS) throw new ReadwiseRateLimitError(retryAfter);
        onProgress?.({ pages, books: collected.length, highlights: highlightCount, waitSec: retryAfter });
        await sleep(retryAfter * 1000);
        continue;
      }
      if (res.status === 401) {
        throw new ReadwiseAuthError("토큰이 올바르지 않습니다.");
      }
      if (res.status < 200 || res.status >= 300) {
        throw serverError("하이라이트 받아오기", res);
      }

      const data = res.json as { results: ReadwiseBook[]; nextPageCursor: string | null };
      collected.push(...data.results);
      pages += 1;
      highlightCount += data.results.reduce(
        (sum, book) => sum + (book.highlights?.length ?? 0),
        0,
      );

      onProgress?.({ pages, books: collected.length, highlights: highlightCount });

      if (!data.nextPageCursor) break;
      pageCursor = data.nextPageCursor;
    }

    return collected;
  }

  async getDailyReview(): Promise<DailyReview> {
    if (!this.token) {
      throw new ReadwiseAuthError("토큰이 설정되지 않았습니다.");
    }
    const res = await this.request(`${BASE_URL}/review/`, "GET");
    if (res.status === 401) {
      throw new ReadwiseAuthError("토큰이 올바르지 않습니다.");
    }
    if (res.status === 404) {
      throw new ReadwiseNoReviewError("아직 Readwise에 Daily Review가 없습니다.");
    }
    if (res.status === 429) {
      const retryAfter = parseInt(res.headers["retry-after"] ?? "60", 10);
      throw new ReadwiseRateLimitError(retryAfter);
    }
    if (res.status < 200 || res.status >= 300) {
      throw serverError("Daily Review 가져오기", res);
    }
    return res.json as DailyReview;
  }

  /** 오늘의 Daily Review를 완료로 표시한다 (v0.3.1 — 사용자가 허용한 유일한 Readwise 쓰기) */
  async completeDailyReview(): Promise<{ review_id: number; review_completed: boolean }> {
    if (!this.token) {
      throw new ReadwiseAuthError("토큰이 설정되지 않았습니다.");
    }
    const res = await this.request(`${BASE_URL}/review/complete/`, "POST");
    if (res.status === 401) {
      throw new ReadwiseAuthError("토큰이 올바르지 않습니다.");
    }
    // 문서: review가 없으면 404 "Review not found." — 목록은 "가장 최근" review라 지난 review가 보여도 오늘 것은 없을 수 있다
    if (res.status === 404) {
      throw new ReadwiseNoReviewError("완료로 표시할 오늘의 Daily Review가 Readwise에 없습니다.");
    }
    if (res.status === 429) {
      const retryAfter = parseInt(res.headers["retry-after"] ?? "60", 10);
      throw new ReadwiseRateLimitError(retryAfter);
    }
    if (res.status < 200 || res.status >= 300) {
      throw serverError("복습 완료 표시", res);
    }
    return res.json as { review_id: number; review_completed: boolean };
  }

  private async request(url: string, method: "GET" | "POST"): Promise<RequestUrlResponse> {
    return requestUrl({
      url,
      method,
      headers: this.headers(),
      throw: false,
    });
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 회귀 시험 — obsidian에 기대지 않는 모듈(검색·검색 문법·자판 복원·인용 형식·넣을 자리)을 노드에서 돌린다.
// 실행: npm test  (esbuild로 묶어 node로 실행 — 추가 의존성 없음)
import {
  blockLeadBreaks,
  dragCitation,
  formatCitation,
  isBlockCitation,
  joinCitations,
  locationLabel,
  noteLines,
  renderTemplate,
} from "../src/citation-format";
import type { CitationSource } from "../src/citation-format";
import { frontmatterEndLine, pickInsertPlace } from "../src/insert-place";
import { qwertyToHangul } from "../src/korean";
import { describeQuery, parseQuery } from "../src/query";
import { highlightTime, isVisibleHighlight, queryAll, searchWithFallback, stripKoreanEnding } from "../src/search";
import type { ReadwiseBook, ReadwiseHighlight } from "../src/types";

let pass = 0;
const failures: string[] = [];
function eq(name: string, got: unknown, want: unknown) {
  if (JSON.stringify(got) === JSON.stringify(want)) pass++;
  else failures.push(`✗ ${name}\n    나온 값: ${JSON.stringify(got)}\n    기대 값: ${JSON.stringify(want)}`);
}
function ok(name: string, cond: boolean) {
  eq(name, cond, true);
}

// ───────── 시험용 서재 ─────────
let nextId = 1;
function hl(text: string, extra: Partial<ReadwiseHighlight> = {}): ReadwiseHighlight {
  const id = nextId++;
  return {
    id,
    text,
    note: "",
    location: 0,
    location_type: "order",
    highlighted_at: `2026-01-${String(id).padStart(2, "0")}T00:00:00Z`,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-06-01T00:00:00Z",
    url: null,
    readwise_url: `https://readwise.io/open/${id}`,
    tags: [],
    is_favorite: false,
    is_discard: false,
    is_deleted: false,
    ...extra,
  } as unknown as ReadwiseHighlight;
}
function book(id: number, title: string, author: string, category: string, highlights: ReadwiseHighlight[]): ReadwiseBook {
  return {
    user_book_id: id,
    title,
    author,
    category,
    source: "kindle",
    readwise_url: `https://readwise.io/bookreview/${id}`,
    book_tags: [],
    highlights,
  } as unknown as ReadwiseBook;
}
const prayer = hl("기도는 하나님과의 대화입니다. 고난 가운데 드리는 기도가 소망을 낳습니다.", { tags: [{ id: 1, name: "favorite" }] as never });
const grace = hl("은혜는 값없이 주어지는 선물이다.", { note: "설교 예화로 쓸 것" });
const suffering = hl("고난은 사람을 깊게 만든다.");
const english = hl("Prayer does not change God, but it changes him who prays.");
const discarded = hl("버린 밑줄입니다 기도", { is_discard: true });
const deleted = hl("지운 밑줄입니다 기도", { is_deleted: true });
const books: ReadwiseBook[] = [
  book(1, "기도의 능력", "김기도", "books", [prayer, suffering, discarded, deleted]),
  book(2, "은혜 [개정판]", "박은혜", "articles", [grace, english]),
];
const noNotes = { hasNote: () => false, showDiscarded: false };
const ids = (hits: Array<{ highlight: ReadwiseHighlight }>) => hits.map((h) => h.highlight.id);

// ───────── 자판 복원 ─────────
eq("rleh → 기도", qwertyToHangul("rleh"), "기도");
eq("tkfka → 사람", qwertyToHangul("tkfka"), "사람");
eq("겹받침 dlfrek → 읽다", qwertyToHangul("dlfrek"), "읽다");
eq("온전한 음절이 아니면 null", qwertyToHangul("hello"), null);

// ───────── 검색 문법 ─────────
{
  const q = parseQuery('고난 "하나님과의 대화" -은혜 책:기도 #favorite');
  ok("문법이 있으면 hasSyntax", q.hasSyntax);
  ok("조건 요약이 비지 않는다", describeQuery(q).length > 0);
  ok("낱말만 있으면 hasSyntax 아님", !parseQuery("고난 소망").hasSyntax);
}

// ───────── 검색 ─────────
eq("모두 포함", ids(queryAll(books, "고난 소망", noNotes).hits), [prayer.id]);
// 책 제목 "기도의 능력"도 검색 대상이라 그 책의 밑줄이 함께 나온다 — 버린 것·지운 것만 빠진다
eq("한 낱말 — 버린 것·지운 것은 안 보임", ids(queryAll(books, "기도", noNotes).hits).sort(), [prayer.id, suffering.id].sort());
eq("버린 밑줄 숨기기를 끄면 보임", ids(queryAll(books, "버린", { hasNote: () => false, showDiscarded: true }).hits), [discarded.id]);
eq("메모 노트가 있으면 지운 것도 보임", ids(queryAll(books, "지운", { hasNote: (id) => id === deleted.id, showDiscarded: false }).hits), [deleted.id]);
ok("보임 규칙 — 지운 것은 노트 없으면 안 보임", !isVisibleHighlight(deleted, noNotes));
eq("영문 자판 복원 단계", queryAll(books, "rleh", noNotes).mode, "qwerty");
eq("조사 떼기 단계 (고난을 → 고난)", queryAll(books, "고난을 깊게", noNotes).mode, "stem");
eq("조사 떼기", stripKoreanEnding("고난을"), "고난");
eq("빼기", ids(queryAll(books, "고난 -소망", noNotes).hits), [suffering.id]);
eq("책: 칸 지정", ids(queryAll(books, "책:은혜", noNotes).hits).sort(), [grace.id, english.id].sort());
eq("#태그", ids(queryAll(books, "#favorite", noNotes).hits), [prayer.id]);
eq("메모: 칸 지정", ids(queryAll(books, "메모:예화", noNotes).hits), [grace.id]);
eq("구절", ids(queryAll(books, '"값없이 주어지는"', noNotes).hits), [grace.id]);
eq("대소문자 무시", ids(queryAll(books, "PRAYER", noNotes).hits), [english.id]);
eq("없는 낱말", queryAll(books, "양자역학", noNotes).hits.length, 0);
eq("빈 검색어 + 최신순 = 최근 밑줄부터", ids(searchWithFallback(books, "", {}, "recent", noNotes).hits)[0], english.id);
eq("책 필터", ids(searchWithFallback(books, "", { bookIds: new Set([1]) }, "recent", noNotes).hits).sort(), [prayer.id, suffering.id].sort());
eq("시각 기준은 highlighted_at 먼저", highlightTime(prayer), prayer.highlighted_at);

// ───────── 인용 형식 ─────────
const src: CitationSource = {
  title: "기도의 능력",
  author: "김기도",
  category: "books",
  text: "첫 줄입니다.\n둘째 줄입니다.",
  note: "내 메모",
  link: "https://readwise.io/open/1",
  location: 12,
  locationType: "page",
} as CitationSource;
const callout = formatCitation(src, { format: "callout", template: "" });
eq(
  "콜아웃",
  callout,
  "> [!quote] 기도의 능력 — 김기도\n> 첫 줄입니다.\n> 둘째 줄입니다.\n> \n> _내 메모_\n> \n> [Readwise](https://readwise.io/open/1)\n",
);
ok("콜아웃은 블록", isBlockCitation(callout));
const inline = formatCitation(src, { format: "inline", template: "" });
eq("짧게 — 책은 『』, 쪽수 붙음, 한 줄", inline, "“첫 줄입니다. 둘째 줄입니다.” (김기도, 『기도의 능력』, p. 12)");
ok("짧게는 블록 아님", !isBlockCitation(inline));
const footnote = formatCitation({ ...src, title: "[한글더빙] 강의" }, { format: "footnote", template: "" });
ok("각주는 ^[…] 모양", /^“.+”\^\[.+\]$/.test(footnote));
ok("각주 안의 대괄호는 전각으로", !footnote.slice(footnote.indexOf("^[") + 2, -1).includes("["));
eq("그 밖 종류는 「」", formatCitation({ ...src, category: "articles", location: null as never }, { format: "inline", template: "" }), "“첫 줄입니다. 둘째 줄입니다.” (김기도, 「기도의 능력」)");
eq("위치 — 쪽", locationLabel({ location: 12, locationType: "page" }), "p. 12");
eq("위치 — 기기 순번은 붙이지 않음", locationLabel({ location: 12, locationType: "order" }), "");
eq("템플릿 — 변수와 조건 블록", renderTemplate("{{title}}{{#author}} — {{author}}{{/author}}", { title: "책", author: "" }), "책");
eq("템플릿 — 여러 줄 값에 인용 접두어 이어 붙임", renderTemplate("> {{text}}", { text: "가\n나" }), "> 가\n> 나");
eq("여러 개 — 블록 사이에 빈 줄 하나", joinCitations(["> a\n", "> b\n"]), "> a\n\n> b\n");
eq("여러 개 — 문장 안 형식은 문단으로", joinCitations(["“가” (나)", "“다” (라)"]), "“가” (나)\n\n“다” (라)\n");
eq("끌기 — 블록은 앞뒤 줄바꿈", dragCitation("> a\n"), "\n> a\n\n");
eq("끌기 — 문장 안 형식은 그대로", dragCitation("“가” (나)"), "“가” (나)");

// 메모의 빈 줄·줄 끝 공백 — 기울임이 깨지지 않게
eq(
  "콜아웃 — 메모의 빈 줄은 빈 인용 줄, 줄 끝 공백은 뗌",
  formatCitation({ ...src, text: "본문", note: "요점1 \n\n요점2", link: "" }, { format: "callout", template: "" }),
  "> [!quote] 기도의 능력 — 김기도\n> 본문\n> \n> _요점1_\n>\n> _요점2_\n",
);
eq("메모 줄 나누기", noteLines("가 \n\n 나"), ["가", "", "나"]);
// 블록 인용 앞 줄바꿈 — 줄 가운데면 1, 바로 앞이 인용 줄이면 빈 줄을 하나 더
eq("블록 — 빈 줄 맨 앞, 윗줄은 글", blockLeadBreaks(0, "", "앞 문단"), 0);
eq("블록 — 줄 가운데", blockLeadBreaks(5, "앞 문단 ", "위"), 1);
eq("블록 — 윗줄이 콜아웃 끝(연달아 넣기)", blockLeadBreaks(0, "", "> [Readwise](https://readwise.io/open/1)"), 1);
eq("블록 — 인용 줄 끝에서", blockLeadBreaks(8, "> 인용 글", ""), 2);

// ───────── 넣을 자리 ─────────
const doc = (text: string) => {
  const lines = text.split("\n");
  return { lineCount: () => lines.length, getLine: (i: number) => lines[i] ?? "" };
};
const note = doc("---\ntitle: 시험\n---\n\n# 설교 초안\n\n첫째 문단입니다. 벽이 높았습니다.\n\n둘째 문단입니다.");
eq("속성 칸 끝 줄", frontmatterEndLine(note), 2);
eq("속성 칸 없음", frontmatterEndLine(doc("본문")), -1);
{
  const p = pickInsertPlace(note, { line: 3, ch: 0 }, { line: 3, ch: 0 });
  eq("한 번도 누르지 않은 노트 → 맨 끝 새 줄", [p.atEnd, p.pos, p.prefix, p.lineNo, p.label], [true, { line: 8, ch: 9 }, "\n", 10, "노트 맨 끝"]);
}
{
  const p = pickInsertPlace(note, { line: 3, ch: 0 }, { line: 3, ch: 0 }, true);
  eq("직접 둔 자리는 본문 첫 줄이어도 그대로", [p.atEnd, p.label], [false, "4번째 줄 · 빈 줄"]);
}
eq("속성 칸 안 → 맨 끝", pickInsertPlace(note, { line: 1, ch: 3 }, { line: 1, ch: 3 }, true).atEnd, true);
eq("문장 가운데 — 자리 설명", pickInsertPlace(note, { line: 6, ch: 9 }, { line: 6, ch: 9 }).label, "7번째 줄 · 「첫째 문단입니다.」 뒤");
eq("줄 맨 앞 — 자리 설명", pickInsertPlace(note, { line: 8, ch: 0 }, { line: 8, ch: 0 }).label, "9번째 줄 맨 앞 · 「둘째 문단입니다.」 앞");
{
  const p = pickInsertPlace(note, { line: 6, ch: 0 }, { line: 6, ch: 9 });
  eq("선택한 글 뒤 + 한 칸", [p.pos, p.prefix], [{ line: 6, ch: 9 }, " "]);
}
eq("줄바꿈까지 선택하면 앞 줄 끝", pickInsertPlace(note, { line: 6, ch: 0 }, { line: 7, ch: 0 }).pos, { line: 6, ch: 19 });
{
  const p = pickInsertPlace(doc(""), { line: 0, ch: 0 }, { line: 0, ch: 0 });
  eq("빈 노트", [p.atEnd, p.pos, p.prefix, p.lineNo], [true, { line: 0, ch: 0 }, "", 1]);
}
{
  const p = pickInsertPlace(doc("---\na: 1\n---\n본문\n"), { line: 0, ch: 0 }, { line: 0, ch: 0 });
  eq("끝 줄이 빈 줄이면 새 줄을 더 만들지 않음", [p.pos, p.prefix, p.lineNo], [{ line: 4, ch: 0 }, "", 5]);
}

// ───────── 결과 ─────────
for (const f of failures) console.log(f);
console.log(`통과 ${pass} · 실패 ${failures.length}`);
process.exit(failures.length ? 1 : 0);

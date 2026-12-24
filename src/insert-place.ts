// 인용이 들어갈 자리 정하기 — obsidian 비의존(편집기는 줄 읽기만 받는다 → 노드에서 시험).
// 큰 검색 창은 화면을 덮어 넣은 자리가 보이지 않으므로, 넣기 전에 자리를 글로 보여 주고(insert-bar.ts)
// 속성 칸(frontmatter) 안이나 한 번도 누르지 않은 노트(커서가 본문 첫 줄 맨 앞)에는 넣지 않고 노트 맨 끝으로 보낸다.

export interface DocLines {
  lineCount(): number;
  getLine(line: number): string;
}

export interface DocPos {
  line: number;
  ch: number;
}

export interface InsertPlace {
  /** 커서가 본문에 없어 노트 맨 끝으로 보냈는가 */
  atEnd: boolean;
  /** 인용을 넣을 자리 */
  pos: DocPos;
  /** 문장 안 인용(짧게) 앞에 붙일 글자 — 새 줄 또는 한 칸. 블록 인용의 줄바꿈은 replaceWithCitation이 맡는다 */
  prefix: string;
  /** 문장 안 인용이 놓이는 줄(1부터) */
  lineNo: number;
  /** 화면에 보여 줄 자리 설명 */
  label: string;
}

const SNIPPET_CHARS = 24;

/** 속성 칸이 끝나는 줄(닫는 `---`). 속성 칸이 없으면 -1 */
export function frontmatterEndLine(doc: DocLines): number {
  if (doc.lineCount() === 0 || doc.getLine(0).trim() !== "---") return -1;
  for (let i = 1; i < doc.lineCount(); i++) {
    if (/^(---|\.\.\.)\s*$/.test(doc.getLine(i))) return i;
  }
  return -1;
}

/**
 * 선택(from~to)이 있으면 그 끝 — 선택한 글은 덮어쓰지 않는다(줄바꿈까지 선택했으면 앞 줄 끝).
 * 커서가 속성 칸 안이거나 노트를 연 뒤 한 번도 누르지 않았으면(본문 첫 줄 맨 앞) 노트 맨 끝 새 줄.
 * moved: 사용자가 커서를 직접 그 자리에 두었다고 본다 — 본문 첫 줄 맨 앞이어도 그 자리에 넣는다.
 */
export function pickInsertPlace(doc: DocLines, from: DocPos, to: DocPos, moved = false): InsertPlace {
  const selected = from.line !== to.line || from.ch !== to.ch;
  let pos = to;
  if (selected && to.ch === 0 && to.line > from.line) {
    const line = to.line - 1;
    pos = { line, ch: doc.getLine(line).length };
  }

  // 옵시디언은 새로 연 노트의 커서를 본문 첫 줄 맨 앞(속성 칸 바로 아래, 속성 칸이 없으면 0:0)에 둔다
  const fmEnd = frontmatterEndLine(doc);
  const untouched = !moved && !selected && pos.line === fmEnd + 1 && pos.ch === 0;
  if (untouched || pos.line <= fmEnd) {
    const last = Math.max(0, doc.lineCount() - 1);
    const lastText = doc.getLine(last);
    const newLine = lastText.trim() !== "";
    return {
      atEnd: true,
      pos: { line: last, ch: lastText.length },
      prefix: newLine ? "\n" : "",
      lineNo: last + 1 + (newLine ? 1 : 0),
      label: "노트 맨 끝",
    };
  }

  const text = doc.getLine(pos.line);
  const prev = pos.ch > 0 ? text.charAt(pos.ch - 1) : "";
  // 선택한 글 바로 뒤에 붙일 때는 한 칸 띄운다
  const prefix = selected && prev !== "" && !/\s/.test(prev) ? " " : "";
  const before = text.slice(0, pos.ch).trim();
  const lineNo = pos.line + 1;
  let label: string;
  if (before !== "") {
    const tail = before.length > SNIPPET_CHARS ? `…${before.slice(-SNIPPET_CHARS)}` : before;
    label = `${lineNo}번째 줄 · 「${tail}」 뒤`;
  } else if (text.trim() !== "") {
    const whole = text.trim();
    const head = whole.length > SNIPPET_CHARS ? `${whole.slice(0, SNIPPET_CHARS)}…` : whole;
    label = `${lineNo}번째 줄 맨 앞 · 「${head}」 앞`;
  } else {
    label = `${lineNo}번째 줄 · 빈 줄`;
  }
  return { atEnd: false, pos, prefix, lineNo, label };
}

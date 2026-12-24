import { App, Editor, EditorPosition, MarkdownView, Notice, Plugin } from "obsidian";
import {
  CitationOptions,
  formatCitation,
  isBlockCitation,
  joinCitations,
  sourceFromDaily,
  sourceFromHit,
} from "./citation-format";
import { InsertPlace, pickInsertPlace } from "./insert-place";
import { SearchHit } from "./search";
import type { ReadwiseSearchSettings } from "./settings";
import { DailyReviewHighlight } from "./types";

let lastMarkdownView: MarkdownView | null = null;

export function registerCitationTracker(plugin: Plugin): void {
  const app = plugin.app;
  const seed = app.workspace.getActiveViewOfType(MarkdownView);
  if (seed) lastMarkdownView = seed;
  plugin.registerEvent(
    app.workspace.on("active-leaf-change", (leaf) => {
      if (leaf && leaf.view instanceof MarkdownView) {
        lastMarkdownView = leaf.view;
      }
    }),
  );
}

export function citationOptions(settings: ReadwiseSearchSettings): CitationOptions {
  return { format: settings.citationFormat, template: settings.citationTemplate };
}

export function formatHitCitation(hit: SearchHit, opts: CitationOptions): string {
  return formatCitation(sourceFromHit(hit), opts);
}

export function formatDailyCitation(dh: DailyReviewHighlight, opts: CitationOptions): string {
  return formatCitation(sourceFromDaily(dh), opts);
}

export function insertCitation(app: App, hit: SearchHit, opts: CitationOptions): boolean {
  return insertAtCursor(app, formatHitCitation(hit, opts));
}

export function insertDailyCitations(
  app: App,
  items: DailyReviewHighlight[],
  opts: CitationOptions,
): boolean {
  if (items.length === 0) return false;
  return insertAtCursor(app, joinCitations(items.map((dh) => formatDailyCitation(dh, opts))));
}

export function insertDailyCitation(app: App, dh: DailyReviewHighlight, opts: CitationOptions): boolean {
  return insertAtCursor(app, formatDailyCitation(dh, opts));
}

/** 이미 만든 인용 문자열을 마지막으로 쓰던 노트의 커서 자리에 넣는다 (큰 검색 창의 여러 개 넣기) */
export function insertCitationText(app: App, text: string): boolean {
  return insertAtCursor(app, text);
}

/**
 * from~to를 인용으로 바꾸고 커서를 인용 뒤에 둔다 (노트 안 자동완성은 시작 글자부터 커서까지를 바꾼다).
 * 블록 인용은 줄 중간이면 새 줄에서 시작하고, 뒤에 글이 남아 있으면 빈 줄을 하나 두어
 * 남은 글이 콜아웃에 이어 붙지 않게 한다.
 */
export function replaceWithCitation(
  editor: Editor,
  text: string,
  from: EditorPosition,
  to: EditorPosition = from,
): void {
  let insert = text;
  if (isBlockCitation(text)) {
    if (from.ch > 0) insert = `\n${insert}`;
    if (editor.getLine(to.line).slice(to.ch).trim() !== "") insert = `${insert}\n`;
  }
  editor.replaceRange(insert, from, to);
  editor.setCursor(editor.offsetToPos(editor.posToOffset(from) + insert.length));
}

/** 인용을 넣을 편집 화면 — 마지막으로 쓰던 노트, 없으면 지금 노트, 그것도 없으면 열려 있는 아무 마크다운 노트 */
export function findTargetMarkdownView(app: App): MarkdownView | null {
  const leaves = app.workspace.getLeavesOfType("markdown");
  if (lastMarkdownView) {
    const stillOpen = leaves.some((l) => l.view === lastMarkdownView);
    if (stillOpen) return lastMarkdownView;
    lastMarkdownView = null;
  }
  const active = app.workspace.getActiveViewOfType(MarkdownView);
  if (active) return active;
  for (const leaf of leaves) {
    if (leaf.view instanceof MarkdownView) return leaf.view;
  }
  return null;
}

/** 편집기의 지금 커서·선택으로 넣을 자리를 정한다 (규칙은 insert-place.ts) */
export function currentInsertPlace(editor: Editor, moved: boolean): InsertPlace {
  return pickInsertPlace(editor, editor.getCursor("from"), editor.getCursor("to"), moved);
}

/**
 * 정해 둔 자리에 인용을 넣고 커서를 인용 뒤에 둔다. 넣은 인용이 시작하는 줄(1부터)을 돌려준다.
 * 블록 인용의 줄바꿈은 replaceWithCitation이 맡고, 문장 안 인용(짧게)은 자리의 prefix(한 칸 · 새 줄)를 앞에 붙인다.
 * 각주(^[…])는 앞 글에 붙여 쓰므로 한 칸을 띄우지 않는다.
 */
export function insertAtPlace(editor: Editor, text: string, place: InsertPlace): number {
  if (isBlockCitation(text)) {
    replaceWithCitation(editor, text, place.pos);
    return place.pos.line + 1 + (place.pos.ch > 0 ? 1 : 0);
  }
  const lead = place.atEnd || !text.startsWith("^[") ? place.prefix : "";
  // 문장 가운데에 넣을 때 뒤 글이 인용에 달라붙지 않게 한 칸 띄운다(문장부호·닫는 괄호 앞은 그대로)
  const next = editor.getLine(place.pos.line).charAt(place.pos.ch);
  const trail = next !== "" && !/[\s.,!?…:;)\]}」』”’"']/.test(next) ? " " : "";
  replaceWithCitation(editor, lead + text + trail, place.pos);
  return place.lineNo;
}

/**
 * 사이드 패널의 「인용 삽입」·「모두 넣기」 — 묻지 않고 바로 넣는다(노트가 옆에 보이므로).
 * 선택한 글이 있으면 늘 그 뒤에, 커서가 속성 칸 안이면 노트 맨 끝에 넣고, 넣은 자리가 보이게 화면을 옮긴다.
 */
function insertAtCursor(app: App, text: string): boolean {
  const view = findTargetMarkdownView(app);
  if (!view) {
    new Notice("인용을 삽입할 마크다운 노트를 먼저 열어주세요.");
    return false;
  }
  const editor = view.editor;
  const selected = editor.somethingSelected();
  // moved = true: 본문 첫 줄 맨 앞의 커서도 사용자가 둔 자리로 본다 — 속성 칸 안일 때만 맨 끝으로 보낸다
  const place = currentInsertPlace(editor, true);
  insertAtPlace(editor, text, place);
  const cur = editor.getCursor();
  editor.scrollIntoView({ from: cur, to: cur }, true);
  if (place.atEnd) new Notice("커서가 속성 칸에 있어 노트 맨 끝에 인용을 넣었습니다.");
  else if (selected) new Notice("선택한 글 뒤에 인용을 넣었습니다 (선택한 글은 그대로).");
  return true;
}

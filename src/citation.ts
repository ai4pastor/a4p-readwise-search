import { App, Editor, EditorPosition, MarkdownView, Notice, Plugin } from "obsidian";
import {
  CitationOptions,
  formatCitation,
  isBlockCitation,
  joinCitations,
  sourceFromDaily,
  sourceFromHit,
} from "./citation-format";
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

function findTargetMarkdownView(app: App): MarkdownView | null {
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

function insertAtCursor(app: App, text: string): boolean {
  const view = findTargetMarkdownView(app);
  if (!view) {
    new Notice("인용을 삽입할 마크다운 노트를 먼저 열어주세요.");
    return false;
  }
  const editor = view.editor;
  const kept = moveCursorAfterSelection(editor);
  const at = editor.getCursor();
  // 선택한 글 바로 뒤에 문장 안 인용(짧게)을 붙일 때는 한 칸 띄운다 — 각주(^[…])는 붙여 쓴다
  const prev = at.ch > 0 ? editor.getLine(at.line).charAt(at.ch - 1) : "";
  const lead = kept && !isBlockCitation(text) && !text.startsWith("^[") && prev !== "" && !/\s/.test(prev) ? " " : "";
  replaceWithCitation(editor, lead + text, at);
  if (kept) new Notice("선택한 글 뒤에 인용을 넣었습니다 (선택한 글은 그대로).");
  return true;
}

/**
 * 노트에 글을 선택해 둔 채 인용을 넣을 때 — 선택을 어느 쪽으로 끌었든 늘 선택한 글 **뒤**에 넣는다
 * (전에는 선택의 머리 쪽이라, 거꾸로 끌어 선택하면 그 글 앞에 들어갔다).
 * 선택이 있으면 그 끝(줄바꿈까지 선택했으면 앞 줄 끝)으로 커서를 옮기고 true.
 */
function moveCursorAfterSelection(editor: Editor): boolean {
  if (!editor.somethingSelected()) return false;
  const from = editor.getCursor("from");
  const to = editor.getCursor("to");
  if (to.ch === 0 && to.line > from.line) {
    const line = to.line - 1;
    editor.setCursor({ line, ch: editor.getLine(line).length });
  } else {
    editor.setCursor(to);
  }
  return true;
}

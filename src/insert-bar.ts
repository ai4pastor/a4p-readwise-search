// 큰 검색 창에서 「인용 넣기」를 누른 뒤 — 창은 닫히고, 넣을 노트의 그 자리 가까이에 뜨는 작은 확인 띠.
//   묻는 중 : 「여기에 ○○ 넣을까요?」 [콜아웃으로 넣기] [짧게 넣기] [각주로 넣기] [취소]
//             — 본문의 다른 곳을 누르면 자리가 그리로 바뀐다. 강조 단추는 지금 고른 인용 형식.
//   끝난 뒤 : 「N번째 줄에 넣었습니다」(또는 「넣지 않았습니다」) [검색 창으로 돌아가기] [닫기] — 잠깐 남았다 사라진다.
// 화면을 가리는 창이 아니라 띠라서, 넣을 자리와 둘레 글을 그대로 보며 정한다.
// (a4p-sermon-desk 0.17.0의 InsertConfirmBar와 같은 방식)
import { MarkdownView, setIcon, type EventRef } from "obsidian";
import type { CitationFormat } from "./citation-format";
import type { InsertPlace } from "./insert-place";

export interface InsertConfirmOptions {
  view: MarkdownView;
  /** 물음에 꼬리표로 보여 줄 이름 — 책 제목 또는 "밑줄 3개" */
  what: string;
  /** 이름 뒤에 잇는 말 — " 밑줄을" · "를" */
  whatTail: string;
  /** 지금 고른 인용 형식 — 그 단추를 강조한다 */
  preferred: CitationFormat;
  /** 지금 넣을 자리 — moved: 띠가 뜬 뒤 사용자가 본문을 눌러 커서를 옮겼는가 */
  getPlace(moved: boolean): InsertPlace;
  /** 그 자리에 그 형식으로 넣는다. 넣은 줄(1부터) — 못 넣었으면 null */
  insert(place: InsertPlace, format: CitationFormat): number | null;
  /** 검색 창으로 돌아가기 */
  back(): void;
  /** 띠가 사라질 때(호스트가 참조를 지운다) */
  onDismiss(): void;
}

/** CodeMirror 화면 좌표 — 공개 API에 없어 있으면 쓰고, 없으면 띠를 화면 위쪽에 둔다 */
interface CmLike {
  coordsAtPos(pos: number): { left: number; top: number; bottom: number } | null;
  scrollDOM: HTMLElement;
}

const FORMAT_BUTTONS: Record<CitationFormat, { label: string; hint: string; done: string }> = {
  callout: { label: "콜아웃으로 넣기", hint: "책 — 저자 머리줄이 있는 인용 상자로 넣습니다", done: "콜아웃을" },
  inline: { label: "짧게 넣기", hint: "문장 안에 “…” (저자, 『책』) 모양으로 넣습니다", done: "짧은 인용을" },
  footnote: { label: "각주로 넣기", hint: "“…” 뒤에 출처를 각주로 붙여 넣습니다", done: "각주 인용을" },
  custom: { label: "내 형식으로 넣기", hint: "설정의 사용자 정의 템플릿으로 넣습니다", done: "인용을" },
};

/** 끝난 뒤 띠가 남아 있는 시간(ms) */
const DONE_LINGER_MS = 12000;
const GAP = 8;

export class InsertConfirmBar {
  private opts: InsertConfirmOptions;
  private el: HTMLElement;
  private markEl: HTMLElement;
  private cm: CmLike | null;
  private moved = false;
  private asking = true;
  private inserted = false;
  private timer: number | null = null;
  private gone = false;
  private leafRef: EventRef;
  private win: Window = window;

  constructor(opts: InsertConfirmOptions) {
    this.opts = opts;
    const { view } = opts;
    const cm = (view.editor as unknown as { cm?: CmLike }).cm;
    this.cm = view.getMode() === "source" && cm && typeof cm.coordsAtPos === "function" ? cm : null;
    // 탭 칸 안에 넣으면 그 칸이 fixed 좌표의 기준이 되어 띠가 밀린다 — 창의 body에 붙인다
    const body = view.containerEl.ownerDocument.body;
    this.markEl = body.createDiv({ cls: "a4p-rw-insert-mark" });
    this.el = body.createDiv({ cls: "a4p-rw-insert-bar" });
    // 다른 탭으로 넘어가 넣을 노트가 안 보이면 띠를 거둔다(넣지 않음)
    this.leafRef = view.app.workspace.on("active-leaf-change", () => {
      // 탭을 바꿨거나 닫아 넣을 노트가 화면에 없으면 띠를 거둔다
      if (!view.contentEl.isConnected || view.contentEl.offsetParent === null) this.dismiss();
    });
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (this.asking) this.finish(null);
      else this.dismiss();
    });
    this.el.addEventListener("mouseenter", () => this.stopTimer());
    this.el.addEventListener("mouseleave", () => {
      if (!this.asking) this.startTimer();
    });
    view.contentEl.addEventListener("mouseup", this.onCursorMove);
    view.contentEl.addEventListener("keyup", this.onCursorMove);
    this.cm?.scrollDOM.addEventListener("scroll", this.reposition, { passive: true });
    // 노트가 분리 창에 있으면 그 창의 크기 변화를 따라간다
    this.win = view.containerEl.ownerDocument.defaultView ?? window;
    this.win.addEventListener("resize", this.reposition);
    this.renderAsk();
    // 자리로 화면을 옮긴 직후라 좌표는 다음 그리기 때 잡는다
    this.win.requestAnimationFrame(() => {
      this.reposition();
      this.el.querySelector<HTMLButtonElement>("button.mod-cta")?.focus({ preventScroll: true });
    });
  }

  dismiss(): void {
    if (this.gone) return;
    this.gone = true;
    this.stopTimer();
    const { view } = this.opts;
    view.contentEl.removeEventListener("mouseup", this.onCursorMove);
    view.contentEl.removeEventListener("keyup", this.onCursorMove);
    this.cm?.scrollDOM.removeEventListener("scroll", this.reposition);
    this.win.removeEventListener("resize", this.reposition);
    view.app.workspace.offref(this.leafRef);
    this.el.remove();
    this.markEl.remove();
    this.opts.onDismiss();
  }

  /** 본문을 누르거나 방향키로 커서를 옮기면 넣을 자리가 그리로 바뀐다 */
  private onCursorMove = (): void => {
    if (this.gone || !this.asking) return;
    this.moved = true;
    this.renderAsk();
    this.reposition();
  };

  private renderAsk(): void {
    const place = this.opts.getPlace(this.moved);
    const el = this.el;
    el.empty();
    el.removeClass("is-done");
    setIcon(el.createSpan({ cls: "a4p-rw-insert-bar-icon" }), "text-cursor-input");
    const text = el.createDiv({ cls: "a4p-rw-insert-bar-text" });
    const ask = text.createDiv({ cls: "a4p-rw-insert-bar-ask" });
    ask.appendText("여기에 ");
    ask.createSpan({ cls: "a4p-rw-insert-bar-name", text: this.opts.what });
    ask.appendText(`${this.opts.whatTail} 넣을까요?`);
    text.createDiv({ cls: "a4p-rw-insert-bar-place", text: place.label });
    text.createDiv({
      cls: "a4p-rw-insert-bar-hint",
      // 읽기 화면에서는 커서를 옮길 수 없고 자리 표시도 세우지 못한다
      text: this.cm
        ? "본문의 다른 곳을 누르면 그 자리로 바뀝니다"
        : "읽기 화면입니다 — 자리를 바꾸려면 취소한 뒤 편집 화면에서 커서를 두세요",
    });
    const btns = el.createDiv({ cls: "a4p-rw-insert-bar-btns" });
    const { preferred } = this.opts;
    // 지금 고른 형식을 맨 앞에 강조하고, 나머지 기본 형식을 옆에 둔다(내 형식은 고른 때만)
    const formats: CitationFormat[] = [
      preferred,
      ...(["callout", "inline", "footnote"] as CitationFormat[]).filter((f) => f !== preferred),
    ];
    for (const format of formats) {
      const spec = FORMAT_BUTTONS[format];
      const btn = btns.createEl("button", {
        cls: format === preferred ? "mod-cta" : "",
        text: spec.label,
      });
      btn.setAttr("aria-label", spec.hint);
      btn.addEventListener("click", () => this.finish(format));
    }
    btns.createEl("button", { text: "취소" }).addEventListener("click", () => this.finish(null));
  }

  private finish(format: CitationFormat | null): void {
    if (this.gone || !this.asking) return;
    this.asking = false;
    let message = "넣지 않았습니다";
    if (format) {
      const place = this.opts.getPlace(this.moved);
      const lineNo = this.opts.insert(place, format);
      if (this.gone) return;
      if (lineNo !== null) {
        this.inserted = true;
        const what = FORMAT_BUTTONS[format].done;
        message = place.atEnd
          ? `노트 맨 끝(${lineNo}번째 줄)에 ${what} 넣었습니다`
          : `${lineNo}번째 줄에 ${what} 넣었습니다`;
      }
    }
    const inserted = this.inserted;
    const el = this.el;
    el.empty();
    el.toggleClass("is-done", inserted);
    setIcon(el.createSpan({ cls: "a4p-rw-insert-bar-icon" }), inserted ? "check" : "x");
    el.createDiv({ cls: "a4p-rw-insert-bar-text" }).createDiv({
      cls: "a4p-rw-insert-bar-ask",
      text: message,
    });
    const btns = el.createDiv({ cls: "a4p-rw-insert-bar-btns" });
    btns.createEl("button", { text: "검색 창으로 돌아가기" }).addEventListener("click", () => {
      this.dismiss();
      this.opts.back();
    });
    btns.createEl("button", { text: "닫기" }).addEventListener("click", () => this.dismiss());
    this.reposition();
    this.startTimer();
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = window.setTimeout(() => this.dismiss(), DONE_LINGER_MS);
  }

  private stopTimer(): void {
    if (this.timer !== null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  /** 넣을 자리(끝난 뒤에는 넣은 인용 끝)에 표시를 세우고 띠를 그 줄 바로 아래(자리가 없으면 위)에 둔다 */
  private reposition = (): void => {
    if (this.gone) return;
    const { view } = this.opts;
    const box = view.contentEl.getBoundingClientRect();
    const { editor } = view;
    let at: { left: number; top: number; bottom: number } | null = null;
    if (this.cm) {
      const pos = this.asking ? this.opts.getPlace(this.moved).pos : editor.getCursor("to");
      try {
        at = this.cm.coordsAtPos(editor.posToOffset(pos));
      } catch {
        at = null;
      }
      // 화면 밖으로 스크롤된 자리는 표시하지 않는다
      if (at && (at.bottom < box.top || at.top > box.bottom)) at = null;
    }
    const barW = this.el.offsetWidth;
    const barH = this.el.offsetHeight;
    const clampLeft = (x: number): number =>
      Math.max(box.left + GAP, Math.min(x, box.right - barW - GAP));
    // 취소한 뒤에는 표시를 세우지 않는다
    const mark = at !== null && (this.asking || this.inserted);
    this.markEl.style.display = mark ? "" : "none";
    if (!at) {
      this.el.style.left = `${clampLeft(box.left + (box.width - barW) / 2)}px`;
      this.el.style.top = `${box.top + GAP}px`;
      return;
    }
    this.markEl.style.left = `${at.left - 1}px`;
    this.markEl.style.top = `${at.top}px`;
    this.markEl.style.height = `${at.bottom - at.top}px`;
    const below = at.bottom + GAP;
    const top = below + barH <= box.bottom - GAP ? below : at.top - barH - GAP;
    this.el.style.left = `${clampLeft(at.left - 24)}px`;
    this.el.style.top = `${Math.max(box.top + GAP, top)}px`;
  };
}

import { ItemView, Menu, Notice, setIcon, WorkspaceLeaf } from "obsidian";
import {
  describeRequestError,
  ReadwiseApiError,
  ReadwiseAuthError,
  ReadwiseClient,
  ReadwiseNoReviewError,
  ReadwiseRateLimitError,
  TOKEN_HELP,
} from "./api";
import { BookSuggestModal } from "./book-suggest-modal";
import {
  citationOptions,
  formatDailyCitation,
  formatHitCitation,
  insertCitation,
  insertDailyCitation,
  insertDailyCitations,
} from "./citation";
import { dragCitation } from "./citation-format";
import {
  createHighlightNoteFromDaily,
  createHighlightNoteFromHit,
} from "./highlight-note";
import {
  ActiveFilters,
  collectFilterOptions,
  FilterOptions,
  hasActiveFilters,
} from "./filters";
import { formatRelative, highlightSpotLink, renderTextWithMarks } from "./hit-render";
import type ReadwiseSearchPlugin from "./main";
import type { NoteIndexChange } from "./note-index";
import { describeQuery } from "./query";
import {
  highlightTime,
  isKeptByNote,
  isVisibleHighlight,
  SearchHit,
  searchWithFallback,
  SortMode,
} from "./search";
import { DailyReview, DailyReviewHighlight } from "./types";

export const VIEW_TYPE_READWISE_SEARCH = "a4p-readwise-search-view";

export type ReadwiseTab = "search" | "daily";

const DEBOUNCE_MS = 150;
const SNIPPET_MAX = 280;
/** 결과 카드를 한 번에 그리는 장수 — 사이드 패널 한두 화면 분량 */
const CARD_CHUNK = 20;
const TAG_VISIBLE_LIMIT = 20;

export class ReadwiseSearchView extends ItemView {
  private plugin: ReadwiseSearchPlugin;
  private tabsEl!: HTMLDivElement;
  private bodyEl!: HTMLDivElement;
  private activeTab: ReadwiseTab = "search";

  // Search tab state
  private inputEl: HTMLInputElement | null = null;
  private filtersEl: HTMLDivElement | null = null;
  private searchStatusEl: HTMLDivElement | null = null;
  private searchResultsEl: HTMLDivElement | null = null;
  private debounceTimer: number | null = null;
  /** 결과 카드를 나눠 그리는 작업 번호 (renderSearchResults) */
  private renderJob = 0;
  /** 검색 탭으로 돌아왔을 때 되돌릴 목록 위치 — 한 번 쓰고 비운다 */
  private pendingScroll = 0;
  private currentQuery = "";
  /** 카드에서 강조할 낱말 — 조사를 떼고 찾았으면 뗀 낱말 (searchWithFallback) */
  private markTerms: string[] = [];
  private filters: ActiveFilters = {
    bookIds: new Set(),
    tagNames: new Set(),
    categories: new Set(),
  };
  private options: FilterOptions = { books: [], tags: [], categories: [] };
  private tagsExpanded = false;
  /** 태그 섹션 펼침 여부 — 기본 접힘(공간 확보, 2026-09-20 사용자 요청). 세션 상태, 설정에 저장 안 함 */
  private tagsOpen = false;
  /** 「더 보기」로 펼쳐 둔 긴 밑줄 — 다시 검색해 카드를 새로 그려도 펼친 채로 남는다 (뷰 세션 상태) */
  private expanded = new Set<number>();
  private sortMode: SortMode;

  // Daily tab state
  private dailyStatusEl: HTMLDivElement | null = null;
  private dailyActionsEl: HTMLDivElement | null = null;
  private dailyResultsEl: HTMLDivElement | null = null;
  private dailyReview: DailyReview | null = null;
  private dailyLoading = false;
  private dailyFetched = false;

  constructor(leaf: WorkspaceLeaf, plugin: ReadwiseSearchPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.sortMode = plugin.settings.defaultSort;
  }

  getViewType(): string {
    return VIEW_TYPE_READWISE_SEARCH;
  }

  getDisplayText(): string {
    return "A4P Readwise Search";
  }

  getIcon(): string {
    return "bookmark";
  }

  async onOpen() {
    const root = this.containerEl.children[1] as HTMLElement;
    root.empty();
    root.addClass("a4p-rw-panel");
    this.applyFontScale();

    this.tabsEl = root.createDiv({ cls: "a4p-rw-tabs" });
    this.bodyEl = root.createDiv({ cls: "a4p-rw-body-area" });

    // 노트 생성·삭제·이동 시 해당 카드의 버튼만 제자리에서 갱신 (뷰가 닫히면 자동 해제)
    this.registerEvent(this.plugin.noteIndex.onChange((ids) => this.refreshNoteButtons(ids)));

    this.renderTabs();
    this.renderActiveTab();
  }

  async onClose() {
    this.renderJob++;
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
  }

  /** 설정의 fontScale(%)을 패널 CSS 변수로 반영 — 슬라이더 변경 시에도 호출됨 */
  applyFontScale() {
    const root = this.containerEl.children[1];
    if (!(root instanceof HTMLElement)) return;
    const scale = this.plugin.settings.fontScale / 100;
    root.style.setProperty("--a4p-rw-font-scale", String(scale));
  }

  setTab(tab: ReadwiseTab) {
    if (this.activeTab === tab) {
      if (tab === "daily" && !this.dailyFetched) void this.fetchDaily();
      return;
    }
    // 검색 탭을 떠날 때 목록 위치를 기억했다가, 돌아오면 그 자리로 (복습 탭을 다녀오면 맨 위로 가던 것)
    if (this.activeTab === "search") this.pendingScroll = this.searchResultsEl?.scrollTop ?? 0;
    this.activeTab = tab;
    this.renderTabs();
    this.renderActiveTab();
  }

  private renderTabs() {
    this.tabsEl.empty();
    const tabs: { key: ReadwiseTab; label: string; icon: string }[] = [
      { key: "search", label: "검색", icon: "search" },
      { key: "daily", label: "Daily Review", icon: "calendar-days" },
    ];
    for (const t of tabs) {
      const el = this.tabsEl.createDiv({ cls: "a4p-rw-tab" });
      const iconEl = el.createSpan({ cls: "a4p-rw-tab-icon" });
      setIcon(iconEl, t.icon);
      el.createSpan({ cls: "a4p-rw-tab-label", text: t.label });
      if (t.key === this.activeTab) el.addClass("is-active");
      el.addEventListener("click", () => this.setTab(t.key));
    }
  }

  private renderActiveTab() {
    this.bodyEl.empty();
    if (this.activeTab === "search") this.renderSearchTab();
    else this.renderDailyTab();
  }

  // ───────── Search tab ─────────

  private renderSearchTab() {
    const root = this.bodyEl;

    const header = root.createDiv({ cls: "a4p-rw-header a4p-rw-search-header" });
    const inputWrap = header.createDiv({ cls: "a4p-rw-input-wrap" });
    const inputIcon = inputWrap.createSpan({ cls: "a4p-rw-input-icon" });
    setIcon(inputIcon, "search");

    this.inputEl = inputWrap.createEl("input", {
      cls: "a4p-rw-search-input",
      attr: { type: "text", placeholder: "검색 — \"구절\" · -빼기 · 책: · #태그" },
    });
    this.inputEl.value = this.currentQuery;
    this.inputEl.addEventListener("input", () => {
      this.updateClearButton();
      this.scheduleSearch();
    });

    const clearBtn = inputWrap.createSpan({ cls: "a4p-rw-input-clear" });
    setIcon(clearBtn, "x");
    clearBtn.setAttr("aria-label", "검색어 지우기");
    clearBtn.addEventListener("click", () => {
      if (!this.inputEl) return;
      this.inputEl.value = "";
      this.currentQuery = "";
      this.updateClearButton();
      this.runSearch();
      this.inputEl.focus();
    });

    const syncBtn = header.createEl("button", { cls: "a4p-rw-sync-btn" });
    setIcon(syncBtn, "refresh-cw");
    // 말풍선에 마지막으로 받은 때를 함께 — 올릴 때마다 새로 계산한다
    const syncLabel = () => {
      const last = formatRelative(this.plugin.settings.lastSyncAt);
      syncBtn.setAttr(
        "aria-label",
        last ? `Readwise에서 바뀐 것만 받아오기 — 마지막 동기화 ${last}` : "Readwise에서 바뀐 것만 받아오기",
      );
    };
    syncLabel();
    syncBtn.addEventListener("mouseenter", syncLabel);
    syncBtn.addEventListener("click", () => void this.runSyncFromPanel(syncBtn));

    // 지금 검색어·필터 그대로 큰 검색 창에서 보기 (v0.3.0)
    const bigBtn = header.createEl("button", { cls: "a4p-rw-big-btn" });
    setIcon(bigBtn.createSpan({ cls: "a4p-rw-big-btn-icon" }), "maximize-2");
    bigBtn.createSpan({ text: "크게 보기" });
    bigBtn.setAttr("aria-label", "큰 검색 창에서 보기 — 지금 검색어·필터·정렬이 그대로 넘어갑니다");
    bigBtn.addEventListener("click", () =>
      this.plugin.openBrowser({
        query: this.currentQuery,
        sort: this.sortMode,
        filters: {
          bookIds: new Set(this.filters.bookIds),
          tagNames: new Set(this.filters.tagNames),
          categories: new Set(this.filters.categories),
        },
      }),
    );

    this.filtersEl = root.createDiv({ cls: "a4p-rw-filters" });
    this.searchStatusEl = root.createDiv({ cls: "a4p-rw-status" });
    this.searchResultsEl = root.createDiv({ cls: "a4p-rw-results" });

    this.rebuildFilterOptions();
    this.renderFilters();
    this.updateClearButton();
    this.runSearch();
  }

  private updateClearButton() {
    if (!this.inputEl) return;
    const wrap = this.inputEl.closest(".a4p-rw-input-wrap");
    if (!(wrap instanceof HTMLElement)) return;
    wrap.toggleClass("has-value", this.inputEl.value.length > 0);
  }

  private rebuildFilterOptions() {
    const vis = this.plugin.visibility();
    this.options = collectFilterOptions(this.plugin.cache.books, (h) => isVisibleHighlight(h, vis));
  }

  private scheduleSearch() {
    if (!this.inputEl) return;
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.currentQuery = this.inputEl?.value ?? "";
      this.runSearch();
    }, DEBOUNCE_MS);
  }

  private renderFilters() {
    if (!this.filtersEl) return;
    const el = this.filtersEl;
    el.empty();

    if (this.plugin.cache.books.length === 0) return;

    const row = el.createDiv({ cls: "a4p-rw-filter-row" });

    const currentBookId =
      this.filters.bookIds && this.filters.bookIds.size > 0
        ? Array.from(this.filters.bookIds)[0]
        : null;
    const currentBookLabel =
      currentBookId !== null
        ? this.options.books.find((b) => b.id === currentBookId)?.label ?? "..."
        : "(전체)";

    const bookBtn = row.createEl("button", { cls: "a4p-rw-filter-trigger" });
    bookBtn.createSpan({ cls: "a4p-rw-filter-trigger-label", text: "책:" });
    bookBtn.createSpan({
      cls: "a4p-rw-filter-trigger-value",
      text: truncate(currentBookLabel, 28),
    });
    bookBtn.addEventListener("click", () => {
      new BookSuggestModal(this.app, this.options.books, (id) => {
        this.filters.bookIds = id !== null ? new Set([id]) : new Set();
        this.renderFilters();
        this.runSearch();
      }).open();
    });

    const catSel = row.createEl("select", { cls: "a4p-rw-filter-select" });
    catSel.createEl("option", { value: "", text: "카테고리: (전체)" });
    for (const c of this.options.categories) {
      catSel.createEl("option", { value: c, text: this.categoryLabel(c) });
    }
    const currentCat = this.filters.categories && this.filters.categories.size > 0
      ? Array.from(this.filters.categories)[0]
      : "";
    if (currentCat) catSel.value = currentCat;
    catSel.addEventListener("change", () => {
      const v = catSel.value;
      this.filters.categories = v ? new Set([v]) : new Set();
      this.runSearch();
    });

    const sortSel = row.createEl("select", { cls: "a4p-rw-filter-select a4p-rw-sort-select" });
    const sorts: { v: SortMode; label: string }[] = [
      { v: "relevance", label: "정렬: 관련도" },
      { v: "recent", label: "정렬: 최신순" },
      { v: "oldest", label: "정렬: 오래된순" },
      { v: "book", label: "정렬: 책별" },
    ];
    for (const s of sorts) {
      sortSel.createEl("option", { value: s.v, text: s.label });
    }
    sortSel.value = this.sortMode;
    sortSel.addEventListener("change", () => {
      this.sortMode = sortSel.value as SortMode;
      this.runSearch();
    });

    const clearBtn = row.createEl("button", {
      cls: "a4p-rw-filter-clear",
      text: "초기화",
    });
    clearBtn.addEventListener("click", () => {
      this.filters = { bookIds: new Set(), tagNames: new Set(), categories: new Set() };
      this.tagsExpanded = false;
      this.tagsOpen = false;
      this.sortMode = this.plugin.settings.defaultSort;
      this.renderFilters();
      this.runSearch();
    });

    if (this.options.tags.length > 0) {
      // 태그는 기본 접힘 — 한 줄 토글만 두고 칩과 더보기는 열었을 때만 그린다
      const selected = this.filters.tagNames?.size ?? 0;
      const toggle = el.createDiv({ cls: "a4p-rw-tags-toggle" });
      toggle.toggleClass("is-open", this.tagsOpen);
      toggle.setAttr("role", "button");
      toggle.setAttr("aria-expanded", String(this.tagsOpen));
      const toggleIcon = toggle.createSpan({ cls: "a4p-rw-tags-toggle-icon" });
      setIcon(toggleIcon, this.tagsOpen ? "chevron-down" : "chevron-right");
      toggle.createSpan({
        cls: "a4p-rw-tags-toggle-label",
        text: this.tagsOpen ? "태그 접기" : "태그 열기",
      });
      toggle.createSpan({
        cls: "a4p-rw-tags-toggle-meta",
        text:
          selected > 0
            ? `${selected}개 선택 · 전체 ${this.options.tags.length}개`
            : `${this.options.tags.length}개`,
      });
      toggle.addEventListener("click", () => {
        this.tagsOpen = !this.tagsOpen;
        this.renderFilters();
      });
    }

    if (this.options.tags.length > 0 && this.tagsOpen) {
      const tagsRow = el.createDiv({ cls: "a4p-rw-tag-row" });
      const limit = this.tagsExpanded ? this.options.tags.length : TAG_VISIBLE_LIMIT;
      const visible = this.options.tags.slice(0, limit);
      for (const t of visible) {
        const chip = tagsRow.createSpan({
          cls: "a4p-rw-tag-toggle",
          text: `#${t.name}`,
        });
        if (this.filters.tagNames?.has(t.name)) chip.addClass("is-active");
        chip.addEventListener("click", () => {
          if (!this.filters.tagNames) this.filters.tagNames = new Set();
          if (this.filters.tagNames.has(t.name)) this.filters.tagNames.delete(t.name);
          else this.filters.tagNames.add(t.name);
          this.renderFilters();
          this.runSearch();
        });
      }
      if (this.options.tags.length > TAG_VISIBLE_LIMIT) {
        const more = tagsRow.createSpan({
          cls: "a4p-rw-tag-more",
          text: this.tagsExpanded
            ? "접기"
            : `+${this.options.tags.length - TAG_VISIBLE_LIMIT} 더보기`,
        });
        more.addEventListener("click", () => {
          this.tagsExpanded = !this.tagsExpanded;
          this.renderFilters();
        });
      }
    }
  }

  private categoryLabel(c: string): string {
    const map: Record<string, string> = {
      books: "책",
      articles: "아티클",
      tweets: "트윗",
      podcasts: "팟캐스트",
      supplementals: "보조자료",
    };
    return map[c] ?? c;
  }

  private runSearch() {
    if (!this.searchStatusEl || !this.searchResultsEl) return;
    const books = this.plugin.cache.books;

    if (books.length === 0) {
      this.renderSearchEmpty();
      return;
    }

    const query = this.currentQuery.trim();
    const filtersActive = hasActiveFilters(this.filters);
    const isDefaultView = !query && !filtersActive;
    // Readwise에서 지웠거나 버린 하이라이트는 메모 노트가 있는 것만 보인다
    const outcome = searchWithFallback(
      books,
      query,
      this.filters,
      this.sortMode,
      this.plugin.visibility(),
    );
    const hits = outcome.hits;
    this.markTerms = outcome.terms;
    const filterSummary = this.summarizeFilters();

    // 패널은 100건까지만 보인다 — 잘렸으면 전체 건수와 나머지를 보는 길을 함께 알린다
    const cut = outcome.total > hits.length;
    const count = cut
      ? `전체 ${outcome.total.toLocaleString()}건 중 ${hits.length}건 (나머지는 「크게 보기」)`
      : `${hits.length}건`;
    let base: string;
    if (hits.length === 0) {
      base = "결과 없음";
    } else if (isDefaultView) {
      base = count;
    } else if (outcome.mode === "qwerty") {
      base = `${count} · 영문 자판을 한글로 바꿔 찾음 (${outcome.converted.map((c) => `${c.from} → ${c.to}`).join(", ")})`;
    } else if (outcome.mode === "stem") {
      base = `${count} · 조사를 뗀 낱말로 찾음`;
    } else if (outcome.mode === "partial") {
      base = `${count} · 모든 낱말이 든 결과가 없어 일부만 맞는 결과 (본문에서 맞은 낱말 수 순)`;
    } else {
      base = count;
    }
    const condition = outcome.query.hasSyntax ? describeQuery(outcome.query) : "";
    this.searchStatusEl.setText(
      [base, condition && `조건: ${condition}`, filterSummary].filter(Boolean).join(" · "),
    );
    if (hits.length === 0) this.renderNoResults(filtersActive);
    else this.renderSearchResults(hits);
  }

  /** 맞는 밑줄이 없을 때 — 빈 목록 대신 무엇을 해 볼지 알린다 (큰 검색 창과 같은 문구) */
  private renderNoResults(filtersActive: boolean) {
    const el = this.searchResultsEl;
    if (!el) return;
    this.renderJob++;
    el.empty();
    const empty = el.createDiv({ cls: "a4p-rw-empty" });
    setIcon(empty.createDiv({ cls: "a4p-rw-empty-icon" }), "search-x");
    empty.createEl("p", { cls: "a4p-rw-empty-title", text: "맞는 밑줄이 없습니다" });
    empty.createEl("p", {
      cls: "a4p-rw-empty-sub",
      text: filtersActive ? "낱말을 줄이거나 필터를 풀어 보세요." : "낱말을 줄이거나 다른 말로 찾아보세요.",
    });
  }

  private summarizeFilters(): string {
    const parts: string[] = [];
    if (this.filters.bookIds && this.filters.bookIds.size > 0) {
      const id = Array.from(this.filters.bookIds)[0];
      const opt = this.options.books.find((b) => b.id === id);
      if (opt) parts.push(`책: ${truncate(opt.label, 30)}`);
    }
    if (this.filters.categories && this.filters.categories.size > 0) {
      parts.push(`카테고리: ${this.categoryLabel(Array.from(this.filters.categories)[0])}`);
    }
    if (this.filters.tagNames && this.filters.tagNames.size > 0) {
      parts.push(`태그: ${Array.from(this.filters.tagNames).map((n) => `#${n}`).join(", ")}`);
    }
    return parts.join(" · ");
  }

  private renderSearchEmpty() {
    if (!this.searchResultsEl || !this.searchStatusEl) return;
    this.searchResultsEl.empty();
    this.searchStatusEl.setText("");
    const empty = this.searchResultsEl.createDiv({ cls: "a4p-rw-empty" });
    const icon = empty.createDiv({ cls: "a4p-rw-empty-icon" });
    setIcon(icon, "book-marked");
    empty.createEl("p", {
      cls: "a4p-rw-empty-title",
      text: "아직 동기화된 데이터가 없습니다",
    });
    empty.createEl("p", {
      cls: "a4p-rw-empty-sub",
      text: "설정 → A4P Readwise Search 에서 토큰 입력 후 '전체 동기화'를 실행해주세요.",
    });
  }

  /**
   * 카드를 나눠 그린다 — 처음 한 화면 분량만 바로, 나머지는 화면을 그릴 때마다 한 묶음씩 이어서.
   * 100장을 한 번에 그리면 화면 배치까지 46ms(다음 화면까지 82ms) 걸려 글자를 칠 때마다 멈칫한다 —
   * 20장이면 10ms(27ms). 2026-12-24 개발 볼트 실측.
   * 그리는 사이 새 검색이 오면(renderJob이 바뀌면) 앞 작업은 버린다.
   */
  private renderSearchResults(hits: SearchHit[]) {
    const el = this.searchResultsEl;
    if (!el) return;
    el.empty();
    const job = ++this.renderJob;
    const win = el.ownerDocument.defaultView ?? window;
    if (this.pendingScroll > 0) {
      // 기억해 둔 자리로 돌아가려면 그 아래 카드까지 있어야 한다 — 이번만 한 번에 다 그린다
      const top = this.pendingScroll;
      this.pendingScroll = 0;
      for (const hit of hits) this.renderSearchCard(hit);
      el.scrollTop = top;
      return;
    }
    const step = (from: number) => {
      if (job !== this.renderJob || this.searchResultsEl !== el) return;
      // 창이 가려져 있으면 화면 그리기 신호가 오지 않는다 — 그때는 배치 비용도 없으니 한 번에 다 그린다
      const to = el.ownerDocument.hidden ? hits.length : Math.min(hits.length, from + CARD_CHUNK);
      for (let i = from; i < to; i++) this.renderSearchCard(hits[i]);
      if (to < hits.length) win.requestAnimationFrame(() => step(to));
    };
    step(0);
  }

  private renderSearchCard(hit: SearchHit) {
    if (!this.searchResultsEl) return;
    // is-<종류> — 왼쪽 막대와 올림 테두리의 종류 색 (styles.css --a4p-rw-cat)
    const card = this.searchResultsEl.createDiv({ cls: `a4p-rw-card is-${hit.book.category}` });

    this.attachDrag(card, () => formatHitCitation(hit, citationOptions(this.plugin.settings)));
    this.addDragHandle(card);

    const terms = this.markTerms;

    const meta = card.createDiv({ cls: "a4p-rw-meta" });
    const titleRow = meta.createDiv({ cls: "a4p-rw-meta-title-row" });
    const titleText = hit.book.title || "제목 없음";
    const titleEl = titleRow.createSpan({ cls: "a4p-rw-title" });
    renderTextWithMarks(titleEl, titleText, terms);

    const subRow = meta.createDiv({ cls: "a4p-rw-meta-sub-row" });
    const author = hit.book.author?.trim();
    if (author) subRow.createSpan({ cls: "a4p-rw-author", text: author });
    renderCategoryChip(subRow, hit.book.category);
    // 메모 노트 덕분에만 보이는 카드 — 노트를 지우면 목록에서 빠진다 (refreshNoteButtons)
    if (isKeptByNote(hit.highlight, this.plugin.visibility())) card.dataset.deleted = "1";
    if (hit.highlight.is_deleted) {
      card.addClass("is-deleted");
      subRow
        .createSpan({ cls: "a4p-rw-deleted-chip", text: "Readwise에서 삭제됨" })
        .setAttr("aria-label", "Readwise에서 지운 하이라이트입니다. 메모 노트가 있어 남겨 두었습니다");
    } else if (hit.highlight.is_discard) {
      card.addClass("is-deleted");
      subRow
        .createSpan({ cls: "a4p-rw-deleted-chip", text: "버린 밑줄" })
        .setAttr("aria-label", "Readwise에서 버림(discard)으로 표시한 하이라이트입니다");
    }
    // 실제로 하이라이트한 시각 기준 (Readwise updated_at은 재업로드로 옛 항목도 갱신됨)
    const whenIso = highlightTime(hit.highlight);
    const when = formatRelative(whenIso);
    if (when) {
      subRow.createSpan({ cls: "a4p-rw-time", text: when }).setAttr(
        "aria-label",
        `하이라이트: ${new Date(whenIso).toLocaleString()}`,
      );
    }

    this.renderCardBody(card, hit.highlight.id, hit.highlight.text ?? "", terms);

    const note = (hit.highlight.note ?? "").trim();
    if (note) {
      const noteEl = card.createDiv({ cls: "a4p-rw-note" });
      renderTextWithMarks(noteEl, note, terms);
    }

    const tags = [
      ...(hit.highlight.tags ?? []),
      ...(hit.book.book_tags ?? []),
    ];
    if (tags.length > 0) {
      const tagsEl = card.createDiv({ cls: "a4p-rw-tags" });
      const seen = new Set<string>();
      for (const tag of tags) {
        if (seen.has(tag.name)) continue;
        seen.add(tag.name);
        tagsEl.createSpan({ cls: "a4p-rw-tag", text: `#${tag.name}` });
      }
    }

    const actions = card.createDiv({ cls: "a4p-rw-actions" });
    const insertBtn = makeIconButton(actions, "quote", "인용 삽입", "a4p-rw-insert");
    insertBtn.addEventListener("click", () => {
      if (insertCitation(this.app, hit, citationOptions(this.plugin.settings))) showInserted(card, insertBtn);
    });

    const noteBtn = this.makeNoteButton(actions, hit.highlight.id);
    noteBtn.addEventListener("click", () => {
      void createHighlightNoteFromHit(this.app, this.plugin.settings, this.plugin.noteIndex, hit);
    });

    // 그 밑줄 자리로 바로 가는 주소(Reader·원문)가 있으면 그것 먼저, 없으면 Readwise 책 페이지
    const spot = highlightSpotLink(hit.highlight.url);
    const rwUrl = spot?.url ?? `https://readwise.io/bookreview/${hit.book.user_book_id}`;
    const rwLink = actions.createEl("a", { href: rwUrl, cls: "a4p-rw-link" });
    const linkIcon = rwLink.createSpan({ cls: "a4p-rw-link-icon" });
    setIcon(linkIcon, "external-link");
    rwLink.createSpan({ text: spot?.label ?? "Readwise" });
    rwLink.setAttr("target", "_blank");
    rwLink.setAttr("rel", "noopener");
    rwLink.setAttr(
      "aria-label",
      spot?.hint ?? "Readwise 책 페이지로 이동 (그곳에서 'Find similar highlights' 사용 가능)",
    );

    card.addEventListener("contextmenu", (evt) => this.showCardMenu(evt, hit, card, insertBtn, rwUrl, spot?.label));
  }

  /**
   * 카드 우클릭(휴대폰은 길게 누르기) 메뉴 — 카드 모양은 그대로 두고 자주 쓰는 일을 한 번에.
   * 단추에 없는 것: 인용·본문 복사, 이 책의 밑줄만 보기.
   */
  private showCardMenu(
    evt: MouseEvent,
    hit: SearchHit,
    card: HTMLElement,
    insertBtn: HTMLButtonElement,
    openUrl: string,
    openLabel: string | undefined,
  ) {
    evt.preventDefault();
    const opts = citationOptions(this.plugin.settings);
    const noted = this.plugin.noteIndex.has(hit.highlight.id);
    const bookId = hit.book.user_book_id;
    const onlyThisBook = this.filters.bookIds?.size === 1 && this.filters.bookIds.has(bookId);
    const menu = new Menu();
    menu.addItem((i) =>
      i.setTitle("인용 삽입").setIcon("quote").onClick(() => {
        if (insertCitation(this.app, hit, opts)) showInserted(card, insertBtn);
      }),
    );
    menu.addItem((i) =>
      i.setTitle("인용 복사").setIcon("copy").onClick(() => void copyText(formatHitCitation(hit, opts), "인용을 복사했습니다.")),
    );
    menu.addItem((i) =>
      i.setTitle("본문만 복사").setIcon("text").onClick(() => void copyText((hit.highlight.text ?? "").trim(), "본문을 복사했습니다.")),
    );
    menu.addItem((i) =>
      i
        .setTitle(noted ? "노트 열기" : "노트 생성")
        .setIcon(noted ? "file-check" : "file-plus")
        .onClick(() => void createHighlightNoteFromHit(this.app, this.plugin.settings, this.plugin.noteIndex, hit)),
    );
    menu.addSeparator();
    if (!onlyThisBook) {
      menu.addItem((i) =>
        i.setTitle("이 책의 밑줄만 보기").setIcon("book-open").onClick(() => {
          this.filters.bookIds = new Set([bookId]);
          this.renderFilters();
          this.runSearch();
        }),
      );
    }
    menu.addItem((i) =>
      i.setTitle(`${openLabel ?? "Readwise"}에서 열기`).setIcon("external-link").onClick(() => window.open(openUrl, "_blank")),
    );
    menu.showAtMouseEvent(evt);
  }

  private async runSyncFromPanel(btn: HTMLButtonElement) {
    if (this.plugin.sync.isRunning()) {
      // 자동 동기화가 도는 중에 눌렀을 때 — 아무 반응이 없으면 고장으로 보인다
      new Notice("이미 동기화가 진행 중입니다. 잠시만 기다려 주세요.");
      return;
    }
    btn.setAttr("disabled", "true");
    btn.addClass("is-syncing");
    try {
      await this.plugin.sync.run({ full: false });
    } finally {
      btn.removeAttribute("disabled");
      btn.removeClass("is-syncing");
      this.refreshAfterSync();
    }
  }

  refreshAfterSync() {
    this.rebuildFilterOptions();
    if (this.activeTab === "search") {
      this.renderFilters();
      this.runSearch();
    }
  }

  /** 노트 버튼: 인덱스에 노트가 있으면 "노트 열기", 없으면 "노트 생성" */
  private makeNoteButton(parent: HTMLElement, highlightId: number): HTMLButtonElement {
    // 처음부터 맞는 아이콘·글자로 만든다 (그렸다가 바로 지우고 다시 그리지 않게)
    const exists = this.plugin.noteIndex.has(highlightId);
    const btn = makeIconButton(
      parent,
      exists ? "file-check" : "file-plus",
      exists ? "노트 열기" : "노트 생성",
      ["a4p-rw-btn", "a4p-rw-note-btn"],
    );
    btn.dataset.highlightId = String(highlightId);
    applyNoteButtonState(btn, exists, false);
    return btn;
  }

  /**
   * 인덱스 변경 시 보이는 카드의 버튼만 갱신 — 전체 재렌더 없이 스크롤 유지 (bodyEl에는 활성 탭만 있음).
   * 단, Readwise에서 지운 카드(노트 덕에 남은 것)는 노트가 없어지면 목록에서도 빠져야 하므로 그때만 재검색.
   */
  private refreshNoteButtons(ids: NoteIndexChange) {
    const buttons = this.bodyEl.querySelectorAll<HTMLButtonElement>(
      ".a4p-rw-note-btn[data-highlight-id]",
    );
    let dropTombstone = false;
    buttons.forEach((btn) => {
      const id = Number(btn.dataset.highlightId);
      if (ids !== null && !ids.has(id)) return;
      const exists = this.plugin.noteIndex.has(id);
      applyNoteButtonState(btn, exists);
      if (!exists && btn.closest(".a4p-rw-card")?.hasAttribute("data-deleted")) dropTombstone = true;
    });
    if (dropTombstone && this.activeTab === "search") this.runSearch();
  }

  /** 설정 "버린 밑줄 숨기기"가 바뀌면 태그 목록과 결과를 다시 그린다 */
  applyVisibility() {
    this.rebuildFilterOptions();
    if (this.activeTab === "search") {
      this.renderFilters();
      this.runSearch();
    }
  }

  /** 설정의 기본 정렬이 바뀌면 열린 패널에도 즉시 반영 */
  applyDefaultSort() {
    this.sortMode = this.plugin.settings.defaultSort;
    if (this.activeTab === "search") {
      this.renderFilters();
      this.runSearch();
    }
  }

  // ───────── Daily tab ─────────

  private renderDailyTab() {
    const root = this.bodyEl;
    const header = root.createDiv({ cls: "a4p-rw-header" });
    header.createEl("h3", { text: "Daily Review" });

    this.dailyActionsEl = root.createDiv({ cls: "a4p-rw-daily-actions" });
    this.dailyStatusEl = root.createDiv({ cls: "a4p-rw-status" });
    this.dailyResultsEl = root.createDiv({ cls: "a4p-rw-results" });

    this.renderDailyActions();

    if (this.dailyReview) {
      this.dailyStatusEl.setText(
        `${this.dailyReview.highlights.length}개 항목${this.dailyReview.review_completed ? " · 오늘 복습 완료됨" : ""}`,
      );
      this.renderDailyHighlights(this.dailyReview.highlights);
    } else if (!this.dailyLoading) {
      // 받아 둔 것이 없으면(처음이거나 지난번에 실패) 다시 받는다 — 오류 뒤 돌아왔을 때 빈 화면으로 남지 않게
      void this.fetchDaily();
    }
  }

  private renderDailyActions() {
    if (!this.dailyActionsEl) return;
    const el = this.dailyActionsEl;
    el.empty();

    const refreshBtn = el.createEl("button", {
      cls: "a4p-rw-daily-btn",
      text: "새로고침",
    });
    refreshBtn.addEventListener("click", () => void this.fetchDaily());

    const insertAllBtn = el.createEl("button", {
      cls: "a4p-rw-daily-btn",
      text: "오늘 복습 전체 인용 삽입",
    });
    insertAllBtn.addEventListener("click", () => {
      if (!this.dailyReview || this.dailyReview.highlights.length === 0) {
        new Notice("삽입할 항목이 없습니다.");
        return;
      }
      const ok = insertDailyCitations(
        this.app,
        this.dailyReview.highlights,
        citationOptions(this.plugin.settings),
      );
      if (ok) new Notice(`${this.dailyReview.highlights.length}개 인용 삽입 완료`);
    });

    // 오늘의 복습 완료 표시 (v0.3.1 — 사용자가 허용한 유일한 Readwise 쓰기)
    if (this.dailyReview && this.dailyReview.highlights.length > 0) {
      if (this.dailyReview.review_completed) {
        const done = el.createEl("button", { cls: "a4p-rw-daily-btn is-done" });
        setIcon(done.createSpan(), "check");
        done.createSpan({ text: "오늘 복습 완료됨" });
        done.setAttr("disabled", "true");
      } else {
        const completeBtn = el.createEl("button", { cls: "a4p-rw-daily-btn is-cta" });
        setIcon(completeBtn.createSpan(), "check-circle");
        completeBtn.createSpan({ text: "오늘 복습 완료" });
        completeBtn.setAttr("aria-label", "Readwise에 오늘의 Daily Review를 마쳤다고 기록합니다");
        completeBtn.addEventListener("click", () => void this.completeDaily(completeBtn));
      }
    }

    if (this.dailyReview?.review_url) {
      const link = el.createEl("a", {
        text: "Readwise에서 열기",
        href: this.dailyReview.review_url,
        cls: "a4p-rw-link",
      });
      link.setAttr("target", "_blank");
      link.setAttr("rel", "noopener");
    }
  }

  private async fetchDaily() {
    if (this.dailyLoading) return;
    if (!this.dailyStatusEl || !this.dailyResultsEl) return;

    if (!this.plugin.getToken()) {
      this.dailyStatusEl.setText(this.plugin.tokenMissingMessage());
      this.dailyResultsEl.empty();
      this.dailyFetched = true;
      return;
    }

    this.dailyLoading = true;
    this.dailyStatusEl.setText("Daily Review 가져오는 중...");
    this.dailyResultsEl.empty();

    try {
      const client = new ReadwiseClient(this.plugin.getToken());
      const review = await client.getDailyReview();
      this.dailyReview = review;
      this.dailyStatusEl.setText(
        `${review.highlights.length}개 항목${review.review_completed ? " · 오늘 복습 완료됨" : ""}`,
      );
      this.renderDailyActions();
      this.renderDailyHighlights(review.highlights);
    } catch (e) {
      this.dailyReview = null;
      this.dailyStatusEl.setText(this.formatDailyError(e));
      this.renderDailyActions();
    } finally {
      this.dailyLoading = false;
      this.dailyFetched = true;
    }
  }

  private async completeDaily(btn: HTMLButtonElement) {
    if (!this.dailyReview) return;
    btn.setAttr("disabled", "true");
    try {
      const client = new ReadwiseClient(this.plugin.getToken());
      const res = await client.completeDailyReview();
      this.dailyReview.review_completed = res.review_completed !== false;
      this.dailyStatusEl?.setText(`${this.dailyReview.highlights.length}개 항목 · 오늘 복습 완료됨`);
      new Notice("Readwise에 오늘 복습 완료를 기록했습니다.");
      this.renderDailyActions();
    } catch (e) {
      const msg =
        e instanceof ReadwiseNoReviewError
          ? "Readwise가 완료로 표시할 오늘의 review를 찾지 못했습니다. 여기 보이는 목록이 지난번 review일 수 있습니다 — Readwise 웹·앱에서 오늘의 Daily Review를 연 뒤 다시 눌러 주세요."
          : this.formatDailyError(e);
      new Notice(msg, 10000);
      btn.removeAttribute("disabled");
    }
  }

  private formatDailyError(e: unknown): string {
    if (e instanceof ReadwiseNoReviewError) return e.message;
    if (e instanceof ReadwiseAuthError) return `인증 실패: ${e.message} ${TOKEN_HELP}`;
    if (e instanceof ReadwiseRateLimitError)
      return `요청이 많아 Readwise가 잠시 쉬라고 합니다. ${e.retryAfterSec}초 뒤에 다시 시도해 주세요.`;
    if (e instanceof ReadwiseApiError) return e.message;
    return describeRequestError(e);
  }

  private renderDailyHighlights(items: DailyReviewHighlight[]) {
    if (!this.dailyResultsEl) return;
    this.dailyResultsEl.empty();
    if (items.length === 0) {
      const empty = this.dailyResultsEl.createDiv({ cls: "a4p-rw-empty" });
      empty.createEl("p", { text: "오늘의 Daily Review 항목이 없습니다." });
      return;
    }
    for (const dh of items) this.renderDailyCard(dh);
  }

  private renderDailyCard(dh: DailyReviewHighlight) {
    if (!this.dailyResultsEl) return;
    const card = this.dailyResultsEl.createDiv({ cls: "a4p-rw-card" });
    if (dh.category) card.addClass(`is-${dh.category}`);

    this.attachDrag(card, () => formatDailyCitation(dh, citationOptions(this.plugin.settings)));
    this.addDragHandle(card);

    const meta = card.createDiv({ cls: "a4p-rw-meta" });
    const titleRow = meta.createDiv({ cls: "a4p-rw-meta-title-row" });
    titleRow.createSpan({ cls: "a4p-rw-title", text: dh.title || "제목 없음" });

    const subRow = meta.createDiv({ cls: "a4p-rw-meta-sub-row" });
    if (dh.author) subRow.createSpan({ cls: "a4p-rw-author", text: dh.author });
    renderCategoryChip(subRow, dh.category);
    const when = formatRelative(dh.highlighted_at);
    if (when) {
      subRow.createSpan({ cls: "a4p-rw-time", text: when }).setAttr(
        "aria-label",
        new Date(dh.highlighted_at || "").toLocaleString(),
      );
    }

    this.renderCardBody(card, dh.id, dh.text ?? "", []);

    const note = (dh.note ?? "").trim();
    if (note) card.createDiv({ cls: "a4p-rw-note" }).setText(note);

    const actions = card.createDiv({ cls: "a4p-rw-actions" });
    const insertBtn = makeIconButton(actions, "quote", "인용 삽입", "a4p-rw-insert");
    insertBtn.addEventListener("click", () => {
      if (insertDailyCitation(this.app, dh, citationOptions(this.plugin.settings))) showInserted(card, insertBtn);
    });

    const noteBtn = this.makeNoteButton(actions, dh.id);
    noteBtn.addEventListener("click", () => {
      void createHighlightNoteFromDaily(this.app, this.plugin.settings, this.plugin.noteIndex, dh);
    });

    const url = dh.highlight_url || dh.source_url || dh.url;
    if (url) {
      const link = actions.createEl("a", { href: url, cls: "a4p-rw-link" });
      const linkIcon = link.createSpan({ cls: "a4p-rw-link-icon" });
      setIcon(linkIcon, "external-link");
      link.createSpan({ text: "원문" });
      link.setAttr("target", "_blank");
      link.setAttr("rel", "noopener");
    }
  }

  /**
   * 카드 본문. 긴 밑줄은 SNIPPET_MAX자에서 자르고, 본문이나 「더 보기」를 누르면 그 자리에서 전문을 펼친다.
   * 펼친 카드는 두 겹 테두리(is-open) — 큰 검색 창의 「지금 보는 카드」와 같은 표시.
   */
  private renderCardBody(card: HTMLDivElement, id: number, raw: string, terms: string[]) {
    // 빈 줄이 여러 개 이어진 밑줄(전자책에서 옴)은 하나로 — 펼쳤을 때 구멍이 뚫려 보이지 않게
    const text = raw.replace(/\n{3,}/g, "\n\n");
    const body = card.createDiv({ cls: "a4p-rw-body" });
    if (text.length <= SNIPPET_MAX) {
      renderTextWithMarks(body, text, terms);
      return;
    }
    body.addClass("is-clip");
    const more = card.createEl("button", { cls: "a4p-rw-more" });
    const icon = more.createSpan({ cls: "a4p-rw-btn-icon" });
    const label = more.createSpan();
    const draw = () => {
      const open = this.expanded.has(id);
      body.empty();
      renderTextWithMarks(body, open ? text : text.slice(0, SNIPPET_MAX) + "…", terms);
      card.toggleClass("is-open", open);
      icon.empty();
      setIcon(icon, open ? "chevron-up" : "chevron-down");
      label.setText(open ? "접기" : "더 보기");
      more.setAttr("aria-expanded", String(open));
    };
    const toggle = () => {
      if (this.expanded.has(id)) this.expanded.delete(id);
      else this.expanded.add(id);
      draw();
      // 긴 카드를 접으면 카드 머리가 화면 밖에 남을 수 있다 — 접은 카드가 보이게
      if (!this.expanded.has(id)) card.scrollIntoView({ block: "nearest" });
    };
    body.addEventListener("click", toggle);
    more.addEventListener("click", toggle);
    draw();
  }

  private attachDrag(card: HTMLDivElement, getMarkdown: () => string) {
    card.draggable = true;
    card.addEventListener("dragstart", (e) => {
      if (!e.dataTransfer) return;
      e.dataTransfer.setData("text/plain", dragCitation(getMarkdown()));
      e.dataTransfer.effectAllowed = "copy";
      card.addClass("is-dragging");
    });
    card.addEventListener("dragend", () => {
      card.removeClass("is-dragging");
    });
  }

  private addDragHandle(card: HTMLDivElement) {
    const handle = card.createSpan({ cls: "a4p-rw-drag-handle" });
    setIcon(handle, "grip-vertical");
    handle.setAttr("aria-label", "드래그하여 노트에 삽입");
  }
}

const insertedTimers = new WeakMap<HTMLElement, number>();

/** 「인용 삽입」을 누른 뒤의 반응 — 단추가 잠깐 「넣었습니다」로 바뀌고 카드 테두리가 한 번 깜빡인다 */
function showInserted(card: HTMLElement, btn: HTMLButtonElement) {
  const icon = btn.querySelector<HTMLElement>(".a4p-rw-btn-icon");
  const label = btn.querySelector<HTMLElement>(".a4p-rw-btn-label");
  if (!icon || !label) return;
  const paint = (done: boolean) => {
    icon.empty();
    setIcon(icon, done ? "check" : "quote");
    label.setText(done ? "넣었습니다" : "인용 삽입");
    btn.toggleClass("is-done", done);
  };
  window.clearTimeout(insertedTimers.get(btn));
  paint(true);
  card.removeClass("is-flash");
  void card.offsetWidth; // 이어서 또 눌러도 깜빡임을 처음부터
  card.addClass("is-flash");
  insertedTimers.set(
    btn,
    window.setTimeout(() => {
      paint(false);
      card.removeClass("is-flash");
    }, 1300),
  );
}

async function copyText(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    new Notice(done);
  } catch {
    new Notice("복사하지 못했습니다.");
  }
}

function truncate(s: string, n: number): string {
  return s.length > n ? s.slice(0, n) + "…" : s;
}

function makeIconButton(
  parent: HTMLElement,
  icon: string,
  label: string,
  cls: string | string[],
): HTMLButtonElement {
  const btn = parent.createEl("button", { cls });
  const iconEl = btn.createSpan({ cls: "a4p-rw-btn-icon" });
  setIcon(iconEl, icon);
  btn.createSpan({ cls: "a4p-rw-btn-label", text: label });
  return btn;
}

/** 노트 버튼의 아이콘·라벨·스타일을 노트 존재 여부에 맞춘다 */
function applyNoteButtonState(btn: HTMLButtonElement, exists: boolean, redraw = true) {
  if (redraw) {
    const iconEl = btn.querySelector<HTMLElement>(".a4p-rw-btn-icon");
    if (iconEl) {
      iconEl.empty();
      setIcon(iconEl, exists ? "file-check" : "file-plus");
    }
    btn.querySelector<HTMLElement>(".a4p-rw-btn-label")?.setText(exists ? "노트 열기" : "노트 생성");
  }
  btn.toggleClass("is-existing", exists);
  btn.setAttr(
    "aria-label",
    exists ? "이 하이라이트의 메모가 이미 있습니다 — 클릭하면 엽니다" : "이 하이라이트로 새 메모를 만듭니다",
  );
}

function renderCategoryChip(el: HTMLElement, category: string | null | undefined) {
  if (!category) return;
  const labels: Record<string, string> = {
    books: "책",
    articles: "아티클",
    tweets: "트윗",
    podcasts: "팟캐스트",
    supplementals: "보조",
  };
  const label = labels[category] ?? category;
  el.createSpan({
    cls: `a4p-rw-category-chip is-${category}`,
    text: label,
  });
}


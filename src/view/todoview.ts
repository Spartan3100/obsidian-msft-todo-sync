import { ItemView, Menu, Notice, TFile, WorkspaceLeaf, debounce, setIcon } from "obsidian";
import type MsftTodoSyncPlugin from "../main";
import { ChecklistItem, DateTimeTimeZone, Importance, TodoTask } from "../graph/types";
import { dateToGraph, graphDateOnly } from "../parser/tasks";
import { ReschedulePreviewModal, RescheduleItem } from "../sync/reschedule";
import { computeMetrics } from "../report/metrics";
import { DeleteListModal } from "../deleteList";
import { buildFromSpec, buildRecurrence, describeRecurrence, parseSpec, RecurrenceSpec, RepeatKind } from "../recurrence";
import { renderRecurrenceEditor } from "../recurrenceEditor";
import { AddTaskModal } from "../addTask";
import { PrioritizeModal } from "../prioritize";
import { playCompleteChime } from "../sound";

const REPEAT_OPTIONS: { kind: RepeatKind; label: string }[] = [
	{ kind: "daily", label: "Daily" },
	{ kind: "weekdays", label: "Weekdays" },
	{ kind: "weekly", label: "Weekly" },
	{ kind: "monthly", label: "Monthly" },
	{ kind: "yearly", label: "Yearly" },
];
import { PromptModal } from "../prompt";

export const VIEW_TYPE_TODO = "msft-todo-view";

type SortMode = "manual" | "due" | "importance" | "created";
type SmartKey = "today" | "important" | "planned" | "assigned" | "all" | "completed";
type Selection =
	| { kind: "smart"; key: SmartKey }
	| { kind: "list"; id: string }
	| { kind: "calendar"; listId?: string }
	| { kind: "report"; listId?: string };

interface TaskItem {
	task: TodoTask;
	listId: string;
	listName: string;
}

const SMART_LISTS: { key: SmartKey; label: string; icon: string }[] = [
	{ key: "today", label: "My Day", icon: "sun" },
	{ key: "important", label: "Important", icon: "star" },
	{ key: "planned", label: "Planned", icon: "calendar-clock" },
	{ key: "assigned", label: "Assigned to me", icon: "users" },
	{ key: "all", label: "Tasks", icon: "list" },
	{ key: "completed", label: "Completed", icon: "check-check" },
];

function isDone(t: TodoTask): boolean {
	return t.status === "completed";
}

function localToday(): string {
	const d = new Date();
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${mm}-${dd}`;
}

function importanceRank(t: TodoTask): number {
	if (t.importance === "high") return 0;
	if (t.importance === "low") return 2;
	return 1;
}

function firstOfMonth(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), 1);
}

function isoDate(d: Date): string {
	const mm = String(d.getMonth() + 1).padStart(2, "0");
	const dd = String(d.getDate()).padStart(2, "0");
	return `${d.getFullYear()}-${mm}-${dd}`;
}

/** A reminder datetime `daysAhead` from now at `hour` local, in the local zone. */
function reminderAt(daysAhead: number, hour: number): DateTimeTimeZone {
	const d = new Date();
	d.setDate(d.getDate() + daysAhead);
	const p = (n: number) => String(n).padStart(2, "0");
	const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
	return {
		dateTime: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(hour)}:00:00`,
		timeZone: tz,
	};
}

/**
 * Read-only To Do-style view (spec §12), brought forward. Reads the last-synced
 * snapshot from StateStore. Smart lists, sort dropdown, show/hide completed.
 * Checking off / adding tasks becomes live once two-way sync (Phase 3) lands.
 */
export class TodoView extends ItemView {
	plugin: MsftTodoSyncPlugin;

	private sel: Selection = { kind: "smart", key: "today" };
	private sort: SortMode = "due";
	private hideCompleted = true;
	private selectedTaskId: string | null = null;
	private query = "";

	// Multi-select (bulk actions). Holds task ids; anchor for shift-range.
	private multiSel = new Set<string>();
	private rangeAnchor: string | null = null;

	// Card density.
	private density: "comfortable" | "compact" = "comfortable";
	private dragTaskId: string | null = null;
	// Detail panel width (px) when docked beside the list; user-resizable.
	private detailWidth = 320;
	// Last list used by quick-add from a smart list / search.
	private lastAddListId: string | null = null;

	// Collapsed list-groups (by group name).
	private collapsedGroups = new Set<string>();

	// Current drag payload for rail drag-and-drop.
	private dragging: { type: "list" | "group"; id: string } | null = null;

	// Debounced center re-render for the search box, so typing doesn't rebuild
	// the whole list on every keystroke (fires ~220ms after the last keypress).
	private searchRender = debounce(() => this.renderCenterOnly(), 220, true);

	// Cap on how many rows a search renders at once. Broad queries (e.g. a single
	// letter) can match thousands of tasks; building that many DOM rows on the
	// main thread is what made typing feel laggy. Extra matches show a hint to
	// refine. Only applied while searching, where drag-reorder is disabled, so
	// this can't truncate a persisted manual order.
	private static readonly MAX_SEARCH_ROWS = 200;

	// Responsive state.
	private viewWidth = 1200;
	private ro?: ResizeObserver;
	private lastMode = "";

	// Calendar month cursor (first of month), and picked day.
	private calMonth: Date = firstOfMonth(new Date());
	private calDay: string | null = null;

	constructor(leaf: WorkspaceLeaf, plugin: MsftTodoSyncPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_TODO;
	}

	getDisplayText(): string {
		return "Microsoft To Do";
	}

	getIcon(): string {
		return "check-circle";
	}

	async onOpen(): Promise<void> {
		this.render();
		// Re-render only when the responsive breakpoint actually changes.
		this.ro = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width ?? this.viewWidth;
			this.viewWidth = w;
			const mode = this.modeKey(w);
			if (mode !== this.lastMode) {
				this.lastMode = mode;
				this.render();
			}
		});
		this.ro.observe(this.contentEl);

		// Esc closes the detail panel (only when focus is within this view).
		this.registerDomEvent(activeDocument, "keydown", (e) => {
			if (
				e.key === "Escape" &&
				this.selectedTaskId &&
				this.contentEl.contains(activeDocument.activeElement)
			) {
				this.closeDetail();
			}
		});
	}

	async onClose(): Promise<void> {
		this.ro?.disconnect();
		this.contentEl.empty();
	}

	/** Which responsive layout applies at this width (drives re-render). */
	private modeKey(w: number): string {
		return `${w < 700 ? "i" : "f"}${w < 620 ? "o" : "b"}${w < 900 ? "h" : "s"}`;
	}

	/** Called by the plugin after a sync completes. */
	refresh(): void {
		this.render();
	}

	private addDays(n: number): string {
		const d = new Date();
		d.setDate(d.getDate() + n);
		const mm = String(d.getMonth() + 1).padStart(2, "0");
		const dd = String(d.getDate()).padStart(2, "0");
		return `${d.getFullYear()}-${mm}-${dd}`;
	}

	/**
	 * Bulk reschedule the current view's incomplete, due-today-or-overdue tasks.
	 * defaultDate null => "pick date" (modal defaults to today).
	 */
	reschedule(defaultDate: string | null): void {
		const today = localToday();
		const items: RescheduleItem[] = this.currentItems()
			.filter((i) => {
				const due = graphDateOnly(i.task.dueDateTime);
				return !isDone(i.task) && !!due && due <= today;
			})
			.map((i) => ({
				listId: i.listId,
				msid: i.task.id,
				title: i.task.title ?? "(untitled)",
				due: graphDateOnly(i.task.dueDateTime),
			}));

		new ReschedulePreviewModal(this.app, items, defaultDate ?? today, (date) => {
			void this.plugin.mutate(async () => {
				const n = await this.plugin.engine.rescheduleTasks(
					items.map((i) => ({ listId: i.listId, msid: i.msid })),
					date
				);
				this.plugin.notify(`Rescheduled ${n} task(s) to ${date}.`);
			});
		}).open();
	}

	// ---- data ---------------------------------------------------------------

	private currentItems(): TaskItem[] {
		let items = this.plugin.state.allTasks();
		const today = localToday();

		// Search mode: match across ALL tasks, open results before completed.
		if (this.query.trim()) {
			const q = this.query.trim().toLowerCase();
			// Title is cheap; only fall back to lowercasing the (potentially large)
			// body when the title doesn't already match.
			const matches = items.filter((i) => {
				if ((i.task.title ?? "").toLowerCase().includes(q)) return true;
				const body = i.task.body?.content;
				return !!body && body.toLowerCase().includes(q);
			});
			// Single sort pass: completed last, then the active sort within each group.
			const ranked = this.sortItems(matches);
			return ranked.sort((a, b) => (isDone(a.task) ? 1 : 0) - (isDone(b.task) ? 1 : 0));
		}

		if (this.sel.kind === "list") {
			const id = this.sel.id;
			items = items.filter((i) => i.listId === id);
		} else if (this.sel.kind === "smart") {
			switch (this.sel.key) {
				case "today":
					items = items.filter((i) => {
						if (isDone(i.task)) return false;
						const due = graphDateOnly(i.task.dueDateTime);
						return due === today; // due today only (overdue -> missed section)
					});
					break;
				case "important":
					items = items.filter((i) => !isDone(i.task) && i.task.importance === "high");
					break;
				case "planned":
					items = items.filter((i) => !isDone(i.task) && !!graphDateOnly(i.task.dueDateTime));
					break;
				case "assigned":
					items = items.filter((i) => !isDone(i.task) && this.plugin.state.isShared(i.listId));
					break;
				case "completed":
					items = items.filter((i) => isDone(i.task));
					break;
				case "all":
					break;
			}
		}

		const isCompletedList = this.sel.kind === "smart" && this.sel.key === "completed";
		if (this.hideCompleted && !isCompletedList) {
			items = items.filter((i) => !isDone(i.task));
		}

		return this.sortItems(items);
	}

	/** Settings key the current view's manual order is stored under: the list id
	 *  for a concrete list, or "smart:<key>" for an aggregate smart view.
	 *  Calendar/report have no manual order (null). */
	private orderKey(): string | null {
		if (this.sel.kind === "list") return this.sel.id;
		if (this.sel.kind === "smart") return `smart:${this.sel.key}`;
		return null;
	}

	/** Stored manual order (msids) for the current view. */
	private currentOrder(): string[] {
		const key = this.orderKey();
		return key ? (this.plugin.settings.taskOrder[key] ?? []) : [];
	}

	/** Persist a new manual order. Saved through saveSettings(), which roams the
	 *  whole settings blob (order included) to the Microsoft account. */
	private saveOrder(msids: string[]): void {
		const key = this.orderKey();
		if (!key) return;
		this.plugin.settings.taskOrder[key] = msids;
		void this.plugin.saveSettings();
	}

	/** Reordering is available in any non-search view that has a stable order
	 *  key (concrete lists and smart views). Dragging auto-switches to "My
	 *  order" so it's clear the list left its previous sort. */
	private get canReorder(): boolean {
		return !this.query.trim() && this.orderKey() !== null;
	}

	private sortItems(items: TaskItem[]): TaskItem[] {
		const byTitle = (a: TaskItem, b: TaskItem) =>
			(a.task.title ?? "").localeCompare(b.task.title ?? "");

		if (this.sort === "manual") {
			const order = this.currentOrder();
			const rank = (id: string) => {
				const i = order.indexOf(id);
				return i === -1 ? Number.MAX_SAFE_INTEGER : i;
			};
			return items.sort((a, b) => {
				const d = rank(a.task.id) - rank(b.task.id);
				return d !== 0 ? d : byTitle(a, b);
			});
		}

		// Important tasks float to the top of every (non-manual) sort.
		const impFirst = (t: TodoTask) => (t.importance === "high" && !isDone(t) ? 0 : 1);

		return items.sort((a, b) => {
			const ir = impFirst(a.task) - impFirst(b.task);
			if (ir !== 0) return ir;

			if (this.sort === "due") {
				const da = graphDateOnly(a.task.dueDateTime);
				const db = graphDateOnly(b.task.dueDateTime);
				if (da && db && da !== db) return da < db ? -1 : 1;
				if (da && !db) return -1;
				if (!da && db) return 1;
				return byTitle(a, b);
			}
			if (this.sort === "importance") {
				const r = importanceRank(a.task) - importanceRank(b.task);
				return r !== 0 ? r : byTitle(a, b);
			}
			// created: newest first
			const ca = a.task.createdDateTime ?? "";
			const cb = b.task.createdDateTime ?? "";
			if (ca !== cb) return ca < cb ? 1 : -1;
			return byTitle(a, b);
		});
	}

	private openCount(pred: (i: TaskItem) => boolean): number {
		return this.plugin.state.allTasks().filter((i) => !isDone(i.task) && pred(i)).length;
	}

	// ---- render -------------------------------------------------------------

	private centerEl: HTMLElement | null = null;
	private detailEl: HTMLElement | null = null;
	private progressEl: HTMLElement | null = null;
	private progressFill: HTMLElement | null = null;
	private progressLabel: HTMLElement | null = null;

	/** Called by the plugin on each sync tick — updates only the bar. */
	setProgress(p: { current: number; total: number; label: string } | null): void {
		this.applyProgress(p);
	}

	private applyProgress(p: { current: number; total: number; label: string } | null): void {
		if (!this.progressEl || !this.progressFill || !this.progressLabel) return;
		if (!p || p.total === 0) {
			this.progressEl.setCssStyles({ display: "none" });
			return;
		}
		const pct = Math.round((p.current / p.total) * 100);
		this.progressEl.setCssStyles({ display: "block" });
		this.progressFill.setCssStyles({ width: `${pct}%` });
		this.progressLabel.setText(`Syncing ${p.current}/${p.total} · ${p.label} · ${pct}%`);
	}

	private get railIcons(): boolean {
		return this.viewWidth < 700;
	}
	private get toolbarOverflow(): boolean {
		return this.viewWidth < 620;
	}
	private get isTaskMode(): boolean {
		return this.sel.kind === "smart" || this.sel.kind === "list" || !!this.query.trim();
	}

	/** Below this width the detail panel overlays the list instead of sitting beside it. */
	private static readonly DETAIL_SIDE_MIN = 900;

	private detailOpen = false;

	private render(): void {
		const root = this.contentEl;
		root.empty();
		root.addClass("mtd-root");

		if (!this.plugin.state.hasData()) {
			this.centerEl = null;
			this.detailEl = null;
			this.renderEmpty(root);
			return;
		}

		const layout = root.createDiv({
			cls: `mtd-layout${this.railIcons ? " is-rail-icons" : ""}${this.toolbarOverflow ? " is-compact" : ""}`,
		});
		this.renderRail(layout.createDiv({ cls: "mtd-rail" }));
		this.centerEl = layout.createDiv({ cls: "mtd-center" });
		this.renderCenter(this.centerEl);

		// Detail panel: only when a task is selected. Slides in beside the list
		// when there's room, otherwise overlays from the right.
		const wantDetail = this.isTaskMode && !!this.selectedTaskId;
		const justOpened = wantDetail && !this.detailOpen;
		this.detailOpen = wantDetail;
		if (wantDetail) {
			const overlay = this.viewWidth < TodoView.DETAIL_SIDE_MIN;
			if (overlay) {
				// Dim backdrop that closes the panel on click.
				root.createDiv({ cls: "mtd-backdrop" }).onclick = () => this.closeDetail();
				this.detailEl = root.createDiv({
					cls: `mtd-detail mtd-detail-overlay${justOpened ? " is-entering" : ""}`,
				});
			} else {
				this.detailEl = layout.createDiv({
					cls: `mtd-detail mtd-detail-push${justOpened ? " is-entering" : ""}`,
				});
				this.detailEl.setCssStyles({ flexBasis: `${this.detailWidth}px` });
				this.attachResizer(this.detailEl.createDiv({ cls: "mtd-detail-resizer" }));
			}
			this.renderDetail(this.detailEl);
		} else {
			this.detailEl = null;
		}
	}

	/** Drag handle on the docked detail panel's left edge to resize it. */
	private attachResizer(handle: HTMLElement): void {
		handle.onmousedown = (down) => {
			down.preventDefault();
			const startX = down.clientX;
			const startW = this.detailWidth;
			const onMove = (m: MouseEvent) => {
				const next = Math.min(640, Math.max(240, startW + (startX - m.clientX)));
				this.detailWidth = next;
				if (this.detailEl) this.detailEl.setCssStyles({ flexBasis: `${next}px` });
			};
			const onUp = () => {
				activeDocument.removeEventListener("mousemove", onMove);
				activeDocument.removeEventListener("mouseup", onUp);
			};
			activeDocument.addEventListener("mousemove", onMove);
			activeDocument.addEventListener("mouseup", onUp);
		};
	}

	private closeDetail(): void {
		this.selectedTaskId = null;
		this.render();
	}

	/** Re-render only the center pane (keeps rail search input focused). */
	private renderCenterOnly(): void {
		if (!this.centerEl) {
			this.render();
			return;
		}
		this.centerEl.empty();
		this.renderCenter(this.centerEl);
		if (this.detailEl) {
			this.detailEl.empty();
			this.renderDetail(this.detailEl);
		}
	}

	private renderEmpty(root: HTMLElement): void {
		const box = root.createDiv({ cls: "mtd-empty" });
		box.createEl("p", { text: "No synced tasks yet." });
		const btn = box.createEl("button", { text: "Sync now", cls: "mod-cta" });
		btn.onclick = async () => {
			await this.plugin.syncNow();
			this.render();
		};
	}

	private renderRail(rail: HTMLElement): void {
		const today = localToday();

		// Search box (searches every task across all lists).
		const search = rail.createDiv({ cls: "mtd-search" });
		const searchInput = search.createEl("input", { type: "text", cls: "mtd-search-input" });
		searchInput.placeholder = "Search all tasks…";
		searchInput.value = this.query;
		searchInput.oninput = () => {
			this.query = searchInput.value;
			this.selectedTaskId = null;
			this.searchRender();
		};

		const smartCount = (key: SmartKey): number | null => {
			switch (key) {
				case "today":
					return this.openCount((i) => {
						const d = graphDateOnly(i.task.dueDateTime);
						return !!d && d <= today;
					});
				case "important":
					return this.openCount((i) => i.task.importance === "high");
				case "planned":
					return this.openCount((i) => !!graphDateOnly(i.task.dueDateTime));
				case "assigned":
					return this.openCount((i) => this.plugin.state.isShared(i.listId));
				case "all":
					return this.openCount(() => true);
				case "completed":
					return null;
			}
		};

		for (const s of SMART_LISTS) {
			this.railItem(rail, {
				icon: s.icon,
				label: s.label,
				count: smartCount(s.key),
				active: this.sel.kind === "smart" && this.sel.key === s.key,
				onClick: () => this.select({ kind: "smart", key: s.key }),
			});
		}

		// Views (calendar + reporting), like extra "tabs".
		rail.createDiv({ cls: "mtd-rail-sep" });
		rail.createDiv({ cls: "mtd-rail-heading", text: "Views" });
		this.railItem(rail, {
			icon: "calendar",
			label: "Calendar",
			count: null,
			active: this.sel.kind === "calendar" && !this.sel.listId,
			onClick: () => this.select({ kind: "calendar" }),
		});
		this.railItem(rail, {
			icon: "bar-chart-3",
			label: "Report",
			count: null,
			active: this.sel.kind === "report" && !this.sel.listId,
			onClick: () => this.select({ kind: "report" }),
		});

		const listsHead = rail.createDiv({ cls: "mtd-rail-heading mtd-rail-heading-row" });
		listsHead.createSpan({ text: "Lists" });
		const addGroup = listsHead.createSpan({ cls: "mtd-rail-addgroup" });
		setIcon(addGroup, "folder-plus");
		addGroup.setAttr("aria-label", "New group");
		addGroup.onclick = (e) => {
			e.stopPropagation();
			this.promptNewGroup();
		};
		// Dropping a list on the "Lists" heading removes it from its group.
		listsHead.ondragover = (e) => {
			if (this.dragging?.type === "list") {
				e.preventDefault();
				listsHead.addClass("mtd-drop-target");
			}
		};
		listsHead.ondragleave = () => listsHead.removeClass("mtd-drop-target");
		listsHead.ondrop = (e) => {
			e.preventDefault();
			listsHead.removeClass("mtd-drop-target");
			if (this.dragging?.type === "list") this.moveListToGroup(this.dragging.id, null);
			this.dragging = null;
		};

		this.renderListsSection(rail);
	}

	// ---- grouped lists ------------------------------------------------------

	private renderListsSection(rail: HTMLElement): void {
		const summaries = this.plugin.state.listSummaries();
		const byId = new Map(summaries.map((l) => [l.id, l]));
		const groups = this.plugin.settings.listGroups;
		const grouped = new Set<string>(groups.flatMap((g) => g.listIds));

		for (const group of groups) {
			const memberIds = group.listIds.filter((id) => byId.has(id));
			const collapsed = this.collapsedGroups.has(group.name);
			const openTotal = memberIds.reduce(
				(n, id) => n + this.plugin.state.tasksFor(id).filter((t) => !isDone(t)).length,
				0
			);

			const header = rail.createDiv({ cls: "mtd-group-header" });
			const chev = header.createSpan({ cls: "mtd-group-chev" });
			setIcon(chev, collapsed ? "chevron-right" : "chevron-down");
			const gicon = header.createSpan({ cls: "mtd-rail-icon" });
			setIcon(gicon, "folder");
			header.createSpan({ cls: "mtd-group-name", text: group.name });
			if (openTotal) header.createSpan({ cls: "mtd-rail-count", text: String(openTotal) });
			header.setAttr("aria-label", group.name);
			header.onclick = () => {
				if (collapsed) this.collapsedGroups.delete(group.name);
				else this.collapsedGroups.add(group.name);
				this.render();
			};
			header.oncontextmenu = (evt) => {
				evt.preventDefault();
				this.groupContextMenu(evt, group.name);
			};
			// Drag: reorder groups; Drop: a list joins this group, or another
			// group reorders before it.
			header.setAttr("draggable", "true");
			header.ondragstart = (e) => {
				this.dragging = { type: "group", id: group.name };
				e.dataTransfer?.setData("text/plain", group.name);
			};
			header.ondragover = (e) => {
				e.preventDefault();
				header.addClass("mtd-drop-target");
			};
			header.ondragleave = () => header.removeClass("mtd-drop-target");
			header.ondrop = (e) => {
				e.preventDefault();
				header.removeClass("mtd-drop-target");
				if (this.dragging?.type === "list") this.moveListToGroup(this.dragging.id, group.name);
				else if (this.dragging?.type === "group" && this.dragging.id !== group.name)
					this.reorderGroups(this.dragging.id, group.name);
				this.dragging = null;
			};

			if (!collapsed) {
				for (const id of memberIds) {
					const l = byId.get(id)!;
					this.renderListRow(rail, l.id, l.name, true, group.name);
				}
			}
		}

		// Ungrouped lists.
		for (const l of summaries) {
			if (grouped.has(l.id)) continue;
			this.renderListRow(rail, l.id, l.name, false);
		}
	}

	private renderListRow(
		rail: HTMLElement,
		id: string,
		name: string,
		nested: boolean,
		groupName?: string
	): void {
		const open = this.plugin.state.tasksFor(id).filter((t) => !isDone(t)).length;
		const row = this.railItem(rail, {
			icon: this.plugin.state.isShared(id) ? "users" : "list-todo",
			label: name,
			count: open || null,
			active: this.sel.kind === "list" && this.sel.id === id,
			nested,
			onClick: () => this.select({ kind: "list", id }),
			onContext: (evt) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i.setTitle("Open").setIcon("list-todo").onClick(() => this.select({ kind: "list", id }))
				);
				menu.addItem((i) =>
					i.setTitle("Report on this list").setIcon("bar-chart-3").onClick(() => this.select({ kind: "report", listId: id }))
				);
				menu.addItem((i) =>
					i.setTitle("Show in calendar").setIcon("calendar").onClick(() => this.select({ kind: "calendar", listId: id }))
				);
				menu.addSeparator();
				this.groupSubmenu(menu, id);
				menu.addSeparator();
				menu.addItem((i) =>
					i.setTitle("Delete list…").setIcon("trash-2").onClick(() =>
						new DeleteListModal(this.app, this.plugin, id, name).open()
					)
				);
				menu.showAtMouseEvent(evt);
			},
		});

		// Drag to reorder within a group / move between groups.
		row.setAttr("draggable", "true");
		row.ondragstart = (e) => {
			this.dragging = { type: "list", id };
			e.dataTransfer?.setData("text/plain", id);
			e.stopPropagation();
		};
		row.ondragover = (e) => {
			if (this.dragging?.type === "list" && this.dragging.id !== id) {
				e.preventDefault();
				row.addClass("mtd-drop-target");
			}
		};
		row.ondragleave = () => row.removeClass("mtd-drop-target");
		row.ondrop = (e) => {
			e.preventDefault();
			row.removeClass("mtd-drop-target");
			if (this.dragging?.type === "list" && this.dragging.id !== id) {
				this.dropListBefore(this.dragging.id, id, groupName);
			}
			this.dragging = null;
		};
	}

	/** Place dragged list before target. If target is grouped, join that group. */
	private dropListBefore(draggedId: string, targetId: string, targetGroup?: string): void {
		const groups = this.plugin.settings.listGroups;
		for (const g of groups) g.listIds = g.listIds.filter((x) => x !== draggedId);
		if (targetGroup) {
			const g = groups.find((x) => x.name === targetGroup);
			if (g) {
				const idx = g.listIds.indexOf(targetId);
				g.listIds.splice(idx < 0 ? g.listIds.length : idx, 0, draggedId);
			}
		}
		void this.persistGroups();
	}

	private reorderGroups(draggedName: string, targetName: string): void {
		const groups = this.plugin.settings.listGroups;
		const di = groups.findIndex((g) => g.name === draggedName);
		if (di < 0) return;
		const [g] = groups.splice(di, 1);
		const ti = groups.findIndex((x) => x.name === targetName);
		groups.splice(ti < 0 ? groups.length : ti, 0, g);
		void this.persistGroups();
	}

	// ---- group management ---------------------------------------------------

	private groupSubmenu(menu: Menu, listId: string): void {
		const groups = this.plugin.settings.listGroups;
		for (const g of groups) {
			const inGroup = g.listIds.includes(listId);
			menu.addItem((i) =>
				i
					.setTitle(`Group: ${g.name}`)
					.setChecked(inGroup)
					.onClick(() => this.moveListToGroup(listId, inGroup ? null : g.name))
			);
		}
		menu.addItem((i) =>
			i.setTitle("Group: New group…").setIcon("folder-plus").onClick(() =>
				this.promptNewGroup(listId)
			)
		);
		if (groups.some((g) => g.listIds.includes(listId))) {
			menu.addItem((i) =>
				i.setTitle("Remove from group").onClick(() => this.moveListToGroup(listId, null))
			);
		}
	}

	private groupContextMenu(evt: MouseEvent, name: string): void {
		const menu = new Menu();
		menu.addItem((i) =>
			i.setTitle("Rename group…").setIcon("pencil").onClick(() => {
				new PromptModal(
					this.app,
					{ title: "Rename group", initial: name, cta: "Rename" },
					(v) => this.renameGroup(name, v)
				).open();
			})
		);
		menu.addItem((i) =>
			i.setTitle("Delete group (keep lists)").setIcon("trash-2").onClick(() =>
				this.deleteGroup(name)
			)
		);
		menu.showAtMouseEvent(evt);
	}

	private promptNewGroup(listId?: string): void {
		new PromptModal(
			this.app,
			{ title: "New group", placeholder: "Group name", cta: "Create" },
			(name) => {
				const groups = this.plugin.settings.listGroups;
				if (!groups.some((g) => g.name === name)) groups.push({ name, listIds: [] });
				if (listId) this.moveListToGroup(listId, name);
				else void this.persistGroups();
			}
		).open();
	}

	private moveListToGroup(listId: string, groupName: string | null): void {
		const groups = this.plugin.settings.listGroups;
		for (const g of groups) g.listIds = g.listIds.filter((id) => id !== listId);
		if (groupName) {
			const g = groups.find((x) => x.name === groupName);
			if (g) g.listIds.push(listId);
		}
		void this.persistGroups();
	}

	private renameGroup(oldName: string, newName: string): void {
		const g = this.plugin.settings.listGroups.find((x) => x.name === oldName);
		if (g) g.name = newName;
		if (this.collapsedGroups.delete(oldName)) this.collapsedGroups.add(newName);
		void this.persistGroups();
	}

	private deleteGroup(name: string): void {
		this.plugin.settings.listGroups = this.plugin.settings.listGroups.filter(
			(g) => g.name !== name
		);
		this.collapsedGroups.delete(name);
		void this.persistGroups();
	}

	private async persistGroups(): Promise<void> {
		await this.plugin.saveSettings();
		this.render();
	}

	private select(sel: Selection): void {
		this.sel = sel;
		this.selectedTaskId = null;
		this.calDay = null;
		this.render();
	}

	private railItem(
		rail: HTMLElement,
		opts: {
			icon: string;
			label: string;
			count: number | null;
			active: boolean;
			nested?: boolean;
			onClick: () => void;
			onContext?: (evt: MouseEvent) => void;
		}
	): HTMLElement {
		const row = rail.createDiv({
			cls: `mtd-rail-item${opts.active ? " is-active" : ""}${opts.nested ? " is-nested" : ""}`,
		});
		row.setAttr("aria-label", opts.label); // tooltip when collapsed to icons
		const icon = row.createSpan({ cls: "mtd-rail-icon" });
		setIcon(icon, opts.icon);
		row.createSpan({ cls: "mtd-rail-label", text: opts.label });
		if (opts.count) row.createSpan({ cls: "mtd-rail-count", text: String(opts.count) });
		row.onclick = opts.onClick;
		if (opts.onContext) row.oncontextmenu = opts.onContext;
		return row;
	}

	private lastSyncText(): string {
		const t = this.plugin.lastSyncAt;
		if (!t) return "Not synced yet";
		const secs = Math.round((Date.now() - t) / 1000);
		if (secs < 10) return "Synced just now";
		if (secs < 60) return `Synced ${secs}s ago`;
		const mins = Math.round(secs / 60);
		if (mins < 60) return `Synced ${mins}m ago`;
		const hrs = Math.round(mins / 60);
		return `Synced ${hrs}h ago`;
	}

	private listName(listId: string): string {
		return this.plugin.state.listSummaries().find((l) => l.id === listId)?.name ?? "List";
	}

	private currentTitle(): string {
		if (this.query.trim()) return `Search: "${this.query.trim()}"`;
		const sel = this.sel;
		if (sel.kind === "smart") return SMART_LISTS.find((s) => s.key === sel.key)?.label ?? "Tasks";
		if (sel.kind === "list") return this.listName(sel.id);
		if (sel.kind === "calendar") return sel.listId ? `Calendar — ${this.listName(sel.listId)}` : "Calendar";
		return sel.listId ? `Report — ${this.listName(sel.listId)}` : "Report";
	}

	private renderCenter(center: HTMLElement): void {
		const header = center.createDiv({ cls: "mtd-header" });
		header.createEl("h2", { cls: "mtd-title", text: this.currentTitle() });
		this.renderToolbar(header.createDiv({ cls: "mtd-controls" }));

		// Sync progress bar (hidden unless a manual sync is in flight).
		this.progressEl = center.createDiv({ cls: "mtd-progress" });
		this.progressLabel = this.progressEl.createDiv({ cls: "mtd-progress-label" });
		const track = this.progressEl.createDiv({ cls: "mtd-progress-track" });
		this.progressFill = track.createDiv({ cls: "mtd-progress-fill" });
		this.applyProgress(this.plugin.syncProgress);

		// Dispatch on the current view mode.
		if (this.sel.kind === "calendar" && !this.query.trim()) {
			this.renderCalendar(center);
			return;
		}
		if (this.sel.kind === "report" && !this.query.trim()) {
			this.renderReport(center);
			return;
		}
		this.renderTaskList(center);
	}

	private renderToolbar(controls: HTMLElement): void {
		const taskMode = this.isTaskMode;

		// In task mode: sort / completed / reschedule. Collapse into a ⋯ menu
		// when the pane is too narrow to fit them.
		if (taskMode && !this.toolbarOverflow) {
			const sortSel = controls.createEl("select", { cls: "dropdown mtd-sort" });
			([
				["manual", "Sort: My order"],
				["due", "Sort: Due date"],
				["importance", "Sort: Importance"],
				["created", "Sort: Created"],
			] as [SortMode, string][]).forEach(([val, label]) => {
				const opt = sortSel.createEl("option", { text: label });
				opt.value = val;
				if (this.sort === val) opt.selected = true;
			});
			sortSel.onchange = () => {
				this.sort = sortSel.value as SortMode;
				this.renderCenterOnly();
			};

			const toggle = controls.createEl("button", {
				cls: "mtd-toggle",
				text: this.hideCompleted ? "Show completed" : "Hide completed",
			});
			toggle.onclick = () => {
				this.hideCompleted = !this.hideCompleted;
				this.renderCenterOnly();
			};

			const resched = controls.createEl("button", { cls: "mtd-toggle", text: "Reschedule…" });
			resched.onclick = (evt) => this.rescheduleMenu(evt);

			const prio = controls.createEl("button", { cls: "mtd-toggle", text: "Prioritize" });
			prio.onclick = () => this.openPrioritizer();

			const density = controls.createEl("button", {
				cls: "mtd-toggle",
				text: this.density === "compact" ? "Comfortable" : "Compact",
			});
			density.setAttr("aria-label", "Toggle density");
			density.onclick = () => {
				this.density = this.density === "compact" ? "comfortable" : "compact";
				this.renderCenterOnly();
			};
		} else if (taskMode) {
			const more = controls.createEl("button", { cls: "mtd-toggle mtd-more" });
			setIcon(more, "more-horizontal");
			more.setAttr("aria-label", "View options");
			more.onclick = (evt) => {
				const menu = new Menu();
				menu.addItem((i) =>
					i.setTitle(this.hideCompleted ? "Show completed" : "Hide completed").onClick(() => {
						this.hideCompleted = !this.hideCompleted;
						this.renderCenterOnly();
					})
				);
				(["due", "importance", "created"] as SortMode[]).forEach((m) =>
					menu.addItem((i) =>
						i
							.setTitle(`Sort: ${m === "due" ? "Due date" : m === "importance" ? "Importance" : "Created"}`)
							.setChecked(this.sort === m)
							.onClick(() => {
								this.sort = m;
								this.renderCenterOnly();
							})
					)
				);
				menu.addSeparator();
				menu.addItem((i) =>
					i.setTitle("Reschedule remaining…").onClick(() => {
						// reuse the reschedule submenu via a synthetic anchor
						this.rescheduleMenu(evt);
					})
				);
				menu.addItem((i) =>
					i
						.setTitle(this.density === "compact" ? "Comfortable density" : "Compact density")
						.onClick(() => {
							this.density = this.density === "compact" ? "comfortable" : "compact";
							this.renderCenterOnly();
						})
				);
				menu.addItem((i) => i.setTitle("Prioritize…").onClick(() => this.openPrioritizer()));
				menu.showAtMouseEvent(evt);
			};
		}

		// Pop-out to its own window — always available.
		const pop = controls.createEl("button", { cls: "mtd-iconbtn" });
		setIcon(pop, "picture-in-picture-2");
		pop.setAttr("aria-label", "Open in new window");
		pop.onclick = () => {
			try {
				this.app.workspace.moveLeafToPopout(this.leaf);
			} catch {
				new Notice("Could not pop out this view.");
			}
		};

		// Sync — prominent, labeled, with a spinner + last-synced readout.
		const syncing = this.plugin.isSyncing;
		const syncBtn = controls.createEl("button", { cls: "mtd-sync mod-cta" });
		const syncIcon = syncBtn.createSpan({ cls: `mtd-sync-icon${syncing ? " is-spinning" : ""}` });
		setIcon(syncIcon, "refresh-cw");
		syncBtn.createSpan({ text: syncing ? " Syncing…" : " Sync" });
		syncBtn.disabled = syncing;
		syncBtn.onclick = () => {
			const p = this.plugin.syncNow();
			this.renderCenterOnly(); // reflect "Syncing…" + show the progress bar at once
			void p.then(() => this.render());
		};

		if (!this.toolbarOverflow) {
			controls.createSpan({ cls: "mtd-lastsync", text: this.lastSyncText() });
		}
	}

	/** Play the completion chime when marking a task done (if enabled). Call this
	 *  from the UI gesture so the browser's audio-autoplay gate is satisfied. */
	private chime(): void {
		if (this.plugin.settings.completionSound) playCompleteChime();
	}

	/** Open the local prioritizer over the current scope (list or all open tasks). */
	private openPrioritizer(): void {
		const all = this.plugin.state.allTasks();
		const scoped =
			this.sel.kind === "list"
				? all.filter((i) => i.listId === (this.sel as { id: string }).id)
				: all;
		const label = this.sel.kind === "list" ? `"${this.currentTitle()}"` : "all lists";
		new PrioritizeModal(this.app, this.plugin, scoped, label).open();
	}

	private rescheduleMenu(evt: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((i) =>
			i.setTitle("Remaining → Today").onClick(() => this.reschedule(this.addDays(0)))
		);
		menu.addItem((i) =>
			i.setTitle("Remaining → Tomorrow").onClick(() => this.reschedule(this.addDays(1)))
		);
		menu.addItem((i) =>
			i.setTitle("Remaining → Pick date…").onClick(() => this.reschedule(null))
		);
		menu.showAtMouseEvent(evt);
	}

	private renderTaskList(center: HTMLElement): void {
		if (this.multiSel.size > 0) this.renderBulkBar(center);

		this.renderQuickAdd(center);

		// My Day: surface missed (overdue) items to add to today.
		if (this.sel.kind === "smart" && this.sel.key === "today" && !this.query.trim()) {
			this.renderMissed(center);
		}

		const all = this.currentItems();
		const listEl = center.createDiv({
			cls: `mtd-tasklist${this.density === "compact" ? " is-dense" : ""}`,
		});

		if (all.length === 0) {
			listEl.createDiv({ cls: "mtd-noitems", text: this.emptyListText() });
			return;
		}

		// While searching, cap how many rows we build so a broad query doesn't
		// freeze the UI rendering thousands of rows. Reorder is disabled during
		// search, so slicing here can't corrupt a saved manual order.
		const searching = !!this.query.trim();
		const capped = searching && all.length > TodoView.MAX_SEARCH_ROWS;
		const items = capped ? all.slice(0, TodoView.MAX_SEARCH_ROWS) : all;

		for (const item of items) {
			this.renderTaskRow(listEl, item);
		}

		if (capped) {
			listEl.createDiv({
				cls: "mtd-noitems",
				text: `Showing the first ${TodoView.MAX_SEARCH_ROWS} of ${all.length} matches — refine your search to narrow it down.`,
			});
		}
	}

	/** Context-appropriate text for an empty task list. */
	private emptyListText(): string {
		if (this.query.trim()) return "No tasks match your search.";
		if (this.sel.kind === "smart" && this.sel.key === "today") return "Nothing due today.";
		if (this.sel.kind === "smart" && this.sel.key === "completed") return "No completed tasks yet.";
		return "No tasks here.";
	}

	private missedCollapsed = false;

	/** Collapsible "Earlier / missed" section: overdue tasks you can add to My Day. */
	private renderMissed(center: HTMLElement): void {
		const today = localToday();
		const missed = this.plugin.state
			.allTasks()
			.filter((i) => {
				const d = graphDateOnly(i.task.dueDateTime);
				return !isDone(i.task) && !!d && d < today;
			})
			.sort((a, b) => (graphDateOnly(a.task.dueDateTime)! < graphDateOnly(b.task.dueDateTime)! ? -1 : 1));

		if (missed.length === 0) return;

		const wrap = center.createDiv({ cls: "mtd-missed" });
		const head = wrap.createDiv({ cls: "mtd-missed-head" });
		const chev = head.createSpan({ cls: "mtd-missed-chev" });
		setIcon(chev, this.missedCollapsed ? "chevron-right" : "chevron-down");
		head.createSpan({ cls: "mtd-missed-title", text: `Earlier — ${missed.length} missed` });
		const addAll = head.createEl("button", { cls: "mtd-toggle", text: "Add all to today" });
		addAll.onclick = (e) => {
			e.stopPropagation();
			const targets = missed.map((i) => ({ listId: i.listId, msid: i.task.id }));
			void this.plugin.mutate(async () => {
				const n = await this.plugin.engine.rescheduleTasks(targets, today);
				this.plugin.notify(`Added ${n} task(s) to today.`);
			});
		};
		head.onclick = () => {
			this.missedCollapsed = !this.missedCollapsed;
			this.renderCenterOnly();
		};

		if (this.missedCollapsed) return;
		const list = wrap.createDiv({ cls: "mtd-missed-list" });
		const missedIds = missed.map((i) => i.task.id);
		for (const it of missed) {
			const id = it.task.id;
			const row = list.createDiv({
				cls: `mtd-missed-row${this.multiSel.has(id) ? " is-checked" : ""}`,
			});
			row.createSpan({ cls: "mtd-missed-name", text: it.task.title ?? "(untitled)" });
			row.createSpan({
				cls: "mtd-badge mtd-due is-overdue",
				text: graphDateOnly(it.task.dueDateTime) ?? "",
			});
			const add = row.createEl("button", { cls: "mtd-toggle mtd-missed-add", text: "Add to today" });
			add.onclick = (e) => {
				e.stopPropagation();
				void this.plugin.mutate(async () => {
					await this.plugin.engine.rescheduleTasks(
						[{ listId: it.listId, msid: id }],
						today
					);
				});
			};

			// Click selects (for bulk actions); shift+click extends the selection
			// across the missed group. Missed rows have no detail pane, so a plain
			// click toggling selection is the most direct way to pick several.
			row.onclick = (e) => {
				if (e.shiftKey && this.rangeAnchor) {
					this.selectRangeIn(missedIds, this.rangeAnchor, id);
				} else {
					this.toggleMulti(id);
					this.rangeAnchor = id;
				}
				this.renderCenterOnly();
			};

			// Right-click: act on the whole selection when this row is part of one,
			// otherwise the full single-task menu (reschedule to any day, etc.).
			row.oncontextmenu = (e) => {
				e.preventDefault();
				if (this.multiSel.has(id) && this.multiSel.size >= 2) {
					this.bulkContextMenu(e);
				} else {
					this.taskContextMenu(e, it);
				}
			};
		}
	}

	// ---- multi-select bulk bar ---------------------------------------------

	private renderBulkBar(center: HTMLElement): void {
		const bar = center.createDiv({ cls: "mtd-bulkbar" });
		bar.createSpan({ cls: "mtd-bulk-count", text: `${this.multiSel.size} selected` });

		const btn = (label: string, icon: string, cb: (e: MouseEvent) => void, cls = "") => {
			const b = bar.createEl("button", { cls: `mtd-toggle ${cls}` });
			setIcon(b.createSpan({ cls: "mtd-btn-icon" }), icon);
			b.createSpan({ text: ` ${label}` });
			b.onclick = cb;
			return b;
		};

		btn("Complete", "check", () => this.bulkComplete(true));
		btn("Important", "star", () => this.bulkImportance("high"));
		btn("Reschedule", "calendar-clock", (e) => {
			const menu = new Menu();
			menu.addItem((i) => i.setTitle("→ Today").onClick(() => this.bulkReschedule(this.addDays(0))));
			menu.addItem((i) => i.setTitle("→ Tomorrow").onClick(() => this.bulkReschedule(this.addDays(1))));
			menu.addItem((i) => i.setTitle("→ Next week").onClick(() => this.bulkReschedule(this.addDays(7))));
			menu.addItem((i) => i.setTitle("→ Pick date…").onClick(() => this.bulkReschedulePick()));
			menu.showAtMouseEvent(e);
		});
		btn("Reminder", "alarm-clock", (e) => {
			const menu = new Menu();
			this.reminderMenuItems(menu, (patch) => this.bulkPatch(patch));
			menu.showAtMouseEvent(e);
		});
		btn("Delete", "trash-2", () => this.bulkDelete(), "mod-warning");

		const clear = bar.createEl("button", { cls: "mtd-toggle", text: "Clear" });
		clear.onclick = () => {
			this.multiSel.clear();
			this.renderCenterOnly();
		};
	}

	/** Right-click menu for the current multi-selection — same actions as the bulk
	 *  bar, applied to every selected task at once. Shared by task rows and the
	 *  missed section. */
	private bulkContextMenu(evt: MouseEvent): void {
		const menu = new Menu();
		menu.addItem((i) => i.setTitle(`${this.multiSel.size} tasks selected`).setIsLabel(true));

		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("Mark complete").setIcon("check").onClick(() => this.bulkComplete(true))
		);
		menu.addItem((i) =>
			i.setTitle("Mark incomplete").setIcon("rotate-ccw").onClick(() => this.bulkComplete(false))
		);

		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("Reschedule → Today").setIcon("calendar").onClick(() =>
				this.bulkReschedule(this.addDays(0))
			)
		);
		menu.addItem((i) =>
			i.setTitle("Reschedule → Tomorrow").onClick(() => this.bulkReschedule(this.addDays(1)))
		);
		menu.addItem((i) =>
			i.setTitle("Reschedule → Next week").onClick(() => this.bulkReschedule(this.addDays(7)))
		);
		menu.addItem((i) =>
			i.setTitle("Reschedule → Pick date…").onClick(() => this.bulkReschedulePick())
		);

		menu.addSeparator();
		(["high", "normal", "low"] as Importance[]).forEach((imp) =>
			menu.addItem((i) =>
				i
					.setTitle(`Importance: ${imp[0].toUpperCase()}${imp.slice(1)}`)
					.onClick(() => this.bulkImportance(imp))
			)
		);

		menu.addSeparator();
		this.reminderMenuItems(menu, (patch) => this.bulkPatch(patch), "Remind: ");

		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("Delete").setIcon("trash-2").onClick(() => this.bulkDelete())
		);

		menu.showAtMouseEvent(evt);
	}

	private resolveMulti(): { listId: string; msid: string }[] {
		const byId = new Map(this.plugin.state.allTasks().map((i) => [i.task.id, i]));
		const out: { listId: string; msid: string }[] = [];
		for (const id of this.multiSel) {
			const it = byId.get(id);
			if (it) out.push({ listId: it.listId, msid: id });
		}
		return out;
	}

	private bulkComplete(done: boolean): void {
		const items = this.resolveMulti();
		if (done && items.length) this.chime();
		void this.plugin.mutate(async () => {
			for (const it of items) await this.plugin.engine.setCompleted(it.listId, it.msid, done);
			this.plugin.notify(`Marked ${items.length} task(s) ${done ? "complete" : "incomplete"}.`);
			this.multiSel.clear();
		});
	}

	private bulkImportance(imp: Importance): void {
		const items = this.resolveMulti();
		void this.plugin.mutate(async () => {
			for (const it of items) await this.plugin.engine.patchTask(it.listId, it.msid, { importance: imp });
			this.plugin.notify(`Set ${items.length} task(s) to ${imp} importance.`);
			this.multiSel.clear();
		});
	}

	private bulkPatch(patch: Partial<TodoTask>): void {
		const items = this.resolveMulti();
		void this.plugin.mutate(async () => {
			for (const it of items) await this.plugin.engine.patchTask(it.listId, it.msid, patch);
			this.multiSel.clear();
		});
	}

	private bulkReschedule(date: string): void {
		const items = this.resolveMulti();
		void this.plugin.mutate(async () => {
			const n = await this.plugin.engine.rescheduleTasks(items, date);
			this.plugin.notify(`Rescheduled ${n} task(s) to ${date}.`);
			this.multiSel.clear();
		});
	}

	private bulkReschedulePick(): void {
		const items: RescheduleItem[] = this.resolveMulti().map((it) => {
			const t = this.plugin.state.allTasks().find((i) => i.task.id === it.msid);
			return {
				listId: it.listId,
				msid: it.msid,
				title: t?.task.title ?? "(untitled)",
				due: t ? graphDateOnly(t.task.dueDateTime) : null,
			};
		});
		new ReschedulePreviewModal(this.app, items, this.addDays(0), (date) => {
			void this.plugin.mutate(async () => {
				const n = await this.plugin.engine.rescheduleTasks(
					items.map((i) => ({ listId: i.listId, msid: i.msid })),
					date
				);
				this.plugin.notify(`Rescheduled ${n} task(s) to ${date}.`);
				this.multiSel.clear();
			});
		}).open();
	}

	private bulkDelete(): void {
		const items = this.resolveMulti();
		void this.plugin.mutate(async () => {
			for (const it of items) await this.plugin.engine.deleteTask(it.listId, it.msid);
			this.plugin.notify(`Deleted ${items.length} task(s).`);
			this.selectedTaskId = null;
			this.multiSel.clear();
		});
	}

	/** Shared reminder presets for both the row menu and the bulk bar. */
	private reminderMenuItems(
		menu: Menu,
		apply: (patch: Partial<TodoTask>) => void,
		prefix = ""
	): void {
		menu.addItem((i) =>
			i.setTitle(`${prefix}Later today (6 PM)`).onClick(() =>
				apply({ isReminderOn: true, reminderDateTime: reminderAt(0, 18) })
			)
		);
		menu.addItem((i) =>
			i.setTitle(`${prefix}Tomorrow (9 AM)`).onClick(() =>
				apply({ isReminderOn: true, reminderDateTime: reminderAt(1, 9) })
			)
		);
		menu.addItem((i) =>
			i.setTitle(`${prefix}Next week (9 AM)`).onClick(() =>
				apply({ isReminderOn: true, reminderDateTime: reminderAt(7, 9) })
			)
		);
		menu.addItem((i) =>
			i.setTitle("Clear reminder").onClick(() =>
				apply({ isReminderOn: false, reminderDateTime: null as unknown as undefined })
			)
		);
	}

	// ---- per-task right-click menu -----------------------------------------

	private taskContextMenu(evt: MouseEvent, item: TaskItem): void {
		const { listId } = item;
		const id = item.task.id;
		const done = isDone(item.task);
		const menu = new Menu();

		menu.addItem((i) =>
			i
				.setTitle(done ? "Mark incomplete" : "Mark complete")
				.setIcon(done ? "rotate-ccw" : "check")
				.onClick(() => {
					if (!done) this.chime();
					void this.plugin.mutate(() => this.plugin.engine.setCompleted(listId, id, !done));
				})
		);

		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("Reschedule to Today").setIcon("calendar").onClick(() =>
				this.rescheduleOne(listId, id, this.addDays(0))
			)
		);
		menu.addItem((i) =>
			i.setTitle("Reschedule to Tomorrow").onClick(() =>
				this.rescheduleOne(listId, id, this.addDays(1))
			)
		);
		menu.addItem((i) =>
			i.setTitle("Reschedule to Next week").onClick(() =>
				this.rescheduleOne(listId, id, this.addDays(7))
			)
		);
		menu.addItem((i) =>
			i.setTitle("Pick date…").onClick(() => {
				new ReschedulePreviewModal(
					this.app,
					[
						{
							listId,
							msid: id,
							title: item.task.title ?? "(untitled)",
							due: graphDateOnly(item.task.dueDateTime),
						},
					],
					this.addDays(0),
					(date) => this.rescheduleOne(listId, id, date)
				).open();
			})
		);
		menu.addItem((i) =>
			i.setTitle("Remove due date").onClick(() =>
				void this.plugin.mutate(() =>
					this.plugin.engine.patchTask(listId, id, {
						dueDateTime: null as unknown as undefined,
					})
				)
			)
		);

		menu.addSeparator();
		(["high", "normal", "low"] as Importance[]).forEach((imp) =>
			menu.addItem((i) =>
				i
					.setTitle(`Importance: ${imp[0].toUpperCase()}${imp.slice(1)}`)
					.setChecked((item.task.importance ?? "normal") === imp)
					.onClick(() =>
						void this.plugin.mutate(() =>
							this.plugin.engine.patchTask(listId, id, { importance: imp })
						)
					)
			)
		);

		menu.addSeparator();
		const curLabel = describeRecurrence(item.task.recurrence);
		for (const o of REPEAT_OPTIONS) {
			menu.addItem((i) =>
				i
					.setTitle(`Repeat: ${o.label}`)
					.setChecked(curLabel === o.label)
					.onClick(() => this.setRepeat(listId, id, o.kind))
			);
		}
		if (item.task.recurrence) {
			menu.addItem((i) =>
				i.setTitle("Repeat: None").onClick(() => this.setRepeat(listId, id, null))
			);
		}

		menu.addSeparator();
		this.reminderMenuItems(
			menu,
			(patch) => void this.plugin.mutate(() => this.plugin.engine.patchTask(listId, id, patch)),
			"Remind: "
		);

		menu.addSeparator();
		menu.addItem((i) =>
			i.setTitle("Delete").setIcon("trash-2").onClick(() => {
				if (this.selectedTaskId === id) this.selectedTaskId = null;
				void this.plugin.mutate(() => this.plugin.engine.deleteTask(listId, id));
			})
		);

		menu.showAtMouseEvent(evt);
	}

	/** Set (or clear) a task's recurrence. Ensures a due date exists so it recurs. */
	private setRepeat(listId: string, msid: string, kind: RepeatKind | null): void {
		const it = this.plugin.state.allTasks().find((i) => i.task.id === msid);
		const start = (it && graphDateOnly(it.task.dueDateTime)) || localToday();
		const patch: Partial<TodoTask> = {
			recurrence: kind ? buildRecurrence(kind, start) : (null as unknown as undefined),
		};
		if (kind && it && !graphDateOnly(it.task.dueDateTime)) patch.dueDateTime = dateToGraph(start);
		void this.plugin.mutate(() => this.plugin.engine.patchTask(listId, msid, patch));
	}

	/** Set/clear recurrence from a rich spec (used by the detail editor). */
	private setRepeatSpec(listId: string, msid: string, spec: RecurrenceSpec | null): void {
		const it = this.plugin.state.allTasks().find((i) => i.task.id === msid);
		const start = (it && graphDateOnly(it.task.dueDateTime)) || localToday();
		const patch: Partial<TodoTask> = {
			recurrence: spec ? buildFromSpec(spec, start) : (null as unknown as undefined),
		};
		if (spec && it && !graphDateOnly(it.task.dueDateTime)) patch.dueDateTime = dateToGraph(start);
		void this.plugin.mutate(() => this.plugin.engine.patchTask(listId, msid, patch));
	}

	private rescheduleOne(listId: string, msid: string, date: string): void {
		void this.plugin.mutate(async () => {
			await this.plugin.engine.rescheduleTasks([{ listId, msid }], date);
			this.plugin.notify(`Rescheduled to ${date}.`);
		});
	}

	/** Always-available quick add. Uses the current list, or a picker in smart lists. */
	private renderQuickAdd(center: HTMLElement): void {
		const lists = this.plugin.state.listSummaries();
		if (lists.length === 0) return;

		const add = center.createDiv({ cls: "mtd-add" });
		const input = add.createEl("input", { type: "text", cls: "mtd-add-input" });
		input.placeholder = "Add a task, press Enter";

		let picker: HTMLSelectElement | null = null;
		if (this.sel.kind !== "list") {
			picker = add.createEl("select", { cls: "dropdown mtd-add-list" });
			for (const l of lists) picker.createEl("option", { text: l.name }).value = l.id;
			const def =
				this.lastAddListId && lists.some((l) => l.id === this.lastAddListId)
					? this.lastAddListId
					: lists[0].id;
			picker.value = def;
			this.lastAddListId = def;
			picker.onchange = () => (this.lastAddListId = picker!.value);
		}

		input.onkeydown = (e) => {
			if (e.key !== "Enter") return;
			const title = input.value.trim();
			if (!title) return;
			const listId = this.sel.kind === "list" ? this.sel.id : picker?.value;
			if (!listId) return;
			input.value = "";
			void this.plugin.mutate(() => this.plugin.engine.createTask(listId, title));
		};

		// Full "new task" dialog (priority, reminder, recurrence with weekly days).
		const more = add.createEl("button", { cls: "mtd-iconbtn mtd-add-more" });
		setIcon(more, "sliders-horizontal");
		more.setAttr("aria-label", "New task with options");
		more.onclick = () => {
			const def = this.sel.kind === "list" ? this.sel.id : this.lastAddListId ?? lists[0].id;
			new AddTaskModal(this.app, this.plugin, def).open();
		};
	}

	/**
	 * Toggle a task's importance and move it accordingly: marking important sends
	 * it to the top of the list; unmarking sends it to the top of the unimportant
	 * tasks (i.e. just below the remaining important ones). The move is written
	 * into the manual order and switches the view to "My order" so it's visible
	 * regardless of the previous sort (mirrors drag-to-reorder).
	 */
	private toggleImportant(item: TaskItem): void {
		const makeHigh = item.task.importance !== "high";
		this.moveForImportance(item, makeHigh);
		void this.plugin.mutate(() =>
			this.plugin.engine.patchTask(item.listId, item.task.id, {
				importance: makeHigh ? "high" : "normal",
			})
		);
	}

	/** Reorder the current view's manual order to reflect an importance change. */
	private moveForImportance(item: TaskItem, makeHigh: boolean): void {
		const key = this.orderKey();
		if (!key) return; // calendar/report have no manual order to move within
		const id = item.task.id;

		// Freeze the current visible order into manual, then move this task.
		const visible = this.currentItems();
		const impById = new Map(visible.map((i) => [i.task.id, i.task.importance]));
		const isHigh = (tid: string) => (tid === id ? makeHigh : impById.get(tid) === "high");

		const order = visible.map((i) => i.task.id).filter((x) => x !== id);
		if (makeHigh) {
			order.unshift(id); // top of the whole list
		} else {
			// Top of the unimportant group: after the last still-important task.
			let at = 0;
			while (at < order.length && isHigh(order[at])) at++;
			order.splice(at, 0, id);
		}

		this.plugin.settings.taskOrder[key] = order;
		this.sort = "manual";
		void this.plugin.saveSettings();
	}

	/** Read the task ids in their current DOM order within a task-list container. */
	private rowIds(listEl: HTMLElement): string[] {
		return Array.from(listEl.querySelectorAll<HTMLElement>(":scope > .mtd-task"))
			.map((r) => r.dataset.taskId)
			.filter((x): x is string => !!x);
	}

	/**
	 * Pointer-based click-and-hold reorder. Grabbing the grip rearranges the rows
	 * live under the cursor (works top→bottom and bottom→top); releasing persists
	 * the new order. Pointer events are used instead of native HTML5 drag, which
	 * is unreliable inside Obsidian/Electron with nested inputs and buttons.
	 */
	private beginRowDrag(e: PointerEvent, grip: HTMLElement, row: HTMLElement): void {
		if (e.button !== 0) return; // primary button / touch only
		const listEl = row.parentElement;
		if (!listEl) return;
		e.preventDefault();
		e.stopPropagation();

		// Freeze the current visible order as "My order" so the reorder sticks.
		// No re-render here — the DOM must stay put under the cursor.
		if (this.sort !== "manual") {
			const key = this.orderKey();
			if (key) this.plugin.settings.taskOrder[key] = this.rowIds(listEl);
			this.sort = "manual";
		}

		this.dragTaskId = row.dataset.taskId ?? null;
		row.addClass("is-dragging");
		activeDocument.body.addClass("mtd-reordering");
		grip.setPointerCapture(e.pointerId);

		const onMove = (ev: PointerEvent) => {
			ev.preventDefault();
			const y = ev.clientY;
			const rows = Array.from(
				listEl.querySelectorAll<HTMLElement>(":scope > .mtd-task")
			);
			// Insert before the first other row whose midpoint is below the cursor.
			let before: HTMLElement | null = null;
			for (const r of rows) {
				if (r === row) continue;
				const rect = r.getBoundingClientRect();
				if (y < rect.top + rect.height / 2) {
					before = r;
					break;
				}
			}
			if (before) {
				if (before !== row.nextElementSibling) listEl.insertBefore(row, before);
			} else if (listEl.lastElementChild !== row) {
				listEl.appendChild(row);
			}
		};

		const finish = () => {
			grip.removeEventListener("pointermove", onMove);
			grip.removeEventListener("pointerup", finish);
			grip.removeEventListener("pointercancel", finish);
			try {
				grip.releasePointerCapture(e.pointerId);
			} catch {
				/* capture already gone */
			}
			row.removeClass("is-dragging");
			activeDocument.body.removeClass("mtd-reordering");
			this.dragTaskId = null;
			this.saveOrder(this.rowIds(listEl));
			// Re-render so importance/overdue styling reflects the new positions.
			this.renderCenterOnly();
		};

		grip.addEventListener("pointermove", onMove);
		grip.addEventListener("pointerup", finish);
		grip.addEventListener("pointercancel", finish);
	}

	private renderTaskRow(listEl: HTMLElement, item: TaskItem): void {
		const done = isDone(item.task);
		const id = item.task.id;
		const selected = this.selectedTaskId === id;
		const checked = this.multiSel.has(id);
		const prio = item.task.importance;
		const due = graphDateOnly(item.task.dueDateTime);
		const today = localToday();
		const overdue = !done && !!due && due < today;
		const dueToday = !done && due === today;

		let cls = `mtd-task${done ? " is-done" : ""}${selected ? " is-selected" : ""}`;
		if (checked) cls += " is-checked";
		if (!done && prio === "high") cls += " is-prio-high";
		const row = listEl.createDiv({ cls });
		row.dataset.taskId = id;

		// Color-coded left stripe: overdue (red) wins, else priority.
		const stripe = row.createDiv({ cls: "mtd-stripe" });
		if (overdue) stripe.addClass("is-overdue");
		else if (!done && prio === "high") stripe.addClass("is-high");
		else if (!done && prio === "low") stripe.addClass("is-low");

		// Click-and-hold reorder via the grip handle (any sort, any list or smart
		// view). Uses pointer events for reliability inside Obsidian/Electron.
		if (this.canReorder) {
			const grip = row.createSpan({ cls: "mtd-grip" });
			setIcon(grip, "grip-vertical");
			grip.setAttr("aria-label", "Drag to reorder");
			grip.onpointerdown = (e) => this.beginRowDrag(e, grip, row);
			grip.onclick = (e) => e.stopPropagation(); // don't select the task
			grip.oncontextmenu = (e) => e.stopPropagation();
		}

		const cb = row.createEl("input", { type: "checkbox" });
		cb.checked = done;
		cb.addClass("mtd-check");
		cb.setAttr("aria-label", "Complete");
		cb.onclick = (e) => e.stopPropagation();
		cb.onchange = () => {
			if (cb.checked) this.chime();
			void this.plugin.mutate(() => this.plugin.engine.setCompleted(item.listId, id, cb.checked));
		};

		const main = row.createDiv({ cls: "mtd-task-main" });
		main.createDiv({ cls: "mtd-task-title", text: item.task.title ?? "(untitled)" });

		const meta = main.createDiv({ cls: "mtd-task-meta" });
		if (due) {
			const label = due === today ? "Today" : due;
			meta.createSpan({
				cls: `mtd-badge mtd-due${overdue ? " is-overdue" : ""}${dueToday ? " is-today" : ""}`,
				text: `📅 ${label}`,
			});
		}
		if (prio === "low") {
			meta.createSpan({ cls: "mtd-badge mtd-imp-low", text: "🔽 Low" });
		}
		if (item.task.recurrence) meta.createSpan({ cls: "mtd-badge", text: "🔁" });
		if (item.task.isReminderOn && item.task.reminderDateTime) {
			meta.createSpan({ cls: "mtd-badge", text: "⏰" });
		}
		if (this.sel.kind !== "list" || this.query.trim()) {
			meta.createSpan({ cls: "mtd-badge mtd-listname", text: item.listName });
		}

		// Importance star — red/filled when important; click to toggle.
		const star = row.createEl("button", {
			cls: `mtd-star${prio === "high" ? " is-important" : ""}`,
		});
		setIcon(star, "star");
		star.setAttr("aria-label", prio === "high" ? "Important — click to unmark" : "Mark important");
		star.onclick = (e) => {
			e.stopPropagation();
			this.toggleImportant(item);
		};

		row.onclick = (e) => {
			if (e.target === cb) return;
			if (e.metaKey || e.ctrlKey) {
				this.toggleMulti(id);
				this.rangeAnchor = id;
				this.renderCenterOnly();
				return;
			}
			if (e.shiftKey && this.rangeAnchor) {
				this.selectRange(this.rangeAnchor, id);
				this.renderCenterOnly();
				return;
			}
			// Plain click: single-select for the detail pane.
			this.multiSel.clear();
			this.rangeAnchor = id;
			this.selectedTaskId = id;
			this.render();
		};

		row.oncontextmenu = (e) => {
			e.preventDefault();
			// If this row is part of a multi-selection, act on all selected tasks.
			if (this.multiSel.has(id) && this.multiSel.size >= 2) this.bulkContextMenu(e);
			else this.taskContextMenu(e, item);
		};
	}

	private toggleMulti(id: string): void {
		if (this.multiSel.has(id)) this.multiSel.delete(id);
		else this.multiSel.add(id);
	}

	private selectRange(fromId: string, toId: string): void {
		this.selectRangeIn(this.currentItems().map((i) => i.task.id), fromId, toId);
	}

	/** Add every id between fromId and toId (inclusive) in `ids` to the selection. */
	private selectRangeIn(ids: string[], fromId: string, toId: string): void {
		const a = ids.indexOf(fromId);
		const b = ids.indexOf(toId);
		if (a === -1 || b === -1) return;
		const [lo, hi] = a < b ? [a, b] : [b, a];
		for (let i = lo; i <= hi; i++) this.multiSel.add(ids[i]);
	}

	// ---- scoped data (calendar + report) -----------------------------------

	private scopedItems(listId?: string): TaskItem[] {
		const all = this.plugin.state.allTasks();
		return listId ? all.filter((i) => i.listId === listId) : all;
	}

	private tile(parent: HTMLElement, label: string, value: string): void {
		const t = parent.createDiv({ cls: "mtd-tile" });
		t.createDiv({ cls: "mtd-tile-value", text: value });
		t.createDiv({ cls: "mtd-tile-label", text: label });
	}

	private bars(parent: HTMLElement, data: { label: string; value: number }[]): void {
		const max = Math.max(1, ...data.map((d) => d.value));
		const wrap = parent.createDiv({ cls: "mtd-bars" });
		for (const d of data) {
			const row = wrap.createDiv({ cls: "mtd-bar-row" });
			row.createDiv({ cls: "mtd-bar-label", text: d.label });
			const track = row.createDiv({ cls: "mtd-bar-track" });
			track.createDiv({ cls: "mtd-bar-fill" }).setCssStyles({ width: `${(d.value / max) * 100}%` });
			row.createDiv({ cls: "mtd-bar-num", text: String(d.value) });
		}
	}

	// ---- calendar view ------------------------------------------------------

	private renderCalendar(center: HTMLElement): void {
		const listId = this.sel.kind === "calendar" ? this.sel.listId : undefined;
		const byDay = new Map<string, TaskItem[]>();
		for (const it of this.scopedItems(listId)) {
			const due = graphDateOnly(it.task.dueDateTime);
			if (!due) continue;
			let arr = byDay.get(due);
			if (!arr) {
				arr = [];
				byDay.set(due, arr);
			}
			arr.push(it);
		}

		const cal = center.createDiv({ cls: "mtd-cal" });
		const nav = cal.createDiv({ cls: "mtd-cal-nav" });
		const prev = nav.createEl("button", { cls: "mtd-iconbtn" });
		setIcon(prev, "chevron-left");
		prev.onclick = () => {
			this.calMonth = new Date(this.calMonth.getFullYear(), this.calMonth.getMonth() - 1, 1);
			this.renderCenterOnly();
		};
		nav.createSpan({
			cls: "mtd-cal-label",
			text: this.calMonth.toLocaleString(undefined, { month: "long", year: "numeric" }),
		});
		const next = nav.createEl("button", { cls: "mtd-iconbtn" });
		setIcon(next, "chevron-right");
		next.onclick = () => {
			this.calMonth = new Date(this.calMonth.getFullYear(), this.calMonth.getMonth() + 1, 1);
			this.renderCenterOnly();
		};
		const todayBtn = nav.createEl("button", { cls: "mtd-toggle", text: "Today" });
		todayBtn.onclick = () => {
			this.calMonth = firstOfMonth(new Date());
			this.calDay = localToday();
			this.renderCenterOnly();
		};

		const grid = cal.createDiv({ cls: "mtd-cal-grid" });
		for (const wd of ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]) {
			grid.createDiv({ cls: "mtd-cal-wd", text: wd });
		}
		const startPad = this.calMonth.getDay();
		const daysInMonth = new Date(
			this.calMonth.getFullYear(),
			this.calMonth.getMonth() + 1,
			0
		).getDate();
		for (let i = 0; i < startPad; i++) grid.createDiv({ cls: "mtd-cal-cell is-empty" });

		const today = localToday();
		for (let d = 1; d <= daysInMonth; d++) {
			const iso = isoDate(new Date(this.calMonth.getFullYear(), this.calMonth.getMonth(), d));
			const dayItems = byDay.get(iso) ?? [];
			const open = dayItems.filter((i) => !isDone(i.task)).length;
			const overdue = open > 0 && iso < today;
			const cell = grid.createDiv({
				cls:
					`mtd-cal-cell${iso === today ? " is-today" : ""}` +
					`${this.calDay === iso ? " is-picked" : ""}`,
			});
			cell.createDiv({ cls: "mtd-cal-num", text: String(d) });
			if (open > 0) {
				cell.createDiv({
					cls: `mtd-cal-badge${overdue ? " is-overdue" : ""}`,
					text: String(open),
				});
			}
			cell.onclick = () => {
				this.calDay = iso;
				this.renderCenterOnly();
			};
		}

		if (this.calDay) {
			center.createEl("h3", { cls: "mtd-cal-dayhead", text: `Due ${this.calDay}` });
			const dayItems = (byDay.get(this.calDay) ?? []).sort(
				(a, b) => (isDone(a.task) ? 1 : 0) - (isDone(b.task) ? 1 : 0)
			);
			const listEl = center.createDiv({ cls: "mtd-tasklist" });
			if (dayItems.length === 0) {
				listEl.createDiv({ cls: "mtd-noitems", text: "No tasks due this day." });
			} else {
				for (const it of dayItems) this.renderTaskRow(listEl, it);
			}
		}
	}

	// ---- report view --------------------------------------------------------

	private renderReport(center: HTMLElement): void {
		const listId = this.sel.kind === "report" ? this.sel.listId : undefined;
		const items = this.scopedItems(listId).map((i) => ({ task: i.task, listName: i.listName }));
		const wrap = center.createDiv({ cls: "mtd-report" });
		if (items.length === 0) {
			wrap.createDiv({ cls: "mtd-noitems", text: "No tasks to report on." });
			return;
		}

		const m = computeMetrics(items);
		const today = localToday();
		const openItems = items.filter((i) => i.task.status !== "completed");
		const dueToday = openItems.filter((i) => graphDateOnly(i.task.dueDateTime) === today).length;
		const overdue = openItems.filter((i) => {
			const d = graphDateOnly(i.task.dueDateTime);
			return !!d && d < today;
		}).length;
		const scheduled = openItems.filter((i) => !!graphDateOnly(i.task.dueDateTime)).length;
		const completedToday = items.filter(
			(i) => graphDateOnly(i.task.completedDateTime) === today
		).length;

		const tiles = wrap.createDiv({ cls: "mtd-tiles" });
		this.tile(tiles, "Open", String(m.open));
		this.tile(tiles, "Completed today", String(completedToday));
		this.tile(tiles, "Due today", String(dueToday));
		this.tile(tiles, "Overdue", String(overdue));
		this.tile(tiles, "Scheduled", String(scheduled));
		this.tile(tiles, "Completion", `${Math.round(m.completionRate * 100)}%`);

		wrap.createEl("p", {
			cls: "mtd-fidelity",
			text: "Live from Microsoft fields — accurate now. Trends over time are in the full dashboard.",
		});

		wrap.createEl("h3", { text: "Overdue aging (open)" });
		this.bars(wrap, m.overdueBuckets.map((b) => ({ label: b.label, value: b.count })));

		wrap.createEl("h3", { text: "By priority (open)" });
		this.bars(wrap, m.perPriority.map((p) => ({ label: p.label, value: p.open })));

		const actions = wrap.createDiv({ cls: "mtd-detail-actions" });
		actions.createEl("button", { text: "Generate report note", cls: "mod-cta" }).onclick = () =>
			void this.plugin.generateReportNote();
	}

	// ---- subtasks (checklist items) ----------------------------------------

	private renderSubtasks(wrap: HTMLElement, listId: string, msid: string): void {
		wrap.empty();
		wrap.createDiv({ cls: "mtd-sub-loading", text: "Loading…" });
		this.plugin.engine
			.getSubtasks(listId, msid)
			.then((items) => {
				wrap.empty();
				for (const s of items) this.renderSubtaskRow(wrap, listId, msid, s);
				const add = wrap.createEl("input", { type: "text", cls: "mtd-sub-add" });
				add.placeholder = "Add step, press Enter";
				add.onkeydown = (e) => {
					if (e.key !== "Enter") return;
					const name = add.value.trim();
					if (!name) return;
					add.value = "";
					this.plugin.engine
						.addSubtask(listId, msid, name)
						.then(() => this.renderSubtasks(wrap, listId, msid))
						.catch((err) => new Notice(`Add step failed: ${(err as Error).message}`));
				};
			})
			.catch((e) => {
				wrap.empty();
				wrap.createDiv({ cls: "mtd-sub-err", text: `Couldn't load subtasks: ${(e as Error).message}` });
			});
	}

	private renderSubtaskRow(
		wrap: HTMLElement,
		listId: string,
		msid: string,
		s: ChecklistItem
	): void {
		const row = wrap.createDiv({ cls: "mtd-sub-row" });
		const cb = row.createEl("input", { type: "checkbox" });
		cb.checked = s.isChecked;
		cb.onchange = () => {
			void this.plugin.engine
				.toggleSubtask(listId, msid, s.id, cb.checked)
				.catch((err) => new Notice(`Update failed: ${(err as Error).message}`));
		};
		row.createSpan({ cls: `mtd-sub-name${s.isChecked ? " is-done" : ""}`, text: s.displayName });
		const del = row.createEl("button", { cls: "mtd-iconbtn mtd-sub-del" });
		setIcon(del, "x");
		del.onclick = () =>
			this.plugin.engine
				.deleteSubtask(listId, msid, s.id)
				.then(() => this.renderSubtasks(wrap, listId, msid))
				.catch((err) => new Notice(`Delete failed: ${(err as Error).message}`));
	}

	// ---- detail pane (editable) ---------------------------------------------

	private renderDetail(detail: HTMLElement): void {
		const item = this.selectedTaskId
			? this.plugin.state.allTasks().find((i) => i.task.id === this.selectedTaskId)
			: null;

		if (!item) {
			detail.createDiv({ cls: "mtd-detail-empty", text: "Select a task to see details." });
			return;
		}

		const t = item.task;
		const done = isDone(t);

		// Header row with a close (X) button.
		const bar = detail.createDiv({ cls: "mtd-detail-bar" });
		bar.createSpan({ cls: "mtd-detail-heading", text: "Details" });
		const close = bar.createEl("button", { cls: "mtd-iconbtn mtd-detail-close" });
		setIcon(close, "x");
		close.setAttr("aria-label", "Close details (Esc)");
		close.onclick = () => this.closeDetail();

		// Complete / reopen toggle button (no need to hunt for the checkbox).
		const complete = detail.createEl("button", {
			cls: `mtd-complete-btn${done ? " is-done" : ""}`,
			text: done ? "✓ Completed — reopen" : "Mark complete",
		});
		complete.onclick = () => {
			if (!done) this.chime();
			void this.plugin.mutate(() => this.plugin.engine.setCompleted(item.listId, t.id, !done));
		};

		// Editable title
		detail.createEl("div", { cls: "mtd-detail-label", text: "Title" });
		const titleInput = detail.createEl("input", { type: "text", cls: "mtd-detail-input" });
		titleInput.value = t.title ?? "";
		const commitTitle = () => {
			const v = titleInput.value.trim();
			if (v && v !== (t.title ?? "")) {
				void this.plugin.mutate(() => this.plugin.engine.patchTask(item.listId, t.id, { title: v }));
			}
		};
		titleInput.onblur = commitTitle;
		titleInput.onkeydown = (e) => {
			if (e.key === "Enter") titleInput.blur();
		};

		const field = (label: string, value: string) => {
			const f = detail.createDiv({ cls: "mtd-detail-field" });
			f.createSpan({ cls: "mtd-detail-label", text: label });
			f.createSpan({ cls: "mtd-detail-value", text: value });
		};
		field("List", item.listName);
		const completedDate = graphDateOnly(t.completedDateTime);
		if (completedDate) field("Completed", completedDate);
		if (t.createdDateTime) field("Created", t.createdDateTime.slice(0, 10));

		// Editable due date
		const dueField = detail.createDiv({ cls: "mtd-detail-field" });
		dueField.createSpan({ cls: "mtd-detail-label", text: "Due" });
		const dueInput = dueField.createEl("input", { type: "date" });
		dueInput.value = graphDateOnly(t.dueDateTime) ?? "";
		dueInput.onchange = () => {
			const patch = {
				dueDateTime: dueInput.value ? dateToGraph(dueInput.value) : (null as unknown as undefined),
			};
			void this.plugin.mutate(() => this.plugin.engine.patchTask(item.listId, t.id, patch));
		};

		// Editable importance
		const impField = detail.createDiv({ cls: "mtd-detail-field" });
		impField.createSpan({ cls: "mtd-detail-label", text: "Importance" });
		const impSel = impField.createEl("select", { cls: "dropdown" });
		([
			["high", "High"],
			["normal", "Normal"],
			["low", "Low"],
		] as [Importance, string][]).forEach(([val, label]) => {
			const opt = impSel.createEl("option", { text: label });
			opt.value = val;
			if ((t.importance ?? "normal") === val) opt.selected = true;
		});
		impSel.onchange = () => {
			void this.plugin.mutate(() =>
				this.plugin.engine.patchTask(item.listId, t.id, { importance: impSel.value as Importance })
			);
		};

		// Editable recurrence — the editor's own "Repeat" checkbox gates it; weekly
		// lets you choose specific days, and you can set a stop condition.
		renderRecurrenceEditor(detail.createDiv(), parseSpec(t.recurrence), (spec) =>
			this.setRepeatSpec(item.listId, t.id, spec)
		);

		// Notes. A per-task Markdown note (images + rich formatting) is the full
		// editor; the plain textarea is a quick shortcut when no rich note exists.
		detail.createEl("div", { cls: "mtd-detail-label", text: "Notes" });
		const hasNote = !!this.plugin.state.findRow(item.listId, t.id)?.notePath;
		if (hasNote) {
			const preview = detail.createEl("div", { cls: "mtd-detail-notes" });
			preview.setText((t.body?.content ?? "").trim() || "(edited in the task note)");
		} else {
			const notes = detail.createEl("textarea", { cls: "mtd-detail-notesedit" });
			notes.value = t.body?.content ?? "";
			notes.onblur = () => {
				const v = notes.value;
				if (v !== (t.body?.content ?? "")) {
					void this.plugin.mutate(() =>
						this.plugin.engine.patchTask(item.listId, t.id, {
							body: { content: v, contentType: "text" },
						})
					);
				}
			};
		}
		const openNote = detail.createEl("button", { cls: "mtd-opennote", text: "📝 Open rich note (images, formatting)" });
		openNote.onclick = async () => {
			const path = await this.plugin.engine.ensureTaskNote(item.listId, t.id, t.title ?? "Task");
			const file = this.app.vault.getAbstractFileByPath(path);
			if (file instanceof TFile) await this.app.workspace.getLeaf("split").openFile(file);
		};

		// Subtasks (checklist items) — fetched live from Microsoft.
		detail.createEl("div", { cls: "mtd-detail-label", text: "Subtasks" });
		const subWrap = detail.createDiv({ cls: "mtd-subtasks" });
		this.renderSubtasks(subWrap, item.listId, t.id);

		const actions = detail.createDiv({ cls: "mtd-detail-actions" });
		const del = actions.createEl("button", { text: "Delete", cls: "mod-warning" });
		del.onclick = () => {
			this.selectedTaskId = null;
			void this.plugin.mutate(() => this.plugin.engine.deleteTask(item.listId, t.id));
		};
	}
}

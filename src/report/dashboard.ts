import { App, ItemView, TFile, WorkspaceLeaf, normalizePath } from "obsidian";
import type MsftTodoSyncPlugin from "../main";
import { computeMetrics, Metrics } from "./metrics";

export const VIEW_TYPE_DASHBOARD = "msft-todo-dashboard";

export class DashboardView extends ItemView {
	plugin: MsftTodoSyncPlugin;

	constructor(leaf: WorkspaceLeaf, plugin: MsftTodoSyncPlugin) {
		super(leaf);
		this.plugin = plugin;
	}

	getViewType(): string {
		return VIEW_TYPE_DASHBOARD;
	}
	getDisplayText(): string {
		return "To Do reporting";
	}
	getIcon(): string {
		return "bar-chart-3";
	}

	async onOpen(): Promise<void> {
		this.render();
	}
	refresh(): void {
		this.render();
	}

	private render(): void {
		const c = this.contentEl;
		c.empty();
		c.addClass("mtd-dash");
		c.createEl("h2", { text: "Microsoft To Do — reporting" });

		const items = this.plugin.state
			.allTasks()
			.map((i) => ({ task: i.task, listName: i.listName }));
		if (items.length === 0) {
			c.createEl("p", { text: "No synced tasks yet. Run a sync first." });
			return;
		}
		const m = computeMetrics(items);

		// tiles
		const tiles = c.createDiv({ cls: "mtd-tiles" });
		this.tile(tiles, "Total", String(m.total));
		this.tile(tiles, "Open", String(m.open));
		this.tile(tiles, "Completed", String(m.completed));
		this.tile(tiles, "Completion", `${Math.round(m.completionRate * 100)}%`);

		c.createEl("p", {
			cls: "mtd-fidelity",
			text: "Live from Microsoft fields — accurate now.",
		});

		this.section(c, "Overdue aging (open tasks)");
		this.bars(
			c,
			m.overdueBuckets.map((b) => ({ label: b.label, value: b.count }))
		);

		this.section(c, "By list");
		this.stackBars(c, m.perList.map((l) => ({ label: l.name, open: l.open, completed: l.completed })));

		this.section(c, "By priority");
		this.stackBars(
			c,
			m.perPriority.map((p) => ({ label: p.label, open: p.open, completed: p.completed }))
		);

		this.section(c, "Throughput by week (created vs completed)");
		this.stackBars(
			c,
			m.throughput.map((w) => ({ label: w.week, open: w.created, completed: w.completed })),
			["Created", "Completed"]
		);

		// event-log trend
		this.section(c, "Open tasks over time");
		const series = this.plugin.eventLog.dailySeries();
		if (series.length < 2) {
			c.createEl("p", {
				cls: "mtd-fidelity",
				text: "Accrues over time — needs a few days of sync history before this is meaningful.",
			});
		} else {
			this.bars(
				c,
				series.slice(-14).map((s) => ({ label: s.date.slice(5), value: s.open }))
			);
		}

		const actions = c.createDiv({ cls: "mtd-detail-actions" });
		const gen = actions.createEl("button", { text: "Generate report note", cls: "mod-cta" });
		gen.onclick = () => void this.plugin.generateReportNote();
	}

	private tile(parent: HTMLElement, label: string, value: string): void {
		const t = parent.createDiv({ cls: "mtd-tile" });
		t.createDiv({ cls: "mtd-tile-value", text: value });
		t.createDiv({ cls: "mtd-tile-label", text: label });
	}

	private section(parent: HTMLElement, title: string): void {
		parent.createEl("h3", { text: title });
	}

	private bars(parent: HTMLElement, data: { label: string; value: number }[]): void {
		const max = Math.max(1, ...data.map((d) => d.value));
		const wrap = parent.createDiv({ cls: "mtd-bars" });
		for (const d of data) {
			const row = wrap.createDiv({ cls: "mtd-bar-row" });
			row.createDiv({ cls: "mtd-bar-label", text: d.label });
			const track = row.createDiv({ cls: "mtd-bar-track" });
			const fill = track.createDiv({ cls: "mtd-bar-fill" });
			fill.setCssStyles({ width: `${(d.value / max) * 100}%` });
			row.createDiv({ cls: "mtd-bar-num", text: String(d.value) });
		}
	}

	private stackBars(
		parent: HTMLElement,
		data: { label: string; open: number; completed: number }[],
		legend: [string, string] = ["Open", "Completed"]
	): void {
		const max = Math.max(1, ...data.map((d) => d.open + d.completed));
		const wrap = parent.createDiv({ cls: "mtd-bars" });
		for (const d of data) {
			const row = wrap.createDiv({ cls: "mtd-bar-row" });
			row.createDiv({ cls: "mtd-bar-label", text: d.label });
			const track = row.createDiv({ cls: "mtd-bar-track" });
			const a = track.createDiv({ cls: "mtd-bar-fill mtd-seg-a" });
			a.setCssStyles({ width: `${(d.open / max) * 100}%` });
			const b = track.createDiv({ cls: "mtd-bar-fill mtd-seg-b" });
			b.setCssStyles({ width: `${(d.completed / max) * 100}%` });
			row.createDiv({ cls: "mtd-bar-num", text: `${d.open}/${d.completed}` });
		}
		parent.createEl("p", {
			cls: "mtd-fidelity",
			text: `${legend[0]} / ${legend[1]}`,
		});
	}
}

/** "Generate report note" command target (spec §9). */
export async function generateReportNote(
	app: App,
	m: Metrics,
	managedFolder: string
): Promise<string> {
	const now = new Date();
	const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
	const folder = normalizePath(`${managedFolder}/Reports`);

	const lines: string[] = [];
	lines.push(`# Microsoft To Do report — ${stamp}`, "");
	lines.push(`- Total: **${m.total}**`, `- Open: **${m.open}**`, `- Completed: **${m.completed}**`);
	lines.push(`- Completion rate: **${Math.round(m.completionRate * 100)}%**`, "");

	lines.push("## Overdue aging (open)", "", "| Bucket | Count |", "| --- | --- |");
	for (const b of m.overdueBuckets) lines.push(`| ${b.label} | ${b.count} |`);
	lines.push("");

	lines.push("## By list", "", "| List | Open | Completed |", "| --- | --- | --- |");
	for (const l of m.perList) lines.push(`| ${l.name} | ${l.open} | ${l.completed} |`);
	lines.push("");

	lines.push("## By priority", "", "| Priority | Open | Completed |", "| --- | --- | --- |");
	for (const p of m.perPriority) lines.push(`| ${p.label} | ${p.open} | ${p.completed} |`);
	lines.push("");

	lines.push(
		"## Throughput by week",
		"",
		"| Week | Created | Completed |",
		"| --- | --- | --- |"
	);
	for (const w of m.throughput) lines.push(`| ${w.week} | ${w.created} | ${w.completed} |`);
	lines.push("");
	lines.push("_Metrics above are computed live from Microsoft Graph fields._");

	// ensure folder
	const parts = folder.split("/").filter((p) => p.length);
	let cur = "";
	for (const part of parts) {
		cur = cur ? `${cur}/${part}` : part;
		if (!app.vault.getAbstractFileByPath(cur)) {
			try {
				await app.vault.createFolder(cur);
			} catch {
				/* exists */
			}
		}
	}

	const filePath = normalizePath(`${folder}/Report ${stamp}.md`);
	const content = lines.join("\n") + "\n";
	const existing = app.vault.getAbstractFileByPath(filePath);
	if (existing instanceof TFile) await app.vault.modify(existing, content);
	else await app.vault.create(filePath, content);
	return filePath;
}

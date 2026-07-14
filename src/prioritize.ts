import { App, Modal, Setting } from "obsidian";
import type MsftTodoSyncPlugin from "./main";
import { scoreTasks, ScoredTask, TaskLite } from "./priority";

function localToday(): string {
	const d = new Date();
	return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(
		d.getDate()
	).padStart(2, "0")}`;
}

/** Review screen for the local prioritizer: ranked tasks + suggested actions. */
export class PrioritizeModal extends Modal {
	private scored: ScoredTask[] = [];
	private apply = new Set<string>();

	constructor(
		app: App,
		private plugin: MsftTodoSyncPlugin,
		private items: TaskLite[],
		private scopeLabel: string
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.addClass("mtd-prio");
		contentEl.createEl("h2", { text: "Prioritize tasks" });
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: `Scored locally (nothing leaves your device) across ${this.scopeLabel}. Review the suggestions and apply the ones you want.`,
		});

		const ranked = scoreTasks(this.items, localToday());
		this.scored = ranked.filter((s) => s.suggestImportant || s.suggestDue);

		// Fallback: nothing crossed the bar, so offer the strongest candidates
		// for manual review instead of a dead end.
		let fallback = false;
		if (this.scored.length === 0) {
			this.scored = ranked
				.filter((s) => s.score > 0 && s.task.importance !== "high")
				.slice(0, 8)
				.map((s) => ({ ...s, suggestImportant: true }));
			fallback = true;
		}

		if (this.scored.length === 0) {
			contentEl.createEl("p", {
				text: "No open tasks have priority signals (due dates, urgent wording, age). Add due dates to give the prioritizer something to rank. 🎉",
			});
			this.addClose();
			return;
		}

		if (fallback) {
			contentEl.createEl("p", {
				cls: "setting-item-description",
				text: "Nothing clearly high-priority — these are the strongest candidates. Check any you want to flag as important.",
			});
		} else {
			// Default: apply every suggestion.
			for (const s of this.scored) this.apply.add(s.task.id);
		}

		const list = contentEl.createDiv({ cls: "mtd-prio-list" });
		for (const s of this.scored) this.renderRow(list, s);

		const actions = new Setting(contentEl);
		actions.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		actions.addButton((b) =>
			b
				.setButtonText("Apply selected")
				.setCta()
				.onClick(() => void this.applySelected())
		);
	}

	private renderRow(list: HTMLElement, s: ScoredTask): void {
		const row = list.createDiv({ cls: "mtd-prio-row" });
		const cb = row.createEl("input", { type: "checkbox" });
		cb.checked = this.apply.has(s.task.id);
		cb.onchange = () => {
			if (cb.checked) this.apply.add(s.task.id);
			else this.apply.delete(s.task.id);
		};

		const main = row.createDiv({ cls: "mtd-prio-main" });
		main.createDiv({ cls: "mtd-prio-title", text: s.task.title ?? "(untitled)" });
		const sub = main.createDiv({ cls: "mtd-prio-sub" });
		sub.createSpan({ cls: "mtd-prio-score", text: `Score ${s.score}` });
		sub.createSpan({ cls: "mtd-prio-list-name", text: s.listName });
		if (s.reasons.length) sub.createSpan({ text: s.reasons.join(" · ") });

		const act: string[] = [];
		if (s.suggestImportant) act.push("★ Mark important");
		if (s.suggestDue) act.push(`📅 Set due ${s.suggestDue === localToday() ? "today" : s.suggestDue}`);
		row.createDiv({ cls: "mtd-prio-action", text: act.join("   ") });
	}

	private async applySelected(): Promise<void> {
		const chosen = this.scored.filter((s) => this.apply.has(s.task.id));
		this.close();
		await this.plugin.mutate(async () => {
			let n = 0;
			for (const s of chosen) {
				if (s.suggestImportant) {
					await this.plugin.engine.patchTask(s.listId, s.task.id, { importance: "high" });
				}
				if (s.suggestDue) {
					await this.plugin.engine.rescheduleTasks(
						[{ listId: s.listId, msid: s.task.id }],
						s.suggestDue
					);
				}
				n++;
			}
			this.plugin.notify(`Applied priorities to ${n} task(s).`);
		});
	}

	private addClose(): void {
		new Setting(this.contentEl).addButton((b) =>
			b.setButtonText("Close").setCta().onClick(() => this.close())
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

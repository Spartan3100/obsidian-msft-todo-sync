import { App, Modal, Notice, Setting } from "obsidian";
import type MsftTodoSyncPlugin from "./main";
import { Importance, DateTimeTimeZone } from "./graph/types";
import { buildFromSpec, RecurrenceSpec } from "./recurrence";
import { renderRecurrenceEditor } from "./recurrenceEditor";

/** Full "new task" dialog: title, list, due, priority, reminder, recurrence. */
export class AddTaskModal extends Modal {
	private title = "";
	private listId: string;
	private due = "";
	private importance: Importance = "normal";
	private reminderPreset = "";
	private recurrence: RecurrenceSpec | null = null;

	constructor(app: App, private plugin: MsftTodoSyncPlugin, defaultListId: string) {
		super(app);
		this.listId = defaultListId;
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "New task" });

		const lists = this.plugin.state.listSummaries();
		if (!lists.some((l) => l.id === this.listId)) this.listId = lists[0]?.id ?? "";

		const titleInput = contentEl.createEl("input", { type: "text", cls: "mtd-modal-title" });
		titleInput.placeholder = "Task title";
		titleInput.value = this.title;
		titleInput.oninput = () => (this.title = titleInput.value);
		titleInput.onkeydown = (e) => {
			if (e.key === "Enter") void this.submit();
		};
		window.setTimeout(() => titleInput.focus(), 0);

		new Setting(contentEl).setName("List").addDropdown((d) => {
			for (const l of lists) d.addOption(l.id, l.name);
			d.setValue(this.listId);
			d.onChange((v) => (this.listId = v));
		});

		new Setting(contentEl).setName("Due date").addText((t) => {
			t.inputEl.type = "date";
			t.setValue(this.due);
			t.onChange((v) => (this.due = v));
		});

		new Setting(contentEl).setName("Priority").addDropdown((d) => {
			d.addOption("high", "High");
			d.addOption("normal", "Normal");
			d.addOption("low", "Low");
			d.setValue(this.importance);
			d.onChange((v) => (this.importance = v as Importance));
		});

		new Setting(contentEl).setName("Reminder").addDropdown((d) => {
			d.addOption("", "None");
			d.addOption("today18", "Today 6 PM");
			d.addOption("tom9", "Tomorrow 9 AM");
			d.addOption("week9", "Next week 9 AM");
			d.setValue(this.reminderPreset);
			d.onChange((v) => (this.reminderPreset = v));
		});

		// Recurrence: an unchecked "Repeat" box = one-time task; checking it reveals
		// frequency, interval, weekly days, and a stop condition.
		const recWrap = contentEl.createDiv({ cls: "mtd-modal-recur" });
		renderRecurrenceEditor(recWrap, this.recurrence, (spec) => {
			this.recurrence = spec;
		});

		const actions = new Setting(contentEl);
		actions.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		actions.addButton((b) =>
			b
				.setButtonText("Add task")
				.setCta()
				.onClick(() => void this.submit())
		);
	}

	private reminderFor(preset: string): DateTimeTimeZone | undefined {
		if (!preset) return undefined;
		const d = new Date();
		let hour = 9;
		if (preset === "today18") hour = 18;
		else if (preset === "tom9") d.setDate(d.getDate() + 1);
		else if (preset === "week9") d.setDate(d.getDate() + 7);
		const p = (n: number) => String(n).padStart(2, "0");
		const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
		return {
			dateTime: `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(hour)}:00:00`,
			timeZone: tz,
		};
	}

	private async submit(): Promise<void> {
		const title = this.title.trim();
		if (!title) {
			new Notice("Enter a task title.");
			return;
		}
		if (!this.listId) {
			new Notice("No list to add to.");
			return;
		}
		const start = this.due || new Date().toISOString().slice(0, 10);
		this.close();
		await this.plugin.mutate(() =>
			this.plugin.engine.createTask(this.listId, title, {
				due: this.due || undefined,
				importance: this.importance !== "normal" ? this.importance : undefined,
				reminder: this.reminderFor(this.reminderPreset),
				recurrence: this.recurrence ? buildFromSpec(this.recurrence, start) : undefined,
			})
		);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

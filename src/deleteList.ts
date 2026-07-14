import { App, Modal, Setting } from "obsidian";
import type MsftTodoSyncPlugin from "./main";

/**
 * Confirm deleting a To Do list, with the option to move its tasks (optionally
 * including completed) into another list first. Microsoft Graph has no move
 * operation, so "move" recreates the tasks in the target list before the source
 * list is deleted (handled in the engine).
 */
export class DeleteListModal extends Modal {
	private mode: "delete" | "move" = "delete";
	private target = "";
	private includeCompleted = true;

	constructor(
		app: App,
		private plugin: MsftTodoSyncPlugin,
		private listId: string,
		private listName: string
	) {
		super(app);
	}

	onOpen(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: `Delete "${this.listName}"?` });

		const others = this.plugin.state.listSummaries().filter((l) => l.id !== this.listId);
		this.target = others[0]?.id ?? "";

		contentEl.createEl("p", {
			cls: "setting-item-description",
			text:
				"Deleting removes the list in Microsoft To Do and its synced note in the vault. " +
				"You can move its tasks to another list first so nothing is lost.",
		});

		new Setting(contentEl)
			.setName("What to do with the tasks")
			.addDropdown((d) => {
				d.addOption("delete", "Delete the tasks with the list");
				if (others.length > 0) d.addOption("move", "Move tasks to another list");
				d.setValue(this.mode);
				d.onChange((v) => {
					this.mode = v as "delete" | "move";
					this.render();
				});
			});

		if (others.length > 0) {
			this.targetSetting = new Setting(contentEl)
				.setName("Move to")
				.addDropdown((d) => {
					for (const l of others) d.addOption(l.id, l.name);
					d.setValue(this.target);
					d.onChange((v) => (this.target = v));
				});

			this.completedSetting = new Setting(contentEl)
				.setName("Include completed tasks")
				.setDesc("Also move tasks that are already completed.")
				.addToggle((t) =>
					t.setValue(this.includeCompleted).onChange((v) => (this.includeCompleted = v))
				);
		}

		this.buttons = new Setting(contentEl);
		this.buttons.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
		this.buttons.addButton((b) =>
			b
				.setButtonText("Delete list")
				.setDestructive()
				.onClick(async () => {
					this.close();
					await this.plugin.deleteList(this.listId, {
						moveToListId: this.mode === "move" ? this.target : undefined,
						includeCompleted: this.includeCompleted,
					});
				})
		);

		this.render();
	}

	private targetSetting?: Setting;
	private completedSetting?: Setting;
	private buttons?: Setting;

	/** Show/hide the move-target rows based on the chosen mode. */
	private render(): void {
		const show = this.mode === "move";
		this.targetSetting?.settingEl.toggle(show);
		this.completedSetting?.settingEl.toggle(show);
	}

	onClose(): void {
		this.contentEl.empty();
	}
}

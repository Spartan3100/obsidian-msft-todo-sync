import { App, Modal, Notice, Setting } from "obsidian";
import type MsftTodoSyncPlugin from "./main";
import { REDIRECT_URI } from "./auth/pkce";

/**
 * Guided, in-app first-run setup. Walks the user through the one-time Entra
 * app registration, collects Client ID + Tenant (stored in the encrypted
 * out-of-vault credential store), and runs sign-in — all inside Obsidian.
 *
 * Nothing org-specific is bundled with the plugin, so each user registers/enters
 * their own app; this modal is what makes that painless.
 */
export class SetupModal extends Modal {
	plugin: MsftTodoSyncPlugin;

	constructor(app: App, plugin: MsftTodoSyncPlugin) {
		super(app);
		this.plugin = plugin;
	}

	onOpen(): void {
		this.render();
	}

	onClose(): void {
		this.contentEl.empty();
	}

	private render(): void {
		const { contentEl } = this;
		contentEl.empty();
		contentEl.createEl("h2", { text: "Microsoft To Do Sync — setup" });

		// ---- Step 1: register the Entra app ----
		contentEl.createEl("h3", { text: "1. Register an Entra app (one-time)" });
		const steps = contentEl.createEl("ol");
		const li = (t: string) => steps.createEl("li", { text: t });
		li("Open the Entra admin center (button below) → App registrations → New registration.");
		li('Name it (e.g. "Obsidian MS To Do"). Pick the account types you need, then Register.');
		li('Authentication → Add a platform → "Mobile and desktop applications".');
		li('Add the custom redirect URI below (use the Copy button), then Save.');
		li('Under Advanced settings, set "Allow public client flows" = Yes. Save.');
		li("API permissions → Add → Microsoft Graph → Delegated: Tasks.ReadWrite, Calendars.ReadWrite, offline_access, User.Read. Grant admin consent if required.");
		li("Do NOT create a client secret (this is a public client).");
		li("Copy the Application (client) ID from the Overview page into step 2.");

		const btnRow = contentEl.createDiv();
		btnRow.style.display = "flex";
		btnRow.style.gap = "8px";
		btnRow.style.margin = "8px 0 4px";

		const portalBtn = btnRow.createEl("button", { text: "Open Entra portal" });
		portalBtn.onclick = () =>
			this.plugin.openExternal("https://entra.microsoft.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade");

		const copyBtn = btnRow.createEl("button", { text: `Copy redirect URI` });
		copyBtn.onclick = async () => {
			await navigator.clipboard.writeText(REDIRECT_URI);
			new Notice(`Copied: ${REDIRECT_URI}`);
		};

		const uri = contentEl.createEl("p", { cls: "setting-item-description" });
		uri.setText(`Redirect URI: ${REDIRECT_URI}`);

		// ---- Step 2: enter details ----
		contentEl.createEl("h3", { text: "2. Enter your app details" });

		let clientId = this.plugin.auth.getClientId();
		let tenant = this.plugin.auth.getTenant() || "common";

		new Setting(contentEl)
			.setName("Client ID")
			.setDesc("Application (client) ID from the app's Overview page.")
			.addText((t) =>
				t
					.setPlaceholder("00000000-0000-0000-0000-000000000000")
					.setValue(clientId)
					.onChange((v) => (clientId = v.trim()))
			);

		new Setting(contentEl)
			.setName("Tenant")
			.setDesc('"common", "organizations", or a specific tenant GUID (single-tenant apps).')
			.addText((t) =>
				t
					.setPlaceholder("common")
					.setValue(tenant)
					.onChange((v) => (tenant = v.trim()))
			);

		const saveRow = new Setting(contentEl);
		saveRow.addButton((b) =>
			b
				.setButtonText("Save details")
				.setCta()
				.onClick(async () => {
					if (!clientId) {
						new Notice("Enter a Client ID first.");
						return;
					}
					await this.plugin.auth.setConfig(clientId, tenant || "common");
					new Notice("Saved. Now sign in below.");
					this.render();
				})
		);

		// ---- Step 3: sign in ----
		contentEl.createEl("h3", { text: "3. Sign in" });
		const signedIn = this.plugin.auth.isSignedIn();
		const configured = this.plugin.auth.isConfigured();

		const signInRow = new Setting(contentEl).setDesc(
			signedIn
				? "Signed in. You can close this window."
				: configured
					? "Click Sign in — your browser opens the Microsoft consent screen."
					: "Save your app details above first."
		);
		if (!signedIn) {
			signInRow.addButton((b) =>
				b
					.setButtonText("Sign in")
					.setCta()
					.setDisabled(!configured)
					.onClick(async () => {
						try {
							await this.plugin.startSignIn();
						} catch (e) {
							new Notice(`Sign-in failed: ${(e as Error).message}`);
						}
					})
			);
		} else {
			signInRow.addButton((b) =>
				b.setButtonText("Done").setCta().onClick(() => this.close())
			);
		}

		// ---- Security note ----
		const note = contentEl.createEl("p", { cls: "setting-item-description" });
		note.style.marginTop = "16px";
		note.setText(
			`Security: your Client ID, Tenant, and sign-in token are stored encrypted ` +
				`(${this.plugin.auth.encryptionScheme()}) in a local folder outside this vault, ` +
				`so they are never synced by OneDrive or copied between devices. ` +
				`Location: ${this.plugin.auth.storeLocation()}`
		);
	}
}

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
		contentEl.createEl("h2", { text: "Sync for Microsoft To Do — setup" });

		const intro = contentEl.createEl("p", { cls: "setting-item-description" });
		intro.setText(
			"One-time setup, about 5 minutes. You'll register a free Microsoft app " +
				"(so the plugin talks to your own account), paste two values here, then sign in. " +
				"Work through the steps top to bottom."
		);

		// ---- Step 1: register the Entra app ----
		contentEl.createEl("h3", { text: "1. Register a Microsoft (Entra) app — one-time" });
		contentEl.createEl("p", {
			cls: "setting-item-description",
			text: "Click \"Open Entra portal\" below, sign in with your Microsoft account, then follow these exactly:",
		});
		const steps = contentEl.createEl("ol");
		const li = (t: string) => steps.createEl("li", { text: t });
		li('In the left menu choose "App registrations", then click "New registration" at the top.');
		li('Name it anything (e.g. "Obsidian To Do"). Under "Supported account types" pick "Accounts in this organizational directory only" for a work account, or the multi-tenant/personal option if you use a personal Microsoft account. Click Register.');
		li('Open the "Authentication" tab → "Add a platform" → choose "Mobile and desktop applications".');
		li('Tick no boxes; instead paste the Redirect URI below (use the "Copy redirect URI" button) into the "Custom redirect URIs" field, then click Configure/Save.');
		li('Still on Authentication, scroll to "Advanced settings" and set "Allow public client flows" to Yes. Click Save. (This lets sign-in work without a client secret.)');
		li('Open the "API permissions" tab → "Add a permission" → "Microsoft Graph" → "Delegated permissions". Add all four: Tasks.ReadWrite, Calendars.ReadWrite, offline_access, User.Read. If you see a "Grant admin consent" button and you have rights, click it.');
		li('Do NOT create a client secret — this is a public client and does not use one.');
		li('Open the "Overview" tab and copy the "Application (client) ID". Paste it into step 2 below.');

		const btnRow = contentEl.createDiv();
		btnRow.setCssStyles({ display: "flex", gap: "8px", margin: "8px 0 4px" });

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

		const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
		const clientHint = contentEl.createEl("div", { cls: "setting-item-description" });
		const showClientHint = () => {
			if (!clientId) {
				clientHint.setText("");
			} else if (GUID.test(clientId)) {
				clientHint.setText("✓ Looks like a valid Client ID.");
				clientHint.setCssStyles({ color: "var(--text-success)" });
			} else {
				clientHint.setText("This doesn't look like a GUID — it should look like 00000000-0000-0000-0000-000000000000.");
				clientHint.setCssStyles({ color: "var(--text-error)" });
			}
		};

		new Setting(contentEl)
			.setName("Client ID")
			.setDesc("Application (client) ID from the app's Overview page.")
			.addText((t) =>
				t
					.setPlaceholder("00000000-0000-0000-0000-000000000000")
					.setValue(clientId)
					.onChange((v) => {
						clientId = v.trim();
						showClientHint();
					})
			);
		contentEl.appendChild(clientHint);
		showClientHint();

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
		note.setCssStyles({ marginTop: "16px" });
		note.setText(
			`Security: your Client ID, Tenant, and sign-in token are stored encrypted ` +
				`(${this.plugin.auth.encryptionScheme()}) in a local folder outside this vault, ` +
				`so they are never synced by OneDrive or copied between devices. ` +
				`Location: ${this.plugin.auth.storeLocation()}`
		);
	}
}

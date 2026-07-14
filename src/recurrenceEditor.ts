import { DOW, DOW_SHORT, Freq, RecurrenceEnd, RecurrenceSpec } from "./recurrence";

/**
 * Renders an inline recurrence editor into `container` and calls `onChange`
 * whenever the spec changes (null = one-time task).
 *
 * A "Repeat" checkbox gates everything: unchecked means a one-time task; checking
 * it reveals the frequency, interval, weekly day picker, and a stop condition
 * (never / on a date / after N occurrences).
 */
export function renderRecurrenceEditor(
	container: HTMLElement,
	initial: RecurrenceSpec | null,
	onChange: (spec: RecurrenceSpec | null) => void
): void {
	container.empty();
	container.addClass("mtd-recur");

	let spec: RecurrenceSpec | null = initial ? { ...initial } : null;
	const emit = () => onChange(spec ? { ...spec } : null);

	// ---- "Repeat" on/off checkbox -----------------------------------------
	const head = container.createDiv({ cls: "mtd-recur-head" });
	const toggle = head.createEl("input", { type: "checkbox", cls: "mtd-recur-toggle" });
	toggle.checked = !!spec;
	const label = head.createEl("label", { text: "Repeat" });
	label.onclick = () => toggle.click();

	const body = container.createDiv({ cls: "mtd-recur-body" });

	// ---- detail controls (only meaningful when repeating) ------------------
	const row = body.createDiv({ cls: "mtd-recur-row" });
	const freqSel = row.createEl("select", { cls: "dropdown" });
	(
		[
			["daily", "Daily"],
			["weekly", "Weekly"],
			["monthly", "Monthly"],
			["yearly", "Yearly"],
		] as [Freq, string][]
	).forEach(([v, l]) => (freqSel.createEl("option", { text: l }).value = v));

	row.createSpan({ cls: "mtd-recur-every", text: "every" });
	const interval = row.createEl("input", { type: "number", cls: "mtd-recur-int" });
	interval.min = "1";

	// weekly day toggles
	const days = body.createDiv({ cls: "mtd-recur-days" });

	// stop condition
	const endRow = body.createDiv({ cls: "mtd-recur-row mtd-recur-end" });
	endRow.createSpan({ cls: "mtd-recur-endlabel", text: "Ends" });
	const endSel = endRow.createEl("select", { cls: "dropdown" });
	endSel.createEl("option", { text: "Never" }).value = "never";
	endSel.createEl("option", { text: "On date" }).value = "onDate";
	endSel.createEl("option", { text: "After…" }).value = "after";
	const endDate = endRow.createEl("input", { type: "date", cls: "mtd-recur-enddate" });
	const endCount = endRow.createEl("input", { type: "number", cls: "mtd-recur-int" });
	endCount.min = "1";
	const endCountLabel = endRow.createSpan({ cls: "mtd-recur-every", text: "times" });

	const renderDays = () => {
		days.empty();
		if (spec?.type !== "weekly") {
			days.setCssStyles({ display: "none" });
			return;
		}
		days.setCssStyles({ display: "flex" });
		const selected = new Set(spec.daysOfWeek ?? []);
		for (let i = 0; i < 7; i++) {
			const day = DOW[i];
			const b = days.createEl("button", {
				cls: `mtd-daybtn${selected.has(day) ? " is-on" : ""}`,
				text: DOW_SHORT[i],
			});
			b.onclick = () => {
				const set = new Set(spec!.daysOfWeek ?? []);
				if (set.has(day)) set.delete(day);
				else set.add(day);
				spec!.daysOfWeek = [...set];
				renderDays();
				emit();
			};
		}
	};

	const renderEnd = () => {
		const end = spec?.end ?? { kind: "never" };
		endSel.value = end.kind;
		endDate.setCssStyles({ display: end.kind === "onDate" ? "" : "none" });
		endCount.setCssStyles({ display: end.kind === "after" ? "" : "none" });
		endCountLabel.setCssStyles({ display: end.kind === "after" ? "" : "none" });
		if (end.kind === "onDate") endDate.value = end.onDate ?? "";
		if (end.kind === "after") endCount.value = String(end.count || 1);
	};

	/** Sync every control to the current spec and show/hide the body. */
	const renderBody = () => {
		if (!spec) {
			body.setCssStyles({ display: "none" });
			return;
		}
		body.setCssStyles({ display: "" });
		freqSel.value = spec.type;
		interval.value = String(spec.interval ?? 1);
		renderDays();
		renderEnd();
	};

	// ---- events ------------------------------------------------------------
	toggle.onchange = () => {
		spec = toggle.checked
			? (spec ?? { type: "daily", interval: 1, end: { kind: "never" } })
			: null;
		renderBody();
		emit();
	};

	freqSel.onchange = () => {
		if (!spec) return;
		const type = freqSel.value as Freq;
		spec.type = type;
		if (type !== "weekly") spec.daysOfWeek = undefined;
		renderDays();
		emit();
	};

	interval.onchange = () => {
		if (!spec) return;
		spec.interval = Math.max(1, parseInt(interval.value, 10) || 1);
		emit();
	};

	endSel.onchange = () => {
		if (!spec) return;
		const kind = endSel.value as RecurrenceEnd["kind"];
		if (kind === "onDate") spec.end = { kind, onDate: endDate.value || "" };
		else if (kind === "after") spec.end = { kind, count: parseInt(endCount.value, 10) || 1 };
		else spec.end = { kind: "never" };
		renderEnd();
		emit();
	};

	endDate.onchange = () => {
		if (!spec) return;
		spec.end = { kind: "onDate", onDate: endDate.value || "" };
		emit();
	};

	endCount.onchange = () => {
		if (!spec) return;
		spec.end = { kind: "after", count: Math.max(1, parseInt(endCount.value, 10) || 1) };
		emit();
	};

	renderBody();
}

/**
 * A short, pleasant "task complete" chime, synthesized with the Web Audio API.
 *
 * Synthesized rather than bundled so the plugin stays self-contained and ships
 * no third-party audio asset. It's a quick two-note rising ding reminiscent of
 * the Microsoft To Do completion sound, but original.
 */

let ctx: AudioContext | null = null;

function audioContext(): AudioContext | null {
	try {
		const AC =
			window.AudioContext ||
			(window as unknown as { webkitAudioContext?: typeof AudioContext })
				.webkitAudioContext;
		if (!AC) return null;
		if (!ctx) ctx = new AC();
		// Browsers may start the context suspended until a user gesture; a click on
		// the checkbox is exactly that gesture, so resuming here is allowed.
		if (ctx.state === "suspended") void ctx.resume();
		return ctx;
	} catch {
		return null;
	}
}

/** Play the completion chime. Silently no-ops if audio is unavailable. */
export function playCompleteChime(): void {
	const ac = audioContext();
	if (!ac) return;
	const now = ac.currentTime;

	// Two ascending notes (E6 -> B6), each a soft sine with a fast decay.
	const notes: { freq: number; at: number; dur: number }[] = [
		{ freq: 1318.5, at: 0, dur: 0.16 },
		{ freq: 1975.5, at: 0.09, dur: 0.22 },
	];

	for (const n of notes) {
		const osc = ac.createOscillator();
		const gain = ac.createGain();
		osc.type = "sine";
		osc.frequency.value = n.freq;

		const start = now + n.at;
		const peak = 0.14;
		gain.gain.setValueAtTime(0.0001, start);
		gain.gain.exponentialRampToValueAtTime(peak, start + 0.012);
		gain.gain.exponentialRampToValueAtTime(0.0001, start + n.dur);

		osc.connect(gain).connect(ac.destination);
		osc.start(start);
		osc.stop(start + n.dur + 0.02);
	}
}

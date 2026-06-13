/**
 * pi-notify — native macOS notifications when the agent finishes a turn,
 * powered by terminal-notifier.
 *
 * What you get when pi goes idle and is ready for your input:
 *
 *   ┌─────────────────────────────────────────────┐
 *   │  Pi · ✅ done            12s                 │
 *   │  Added retry logic to the upload client …    │
 *   └─────────────────────────────────────────────┘
 *
 * - Status-aware title: ✅ done / ❌ error / ⛔ stopped, with the elapsed turn time.
 * - Body is a snippet of the agent's last message so you know what happened
 *   without switching tabs.
 * - Focus-aware: if your terminal is already frontmost (you're watching), the
 *   notification is suppressed — no spam while you read.
 * - Click the notification to bring your terminal back to the front (-activate).
 * - Falls back to an OSC 777 desktop notification on non-macOS hosts or when
 *   terminal-notifier is not installed.
 *
 * Install:
 *   brew install terminal-notifier        # macOS, for the rich path
 *   pi install npm:@yusukeshib/pi-notify
 *   pi install git:github.com/yusukeshib/pi-notify
 * Or drop this file in ~/.pi/agent/extensions/ (auto-discovered); /reload after edits.
 *
 * Configure (env defaults, overridable at runtime via /notify):
 *   PI_NOTIFY_ENABLED=0          start disabled
 *   PI_NOTIFY_MIN_SECONDS=5      only notify for turns at least this long (default 0 = always)
 *   PI_NOTIFY_SOUND=Glass        notification sound name, or "off" (default: off)
 *   PI_NOTIFY_FOCUS_SKIP=0       disable "skip when terminal is frontmost" (default: on)
 *
 * Commands:
 *   /notify                 show current settings
 *   /notify on|off          enable / disable notifications
 *   /notify sound <name>    set sound (e.g. Glass, Ping, Hero) or "off"
 *   /notify min <seconds>   minimum turn duration before notifying
 *   /notify focus on|off    toggle skip-when-terminal-focused
 *   /notify test            fire a test notification right now
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

const GROUP = "com.yusukeshib.pi-notify"; // dedupe key: a new notification replaces the previous

type Settings = {
	enabled: boolean;
	sound: string | undefined; // undefined = silent
	minSeconds: number;
	focusSkip: boolean;
};

function envFlag(name: string, fallback: boolean): boolean {
	const v = process.env[name];
	if (v === undefined || v === "") return fallback;
	return !(v === "0" || v.toLowerCase() === "false" || v.toLowerCase() === "off");
}

function defaultSettings(): Settings {
	const soundEnv = process.env.PI_NOTIFY_SOUND;
	const min = Number.parseInt(process.env.PI_NOTIFY_MIN_SECONDS ?? "", 10);
	return {
		enabled: envFlag("PI_NOTIFY_ENABLED", true),
		sound: soundEnv && soundEnv.toLowerCase() !== "off" ? soundEnv : undefined,
		minSeconds: Number.isFinite(min) && min > 0 ? min : 0,
		focusSkip: envFlag("PI_NOTIFY_FOCUS_SKIP", true),
	};
}

const TERM_BUNDLE_IDS: Record<string, string> = {
	ghostty: "com.mitchellh.ghostty",
	"iTerm.app": "com.googlecode.iterm2",
	Apple_Terminal: "com.apple.Terminal",
	WezTerm: "com.github.wez.wezterm",
	vscode: "com.microsoft.VSCode",
	Hyper: "co.zeit.hyper",
	Tabby: "org.tabby",
	kitty: "net.kovidgoyal.kitty",
	rio: "com.raphamorim.rio",
	alacritty: "org.alacritty",
};

/**
 * Best-effort resolution of the GUI terminal's bundle id. Prefers the
 * __CFBundleIdentifier that macOS injects into apps launched from the GUI
 * (survives tmux/ssh better than TERM_PROGRAM), then falls back to a
 * TERM_PROGRAM lookup.
 */
function resolveTerminalBundleId(): string | undefined {
	const cf = process.env.__CFBundleIdentifier;
	if (cf) return cf;
	const tp = process.env.TERM_PROGRAM;
	if (tp && tp !== "tmux" && TERM_BUNDLE_IDS[tp]) return TERM_BUNDLE_IDS[tp];
	return undefined;
}

const isMac = process.platform === "darwin";
let terminalNotifierPath: string | undefined;
let terminalNotifierResolved = false;

async function findTerminalNotifier(): Promise<string | undefined> {
	if (terminalNotifierResolved) return terminalNotifierPath;
	terminalNotifierResolved = true;
	if (!isMac) return undefined;
	// execFile resolves bare names via PATH; try that first, then known
	// Homebrew locations. The first that responds to -help wins.
	for (const p of [
		"terminal-notifier",
		"/opt/homebrew/bin/terminal-notifier",
		"/usr/local/bin/terminal-notifier",
	]) {
		try {
			await execFileAsync(p, ["-help"]);
			terminalNotifierPath = p;
			break;
		} catch {
			// keep trying
		}
	}
	return terminalNotifierPath;
}

/** Is the user's terminal currently the frontmost app? (best effort, macOS only) */
async function isTerminalFrontmost(bundleId: string | undefined): Promise<boolean> {
	if (!isMac || !bundleId) return false;
	try {
		const { stdout } = await execFileAsync("osascript", [
			"-e",
			'tell application "System Events" to get bundle identifier of first process whose frontmost is true',
		]);
		return stdout.trim() === bundleId;
	} catch {
		return false; // if we can't tell, assume not focused → notify
	}
}

/** OSC 777 desktop notification (Ghostty, iTerm2, WezTerm, urxvt …). */
function notifyOSC777(title: string, body: string): void {
	process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
}

function fireTerminalNotifier(
	bin: string,
	opts: { title: string; subtitle: string; message: string; sound?: string; bundleId?: string },
): void {
	const args = [
		"-title",
		opts.title,
		"-subtitle",
		opts.subtitle,
		"-message",
		opts.message,
		"-group",
		GROUP,
	];
	if (opts.sound) args.push("-sound", opts.sound);
	// -activate focuses the terminal when the notification is clicked. We avoid
	// -sender (terminal's own icon) because it hangs on some macOS versions,
	// which would leak a stuck process on every turn under fire-and-forget.
	if (opts.bundleId) args.push("-activate", opts.bundleId);
	// Fire and forget; never let a notification failure surface to the user.
	// timeout is a hard safety net so a wedged terminal-notifier can't pile up.
	execFile(bin, args, { timeout: 10_000, killSignal: "SIGKILL" }, () => {});
}

function formatElapsed(ms: number): string {
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	const rem = s % 60;
	return rem ? `${m}m ${rem}s` : `${m}m`;
}

/** One-line snippet of text content, collapsed and truncated. */
function snippet(text: string, max = 120): string {
	const clean = text.replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

export default function (pi: ExtensionAPI) {
	const settings = defaultSettings();
	const bundleId = resolveTerminalBundleId();

	// Per-turn state
	let startTime = 0;
	let errorCount = 0;
	let lastAssistantText = "";

	pi.on("agent_start", async () => {
		startTime = Date.now();
		errorCount = 0;
		lastAssistantText = "";
	});

	pi.on("tool_execution_end", async (event) => {
		if (event.isError) errorCount += 1;
	});

	pi.on("message_end", async (event) => {
		if (event.message.role !== "assistant") return;
		const text = (event.message.content ?? [])
			.filter((part): part is { type: "text"; text: string } => part?.type === "text")
			.map((part) => part.text)
			.join(" ");
		if (text.trim()) lastAssistantText = text;
	});

	async function deliver(title: string, subtitle: string, message: string): Promise<void> {
		const bin = await findTerminalNotifier();
		if (bin) {
			fireTerminalNotifier(bin, {
				title,
				subtitle,
				message,
				...(settings.sound ? { sound: settings.sound } : {}),
				...(bundleId ? { bundleId } : {}),
			});
		} else {
			// Fallback: OSC 777 (works in Ghostty/iTerm2/WezTerm even off macOS).
			notifyOSC777(title, subtitle ? `${subtitle} — ${message}` : message);
		}
	}

	pi.on("agent_end", async (_event, ctx) => {
		if (!settings.enabled) return;
		if (ctx.mode !== "tui") return; // only for interactive terminal sessions

		const elapsed = startTime ? Date.now() - startTime : 0;
		if (settings.minSeconds > 0 && elapsed < settings.minSeconds * 1000) return;

		if (settings.focusSkip && (await isTerminalFrontmost(bundleId))) return;

		const status = errorCount > 0 ? "❌ error" : "✅ done";
		const title = `Pi · ${status}`;
		const subtitle = formatElapsed(elapsed);
		const body = lastAssistantText ? snippet(lastAssistantText) : "Ready for input";

		await deliver(title, subtitle, body);
	});

	pi.registerCommand("notify", {
		description: "Configure pi-notify (on/off, sound, min, focus, test)",
		handler: async (args: string, ctx: ExtensionContext) => {
			const [cmd, ...rest] = args.trim().split(/\s+/);
			const value = rest.join(" ").trim();

			switch ((cmd ?? "").toLowerCase()) {
				case "on":
					settings.enabled = true;
					ctx.ui.notify("pi-notify: enabled", "info");
					return;
				case "off":
					settings.enabled = false;
					ctx.ui.notify("pi-notify: disabled", "info");
					return;
				case "sound":
					if (!value || value.toLowerCase() === "off") {
						settings.sound = undefined;
						ctx.ui.notify("pi-notify: sound off", "info");
					} else {
						settings.sound = value;
						ctx.ui.notify(`pi-notify: sound = ${value}`, "info");
					}
					return;
				case "min": {
					const n = Number.parseInt(value, 10);
					if (!Number.isFinite(n) || n < 0) {
						ctx.ui.notify("pi-notify: usage /notify min <seconds>", "warning");
						return;
					}
					settings.minSeconds = n;
					ctx.ui.notify(`pi-notify: min = ${n}s`, "info");
					return;
				}
				case "focus":
					settings.focusSkip = value.toLowerCase() !== "off";
					ctx.ui.notify(
						`pi-notify: skip-when-focused ${settings.focusSkip ? "on" : "off"}`,
						"info",
					);
					return;
				case "test":
					await deliver("Pi · ✅ done", "test", "pi-notify is working.");
					ctx.ui.notify("pi-notify: test notification sent", "info");
					return;
				default: {
					const bin = await findTerminalNotifier();
					const backend = bin
						? "terminal-notifier"
						: isMac
							? "OSC 777 (install terminal-notifier for rich)"
							: "OSC 777";
					ctx.ui.notify(
						[
							`pi-notify: ${settings.enabled ? "on" : "off"}`,
							`sound=${settings.sound ?? "off"}`,
							`min=${settings.minSeconds}s`,
							`focus-skip=${settings.focusSkip ? "on" : "off"}`,
							`backend=${backend}`,
							`term=${bundleId ?? "unknown"}`,
						].join(" · "),
						"info",
					);
					return;
				}
			}
		},
	});
}

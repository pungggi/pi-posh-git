/**
 * Register the note + git context feed on a pi ExtensionAPI.
 *
 * Feeds a timestamped note (plus compact git status) into the LLM context:
 *   - on session start
 *   - when the note file changes on disk
 *   - before every agent turn (via before_agent_start)
 * Git status is refreshed quietly after tool runs / turn ends and is shared
 * with the footer through the git cache in src/git.ts.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import {
	formatGitLine,
	getCachedGitStatus,
	invalidateGitCache,
} from "../git.js";
import {
	buildPayload,
	CUSTOM_TYPE,
	formatTimestamp,
	pruneNoteMessages,
	type BuiltPayload,
} from "./format.js";
import { clearNote, readNote, writeNote } from "./note-file.js";
import { openInEditor } from "./open-editor.js";
import {
	ensureParentDir,
	globalNotePath,
	projectNotePath,
	resolveNotePath,
	type NoteSource,
	type ResolvedNotePath,
} from "./paths.js";

interface NoteSettings {
	gitEnabled: boolean;
	/** Show the note as a chat bubble. Default true. Context injection is independent. */
	chatEnabled: boolean;
	/** Wake the agent when the note file changes. Default false (silent). */
	triggerTurnOnUpdate: boolean;
}

function loadNoteSettings(env: NodeJS.ProcessEnv = process.env): NoteSettings {
	return {
		gitEnabled: env.PI_POSH_GIT_NOTE_GIT !== "0",
		chatEnabled: env.PI_POSH_GIT_NOTE_CHAT !== "0",
		triggerTurnOnUpdate: env.PI_POSH_GIT_NOTE_TRIGGER_TURN === "1",
	};
}

interface RuntimeState {
	cwd: string;
	settings: NoteSettings;
	resolved: ResolvedNotePath;
	payload: BuiltPayload | null;
	gitLine: string | null;
	watcher: fs.FSWatcher | null;
	refreshTimer: ReturnType<typeof setTimeout> | null;
	gitTimer: ReturnType<typeof setTimeout> | null;
	lastSentSignature: string | null;
	/**
	 * A note was queued for the next turn while in-chat notes were on.
	 * Visibility is decided in before_agent_start so `/note chat off` can
	 * still hide a bubble that was queued with the previous setting.
	 */
	pendingVisible: boolean;
}

/**
 * When writing and no override is set, prefer creating the project note
 * so notes stay repo-local.
 */
function preferWritePath(
	cwd: string,
	current: ResolvedNotePath,
): { path: string; source: NoteSource; exists: boolean } {
	if (current.source === "override") {
		return current;
	}
	const project = projectNotePath(cwd);
	return {
		path: project,
		source: "project",
		exists: fs.existsSync(project),
	};
}

/** Human-readable message from an unknown thrown value. */
function errMsg(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export interface NoteApi {
	/** Handle `/note ...` args (without the leading "note"). */
	handleCommand: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
}

export function registerNote(pi: ExtensionAPI): NoteApi {
	const settings = loadNoteSettings();
	const state: RuntimeState = {
		cwd: process.cwd(),
		settings,
		resolved: resolveNotePath(process.cwd()),
		payload: null,
		gitLine: null,
		watcher: null,
		refreshTimer: null,
		gitTimer: null,
		lastSentSignature: null,
		pendingVisible: false,
	};

	async function refresh(opts: { cwd?: string } = {}): Promise<BuiltPayload> {
		if (opts.cwd) state.cwd = opts.cwd;
		state.resolved = resolveNotePath(state.cwd);

		const note = readNote(state.resolved.path);

		if (state.settings.gitEnabled) {
			try {
				const status = await getCachedGitStatus(state.cwd);
				state.gitLine = status ? formatGitLine(status) : null;
			} catch {
				state.gitLine = null;
			}
		} else {
			state.gitLine = null;
		}

		const payload = buildPayload({
			body: note.body,
			source: state.resolved.source,
			path: state.resolved.path,
			updatedAt: formatTimestamp(),
			mtime: note.mtime,
			gitLine: state.gitLine,
		});
		state.payload = payload;
		return payload;
	}

	function injectViaSend(
		payload: BuiltPayload,
		opts: { triggerTurn?: boolean } = {},
	): void {
		if (state.lastSentSignature === payload.signature && !opts.triggerTurn) {
			return;
		}
		state.lastSentSignature = payload.signature;

		if (opts.triggerTurn) {
			// Steer/wake messages are shown from this send: a steered update during
			// an active run does not re-enter before_agent_start, and older pi
			// versions skipped that hook for idle wakes. Do not defer visibility.
			// Clear any earlier next-turn pending flag so the following turn does
			// not paint the same note a second time.
			state.pendingVisible = false;
			pi.sendMessage(
				{
					customType: CUSTOM_TYPE,
					content: payload.content,
					display: state.settings.chatEnabled,
					details: payload.details,
				},
				{ deliverAs: "steer", triggerTurn: true },
			);
		} else {
			// Queue hidden: nextTurn holds this message until the next prompt, so a
			// later `/note chat off` would otherwise still surface a display:true
			// bubble. before_agent_start decides whether the turn's note is visible.
			if (state.settings.chatEnabled) {
				state.pendingVisible = true;
			}
			pi.sendMessage(
				{
					customType: CUSTOM_TYPE,
					content: payload.content,
					display: false,
					details: payload.details,
				},
				{ deliverAs: "nextTurn" },
			);
		}
	}

	function stopWatcher(): void {
		if (state.watcher) {
			try {
				state.watcher.close();
			} catch {
				/* ignore */
			}
			state.watcher = null;
		}
		if (state.refreshTimer) {
			clearTimeout(state.refreshTimer);
			state.refreshTimer = null;
		}
	}

	function startWatcher(ctx: ExtensionContext): void {
		stopWatcher();

		const filePath = state.resolved.path;
		const dir = path.dirname(filePath);
		const base = path.basename(filePath);

		try {
			ensureParentDir(filePath);
			state.watcher = fs.watch(dir, { persistent: false }, (_event, filename) => {
				const name = filename == null ? "" : String(filename);
				if (name && name !== base) return;

				if (state.refreshTimer) clearTimeout(state.refreshTimer);
				state.refreshTimer = setTimeout(async () => {
					state.refreshTimer = null;
					try {
						// Compare a timestamp-independent signature — refresh() always
						// regenerates updatedAt, so comparing content would treat every
						// noisy fs.watch event as a change.
						const prevSig = state.payload?.signature ?? "";
						const payload = await refresh();
						if (payload.signature === prevSig) return;

						injectViaSend(payload, {
							triggerTurn: state.settings.triggerTurnOnUpdate,
						});
						if (ctx.hasUI) {
							ctx.ui.notify(
								`[pi-posh-git] note updated ${formatTimestamp()} (${state.resolved.source})`,
								"info",
							);
						}
					} catch {
						/* ignore watch errors */
					}
				}, 150);
			});
		} catch {
			if (ctx.hasUI) {
				ctx.ui.notify(`[pi-posh-git] could not watch ${dir}`, "warning");
			}
		}
	}

	function scheduleGitRefresh(ctx: { cwd: string }): void {
		if (!state.settings.gitEnabled) return;
		if (state.gitTimer) clearTimeout(state.gitTimer);
		state.gitTimer = setTimeout(async () => {
			state.gitTimer = null;
			// Keep cwd/resolved in sync before refreshing — ctx.cwd may differ from
			// state.cwd if the working directory changed mid-session, which would
			// otherwise mix git status from one dir with a note resolved from another.
			state.cwd = ctx.cwd;
			state.resolved = resolveNotePath(state.cwd);
			try {
				const prevGit = state.gitLine;
				const status = await getCachedGitStatus(state.cwd);
				const nextGit = status ? formatGitLine(status) : null;
				if (nextGit === prevGit) return;
				state.gitLine = nextGit;
				const note = readNote(state.resolved.path);
				state.payload = buildPayload({
					body: note.body,
					source: state.resolved.source,
					path: state.resolved.path,
					updatedAt: formatTimestamp(),
					mtime: note.mtime,
					gitLine: state.gitLine,
				});
			} catch {
				/* ignore */
			}
		}, 200);
	}

	// ── Events ────────────────────────────────────────────────

	pi.on("session_start", async (_event, ctx) => {
		state.cwd = ctx.cwd;
		// Prime state (note + git cache) and start the watcher, but do NOT inject
		// here: before_agent_start re-injects the note on every turn (including
		// the first), and a sendMessage({ deliverAs: "nextTurn" }) here would be
		// queued alongside that message and render as a duplicate bubble.
		const payload = await refresh({ cwd: ctx.cwd });
		startWatcher(ctx);

		if (ctx.hasUI) {
			const bits = [`[pi-posh-git] note: ${state.resolved.source}`, state.resolved.path];
			if (payload.details.hasBody) bits.push("note");
			if (payload.details.hasGit) bits.push("git");
			ctx.ui.notify(bits.join(" · "), "info");
		}
	});

	pi.on("session_shutdown", async () => {
		stopWatcher();
		if (state.gitTimer) {
			clearTimeout(state.gitTimer);
			state.gitTimer = null;
		}
		invalidateGitCache(); // drop the shared git cache between sessions
		state.payload = null;
		state.lastSentSignature = null;
		state.pendingVisible = false;
	});

	pi.on("before_agent_start", async () => {
		const note = readNote(state.resolved.path);
		const payload = buildPayload({
			body: note.body,
			source: state.resolved.source,
			path: state.resolved.path,
			updatedAt: formatTimestamp(),
			mtime: note.mtime,
			gitLine: state.gitLine,
		});
		state.payload = payload;

		// The note must attach to the LLM context every turn, but it should only
		// render a visible bubble when something actually changed (note body,
		// git status, or resolved path) and in-chat notes are enabled.
		// `display` gates the bubble; the message reaches the model either way.
		// We compare the timestamp-independent signature — shared with
		// injectViaSend — so fs.watch-driven and turn-driven updates dedup
		// against the same key and the note stops re-appearing every turn
		// when nothing changed.
		const changed = state.lastSentSignature !== payload.signature;
		if (changed) {
			state.lastSentSignature = payload.signature;
		}

		const display =
			state.settings.chatEnabled && (changed || state.pendingVisible);
		state.pendingVisible = false;

		return {
			message: {
				customType: CUSTOM_TYPE,
				content: payload.content,
				display,
				details: payload.details,
			},
		};
	});

	pi.on("context", async (event) => {
		const messages = pruneNoteMessages(
			event.messages as Array<{ role?: string; customType?: string }>,
		);
		return { messages: messages as typeof event.messages };
	});

	pi.on("tool_result", async (_event, ctx) => {
		// A tool may have changed git state; drop the cache so the next read
		// (footer + note feed share it) is fresh instead of up to TTL-stale.
		invalidateGitCache(ctx.cwd);
		scheduleGitRefresh(ctx);
	});

	pi.on("turn_end", async (_event, ctx) => {
		invalidateGitCache(ctx.cwd);
		scheduleGitRefresh(ctx);
	});

	// ── Command handler ───────────────────────────────────────

	async function handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
		const trimmed = args.trim();
		const space = trimmed.indexOf(" ");
		const sub = (space < 0 ? trimmed : trimmed.slice(0, space)).toLowerCase();
		const rest = space < 0 ? "" : trimmed.slice(space + 1);

		switch (sub) {
			case "":
			case "show": {
				// Always refresh from disk — the cached state.payload may be stale if
				// the watcher missed an update.
				const payload = await refresh({ cwd: ctx.cwd });
				ctx.ui.notify(payload.content, "info");
				break;
			}

			case "set": {
				if (!rest.trim()) {
					ctx.ui.notify("Usage: /note set <text>", "error");
					break;
				}
				const target = preferWritePath(ctx.cwd, state.resolved);
				try {
					writeNote(target.path, rest);
				} catch (err) {
					ctx.ui.notify(`[pi-posh-git] note write failed: ${errMsg(err)}`, "error");
					break;
				}
				state.resolved = target;
				const payload = await refresh({ cwd: ctx.cwd });
				state.lastSentSignature = null;
				injectViaSend(payload);
				startWatcher(ctx);
				ctx.ui.notify(
					`[pi-posh-git] note set (${target.source}) · ${payload.details.mtime ?? formatTimestamp()}\n${payload.content}`,
					"info",
				);
				break;
			}

			case "append": {
				if (!rest.trim()) {
					ctx.ui.notify("Usage: /note append <text>", "error");
					break;
				}
				const target = preferWritePath(ctx.cwd, state.resolved);
				try {
					const existing = readNote(target.path).body;
					const merged = existing ? `${existing}\n${rest}` : rest;
					writeNote(target.path, merged);
				} catch (err) {
					ctx.ui.notify(`[pi-posh-git] note write failed: ${errMsg(err)}`, "error");
					break;
				}
				state.resolved = target;
				const payload = await refresh({ cwd: ctx.cwd });
				state.lastSentSignature = null;
				injectViaSend(payload);
				startWatcher(ctx);
				ctx.ui.notify(`[pi-posh-git] note appended (${target.source})`, "info");
				break;
			}

			case "clear": {
				const target = preferWritePath(ctx.cwd, state.resolved);
				try {
					clearNote(target.path);
				} catch (err) {
					ctx.ui.notify(`[pi-posh-git] note clear failed: ${errMsg(err)}`, "error");
					break;
				}
				state.resolved = target;
				const payload = await refresh({ cwd: ctx.cwd });
				state.lastSentSignature = null;
				injectViaSend(payload);
				startWatcher(ctx);
				ctx.ui.notify(`[pi-posh-git] note cleared (${target.source})`, "info");
				break;
			}

			case "edit": {
				const target = preferWritePath(ctx.cwd, state.resolved);
				state.resolved = target;
				const result = openInEditor(target.path);
				startWatcher(ctx);
				ctx.ui.notify(
					result.ok
						? `[pi-posh-git] ${result.message}\n  ${target.path}\n  Save the file — pi-posh-git will pick it up.`
						: `[pi-posh-git] ${result.message}`,
					result.ok ? "info" : "error",
				);
				break;
			}

			case "path": {
				const r = resolveNotePath(ctx.cwd);
				const project = projectNotePath(ctx.cwd);
				const global = globalNotePath();
				ctx.ui.notify(
					[
						`[pi-posh-git] note active: ${r.source}`,
						`  ${r.path}${r.exists ? "" : "  (missing)"}`,
						`project: ${project}${fs.existsSync(project) ? "" : "  (missing)"}`,
						`global:  ${global}${fs.existsSync(global) ? "" : "  (missing)"}`,
						process.env.PI_POSH_GIT_NOTE_PATH
							? `override PI_POSH_GIT_NOTE_PATH=${process.env.PI_POSH_GIT_NOTE_PATH}`
							: "",
					]
						.filter(Boolean)
						.join("\n"),
					"info",
				);
				break;
			}

			case "reload": {
				const payload = await refresh({ cwd: ctx.cwd });
				state.lastSentSignature = null;
				injectViaSend(payload);
				startWatcher(ctx);
				ctx.ui.notify(`[pi-posh-git] note reloaded · ${payload.details.updatedAt}`, "info");
				break;
			}

			case "git": {
				const mode = rest.trim().toLowerCase();
				if (mode === "on") {
					state.settings.gitEnabled = true;
					const payload = await refresh({ cwd: ctx.cwd });
					state.lastSentSignature = null;
					injectViaSend(payload);
					ctx.ui.notify("[pi-posh-git] note git block ON", "info");
				} else if (mode === "off") {
					state.settings.gitEnabled = false;
					const payload = await refresh({ cwd: ctx.cwd });
					state.lastSentSignature = null;
					injectViaSend(payload);
					ctx.ui.notify("[pi-posh-git] note git block OFF", "info");
				} else {
					ctx.ui.notify(
						`[pi-posh-git] note git: ${state.settings.gitEnabled ? "ON" : "OFF"} (use /note git on|off)`,
						"info",
					);
				}
				break;
			}

			case "chat": {
				const mode = rest.trim().toLowerCase();
				if (mode === "on") {
					state.settings.chatEnabled = true;
					const payload = await refresh({ cwd: ctx.cwd });
					state.lastSentSignature = null;
					injectViaSend(payload);
					ctx.ui.notify("[pi-posh-git] in-chat notes ON", "info");
				} else if (mode === "off") {
					state.settings.chatEnabled = false;
					state.pendingVisible = false;
					ctx.ui.notify(
						"[pi-posh-git] in-chat notes OFF (still fed to the agent; /note show to print)",
						"info",
					);
				} else {
					ctx.ui.notify(
						`[pi-posh-git] in-chat notes: ${state.settings.chatEnabled ? "ON" : "OFF"} (use /note chat on|off)`,
						"info",
					);
				}
				break;
			}

			default: {
				ctx.ui.notify(
					`[pi-posh-git] Unknown note subcommand: ${sub}\n` +
						"Available: show, set, append, clear, edit, path, reload, git, chat",
					"warning",
				);
			}
		}
	}

	pi.registerCommand("note", {
		description: "note: show | set <text> | append <text> | clear | edit | path | reload | git on|off | chat on|off",
		handler: async (args, ctx) => {
			await handleCommand(args, ctx);
		},
	});

	return { handleCommand };
}

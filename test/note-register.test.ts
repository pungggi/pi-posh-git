/**
 * Regression test for the before_agent_start display gating.
 *
 * The note must attach to the LLM context every turn (the returned message is
 * always present), but it should only render a visible bubble when the note
 * body, git status, or resolved path actually changed. Previously `display`
 * was hard-wired to `true`, so the note re-appeared on every turn even when
 * nothing changed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// No real git in unit tests — keep the payload deterministic.
vi.mock("../src/git.js", () => ({
	getCachedGitStatus: vi.fn().mockResolvedValue(null),
	formatGitLine: vi.fn().mockReturnValue("git: mock"),
	invalidateGitCache: vi.fn(),
}));

import { registerNote } from "../src/note/register.js";
import { writeNote } from "../src/note/note-file.js";

type Handler = (event?: unknown, ctx?: unknown) => unknown | Promise<unknown>;
type CommandHandler = (args: string, ctx: unknown) => unknown | Promise<unknown>;
type PiLike = Parameters<typeof registerNote>[0] & {
	handlers: Map<string, Handler>;
	commands: Map<string, CommandHandler>;
};

function makePi() {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, CommandHandler>();
	return {
		on: vi.fn((event: string, handler: Handler) => {
			handlers.set(event, handler);
		}),
		sendMessage: vi.fn(),
		registerCommand: vi.fn((name: string, spec: { handler: CommandHandler }) => {
			commands.set(name, spec.handler);
		}),
		getThinkingLevel: vi.fn().mockReturnValue(0),
		handlers,
		commands,
	} as unknown as PiLike;
}

function makeCommandCtx() {
	return {
		cwd: process.cwd(),
		ui: { notify: vi.fn() },
	};
}

describe("before_agent_start display gating", () => {
	let tmp: string;
	let notePath: string;
	let prevEnv: string | undefined;
	let prevChatEnv: string | undefined;
	let prevTriggerEnv: string | undefined;

	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-posh-git-"));
		notePath = path.join(tmp, "note.md");
		writeNote(notePath, "hello");
		prevEnv = process.env.PI_POSH_GIT_NOTE_PATH;
		prevChatEnv = process.env.PI_POSH_GIT_NOTE_CHAT;
		prevTriggerEnv = process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN;
		// Force override resolution so the note lives in the temp dir. No
		// session_start is fired, so no real fs.watch is registered — the gating
		// logic under test lives entirely in before_agent_start.
		process.env.PI_POSH_GIT_NOTE_PATH = notePath;
		delete process.env.PI_POSH_GIT_NOTE_CHAT;
		delete process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN;
	});

	afterEach(() => {
		if (prevEnv === undefined) delete process.env.PI_POSH_GIT_NOTE_PATH;
		else process.env.PI_POSH_GIT_NOTE_PATH = prevEnv;
		if (prevChatEnv === undefined) delete process.env.PI_POSH_GIT_NOTE_CHAT;
		else process.env.PI_POSH_GIT_NOTE_CHAT = prevChatEnv;
		if (prevTriggerEnv === undefined) delete process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN;
		else process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN = prevTriggerEnv;
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it("shows the bubble on turn 1, hides it when unchanged, shows it again on change", async () => {
		const pi = makePi();
		registerNote(pi);

		const beforeAgentStart = pi.handlers.get("before_agent_start")!;

		// Turn 1: nothing sent yet → must display.
		const r1 = (await beforeAgentStart()) as { message: { display: boolean; customType: string } };
		expect(r1.message.display).toBe(true);
		expect(r1.message.customType).toBe("pi-posh-git-note");

		// Turn 2: note body, git, and path all unchanged → hide the bubble, but
		// still attach the note to context (message present).
		const r2 = (await beforeAgentStart()) as { message: { display: boolean; customType: string } };
		expect(r2.message.display).toBe(false);
		expect(r2.message).toBeDefined();
		expect(r2.message.customType).toBe("pi-posh-git-note");

		// Turn 3: note body changed → display again.
		writeNote(notePath, "world");
		const r3 = (await beforeAgentStart()) as { message: { display: boolean } };
		expect(r3.message.display).toBe(true);
	});

	it("hides the bubble when PI_POSH_GIT_NOTE_CHAT=0 but still attaches the note", async () => {
		process.env.PI_POSH_GIT_NOTE_CHAT = "0";
		const pi = makePi();
		registerNote(pi);

		const beforeAgentStart = pi.handlers.get("before_agent_start")!;
		const r1 = (await beforeAgentStart()) as {
			message: { display: boolean; customType: string; content: string };
		};
		expect(r1.message.display).toBe(false);
		expect(r1.message.customType).toBe("pi-posh-git-note");
		expect(r1.message.content).toContain("hello");

		writeNote(notePath, "world");
		const r2 = (await beforeAgentStart()) as { message: { display: boolean; content: string } };
		expect(r2.message.display).toBe(false);
		expect(r2.message.content).toContain("world");
	});

	it("toggles in-chat notes with /note chat on|off", async () => {
		const pi = makePi();
		registerNote(pi);
		const noteCmd = pi.commands.get("note")!;
		const beforeAgentStart = pi.handlers.get("before_agent_start")!;
		const ctx = makeCommandCtx();

		await noteCmd("chat off", ctx);
		const hidden = (await beforeAgentStart()) as { message: { display: boolean; content: string } };
		expect(hidden.message.display).toBe(false);
		expect(hidden.message.content).toContain("hello");

		await noteCmd("chat on", ctx);
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "pi-posh-git-note",
				display: false,
			}),
			expect.anything(),
		);

		const shown = (await beforeAgentStart()) as { message: { display: boolean } };
		expect(shown.message.display).toBe(true);
	});

	it("hides a note queued before /note chat off", async () => {
		const pi = makePi();
		registerNote(pi);
		const noteCmd = pi.commands.get("note")!;
		const beforeAgentStart = pi.handlers.get("before_agent_start")!;

		await noteCmd("set queued-body", makeCommandCtx());
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "pi-posh-git-note",
				display: false,
				content: expect.stringContaining("queued-body"),
			}),
			expect.anything(),
		);

		await noteCmd("chat off", makeCommandCtx());
		const hidden = (await beforeAgentStart()) as {
			message: { display: boolean; content: string };
		};
		expect(hidden.message.display).toBe(false);
		expect(hidden.message.content).toContain("queued-body");
	});

	it("shows a queued note on the next turn when chat stays on", async () => {
		const pi = makePi();
		registerNote(pi);
		const noteCmd = pi.commands.get("note")!;
		const beforeAgentStart = pi.handlers.get("before_agent_start")!;

		await noteCmd("set queued-body", makeCommandCtx());
		const shown = (await beforeAgentStart()) as { message: { display: boolean } };
		expect(shown.message.display).toBe(true);
	});

	it("shows wake-on-change injects immediately when chat is on", async () => {
		process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN = "1";
		const pi = makePi();
		registerNote(pi);
		const sessionStart = pi.handlers.get("session_start")!;
		const sessionShutdown = pi.handlers.get("session_shutdown")!;
		await sessionStart(
			{},
			{ cwd: tmp, hasUI: false, ui: { notify: vi.fn() } },
		);

		try {
			writeNote(notePath, "wake-body");
			await vi.waitFor(() => {
				expect(pi.sendMessage).toHaveBeenCalledWith(
					expect.objectContaining({
						customType: "pi-posh-git-note",
						display: true,
						content: expect.stringContaining("wake-body"),
					}),
					expect.objectContaining({ deliverAs: "steer", triggerTurn: true }),
				);
			});

			const beforeAgentStart = pi.handlers.get("before_agent_start")!;
			const afterWake = (await beforeAgentStart()) as { message: { display: boolean } };
			expect(afterWake.message.display).toBe(false);
		} finally {
			await sessionShutdown();
		}
	});

	it("does not re-show a wake inject after an earlier queued note", async () => {
		process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN = "1";
		const pi = makePi();
		registerNote(pi);
		const sessionStart = pi.handlers.get("session_start")!;
		const sessionShutdown = pi.handlers.get("session_shutdown")!;
		const noteCmd = pi.commands.get("note")!;
		await sessionStart(
			{},
			{ cwd: tmp, hasUI: false, ui: { notify: vi.fn() } },
		);

		try {
			await noteCmd("set queued-body", makeCommandCtx());
			writeNote(notePath, "wake-after-queue");
			await vi.waitFor(() => {
				expect(pi.sendMessage).toHaveBeenCalledWith(
					expect.objectContaining({
						customType: "pi-posh-git-note",
						display: true,
						content: expect.stringContaining("wake-after-queue"),
					}),
					expect.objectContaining({ deliverAs: "steer", triggerTurn: true }),
				);
			});

			const beforeAgentStart = pi.handlers.get("before_agent_start")!;
			const afterWake = (await beforeAgentStart()) as {
				message: { display: boolean; content: string };
			};
			expect(afterWake.message.display).toBe(false);
			expect(afterWake.message.content).toContain("wake-after-queue");
		} finally {
			await sessionShutdown();
		}
	});

	it("hides wake-on-change injects when in-chat notes are off", async () => {
		process.env.PI_POSH_GIT_NOTE_TRIGGER_TURN = "1";
		process.env.PI_POSH_GIT_NOTE_CHAT = "0";
		const pi = makePi();
		registerNote(pi);
		const sessionStart = pi.handlers.get("session_start")!;
		const sessionShutdown = pi.handlers.get("session_shutdown")!;
		await sessionStart(
			{},
			{ cwd: tmp, hasUI: false, ui: { notify: vi.fn() } },
		);

		try {
			writeNote(notePath, "wake-hidden");
			await vi.waitFor(() => {
				expect(pi.sendMessage).toHaveBeenCalledWith(
					expect.objectContaining({
						customType: "pi-posh-git-note",
						display: false,
						content: expect.stringContaining("wake-hidden"),
					}),
					expect.objectContaining({ deliverAs: "steer", triggerTurn: true }),
				);
			});
		} finally {
			await sessionShutdown();
		}
	});

	it("sends hidden injects from /note set when in-chat notes are off", async () => {
		process.env.PI_POSH_GIT_NOTE_CHAT = "0";
		const pi = makePi();
		registerNote(pi);
		const noteCmd = pi.commands.get("note")!;

		await noteCmd("set hidden-body", makeCommandCtx());
		expect(pi.sendMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				customType: "pi-posh-git-note",
				display: false,
				content: expect.stringContaining("hidden-body"),
			}),
			expect.anything(),
		);
	});
});

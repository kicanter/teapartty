// Helpers for end-to-end tests: start the Web PubSub emulator and teaparttyd, and connect users to a session the way
// browsers will. Every process started here is killed when the test process exits.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const DAEMON = `${ROOT}build/teaparttyd`;
const API = `${ROOT}build/teapartty-api`;
const EMULATOR = `${ROOT}webpubsub-emulator/hub.ts`;
const WEB_SERVER = `${ROOT}web/serve.ts`;

// Message types, from src/libteapartty/lib.odin.
export const Type = {
    Input: 1, Resize: 2, Control_Request: 3, Snapshot_Request: 4, User_Left: 6, Upload: 7, Download: 8,
    Output: 100, Snapshot: 101, Control_State: 102, Presence: 103, Reject: 104, Upload_Result: 105, Download_Part: 107,
} as const;

// Environment for the daemon's shell (zsh by default): an empty zsh config, so tests neither depend on anyone's
// dotfiles nor hit zsh's first-run wizard, which runs when there are no startup files at all.
const zdotdir = mkdtempSync(join(tmpdir(), "teapartty-zsh-"));
writeFileSync(join(zdotdir, ".zshrc"), "");
// The tests type POSIX shell commands, so they run bash (every image has it) unless TEST_SHELL names another POSIX
// shell, e.g. TEST_SHELL=zsh.
export const SHELL_ENV = { ZDOTDIR: zdotdir, SESSION_SHELL: process.env.TEST_SHELL ?? "bash" };

const children = new Set<ChildProcess>();
const sockets = new Set<WebSocket>();
// Stop everything this test file started, so the runner can finish.
function cleanup() {
    for (const child of children) child.kill("SIGKILL");
    for (const socket of sockets) socket.terminate();
    rmSync(zdotdir, { recursive: true, force: true });
}
after(cleanup);
process.on("exit", cleanup);

export function track(child: ChildProcess): ChildProcess {
    children.add(child);
    child.on("exit", () => children.delete(child));
    return child;
}

export function exited(child: ChildProcess, timeoutMs = 10000): Promise<number | null> {
    if (child.exitCode !== null) return Promise.resolve(child.exitCode);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`process ${child.pid} still running after ${timeoutMs} ms`)), timeoutMs);
        child.on("exit", code => { clearTimeout(timer); resolve(code); });
    });
}

let nextPort = 19000 + Math.floor(Math.random() * 500) * 2;
export function freePort(): number {
    return nextPort++;
}

// With an event handler URL (the API's events endpoint), the emulator posts connected and disconnected events there
// like Web PubSub does, instead of sending user-left itself.
export async function startEmulator(port: number, eventHandlerURL?: string): Promise<ChildProcess> {
    const emulator = track(spawn(process.execPath, [EMULATOR], {
        env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), ...(eventHandlerURL ? { EVENT_HANDLER_URL: eventHandlerURL } : {}) },
        stdio: ["ignore", "pipe", "inherit"],
    }));
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("emulator didn't start")), 5000);
        emulator.stdout!.on("data", chunk => {
            if (String(chunk).includes("listening")) { clearTimeout(timer); resolve(); }
        });
    });
    emulator.stdout!.resume();
    return emulator;
}

export function daemonUrl(port: number, session: string): string {
    const query = new URLSearchParams([
        ["user", `sh:${session}`],
        ["role", `webpubsub.joinLeaveGroup.s:${session}:in`],
        ["role", `webpubsub.sendToGroup.s:${session}:out`],
    ]);
    return `ws://127.0.0.1:${port}/client/hubs/teapartty?${query}`;
}

export type Daemon = { process: ChildProcess; log: () => string };

// Starts teaparttyd for a session and waits until it has joined its group.
export async function startDaemon(port: number, session: string, host: string, env: Record<string, string> = {}, cwd?: string): Promise<Daemon> {
    const child = track(spawn(DAEMON, [], {
        cwd,
        env: { ...process.env, ...SHELL_ENV, WEBPUBSUB_URL: daemonUrl(port, session), SESSION_ID: session, HOST_USER_ID: host, ...env },
        stdio: ["ignore", "pipe", "pipe"],
    }));
    let log = "";
    child.stdout!.on("data", chunk => { log += chunk; });
    child.stderr!.on("data", chunk => { log += chunk; });
    await until(() => log.includes("shell pid"), 10000, () => `daemon didn't start:\n${log}`);
    return { process: child, log: () => log };
}

// The full local stack the page uses: emulator, control plane in local mode (it starts a daemon per session, with
// the tests' shell settings), and the page server in front of it.
// apiURL is the control plane itself, which trusts the x-ms-client-principal header (the page server sets it), so
// tests can act as any user, e.g. an admin.
export type Stack = { webURL: string; emulatorURL: string; apiURL: string; apiLog: () => string };

export async function startStack(): Promise<Stack> {
    const emulatorPort = freePort();
    const apiPort = freePort();
    const webPort = freePort();
    await startEmulator(emulatorPort, `http://127.0.0.1:${apiPort}/api/v1/events/{event}`);

    const api = track(spawn(API, [], {
        env: {
            ...process.env, ...SHELL_ENV, TEAPARTTY_MODE: "local", API_PORT: String(apiPort),
            EMULATOR_URL: `http://127.0.0.1:${emulatorPort}`, DAEMON,
        },
        stdio: ["ignore", "pipe", "pipe"],
    }));
    let apiLog = "";
    api.stdout!.on("data", chunk => { apiLog += chunk; });
    api.stderr!.on("data", chunk => { apiLog += chunk; });
    await until(() => apiLog.includes("listening"), 10000, () => `API didn't start:\n${apiLog}`);

    const web = track(spawn(process.execPath, [WEB_SERVER], {
        env: { ...process.env, HOST: "127.0.0.1", WEB_PORT: String(webPort), API_URL: `http://127.0.0.1:${apiPort}` },
        stdio: ["ignore", "pipe", "inherit"],
    }));
    let webLog = "";
    web.stdout!.on("data", chunk => { webLog += chunk; });
    await until(() => webLog.includes("serving"), 5000, () => "web server didn't start");
    return { webURL: `http://127.0.0.1:${webPort}`, emulatorURL: `http://127.0.0.1:${emulatorPort}`, apiURL: `http://127.0.0.1:${apiPort}`, apiLog: () => apiLog };
}

export async function until(condition: () => boolean, timeoutMs: number, describe: () => string) {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline) throw new Error(describe());
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

export type User = Awaited<ReturnType<typeof connectUser>>;

// A user connected to a session with the roles Functions will grant: receive `out`, send to `in`.
export async function connectUser(port: number, session: string, userId: string) {
    const IN = `s:${session}:in`;
    const OUT = `s:${session}:out`;
    const query = new URLSearchParams([
        ["user", userId],
        ["role", `webpubsub.joinLeaveGroup.${OUT}`],
        ["role", `webpubsub.sendToGroup.${IN}`],
    ]);
    const socket = new WebSocket(`ws://127.0.0.1:${port}/client/hubs/teapartty?${query}`, "json.webpubsub.azure.v1");
    sockets.add(socket);
    const messages: any[] = []; // protocol messages from `out`, in order
    let output = "";            // all Output bytes, decoded
    let ackId = 0;
    const acks = new Map<number, (frame: any) => void>();

    socket.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        if (frame.type === "ack") acks.get(frame.ackId)?.(frame);
        if (frame.type !== "message") return;
        messages.push(frame.data);
        if (frame.data?.type === Type.Output) output += Buffer.from(frame.data.base64, "base64").toString("latin1");
    });
    await new Promise<void>((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });

    const request = (frame: object) => new Promise<any>(resolve => {
        const id = ++ackId;
        acks.set(id, resolve);
        socket.send(JSON.stringify({ ...frame, ackId: id }));
    });
    const joined = await request({ type: "joinGroup", group: OUT });
    if (!joined.success) throw new Error(`${userId} couldn't join ${OUT}`);

    let inputSeq = 0;
    return {
        userId,
        socket,
        messages,
        output: () => output,
        // Sends a protocol message to the daemon.
        send: (data: object) => request({ type: "sendToGroup", group: IN, dataType: "json", data: { version: 1, ...data } }),
        // Types bytes into the terminal with the given epoch.
        type: (text: string, epoch: number) =>
            request({
                type: "sendToGroup", group: IN, dataType: "json",
                data: { version: 1, type: Type.Input, epoch, seq: ++inputSeq, base64: Buffer.from(text).toString("base64") },
            }),
        lastSeq: () => inputSeq,
        waitForOutput: (text: string, timeoutMs = 5000) =>
            until(() => output.includes(text), timeoutMs, () => `${userId} never saw ${JSON.stringify(text)} in:\n${JSON.stringify(output.slice(-500))}`),
        waitForMessage: async (match: (message: any) => boolean, timeoutMs = 5000) => {
            let found: any;
            await until(() => (found = messages.find(match)) !== undefined, timeoutMs,
                () => `${userId} got no matching message; got types ${messages.map(m => m?.type).join(",")}`);
            return found;
        },
        close: () => new Promise<void>(resolve => { socket.once("close", () => resolve()); socket.close(); }),
    };
}

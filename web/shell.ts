// The web page side of the teapartty client. It owns the WebSocket to Web PubSub and the DOM while teapartty.wasm owns
// the session protocol and the terminal.
//
// Page parameters: ?session=<id>&user=<id>&host=<host-user-id>&pubsub=<ws://host:port>

export {}; // a module, so its names stay out of the global scope

type Exports = {
    memory: WebAssembly.Memory;
    _start(): void;
    client_buffer(length: number): number;
    client_init(length: number, isHost: number): void;
    client_message(length: number): void;
    client_input(length: number): void;
    client_resize(cols: number, rows: number): void;
    client_control(op: number, length: number): void;
    client_render(): void;
};

// From libteapartty
const Control_Op = { Give: 1, Reclaim: 2 } as const;
const CONTROL_REASONS: Record<number, string> = { 1: "", 2: "given", 3: "reclaimed", 4: "controller left" };
const REJECT_REASONS: Record<number, string> = {
    1: "you don't have control",
    2: "control changed before your input arrived",
};

const params = new URLSearchParams(location.search);
const session = params.get("session") ?? "demo";
const user = params.get("user") ?? `guest-${Math.random().toString(36).slice(2, 8)}`;
const host = params.get("host") ?? "kieran";
const pubsub = params.get("pubsub") ?? `ws://${location.hostname}:8080`;
const isHost = user === host;
const IN = `s:${session}:in`;
const OUT = `s:${session}:out`;

const screen = document.getElementById("screen")!;
const terminal = document.getElementById("terminal")!;
const cursor = document.getElementById("cursor")!;
const status = document.getElementById("status")!;
const notice = document.getElementById("notice")!;
const hostControls = document.getElementById("host-controls")!;
const giveUser = document.getElementById("give-user") as HTMLInputElement;

const encoder = new TextEncoder();
const decoder = new TextDecoder();
let wasm: Exports;

function memory(): Uint8Array {
    return new Uint8Array(wasm.memory.buffer);
}

function readString(pointer: number, length: number): string {
    return decoder.decode(memory().subarray(pointer, pointer + length));
}

// Copies bytes into the wasm's buffer and returns their length, for the export that reads them.
function pass(bytes: Uint8Array): number {
    const pointer = wasm.client_buffer(bytes.length);
    memory().set(bytes, pointer);
    return bytes.length;
}

// Odin's console logger writes whole lines through odin_env.write.
function consoleWriter(log: (line: string) => void) {
    let pending = "";
    return (text: string) => {
        pending += text;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) log(line);
    };
}
const stdout = consoleWriter(line => console.log(line));
const stderr = consoleWriter(line => console.error(line));

// --- Web PubSub ---

const query = new URLSearchParams([
    ["user", user],
    ["role", `webpubsub.joinLeaveGroup.${OUT}`],
    ["role", `webpubsub.sendToGroup.${IN}`],
]);
let socket: WebSocket; // connected once the wasm is ready to handle messages
let nextAckId = 1;

function sendToGroup(json: string) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(`{"type":"sendToGroup","group":${JSON.stringify(IN)},"dataType":"json","data":${json}}`);
}

// --- the wasm's imports ---

const imports = {
    odin_env: {
        write: (fd: number, pointer: number, length: number) => (fd === 2 ? stderr : stdout)(readString(pointer, length)),
        time_now: () => BigInt(Date.now()),
        rand_bytes: (pointer: number, length: number) => crypto.getRandomValues(memory().subarray(pointer, pointer + length)),
    },
    teapartty: {
        shell_send: (pointer: number, length: number) => sendToGroup(readString(pointer, length)),
        shell_render: (pointer: number, length: number, cursorRow: number, cursorCol: number, cursorVisible: number) => {
            const follow = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 2;
            terminal.innerHTML = readString(pointer, length);
            const cell = cellSize();
            cursor.style.top = `${cursorRow * cell.height}px`;
            cursor.style.left = `${cursorCol * cell.width}px`;
            cursor.hidden = !cursorVisible;
            if (follow) screen.scrollTop = screen.scrollHeight;
        },
        shell_control: (pointer: number, length: number, epoch: number, reason: number) => {
            const controller = readString(pointer, length);
            const who = controller === user ? "You have" : `${controller} has`;
            const why = CONTROL_REASONS[reason] ? ` (${CONTROL_REASONS[reason]})` : "";
            status.textContent = `${who} control${why}. You are ${user}${isHost ? ", the host" : ""}.`;
            status.dataset.epoch = String(epoch);
            status.dataset.controller = controller;
        },
        shell_rejected: (_seq: number, reason: number) => {
            showNotice(`Input not sent: ${REJECT_REASONS[reason] ?? "rejected"}.`);
        },
    },
};

let noticeTimer: number | undefined;
function showNotice(text: string) {
    notice.textContent = text;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; }, 3000);
}

// --- sizing ---

// One character cell of the terminal font, measured from a probe.
function cellSize(): { width: number; height: number } {
    const probe = document.getElementById("probe")!;
    const box = probe.getBoundingClientRect();
    return { width: box.width / probe.textContent!.length, height: box.height };
}

// The host's window decides the PTY size. Everyone else scrolls.
function sendSize() {
    if (!isHost) return;
    const cell = cellSize();
    wasm.client_resize(Math.floor(screen.clientWidth / cell.width), Math.floor(screen.clientHeight / cell.height));
}

// --- keyboard ---

const NAMED_KEYS: Record<string, string> = {
    Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b",
    ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
    Home: "\x1b[H", End: "\x1b[F", Insert: "\x1b[2~", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
    F1: "\x1bOP", F2: "\x1bOQ", F3: "\x1bOR", F4: "\x1bOS", F5: "\x1b[15~", F6: "\x1b[17~", F7: "\x1b[18~",
    F8: "\x1b[19~", F9: "\x1b[20~", F10: "\x1b[21~", F11: "\x1b[23~", F12: "\x1b[24~",
};

// The bytes a key press sends to the terminal, or null to leave it to the browser.
function keyBytes(event: KeyboardEvent): string | null {
    if (event.isComposing || event.metaKey) return null;
    const { key } = event;
    if (event.ctrlKey && !event.altKey && key.length === 1) {
        const code = key.toLowerCase().charCodeAt(0);
        if (code >= 97 && code <= 122) return String.fromCharCode(code - 96); // Ctrl-A .. Ctrl-Z
        const symbols: Record<string, string> = { " ": "\x00", "@": "\x00", "[": "\x1b", "\\": "\x1c", "]": "\x1d", "^": "\x1e", "_": "\x1f", "/": "\x1f" };
        return symbols[key] ?? null;
    }
    if (key === "Tab" && event.shiftKey) return "\x1b[Z";
    const named = NAMED_KEYS[key];
    if (named !== undefined) return (event.altKey ? "\x1b" : "") + named;
    if (key.length === 1 || [...key].length === 1) return (event.altKey ? "\x1b" : "") + key;
    return null;
}

function sendInput(text: string) {
    if (text.length > 0) wasm.client_input(pass(encoder.encode(text)));
}

screen.addEventListener("keydown", event => {
    const bytes = keyBytes(event);
    if (bytes === null) return;
    event.preventDefault();
    sendInput(bytes);
});
screen.addEventListener("paste", event => {
    event.preventDefault();
    sendInput((event.clipboardData?.getData("text") ?? "").replace(/\r?\n/g, "\r"));
});

// --- host controls ---

if (isHost) {
    hostControls.hidden = false;
    document.getElementById("give")!.addEventListener("click", () => {
        if (giveUser.value) wasm.client_control(Control_Op.Give, pass(encoder.encode(giveUser.value.trim())));
    });
    document.getElementById("reclaim")!.addEventListener("click", () => wasm.client_control(Control_Op.Reclaim, 0));
}

// --- start ---

const { instance } = await WebAssembly.instantiateStreaming(fetch("teapartty.wasm"), imports);
wasm = instance.exports as unknown as Exports;
wasm._start();

socket = new WebSocket(`${pubsub}/client/hubs/teapartty?${query}`, "json.webpubsub.azure.v1");
socket.addEventListener("open", () => {
    status.textContent = `Joining ${session}...`;
    socket.send(JSON.stringify({ type: "joinGroup", group: OUT, ackId: nextAckId++ }));
});
socket.addEventListener("message", event => {
    const frame = JSON.parse(event.data);
    if (frame.type === "ack" && frame.ackId === 1) {
        if (!frame.success) {
            status.textContent = `Couldn't join ${session}: ${frame.error?.message ?? "unknown error"}`;
            return;
        }
        wasm.client_init(pass(encoder.encode(user)), isHost ? 1 : 0);
        sendSize();
        screen.focus();
        return;
    }
    if (frame.type === "message" && frame.from === "group" && frame.group === OUT) {
        wasm.client_message(pass(encoder.encode(JSON.stringify(frame.data))));
    }
});
socket.addEventListener("close", () => {
    status.textContent = "Disconnected.";
    document.body.classList.add("disconnected");
});

let resizeTimer: number | undefined;
window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendSize, 100);
});

function frame() {
    wasm.client_render();
    requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

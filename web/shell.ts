// The web page side of the teapartty client. It owns sign-in, the API calls, the WebSocket to Web PubSub, and the DOM,
// while teapartty.wasm owns the session protocol and the terminal.
//
// Pages: / signs in (Static Web Apps' built-in sign-in) and creates sessions, /s/<id> joins one. Joining returns the
// Web PubSub connection URL and this user's session-scoped id, which is who the daemon sees.

import { Renderer } from "./renderer.js";

type Exports = {
    memory: WebAssembly.Memory;
    _start(): void;
    client_buffer(length: number): number;
    client_init(length: number, isHost: number): void;
    client_message(length: number): void;
    client_input(length: number): void;
    client_key(key: number, mods: number, length: number, unshifted: number, action: number): number;
    client_resize(cols: number, rows: number): void;
    client_control(op: number, length: number): void;
    client_retry(): void;
    client_resync(): void;
    client_render(): void;
    client_use_cells(enabled: number): void;
    client_scroll(rows: number): void;
    client_redraw(): void;
};

type Member = { userId: string; name: string; online: boolean; handRaised: boolean };
type Invite = { provider: string; name: string };
type SessionView = {
    id: string; title: string; status: string; hostUserId: string; you: string; members: Member[];
    hostAwayEndsAt?: string;
    linkSharing?: boolean; invited?: Invite[]; // only for the host
};

// Sign-in providers by Static Web Apps' id, matching signInProviders in api/access.go.
const PROVIDERS: Record<string, string> = { aad: "Microsoft", github: "GitHub" };

// A user's sign-in provider, from their session-scoped id (<session>/<provider>/<id>).
const providerOf = (userId: string) => userId.split("/")[1] ?? "";

// A small label saying which sign-in a name belongs to.
function providerBadge(provider: string): HTMLElement {
    const badge = document.createElement("span");
    badge.className = "provider";
    badge.dataset.provider = provider;
    badge.textContent = PROVIDERS[provider] ?? provider;
    return badge;
}

// From libteapartty
const Control_Op = { Give: 1, Reclaim: 2 } as const;
const CONTROL_REASONS: Record<number, string> = { 1: "", 2: "given", 3: "reclaimed", 4: "controller left" };
// Session_End_Reason, as the page says it.
const SESSION_END_REASONS: Record<number, string> = {
    1: "The host ended the session.",
    2: "The session ended: its shell exited.",
    3: "The session ended: it reached the 4 hour limit.",
    4: "The session ended: the host was away too long.",
    5: "The session couldn't start. Try a new one.",
    7: "The session ended: teapartty is paused for now (this month's budget was reached).",
};
const REJECT_REASONS: Record<number, string> = {
    1: "you don't have control",
    2: "control changed before your input arrived",
};

const element = (id: string) => document.getElementById(id)!;

// Set once the session is joined.
let sessionID = "";
let user = "";   // our session-scoped user id
let isHost = false;
let names = new Map<string, string>(); // session-scoped user id -> display name
let IN = "";
let OUT = "";

function nameOf(userId: string): string {
    return names.get(userId) ?? userId.split("/").pop() ?? userId;
}

const screen = document.getElementById("screen")!;
const terminal = document.getElementById("terminal")!;
const cursor = document.getElementById("cursor")!;
const canvas = document.getElementById("canvas") as HTMLCanvasElement;
// Draws the terminal when the browser has WebGL2 (and ?renderer=html didn't ask for the HTML instead). Without it,
// the page shows the formatter's HTML.
let renderer: Renderer | null = null;
const status = document.getElementById("status")!;
const notice = document.getElementById("notice")!;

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
        shell_render: (pointer: number, length: number, cursorRow: number, cursorCol: number, cursorOffset: number,
            cursorVisible: number, cols: number, rows: number, scrollbackRows: number) => {
            markStarted();
            const follow = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 2;
            terminal.innerHTML = readString(pointer, length);
            // The HTML has the whole history, which the page scrolls.
            gridSize = { cols, rows, scrollbackRows, above: scrollbackRows, shown: scrollbackRows + rows };
            checkSize(cols, rows);
            fitToWindow();
            const cell = cellSize();
            cursor.style.top = `${cursorRow * cell.height}px`;
            cursor.style.left = `${cursorLeft(cursorRow, cursorOffset) ?? cursorCol * cell.width}px`;
            cursor.hidden = !cursorVisible;
            placePointers();
            if (follow) screen.scrollTop = screen.scrollHeight;
        },
        // The cells renderer's frame: begin, the rows that changed, end (see src/client/cells.odin).
        shell_draw_begin: (cols: number, rows: number, full: number) => renderer?.begin(cols, rows, !!full),
        shell_draw_row: (row: number, cellsPointer: number, count: number, textPointer: number, textLength: number) => {
            const buffer = wasm.memory.buffer;
            renderer?.row(row, new Uint32Array(buffer, cellsPointer, count * 4), new Uint8Array(buffer, textPointer, textLength));
        },
        shell_draw_end: (cursorCol: number, cursorRow: number, cursorShown: number, cursorStyle: number,
            scrolledUp: number, scrollbackRows: number) => {
            if (!renderer) return;
            markStarted();
            renderer.end(
                { col: cursorCol, row: cursorRow, shown: !!cursorShown, style: cursorStyle, color: colorOf(currentController) },
                document.activeElement === screen);
            // Only the viewport is drawn, `scrolledUp` rows above the bottom: each viewer scrolls with the wheel.
            const { cols, rows } = renderer.size;
            gridSize = { cols, rows, scrollbackRows, above: scrolledUp, shown: rows };
            checkSize(cols, rows);
            viewportTop = scrollbackRows - scrolledUp;
            restoreSelection();
            fitToWindow();
            placePointers();
        },
        shell_control: (pointer: number, length: number, epoch: number, reason: number) => {
            const controller = readString(pointer, length);
            currentController = controller;
            cursor.style.background = colorOf(controller); // the text cursor is the controller's
            if (renderer) wasm.client_redraw();
            // Given control: the raised hand has been answered.
            if (controller === user && myHandRaised()) setHand(false);
            const who = controller === user ? "You have" : `${nameOf(controller)} has`;
            const why = CONTROL_REASONS[reason] ? ` (${CONTROL_REASONS[reason]})` : "";
            status.textContent = `${who} control${why}`;
            status.title = isHost ? "You're the host: you decide who types." : "The host decides who types. Raise your hand to ask.";
            status.classList.toggle("mine", controller === user);
            status.style.setProperty("--dot", colorOf(controller));
            if (currentView) renderAvatars(currentView.members);
            if (currentView && isHost) renderMemberList(currentView.members);
            checkPointerSharing();
            status.dataset.epoch = String(epoch);
            status.dataset.controller = controller;
        },
        shell_rejected: (_seq: number, reason: number) => {
            showNotice(`Input not sent: ${REJECT_REASONS[reason] ?? "rejected"}.`);
        },
    },
};

// Where the HTML renderer's cursor goes across: at the character `offset` UTF-16 units into line `row` of the text, so
// it stays on its character when wide ones (CJK, emoji) in the font aren't exactly two cells. Past the end of the
// line's text (trailing blanks are trimmed), a cell per unit beyond it. Null if the line isn't there.
function cursorLeft(row: number, offset: number): number | null {
    // The formatter's HTML starts with a <style> (its palette), which isn't on screen.
    const walker = document.createTreeWalker(terminal, NodeFilter.SHOW_TEXT, {
        acceptNode: node => node.parentElement?.closest("style") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    let line = 0; // the line the walk is on
    let left = offset; // units still to go along line `row`
    let found: { node: Text; index: number } | null = null; // where the cursor's character starts
    let lineEnd: { node: Text; index: number } | null = null; // the end of line `row`'s text so far
    let node: Text | null;
    walk: while ((node = walker.nextNode() as Text | null)) {
        let index = 0;
        while (line < row) {
            const newline = node.data.indexOf("\n", index);
            if (newline < 0) continue walk;
            line++;
            index = newline + 1;
        }
        const newline = node.data.indexOf("\n", index);
        const end = newline < 0 ? node.data.length : newline;
        if (left <= end - index) {
            found = { node, index: index + left };
            left = 0;
            break;
        }
        left -= end - index;
        lineEnd = { node, index: end };
        if (newline >= 0) break;
    }
    if (line < row) return null;
    const at = found ?? lineEnd;
    let x = 0;
    if (at) {
        const range = document.createRange();
        range.setStart(at.node, at.index);
        range.collapse(true);
        const box = range.getClientRects()[0] ?? range.getBoundingClientRect();
        x = (box.left - element("grid").getBoundingClientRect().left) / zoom;
    }
    return x + left * cellSize().width;
}

let noticeTimer: number | undefined;
function showNotice(text: string) {
    notice.textContent = text;
    notice.hidden = false;
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.hidden = true; }, 4500);
}

// --- sizing ---

// One character cell of the terminal font, measured from a probe.
function cellSize(): { width: number; height: number } {
    if (renderer) return renderer.cell;
    const probe = document.getElementById("probe")!;
    const box = probe.getBoundingClientRect();
    return { width: box.width / probe.textContent!.length, height: box.height };
}

// The terminal's size in cells, from the last render. #grid shows `shown` rows, starting `above` rows above the top
// of the screen.
let gridSize = { cols: 0, rows: 0, scrollbackRows: 0, above: 0, shown: 0 };
let zoom = 1;

// The host's window sets the terminal's size. Everyone else sees it zoomed out to fit their window's width if it's
// wider, never zoomed in.
function fitToWindow() {
    const cell = cellSize();
    const width = gridSize.cols * cell.width;
    zoom = isHost || width === 0 ? 1 : Math.min(1, (screenContent().width - 2) / width);
    const grid = element("grid");
    grid.style.zoom = String(zoom);
    // The whole terminal, not just the lines printed so far, so pointers work over its empty part too.
    grid.style.minWidth = `${width}px`;
    grid.style.minHeight = `${gridSize.shown * cell.height}px`;
}

// --- selection ---

// With the WebGL renderer, the text layer only has the rows on screen, one line element a row, and scrolling (the
// wheel, or new output) changes the text in them. A selection made on them would stay where it is on screen as the
// text moves under it. So the page keeps the selection by where it is in the history (the row, counted from the top
// of the history, and the character in that row) and puts it back after every draw, moved with its text. A part
// scrolled out of view isn't selected, since it isn't in the page, and comes back when it does.
type TextPoint = { row: number; offset: number };
let selected: { anchor: TextPoint; focus: TextPoint } | null = null;
// The selection the page last put back, to tell it from one the user made.
let restored: { anchorNode: Node | null; anchorOffset: number; focusNode: Node | null; focusOffset: number } | null = null;
let viewportTop = 0; // the history row at the top of the screen

const textLines = () => [...element("terminal").children] as HTMLElement[];

// Where a DOM position in the text layer is in the history.
function textPoint(node: Node, offset: number): TextPoint | null {
    const lines = textLines();
    if (node === element("terminal")) return { row: viewportTop + Math.min(offset, lines.length), offset: 0 };
    const line = lines.find(candidate => candidate.contains(node));
    if (!line) return null;
    const range = document.createRange();
    range.setStart(line, 0);
    range.setEnd(node, offset);
    return { row: viewportTop + lines.indexOf(line), offset: range.toString().length };
}

// The DOM position for a point in the history, kept to the screen: above it is the start of the top row, below it
// the end of the bottom one.
function domPoint(point: TextPoint, lines: HTMLElement[]): [Node, number] {
    const index = point.row - viewportTop;
    if (index < 0) return [lines[0], 0];
    if (index >= lines.length) return [lines[lines.length - 1], lines[lines.length - 1].childNodes.length];
    const walker = document.createTreeWalker(lines[index], NodeFilter.SHOW_TEXT);
    let remaining = point.offset;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const length = (node as Text).length;
        if (remaining <= length) return [node, remaining];
        remaining -= length;
    }
    return [lines[index], lines[index].childNodes.length];
}

// Selections the user makes (dragging, double or triple clicking) count, the page's own restoring doesn't, whatever
// order their selectionchange events come in.
let mouseHeld = false;
let userSelectingUntil = 0;
const userSelecting = () => mouseHeld || performance.now() < userSelectingUntil;
screen.addEventListener("pointerdown", () => { mouseHeld = true; });
document.addEventListener("pointerup", () => {
    if (mouseHeld) userSelectingUntil = performance.now() + 300;
    mouseHeld = false;
});

const sameAsRestored = (selection: Selection) => restored !== null && selection.anchorNode === restored.anchorNode &&
    selection.anchorOffset === restored.anchorOffset && selection.focusNode === restored.focusNode &&
    selection.focusOffset === restored.focusOffset;

document.addEventListener("selectionchange", () => {
    if (!renderer) return;
    const selection = getSelection();
    if (!selection || sameAsRestored(selection) || !userSelecting()) return;
    restored = null;
    if (selection.isCollapsed || !selection.anchorNode || !selection.focusNode ||
        !element("terminal").contains(selection.anchorNode) || !element("terminal").contains(selection.focusNode)) {
        selected = null;
        return;
    }
    const anchor = textPoint(selection.anchorNode, selection.anchorOffset);
    const focus = textPoint(selection.focusNode, selection.focusOffset);
    selected = anchor && focus ? { anchor, focus } : null;
});

// After a draw: the selection, where its text is now.
function restoreSelection() {
    const selection = getSelection();
    const lines = textLines();
    if (!selected || !selection || lines.length === 0) return;
    const first = Math.min(selected.anchor.row, selected.focus.row), last = Math.max(selected.anchor.row, selected.focus.row);
    if (last < viewportTop || first >= viewportTop + lines.length) {
        // All of it is out of view.
        if (selection.rangeCount > 0) selection.removeAllRanges();
        restored = { anchorNode: null, anchorOffset: 0, focusNode: null, focusOffset: 0 };
        return;
    }
    const [anchorNode, anchorOffset] = domPoint(selected.anchor, lines);
    const [focusNode, focusOffset] = domPoint(selected.focus, lines);
    restored = { anchorNode, anchorOffset, focusNode, focusOffset };
    if (sameAsRestored(selection)) return;
    selection.setBaseAndExtent(anchorNode, anchorOffset, focusNode, focusOffset);
}

// --- pointers ---

// Everyone's mouse over the terminal, in their color. Positions are in cells (fractional), with rows counted from
// the top of the screen rather than the history, so they mean the same place in every window. They go through the
// session's pointers group, which every member both joins and sends to (the daemon isn't involved).
const POINTER_COLORS = ["#e06c75", "#61afef", "#98c379", "#e5c07b", "#c678dd", "#56b6c2", "#d19a66", "#be5046"];
let POINTERS = "";

function colorOf(userId: string): string {
    let hash = 0;
    for (const character of userId) hash = (hash * 31 + character.charCodeAt(0)) >>> 0;
    return POINTER_COLORS[hash % POINTER_COLORS.length];
}

// Pointer messages, from the pointers group: where the pointer is (x, y, in cells), and optionally the path it took
// since the last message (`path`: x, y, ms after the first point, repeated).
type PointerMessage = { x?: number; y?: number; gone?: boolean; path?: number[] };
type PathPoint = { x: number; y: number; at: number }; // `at` in performance.now() time

// Each pointer is drawn where it is (x, y), easing toward where it should be along the path it's replaying.
type Pointer = {
    x: number; y: number; // drawn here
    speedX: number; speedY: number; // the spring's velocity, cells a second
    path: PathPoint[]; // still to replay
    target: { x: number; y: number }; // the last position received
    element: HTMLElement;
    seen: number;
};
const pointers = new Map<string, Pointer>(); // by session-scoped user id

// The spring that eases a drawn pointer toward where it should be (critically damped: no wobble).
const SPRING_RATE = 28;

function placePointers() {
    const cell = cellSize();
    for (const pointer of pointers.values()) {
        pointer.element.style.left = `${pointer.x * cell.width}px`;
        pointer.element.style.top = `${(gridSize.above + pointer.y) * cell.height}px`;
        // Scrolled out of this viewer's view.
        pointer.element.hidden = gridSize.above + pointer.y < 0 || gridSize.above + pointer.y > gridSize.shown;
    }
}

const clampX = (x: number) => Math.max(0, Math.min(x, gridSize.cols));
const clampY = (y: number) => Math.max(-gridSize.scrollbackRows, Math.min(y, gridSize.rows));

function showPointer(userId: string, message: PointerMessage) {
    let pointer = pointers.get(userId);
    if (message.gone || typeof message.x !== "number" || typeof message.y !== "number") {
        pointer?.element.remove();
        pointers.delete(userId);
        return;
    }
    const now = performance.now();
    const x = clampX(message.x), y = clampY(message.y);
    if (!pointer) {
        const element = document.createElement("div");
        element.className = "pointer";
        const arrow = document.createElement("div");
        arrow.className = "arrow";
        arrow.style.background = colorOf(userId);
        const label = document.createElement("div");
        label.className = "label";
        label.style.background = colorOf(userId);
        label.textContent = nameOf(userId);
        element.append(arrow, label);
        document.getElementById("pointers")!.append(element);
        // A new pointer appears where it is, without gliding in from a corner.
        pointer = { x, y, speedX: 0, speedY: 0, path: [], target: { x, y }, element, seen: 0 };
        pointers.set(userId, pointer);
    }
    // Replay the path over the time it took, starting now (so it trails its owner by about one message interval).
    const path: PathPoint[] = [];
    const flat = Array.isArray(message.path) ? message.path : [];
    for (let i = 0; i + 2 < flat.length && path.length < 32; i += 3) {
        const [px, py, at] = [flat[i], flat[i + 1], flat[i + 2]];
        if ([px, py, at].every(value => typeof value === "number" && Number.isFinite(value))) {
            path.push({ x: clampX(px), y: clampY(py), at: now + Math.max(0, Math.min(at, 1000)) });
        }
    }
    const last = path.at(-1);
    path.push({ x, y, at: last ? last.at + 30 : now });
    pointer.path = path;
    pointer.target = { x, y };
    pointer.seen = Date.now();
    animatePointers();
}

// Where a pointer should be drawn at `now`.
function pointerGoal(pointer: Pointer, now: number): { x: number; y: number } {
    const path = pointer.path;
    while (path.length > 1 && path[1].at <= now) path.shift();
    if (path.length === 0) return pointer.target;
    if (path.length === 1 || now <= path[0].at) return path[0];
    const [from, to] = path;
    const progress = (now - from.at) / Math.max(1, to.at - from.at);
    return { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress };
}

// Moves every pointer a frame's worth along its spring, while any of them is still on its way.
let pointerFrame: number | undefined;
let pointerFrameAt = 0;

function animatePointers() {
    if (pointerFrame !== undefined) return;
    pointerFrameAt = performance.now();
    const step = (now: number) => {
        const elapsed = Math.min((now - pointerFrameAt) / 1000, 0.05);
        pointerFrameAt = now;
        let moving = false;
        for (const pointer of pointers.values()) {
            const goal = pointerGoal(pointer, now);
            // A critically damped spring toward the goal, per axis.
            for (const axis of ["x", "y"] as const) {
                const speed = axis === "x" ? "speedX" : "speedY";
                const offset = pointer[axis] - goal[axis];
                const acceleration = -SPRING_RATE * SPRING_RATE * offset - 2 * SPRING_RATE * pointer[speed];
                pointer[speed] += acceleration * elapsed;
                pointer[axis] += pointer[speed] * elapsed;
            }
            const settled = Math.abs(pointer.x - goal.x) < 0.01 && Math.abs(pointer.y - goal.y) < 0.01 &&
                Math.abs(pointer.speedX) < 0.05 && Math.abs(pointer.speedY) < 0.05 && pointer.path.length <= 1;
            if (settled) {
                pointer.x = goal.x;
                pointer.y = goal.y;
                pointer.speedX = pointer.speedY = 0;
            } else {
                moving = true;
            }
        }
        placePointers();
        pointerFrame = moving ? requestAnimationFrame(step) : undefined;
    };
    pointerFrame = requestAnimationFrame(step);
}

// Pointers that stopped moving for a while (their owner left without saying so).
setInterval(() => {
    for (const [userId, pointer] of pointers) {
        if (Date.now() - pointer.seen > 10000) showPointer(userId, { gone: true });
    }
}, 2000);

// Pointer moves are the session's busiest traffic (each one goes to everyone else), so they're sent sparingly: only
// after moving about a cell's distance, at most 4 a second, plus one last exact position once the pointer comes to
// rest. Positions are never rounded to cells. Each message carries the path since the last one (sampled about every
// 30 ms, still well within one billed 2 KB message), so receivers can replay it.
const POINTER_INTERVAL_MS = 250;
const POINTER_SETTLE_MS = 150;
const POINTER_MIN_CELLS = 1;
const POINTER_SAMPLE_MS = 30;
// In a session with more people online than this, only the host's and the controller's pointers are shared: with
// everyone's, traffic grows with the square of the group, and the screen fills with pointers.
const POINTERS_EVERYONE_MAX = 6;

// Whether this user's pointer is shared right now.
function sharesPointer(): boolean {
    const online = currentView?.members.filter(member => member.online).length ?? 0;
    return online <= POINTERS_EVERYONE_MAX || isHost || currentController === user;
}

// After presence or control changes: stop sharing a pointer that shouldn't be any more.
function checkPointerSharing() {
    if (!sharesPointer() && pointerSent) pointerGone();
}

let pointerLatest: { x: number; y: number } | null = null; // where this user's pointer is now
let pointerSent: { x: number; y: number } | null = null; // where the others last heard it was
let pointerSentAt = 0;
let pointerSamples: PathPoint[] = []; // since the last message, `at` in performance.now() time
let pointerIntervalTimer: number | undefined;
let pointerSettleTimer: number | undefined;

function sendPointer(data: object) {
    if (socket?.readyState !== WebSocket.OPEN || !POINTERS) return;
    socket.send(JSON.stringify({ type: "sendToGroup", group: POINTERS, dataType: "json", noEcho: true, data }));
}

const round = (value: number) => Math.round(value * 100) / 100;

// Sends the latest position (with the path to it), unless the others already have it.
function flushPointer() {
    if (!sharesPointer()) return;
    const latest = pointerLatest;
    if (!latest || (pointerSent && latest.x === pointerSent.x && latest.y === pointerSent.y)) return;
    const samples = pointerSamples.slice(0, -1); // the last sample is `latest` itself
    const first = samples[0]?.at ?? 0;
    const path = samples.flatMap(sample => [round(sample.x), round(sample.y), Math.round(sample.at - first)]);
    sendPointer({ x: round(latest.x), y: round(latest.y), ...(path.length ? { path } : {}) });
    pointerSent = latest;
    pointerSentAt = Date.now();
    pointerSamples = pointerSamples.slice(-1);
}

function pointerMoved(x: number, y: number) {
    pointerLatest = { x, y };
    const now = performance.now();
    const previous = pointerSamples.at(-1);
    if (!previous || now - previous.at >= POINTER_SAMPLE_MS) pointerSamples.push({ x, y, at: now });
    else pointerSamples[pointerSamples.length - 1] = { x, y, at: previous.at };
    if (pointerSamples.length > 24) pointerSamples.shift();
    // Once it stops moving, say exactly where it stopped.
    clearTimeout(pointerSettleTimer);
    pointerSettleTimer = setTimeout(flushPointer, POINTER_SETTLE_MS);
    if (pointerSent && Math.hypot(x - pointerSent.x, y - pointerSent.y) < POINTER_MIN_CELLS) return;
    // The first move after a rest goes out at once, the rest at most every POINTER_INTERVAL_MS.
    const wait = POINTER_INTERVAL_MS - (Date.now() - pointerSentAt);
    if (wait <= 0) flushPointer();
    else pointerIntervalTimer ??= setTimeout(() => {
        pointerIntervalTimer = undefined;
        flushPointer();
    }, wait);
}

// The pointer left the terminal: the others stop showing it.
function pointerGone() {
    clearTimeout(pointerSettleTimer);
    clearTimeout(pointerIntervalTimer);
    pointerIntervalTimer = undefined;
    if (pointerSent) sendPointer({ gone: true });
    pointerLatest = pointerSent = null;
    pointerSamples = [];
}

element("grid").addEventListener("mousemove", event => {
    const cell = cellSize();
    const box = element("grid").getBoundingClientRect();
    pointerMoved((event.clientX - box.left) / zoom / cell.width, (event.clientY - box.top) / zoom / cell.height - gridSize.above);
});
element("grid").addEventListener("mouseleave", pointerGone);

// With the WebGL renderer, the wheel scrolls this viewer's history (the HTML scrolls as a page instead).
let wheelRows = 0;
screen.addEventListener("wheel", event => {
    if (!renderer) return;
    event.preventDefault();
    const pixels = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? event.deltaY * cellSize().height
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? event.deltaY * screen.clientHeight : event.deltaY;
    wheelRows += pixels / cellSize().height;
    const rows = Math.trunc(wheelRows);
    if (rows === 0) return;
    wheelRows -= rows;
    wasm.client_scroll(rows);
}, { passive: false });

// The cursor is hollow while the terminal isn't focused.
for (const type of ["focus", "blur"]) screen.addEventListener(type, () => { if (renderer) wasm.client_redraw(); });

// The screen's room for the terminal: inside its padding.
function screenContent(): { width: number; height: number } {
    const style = getComputedStyle(screen);
    return {
        width: screen.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
        height: screen.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom),
    };
}

// The host's window decides the PTY size. Everyone else scrolls.
function wantedSize(): { cols: number; rows: number } {
    const cell = cellSize();
    const { width, height } = screenContent();
    return { cols: Math.floor(width / cell.width), rows: Math.floor(height / cell.height) };
}

// The size last sent, when, and how many times, for checkSize.
let sizeSent = { cols: 0, rows: 0, at: 0, times: 0 };
const SIZE_RESENDS = 5;
const SIZE_RESEND_MS = 1000;

function sendSize() {
    if (!isHost) return;
    const { cols, rows } = wantedSize();
    const again = cols === sizeSent.cols && rows === sizeSent.rows;
    sizeSent = { cols, rows, at: performance.now(), times: again ? sizeSent.times + 1 : 1 };
    wasm.client_resize(cols, rows);
}

// After a draw, and every second, the host's: if the terminal isn't the size their window wants, send it again. The first Resize can
// go out before the daemon is listening (it's still starting), and then the terminal keeps its starting size until the
// window changes. A second apart, and only a few times for one size, since the daemon ignores sizes it doesn't take
// (too small or too big).
function checkSize(cols: number, rows: number) {
    if (!isHost) return;
    const wanted = wantedSize();
    if (wanted.cols === cols && wanted.rows === rows) return;
    const same = wanted.cols === sizeSent.cols && wanted.rows === sizeSent.rows;
    if (same && (sizeSent.times >= SIZE_RESENDS || performance.now() - sizeSent.at < SIZE_RESEND_MS)) return;
    sendSize();
}

// --- keyboard ---

const NAMED_KEYS: Record<string, string> = {
    Enter: "\r", Backspace: "\x7f", Tab: "\t", Escape: "\x1b",
    ArrowUp: "\x1b[A", ArrowDown: "\x1b[B", ArrowRight: "\x1b[C", ArrowLeft: "\x1b[D",
    Home: "\x1b[H", End: "\x1b[F", Insert: "\x1b[2~", Delete: "\x1b[3~", PageUp: "\x1b[5~", PageDown: "\x1b[6~",
    F1: "\x1bOP", F2: "\x1bOQ", F3: "\x1bOR", F4: "\x1bOS", F5: "\x1b[15~", F6: "\x1b[17~", F7: "\x1b[18~",
    F8: "\x1b[19~", F9: "\x1b[20~", F10: "\x1b[21~", F11: "\x1b[23~", F12: "\x1b[24~",
};

// libghostty's key numbers (GhosttyKey), which follow the W3C KeyboardEvent.code names: the index in this list.
const KEY_CODES = [
    "Unidentified", "Backquote", "Backslash", "BracketLeft", "BracketRight", "Comma",
    ...Array.from({ length: 10 }, (_, i) => `Digit${i}`),
    "Equal", "IntlBackslash", "IntlRo", "IntlYen",
    ...Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`),
    "Minus", "Period", "Quote", "Semicolon", "Slash", "AltLeft", "AltRight", "Backspace", "CapsLock", "ContextMenu",
    "ControlLeft", "ControlRight", "Enter", "MetaLeft", "MetaRight", "ShiftLeft", "ShiftRight", "Space", "Tab",
    "Convert", "KanaMode", "NonConvert", "Delete", "End", "Help", "Home", "Insert", "PageDown", "PageUp",
    "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp", "NumLock",
    ...Array.from({ length: 10 }, (_, i) => `Numpad${i}`),
    "NumpadAdd", "NumpadBackspace", "NumpadClear", "NumpadClearEntry", "NumpadComma", "NumpadDecimal", "NumpadDivide",
    "NumpadEnter", "NumpadEqual", "NumpadMemoryAdd", "NumpadMemoryClear", "NumpadMemoryRecall", "NumpadMemoryStore",
    "NumpadMemorySubtract", "NumpadMultiply", "NumpadParenLeft", "NumpadParenRight", "NumpadSubtract",
    "NumpadSeparator", "NumpadUp", "NumpadDown", "NumpadRight", "NumpadLeft", "NumpadBegin", "NumpadHome",
    "NumpadEnd", "NumpadInsert", "NumpadDelete", "NumpadPageUp", "NumpadPageDown", "Escape",
    ...Array.from({ length: 25 }, (_, i) => `F${i + 1}`),
    "Fn", "FnLock", "PrintScreen", "ScrollLock", "Pause",
];
const KEY_NUMBERS = new Map(KEY_CODES.map((code, index) => [code, index]));

// What the key types without shift on a US layout, for the encoder's Kitty and modifyOtherKeys encodings.
const UNSHIFTED: Record<string, string> = {
    Backquote: "`", Backslash: "\\", BracketLeft: "[", BracketRight: "]", Comma: ",", Equal: "=", Minus: "-",
    Period: ".", Quote: "'", Semicolon: ";", Slash: "/", Space: " ",
};
function unshiftedOf(code: string): number {
    if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3) + 32;
    if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
    return UNSHIFTED[code]?.codePointAt(0) ?? 0;
}

// Through libghostty's key encoder, which follows the terminal's modes. Returns false to fall back to keyBytes.
function encodeKey(event: KeyboardEvent): boolean {
    const key = KEY_NUMBERS.get(event.code);
    if (key === undefined || key === 0) return false;
    const mods = (event.shiftKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) | (event.altKey ? 4 : 0) |
        (event.getModifierState("CapsLock") ? 16 : 0) | (event.getModifierState("NumLock") ? 32 : 0);
    // Text only for keys that type something (one character), and not when Ctrl or Alt is held.
    const text = [...event.key].length === 1 && !event.ctrlKey && !event.altKey ? event.key : "";
    const length = pass(encoder.encode(text));
    const sent = wasm.client_key(key, mods, length, unshiftedOf(event.code), event.repeat ? 2 : 1);
    return sent >= 0;
}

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
    // Leave the browser's own shortcuts (Cmd on macOS) and input methods alone.
    if (event.isComposing || event.metaKey) return;
    if (encodeKey(event)) {
        event.preventDefault();
        return;
    }
    const bytes = keyBytes(event);
    if (bytes === null) return;
    event.preventDefault();
    sendInput(bytes);
});
screen.addEventListener("paste", event => {
    event.preventDefault();
    sendInput((event.clipboardData?.getData("text") ?? "").replace(/\r?\n/g, "\r"));
});

// --- API ---

async function call(method: string, path: string, body?: object): Promise<{ status: number; body: any }> {
    const response = await fetch(path, {
        method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

function show(view: "signin" | "lobby" | "message" | "session") {
    for (const id of ["signin", "lobby", "message", "session"]) element(id).hidden = id !== view;
}

function showMessage(text: string) {
    element("message-text").textContent = text;
    show("message");
}

function showSignIn() {
    const back = encodeURIComponent(location.pathname);
    (element("signin-microsoft") as HTMLAnchorElement).href = `/.auth/login/aad?post_login_redirect_uri=${back}`;
    (element("signin-github") as HTMLAnchorElement).href = `/.auth/login/github?post_login_redirect_uri=${back}`;
    show("signin");
}

// The lobby's list of sessions you can go back to: ones you host or joined that haven't ended.
async function showOpenSessions() {
    const listed = await call("GET", "/api/v1/sessions").catch(() => ({ status: 0, body: [] as any }));
    const sessions: { id: string; title: string; status: string; host: boolean; createdAt: string; online: number }[] =
        listed.status === 200 && Array.isArray(listed.body) ? listed.body : [];
    element("your-sessions").hidden = sessions.length === 0;
    element("session-list").replaceChildren(...sessions.map(session => {
        const item = document.createElement("li");
        const who = document.createElement("span");
        who.className = "who";
        const name = document.createElement("span");
        name.className = "name";
        name.textContent = session.title || "Untitled session";
        const state = document.createElement("span");
        state.className = "state";
        const since = new Date(session.createdAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        state.textContent = [session.host ? "You're the host" : "You joined", session.status === "starting" ? "starting" : "",
            `${session.online} online`, `since ${since}`].filter(Boolean).join(" \u00b7 ");
        who.append(name, state);
        const rejoin = document.createElement("a");
        rejoin.className = "button";
        rejoin.href = `/s/${session.id}`;
        rejoin.textContent = "Rejoin";
        item.append(who, rejoin);
        return item;
    }));
}

// The session started for this lobby visit ahead of time (see api/prepare.go), claimed by "New session", and the
// image it runs.
let preparedID = "";
let preparedImage = "";
// Preparing one after another, so the API never sees two at once (each ends the one before if its image differs).
let preparing: Promise<void> = Promise.resolve();

// The image last picked, kept on this browser: "base", a language image's name, or a reference to your own.
const IMAGE_KEY = "teapartty.image";

// The image picked now: a prebuilt one's name, or what's typed for your own (empty if nothing is yet).
function pickedImage(): string {
    const choice = (element("image") as HTMLSelectElement).value;
    return choice === "own" ? (element("own-image") as HTMLInputElement).value.trim() : choice;
}

// Whether teapartty is paused (the budget was reached). If so, new sessions can't start, and an admin can resume.
async function showPauseState(): Promise<boolean> {
    const state = await call("GET", "/api/v1/status").catch(() => ({ status: 0, body: {} as any }));
    const paused = state.status === 200 && state.body.paused === true;
    element("paused").hidden = !paused;
    (element("create").querySelector("button") as HTMLButtonElement).disabled = paused;
    if (paused) {
        element("paused-text").textContent = `teapartty is paused: ${state.body.reason || "an admin paused it"}.`;
        element("resume").hidden = !state.body.admin;
    }
    return paused;
}

function showLobby(name: string) {
    element("lobby-name").textContent = name;
    show("lobby");
    showOpenSessions();
    element("resume").addEventListener("click", async () => {
        const resumed = await call("POST", "/api/v1/admin/resume");
        if (resumed.status === 204) location.reload();
        else element("paused-text").textContent = resumed.body.error ?? `Couldn't resume (${resumed.status}).`;
    });
    const lobbyError = (message: string) => {
        element("lobby-error").textContent = message;
        element("lobby-error").hidden = !message;
    };
    // Start a session now, while you decide on a title, so "New session" opens one that's already running. Only with
    // an image picked here before (the one last used): a first visit doesn't know which you'll want yet. Picking
    // another prepares that one instead.
    const imageSelect = element("image") as HTMLSelectElement;
    const ownImage = element("own-image") as HTMLInputElement;
    let paused = true;
    const prepare = (image: string) => {
        preparing = preparing.then(async () => {
            if (paused || !image || image === preparedImage) return;
            const prepared = await call("POST", "/api/v1/sessions", { prepare: true, image }).catch(() => ({ status: 0, body: {} as any }));
            if ((prepared.status === 200 || prepared.status === 201) && prepared.body.id) {
                [preparedID, preparedImage] = [prepared.body.id, image];
            } else if (prepared.status === 400 || prepared.status === 422) {
                // Your own image, and it's not one we can run.
                lobbyError(prepared.body.error ?? "Couldn't use that image.");
            }
        });
    };
    const showOwnImage = () => {
        const own = imageSelect.value === "own";
        ownImage.hidden = !own;
        element("own-image-hint").hidden = !own;
    };
    const remembered = localStorage.getItem(IMAGE_KEY) ?? "";
    if (remembered) {
        if ([...imageSelect.options].some(option => option.value === remembered && remembered !== "own")) {
            imageSelect.value = remembered;
        } else {
            imageSelect.value = "own";
            ownImage.value = remembered;
        }
        showOwnImage();
    }
    const imageChanged = () => {
        showOwnImage();
        lobbyError("");
        const image = pickedImage();
        if (!image) return;
        localStorage.setItem(IMAGE_KEY, image);
        prepare(image);
    };
    imageSelect.addEventListener("change", () => {
        imageChanged();
        if (imageSelect.value === "own") ownImage.focus();
    });
    // Your own image is prepared once you're done typing it (Enter, or leaving the field).
    ownImage.addEventListener("change", imageChanged);
    ownImage.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            event.preventDefault();
            ownImage.blur();
        }
    });
    showPauseState().then(isPaused => {
        paused = isPaused;
        if (remembered) prepare(remembered);
    });
    // Files to start the session with, picked or dropped here, uploaded once its shell is up.
    let seeds: Checked | null = null;
    const setSeeds = (uploads: Upload[], skipped: Set<string>) => {
        const checked = checkBatch(uploads, skipped);
        lobbyError(checked.problem ?? "");
        seeds = checked.problem ? null : checked;
        element("seed-summary").textContent = seeds ? `Starts with ${seeds.summary}` : "";
        element("seed-clear").hidden = !seeds;
    };
    const filesInput = element("seed-files-input") as HTMLInputElement;
    const folderInput = element("seed-folder-input") as HTMLInputElement;
    element("seed-files").addEventListener("click", () => filesInput.click());
    element("seed-folder").addEventListener("click", () => folderInput.click());
    element("seed-clear").addEventListener("click", () => {
        seeds = null;
        element("seed-summary").textContent = "";
        element("seed-clear").hidden = true;
        lobbyError("");
    });
    for (const input of [filesInput, folderInput]) {
        input.addEventListener("change", () => {
            const skipped = new Set<string>();
            setSeeds(pickedFiles(input.files!, skipped), skipped);
            input.value = "";
        });
    }
    const lobby = element("lobby");
    const dropzone = element("seed");
    lobby.addEventListener("dragover", event => {
        event.preventDefault();
        dropzone.classList.add("dragging");
    });
    lobby.addEventListener("dragleave", event => {
        if (!lobby.contains(event.relatedTarget as Node)) dropzone.classList.remove("dragging");
    });
    lobby.addEventListener("drop", async event => {
        event.preventDefault();
        dropzone.classList.remove("dragging");
        setSeeds(...await droppedItems(event.dataTransfer));
    });

    const createButton = element("create").querySelector("button")!;
    element("create").addEventListener("submit", async event => {
        event.preventDefault();
        const title = (element("title") as HTMLInputElement).value;
        const image = pickedImage();
        if (!image) {
            lobbyError("Type the image to use, like python:3.13.");
            ownImage.focus();
            return;
        }
        localStorage.setItem(IMAGE_KEY, image);
        // Starting a sandbox takes a moment, so say so (and don't start two).
        createButton.disabled = true;
        createButton.textContent = "Creating session...";
        lobbyError("");
        // Claim the session started ahead of time (once it's done preparing), or start one now if there isn't one, or
        // it's gone, or it runs another image.
        await preparing;
        let created = { status: 0, body: {} as any };
        if (preparedID && preparedImage === image) {
            created = await call("POST", `/api/v1/sessions/${preparedID}/claim`, { title, image }).catch(() => created);
            if (created.status === 200) created.status = 201;
        }
        if (created.status !== 201) created = await call("POST", "/api/v1/sessions", { title, image }).catch(() => ({ status: 0, body: {} as any }));
        if (created.status !== 201) {
            createButton.disabled = false;
            createButton.textContent = "New session";
            lobbyError(created.body.error ?? (created.status ? `Couldn't create a session (${created.status}).` : "Couldn't reach the server. Try again."));
            return;
        }
        if (!seeds) {
            location.assign(created.body.url);
            return;
        }
        // Stay on this page, since loading the session's would lose the files, and upload them once the shell is up.
        const path = new URL(created.body.url, location.href).pathname;
        history.pushState(null, "", path);
        const seeded = seeds;
        whenStarted(() => sendBatch(seeded));
        await joinSession(path.split("/").pop()!);
    });
}

function updateMembers(session: SessionView) {
    // You're online whenever this page is connected, even before the control plane hears about it.
    if (socket?.readyState === WebSocket.OPEN) {
        session = { ...session, members: session.members.map(member => member.userId === user ? { ...member, online: true } : member) };
    }
    currentView = session;
    names = new Map(session.members.map(member => [member.userId, member.name]));
    updateHandButton();
    renderAvatars(session.members);
    if (isHost) renderMemberList(session.members);
    checkPointerSharing();

    // Guests see when the session will end if the host doesn't come back.
    const away = element("away");
    if (session.hostAwayEndsAt && !isHost) {
        const ends = new Date(session.hostAwayEndsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
        away.textContent = `The host is away. The session ends at ${ends} unless they come back.`;
        away.hidden = false;
    } else {
        away.hidden = true;
    }
    if (session.invited) updateShare(session.linkSharing ?? false, session.invited);
}

// --- hands ---

const myHandRaised = () => currentView?.members.find(member => member.userId === user)?.handRaised ?? false;

function updateHandButton() {
    const button = element("hand");
    button.hidden = isHost;
    button.querySelector("span")!.textContent = myHandRaised() ? "Lower hand" : "Raise hand";
    button.setAttribute("aria-pressed", String(myHandRaised()));
}

// --- avatars ---

// A person's initials, in their pointer color, ringed if they have control, with a hand if it's raised.
function avatar(member: Member): HTMLElement {
    const badge = document.createElement("span");
    badge.className = "avatar";
    const words = member.name.split(/[^A-Za-z0-9]+/).filter(Boolean);
    badge.textContent = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)).toUpperCase();
    badge.style.setProperty("--color", colorOf(member.userId));
    badge.classList.toggle("controller", member.userId === currentController);
    badge.classList.toggle("self", member.userId === user);
    badge.classList.toggle("offline", !member.online);
    if (member.handRaised) badge.append(icon("hand", "hand"));
    return badge;
}

function icon(name: string, className = ""): HTMLElement {
    const wrapper = document.createElement("span");
    wrapper.className = className;
    wrapper.innerHTML = `<svg aria-hidden="true"><use href="#icon-${name}"/></svg>`;
    return wrapper;
}

const AVATARS_SHOWN = 6;

// Gives control to `member`, or says why that does nothing.
function giveControl(member: Member) {
    if (member.userId === currentController) return showNotice(`${member.name} already has control.`);
    if (!member.online) return showNotice(`${member.name} is offline, so they can't type.`);
    wasm.client_control(Control_Op.Give, pass(encoder.encode(member.userId)));
}

// The header's row of avatars, with each person's name and state on hover. The host gives control by clicking
// one, and your own opens your account menu.
function renderAvatars(members: Member[]) {
    const sorted = [...members].sort((a, b) => Number(b.userId === user) - Number(a.userId === user) || Number(b.online) - Number(a.online));
    const shown = sorted.slice(0, AVATARS_SHOWN).map(member => {
        const mine = member.userId === user;
        const state = [member.online ? "" : "offline", member.handRaised ? "hand raised" : "",
            member.userId === currentController ? "has control" : ""].filter(Boolean).join(", ");
        const badge = avatar(member);
        badge.dataset.name = member.name;
        badge.dataset.userId = member.userId;
        let tip = `${member.name}${mine ? " (you)" : ""}${state ? `: ${state}` : ""}`;
        if (mine) tip += ". Click for your account.";
        else if (isHost && member.online && member.userId !== currentController) tip += ". Click to give control.";
        badge.dataset.tip = tip;
        badge.setAttribute("aria-label", tip);
        badge.tabIndex = 0;
        if (mine || isHost) badge.classList.add("giveable");
        const activate = () => {
            if (mine) toggleAccountMenu();
            else if (isHost) giveControl(member);
        };
        badge.addEventListener("click", activate);
        badge.addEventListener("keydown", event => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                activate();
            }
        });
        return badge;
    });
    if (sorted.length > AVATARS_SHOWN) {
        const more = document.createElement("span");
        more.className = "avatar more";
        more.textContent = `+${sorted.length - AVATARS_SHOWN}`;
        more.dataset.tip = sorted.slice(AVATARS_SHOWN).map(member => member.name).join(", ");
        shown.push(more);
    }
    // You first, then a divider, then everyone else.
    if (shown.length > 1 && sorted[0]?.userId === user) {
        const divider = document.createElement("span");
        divider.className = "avatar-divider";
        divider.setAttribute("aria-hidden", "true");
        shown.splice(1, 0, divider);
    }
    element("avatars").replaceChildren(...shown);
}

function toggleAccountMenu() {
    const menu = element("account-menu");
    menu.hidden = !menu.hidden;
}


async function setHand(raised: boolean) {
    // Shown at once, then confirmed (or undone) by the answer.
    const showHand = (up: boolean) => {
        if (!currentView) return;
        updateMembers({ ...currentView, members: currentView.members.map(member => member.userId === user ? { ...member, handRaised: up } : member) });
    };
    showHand(raised);
    const answer = await call("POST", `/api/v1/sessions/${sessionID}/hand`, { raised }).catch(() => ({ status: 0, body: {} as any }));
    if (answer.status === 200) return updateMembers(answer.body);
    showHand(!raised);
    showNotice(answer.body.error ?? `Couldn't ${raised ? "raise" : "lower"} your hand${answer.status ? ` (${answer.status})` : ""}.`);
}

element("hand").addEventListener("click", () => setHand(!myHandRaised()));

// The host's list of people, with whose hand is up and a way to remove someone.
function renderMemberList(members: Member[]) {
    element("member-list").replaceChildren(...members.map(member => {
        const item = document.createElement("li");
        const who = document.createElement("span");
        who.className = "who";
        const name = document.createElement("span");
        name.className = "name";
        name.append(member.name, " ", providerBadge(providerOf(member.userId)));
        const state = document.createElement("span");
        state.className = "state";
        state.textContent = [member.userId === user ? "you, host" : "", member.online ? "online" : "offline",
            member.handRaised ? "hand raised" : "", member.userId === currentController ? "has control" : ""]
            .filter(Boolean).join(", ");
        who.append(name, state);
        item.append(avatar(member), who);
        if (member.userId !== user) {
            const actions = document.createElement("span");
            actions.className = "actions";
            if (member.online && member.userId !== currentController) {
                const give = document.createElement("button");
                give.textContent = "Give control";
                give.addEventListener("click", () => giveControl(member));
                actions.append(give);
            }
            const remove = document.createElement("button");
            remove.className = "danger";
            remove.textContent = "Remove";
            remove.addEventListener("click", async () => {
                if (!confirm(`Remove ${member.name}? They can't come back unless you invite them.`)) return;
                const removed = await call("POST", `/api/v1/sessions/${sessionID}/remove`, { userId: member.userId });
                if (removed.status === 200) updateMembers(removed.body);
                else showNotice(removed.body.error ?? `Couldn't remove (${removed.status}).`);
            });
            actions.append(remove);
            item.append(actions);
        }
        return item;
    }));
}

// The control plane's pushes: the member list changed.
function applyPresence(presence: { users: Member[]; hostAwayEndsAt?: string }) {
    if (!currentView) return;
    updateMembers({ ...currentView, members: presence.users, hostAwayEndsAt: presence.hostAwayEndsAt });
}

// --- uploads (host only) ---

// Files go to the daemon as Upload messages (one per file, at most 512 KB so the message stays under Web PubSub's
// 1 MB limit) and land in the directory the shell started in. The daemon answers each with an Upload_Result, and
// enforces its own limits (rate, and files and bytes per session) whatever the page does.
const UPLOAD_MAX_BYTES = 512 * 1024;
// One batch (a pick or a drop) at most, so a big folder doesn't flood Web PubSub.
const BATCH_MAX_FILES = 200;
const BATCH_MAX_BYTES = 20 * 1024 * 1024;
// Below the daemon's 20 a second.
const UPLOADS_PER_SECOND = 10;
// Folders that are almost never wanted in a session: version control, dependencies, build output, caches.
const SKIPPED_FOLDERS = new Set([
    ".git", ".jj", ".hg", ".svn", "node_modules", "build", "dist", "target", ".venv", "venv", "__pycache__",
    ".terraform", ".next", ".cache", ".gradle", ".idea",
]);
const SKIPPED_FILES = new Set([".DS_Store", "Thumbs.db"]);

type Upload = { path: string; file: File };

// The batch being sent: how many, how far along, and what failed. The Upload button cancels it.
type Batch = { total: number; sent: number; answered: number; refused: number; failed: string[]; cancelled: boolean };
let batch: Batch | null = null;

const megabytes = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

function encodeUpload(path: string, bytes: Uint8Array): string {
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return JSON.stringify({ version: 1, type: 7, path, base64: btoa(binary) });
}

// Everything in a dropped folder, with paths relative to where it was dropped. Skipped folders aren't read at all.
async function droppedFiles(entry: FileSystemEntry, skipped: Set<string>, prefix = ""): Promise<Upload[]> {
    if (entry.isFile) {
        if (SKIPPED_FILES.has(entry.name)) return [];
        const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
        return [{ path: prefix + entry.name, file }];
    }
    if (SKIPPED_FOLDERS.has(entry.name)) {
        skipped.add(prefix + entry.name);
        return [];
    }
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const found: Upload[] = [];
    for (;;) {
        const entries = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
        if (entries.length === 0) return found;
        for (const child of entries) {
            found.push(...await droppedFiles(child, skipped, `${prefix}${entry.name}/`));
            // Stop walking a huge tree once it's clearly over the limit.
            if (found.length > BATCH_MAX_FILES) return found;
        }
    }
}

// Everything dropped: files, and the files in folders.
async function droppedItems(transfer: DataTransfer | null): Promise<[Upload[], Set<string>]> {
    const entries = [...transfer?.items ?? []].map(item => item.webkitGetAsEntry()).filter(entry => entry !== null);
    const skipped = new Set<string>();
    const uploads: Upload[] = [];
    for (const entry of entries) {
        uploads.push(...await droppedFiles(entry, skipped));
        if (uploads.length > BATCH_MAX_FILES) break;
    }
    return [uploads, skipped];
}

// A folder pick lists every file in it: leave out the ones under skipped folders.
function pickedFiles(files: FileList, skipped: Set<string>): Upload[] {
    const kept: Upload[] = [];
    for (const file of files) {
        const path = file.webkitRelativePath || file.name;
        const parts = path.split("/");
        const folder = parts.slice(0, -1).findIndex(part => SKIPPED_FOLDERS.has(part));
        if (folder >= 0) skipped.add(parts.slice(0, folder + 1).join("/"));
        else if (!SKIPPED_FILES.has(parts[parts.length - 1])) kept.push({ path, file });
    }
    return kept;
}

// Checks the batch against the limits, asks before sending more than one file, then sends them at a steady pace.
// What a pick or a drop comes to: the files to send, what's left out and why, or why none of it can go.
type Checked = { sendable: Upload[]; tooBig: Upload[]; bytes: number; summary: string; problem?: string };

function checkBatch(uploads: Upload[], skipped: Set<string>): Checked {
    const skippedNote = skipped.size > 0 ? ` Skipped ${[...skipped].slice(0, 5).join(", ")}${skipped.size > 5 ? ", ..." : ""}.` : "";
    const tooBig = uploads.filter(upload => upload.file.size > UPLOAD_MAX_BYTES);
    const sendable = uploads.filter(upload => upload.file.size <= UPLOAD_MAX_BYTES);
    const bytes = sendable.reduce((sum, upload) => sum + upload.file.size, 0);
    const tooBigNote = tooBig.length > 0 ? ` ${tooBig.length} over 512 KB won't be sent (${tooBig[0].path}${tooBig.length > 1 ? ", ..." : ""}).` : "";
    const summary = `${sendable.length} file${sendable.length === 1 ? "" : "s"} (${megabytes(bytes)}).${skippedNote}${tooBigNote}`;
    let problem: string | undefined;
    if (sendable.length > BATCH_MAX_FILES || bytes > BATCH_MAX_BYTES) {
        problem = `That's ${sendable.length > BATCH_MAX_FILES ? `more than ${BATCH_MAX_FILES} files` : megabytes(bytes)}, ` +
            `more than one upload takes (${BATCH_MAX_FILES} files, ${megabytes(BATCH_MAX_BYTES)}). Pick a smaller folder.${skippedNote}`;
    } else if (sendable.length === 0) {
        problem = `Nothing to upload.${skippedNote}${tooBigNote}`;
    }
    return { sendable, tooBig, bytes, summary, problem };
}

// A pick or a drop in the session: check it, ask before sending more than one file, send it.
async function uploadBatch(uploads: Upload[], skipped: Set<string>) {
    if (batch) return showNotice("An upload is already running.");
    const checked = checkBatch(uploads, skipped);
    if (checked.problem) return showNotice(checked.problem);
    if (uploads.length > 1 && !confirm(`Upload ${checked.summary} into the session?`)) return;
    await sendBatch(checked);
}

// Sends the files at a steady pace, then reports how it went.
async function sendBatch(checked: Checked) {
    const current: Batch = {
        total: checked.sendable.length, sent: 0, answered: 0, refused: 0,
        failed: checked.tooBig.map(upload => `${upload.path} (over 512 KB)`), cancelled: false,
    };
    batch = current;
    const button = element("upload");
    button.querySelector("span")!.textContent = "Cancel upload";
    button.classList.add("busy");
    for (const upload of checked.sendable) {
        if (current.cancelled || socket?.readyState !== WebSocket.OPEN) break;
        const started = Date.now();
        sendToGroup(encodeUpload(upload.path, new Uint8Array(await upload.file.arrayBuffer())));
        current.sent++;
        if (current.total > 1) showNotice(`Uploading ${current.sent} of ${current.total}...`);
        await new Promise(resolve => setTimeout(resolve, Math.max(0, 1000 / UPLOADS_PER_SECOND - (Date.now() - started))));
    }
    button.querySelector("span")!.textContent = "Upload";
    button.classList.remove("busy");
    // The rest of the results may still be on their way. Wait a moment for them, then report.
    const waitUntil = Date.now() + 5000;
    while (current.answered < current.sent && Date.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, 100));
    finishBatch(current);
}

function finishBatch(finished: Batch) {
    if (batch !== finished) return; // already reported
    batch = null;
    const { total, sent, answered, refused, failed, cancelled } = finished;
    const saved = answered - refused;
    const parts = [`Uploaded ${saved} of ${total} file${total === 1 ? "" : "s"}`];
    if (cancelled) parts.push(`cancelled after ${sent}`);
    if (answered < sent) parts.push(`${sent - answered} not confirmed yet`);
    if (failed.length > 0) parts.push(`couldn't upload ${failed.slice(0, 3).join(", ")}${failed.length > 3 ? `, and ${failed.length - 3} more` : ""}`);
    showNotice(`${parts.join(", ")}.`);
}

// An Upload_Result for this user.
function uploadAnswered(path: string, error: string | undefined) {
    if (!batch) {
        showNotice(error ? `Couldn't upload ${path}: ${error}.` : `Uploaded ${path}.`);
        return;
    }
    batch.answered++;
    if (error) {
        batch.refused++;
        batch.failed.push(`${path} (${error})`);
    }
    // One file: say how that one went, by name.
    if (batch.total === 1 && batch.failed.length <= 1) {
        batch = null;
        showNotice(error ? `Couldn't upload ${path}: ${error}.` : `Uploaded ${path}.`);
    }
}

function setUpUploads() {
    const filesInput = element("upload-files") as HTMLInputElement;
    const folderInput = element("upload-folder") as HTMLInputElement;
    const choices = element("upload-choices");
    element("upload").addEventListener("click", () => {
        if (batch) {
            batch.cancelled = true;
            return;
        }
        choices.hidden = !choices.hidden;
    });
    element("upload-pick-files").addEventListener("click", () => { choices.hidden = true; filesInput.click(); });
    element("upload-pick-folder").addEventListener("click", () => { choices.hidden = true; folderInput.click(); });
    document.addEventListener("click", event => {
        if (!element("upload-menu").contains(event.target as Node)) choices.hidden = true;
    });
    for (const input of [filesInput, folderInput]) {
        input.addEventListener("change", async () => {
            const skipped = new Set<string>();
            const uploads = pickedFiles(input.files!, skipped);
            input.value = "";
            await uploadBatch(uploads, skipped);
        });
    }
    screen.addEventListener("dragover", event => {
        event.preventDefault();
        screen.classList.add("dropping");
    });
    screen.addEventListener("dragleave", () => screen.classList.remove("dropping"));
    screen.addEventListener("drop", async event => {
        event.preventDefault();
        screen.classList.remove("dropping");
        await uploadBatch(...await droppedItems(event.dataTransfer));
    });
}

// --- downloads (host only) ---

// The daemon reads the file (or archives the folder, as a .tar.gz) as the shell's user, at most 10 MB, and sends it
// back as Download_Part messages of up to 512 KB each. Those go to everyone in the session (the daemon can only send
// to the group), so the page keeps only the ones for its own user.
const DOWNLOAD_WAIT_MS = 60_000;
let download: { path: string; parts: string[]; received: number; timer: number } | null = null;
let lastDownloadPath = "";

function startDownload() {
    if (download) return showNotice("A download is already running.");
    const path = prompt("Download which file or folder? Its path in the session, absolute or from where the shell " +
        "started. A folder comes as a .tar.gz.", lastDownloadPath)?.trim();
    if (!path) return;
    lastDownloadPath = path;
    const timer = window.setTimeout(() => {
        download = null;
        showNotice(`Downloading ${path} took too long.`);
    }, DOWNLOAD_WAIT_MS);
    download = { path, parts: [], received: 0, timer };
    sendToGroup(JSON.stringify({ version: 1, type: 8, path }));
    showNotice(`Downloading ${path}...`);
}

// A Download_Part for this user.
function downloadPart(data: { path: string; name: string; index: number; total: number; base64: string; error?: string }) {
    if (!download || data.path !== download.path) return;
    const current = download;
    if (data.error) {
        clearTimeout(current.timer);
        download = null;
        return showNotice(`Couldn't download ${data.path}: ${data.error}.`);
    }
    if (current.parts[data.index] === undefined) current.received++;
    current.parts[data.index] = data.base64;
    if (current.received < data.total) {
        showNotice(`Downloading ${data.path}: ${Math.round(current.received / data.total * 100)}%...`);
        return;
    }
    clearTimeout(current.timer);
    download = null;
    const blob = new Blob(current.parts.map(part => Uint8Array.from(atob(part), character => character.charCodeAt(0))));
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = data.name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
    showNotice(`Downloaded ${data.path} (${megabytes(blob.size)}).`);
}

// --- sharing (host only) ---

let access: { linkSharing: boolean; invited: Invite[] } = { linkSharing: false, invited: [] };

function updateShare(linkSharing: boolean, invited: Invite[]) {
    access = { linkSharing, invited };
    (element("link-sharing") as HTMLInputElement).checked = linkSharing;
    element("invite-list").replaceChildren(...invited.map((entry, index) => {
        const item = document.createElement("li");
        const remove = document.createElement("button");
        remove.textContent = "Remove";
        remove.addEventListener("click", () => saveAccess({ ...access, invited: access.invited.filter((_, i) => i !== index) }));
        item.append(providerBadge(entry.provider), entry.name, remove);
        return item;
    }));
}

async function saveAccess(wanted: { linkSharing: boolean; invited: Invite[] }) {
    const saved = await call("PUT", `/api/v1/sessions/${sessionID}/access`, wanted);
    const error = element("share-error");
    error.hidden = saved.status === 200;
    if (saved.status !== 200) {
        error.textContent = saved.body.error ?? `Couldn't save (${saved.status}).`;
        updateShare(access.linkSharing, access.invited); // put the checkbox back
        return;
    }
    updateShare(saved.body.linkSharing, saved.body.invited);
}

function setUpSharing() {
    element("invite-provider").replaceChildren(...Object.entries(PROVIDERS).map(([id, name]) => new Option(name, id)));
    const drawer = element("share");
    element("share-toggle").addEventListener("click", () => { drawer.hidden = !drawer.hidden; });
    element("share-close").addEventListener("click", () => { drawer.hidden = true; });
    drawer.addEventListener("keydown", event => {
        if (event.key === "Escape") {
            drawer.hidden = true;
            screen.focus();
        }
    });
    element("link-sharing").addEventListener("change", event =>
        saveAccess({ ...access, linkSharing: (event.target as HTMLInputElement).checked }));
    element("invite-form").addEventListener("submit", event => {
        event.preventDefault();
        const provider = (element("invite-provider") as HTMLSelectElement).value;
        const nameInput = element("invite-name") as HTMLInputElement;
        saveAccess({ ...access, invited: [...access.invited, { provider, name: nameInput.value }] });
        nameInput.value = "";
    });
}

async function refreshMembers() {
    const current = await call("GET", `/api/v1/sessions/${sessionID}`);
    if (current.status === 200 && current.body.status === "ended" && !ended) return finish("This session has ended.");
    if (current.status === 410) return finish("This session has ended.");
    if (current.status === 200) updateMembers(current.body);
}

// Shown over the terminal until its screen first arrives: the session's sandbox may still be starting.
function showStarting(starting: boolean) {
    const placeholder = element("starting");
    if (!starting) {
        placeholder.hidden = true;
        return;
    }
    placeholder.hidden = false;
    const begun = Date.now();
    const update = () => {
        if (started || ended) {
            placeholder.hidden = true;
            return;
        }
        const minutes = (Date.now() - begun) / 60000;
        // The control plane ends a session that never starts. If that hasn't come through, stop waiting anyway.
        if (minutes > 12) {
            if (isHost) call("DELETE", `/api/v1/sessions/${sessionID}`).catch(() => {});
            return finish("The session couldn't start. Try a new one, and tell us if it keeps happening.");
        }
        element("starting-detail").textContent = minutes < 2
            ? "The session sandbox is starting up. Spinning up a new image may take a minute or two."
            : "This is taking longer than usual. We'll give up after 10 minutes and notify you.";
        // While starting, check now and then whether it failed (the control plane ends it).
        if (minutes > 0.5) refreshMembers();
        setTimeout(update, 15000);
    };
    update();
}

function setUpAccountMenu(name: string) {
    element("account-name").textContent = name;
    (element("account-signout") as HTMLAnchorElement).href = "/.auth/logout?post_logout_redirect_uri=/";
    document.addEventListener("click", event => {
        const target = event.target as Element;
        if (!target.closest("#account-menu") && !target.closest(`#avatars .avatar[data-user-id="${CSS.escape(user)}"]`)) {
            element("account-menu").hidden = true;
        }
    });
}

function setUpHostControls() {
    if (!isHost) return;
    element("host-controls").hidden = false;
    setUpSharing();
    setUpUploads();
    element("download").addEventListener("click", startDownload);
    element("end").hidden = false;
    element("reclaim").addEventListener("click", () => {
        if (currentController === user) return showNotice("You already have control.");
        wasm.client_control(Control_Op.Reclaim, 0);
    });
    element("end").addEventListener("click", async () => {
        if (!confirm("End the session for everyone?")) return;
        const ended = await call("DELETE", `/api/v1/sessions/${sessionID}`);
        if (ended.status === 204) finish("You ended the session.");
        else showNotice(ended.body.error ?? `Couldn't end the session (${ended.status}).`);
    });
}

element("copy-link").addEventListener("click", async () => {
    await navigator.clipboard.writeText(location.href).catch(() => {});
    // Who the link lets in depends on the host's sharing settings, which only the host sees.
    if (!isHost) showNotice("Link copied. The host decides who can join with it.");
    else if (access.linkSharing) showNotice("Link copied. Anyone signed in who has it can join.");
    else showNotice("Link copied. Only people you've invited can join with it (Share to invite them, or to turn on link sharing).");
});

// --- start ---

let started = false; // the screen has rendered at least once
let onStarted: (() => void)[] = [];

// Runs `action` once the screen first renders (the daemon is up), or now if it has.
function whenStarted(action: () => void) {
    if (started) action();
    else onStarted.push(action);
}

function markStarted() {
    if (started) return;
    started = true;
    const actions = onStarted;
    onStarted = [];
    for (const action of actions) action();
}
let currentView: SessionView | undefined;
let currentController = "";

let ended = false; // shown a final message, so don't reconnect

// Opens the WebSocket. After a reconnect the screen may have missed output, so the client asks for a fresh snapshot.
let clientReady = false; // client_init has run
let retryTimer: number | undefined;

function connect(connectionUrl: string) {
    socket = new WebSocket(connectionUrl, "json.webpubsub.azure.v1");
    nextAckId = 1;
    socket.addEventListener("open", () => {
        socket.send(JSON.stringify({ type: "joinGroup", group: OUT, ackId: nextAckId++ }));
    });
    socket.addEventListener("message", event => {
        const frame = JSON.parse(event.data);
        if (frame.type === "ack" && frame.ackId === 1) {
            if (!frame.success) {
                status.textContent = `Couldn't join: ${frame.error?.message ?? "unknown error"}`;
                return;
            }
            document.body.classList.remove("disconnected");
            reconnectDelay = 1000;
            if (currentView) updateMembers(currentView);
            socket.send(JSON.stringify({ type: "joinGroup", group: POINTERS, ackId: nextAckId++ }));
            // The client is set up on the first connection that opens, which isn't the first one tried if that never
            // got through (the client wouldn't know who it is, and would ignore the snapshots sent to it).
            if (clientReady) {
                wasm.client_resync();
                refreshMembers();
            } else {
                clientReady = true;
                wasm.client_init(pass(encoder.encode(user)), isHost ? 1 : 0);
                screen.focus();
            }
            sendSize();
            // Until a snapshot arrives, keep asking: the daemon may still be starting. One timer, however many times
            // this reconnects.
            retryTimer ??= setInterval(() => {
                if (!started) return wasm.client_retry();
                clearInterval(retryTimer);
            }, 2000);
            return;
        }
        if (frame.type === "message" && frame.from === "group" && frame.group === POINTERS) {
            if (frame.fromUserId && frame.fromUserId !== user) showPointer(frame.fromUserId, frame.data ?? {});
            return;
        }
        // Presence comes from the control plane, the only sender besides the daemon allowed on `out`. Azure Web PubSub
        // delivers its sends to a group as messages from the group, the emulator as messages from the server.
        if (frame.type === "message" && (frame.from === "server" || frame.group === OUT) && frame.data?.type === 103) {
            applyPresence(frame.data);
            return;
        }
        // The control plane says the session is over, as soon as it is (before its sandbox stops).
        if (frame.type === "message" && (frame.from === "server" || frame.group === OUT) && frame.data?.type === 106) {
            if (!ended) finish(isHost && frame.data.reason === 1 ? "You ended the session."
                : SESSION_END_REASONS[frame.data.reason] ?? "This session has ended.");
            return;
        }
        if (frame.type === "message" && frame.from === "group" && frame.group === OUT) {
            const data = frame.data;
            if (data?.type === 105) {
                if (data.userId === user) uploadAnswered(data.path, data.error);
                return;
            }
            if (data?.type === 107) {
                if (data.userId === user) downloadPart(data);
                return;
            }
            // A controller we don't know the name of yet.
            if (data?.type === 102 && !names.has(data.controller)) refreshMembers();
            wasm.client_message(pass(encoder.encode(JSON.stringify(data))));
        }
    });
    socket.addEventListener("close", () => {
        if (ended) return;
        document.body.classList.add("disconnected");
        status.textContent = "Disconnected. Reconnecting...";
        setTimeout(reconnect, reconnectDelay);
    });
}

let reconnectDelay = 1000;

// Rejoins for a fresh connection URL, unless the session ended or we were removed.
async function reconnect() {
    const joined = await call("POST", `/api/v1/sessions/${sessionID}/join`).catch(() => ({ status: 0, body: {} as any }));
    if (joined.status === 200) {
        connect(joined.body.connectionUrl);
        return;
    }
    if (joined.status === 410 || joined.status === 404) return finish("This session has ended.");
    if (joined.status === 403) return finish(joined.body.error?.startsWith("you're not invited")
        ? "You were removed from this session." : joined.body.error ?? "You can't rejoin this session.");
    // The API or network is down: try again, backing off up to 30 seconds.
    reconnectDelay = Math.min(reconnectDelay * 2, 30000);
    status.textContent = `Disconnected. Reconnecting in ${Math.round(reconnectDelay / 1000)} s...`;
    setTimeout(reconnect, reconnectDelay);
}

function finish(message: string) {
    ended = true;
    socket?.close();
    showMessage(message);
}

async function joinSession(id: string) {
    const joined = await call("POST", `/api/v1/sessions/${id}/join`);
    if (joined.status === 404) return showMessage("There's no such session.");
    if (joined.status === 410) return showMessage("This session has ended.");
    if (joined.status !== 200) return showMessage(joined.body.error ?? `Couldn't join (${joined.status}).`);
    const session: SessionView = joined.body.session;
    sessionID = session.id;
    user = session.you;
    isHost = session.you === session.hostUserId;
    IN = `s:${sessionID}:in`;
    OUT = `s:${sessionID}:out`;
    POINTERS = `s:${sessionID}:pointers`;
    updateMembers(session);
    element("title-text").textContent = session.title || "teapartty";
    document.title = `${session.title || "Session"} - teapartty`;
    show("session");
    setUpHostControls();
    setUpAccountMenu(`${signedIn.userDetails} (${PROVIDERS[signedIn.identityProvider] ?? signedIn.identityProvider})`);
    updateMembers(session);
    // Presence is pushed, so this is only a backstop for a missed push.
    setInterval(refreshMembers, 15000);

    const { instance } = await WebAssembly.instantiateStreaming(fetch("/teapartty.wasm"), imports);
    wasm = instance.exports as unknown as Exports;
    wasm._start();
    if (new URLSearchParams(location.search).get("renderer") !== "html") {
        renderer = Renderer.create(canvas, terminal, element("probe"));
    }
    if (renderer) {
        element("grid").classList.add("cells");
        canvas.hidden = false;
        if (isHost) screen.classList.add("fits");
        wasm.client_use_cells(1);
    }

    status.textContent = session.status === "starting" ? "Starting the session..." : "Connecting...";
    showStarting(true);
    whenStarted(() => showStarting(false));
    connect(joined.body.connectionUrl);

    // The terminal's area changes with the window, and with the header when it wraps (e.g. once the host's buttons
    // show).
    let resizeTimer: number | undefined;
    new ResizeObserver(() => {
        fitToWindow();
        placePointers();
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(sendSize, 100);
    }).observe(screen);
    // And a check of the terminal's size every second, since a quiet terminal doesn't draw (see checkSize).
    if (isHost) setInterval(() => { if (started) checkSize(gridSize.cols, gridSize.rows); }, SIZE_RESEND_MS);
    // Zooming the page, or moving the window to a screen with another pixel ratio, changes the cell size.
    window.addEventListener("resize", () => {
        if (!renderer?.measure()) return;
        wasm.client_redraw();
        fitToWindow();
        sendSize();
    });

    function frame() {
        wasm.client_render();
        requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
    // A hidden tab gets no animation frames (its messages still apply), so draw as soon as it's shown again instead of
    // waiting for the next frame.
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") wasm.client_render();
    });
}

const me = await fetch("/.auth/me").then(response => response.json()).catch(() => ({}));
const signedIn = me?.clientPrincipal;
const sessionPath = /^\/s\/([a-z2-7]{16})$/.exec(location.pathname);
if (!signedIn) showSignIn();
else if (sessionPath) await joinSession(sessionPath[1]);
else showLobby(signedIn.userDetails);

// The web page side of the teapartty client. It owns sign-in, the API calls, the WebSocket to Web PubSub, and the DOM,
// while teapartty.wasm owns the session protocol and the terminal.
//
// Pages: / signs in (Static Web Apps' built-in sign-in) and creates sessions, /s/<id> joins one. Joining returns the
// Web PubSub connection URL and this user's session-scoped id, which is who the daemon sees.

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
    client_retry(): void;
    client_resync(): void;
    client_render(): void;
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
const status = document.getElementById("status")!;
const notice = document.getElementById("notice")!;
const giveUser = document.getElementById("give-user") as HTMLSelectElement;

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
        shell_render: (pointer: number, length: number, cursorRow: number, cursorCol: number, cursorVisible: number) => {
            started = true;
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
            currentController = controller;
            // Given control: the raised hand has been answered.
            if (controller === user && myHandRaised()) setHand(false);
            const who = controller === user ? "You have" : `${nameOf(controller)} has`;
            const why = CONTROL_REASONS[reason] ? ` (${CONTROL_REASONS[reason]})` : "";
            status.textContent = `${who} control${why}.${isHost ? " You're the host." : ""}`;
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

function showLobby(name: string) {
    element("lobby-name").textContent = name;
    show("lobby");
    element("create").addEventListener("submit", async event => {
        event.preventDefault();
        const title = (element("title") as HTMLInputElement).value;
        const created = await call("POST", "/api/v1/sessions", { title });
        if (created.status !== 201) {
            element("lobby-error").textContent = created.body.error ?? `Couldn't create a session (${created.status}).`;
            element("lobby-error").hidden = false;
            return;
        }
        location.assign(created.body.url);
    });
}

function updateMembers(session: SessionView) {
    currentView = session;
    names = new Map(session.members.map(member => [member.userId, member.name]));
    updateHandButton();
    if (isHost) renderMemberList(session.members);
    const selected = giveUser.value;
    giveUser.replaceChildren(...session.members
        .filter(member => member.userId !== user)
        .map(member => new Option(
            `${member.handRaised ? "\u270b " : ""}${member.name} (${PROVIDERS[providerOf(member.userId)] ?? "?"})${member.online ? "" : ", offline"}`,
            member.userId)));
    if ([...giveUser.options].some(option => option.value === selected)) giveUser.value = selected;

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
    button.textContent = myHandRaised() ? "Lower hand" : "Raise hand";
}

async function setHand(raised: boolean) {
    await call("POST", `/api/v1/sessions/${sessionID}/hand`, { raised });
}

element("hand").addEventListener("click", () => setHand(!myHandRaised()));

// The host's list of people, with whose hand is up and a way to remove someone.
function renderMemberList(members: Member[]) {
    element("member-list").replaceChildren(...members.map(member => {
        const item = document.createElement("li");
        const state = document.createElement("span");
        state.className = "state";
        state.textContent = [member.userId === user ? "you, host" : "", member.online ? "online" : "offline",
            member.handRaised ? "\u270b hand raised" : "", member.userId === currentController ? "has control" : ""]
            .filter(Boolean).join(", ");
        item.append(providerBadge(providerOf(member.userId)), member.name, state);
        if (member.userId !== user) {
            const remove = document.createElement("button");
            remove.textContent = "Remove";
            remove.addEventListener("click", async () => {
                if (!confirm(`Remove ${member.name}? They can't come back unless you invite them.`)) return;
                const removed = await call("POST", `/api/v1/sessions/${sessionID}/remove`, { userId: member.userId });
                if (removed.status === 200) updateMembers(removed.body);
                else showNotice(removed.body.error ?? `Couldn't remove (${removed.status}).`);
            });
            item.append(remove);
        }
        return item;
    }));
}

// The control plane's pushes: the member list changed.
function applyPresence(presence: { users: Member[]; hostAwayEndsAt?: string }) {
    if (!currentView) return;
    updateMembers({ ...currentView, members: presence.users, hostAwayEndsAt: presence.hostAwayEndsAt });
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
    element("share-toggle").addEventListener("click", () => { element("share").hidden = !element("share").hidden; });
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
    if (current.status === 200) updateMembers(current.body);
}

function setUpHostControls() {
    if (!isHost) return;
    element("host-controls").hidden = false;
    setUpSharing();
    giveUser.addEventListener("focus", refreshMembers);
    element("give").addEventListener("click", () => {
        if (giveUser.value) wasm.client_control(Control_Op.Give, pass(encoder.encode(giveUser.value)));
    });
    element("reclaim").addEventListener("click", () => wasm.client_control(Control_Op.Reclaim, 0));
    element("end").addEventListener("click", async () => {
        if (!confirm("End the session for everyone?")) return;
        const ended = await call("DELETE", `/api/v1/sessions/${sessionID}`);
        if (ended.status === 204) finish("You ended the session.");
        else showNotice(ended.body.error ?? `Couldn't end the session (${ended.status}).`);
    });
}

element("copy-link").addEventListener("click", async () => {
    await navigator.clipboard.writeText(location.href).catch(() => {});
    showNotice("Link copied. Anyone who signs in with it can watch, and you can give them control.");
});

// --- start ---

let started = false; // the screen has rendered at least once
let currentView: SessionView | undefined;
let currentController = "";

let ended = false; // shown a final message, so don't reconnect

// Opens the WebSocket. After a reconnect the screen may have missed output, so the client asks for a fresh snapshot.
function connect(connectionUrl: string, reconnecting: boolean) {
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
            if (reconnecting) {
                wasm.client_resync();
                refreshMembers();
            } else {
                wasm.client_init(pass(encoder.encode(user)), isHost ? 1 : 0);
                screen.focus();
            }
            sendSize();
            // Until a snapshot arrives, keep asking: the daemon may still be starting.
            const retry = setInterval(() => {
                if (started) clearInterval(retry);
                else wasm.client_retry();
            }, 2000);
            return;
        }
        if (frame.type === "message" && frame.from === "server" && frame.data?.type === 103) {
            applyPresence(frame.data);
            return;
        }
        if (frame.type === "message" && frame.from === "group" && frame.group === OUT) {
            const data = frame.data;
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
        connect(joined.body.connectionUrl, true);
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
    updateMembers(session);
    element("title-text").textContent = session.title || "teapartty";
    document.title = `${session.title || "Session"} - teapartty`;
    show("session");
    setUpHostControls();
    updateMembers(session);
    // Presence is pushed, so this is only a backstop for a missed push.
    setInterval(refreshMembers, 60000);

    const { instance } = await WebAssembly.instantiateStreaming(fetch("/teapartty.wasm"), imports);
    wasm = instance.exports as unknown as Exports;
    wasm._start();

    status.textContent = session.status === "starting" ? "Starting the session..." : "Connecting...";
    connect(joined.body.connectionUrl, false);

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
}

const me = await fetch("/.auth/me").then(response => response.json()).catch(() => ({}));
const signedIn = me?.clientPrincipal;
const sessionPath = /^\/s\/([a-z2-7]{16})$/.exec(location.pathname);
if (!signedIn) showSignIn();
else if (sessionPath) await joinSession(sessionPath[1]);
else showLobby(signedIn.userDetails);

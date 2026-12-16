// Local emulator of Azure Web PubSub, for local dev. Implements the `json.webpubsub.azure.v1` subprotocol, and the
// parts of the server side the control plane (api/) uses:
// - POST /api/hubs/<hub>/groups/<group>/:send sends JSON to a group as the server (no auth: loopback dev only)
// - POST /api/hubs/<hub>/users/<user>/:closeConnections closes every connection of that user
// - with EVENT_HANDLER_URL (e.g. http://127.0.0.1:8082/api/v1/events/{event}), connected and disconnected events are
//   posted there the way Web PubSub's event handler does
// Without EVENT_HANDLER_URL it does the control plane's job itself: when a user disconnects, it sends a "user left"
// message to their session's `in` group (daemon).
//
// Clients connect to ws://127.0.0.1:<port>/client/hubs/<hub>?user=<id>&role=<role>&role=...
// Default port is 8080, default host is 127.0.0.1
//
// Logs connections, joins, and every protocol message with its fields, and pointer moves (which go between the
// users in a session's pointers group, not to the daemon). Input, Output, and Reject come once per keystroke and
// pointer moves up to 10 times a second, so by default runs of them are summarized instead (one line per sender,
// group, and type, after a second without any or when something else is logged). LOG=debug logs each of those too.

import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

const SUBPROTOCOL = "json.webpubsub.azure.v1";
const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8080);
const VERBOSE = process.env.LOG === "debug";
const EVENT_HANDLER_URL = process.env.EVENT_HANDLER_URL;

// Message type numbers from src/libteapartty/lib.odin
const MESSAGE_TYPE_NAMES: Record<number, string> = {
    1: "input", 2: "resize", 3: "control_request", 4: "snapshot_request", 6: "user_left", 7: "upload", 8: "download",
    100: "output", 101: "snapshot", 102: "control_state", 103: "presence", 104: "reject", 105: "upload_result", 106: "session_ended", 107: "download_part",
};
const CONTROL_OPS: Record<number, string> = { 1: "give", 2: "reclaim" };
const CONTROL_REASONS: Record<number, string> = { 1: "initial", 2: "given", 3: "reclaimed", 4: "controller_left" };
const REJECT_REASONS: Record<number, string> = { 1: "not_controller", 2: "stale_epoch" };
const PROTOCOL_VERSION = 1;
// emulator "creates" this message since this would typically be handled by Azure Functions
const USER_LEFT = Number(Object.keys(MESSAGE_TYPE_NAMES).find(type => MESSAGE_TYPE_NAMES[Number(type)] === "user_left"));

type Connection = {
    id: string;
    userId: string;
    roles: string[];
    groups: Set<string>;
    socket: WebSocket;
};

const groups = new Map<string, Set<Connection>>();
let nextConnectionId = 1;

// Unscoped role grants every group, scoped role only grants own group.
function allowed(connection: Connection, action: "joinLeaveGroup" | "sendToGroup", group: string): boolean {
    return connection.roles.includes(`webpubsub.${action}`) || connection.roles.includes(`webpubsub.${action}.${group}`);
}

function send(connection: Connection, frame: object) {
    connection.socket.send(JSON.stringify(frame));
}

function ack(connection: Connection, ackId: number | undefined, error?: { name: string; message: string }) {
    if (ackId === undefined) return;
    send(connection, error ? { type: "ack", ackId, success: false, error } : { type: "ack", ackId, success: true });
}

// --- logging ---

function print(line: string) {
    console.log(`${new Date().toISOString().slice(11, 23)} ${line}`);
}

function log(line: string) {
    flushSummaries();
    print(line);
}

function bytes(base64: unknown): number {
    return typeof base64 === "string" ? Buffer.from(base64, "base64").length : 0;
}

function size(count: number): string {
    return count < 1024 ? `${count} B` : `${(count / 1024).toFixed(1)} KiB`;
}

// A protocol message's type and the fields worth seeing, e.g. "control_state kieran epoch 3 reclaimed".
// A pointers group message: where the user's mouse is over the terminal, or that it left.
const isPointers = (group: string) => group.endsWith(":pointers");

function describePointer(data: any): string {
    if (data?.gone) return "pointer gone";
    if (typeof data?.x === "number" && typeof data?.y === "number") return `pointer ${data.x.toFixed(1)},${data.y.toFixed(1)}`;
    return "(not a pointer)";
}

function describe(data: any): string {
    const type = data?.type;
    if (type === undefined) return "(not a protocol message)";
    const name = MESSAGE_TYPE_NAMES[type] ?? `type ${type}`;
    switch (name) {
    case "input": return `${name} epoch ${data.epoch} seq ${data.seq} ${size(bytes(data.base64))}`;
    case "output": return `${name} seq ${data.seq} ${size(bytes(data.base64))}`;
    case "reject": return `${name} for ${data.userId} seq ${data.seq} ${REJECT_REASONS[data.reason] ?? data.reason}`;
    case "resize": return `${name} ${data.cols}x${data.rows}`;
    case "control_request": return `${name} ${CONTROL_OPS[data.op] ?? data.op}${data.userId ? ` ${data.userId}` : ""}`;
    case "control_state": return `${name} ${data.controller} epoch ${data.epoch} ${CONTROL_REASONS[data.reason] ?? data.reason}`;
    case "snapshot": return `${name} for ${data.target} seq ${data.seq} ${data.cols}x${data.rows} ${size(bytes(data.base64))}`;
    case "user_left": return `${name} ${data.userId}`;
    case "upload": return `${name} ${data.path} ${size(bytes(data.base64))}`;
    case "upload_result": return `${name} ${data.path} for ${data.userId}: ${data.error || "saved"}`;
    default: return name;
    }
}

// Runs of high-volume messages, summarized: one entry per sender, group, and type (and reject reason).
type Summary = { count: number; firstSeq: number | undefined; lastSeq: number | undefined; bytes: number };
const summaries = new Map<string, Summary>();
let summaryTimer: ReturnType<typeof setTimeout> | undefined;

function summarize(from: string, group: string, data: any) {
    const name = isPointers(group) ? "pointer" : MESSAGE_TYPE_NAMES[data.type];
    const key = name === "reject"
        ? `${from} -> ${group} reject for ${data.userId} ${REJECT_REASONS[data.reason] ?? data.reason}`
        : `${from} -> ${group} ${name}`;
    const summary = summaries.get(key) ?? { count: 0, firstSeq: data.seq, lastSeq: data.seq, bytes: 0 };
    summary.count++;
    summary.lastSeq = data.seq;
    summary.bytes += bytes(data.base64);
    summaries.set(key, summary);
    clearTimeout(summaryTimer);
    summaryTimer = setTimeout(flushSummaries, 1000);
    summaryTimer.unref();
}

function flushSummaries() {
    for (const [key, summary] of summaries) {
        // Pointer moves have no seq.
        if (summary.firstSeq === undefined) {
            print(`${key} x${summary.count}`);
            continue;
        }
        const seqs = summary.firstSeq === summary.lastSeq ? `seq ${summary.firstSeq}` : `seq ${summary.firstSeq}-${summary.lastSeq}`;
        const total = summary.bytes > 0 ? `, ${size(summary.bytes)}` : "";
        print(`${key} x${summary.count} (${seqs}${total})`);
    }
    summaries.clear();
}

function logMessage(from: string, group: string, data: any) {
    if (isPointers(group)) {
        // A pointer leaving is worth its own line, the moves aren't.
        if (!VERBOSE && !data?.gone) summarize(from, group, data);
        else log(`${from} -> ${group} ${describePointer(data)}`);
        return;
    }
    const name = MESSAGE_TYPE_NAMES[data?.type];
    if (!VERBOSE && (name === "input" || name === "output" || name === "reject")) summarize(from, group, data);
    else log(`${from} -> ${group} ${describe(data)}`);
}

// --- the service ---

// Delivers a group message to every connection in the group except, with noEcho, the sender.
function publish(group: string, data: unknown, dataType: string, fromUserId: string, except?: Connection) {
    for (const target of groups.get(group) ?? []) {
        if (target === except) continue;
        send(target, { type: "message", from: "group", group, dataType, data, fromUserId });
    }
}

function join(connection: Connection, group: string) {
    if (!groups.has(group)) groups.set(group, new Set());
    groups.get(group)!.add(connection);
    connection.groups.add(group);
}

function leave(connection: Connection, group: string) {
    groups.get(group)?.delete(connection);
    if (groups.get(group)?.size === 0) groups.delete(group);
    connection.groups.delete(group);
}

function handle(connection: Connection, frame: any) {
    switch (frame?.type) {
    case "joinGroup":
    case "leaveGroup": {
        if (!allowed(connection, "joinLeaveGroup", frame.group)) {
            return ack(connection, frame.ackId, { name: "Forbidden", message: `no permission to join or leave ${frame.group}` });
        }
        if (frame.type === "joinGroup") join(connection, frame.group);
        else leave(connection, frame.group);
        log(`${connection.userId} ${frame.type} ${frame.group}`);
        return ack(connection, frame.ackId);
    }
    case "sendToGroup": {
        if (!allowed(connection, "sendToGroup", frame.group)) {
            return ack(connection, frame.ackId, { name: "Forbidden", message: `no permission to send to ${frame.group}` });
        }
        logMessage(connection.userId, frame.group, frame.data);
        publish(frame.group, frame.data, frame.dataType ?? "json", connection.userId, frame.noEcho ? connection : undefined);
        return ack(connection, frame.ackId);
    }
    case "ping":
        return send(connection, { type: "pong" });
    default:
        // The real service closes the connection on frames it doesn't understand.
        log(`${connection.userId} sent an unsupported frame; closing`);
        connection.socket.close(1008, "unsupported frame");
    }
}

// Emulates Azure Functions disconnect handler that invokes USER_LEFT.
function userLeft(connection: Connection) {
    for (const group of connection.groups) {
        const session = /^s:(.+):out$/.exec(group);
        if (!session) continue;
        const data = { version: PROTOCOL_VERSION, type: USER_LEFT, userId: connection.userId };
        logMessage("(functions)", `s:${session[1]}:in`, data);
        // Sent through the server API, so, as Azure Web PubSub delivers those, a group message with no fromUserId.
        // That's how the daemon tells it apart from anything a user could send (users' messages always have one).
        for (const target of groups.get(`s:${session[1]}:in`) ?? []) {
            send(target, { type: "message", from: "group", group: `s:${session[1]}:in`, dataType: "json", data });
        }
    }
}

// Posts a system event to the event handler, with the CloudEvents headers Web PubSub uses.
async function postEvent(connection: Connection, event: "connected" | "disconnected") {
    if (!EVENT_HANDLER_URL) return;
    const headers = {
        "Content-Type": "application/json",
        "WebHook-Request-Origin": `${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`,
        "ce-specversion": "1.0",
        "ce-type": `azure.webpubsub.sys.${event}`,
        "ce-source": `/hubs/teapartty/client/${connection.id}`,
        "ce-id": `${connection.id}-${event}`,
        "ce-userId": connection.userId,
        "ce-connectionId": connection.id,
        "ce-hub": "teapartty",
        "ce-eventName": event,
    };
    try {
        const response = await fetch(EVENT_HANDLER_URL.replace("{event}", event), {
            method: "POST", headers, body: event === "disconnected" ? JSON.stringify({ reason: "" }) : "{}",
        });
        log(`event ${event} for ${connection.userId} -> ${response.status}`);
    } catch (error) {
        log(`event ${event} for ${connection.userId} failed: ${error}`);
    }
}

const connections = new Set<Connection>();

// The server API: send to group (POST /api/hubs/<hub>/groups/<group>/:send with a JSON body), and close a user's
// connections (POST /api/hubs/<hub>/users/<user>/:closeConnections).
const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    const close = /^\/api\/hubs\/[^/]+\/users\/([^/]+)\/:closeConnections$/.exec(path);
    if (request.method === "POST" && close) {
        const userId = decodeURIComponent(close[1]);
        log(`(server) closing ${userId}'s connections`);
        for (const connection of connections) {
            if (connection.userId === userId) connection.socket.close(4000, "closed by the server");
        }
        response.writeHead(204).end();
        return;
    }
    const match = /^\/api\/hubs\/[^/]+\/groups\/([^/]+)\/:send$/.exec(path);
    if (request.method !== "POST" || !match) {
        response.writeHead(426).end("websocket only\n");
        return;
    }
    const group = decodeURIComponent(match[1]);
    let body = "";
    request.on("data", chunk => { body += chunk; });
    request.on("end", () => {
        let data: unknown;
        try {
            data = JSON.parse(body);
        } catch {
            response.writeHead(400).end("body must be JSON\n");
            return;
        }
        logMessage("(server)", group, data);
        // As Azure Web PubSub delivers the REST API's sends to a group: from the group, with no fromUserId.
        for (const target of groups.get(group) ?? []) {
            send(target, { type: "message", from: "group", group, dataType: "json", data });
        }
        response.writeHead(202).end();
    });
});

const sockets = new WebSocketServer({
    server,
    handleProtocols: protocols => (protocols.has(SUBPROTOCOL) ? SUBPROTOCOL : false),
});

sockets.on("connection", (socket, request) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    const userId = url.searchParams.get("user");
    if (!url.pathname.startsWith("/client/hubs/") || !userId || socket.protocol !== SUBPROTOCOL) {
        socket.close(1008, "expected /client/hubs/<hub>?user=<id> with the json.webpubsub.azure.v1 subprotocol");
        return;
    }

    const connection: Connection = {
        id: `conn-${nextConnectionId++}`,
        userId,
        roles: url.searchParams.getAll("role"),
        groups: new Set(),
        socket,
    };
    connections.add(connection);
    log(`${userId} connected (${connection.id}, roles: ${connection.roles.join(" ") || "none"})`);
    send(connection, { type: "system", event: "connected", userId, connectionId: connection.id });
    postEvent(connection, "connected");

    socket.on("message", raw => {
        let frame: unknown;
        try {
            frame = JSON.parse(raw.toString());
        } catch {
            socket.close(1008, "frames must be JSON");
            return;
        }
        handle(connection, frame);
    });

    socket.on("close", () => {
        connections.delete(connection);
        log(`${userId} disconnected (${connection.id})`);
        if (EVENT_HANDLER_URL) postEvent(connection, "disconnected");
        else userLeft(connection);
        for (const group of [...connection.groups]) leave(connection, group);
    });
});

server.listen(PORT, HOST, () => {
    log(`Web PubSub emulator listening on ws://${HOST}:${PORT}/client/hubs/<hub>${VERBOSE ? " (LOG=debug)" : ""}` +
        (EVENT_HANDLER_URL ? `, events to ${EVENT_HANDLER_URL}` : ""));
});

// Local emulator of Azure Web PubSub, for local dev. Implements the `json.webpubsub.azure.v1` subprotocol. It also
// emulates Azure Functions one realtime job we need, that is, when a user disconnects, send a "user left" message to
// the session's `in` group (daemon).
//
// Clients connect to ws://127.0.0.1:<port>/client/hubs/<hub>?user=<id>&role=<role>&role=...
// Default port is 8080, default host is 127.0.0.1

import { createServer } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";

const SUBPROTOCOL = "json.webpubsub.azure.v1";
const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.PORT ?? 8080);

// Message type numbers from src/libteapartty/lib.odin
const MESSAGE_TYPE_NAMES: Record<number, string> = {
    1: "input", 2: "resize", 3: "control_request", 4: "snapshot_request", 5: "hello", 6: "user_left",
    7: "output", 8: "snapshot", 9: "control_state", 10: "presence", 11: "reject",
};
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

function describe(data: unknown): string {
    const type = (data as { type?: number } | null)?.type;
    return type === undefined ? "" : ` ${MESSAGE_TYPE_NAMES[type] ?? `type ${type}`}`;
}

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
        console.log(`${connection.userId} ${frame.type} ${frame.group}`);
        return ack(connection, frame.ackId);
    }
    case "sendToGroup": {
        if (!allowed(connection, "sendToGroup", frame.group)) {
            return ack(connection, frame.ackId, { name: "Forbidden", message: `no permission to send to ${frame.group}` });
        }
        console.log(`${connection.userId} -> ${frame.group}${describe(frame.data)}`);
        publish(frame.group, frame.data, frame.dataType ?? "json", connection.userId, frame.noEcho ? connection : undefined);
        return ack(connection, frame.ackId);
    }
    case "ping":
        return send(connection, { type: "pong" });
    default:
        // The real service closes the connection on frames it doesn't understand.
        console.log(`${connection.userId} sent an unsupported frame; closing`);
        connection.socket.close(1008, "unsupported frame");
    }
}

// Emulates Azure Functions disconnect handler that invokes USER_LEFT.
function userLeft(connection: Connection) {
    for (const group of connection.groups) {
        const session = /^s:(.+):out$/.exec(group);
        if (!session) continue;
        const data = { version: PROTOCOL_VERSION, type: USER_LEFT, userId: connection.userId };
        console.log(`(functions) ${connection.userId} left -> s:${session[1]}:in user_left`);
        // Sent through the server API, so it arrives `from: "server"` with no fromUserId; that's how
        // the daemon tells it apart from anything a user could send.
        for (const target of groups.get(`s:${session[1]}:in`) ?? []) {
            send(target, { type: "message", from: "server", dataType: "json", data });
        }
    }
}

const server = createServer((_request, response) => {
    response.writeHead(426).end("websocket only\n");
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
    console.log(`${userId} connected (${connection.id}, roles: ${connection.roles.join(" ") || "none"})`);
    send(connection, { type: "system", event: "connected", userId, connectionId: connection.id });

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
        console.log(`${userId} disconnected (${connection.id})`);
        userLeft(connection);
        for (const group of [...connection.groups]) leave(connection, group);
    });
});

server.listen(PORT, HOST, () => {
    console.log(`Web PubSub emulator listening on ws://${HOST}:${PORT}/client/hubs/<hub>`);
});

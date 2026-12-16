// End-to-end checks of the emulator with a daemon and two users, using the same roles Azure Functions will grant.
// Starts its own emulator on a free loopback port.

import { spawn } from "node:child_process";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";

const PORT = 18000 + Math.floor(Math.random() * 1000);
const SESSION = "a1p1p9a9";
const IN = `s:${SESSION}:in`;
const OUT = `s:${SESSION}:out`;

const hub = spawn(process.execPath, ["hub.ts"], { env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "inherit"] });
await new Promise<void>(resolve => hub.stdout!.on("data", chunk => { if (String(chunk).includes("listening")) resolve(); }));
after(() => hub.kill());

// A connected client that queues every frame it receives.
async function connect(user: string, roles: string[]) {
    const query = new URLSearchParams([["user", user], ...roles.map(role => ["role", role])]);
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/client/hubs/teapartty?${query}`, "json.webpubsub.azure.v1");
    const frames: any[] = [];
    const waiters: ((frame: any) => void)[] = [];
    socket.on("message", raw => {
        const frame = JSON.parse(raw.toString());
        const waiter = waiters.shift();
        if (waiter) waiter(frame); else frames.push(frame);
    });
    const next = () => new Promise<any>((resolve, reject) => {
        if (frames.length) return resolve(frames.shift());
        const timer = setTimeout(() => reject(new Error(`${user}: no frame within 2s`)), 2000);
        waiters.push(frame => { clearTimeout(timer); resolve(frame); });
    });
    let ackId = 0;
    const request = (frame: object) => { socket.send(JSON.stringify({ ...frame, ackId: ++ackId })); return next(); };
    assert.equal((await next()).event, "connected");
    return { socket, next, request };
}

const daemon = await connect(`sh:${SESSION}`, [`webpubsub.joinLeaveGroup.${IN}`, `webpubsub.sendToGroup.${OUT}`]);
const userRoles = [`webpubsub.joinLeaveGroup.${OUT}`, `webpubsub.sendToGroup.${IN}`];
const kieran = await connect("kieran", userRoles);
const harry = await connect("harry", userRoles);

test("everyone joins their group", async () => {
    assert.equal((await daemon.request({ type: "joinGroup", group: IN })).success, true);
    assert.equal((await kieran.request({ type: "joinGroup", group: OUT })).success, true);
    assert.equal((await harry.request({ type: "joinGroup", group: OUT })).success, true);
});

test("user input reaches the daemon, stamped with the sender", async () => {
    const input = { version: 1, type: 1, epoch: 1, seq: 1, base64: "bHMK" };
    assert.equal((await kieran.request({ type: "sendToGroup", group: IN, dataType: "json", data: input })).success, true);
    const message = await daemon.next();
    assert.deepEqual(message, { type: "message", from: "group", group: IN, dataType: "json", data: input, fromUserId: "kieran" });
});

test("daemon output reaches every user", async () => {
    const output = { version: 1, type: 100, seq: 1, base64: "aGkK" };
    assert.equal((await daemon.request({ type: "sendToGroup", group: OUT, dataType: "json", data: output })).success, true);
    assert.deepEqual((await kieran.next()).data, output);
    assert.deepEqual((await harry.next()).data, output);
});

test("users can't forge output or read input", async () => {
    const forged = await kieran.request({ type: "sendToGroup", group: OUT, dataType: "json", data: {} });
    assert.equal(forged.success, false);
    assert.equal(forged.error.name, "Forbidden");
    const snoop = await harry.request({ type: "joinGroup", group: IN });
    assert.equal(snoop.success, false);
});

test("a user disconnecting tells the daemon, as a server message", async () => {
    harry.socket.close();
    const message = await daemon.next();
    // As Azure delivers the REST API's group sends: from the group, with no sender.
    assert.equal(message.from, "group");
    assert.equal(message.fromUserId, undefined);
    assert.deepEqual(message.data, { version: 1, type: 6, userId: "harry" });
});

test("connections without the subprotocol are refused", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${PORT}/client/hubs/teapartty?user=eve`);
    const code = await new Promise<number>(resolve => {
        socket.on("close", resolve);
        socket.on("error", () => resolve(-1));
    });
    assert.ok(code === 1008 || code === -1, `closed with ${code}`);
});

test("cleanup", () => {
    daemon.socket.close();
    kieran.socket.close();
});

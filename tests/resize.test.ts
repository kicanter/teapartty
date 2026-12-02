// The PTY follows the host's terminal size.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

async function session(name: string) {
    const port = freePort();
    await startEmulator(port);
    const kieran = await connectUser(port, name, "kieran");
    const harry = await connectUser(port, name, "harry");
    await startDaemon(port, name, "kieran");
    return { kieran, harry };
}

test("a resize from the host changes the PTY size and sends everyone a snapshot", async () => {
    const { kieran, harry } = await session("resize");
    await kieran.send({ type: Type.Resize, cols: 100, rows: 30 });
    const snapshot = await harry.waitForMessage(m => m.type === Type.Snapshot);
    assert.deepEqual([snapshot.target, snapshot.cols, snapshot.rows], ["*", 100, 30]);
    await kieran.type("stty size\r", 1);
    await kieran.waitForOutput("30 100\r\n");
});

test("resizes from anyone but the host, and out-of-range sizes, are ignored", async () => {
    const { kieran, harry } = await session("resize-ignored");
    await harry.send({ type: Type.Resize, cols: 50, rows: 10 });
    await kieran.send({ type: Type.Resize, cols: 5000, rows: 10 });
    await kieran.send({ type: Type.Resize, cols: 1, rows: 10 });
    await kieran.type("stty size\r", 1);
    await kieran.waitForOutput("32 120\r\n");
    assert.ok(!kieran.messages.some(m => m.type === Type.Snapshot));
});

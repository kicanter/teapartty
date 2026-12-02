// Late joiners: a snapshot of the current terminal, plus who has control.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

test("a user who joins late gets a snapshot that lines up with the output seq, and the control state", async () => {
    const port = freePort();
    await startEmulator(port);
    const kieran = await connectUser(port, "late", "kieran");
    await startDaemon(port, "late", "kieran");
    await kieran.type("echo before-harry\r", 1);
    await kieran.waitForOutput("before-harry\r\n");
    await new Promise(resolve => setTimeout(resolve, 200)); // let the prompt's output arrive too

    const harry = await connectUser(port, "late", "harry");
    await harry.send({ type: Type.Snapshot_Request });
    const snapshot = await harry.waitForMessage(m => m.type === Type.Snapshot);
    const lastOutput = Math.max(...kieran.messages.filter(m => m.type === Type.Output).map(m => m.seq));
    assert.equal(snapshot.target, "harry");
    assert.equal(snapshot.seq, lastOutput);
    assert.equal(snapshot.cols, 120);
    assert.equal(snapshot.rows, 32);
    assert.ok(Buffer.from(snapshot.base64, "base64").length > 0);

    const state = await harry.waitForMessage(m => m.type === Type.Control_State);
    assert.deepEqual([state.controller, state.epoch], ["kieran", 1]);

    // Output after the snapshot continues the same seq.
    await kieran.type("echo after-snapshot\r", 1);
    await harry.waitForOutput("after-snapshot\r\n");
    const next = harry.messages.find(m => m.type === Type.Output);
    assert.equal(next.seq, snapshot.seq + 1);
});

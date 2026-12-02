// Tests controller locking (who may type) i.e. the controller with the current epoch. Only the host changes control.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

const Reason = { Initial: 1, Given: 2, Reclaimed: 3, Controller_Left: 4 };
const RejectReason = { Not_Controller: 1, Stale_Epoch: 2 };
const Op = { Give: 1, Reclaim: 2 };

async function session(name: string) {
    const port = freePort();
    await startEmulator(port);
    // Connect before the daemon starts so the initial control state isn't missed.
    const kieran = await connectUser(port, name, "kieran");
    const harry = await connectUser(port, name, "harry");
    const daemon = await startDaemon(port, name, "kieran");
    return { port, kieran, harry, daemon };
}

const controlState = (epoch: number) => (m: any) => m.type === Type.Control_State && m.epoch === epoch;

test("the session starts with the host in control at epoch 1", async () => {
    const { kieran } = await session("initial");
    const state = await kieran.waitForMessage(controlState(1));
    assert.deepEqual(state, { version: 1, type: Type.Control_State, controller: "kieran", epoch: 1, reason: Reason.Initial });
});

test("input from someone without control is rejected and never reaches the shell", async () => {
    const { kieran, harry } = await session("not-controller");
    await harry.type("echo harry-was-here\r", 1);
    const reject = await harry.waitForMessage(m => m.type === Type.Reject);
    assert.deepEqual(reject, { version: 1, type: Type.Reject, userId: "harry", seq: harry.lastSeq(), reason: RejectReason.Not_Controller });
    await kieran.type("echo kieran-check\r", 1);
    await kieran.waitForOutput("kieran-check\r\n");
    assert.ok(!kieran.output().includes("harry-was-here"));
});

test("input with an old epoch is rejected as stale", async () => {
    const { kieran, harry } = await session("stale");
    await kieran.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });   // epoch 2
    await kieran.waitForMessage(controlState(2));
    await kieran.send({ type: Type.Control_Request, op: Op.Reclaim });               // epoch 3
    await kieran.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });   // epoch 4
    await harry.waitForMessage(controlState(4));
    await harry.type("echo stale\r", 2);
    const reject = await harry.waitForMessage(m => m.type === Type.Reject);
    assert.equal(reject.reason, RejectReason.Stale_Epoch);
    assert.equal(reject.seq, harry.lastSeq());
});

test("the host gives control, the new controller types, and the host takes it back", async () => {
    const { kieran, harry } = await session("give");
    await kieran.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });
    const given = await harry.waitForMessage(controlState(2));
    assert.equal(given.controller, "harry");
    assert.equal(given.reason, Reason.Given);

    await harry.type("echo typed-by-$((1+1))-harry\r", 2);
    await kieran.waitForOutput("typed-by-2-harry");
    await kieran.type("echo host-while-not-controller\r", 2);
    assert.equal((await kieran.waitForMessage(m => m.type === Type.Reject)).reason, RejectReason.Not_Controller);

    await kieran.send({ type: Type.Control_Request, op: Op.Reclaim });
    const reclaimed = await harry.waitForMessage(controlState(3));
    assert.equal(reclaimed.controller, "kieran");
    assert.equal(reclaimed.reason, Reason.Reclaimed);
    await kieran.type("echo host-again\r", 3);
    await kieran.waitForOutput("host-again\r\n");
});

test("only the host can change control", async () => {
    const { kieran, harry } = await session("host-only");
    await harry.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });
    await kieran.type("echo marker\r", 1); // anything after harry's request, to know it was handled
    await kieran.waitForOutput("marker\r\n");
    assert.ok(!kieran.messages.some(controlState(2)));
});

test("control returns to the host when the controller leaves", async () => {
    const { kieran, harry } = await session("controller-left");
    await kieran.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });
    await kieran.waitForMessage(controlState(2));
    await harry.close();
    const state = await kieran.waitForMessage(controlState(3));
    assert.equal(state.controller, "kieran");
    assert.equal(state.reason, Reason.Controller_Left);
});

test("a user can't fake someone else leaving", async () => {
    const { kieran, harry } = await session("fake-left");
    await kieran.send({ type: Type.Control_Request, op: Op.Give, userId: "harry" });
    await kieran.waitForMessage(controlState(2));
    await kieran.send({ type: Type.User_Left, userId: "harry" }); // from a user, not the server
    await harry.type("echo harry-still-in-control\r", 2);
    await kieran.waitForOutput("harry-still-in-control\r\n");
    assert.ok(!kieran.messages.some(controlState(3)));
});

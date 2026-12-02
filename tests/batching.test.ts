// Ensure PTY output is batched, at most 32 KiB per Output, published within ~16 ms of the first byte.

import { test } from "node:test";
import assert from "node:assert/strict";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

test("a burst of output arrives complete and in order, batched into Outputs of at most 32 KiB", async () => {
    const port = freePort();
    await startEmulator(port);
    const kieran = await connectUser(port, "burst", "kieran");
    await startDaemon(port, "burst", "kieran");
    await kieran.type("seq 1 50000; echo burst-$((1+1))-done\r", 1); // the marker only appears once the command runs
    await kieran.waitForOutput("burst-2-done\r\n", 15000);

    const outputs = kieran.messages.filter(m => m.type === Type.Output);
    const sizes = outputs.map(m => Buffer.from(m.base64, "base64").length);
    assert.ok(Math.max(...sizes) <= 32 * 1024, `largest Output was ${Math.max(...sizes)} bytes`);
    assert.ok(Math.max(...sizes) > 4096, "no Output coalesced more than one 4 KiB read");
    outputs.forEach((m, i) => assert.equal(m.seq, outputs[0].seq + i, "seq has a gap or is out of order"));
    // The shell prints escape sequences (e.g. the end of bracketed paste) and carriage returns right before the
    // command's output.
    const text = kieran.output().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
    const lines = text.split("\n").map(line => line.replace(/\r/g, "")).filter(line => /^\d+$/.test(line));
    assert.equal(lines.length, 50000);
    assert.equal(lines.at(-1), "50000");
});

test("a small output still arrives promptly", async () => {
    const port = freePort();
    await startEmulator(port);
    const kieran = await connectUser(port, "prompt", "kieran");
    await startDaemon(port, "prompt", "kieran");
    await new Promise(resolve => setTimeout(resolve, 1000)); // idle, nothing pending
    const start = Date.now();
    await kieran.type("echo quick-$((2+2))\r", 1);
    await kieran.waitForOutput("quick-4\r\n", 1000);
    assert.ok(Date.now() - start < 250, `took ${Date.now() - start} ms`);
});

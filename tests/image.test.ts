// The session image (sandbox/), run with Docker against the emulator. Skipped unless SESSION_IMAGE names a built image
// (sandbox/build.sh), and needs Docker, so run it on the host rather than in the dev container:
//   SESSION_IMAGE=teapartty-session:dev node --test image.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { connectUser, daemonUrl, exited, freePort, startEmulator, track, until } from "./harness.ts";

const image = process.env.SESSION_IMAGE;

test("the shell runs as an unprivileged user that can't read the daemon's token", { skip: !image && "set SESSION_IMAGE" }, async () => {
    const port = freePort();
    await startEmulator(port);
    const session = "image";
    const container = track(spawn("docker", [
        "run", "--rm", "--network", "host",
        "-e", `WEBPUBSUB_URL=${daemonUrl(port, session)}`, "-e", `SESSION_ID=${session}`, "-e", "HOST_USER_ID=kieran",
        image!,
    ], { stdio: ["ignore", "pipe", "pipe"] }));
    let log = "";
    container.stdout!.on("data", chunk => { log += chunk; });
    container.stderr!.on("data", chunk => { log += chunk; });
    await until(() => log.includes("shell pid"), 30000, () => `daemon didn't start:\n${log}`);

    const kieran = await connectUser(port, session, "kieran");
    await kieran.type("echo who=$(id -un):$(id -u) done-$((1+1))\r", 1);
    await kieran.waitForOutput("done-2");
    assert.match(kieran.output(), /who=teapartty:1000 done-2/);

    // Every process environment the shell can read: none of them has the token.
    await kieran.type("echo leaks=$(cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -c '^WEBPUBSUB_URL=') done-$((2+2))\r", 1);
    await kieran.waitForOutput("done-4");
    assert.match(kieran.output(), /leaks=0 done-4/);

    // The PTY is the user's, so programs that reopen the terminal still can.
    await kieran.type("echo reopen=$(echo ok > $(tty) && echo yes) done-$((3+3))\r", 1);
    await kieran.waitForOutput("done-6");
    assert.match(kieran.output(), /reopen=yes done-6/);

    await kieran.type("exit\r", 1);
    assert.equal(await exited(container, 15000), 0, log);
});

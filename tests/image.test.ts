// The session image (sandbox/), run with Docker against the emulator. Skipped unless SESSION_IMAGE names a built image
// (sandbox/build.sh), and needs Docker, so run it on the host rather than in the dev container:
//   SESSION_IMAGE=teapartty-session:dev node --test image.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { connectUser, daemonUrl, exited, freePort, startEmulator, track, until } from "./harness.ts";

const image = process.env.SESSION_IMAGE;

test("the shell runs as a user with sudo that, even as root, can't read the daemon's token", { skip: !image && "set SESSION_IMAGE" }, async () => {
    const port = freePort();
    await startEmulator(port);
    const session = "image";
    const container = track(spawn("docker", [
        "run", "--rm", "--network", "host",
        // A stand-in token (the emulator ignores it), so a leak would show.
        "-e", `WEBPUBSUB_URL=${daemonUrl(port, session)}&access_token=secret-marker-42`, "-e", `SESSION_ID=${session}`, "-e", "HOST_USER_ID=kieran",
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

    // The user has sudo, and even as root the daemon's token is out of reach: its environment block has it scrubbed,
    // and the daemon is non-dumpable, so root without CAP_SYS_PTRACE (containers don't get it) can't read its memory.
    await kieran.type("echo root=$(sudo -n id -u) done-$((4+4))\r", 1);
    await kieran.waitForOutput("done-8");
    assert.match(kieran.output(), /root=0 done-8/);
    const daemonPid = "$(grep -l '^teaparttyd$' /proc/[0-9]*/comm | head -1 | cut -d/ -f3)";
    await kieran.type(`echo env=$(sudo -n cat /proc/${daemonPid}/environ 2>/dev/null | tr '\\0' '\\n' | grep -c 'secret-marker-42') done-$((5+5))\r`, 1);
    await kieran.waitForOutput("done-10");
    assert.match(kieran.output(), /env=0 done-10/);
    await kieran.type(`echo mem=$(sudo -n head -c 1 /proc/${daemonPid}/mem 2>&1 | grep -c 'Permission denied\\|Input/output') done-$((6+6))\r`, 1);
    await kieran.waitForOutput("done-12");
    assert.match(kieran.output(), /mem=1 done-12/);
    await kieran.type(`echo leaks=$(sudo -n sh -c 'cat /proc/[0-9]*/environ 2>/dev/null' | tr '\\0' '\\n' | grep -c 'secret-marker-42') done-$((7+7))\r`, 1);
    await kieran.waitForOutput("done-14");
    assert.match(kieran.output(), /leaks=0 done-14/);

    // The PTY is the user's, so programs that reopen the terminal still can.
    await kieran.type("echo reopen=$(echo ok > $(tty) && echo yes) done-$((3+3))\r", 1);
    await kieran.waitForOutput("done-6");
    assert.match(kieran.output(), /reopen=yes done-6/);

    await kieran.type("exit\r", 1);
    assert.equal(await exited(container, 15000), 0, log);
});

// Images of a host's own, set up the way Container Instances runs them (api/aci.go): the session image copies its
// daemon bundle (/opt/teapartty) into a shared volume, and the daemon starts from there through its own dynamic loader,
// so it runs whatever the image's libc (alpine's is musl) and whatever shell it has.
const OWN_IMAGES = (process.env.OWN_IMAGES ?? "alpine:3 python:3.13-slim").split(/\s+/).filter(Boolean);
for (const ownImage of OWN_IMAGES) {
    test(`the daemon runs in an image of the host's own: ${ownImage}`, { skip: !image && "set SESSION_IMAGE" }, async () => {
        const volume = `teapartty-test-${process.pid}-${ownImage.replace(/[^a-z0-9]/g, "-")}`;
        execFileSync("docker", ["volume", "create", volume]);
        try {
            execFileSync("docker", ["run", "--rm", "-v", `${volume}:/teapartty`, "--entrypoint", "cp", image!,
                "-a", "/opt/teapartty/.", "/teapartty/"]);
            const port = freePort();
            await startEmulator(port);
            const session = "own";
            const container = track(spawn("docker", [
                "run", "--rm", "--network", "host", "-v", `${volume}:/teapartty`,
                "-e", `WEBPUBSUB_URL=${daemonUrl(port, session)}`, "-e", `SESSION_ID=${session}`, "-e", "HOST_USER_ID=kieran",
                "-e", "SESSION_DIR=/workspace", "-e", "TEAPARTTY_CA_BUNDLE=/teapartty/ca-certificates.crt",
                "--entrypoint", "/teapartty/lib/ld-linux-x86-64.so.2", ownImage,
                "--library-path", "/teapartty/lib", "/teapartty/bin/teaparttyd",
            ], { stdio: ["ignore", "pipe", "pipe"] }));
            let log = "";
            container.stdout!.on("data", chunk => { log += chunk; });
            container.stderr!.on("data", chunk => { log += chunk; });
            await until(() => log.includes("shell pid"), 120000, () => `daemon didn't start:\n${log}`);

            const kieran = await connectUser(port, session, "kieran");
            await kieran.type("echo here=$(pwd):$(id -u) done-$((1+1))\r", 1);
            await kieran.waitForOutput("done-2");
            assert.match(kieran.output(), /here=\/workspace:[0-9]+ done-2/);
            await kieran.type("exit\r", 1);
            assert.equal(await exited(container, 15000), 0, log);
        } finally {
            execFileSync("docker", ["volume", "rm", "-f", volume]);
        }
    });
}

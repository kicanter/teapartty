// teaparttyd in session mode, over the Web PubSub emulator.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { DAEMON, connectUser, daemonUrl, exited, freePort, startDaemon, startEmulator, track } from "./harness.ts";

test("input from the host reaches the shell and its output comes back", async () => {
    const port = freePort();
    await startEmulator(port);
    const daemon = await startDaemon(port, "relay", "kieran");
    const kieran = await connectUser(port, "relay", "kieran");

    await kieran.type("echo hello-$((6*7))\r", 1);
    await kieran.waitForOutput("hello-42");

    await kieran.type("exit\r", 1);
    assert.equal(await exited(daemon.process), 0, daemon.log());
});

test("bad arguments and missing config exit with Usage (2)", async () => {
    const bogus = track(spawn(DAEMON, ["--bogus"], { stdio: "ignore" }));
    assert.equal(await exited(bogus), 2);

    const env = { ...process.env };
    delete env.WEBPUBSUB_URL;
    const unconfigured = track(spawn(DAEMON, [], { env, stdio: "ignore" }));
    assert.equal(await exited(unconfigured), 2);
});

test("an unreachable Web PubSub exits with Connect_Failed (5)", async () => {
    const port = freePort(); // nothing listening
    const daemon = track(spawn(DAEMON, [], {
        env: { ...process.env, WEBPUBSUB_URL: daemonUrl(port, "nowhere"), SESSION_ID: "nowhere", HOST_USER_ID: "kieran" },
        stdio: "ignore",
    }));
    assert.equal(await exited(daemon), 5);
});

test("losing the connection mid-session exits with Connection_Lost (7)", async () => {
    const port = freePort();
    const emulator = await startEmulator(port);
    const daemon = await startDaemon(port, "lost", "kieran");
    emulator.kill("SIGKILL");
    assert.equal(await exited(daemon.process), 7, daemon.log());
});

const hasZsh = spawnSync("sh", ["-c", "command -v zsh"]).status === 0;

test("the shell is zsh by default, SESSION_SHELL picks another, and a bad one exits with Usage (2)", { skip: !hasZsh && "zsh isn't installed" }, async () => {
    const port = freePort();
    await startEmulator(port);

    const zsh = await startDaemon(port, "default-shell", "kieran", { SESSION_SHELL: "" }); // empty means unset
    const kieran = await connectUser(port, "default-shell", "kieran");
    await kieran.type("echo zsh=${ZSH_VERSION:+yes}-$((1+1))\r", 1);
    await kieran.waitForOutput("zsh=yes-2");
    await kieran.type("exit\r", 1);
    assert.equal(await exited(zsh.process), 0, zsh.log());

    const bash = await startDaemon(port, "bash-shell", "kieran", { SESSION_SHELL: "bash" });
    assert.match(bash.log(), /shell pid \d+ \(\/\S+\/bash\)/);
    const host = await connectUser(port, "bash-shell", "kieran");
    await host.type("echo bash=${BASH_VERSION:+yes}-$((2+2))\r", 1);
    await host.waitForOutput("bash=yes-4");
    await host.type("exit\r", 1);
    assert.equal(await exited(bash.process), 0, bash.log());

    const missing = track(spawn(DAEMON, [], {
        env: { ...process.env, WEBPUBSUB_URL: daemonUrl(port, "nowhere"), SESSION_ID: "nowhere", HOST_USER_ID: "kieran", SESSION_SHELL: "no-such-shell" },
        stdio: "ignore",
    }));
    assert.equal(await exited(missing), 2);
});

test("the shell doesn't get the daemon's settings, so its Web PubSub token stays out of reach", async () => {
    const port = freePort();
    await startEmulator(port);
    const daemon = await startDaemon(port, "no-token", "kieran", { SESSION_SHELL: "bash" });
    const kieran = await connectUser(port, "no-token", "kieran");
    await kieran.type('echo "env: ${WEBPUBSUB_URL:-none} ${SESSION_ID:-none} ${HOST_USER_ID:-none} ${SESSION_SHELL:-none} term=$TERM" end-$((1+1))\r', 1);
    await kieran.waitForOutput("end-2");
    assert.match(kieran.output(), /env: none none none none term=xterm-256color end-2/);
    await kieran.type("exit\r", 1);
    assert.equal(await exited(daemon.process), 0, daemon.log());
});

test("the shell gets the host's name and a short session id for its prompt, and only if they're safe", async () => {
    const port = freePort();
    await startEmulator(port);
    const check = async (session: string, hostName: string) => {
        const daemon = await startDaemon(port, session, "kieran", { SESSION_SHELL: "bash", HOST_NAME: hostName });
        const kieran = await connectUser(port, session, "kieran");
        await kieran.type('echo "prompt: ${TEAPARTTY_USER:-none} ${TEAPARTTY_SESSION:-none} ${HOST_NAME:-none}" end-$((1+1))\r', 1);
        await kieran.waitForOutput("end-2");
        const line = /prompt: (\S+) (\S+) (\S+) end-2/.exec(kieran.output());
        await kieran.type("exit\r", 1);
        assert.equal(await exited(daemon.process), 0, daemon.log());
        return line?.slice(1);
    };
    // HOST_NAME itself stays the daemon's, like its other settings.
    assert.deepEqual(await check("k3p9xqabc", "kieran.c"), ["kieran.c", "k3p9xq", "none"]);
    // A name that could inject prompt escapes (% for zsh, \ for bash) isn't passed on at all.
    assert.deepEqual(await check("k3p9xqdef", "a%F{red}b"), ["none", "k3p9xq", "none"]);
});

test("SESSION_UID and SESSION_GID must be numbers, and switching to another user needs root (Usage, 2)", async () => {
    const run = (env: Record<string, string>) => exited(track(spawn(DAEMON, [], {
        env: { ...process.env, WEBPUBSUB_URL: daemonUrl(freePort(), "nowhere"), SESSION_ID: "nowhere", HOST_USER_ID: "kieran", ...env },
        stdio: "ignore",
    })));
    assert.equal(await run({ SESSION_UID: "abc", SESSION_GID: "1000" }), 2);
    assert.equal(await run({ SESSION_UID: "1000" }), 2); // GID missing
    if (process.getuid!() !== 0) assert.equal(await run({ SESSION_UID: "12345", SESSION_GID: "12345" }), 2);
    // Its own uid and gid need no switch, so it gets as far as connecting (nothing is listening: Connect_Failed, 5).
    assert.equal(await run({ SESSION_UID: String(process.getuid!()), SESSION_GID: String(process.getgid!()) }), 5);
});

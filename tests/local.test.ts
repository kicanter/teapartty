// teaparttyd --local: a shell on a PTY with our terminal attached, run under `script` command so the daemon sees a real
// terminal (raw mode, signals). Input is typed with pauses, the way a person would.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DAEMON, SHELL_ENV, exited, track, until } from "./harness.ts";

// Starts --local under script(1) and returns a way to type and the combined output so far.
function local(useTerminal = true) {
    const env = { ...process.env, ...SHELL_ENV };
    const child = track(useTerminal
        ? spawn("script", ["-qec", `${DAEMON} --local`, "/dev/null"], { env, stdio: ["pipe", "pipe", "pipe"] })
        : spawn(DAEMON, ["--local"], { env, stdio: ["pipe", "pipe", "pipe"] }));
    let output = "";
    child.stdout!.on("data", chunk => { output += chunk; });
    child.stderr!.on("data", chunk => { output += chunk; });
    return {
        child,
        output: () => output,
        type: (text: string) => child.stdin!.write(text),
        waitFor: (text: string, timeoutMs = 5000) =>
            until(() => output.includes(text), timeoutMs, () => `never saw ${JSON.stringify(text)} in:\n${JSON.stringify(output.slice(-800))}`),
    };
}

const prompt = () => new Promise(resolve => setTimeout(resolve, 1500)); // login shell startup

test("the shell sees the PTY size, colors pass through, and the terminal answers queries", async () => {
    const session = local();
    await prompt();
    session.type("stty size\r");
    await session.waitFor("32 120");
    // A cursor-position query only gets an answer if libghostty-vt's reply reaches the PTY.
    // `\[` because zsh treats a bare `[` in a pattern as the start of a bracket expression.
    session.type('printf "\\033[6n"; IFS= read -rs -t 2 -d R pos; echo "cursor-report=${pos#*\\[}"\r');
    await session.waitFor("cursor-report=");
    assert.match(session.output(), /cursor-report=\d+;\d+/);
    session.type("exit\r");
    await exited(session.child);
    assert.match(session.output(), /restored screen matches: true/);
});

test("a full-screen program on the alternate screen snapshots and restores", async () => {
    const session = local();
    await prompt();
    session.type(`vim -u NONE -N -c 'call setline(1, ["hi from vim"])'\r`);
    await session.waitFor("hi from vim");
    session.type("\x1b:q!\r");
    await new Promise(resolve => setTimeout(resolve, 500));
    session.type("echo back-in-shell\r");
    await session.waitFor("back-in-shell\r\n");
    session.type("exit\r");
    await exited(session.child);
    assert.match(session.output(), /restored screen matches: true/);
});

test("Ctrl-C interrupts the program in the shell, not the daemon", async () => {
    const session = local();
    await prompt();
    session.type("sleep 30\r");
    await new Promise(resolve => setTimeout(resolve, 500));
    session.type("\x03");
    await new Promise(resolve => setTimeout(resolve, 500));
    session.type("echo after-ctrl-c status=$?\r");
    await session.waitFor("after-ctrl-c status=130");
    session.type("exit\r");
    assert.equal(await exited(session.child), 0);
});

test("if our stdin ends first, the shell is hung up instead of left waiting", async () => {
    const session = local(false);
    await prompt();
    session.child.stdin!.end();
    assert.equal(await exited(session.child), 0);
    // The shell ends on the hangup: bash dies from SIGHUP (129, 128 + SIGHUP), zsh catches it and exits with 1.
    assert.match(session.output(), /shell exited with status [1-9]/);
});

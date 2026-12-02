// The browser client (web/ + teapartty.wasm) in headless Chromium, against teaparttyd over the emulator. Needs
// `make web` and Chromium (CHROMIUM, default /usr/bin/chromium).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { exited, freePort, startDaemon, startEmulator, track, until } from "./harness.ts";

const SERVER = fileURLToPath(new URL("../web/serve.ts", import.meta.url));

async function startWebServer(port: number) {
    const server = track(spawn(process.execPath, [SERVER], {
        env: { ...process.env, HOST: "127.0.0.1", WEB_PORT: String(port) },
        stdio: ["ignore", "pipe", "inherit"],
    }));
    let log = "";
    server.stdout!.on("data", chunk => { log += chunk; });
    await until(() => log.includes("serving"), 5000, () => "web server didn't start");
}

let browser: Browser | undefined;
after(() => browser?.close());

type Setup = { open: (user: string, width?: number, height?: number) => Promise<Page>; daemon: Awaited<ReturnType<typeof startDaemon>> };

async function setup(session: string): Promise<Setup> {
    const pubsubPort = freePort();
    const webPort = freePort();
    await startEmulator(pubsubPort);
    await startWebServer(webPort);
    const daemon = await startDaemon(pubsubPort, session, "kieran");
    browser ??= await puppeteer.launch({
        executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
        args: ["--no-sandbox", "--headless=new"], // no user namespaces in the container for Chromium's sandbox
    });
    const open = async (user: string, width = 900, height = 600) => {
        const page = await browser!.newPage();
        await page.setViewport({ width, height });
        page.on("pageerror", error => console.error(`${user} page error:`, error));
        page.on("console", message => { if (message.type() === "error") console.error(`${user} console:`, message.text()); });
        const query = new URLSearchParams({ session, user, host: "kieran", pubsub: `ws://127.0.0.1:${pubsubPort}` });
        await page.goto(`http://127.0.0.1:${webPort}/?${query}`);
        await page.waitForFunction(() => document.getElementById("status")!.textContent!.includes("control"));
        return page;
    };
    return { open, daemon };
}

const screenText = (page: Page) => page.$eval("#terminal", element => element.textContent ?? "");
const statusText = (page: Page) => page.$eval("#status", element => element.textContent ?? "");

// Chromium throttles hidden tabs (no animation frames, so no rendering) and can freeze them, so bring a tab to the
// front before using it.
async function waitForScreen(page: Page, text: string, timeoutMs = 5000) {
    await page.bringToFront();
    try {
        await page.waitForFunction(
            (wanted: string) => document.getElementById("terminal")!.textContent!.includes(wanted),
            { timeout: timeoutMs }, text);
    } catch {
        assert.fail(`never saw ${JSON.stringify(text)} on screen:\n${await screenText(page)}`);
    }
}

async function waitForStatus(page: Page, text: string) {
    await page.bringToFront();
    try {
        await page.waitForFunction(
            (wanted: string) => document.getElementById("status")!.textContent!.includes(wanted), { timeout: 5000 }, text);
    } catch {
        assert.fail(`status never said ${JSON.stringify(text)}: ${await statusText(page)}`);
    }
}

async function typeLine(page: Page, text: string) {
    await page.bringToFront();
    await page.focus("#screen");
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
}

test("typing in the host's tab runs in the shell, and colors render as styled HTML", async () => {
    const { open, daemon } = await setup("browser-typing");
    const kieran = await open("kieran");
    await waitForStatus(kieran, "You have control");
    await typeLine(kieran, "printf '\\033[31mred-%s\\033[0m\\n' $((40+2))");
    await waitForScreen(kieran, "red-42");
    const styled = await kieran.$$eval("#terminal div div", elements =>
        elements.filter(element => element.textContent!.includes("red-42")).map(element => element.getAttribute("style")));
    assert.ok(styled.some(style => style?.includes("color")), `red-42 isn't styled: ${JSON.stringify(styled)}`);

    // Ctrl-C reaches the shell as ^C.
    await typeLine(kieran, "sleep 30");
    await new Promise(resolve => setTimeout(resolve, 300));
    await kieran.keyboard.down("Control");
    await kieran.keyboard.press("c");
    await kieran.keyboard.up("Control");
    await typeLine(kieran, "echo status-$?");
    await waitForScreen(kieran, "status-130");

    await typeLine(kieran, "exit");
    assert.equal(await exited(daemon.process), 0, daemon.log());
});

test("a late joiner sees the screen, can't type until given control, and leaving returns control", async () => {
    const { open, daemon } = await setup("browser-control");
    const kieran = await open("kieran");
    await typeLine(kieran, "echo before-harry-$((1+1))");
    await waitForScreen(kieran, "before-harry-2");

    // Harry's screen comes from a snapshot: they weren't there when it was printed.
    const harry = await open("harry");
    await waitForScreen(harry, "before-harry-2");
    await waitForStatus(harry, "kieran has control");

    await typeLine(harry, "echo from-harry");
    await harry.waitForSelector("#notice:not([hidden])", { timeout: 5000 });
    assert.match(await harry.$eval("#notice", element => element.textContent!), /don't have control/);

    // Kieran gives control to Harry, through the host controls.
    await kieran.bringToFront();
    await kieran.type("#give-user", "harry");
    await kieran.click("#give");
    await waitForStatus(harry, "You have control (given)");
    await waitForStatus(kieran, "harry has control");
    await typeLine(harry, "echo harry-typed-$((3*3))");
    await waitForScreen(kieran, "harry-typed-9");
    await waitForScreen(harry, "harry-typed-9");
    assert.ok(!(await screenText(kieran)).includes("from-harry\r"), "rejected input reached the shell");

    // Kieran's own typing is now rejected.
    await typeLine(kieran, "echo from-kieran");
    await kieran.waitForSelector("#notice:not([hidden])", { timeout: 5000 });

    // Harry closes their tab and control returns to Kieran.
    await harry.close();
    await waitForStatus(kieran, "You have control (controller left)");
    await typeLine(kieran, "echo kieran-again-$((5+5))");
    await waitForScreen(kieran, "kieran-again-10");

    await typeLine(kieran, "exit");
    assert.equal(await exited(daemon.process), 0, daemon.log());
});

test("the PTY takes the host's window size, not a guest's", async () => {
    const { open, daemon } = await setup("browser-size");
    const kieran = await open("kieran", 700, 400);
    const expected = await kieran.evaluate(() => {
        const probe = document.getElementById("probe")!.getBoundingClientRect();
        const screen = document.getElementById("screen")!;
        const cellWidth = probe.width / 10;
        return `${Math.floor(screen.clientHeight / probe.height)} ${Math.floor(screen.clientWidth / cellWidth)}`;
    });
    await until(() => daemon.log().includes("resized from"), 5000, () => `no resize:\n${daemon.log()}`);

    await open("harry", 1400, 900); // a guest with a bigger window doesn't change it
    await typeLine(kieran, "stty size");
    await waitForScreen(kieran, `\n${expected}`);

    await typeLine(kieran, "exit");
    assert.equal(await exited(daemon.process), 0, daemon.log());
});

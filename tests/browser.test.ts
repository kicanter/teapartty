// The page and client (web/ + teapartty.wasm) in headless Chromium, against the whole local stack: dev sign-in, the
// control plane in local mode starting a daemon per session, and the emulator. Needs `make dev web` and Chromium
// (CHROMIUM, default /usr/bin/chromium).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import puppeteer, { type Browser, type Page, type ElementHandle } from "puppeteer-core";
import { startStack, until, type Stack } from "./harness.ts";

let browser: Browser | undefined;
after(() => browser?.close());

async function launch(): Promise<Browser> {
    browser ??= await puppeteer.launch({
        executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
        // No user namespaces in the container for Chromium's sandbox. Software WebGL, since there's no GPU.
        args: ["--no-sandbox", "--headless=new", "--enable-unsafe-swiftshader"],
    });
    return browser;
}

// A user in their own browser context (their own cookies), signed in with the dev sign-in and sent to `path`.
async function signIn(stack: Stack, name: string, path: string, width = 900, height = 600): Promise<Page> {
    const context = await (await launch()).createBrowserContext();
    const page = await context.newPage();
    await page.setViewport({ width, height });
    page.on("pageerror", error => console.error(`${name} page error:`, error));
    page.on("console", message => { if (message.type() === "error") console.error(`${name} console:`, message.text()); });
    page.on("dialog", dialog => dialog.accept());
    const query = new URLSearchParams({ name, post_login_redirect_uri: path });
    await page.goto(`${stack.webURL}/.auth/login/github?${query}`);
    return page;
}

// Turns on link sharing for the host's session, so anyone signed in can join.
async function allowEveryone(page: Page) {
    const status = await page.evaluate(() => fetch(location.pathname.replace("/s/", "/api/v1/sessions/") + "/access", {
        method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ linkSharing: true, invited: [] }),
    }).then(response => response.status));
    assert.equal(status, 200);
}

// Signs in, creates a session from the lobby, waits until the shell is up, and (unless told not to) turns on link
// sharing so the test's other users can join.
async function host(stack: Stack, name: string, width?: number, height?: number, shareLink = true): Promise<{ page: Page; path: string }> {
    const page = await signIn(stack, name, "/", width, height);
    await page.waitForSelector("#lobby:not([hidden])");
    await page.type("#title", "test session");
    await Promise.all([page.waitForNavigation(), page.click("#create button")]);
    const path = new URL(page.url()).pathname;
    assert.match(path, /^\/s\/[a-z2-7]{16}$/);
    await waitForStatus(page, "You have control");
    if (shareLink) await allowEveryone(page);
    return { page, path };
}

async function join(stack: Stack, name: string, path: string, width?: number, height?: number): Promise<Page> {
    const page = await signIn(stack, name, path, width, height);
    await waitForStatus(page, "has control");
    return page;
}

const screenText = (page: Page) => page.$eval("#terminal", element => element.textContent ?? "");
const statusText = (page: Page) => page.$eval("#status", element => element.textContent ?? "");

// The session's record, as the page's user sees it through the API.
const sessionRecord = (page: Page) => page.evaluate(() =>
    fetch(location.pathname.replace("/s/", "/api/v1/sessions/")).then(response => response.json()));

// Chromium throttles hidden tabs (no animation frames, so no rendering) and can freeze them, so bring a tab to the
// front before using it.
async function waitForScreen(page: Page, text: string, timeoutMs = 10000) {
    await page.bringToFront();
    try {
        await page.waitForFunction(
            (wanted: string) => document.getElementById("terminal")!.textContent!.includes(wanted),
            { timeout: timeoutMs }, text);
    } catch {
        assert.fail(`never saw ${JSON.stringify(text)} on screen:\n${await screenText(page)}`);
    }
}

async function waitForStatus(page: Page, text: string, timeoutMs = 15000) {
    await page.bringToFront();
    try {
        await page.waitForFunction(
            (wanted: string) => document.getElementById("status")?.textContent?.includes(wanted), { timeout: timeoutMs }, text);
    } catch {
        assert.fail(`status never said ${JSON.stringify(text)}: ${await statusText(page).catch(() => "(no status)")}`);
    }
}

async function typeLine(page: Page, text: string) {
    await page.bringToFront();
    await page.focus("#screen");
    await page.keyboard.type(text);
    await page.keyboard.press("Enter");
}

test("signing in, creating a session, typing, and the shell exiting ends the session", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    await typeLine(kieran, "printf '\\033[31mred-%s\\033[0m\\n' $((40+2))");
    await waitForScreen(kieran, "red-42");
    // WebGL draws it in red.
    assert.ok(await kieran.$eval("#grid", grid => grid.classList.contains("cells")), "not drawn with WebGL");
    assert.ok(await kieran.$eval("#canvas", canvas => canvas.getBoundingClientRect().height > 0), "the canvas isn't showing");
    assert.ok(await kieran.evaluate(() => {
        const canvas = document.getElementById("canvas") as HTMLCanvasElement;
        const copy = document.createElement("canvas");
        copy.width = canvas.width;
        copy.height = canvas.height;
        const context = copy.getContext("2d")!;
        context.drawImage(canvas, 0, 0);
        const pixels = context.getImageData(0, 0, copy.width, copy.height).data;
        for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > pixels[i + 1] + 60 && pixels[i] > pixels[i + 2] + 60) return true;
        return false;
    }), "no red on the canvas");
    // The HTML renderer, on request, styles it.
    const html = await join(stack, "harry", `${path}?renderer=html`);
    await waitForScreen(html, "red-42");
    const styled = await html.$$eval("#terminal div div", elements =>
        elements.filter(element => element.textContent!.includes("red-42")).map(element => element.getAttribute("style")));
    assert.ok(styled.some(style => style?.includes("color")), `red-42 isn't styled: ${JSON.stringify(styled)}`);
    await html.close();
    assert.equal((await sessionRecord(kieran)).status, "active");

    // Ctrl-C reaches the shell as ^C.
    await typeLine(kieran, "sleep 30");
    await new Promise(resolve => setTimeout(resolve, 300));
    await kieran.keyboard.down("Control");
    await kieran.keyboard.press("c");
    await kieran.keyboard.up("Control");
    await typeLine(kieran, "echo status-$?");
    await waitForScreen(kieran, "status-130");

    // The shell exiting stops the daemon, whose disconnect ends the session.
    await typeLine(kieran, "exit");
    await until(() => stack.apiLog().includes("daemon disconnected, ending the session"), 10000, () => stack.apiLog());
    assert.equal((await sessionRecord(kieran)).status, "ended");
});

test("a joiner sees the screen, can't type until given control, and leaving returns control", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    await typeLine(kieran, "echo before-harry-$((1+1))");
    await waitForScreen(kieran, "before-harry-2");

    // Harry's screen comes from a snapshot: they weren't there when it was printed.
    const harry = await join(stack, "harry", path);
    await waitForScreen(harry, "before-harry-2");
    await waitForStatus(harry, "kieran has control");

    await typeLine(harry, "echo from-harry");
    await harry.waitForSelector("#notice:not([hidden])", { timeout: 5000 });
    assert.match(await harry.$eval("#notice", element => element.textContent!), /don't have control/);

    // Taking back control you already have says so.
    await kieran.bringToFront();
    await kieran.click("#reclaim");
    await kieran.waitForFunction(() => document.getElementById("notice")!.textContent!.includes("You already have control"));

    // Kieran gives control to Harry by clicking his avatar, which names him on hover.
    const harryAvatar = '#avatars .avatar[data-name="harry"]';
    await kieran.waitForSelector(harryAvatar);
    const harryID = await kieran.$eval(harryAvatar, avatar => (avatar as HTMLElement).dataset.userId!);
    assert.match(harryID, /^[a-z2-7]{16}\/github\/[0-9a-f]+$/);
    assert.match(await kieran.$eval(harryAvatar, avatar => (avatar as HTMLElement).dataset.tip!), /^harry\b.*Click to give control/);
    await kieran.click(harryAvatar);
    await waitForStatus(harry, "You have control (given)");
    await waitForStatus(kieran, "harry has control");
    // Giving it to him again does nothing, and says so.
    await kieran.click(harryAvatar);
    await kieran.waitForFunction(() => document.getElementById("notice")!.textContent!.includes("harry already has control"));
    await typeLine(harry, "echo harry-typed-$((3*3))");
    await waitForScreen(kieran, "harry-typed-9");
    await waitForScreen(harry, "harry-typed-9");
    assert.ok(!(await screenText(kieran)).includes("from-harry\r"), "rejected input reached the shell");

    // Harry closes their tab. The disconnect goes through the control plane, which tells the daemon, and control
    // returns to Kieran.
    await harry.close();
    await waitForStatus(kieran, "You have control (controller left)");
    const members = (await sessionRecord(kieran)).members;
    assert.equal(members.find((member: { name: string }) => member.name === "harry").online, false);
    await typeLine(kieran, "echo kieran-again-$((5+5))");
    await waitForScreen(kieran, "kieran-again-10");
});

test("only the host can end a session, and nobody can join it afterwards", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    const harry = await join(stack, "harry", path);
    assert.equal(await harry.$eval("#host-controls", element => (element as HTMLElement).hidden), true);
    const sessionAPI = path.replace("/s/", "/api/v1/sessions/");
    const deleteStatus = (page: Page) => page.evaluate((url: string) => fetch(url, { method: "DELETE" }).then(r => r.status), sessionAPI);
    assert.equal(await deleteStatus(harry), 403);

    await kieran.bringToFront();
    await kieran.click("#end");
    await kieran.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("You ended"));
    // Harry hears at once, not on his page's next check.
    await harry.bringToFront();
    await harry.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("The host ended the session"), { timeout: 3000 });
    const late = await signIn(stack, "late", path);
    await late.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("has ended"));
});

test("a session page asks you to sign in first, then brings you back to it", async () => {
    const stack = await startStack();
    const { path } = await host(stack, "kieran");
    const context = await (await launch()).createBrowserContext();
    const visitor = await context.newPage();
    await visitor.goto(stack.webURL + path);
    await visitor.waitForSelector("#signin:not([hidden])");
    const signInLink = await visitor.$eval("#signin-github", link => (link as HTMLAnchorElement).href);
    assert.ok(signInLink.includes(encodeURIComponent(path)), signInLink);
    // The API refuses anyone not signed in.
    const status = await visitor.evaluate((url: string) => fetch(url, { method: "POST" }).then(r => r.status), path.replace("/s/", "/api/v1/sessions/") + "/join");
    assert.equal(status, 401);
});

test("the PTY takes the host's window size, not a guest's", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran", 700, 400);
    const expected = await kieran.evaluate(() => {
        const probe = document.getElementById("probe")!.getBoundingClientRect();
        const screen = document.getElementById("screen")!;
        const style = getComputedStyle(screen);
        const width = screen.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
        const height = screen.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
        // The WebGL renderer rounds a cell to whole device pixels.
        const snap = (size: number) => Math.max(1, Math.round(size * devicePixelRatio)) / devicePixelRatio;
        return `${Math.floor(height / snap(probe.height))} ${Math.floor(width / snap(probe.width / 10))}`;
    });
    await until(() => stack.apiLog().includes("resized from"), 10000, () => `no resize:\n${stack.apiLog()}`);

    await join(stack, "harry", path, 1400, 900); // a guest with a bigger window doesn't change it
    await typeLine(kieran, "stty size");
    await kieran.waitForFunction(
        (wanted: string) => [...document.querySelectorAll("#terminal div")].some(row => row.textContent === wanted),
        { timeout: 10000 }, expected);
});

test("the host's size gets through even if the first resizes are lost (the daemon wasn't listening yet)", async () => {
    const stack = await startStack();
    const context = await (await launch()).createBrowserContext();
    const kieran = await context.newPage();
    await kieran.setViewport({ width: 700, height: 400 });
    // Drop every Resize the page sends for its first 3 seconds, as if the daemon were still starting (in Azure, a cold
    // start takes longer than the page takes to send its size, even after the header settles).
    await kieran.evaluateOnNewDocument(() => {
        const send = WebSocket.prototype.send;
        const until = performance.now() + 3000;
        WebSocket.prototype.send = function (data) {
            if (performance.now() < until && typeof data === "string" && data.includes("cols") && data.includes("rows")) {
                (window as any).droppedResizes = ((window as any).droppedResizes ?? 0) + 1;
                return;
            }
            return send.call(this, data);
        };
    });
    const query = new URLSearchParams({ name: "kieran", post_login_redirect_uri: "/" });
    await kieran.goto(`${stack.webURL}/.auth/login/github?${query}`);
    await kieran.waitForSelector("#lobby:not([hidden])");
    await Promise.all([kieran.waitForNavigation(), kieran.click("#create button")]);
    await waitForStatus(kieran, "You have control");
    await new Promise(resolve => setTimeout(resolve, 3000));
    assert.ok(await kieran.evaluate(() => (window as any).droppedResizes > 0), "no resize was dropped");
    await until(() => stack.apiLog().includes("resized from"), 10000, () => `never resized:\n${stack.apiLog()}`);
});

test("sessions are invite-only until the host invites someone or turns on link sharing", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran", undefined, undefined, false);

    // Not invited: turned away, with the name to give the host.
    const stranger = await signIn(stack, "stranger", path);
    await stranger.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("not invited"));
    assert.match(await stranger.$eval("#message-text", element => element.textContent!), /invite stranger/);

    // Kieran invites Harry by GitHub username, through the Share panel.
    await kieran.bringToFront();
    await kieran.click("#share-toggle");
    await kieran.select("#invite-provider", "github");
    await kieran.type("#invite-name", "Harry");
    await kieran.click("#invite-form button");
    await kieran.waitForFunction(() => document.querySelector("#invite-list li")?.textContent?.includes("harry"));
    assert.equal(await kieran.$eval("#invite-list li .provider", badge => badge.textContent), "GitHub");

    // A Microsoft account named harry isn't the GitHub harry.
    const otherHarry = await (async () => {
        const context = await (await launch()).createBrowserContext();
        const page = await context.newPage();
        await page.goto(`${stack.webURL}/.auth/login/aad?${new URLSearchParams({ name: "harry", post_login_redirect_uri: path })}`);
        return page;
    })();
    await otherHarry.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("not invited"));
    const harry = await join(stack, "harry", path);
    await waitForStatus(harry, "kieran has control");

    // Link sharing lets the stranger in.
    await kieran.bringToFront();
    await kieran.click("#link-sharing");
    await kieran.waitForFunction(() => (document.getElementById("link-sharing") as HTMLInputElement).checked);
    await stranger.reload();
    await waitForStatus(stranger, "kieran has control");
});

test("raised hands reach the host live, giving control lowers them, and removed members stay out", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    const harry = await join(stack, "harry", path);

    // Harry raises his hand. Kieran's list shows it without reloading.
    await harry.bringToFront();
    await harry.click("#hand");
    await harry.waitForFunction(() => document.getElementById("hand")!.textContent!.trim() === "Lower hand");
    await kieran.bringToFront();
    await kieran.click("#share-toggle");
    // Pushed, not waiting for the page's periodic refresh.
    await kieran.waitForFunction(() => document.getElementById("member-list")!.textContent!.includes("hand raised"), { timeout: 3000 });

    // Giving Harry control (from the People drawer) answers the hand.
    await kieran.evaluate(() => {
        const item = [...document.querySelectorAll("#member-list li")].find(li => li.textContent!.includes("harry"))!;
        [...item.querySelectorAll("button")].find(button => button.textContent === "Give control")!.click();
    });
    await waitForStatus(harry, "You have control");
    await harry.waitForFunction(() => document.getElementById("hand")!.textContent!.trim() === "Raise hand", { timeout: 10000 });

    // Removing Harry disconnects him, gives control back, and keeps him out even with link sharing on.
    await kieran.bringToFront();
    await kieran.waitForFunction(() => [...document.querySelectorAll("#member-list li")].some(li => li.textContent!.includes("harry")));
    await kieran.evaluate(() => {
        const item = [...document.querySelectorAll("#member-list li")].find(li => li.textContent!.includes("harry"))!;
        (item.querySelector("button") as HTMLButtonElement).click();
    });
    await harry.bringToFront();
    await harry.waitForFunction(() => document.getElementById("message-text")?.textContent?.includes("removed"), { timeout: 15000 });
    await waitForStatus(kieran, "You have control (controller left)");
    const again = await signIn(stack, "harry", path);
    await again.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("not invited"));
});

test("a dropped connection reconnects and catches up on what it missed", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    const harry = await join(stack, "harry", path);
    const harryID = await kieran.evaluate(async (url: string) =>
        (await (await fetch(url)).json()).members.find((m: { name: string }) => m.name === "harry").userId,
        path.replace("/s/", "/api/v1/sessions/"));

    // Cut Harry's connection the way a network drop would (he stays a member), and print while he's gone.
    await fetch(`${stack.emulatorURL}/api/hubs/teapartty/users/${encodeURIComponent(harryID)}/:closeConnections`, { method: "POST" });
    await typeLine(kieran, "echo while-harry-was-gone-$((4*4))");
    await waitForScreen(kieran, "while-harry-was-gone-16");
    await waitForScreen(harry, "while-harry-was-gone-16", 20000);
    await waitForStatus(harry, "kieran has control");
});

test("everyone sees each other's pointers in their colors, and a narrow guest's view fits their window", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran", 1100, 600);
    const harry = await join(stack, "harry", path, 600, 500);

    // Kieran's pointer shows up in Harry's window, labeled and colored, and goes away when it leaves the terminal.
    await kieran.bringToFront();
    const box = (await kieran.$("#grid"))!;
    const rect = (await box.boundingBox())!;
    await kieran.mouse.move(rect.x + 40, rect.y + 30);
    await kieran.mouse.move(rect.x + 120, rect.y + 60, { steps: 5 });
    await harry.bringToFront();
    await harry.waitForFunction(() => document.querySelector(".pointer .label")?.textContent === "kieran", { timeout: 10000 });
    const color = await harry.$eval(".pointer .label", label => (label as HTMLElement).style.background);
    assert.ok(color, "pointer label has no color");

    // Pointer moves are sent sparingly: wiggling within a cell sends at most the final resting place, and a long sweep
    // stays under about 4 a second.
    await kieran.bringToFront();
    await kieran.evaluate(() => {
        const send = WebSocket.prototype.send;
        (window as any).pointerSends = 0;
        (window as any).pointerLargest = 0;
        WebSocket.prototype.send = function (data) {
            if (typeof data === "string" && data.includes(":pointers") && data.includes('"x"')) {
                (window as any).pointerSends++;
                (window as any).pointerLargest = Math.max((window as any).pointerLargest, data.length);
                (window as any).pointerLast = JSON.parse(data).data;
            }
            return send.call(this, data);
        };
    });
    const cell = await kieran.evaluate(() => {
        const probe = document.getElementById("probe")!.getBoundingClientRect();
        return { width: probe.width / 10, height: probe.height };
    });
    // About 1.5 s of wiggling (10 a second would be about 15 sends). A pause mid-wiggle can send a resting place.
    for (let i = 0; i < 100; i++) {
        await kieran.mouse.move(rect.x + 120 + (i % 3) * cell.width * 0.2, rect.y + 60);
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    const wiggles = await kieran.evaluate(() => (window as any).pointerSends);
    assert.ok(wiggles <= 3, `${wiggles} sends for wiggling within a cell`);
    const sweepStart = Date.now();
    for (let i = 0; i < 40; i++) {
        await kieran.mouse.move(rect.x + 120 + i * cell.width * 1.5, rect.y + 60 + (i % 5) * cell.height);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    await new Promise(resolve => setTimeout(resolve, 400));
    const seconds = (Date.now() - sweepStart) / 1000;
    const sweep = (await kieran.evaluate(() => (window as any).pointerSends)) - wiggles;
    assert.ok(sweep >= 2 && sweep <= Math.ceil(seconds * 4) + 1, `${sweep} sends for a ${seconds.toFixed(1)} s sweep`);
    // Each carries its path, and still fits in one billed message (2 KB).
    const largest = await kieran.evaluate(() => (window as any).pointerLargest);
    assert.ok(largest < 2048, `a pointer message of ${largest} bytes`);
    // Harry's view of the pointer comes to rest exactly where Kieran's stopped (the last position sent).
    const stopped = await kieran.evaluate(() => (window as any).pointerLast as { x: number; y: number });
    await harry.bringToFront();
    await harry.waitForFunction((want: { x: number; y: number }) => {
        const pointer = document.querySelector(".pointer") as HTMLElement | null;
        if (!pointer) return false;
        // The page's cell: the probe's, rounded to whole device pixels (the WebGL renderer's).
        const probe = document.getElementById("probe")!.getBoundingClientRect();
        const snap = (size: number) => Math.max(1, Math.round(size * devicePixelRatio)) / devicePixelRatio;
        const x = parseFloat(pointer.style.left) / snap(probe.width / 10), y = parseFloat(pointer.style.top) / snap(probe.height);
        return Math.abs(x - want.x) < 0.05 && Math.abs(y - want.y) < 0.05;
    }, { timeout: 5000 }, stopped);
    await kieran.bringToFront();

    await kieran.mouse.move(rect.x + rect.width + 50, rect.y + rect.height + 200);
    await harry.bringToFront();
    await harry.waitForFunction(() => !document.querySelector(".pointer"), { timeout: 10000 });

    // The terminal follows Kieran's wider window, so Harry's view is zoomed out to fit his width. Kieran's isn't.
    await typeLine(kieran, "echo wide-$((2*2))");
    await waitForScreen(harry, "wide-4");
    const fit = await harry.evaluate(() => {
        const grid = document.getElementById("grid")!;
        return { zoom: Number(grid.style.zoom), fits: grid.getBoundingClientRect().width <= document.getElementById("screen")!.clientWidth + 1 };
    });
    assert.ok(fit.zoom < 1 && fit.fits, `Harry's view: ${JSON.stringify(fit)}`);
    assert.equal(await kieran.$eval("#grid", grid => (grid as HTMLElement).style.zoom), "1");
});

test("keys are encoded for the terminal's current modes (application cursor keys)", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran");
    // Normal mode: the up arrow is ESC [ A.
    await typeLine(kieran, `echo ready-$((1+1)); read -rsn3 key; printf 'normal=%q\\n' "$key"`);
    await waitForScreen(kieran, "ready-2");
    await kieran.keyboard.press("ArrowUp");
    await waitForScreen(kieran, "normal=$'\\E[A'");
    // After DECCKM (ESC [ ? 1 h) the up arrow is ESC O A, which only a mode-aware encoder sends.
    // Wait until that output reaches this window's terminal, whose modes the encoder follows.
    await typeLine(kieran, `printf '\\033[?1h'; echo mode-set-$((1+1)); read -rsn3 key; printf 'application=%q\\n' "$key"`);
    await waitForScreen(kieran, "mode-set-2");
    await kieran.keyboard.press("ArrowUp");
    await waitForScreen(kieran, "application=$'\\EOA'");
});

test("the host uploads files into the session, and the shell sees them", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran");
    const file = joinPath(mkdtempSync(joinPath(tmpdir(), "teapartty-seed-")), "starter.txt");
    writeFileSync(file, "seeded-content-42\n");

    await kieran.bringToFront();
    const input = (await kieran.$("#upload-files")) as ElementHandle<HTMLInputElement>;
    await input.uploadFile(file);
    await kieran.waitForFunction(() => document.getElementById("notice")!.textContent!.includes("Uploaded starter.txt"), { timeout: 10000 });
    await typeLine(kieran, "cat starter.txt; echo done-$((5*5))");
    await waitForScreen(kieran, "done-25");
    assert.match(await screenText(kieran), /seeded-content-42/);
});

test("with WebGL, the wheel scrolls through the history, and typing comes back to the bottom", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran");
    await typeLine(kieran, "for i in $(seq 1 200); do echo row-$i; done");
    await waitForScreen(kieran, "row-200");
    const showsRow = (page: Page, text: string) => page.evaluate(
        (wanted: string) => [...document.querySelectorAll("#terminal div")].some(row => row.textContent === wanted), text);
    assert.ok(!(await showsRow(kieran, "row-1")), "row-1 is on screen before scrolling");

    const box = (await kieran.$("#grid"))!;
    const { x, y } = (await box.boundingBox())!;
    await kieran.mouse.move(x + 50, y + 50);
    await kieran.mouse.wheel({ deltaY: -100000 });
    await kieran.waitForFunction(
        () => [...document.querySelectorAll("#terminal div")].some(row => row.textContent === "row-1"), { timeout: 5000 });

    await kieran.focus("#screen");
    await kieran.keyboard.press("Space");
    await kieran.waitForFunction(
        () => [...document.querySelectorAll("#terminal div")].some(row => row.textContent?.startsWith("row-200")), { timeout: 5000 });
    assert.ok(!(await showsRow(kieran, "row-1")), "typing didn't scroll back down");
});

test("files picked in the lobby are uploaded into the new session once its shell is up", async () => {
    const stack = await startStack();
    const directory = mkdtempSync(joinPath(tmpdir(), "teapartty-seed-"));
    const first = joinPath(directory, "notes.txt"), second = joinPath(directory, "main.c");
    writeFileSync(first, "seeded-notes-7\n");
    writeFileSync(second, "int main(void) { return 0; }\n");
    const kieran = await signIn(stack, "kieran", "/");
    await kieran.waitForSelector("#lobby:not([hidden])");
    const input = (await kieran.$("#seed-files-input")) as ElementHandle<HTMLInputElement>;
    await input.uploadFile(first, second);
    await kieran.waitForFunction(() => document.getElementById("seed-summary")!.textContent!.includes("2 files"));
    await kieran.click("#create button");
    await waitForStatus(kieran, "You have control");
    assert.match(new URL(kieran.url()).pathname, /^\/s\/[a-z2-7]{16}$/);
    await kieran.waitForFunction(() => document.getElementById("notice")!.textContent!.includes("Uploaded 2 of 2"), { timeout: 15000 });
    await typeLine(kieran, "cat notes.txt; wc -l < main.c");
    await waitForScreen(kieran, "seeded-notes-7");
});

test("the HTML renderer's cursor stays on its character after wide ones", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    const html = await join(stack, "harry", `${path}?renderer=html`);
    // Two wide characters (two cells each), then X, then the cursor waits right after the X.
    await typeLine(kieran, "printf '\\xe4\\xbd\\xa0\\xe5\\xa5\\xbdX'; read -r line");
    await waitForScreen(html, "\u4f60\u597dX");
    await html.waitForFunction(() => {
        const terminal = document.getElementById("terminal")!;
        const walker = document.createTreeWalker(terminal, NodeFilter.SHOW_TEXT);
        let node: Text | null, last: { node: Text; index: number } | null = null;
        while ((node = walker.nextNode() as Text | null)) {
            const index = node.data.lastIndexOf("\u597dX");
            if (index >= 0) last = { node, index: index + 2 };
        }
        if (!last) return false;
        const range = document.createRange();
        range.setStart(last.node, last.index);
        range.collapse(true);
        // The guest's view may be zoomed to fit, and the cursor is placed in the grid's own (unzoomed) pixels.
        const grid = document.getElementById("grid")!;
        const textLeft = (range.getClientRects()[0].left - grid.getBoundingClientRect().left) / Number(grid.style.zoom || 1);
        const cursorLeft = parseFloat(document.getElementById("cursor")!.style.left);
        return Math.abs(textLeft - cursorLeft) < 1;
    }, { timeout: 5000 });
});

test("copying the link says who it lets in, and changes nothing", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran", undefined, undefined, false);
    await kieran.click("#copy-link");
    await kieran.waitForFunction(() => document.getElementById("notice")!.textContent!.includes("Only people you've invited"));
    assert.equal(await kieran.$eval("#link-sharing", box => (box as HTMLInputElement).checked), false);
    assert.equal((await sessionRecord(kieran)).linkSharing, false);

    // Your own avatar opens the account menu, with Sign out.
    await kieran.click("#avatars .avatar[data-name=\"kieran\"]");
    await kieran.waitForSelector("#account-menu:not([hidden])");
    assert.match(await kieran.$eval("#account-name", name => name.textContent!), /^kieran \(GitHub\)$/);
    assert.match(await kieran.$eval("#account-signout", link => (link as HTMLAnchorElement).href), /\/\.auth\/logout/);
});

test("if the first connection never opens, a later one still shows the screen", async () => {
    const stack = await startStack();
    const context = await (await launch()).createBrowserContext();
    const page = await context.newPage();
    page.on("pageerror", error => console.error("kieran page error:", error));
    // The first WebSocket goes nowhere, like a tunnel that isn't up yet.
    await page.evaluateOnNewDocument(() => {
        const Real = WebSocket;
        let first = true;
        (window as any).WebSocket = class extends Real {
            constructor(url: string | URL, protocols?: string | string[]) {
                super(first ? "ws://127.0.0.1:9/" : url, protocols);
                first = false;
            }
        };
    });
    const query = new URLSearchParams({ name: "kieran", post_login_redirect_uri: "/" });
    await page.goto(`${stack.webURL}/.auth/login/github?${query}`);
    await page.waitForSelector("#lobby:not([hidden])");
    await Promise.all([page.waitForNavigation(), page.click("#create button")]);
    await waitForStatus(page, "You have control", 15000);
    await typeLine(page, "echo reconnected-$((40+2))");
    await waitForScreen(page, "reconnected-42");
});

test("with more than 6 people, only the host's and the controller's pointers are shared", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran", 900, 500);
    const guests: Page[] = [];
    for (let i = 1; i <= 6; i++) guests.push(await join(stack, `guest${i}`, `${path}?renderer=html`, 500, 400));
    const guest = guests[0];
    await kieran.bringToFront();
    await kieran.waitForFunction(() => document.querySelectorAll("#avatars .avatar:not(.more)").length >= 6, { timeout: 15000 });

    // Counts the pointer positions each page sends.
    const countSends = (page: Page) => page.evaluate(() => {
        const send = WebSocket.prototype.send;
        (window as any).pointerSends = 0;
        WebSocket.prototype.send = function (data) {
            if (typeof data === "string" && data.includes(":pointers") && data.includes('"x"')) (window as any).pointerSends++;
            return send.call(this, data);
        };
    });
    const sweep = async (page: Page) => {
        await page.bringToFront();
        const rect = (await (await page.$("#grid"))!.boundingBox())!;
        for (let i = 0; i < 10; i++) {
            await page.mouse.move(rect.x + 20 + i * 30, rect.y + 20 + (i % 3) * 20);
            await new Promise(resolve => setTimeout(resolve, 60));
        }
        await new Promise(resolve => setTimeout(resolve, 400));
        return page.evaluate(() => (window as any).pointerSends as number);
    };
    await countSends(guest);
    await countSends(kieran);
    assert.equal(await sweep(guest), 0, "a guest's pointer was shared in a session of 7");
    assert.ok(await sweep(kieran) > 0, "the host's pointer wasn't shared");
});

test("the lobby lists your open sessions to rejoin, and the logo leads there", async () => {
    const stack = await startStack();
    const { page: kieran, path } = await host(stack, "kieran");
    await kieran.click("a.brand");
    await kieran.waitForSelector("#lobby:not([hidden])");
    await kieran.waitForSelector("#your-sessions:not([hidden])", { timeout: 5000 });
    assert.match(await kieran.$eval("#session-list li", item => item.textContent!), /You're the host/);
    assert.equal(await kieran.$eval("#session-list a", link => new URL((link as HTMLAnchorElement).href).pathname), path);
    await Promise.all([kieran.waitForNavigation(), kieran.click("#session-list a")]);
    await waitForStatus(kieran, "You have control");
});

test("blank rows keep their height in the text layer, so selecting copies the row under the pointer", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran");
    await typeLine(kieran, "clear; printf '\\n\\n%s\\n' blank-rows-$((6*7))");
    await waitForScreen(kieran, "blank-rows-42");
    // Every line sits on its row: the same height, one after another, blank ones included.
    const lines = await kieran.$$eval("#terminal > div", divs => divs.map(div => ({
        top: (div as HTMLElement).offsetTop, height: (div as HTMLElement).offsetHeight, text: div.textContent ?? "",
    })));
    const height = lines[0].height;
    assert.ok(height > 0);
    lines.forEach((line, index) => assert.deepEqual([line.top, line.height], [index * height, height], `row ${index}`));
    const row = lines.findIndex(line => line.text === "blank-rows-42");
    assert.equal(row, 2, JSON.stringify(lines.slice(0, 5)));
});

test("a selection moves with its text as the history scrolls, and comes back after scrolling out of view", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran", 900, 600);
    await typeLine(kieran, "clear; for number in $(seq 1 80); do echo row-$number; done");
    await waitForScreen(kieran, "row-80");
    const lineIndex = (text: string) => kieran.$$eval("#terminal > div", (divs, wanted) => divs.findIndex(div => div.textContent === wanted), text);
    const selectedText = () => kieran.evaluate(() => getSelection()!.toString());

    // Drag across "row-70".
    const box = await kieran.evaluate(() => {
        const line = [...document.querySelectorAll("#terminal > div")].find(div => div.textContent === "row-70")!;
        const range = document.createRange();
        range.selectNodeContents(line);
        const rect = range.getBoundingClientRect();
        return { left: rect.left, right: rect.right, middle: rect.top + rect.height / 2 };
    });
    await kieran.mouse.move(box.left + 1, box.middle);
    await kieran.mouse.down();
    await kieran.mouse.move(box.right - 1, box.middle, { steps: 5 });
    await kieran.mouse.up();
    assert.equal(await selectedText(), "row-70");
    const before = await lineIndex("row-70");

    // Scroll up 5 rows: the text and the selection both move down 5.
    await kieran.mouse.move(400, 300);
    await kieran.mouse.wheel({ deltaY: -5 * 17 });
    await kieran.waitForFunction((row: number) => [...document.querySelectorAll("#terminal > div")][row]?.textContent === "row-70", {}, before + 5);
    await kieran.waitForFunction(() => getSelection()!.toString() === "row-70");

    // Up to the top of the history, where it's out of view: nothing's selected. Back to the bottom: it's selected
    // again, where it started.
    await kieran.mouse.wheel({ deltaY: -60 * 17 });
    await kieran.waitForFunction(() => getSelection()!.toString() === "");
    await kieran.mouse.wheel({ deltaY: 60 * 17 });
    await kieran.waitForFunction((row: number) => [...document.querySelectorAll("#terminal > div")][row]?.textContent === "row-70", {}, before);
    await kieran.waitForFunction(() => getSelection()!.toString() === "row-70");
});

test("the lobby starts a session ahead of time with the image last picked, and New session opens that one", async () => {
    const stack = await startStack();
    const kieran = await signIn(stack, "kieran", "/");
    await kieran.waitForSelector("#lobby:not([hidden])");
    // A first visit doesn't know which image you'll want, so nothing starts until you pick one.
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.doesNotMatch(stack.apiLog(), /session prepared/);
    await kieran.select("#image", "python");
    await until(() => stack.apiLog().includes("session prepared"), 10000, () => stack.apiLog());

    // The next visit remembers it and starts one right away.
    await kieran.reload();
    await kieran.waitForSelector("#lobby:not([hidden])");
    assert.equal(await kieran.$eval("#image", select => (select as HTMLSelectElement).value), "python");
    await until(() => (stack.apiLog().match(/session prepared/g) ?? []).length >= 1, 10000, () => stack.apiLog());
    const prepared = [...stack.apiLog().matchAll(/session prepared"? session=(\w+)/g)].at(-1)![1];
    await kieran.type("#title", "pairing");
    await Promise.all([kieran.waitForNavigation(), kieran.click("#create button")]);
    assert.equal(new URL(kieran.url()).pathname, `/s/${prepared}`);
    await waitForStatus(kieran, "You have control");
    assert.equal(await kieran.$eval("#title-text", title => title.textContent), "pairing");
});

test("a budget alert pauses teapartty: sessions end, the lobby says so, and an admin resumes it", async () => {
    const stack = await startStack();
    const { page: kieran } = await host(stack, "kieran");
    const pause = await fetch(`${stack.apiURL}/api/v1/budget/alert`, { method: "POST", body: "{}" });
    assert.equal(pause.status, 200);
    await kieran.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("paused"), { timeout: 5000 });

    await kieran.goto(stack.webURL + "/");
    await kieran.waitForSelector("#paused:not([hidden])");
    assert.match(await kieran.$eval("#paused-text", text => text.textContent!), /budget was reached/);
    assert.equal(await kieran.$eval("#create button", button => (button as HTMLButtonElement).disabled), true);
    assert.equal(await kieran.$eval("#resume", button => (button as HTMLElement).hidden), true, "a non-admin sees Resume");

    // An admin (a Static Web Apps role) resumes it.
    const admin = Buffer.from(JSON.stringify({ identityProvider: "github", userId: "boss", userDetails: "boss", userRoles: ["authenticated", "admin"] })).toString("base64");
    const resumed = await fetch(`${stack.apiURL}/api/v1/admin/resume`, { method: "POST", headers: { "x-ms-client-principal": admin } });
    assert.equal(resumed.status, 204);
    await kieran.reload();
    await kieran.waitForSelector("#lobby:not([hidden])");
    await kieran.waitForFunction(() => document.getElementById("paused")!.hidden);
});

// The page and client (web/ + teapartty.wasm) in headless Chromium, against the whole local stack: dev sign-in, the
// control plane in local mode starting a daemon per session, and the emulator. Needs `make dev web` and Chromium
// (CHROMIUM, default /usr/bin/chromium).

import { test, after } from "node:test";
import assert from "node:assert/strict";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startStack, until, type Stack } from "./harness.ts";

let browser: Browser | undefined;
after(() => browser?.close());

async function launch(): Promise<Browser> {
    browser ??= await puppeteer.launch({
        executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
        args: ["--no-sandbox", "--headless=new"], // no user namespaces in the container for Chromium's sandbox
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

// Signs in, creates a session from the lobby, and waits until the shell is up.
async function host(stack: Stack, name: string, width?: number, height?: number): Promise<{ page: Page; path: string }> {
    const page = await signIn(stack, name, "/", width, height);
    await page.waitForSelector("#lobby:not([hidden])");
    await page.type("#title", "test session");
    await Promise.all([page.waitForNavigation(), page.click("#create button")]);
    const path = new URL(page.url()).pathname;
    assert.match(path, /^\/s\/[a-z2-7]{16}$/);
    await waitForStatus(page, "You have control");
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
    const { page: kieran } = await host(stack, "kieran");
    await typeLine(kieran, "printf '\\033[31mred-%s\\033[0m\\n' $((40+2))");
    await waitForScreen(kieran, "red-42");
    const styled = await kieran.$$eval("#terminal div div", elements =>
        elements.filter(element => element.textContent!.includes("red-42")).map(element => element.getAttribute("style")));
    assert.ok(styled.some(style => style?.includes("color")), `red-42 isn't styled: ${JSON.stringify(styled)}`);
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

    // Kieran gives control to Harry, picked from the member list.
    await kieran.bringToFront();
    await kieran.focus("#give-user");
    await kieran.waitForFunction(() => [...document.querySelectorAll("#give-user option")].some(o => o.textContent!.startsWith("harry")));
    const harryID = await kieran.$eval("#give-user", select =>
        [...(select as HTMLSelectElement).options].find(option => option.textContent!.startsWith("harry"))!.value);
    assert.match(harryID, /^[a-z2-7]{16}\/github\/[0-9a-f]+$/);
    await kieran.select("#give-user", harryID);
    await kieran.click("#give");
    await waitForStatus(harry, "You have control (given)");
    await waitForStatus(kieran, "harry has control");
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
    await kieran.waitForFunction(() => document.getElementById("message-text")!.textContent!.includes("ended"));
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
        const cellWidth = probe.width / 10;
        return `${Math.floor(screen.clientHeight / probe.height)} ${Math.floor(screen.clientWidth / cellWidth)}`;
    });
    await until(() => stack.apiLog().includes("resized from"), 10000, () => `no resize:\n${stack.apiLog()}`);

    await join(stack, "harry", path, 1400, 900); // a guest with a bigger window doesn't change it
    await typeLine(kieran, "stty size");
    await waitForScreen(kieran, `\n${expected}`);
});

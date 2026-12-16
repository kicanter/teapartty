// Uploading files into a session (seeded files): only the host, only inside the session's directory, never through a
// symlink, and the uploader hears back either way.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

test("the host's uploads land in the session's directory, and bad ones are refused with a reason", async () => {
    const port = freePort();
    await startEmulator(port);
    const directory = mkdtempSync(join(tmpdir(), "teapartty-upload-"));
    const outside = mkdtempSync(join(tmpdir(), "teapartty-outside-"));
    writeFileSync(join(outside, "precious"), "untouched");
    symlinkSync(join(outside, "precious"), join(directory, "link"));
    await startDaemon(port, "upload", "kieran", {}, directory);
    const kieran = await connectUser(port, "upload", "kieran");
    const harry = await connectUser(port, "upload", "harry");

    let uploads = 0;
    const upload = async (who: typeof kieran, path: string, content: string | Buffer) => {
        uploads++;
        await who.send({ type: Type.Upload, path, base64: Buffer.from(content).toString("base64") });
        const results = () => who.messages.filter(m => m?.type === Type.Upload_Result && m.userId === who.userId);
        await who.waitForMessage(() => results().length >= uploads);
        return results().at(-1);
    };

    // A file in a new directory.
    assert.deepEqual(await upload(kieran, "src/main.c", "int main(void) { return 0; }\n"),
        { version: 1, type: Type.Upload_Result, userId: "kieran", path: "src/main.c" });
    assert.equal(readFileSync(join(directory, "src/main.c"), "utf8"), "int main(void) { return 0; }\n");
    // Paths that would leave the directory, a symlink, too big, and not the host.
    for (const path of ["../escape", "/etc/escape", "a/../../escape", "", "a//b"]) {
        assert.match((await upload(kieran, path, "x")).error, /not a path inside/, path);
    }
    assert.match((await upload(kieran, "link", "overwritten")).error, /couldn't write/);
    assert.equal(readFileSync(join(outside, "precious"), "utf8"), "untouched");
    assert.match((await upload(kieran, "big", Buffer.alloc(512 * 1024 + 1))).error, /too big/);
    uploads = 0;
    assert.match((await upload(harry, "guest.txt", "hi")).error, /only the host/);
    assert.equal(existsSync(join(directory, "guest.txt")), false);
});

test("uploads are rate limited, and a session takes at most 50 MB of them", async () => {
    const port = freePort();
    await startEmulator(port);
    const directory = mkdtempSync(join(tmpdir(), "teapartty-upload-"));
    await startDaemon(port, "quota", "kieran", {}, directory);
    const kieran = await connectUser(port, "quota", "kieran");
    const results = () => kieran.messages.filter(m => m?.type === Type.Upload_Result && m.userId === "kieran");
    const send = (path: string, content: Buffer) =>
        kieran.send({ type: Type.Upload, path, base64: content.toString("base64") });

    // A burst far past 20 a second: the first 40 or so get in, the rest are refused.
    for (let i = 0; i < 80; i++) await send(`burst/${i}`, Buffer.from("x"));
    await kieran.waitForMessage(() => results().length >= 80, 15000);
    const limited = results().filter(result => /too many uploads/.test(result.error ?? "")).length;
    assert.ok(limited >= 20 && limited <= 45, `${limited} of 80 refused for rate`);

    // Paced under the rate, files of 500 KiB fill the session's 50 MB (51200 KiB) after 102 of them.
    await new Promise(resolve => setTimeout(resolve, 2500));
    const big = Buffer.alloc(500 * 1024, 1);
    const before = results().length;
    let saved = 0;
    for (let i = 0; i < 104; i++) {
        await send(`big/${i}`, big);
        await kieran.waitForMessage(() => results().length >= before + i + 1, 15000);
        const result = results().at(-1);
        if (result.error) {
            assert.match(result.error, /would pass 50 MB/, `big/${i}`);
            break;
        }
        saved++;
        await new Promise(resolve => setTimeout(resolve, 60));
    }
    assert.equal(saved, 102);
    assert.equal(existsSync(join(directory, "big/102")), false);
});

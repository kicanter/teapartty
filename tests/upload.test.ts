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

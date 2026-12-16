// Downloading files and folders out of a session: only the host, read as the shell's user, a folder as a .tar.gz,
// big ones in parts, and the downloader hears back either way.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, connectUser, freePort, startDaemon, startEmulator } from "./harness.ts";

test("the host downloads files and folders, in parts, and bad ones are refused with a reason", async () => {
    const port = freePort();
    await startEmulator(port);
    const directory = mkdtempSync(join(tmpdir(), "teapartty-download-"));
    mkdirSync(join(directory, "project/src"), { recursive: true });
    writeFileSync(join(directory, "notes.txt"), "remember the milk\n");
    writeFileSync(join(directory, "project/src/main.c"), "int main(void) { return 0; }\n");
    writeFileSync(join(directory, "empty"), "");
    // Random bytes, so they don't compress: three parts.
    const big = Buffer.alloc(1200 * 1024);
    for (let index = 0; index < big.length; index++) big[index] = (index * 2654435761) >>> 24;
    writeFileSync(join(directory, "big.bin"), big);
    writeFileSync(join(directory, "huge.bin"), Buffer.alloc(11 * 1024 * 1024, 1));
    await startDaemon(port, "download", "kieran", {}, directory);
    const kieran = await connectUser(port, "download", "kieran");
    const harry = await connectUser(port, "download", "harry");

    // Asks for `path` and collects its parts: [name, bytes] or the error.
    const fetch = async (who: typeof kieran, path: string) => {
        const before = who.messages.length;
        await who.send({ type: Type.Download, path });
        const parts = () => who.messages.slice(before).filter(m => m?.type === Type.Download_Part && m.userId === who.userId && m.path === path);
        await who.waitForMessage(() => parts().length > 0 && (parts()[0].error || parts().length === parts()[0].total));
        const received = parts();
        if (received[0].error) return { error: received[0].error as string };
        return { name: received[0].name as string, total: received[0].total as number,
            bytes: Buffer.concat(received.map(part => Buffer.from(part.base64, "base64"))) };
    };
    const pause = () => new Promise(resolve => setTimeout(resolve, 1100));

    const notes = await fetch(kieran, "notes.txt");
    assert.equal(notes.name, "notes.txt");
    assert.equal(notes.bytes!.toString(), "remember the milk\n");
    await pause();
    const absolute = await fetch(kieran, join(directory, "empty"));
    assert.deepEqual([absolute.name, absolute.total, absolute.bytes!.length], ["empty", 1, 0]);
    await pause();
    const large = await fetch(kieran, "big.bin");
    assert.equal(large.total, 3);
    assert.ok(large.bytes!.equals(big));
    await pause();
    // A folder, archived.
    const folder = await fetch(kieran, "project/");
    assert.equal(folder.name, "project.tar.gz");
    const unpacked = mkdtempSync(join(tmpdir(), "teapartty-unpacked-"));
    execFileSync("tar", ["-xzf", "-", "-C", unpacked], { input: folder.bytes });
    assert.equal(execFileSync("cat", [join(unpacked, "project/src/main.c")], { encoding: "utf8" }), "int main(void) { return 0; }\n");
    await pause();

    assert.match((await fetch(kieran, "huge.bin")).error!, /too big/);
    await pause();
    assert.match((await fetch(kieran, "missing")).error!, /couldn't open/);
    await pause();
    assert.match((await fetch(kieran, "..")).error!, /not \. or \.\./);
    await pause();
    assert.match((await fetch(harry, "notes.txt")).error!, /only the host/);

    // Too many at once.
    const errors: string[] = [];
    for (let index = 0; index < 5; index++) {
        const result = await fetch(kieran, "notes.txt");
        if (result.error) errors.push(result.error);
    }
    assert.ok(errors.some(error => /too many/.test(error)), String(errors));
});

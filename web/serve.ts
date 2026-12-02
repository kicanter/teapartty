// Serves the client web page for local dev:
// - index.html
// - style.css
// - shell.js
// - teapartty.wasm
//
// Listens on 127.0.0.1:8081, configurable with HOST/WEB_PORT env vars.

import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.WEB_PORT ?? 8081);
const ROOT = fileURLToPath(new URL("..", import.meta.url));

const FILES: Record<string, { path: string; type: string }> = {
    "/": { path: "web/index.html", type: "text/html; charset=utf-8" },
    "/style.css": { path: "web/style.css", type: "text/css; charset=utf-8" },
    "/shell.js": { path: "build/web/shell.js", type: "text/javascript; charset=utf-8" },
    "/teapartty.wasm": { path: "build/teapartty.wasm", type: "application/wasm" },
};

const server = createServer(async (request, response) => {
    const file = FILES[new URL(request.url ?? "/", "http://localhost").pathname];
    if (!file || (request.method !== "GET" && request.method !== "HEAD")) {
        response.writeHead(404).end();
        return;
    }
    try {
        const body = await readFile(ROOT + file.path);
        response.writeHead(200, { "Content-Type": file.type, "Cache-Control": "no-store" });
        response.end(request.method === "HEAD" ? undefined : body);
    } catch {
        response.writeHead(500, { "Content-Type": "text/plain" }).end(`${file.path} is missing; run make web\n`);
    }
});

server.listen(PORT, HOST, () => console.log(`serving the client on http://${HOST}:${PORT}`));

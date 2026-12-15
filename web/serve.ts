// Local stand-in for the Static Web App: serves the page and the built client, and imitates the parts of Static Web
// Apps the page relies on.
// - Dev sign-in at /.auth/login/<provider>: you type any name and are signed in as it, with no password. That's only
//   acceptable because this listens on 127.0.0.1 (HOST changes that only for the dev container, which publishes the
//   port on the host's loopback). /.auth/me and /.auth/logout behave like Static Web Apps'.
// - /api/* goes to the control plane (API_URL, default http://127.0.0.1:8082) for signed-in users only, with the user
//   in the x-ms-client-principal header, like Static Web Apps adds. A client's own copy of that header is dropped.
// - Any other path without a file extension (/, /s/<id>) gets the page, like Static Web Apps' navigation fallback.
// Listens on 127.0.0.1:8081 unless HOST/WEB_PORT say otherwise.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const HOST = process.env.HOST ?? "127.0.0.1";
const PORT = Number(process.env.WEB_PORT ?? 8081);
const API_URL = process.env.API_URL ?? "http://127.0.0.1:8082";
const ROOT = fileURLToPath(new URL("..", import.meta.url));

const FILES: Record<string, { path: string; type: string }> = {
    "/style.css": { path: "web/style.css", type: "text/css; charset=utf-8" },
    "/shell.js": { path: "build/web/shell.js", type: "text/javascript; charset=utf-8" },
    "/renderer.js": { path: "build/web/renderer.js", type: "text/javascript; charset=utf-8" },
    "/teapartty.wasm": { path: "build/teapartty.wasm", type: "application/wasm" },
};
const PAGE = { path: "web/index.html", type: "text/html; charset=utf-8" };
// The same policy as staticwebapp.config.json, but allowing the emulator's ws:// instead of Web PubSub's wss://. It
// keeps scripts in program output (which the page inserts as HTML) from running.
const CONTENT_SECURITY_POLICY = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data:; connect-src 'self' ws://127.0.0.1:*; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const PROVIDERS = ["aad", "github"];
const COOKIE = "teapartty_dev_user";

type Principal = { identityProvider: string; userId: string; userDetails: string; userRoles: string[] };

// The signed-in user, from the dev sign-in cookie: <provider>:<name>.
function principal(request: IncomingMessage): Principal | null {
    const cookie = (request.headers.cookie ?? "").split(/;\s*/).find(part => part.startsWith(COOKIE + "="));
    if (!cookie) return null;
    const [provider, name] = decodeURIComponent(cookie.slice(COOKIE.length + 1)).split(":", 2);
    if (!PROVIDERS.includes(provider) || !name) return null;
    // A name maps to the same id every time, so signing in as "harry" again is the same user.
    const userId = Buffer.from(name.toLowerCase()).toString("hex");
    return { identityProvider: provider, userId, userDetails: name, userRoles: ["anonymous", "authenticated"] };
}

// Only same-site paths, so a sign-in link can't send someone elsewhere.
function localPath(value: string | null): string {
    return value && value.startsWith("/") && !value.startsWith("//") ? value : "/";
}

function escapeHTML(text: string): string {
    return text.replace(/[&<>"']/g, character => `&#${character.charCodeAt(0)};`);
}

function auth(request: IncomingMessage, response: ServerResponse, url: URL) {
    const [, , action, provider] = url.pathname.split("/");
    if (action === "me") {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ clientPrincipal: principal(request) }));
        return;
    }
    if (action === "logout") {
        response.writeHead(302, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0`, Location: localPath(url.searchParams.get("post_logout_redirect_uri")) }).end();
        return;
    }
    if (action !== "login" || !PROVIDERS.includes(provider)) {
        response.writeHead(404).end();
        return;
    }
    const redirect = localPath(url.searchParams.get("post_login_redirect_uri"));
    const name = (url.searchParams.get("name") ?? "").trim();
    // Like a GitHub username or an email: no spaces, so it can be invited.
    if (!/^[A-Za-z0-9._@-]{1,64}$/.test(name)) {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html>
<meta charset="utf-8"><title>Dev sign-in</title>
<form style="font: 16px system-ui; margin: 4em auto; max-width: 24em">
  <p>Local dev sign-in (${escapeHTML(provider)}). Pick any name. There's no password, so this only runs on loopback.</p>
  <input name="name" autofocus required maxlength="64" pattern="[A-Za-z0-9._@\\-]+" placeholder="your name (no spaces)">
  <input type="hidden" name="post_login_redirect_uri" value="${escapeHTML(redirect)}">
  <button>Sign in</button>
</form>`);
        return;
    }
    const cookie = `${COOKIE}=${encodeURIComponent(`${provider}:${name}`)}; Path=/; HttpOnly; SameSite=Lax`;
    response.writeHead(302, { "Set-Cookie": cookie, Location: redirect }).end();
}

async function api(request: IncomingMessage, response: ServerResponse, url: URL) {
    const user = principal(request);
    if (!user) {
        response.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "sign in first" }));
        return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const headers: Record<string, string> = {
        "x-ms-client-principal": Buffer.from(JSON.stringify(user)).toString("base64"),
    };
    if (request.headers["content-type"]) headers["content-type"] = request.headers["content-type"];
    try {
        const upstream = await fetch(API_URL + url.pathname + url.search, {
            method: request.method, headers, body: chunks.length ? Buffer.concat(chunks) : undefined,
        });
        const body = Buffer.from(await upstream.arrayBuffer());
        response.writeHead(upstream.status, { "Content-Type": upstream.headers.get("content-type") ?? "application/json" }).end(body);
    } catch {
        response.writeHead(502, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "the API isn't running" }));
    }
}

async function file(request: IncomingMessage, response: ServerResponse, url: URL) {
    const known = FILES[url.pathname];
    // Pages (no file extension) all get index.html.
    const target = known ?? (/\.[a-z0-9]+$/i.test(url.pathname) ? null : PAGE);
    if (!target || (request.method !== "GET" && request.method !== "HEAD")) {
        response.writeHead(404).end();
        return;
    }
    try {
        const body = await readFile(ROOT + target.path);
        response.writeHead(200, {
            "Content-Type": target.type, "Cache-Control": "no-store",
            "Content-Security-Policy": CONTENT_SECURITY_POLICY, "X-Content-Type-Options": "nosniff",
        });
        response.end(request.method === "HEAD" ? undefined : body);
    } catch {
        response.writeHead(500, { "Content-Type": "text/plain" }).end(`${target.path} is missing, run make web\n`);
    }
}

const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/.auth/")) auth(request, response, url);
    else if (url.pathname.startsWith("/api/")) api(request, response, url);
    else file(request, response, url);
});

server.listen(PORT, HOST, () => console.log(`serving the client on http://${HOST}:${PORT} (API at ${API_URL})`));

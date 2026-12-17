// A load test: many people in one session, or many small sessions at once, each with a host typing and everyone else
// watching. It measures how long it takes everyone to get the screen when they join, how long a keystroke takes to
// reach everyone's screen, and how long a burst of output takes to reach everyone.
//
// Locally (the default) it starts the Web PubSub emulator and a daemon per session, in the dev container after
// `make dev`:
//   node load.ts single [--viewers 50]
//   node load.ts many [--sessions 20] [--users 3-5]
//
// Against Azure it connects to Web PubSub directly, with tokens it gets from the service (your Azure CLI login needs
// Web PubSub Service Owner on it: allow_load_testing in infra/terraform.tfvars, see infra/README.md):
//   node load.ts single --azure --session <id>                 a session you started in the browser
//   node load.ts many --azure --session <id>,<id>,...           several
//   node load.ts many --azure --create 10                       starts them itself, see below
// The host's typing comes from the script, as the host (it reads the host's id from the session's container). With
// --create, it starts the sessions through the API as you: set TEAPARTTY_COOKIE to your StaticWebAppsAuthCookie
// cookie from the browser, and raise the API's MAX_HOSTED_SESSIONS setting first (each host gets 2). It ends them
// when it's done. Synthetic viewers aren't members (they skip the join API), so they don't show in the member list.
//
//   --marks <n>       keystrokes to time (default 20), --interval <ms> between them (default 300)
//   --flood <lines>   output to push at the end with `seq` (default 20000, 0 skips it)
//   --join-spread <ms>  spread the joins over this long instead of all at once (default 0)
//
// Messages are billed in Azure per recipient, so a big run costs real money: 100 viewers and the default flood is
// roughly a million messages.

import { execFileSync } from "node:child_process";
import { WebSocket } from "ws";
import { Type, freePort, startDaemon, startEmulator } from "./harness.ts";

// --- options ---

const argv = process.argv.slice(2);
const scenario = argv[0];
if (scenario !== "single" && scenario !== "many") {
    console.error("usage: node load.ts single|many [options] (see the top of load.ts)");
    process.exit(2);
}
const option = (name: string, fallback: string) => {
    const at = argv.indexOf(`--${name}`);
    return at >= 0 && at + 1 < argv.length ? argv[at + 1] : fallback;
};
const azure = argv.includes("--azure");
const viewersPerSession = Number(option("viewers", "50"));
const sessionCount = Number(option("sessions", "20"));
const [usersLow, usersHigh] = option("users", "3-5").split("-").map(Number);
const marks = Number(option("marks", "20"));
const markInterval = Number(option("interval", "300"));
const floodLines = Number(option("flood", "20000"));
const joinSpread = Number(option("join-spread", "0"));
const givenSessions = option("session", "").split(",").filter(Boolean);
const createCount = Number(option("create", "0"));

// --- connections ---

type Connection = {
    userId: string;
    socket: WebSocket;
    output: string;            // the last few KB of output, for finding markers
    seen: Map<string, number>; // marker -> when it first showed up
    bytes: number;
    messages: number;
    snapshotAt?: number;       // when its first snapshot came
    controlEpoch?: number;
};

const markerPattern = /(mk\d+x|fl\d+done)/g;

// Connects to Web PubSub at `url` as `userId` and joins the session's out group.
async function connect(url: string, userId: string, session: string): Promise<Connection> {
    const socket = new WebSocket(url, "json.webpubsub.azure.v1");
    const connection: Connection = { userId, socket, output: "", seen: new Map(), bytes: 0, messages: 0 };
    let ackId = 0;
    const acks = new Map<number, (frame: any) => void>();
    socket.on("message", raw => {
        const text = raw.toString();
        const frame = JSON.parse(text);
        if (frame.type === "ack") acks.get(frame.ackId)?.(frame);
        if (frame.type !== "message") return;
        connection.messages++;
        connection.bytes += text.length;
        const data = frame.data;
        if (data?.type === Type.Snapshot && connection.snapshotAt === undefined && (data.target === userId || data.target === "*")) {
            connection.snapshotAt = performance.now();
        }
        if (data?.type === Type.Control_State) connection.controlEpoch = data.epoch;
        if (data?.type === Type.Output) {
            // Keep a tail, so a marker split across two messages is still found.
            connection.output = (connection.output + Buffer.from(data.base64, "base64").toString("latin1")).slice(-4096);
            const now = performance.now();
            for (const match of connection.output.matchAll(markerPattern)) {
                if (!connection.seen.has(match[1])) connection.seen.set(match[1], now);
            }
        }
    });
    await new Promise<void>((resolve, reject) => { socket.on("open", resolve); socket.on("error", reject); });
    (connection as any).request = (frame: object) => new Promise<any>(resolve => {
        const id = ++ackId;
        acks.set(id, resolve);
        socket.send(JSON.stringify({ ...frame, ackId: id }));
    });
    const joined = await request(connection, { type: "joinGroup", group: `s:${session}:out` });
    if (!joined.success) throw new Error(`${userId} couldn't join s:${session}:out`);
    return connection;
}

const request = (connection: Connection, frame: object): Promise<any> => (connection as any).request(frame);
const sendToDaemon = (connection: Connection, session: string, data: object) =>
    request(connection, { type: "sendToGroup", group: `s:${session}:in`, dataType: "json", data: { version: 1, ...data } });

let inputSeq = 0;
const typeText = (host: Connection, session: string, text: string) =>
    sendToDaemon(host, session, { type: Type.Input, epoch: host.controlEpoch ?? 0, seq: ++inputSeq, base64: Buffer.from(text).toString("base64") });

async function waitFor(condition: () => boolean, timeoutMs: number, what: string) {
    const deadline = performance.now() + timeoutMs;
    while (!condition()) {
        if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 20));
    }
}

// --- where sessions come from ---

type Target = {
    // The URL a user connects with.
    url: (session: string, userId: string) => Promise<string>;
    // The session's host's user id, which the daemon takes input from.
    hostOf: (session: string) => string;
    sessions: string[];
    finish: () => Promise<void>;
};

async function localTarget(count: number): Promise<Target> {
    const port = freePort();
    await startEmulator(port);
    const sessions = Array.from({ length: count }, (_, index) => `load${index}`);
    await Promise.all(sessions.map(session => startDaemon(port, session, `host-${session}`)));
    return {
        sessions,
        hostOf: session => `host-${session}`,
        url: async (session, userId) => {
            const query = new URLSearchParams([
                ["user", userId],
                ["role", `webpubsub.joinLeaveGroup.s:${session}:out`],
                ["role", `webpubsub.sendToGroup.s:${session}:in`],
            ]);
            return `ws://127.0.0.1:${port}/client/hubs/teapartty?${query}`;
        },
        finish: async () => {},
    };
}

const terraform = (name: string) => execFileSync("terraform", ["-chdir=../infra", "output", "-raw", name], { encoding: "utf8" }).trim();
const az = (...args: string[]) => execFileSync("az", args, { encoding: "utf8" }).trim();

async function azureTarget(): Promise<Target> {
    const pubsub = terraform("web_pubsub_hostname");
    const sessionsGroup = terraform("sessions_resource_group");
    const site = `https://${terraform("static_web_app_hostname")}`;
    const cookie = process.env.TEAPARTTY_COOKIE;
    let entraToken = az("account", "get-access-token", "--resource", "https://webpubsub.azure.com", "--query", "accessToken", "-o", "tsv");

    // Sessions started here, through the API as you, to end afterwards.
    const created: string[] = [];
    const api = (method: string, path: string, body?: object) => fetch(`${site}${path}`, {
        method, headers: { cookie: `StaticWebAppsAuthCookie=${cookie}`, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
    });
    if (createCount > 0) {
        if (!cookie) throw new Error("--create needs TEAPARTTY_COOKIE (your StaticWebAppsAuthCookie from the browser)");
        for (let index = 0; index < createCount; index++) {
            const response = await api("POST", "/api/v1/sessions", { title: `load ${index}` });
            const body: any = await response.json().catch(() => ({}));
            if (response.status !== 201) throw new Error(`creating session ${index}: ${response.status} ${body.error ?? ""}`);
            created.push(body.id);
        }
        console.log(`started ${created.length} sessions, waiting for their daemons...`);
        const deadline = performance.now() + 180_000;
        for (const id of created) {
            for (;;) {
                const session: any = await (await api("GET", `/api/v1/sessions/${id}`)).json().catch(() => ({}));
                if (session.status === "active") break;
                if (performance.now() > deadline) throw new Error(`session ${id} never started (${session.status})`);
                await new Promise(resolve => setTimeout(resolve, 2000));
            }
        }
    }
    const sessions = [...givenSessions, ...created];
    if (sessions.length === 0) throw new Error("--azure needs --session <id>[,<id>...] or --create <n>");

    // The host's id is in the session container's settings (not a secret, the daemon compares senders to it).
    const hosts = new Map<string, string>();
    for (const session of sessions) {
        hosts.set(session, az("container", "show", "-g", sessionsGroup, "-n", `session-${session}`, "--query",
            "containers[0].environmentVariables[?name=='HOST_USER_ID'].value | [0]", "-o", "tsv"));
    }
    return {
        sessions,
        hostOf: session => hosts.get(session)!,
        url: async (session, userId) => {
            const query = new URLSearchParams([
                ["userId", userId],
                ["role", `webpubsub.joinLeaveGroup.s:${session}:out`],
                ["role", `webpubsub.sendToGroup.s:${session}:in`],
                ["minutesToExpire", "60"],
                ["api-version", "2024-01-01"],
            ]);
            for (let attempt = 0; ; attempt++) {
                const response = await fetch(`https://${pubsub}/api/hubs/teapartty/:generateToken?${query}`, {
                    method: "POST", headers: { authorization: `Bearer ${entraToken}` },
                });
                if (response.ok) return `wss://${pubsub}/client/hubs/teapartty?access_token=${(await response.json() as any).token}`;
                if (response.status === 403) {
                    throw new Error("Web PubSub refused a token: your login needs Web PubSub Service Owner (allow_load_testing)");
                }
                if (attempt >= 3) throw new Error(`getting a token: ${response.status}`);
                await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
                entraToken = az("account", "get-access-token", "--resource", "https://webpubsub.azure.com", "--query", "accessToken", "-o", "tsv");
            }
        },
        finish: async () => {
            for (const id of created) await api("DELETE", `/api/v1/sessions/${id}`);
            if (created.length) console.log(`ended the ${created.length} sessions it started`);
        },
    };
}

// --- the run ---

type SessionRun = { session: string; host: Connection; viewers: Connection[] };

const percentile = (values: number[], fraction: number) => {
    if (values.length === 0) return NaN;
    const sorted = [...values].sort((first, second) => first - second);
    return sorted[Math.min(sorted.length - 1, Math.floor(fraction * sorted.length))];
};
const summary = (label: string, values: number[], unit = "ms") => {
    const format = (value: number) => Number.isNaN(value) ? "-" : `${Math.round(value)}`;
    console.log(`  ${label.padEnd(28)} p50 ${format(percentile(values, 0.5)).padStart(6)}  p95 ${format(percentile(values, 0.95)).padStart(6)}  ` +
        `p99 ${format(percentile(values, 0.99)).padStart(6)}  max ${format(Math.max(...values)).padStart(6)} ${unit}  (${values.length})`);
};

async function main() {
    const count = scenario === "single" ? (azure ? givenSessions.length || createCount || 1 : 1) : (azure ? 0 : sessionCount);
    const target = azure ? await azureTarget() : await localTarget(count);
    const viewerCount = (session: string, index: number) => scenario === "single" ? viewersPerSession
        : Math.max(0, usersLow + ((index * 7 + session.length) % (usersHigh - usersLow + 1)) - 1); // the host is one of the users
    try {
        // Hosts first, each with the current epoch (a Control_State follows any snapshot request).
        const runs: SessionRun[] = [];
        for (const session of target.sessions) {
            const hostId = target.hostOf(session);
            const host = await connect(await target.url(session, hostId), hostId, session);
            await sendToDaemon(host, session, { type: Type.Snapshot_Request });
            await waitFor(() => host.controlEpoch !== undefined, 20_000, `the control state in ${session}`);
            runs.push({ session, host, viewers: [] });
        }

        // Everyone else joins (all at once, or spread out), and asks for the screen like a page does.
        const totalViewers = runs.reduce((sum, run, index) => sum + viewerCount(run.session, index), 0);
        console.log(`${scenario}: ${runs.length} session${runs.length === 1 ? "" : "s"}, ${totalViewers} viewers` +
            `${azure ? " (Azure)" : " (local)"}`);
        const joinStarted = performance.now();
        const connectTimes: number[] = [];
        await Promise.all(runs.flatMap((run, runIndex) => Array.from({ length: viewerCount(run.session, runIndex) }, async (_, index) => {
            if (joinSpread) await new Promise(resolve => setTimeout(resolve, Math.random() * joinSpread));
            const userId = azure ? `${run.session}/load/${index}` : `viewer-${index}`;
            const started = performance.now();
            const viewer = await connect(await target.url(run.session, userId), userId, run.session);
            connectTimes.push(performance.now() - started);
            (viewer as any).joinStarted = performance.now();
            run.viewers.push(viewer);
            await sendToDaemon(viewer, run.session, { type: Type.Snapshot_Request });
        })));
        const everyone = runs.flatMap(run => run.viewers);
        await waitFor(() => everyone.every(viewer => viewer.snapshotAt !== undefined), 60_000, "everyone's snapshot").catch(error => console.log(`  ${error.message}`));
        const joinedIn = performance.now() - joinStarted;
        const snapshotTimes = everyone.filter(viewer => viewer.snapshotAt !== undefined).map(viewer => viewer.snapshotAt! - (viewer as any).joinStarted);

        // Keystrokes: each host types a marker, and each viewer's screen shows it when its echo arrives.
        const sent = new Map<string, number>();
        for (let mark = 0; mark < marks; mark++) {
            await Promise.all(runs.map(async (run, runIndex) => {
                const marker = `mk${runIndex * 1000 + mark}x`;
                sent.set(`${run.session} ${marker}`, performance.now());
                // Its own command line, so it never straddles where the shell wraps a long line.
                await typeText(run.host, run.session, `: ${marker}\r`);
            }));
            await new Promise(resolve => setTimeout(resolve, markInterval));
        }
        await waitFor(() => runs.every((run, runIndex) => run.viewers.every(viewer => viewer.seen.has(`mk${runIndex * 1000 + marks - 1}x`))),
            20_000, "the last keystroke everywhere").catch(error => console.log(`  ${error.message}`));
        const keystrokeTimes: number[] = [];
        let missed = 0;
        for (const [runIndex, run] of runs.entries()) {
            for (let mark = 0; mark < marks; mark++) {
                const marker = `mk${runIndex * 1000 + mark}x`;
                const sentAt = sent.get(`${run.session} ${marker}`)!;
                for (const viewer of run.viewers) {
                    const seenAt = viewer.seen.get(marker);
                    if (seenAt === undefined) missed++;
                    else keystrokeTimes.push(seenAt - sentAt);
                }
            }
        }

        // A burst of output: every host runs seq at once, and it's done for a viewer when the end marker shows.
        const floodTimes: number[] = [];
        let floodBytes = 0;
        if (floodLines > 0) {
            const before = everyone.reduce((sum, viewer) => sum + viewer.bytes, 0);
            const floodStarted = performance.now();
            await Promise.all(runs.map((run, runIndex) =>
                typeText(run.host, run.session, `seq 1 ${floodLines}; echo fl$((${runIndex}+1))done\r`)));
            await waitFor(() => runs.every((run, runIndex) => run.viewers.every(viewer => viewer.seen.has(`fl${runIndex + 1}done`))),
                120_000, "the end of the output everywhere").catch(error => console.log(`  ${error.message}`));
            for (const [runIndex, run] of runs.entries()) {
                for (const viewer of run.viewers) {
                    const seenAt = viewer.seen.get(`fl${runIndex + 1}done`);
                    if (seenAt !== undefined) floodTimes.push(seenAt - floodStarted);
                }
            }
            floodBytes = everyone.reduce((sum, viewer) => sum + viewer.bytes, 0) - before;
        }

        const messages = everyone.reduce((sum, viewer) => sum + viewer.messages, 0) + runs.reduce((sum, run) => sum + run.host.messages, 0);
        console.log(`  everyone joined in ${Math.round(joinedIn)} ms`);
        summary("connecting", connectTimes);
        summary("joining (until the screen)", snapshotTimes);
        summary("keystroke to every screen", keystrokeTimes);
        if (floodLines > 0) summary(`${floodLines} lines to every screen`, floodTimes);
        console.log(`  missed keystrokes: ${missed}, messages received: ${messages}, flood traffic: ${(floodBytes / 1e6).toFixed(1)} MB`);
    } finally {
        await target.finish();
    }
}

main().then(() => process.exit(0), error => {
    console.error(error);
    process.exit(1);
});

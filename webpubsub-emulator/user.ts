// A command-line session user, for trying the daemon without a browser. Joins a session through the emulator like a
// browser would, writes the decoded terminal output to stdout, and sends whatever arrives on stdin as Input. Other
// messages are logged to stderr.
//
//   node user.ts <session-id> [user-id]      (PORT, default 8080)

import { WebSocket } from "ws";

const [session, user = "user"] = process.argv.slice(2);
if (!session) {
    console.error("usage: node user.ts <session-id> [user-id]");
    process.exit(2);
}
const PORT = Number(process.env.PORT ?? 8080);
const IN = `s:${session}:in`;
const OUT = `s:${session}:out`;
const INPUT = 1;
const OUTPUT = 7;

const query = new URLSearchParams([
    ["user", user],
    ["role", `webpubsub.joinLeaveGroup.${OUT}`],
    ["role", `webpubsub.sendToGroup.${IN}`],
]);
const socket = new WebSocket(`ws://127.0.0.1:${PORT}/client/hubs/teapartty?${query}`, "json.webpubsub.azure.v1");

let inputSeq = 0;
socket.on("open", () => {
    socket.send(JSON.stringify({ type: "joinGroup", group: OUT, ackId: 1 }));
    process.stdin.on("data", chunk => {
        const data = { version: 1, type: INPUT, epoch: 0, seq: ++inputSeq, base64: Buffer.from(chunk).toString("base64") };
        socket.send(JSON.stringify({ type: "sendToGroup", group: IN, dataType: "json", data }));
    });
    process.stdin.on("end", () => setTimeout(() => socket.close(), 500));
});

socket.on("message", raw => {
    const frame = JSON.parse(raw.toString());
    if (frame.type === "message" && frame.data?.type === OUTPUT) {
        process.stdout.write(Buffer.from(frame.data.base64, "base64"));
    } else if (frame.type === "ack" && !frame.success) {
        console.error(`rejected: ${frame.error?.name} ${frame.error?.message}`);
    } else if (frame.type === "message") {
        console.error(`message: ${JSON.stringify(frame.data)}`);
    }
});

socket.on("close", () => process.exit(0));
socket.on("error", error => {
    console.error(`connection failed: ${error.message}`);
    process.exit(1);
});

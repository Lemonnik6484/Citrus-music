const WebSocket = require('ws');
const readline = require('readline');

const wss = new WebSocket.Server({ port: 8989 });

let client = null;

wss.on('connection', (ws) => {
    console.log("Extension connected");
    client = ws;
});

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

console.log("Type commands:");
console.log(" - next");
console.log(" - previous");
console.log(" - pause");
console.log(" - play <song>");
console.log(" - restart");
console.log(" - like");
console.log(" - dislike");
console.log(" - louder");
console.log(" - quieter");

rl.on('line', (line) => {
    if (!client) {
        console.log("No extension connected");
        return;
    }

    switch (true) {
        case line === "next":
            client.send(JSON.stringify({ action: "next" }));
            break;

        case line === "previous":
            client.send(JSON.stringify({ action: "previous" }));
            break;

        case line === "pause":
            client.send(JSON.stringify({ action: "play_pause" }));
            break;

        case line.startsWith("play "):
            client.send(JSON.stringify({
                action: "play_query",
                query: line.slice(5)
            }));
            break;

        case line === "restart":
            client.send(JSON.stringify({ action: "start_over" }));
            break;

        case line === "like":
            client.send(JSON.stringify({ action: "like" }));
            break;

        case line === "dislike":
            client.send(JSON.stringify({ action: "dislike" }));
            break;

        case line === "louder":
            client.send(JSON.stringify({ action: "louder" }));
            break;

        case line === "quieter":
            client.send(JSON.stringify({ action: "quieter" }));
            break;

        default:
            console.log("Unknown command");
    }
});
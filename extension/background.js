let ws;

function connect() {
    ws = new WebSocket("ws://localhost:8989");

    ws.onopen = () => {
        console.log("Connected to Node");
    };

    ws.onmessage = async (event) => {
        const msg = JSON.parse(event.data);

        const tabs = await browser.tabs.query({
            url: "*://music.youtube.com/*"
        });

        if (!tabs.length) {
            console.log("No YouTube Music tab found");
            return;
        }

        browser.tabs.sendMessage(tabs[0].id, msg);
    };

    ws.onclose = () => {
        console.log("🔁 Disconnected, retrying...");
        setTimeout(connect, 1000);
    };

    ws.onerror = () => {
        ws.close();
    };
}

// start loop
connect();
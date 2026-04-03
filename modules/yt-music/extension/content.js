browser.runtime.onMessage.addListener((msg) => {
    switch (msg.action) {
        case "next":
            pressKey("N", true);
            break;

        case "previous":
            pressKey("P", true);
            break;

        case "play_pause":
            pressKey(" ");
            break;

        case "play_query":
            const input = document.querySelector('input');
            if (!input) {
                window.location.href = "https://music.youtube.com/search?q=" + encodeURIComponent(msg.query);

                clickFirstSong();
                return;
            }
            input.focus();
            input.value = msg.query;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            pressKey("Enter");
            clickFirstSong();
            break;

        case "start_over":
            pressKey(" ");
            for (let i = 0; i < 50; i++) {
                pressKey("h");
            }
            pressKey(" ");
            break;

        case "like":
            pressKey("+");
            break;

        case "dislike":
            pressKey("_");
            break;

        case "louder":
            pressKey("=");
            break;

        case "quieter":
            pressKey("-");
            break;
    }

    function clickFirstSong() {
        const interval = setInterval(() => {
            const results = document.querySelectorAll('.ytmusic-responsive-list-item-renderer');

            for (const result of results) {
                const link = result.querySelector('a[href*="watch"]');

                if (link) {
                    clearInterval(interval);
                    link.click();
                    return;
                }
            }
        }, 500);
    }

    function clickFirstChannel() {
        const interval = setInterval(() => {
            const results = document.querySelectorAll('.ytmusic-responsive-list-item-renderer');

            for (const result of results) {
                const link = result.querySelector('a[href*="channel"]');

                if (link) {
                    clearInterval(interval);
                    link.click();
                    return;
                }
            }
        }, 500);
    }

    function pressKey(key, shiftKey = false) {
        document.dispatchEvent(new KeyboardEvent("keydown", {
            key: key,
            shiftKey: shiftKey,
            bubbles: true
        }));
    }
});
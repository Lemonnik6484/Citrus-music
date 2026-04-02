# Citrus

`Citrus` is a small voice music controller for YT Music 

## Voice control

Voice commands use Vosk and work by the wake phrase `music`

Examples:

- `music next`
- `music pause`
- `music play bohemian rhapsody`
- `music rush`
- `music` then say `play bohemian rhapsody` within a few seconds.

Alias example:

```json
{
  "rush": "rush troye sivan",
  "truth": "truth or dare"
}
```

With that config:

- `music rush`
- `music play rush`

Both send a search for `rush troye sivan`.

You can reload alias changes without restarting:

- `reload aliases`
- `music reload aliases`

### Setup

1. Install dependencies: `npm install`
2. Download a Vosk model and unpack it somewhere local. (I used `vosk-model-small-en-us-0.15`)
3. Put your configuration in `.env`.
4. Optionally edit `speech-vocab.txt` with song names, artists, playlists, or spoken alias phrases you want recognized more reliably.
5. Optionally edit `song-aliases.json` to map spoken shortcuts to full search queries.

Example:

```bash
cat > .env <<'EOF'
VOSK_MODEL_PATH=/path/to/vosk-model-small-en-us-0.15
VOSK_WAKE_PHRASE=music
VOSK_VOCAB_PATH=./speech-vocab.txt
VOSK_ALIAS_PATH=./song-aliases.json
VOSK_MIC_DEVICE=default
EOF

npm start
```

### Optional environment variables

- `VOSK_WAKE_PHRASE`
  Defaults to `music`
- `VOSK_VOCAB_PATH`
  Defaults to `./speech-vocab.txt`
- `VOSK_SAMPLE_RATE`
  Defaults to `16000`
- `VOSK_ACTIVATION_MS`
  Defaults to `8000`
- `VOSK_ALIAS_PATH`
  Defaults to `./song-aliases.json`
- `VOSK_MIC_DEVICE`
  Linux only. Defaults to `default` instead of `mic`'s built-in `plughw:1,0`.
- `VOSK_MIC_DEBUG`
  Set to `1` to print the underlying recorder diagnostics.
- `CITRUS_WS_PORT`
  Defaults to `8989`

If voice control still does not start on Linux, run `arecord -L` or `arecord -l` and set `VOSK_MIC_DEVICE` to the correct ALSA capture device. If needed, set `VOSK_MIC_DEBUG=1` to print recorder diagnostics.

import argparse
import asyncio
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import websockets
from vosk import KaldiRecognizer, Model, SetLogLevel


COMMANDS = [
    {"phrases": ["next", "skip", "skip song"], "action": "next"},
    {"phrases": ["previous", "back", "previous song"], "action": "previous"},
    {"phrases": ["pause", "resume", "play", "unpause"], "action": "play_pause"},
    {"phrases": ["restart", "start over"], "action": "start_over"},
    {"phrases": ["like", "thumbs up"], "action": "like"},
    {"phrases": ["dislike", "thumbs down"], "action": "dislike"},
    {"phrases": ["louder", "volume up", "turn it up"], "action": "louder"},
    {"phrases": ["quieter", "volume down", "turn it down"], "action": "quieter"},
]


def normalize_text(value: str) -> str:
    normalized = "".join(char.lower() if (char.isalnum() or char.isspace() or char == "_") else " " for char in str(value or ""))
    return " ".join(normalized.split())


def parse_env_file(path: Path) -> None:
    if not path.exists():
        return

    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip()
        if value[:1] == value[-1:] and value[:1] in {"'", '"'}:
            value = value[1:-1]
        os.environ.setdefault(key, value)


def get_env_str(name: str, default: str) -> str:
    value = os.environ.get(name)
    if value is None:
        return default
    value = value.strip()
    return value or default


def get_env_int(name: str, default: int) -> int:
    raw_value = os.environ.get(name)
    if raw_value is None:
        return default

    try:
        return int(str(raw_value).strip())
    except (TypeError, ValueError):
        print(f"Invalid {name}={raw_value!r}; using default {default}", file=sys.stderr)
        return default


def get_env_project_path(name: str, default: str, project_root: Path) -> Path:
    raw_value = get_env_str(name, default)
    candidate = Path(raw_value).expanduser()
    if not candidate.is_absolute():
        candidate = project_root / candidate
    return candidate.resolve()


def load_vocabulary(file_path: Path) -> list[str]:
    if not file_path.exists():
        return []

    contents = file_path.read_text(encoding="utf-8").strip()
    if not contents:
        return []

    if file_path.suffix.lower() == ".json":
        parsed = json.loads(contents)
        if not isinstance(parsed, list):
            raise ValueError(f"Vocabulary file must be a JSON array: {file_path}")
        phrases = []
        for value in parsed:
            phrase = normalize_text(str(value))
            if phrase:
                phrases.append(phrase)
        return phrases

    phrases = []
    for raw_line in contents.splitlines():
        phrase = normalize_text(raw_line.split("#", 1)[0].strip())
        if phrase:
            phrases.append(phrase)
    return phrases


def load_aliases(file_path: Path) -> dict[str, str]:
    if not file_path.exists():
        return {}

    contents = file_path.read_text(encoding="utf-8").strip()
    if not contents:
        return {}

    parsed = json.loads(contents)
    aliases: dict[str, str] = {}

    if isinstance(parsed, list):
        for entry in parsed:
            if not isinstance(entry, dict):
                continue
            alias = normalize_text(entry.get("alias", ""))
            query = str(entry.get("query", "")).strip()
            if alias and query:
                aliases[alias] = query
        return aliases

    if isinstance(parsed, dict):
        for alias_key, query_value in parsed.items():
            alias = normalize_text(alias_key)
            query = str(query_value or "").strip()
            if alias and query:
                aliases[alias] = query
        return aliases

    raise ValueError(f"Alias file must be a JSON object or array: {file_path}")


def build_grammar(wake_phrase: str, custom_vocabulary: list[str], aliases: dict[str, str]) -> list[str]:
    phrase_set = {"[unk]", wake_phrase}

    for command in COMMANDS:
        for phrase in command["phrases"]:
            phrase_set.add(phrase)
            phrase_set.add(f"{wake_phrase} {phrase}")

    for phrase in custom_vocabulary:
        phrase_set.add(phrase)
        phrase_set.add(f"play {phrase}")
        phrase_set.add(f"{wake_phrase} play {phrase}")

    for alias, query in aliases.items():
        normalized_query = normalize_text(query)
        phrase_set.add(alias)
        phrase_set.add(f"play {alias}")
        phrase_set.add(f"{wake_phrase} {alias}")
        phrase_set.add(f"{wake_phrase} play {alias}")
        if normalized_query:
            phrase_set.add(normalized_query)
            phrase_set.add(f"play {normalized_query}")
            phrase_set.add(f"{wake_phrase} play {normalized_query}")

    return sorted(phrase_set)


def shutil_which(command: str) -> str | None:
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        candidate = Path(directory) / command
        if candidate.exists() and os.access(candidate, os.X_OK):
            return str(candidate)
    return None


class VoiceController:
    def __init__(
        self,
        *,
        model_path: str | None,
        sample_rate: int,
        mic_device: str,
        wake_phrase: str,
        vocab_path: Path,
        alias_path: Path,
        on_transcript,
    ) -> None:
        self.model_path = Path(model_path).expanduser() if model_path else None
        self.sample_rate = sample_rate
        self.mic_device = mic_device
        self.wake_phrase = wake_phrase
        self.vocab_path = vocab_path
        self.alias_path = alias_path
        self.on_transcript = on_transcript
        self.play_aliases: dict[str, str] = {}
        self.model: Model | None = None
        self.recognizer: KaldiRecognizer | None = None
        self.process: subprocess.Popen[bytes] | None = None
        self.thread: threading.Thread | None = None
        self.stop_event = threading.Event()
        self.lock = threading.Lock()

    def start(self) -> bool:
        if not self.model_path:
            print("Voice control disabled: set VOSK_MODEL_PATH to enable Vosk")
            return False

        if not self.model_path.exists():
            print(f"Voice control disabled: VOSK_MODEL_PATH does not exist: {self.model_path}", file=sys.stderr)
            return False

        if sys.platform != "linux":
            print("Voice control disabled: Python microphone capture is only configured for Linux", file=sys.stderr)
            return False

        if not shutil_which("arecord"):
            print("Voice control disabled: arecord was not found on PATH", file=sys.stderr)
            return False

        try:
            SetLogLevel(0)
            self.model = Model(str(self.model_path))
            self.reload()
        except Exception as error:
            print("Voice control disabled: failed to initialize recognizer grammar", file=sys.stderr)
            print(str(error), file=sys.stderr)
            self.close()
            return False

        self.thread = threading.Thread(target=self._run, name="citrus-voice", daemon=True)
        self.thread.start()
        print(f'Voice control active. Wake phrase: "{self.wake_phrase}"')
        print(f'Microphone device: "{self.mic_device}"')
        self.log_config_summary()
        return True

    def reload(self) -> None:
        if not self.model:
            return

        custom_vocabulary = load_vocabulary(self.vocab_path)
        self.play_aliases = load_aliases(self.alias_path)
        grammar = build_grammar(self.wake_phrase, custom_vocabulary, self.play_aliases)
        with self.lock:
            self.recognizer = KaldiRecognizer(self.model, self.sample_rate, json.dumps(grammar))

    def log_config_summary(self) -> None:
        vocabulary_count = len(load_vocabulary(self.vocab_path))
        if vocabulary_count:
            print(f"Loaded {vocabulary_count} custom vocabulary phrase(s) from {self.vocab_path}")
        if self.play_aliases:
            print(f"Loaded {len(self.play_aliases)} alias(es) from {self.alias_path}")

    def _run(self) -> None:
        command = [
            "arecord",
            "-q",
            "-t",
            "raw",
            "-f",
            "S16_LE",
            "-c",
            "1",
            "-r",
            str(self.sample_rate),
        ]
        if self.mic_device and self.mic_device != "default":
            command.extend(["-D", self.mic_device])

        try:
            self.process = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        except OSError as error:
            print(f"Microphone error: failed to start arecord: {error}", file=sys.stderr)
            return

        assert self.process.stdout is not None
        while not self.stop_event.is_set():
            data = self.process.stdout.read(4000)
            if not data:
                break

            with self.lock:
                recognizer = self.recognizer

            if recognizer is None:
                continue

            if recognizer.AcceptWaveform(data):
                payload = json.loads(recognizer.Result())
                self.on_transcript(payload.get("text", ""))

        if not self.stop_event.is_set():
            print(f'Microphone recorder exited unexpectedly. Check VOSK_MIC_DEVICE (current: "{self.mic_device}").', file=sys.stderr)

    def close(self) -> None:
        self.stop_event.set()
        if self.process and self.process.poll() is None:
            self.process.terminate()
        if self.thread and self.thread.is_alive():
            self.thread.join(timeout=1)
        self.process = None
        self.thread = None
        self.recognizer = None
        self.model = None


class CitrusApp:
    def __init__(self, loop: asyncio.AbstractEventLoop, project_root: Path) -> None:
        self.loop = loop
        self.project_root = project_root
        self.wake_phrase = normalize_text(get_env_str("VOSK_WAKE_PHRASE", "music"))
        self.activation_ms = get_env_int("VOSK_ACTIVATION_MS", 8000)
        self.sample_rate = get_env_int("VOSK_SAMPLE_RATE", 16000)
        self.vocab_path = get_env_project_path("VOSK_VOCAB_PATH", "speech-vocab.txt", project_root)
        self.alias_path = get_env_project_path("VOSK_ALIAS_PATH", "song-aliases.json", project_root)
        model_path = os.environ.get("VOSK_MODEL_PATH")
        if model_path:
            candidate = Path(model_path).expanduser()
            self.model_path = str(candidate if candidate.is_absolute() else (project_root / candidate).resolve())
        else:
            self.model_path = None
        self.mic_device = get_env_str("VOSK_MIC_DEVICE", "default")
        self.ws_port = get_env_int("CITRUS_WS_PORT", 8989)
        self.activation_expires_at = 0.0
        self.play_aliases: dict[str, str] = {}
        self.client = None
        self.voice_controller = VoiceController(
            model_path=self.model_path,
            sample_rate=self.sample_rate,
            mic_device=self.mic_device,
            wake_phrase=self.wake_phrase,
            vocab_path=self.vocab_path,
            alias_path=self.alias_path,
            on_transcript=self._on_transcript,
        )

    def print_banner(self) -> None:
        print("Available commands:")
        print(" - next")
        print(" - previous")
        print(" - pause")
        print(" - play <song>")
        print(" - restart")
        print(" - like")
        print(" - dislike")
        print(" - louder")
        print(" - quieter")
        print(" - reload aliases")
        print(f'Voice wake phrase: "{self.wake_phrase}"')

    def reload_alias_config(self, announce_success: bool = False) -> None:
        try:
            self.play_aliases = load_aliases(self.alias_path)
            self.voice_controller.play_aliases = dict(self.play_aliases)
            if announce_success:
                print(f"Loaded {len(self.play_aliases)} alias(es) from {self.alias_path}")
        except Exception as error:
            print(f"Failed to load aliases from {self.alias_path}", file=sys.stderr)
            print(str(error), file=sys.stderr)

    def resolve_play_query(self, raw_query: str) -> str:
        normalized_query = normalize_text(raw_query)
        return self.play_aliases.get(normalized_query, str(raw_query or "").strip())

    def parse_command(self, input_value: str):
        raw_input = str(input_value or "").strip()
        normalized = normalize_text(raw_input)
        if not normalized:
            return None

        if normalized in {"reload aliases", "reload alias", "reload config"}:
            return {"action": "reload_aliases"}

        if normalized.startswith("play "):
            raw_query = raw_input.split(" ", 1)[1].strip()
            return {"action": "play_query", "query": self.resolve_play_query(raw_query)}

        for command in COMMANDS:
            if normalized in command["phrases"]:
                return {"action": command["action"]}

        aliased_query = self.play_aliases.get(normalized)
        if aliased_query:
            return {"action": "play_query", "query": aliased_query}

        return None

    async def execute_command(self, command: dict, source: str) -> None:
        if command["action"] == "reload_aliases":
            self.reload_alias_config(announce_success=True)
            try:
                self.voice_controller.reload()
                self.voice_controller.log_config_summary()
            except Exception as error:
                print(f"Failed to reload voice grammar: {error}", file=sys.stderr)
            print(f"[{source}] -> reload aliases")
            return

        await self.dispatch_command(command, source)

    async def dispatch_command(self, command: dict, source: str) -> None:
        if self.client is None:
            print(f"No extension connected for {source} command")
            return

        await self.client.send(json.dumps(command))
        detail = f" {command['query']}" if "query" in command else ""
        print(f"[{source}] -> {command['action']}{detail}")

    async def handle_recognition_result(self, transcript: str) -> None:
        normalized = normalize_text(transcript)
        if not normalized:
            return

        wake_index = normalized.find(self.wake_phrase)
        if wake_index != -1:
            self.activation_expires_at = time.monotonic() + (self.activation_ms / 1000)
            trailing_phrase = normalized[wake_index + len(self.wake_phrase):].strip()
            print(f'[voice] wake phrase detected: "{normalized}"')
            if not trailing_phrase:
                return
            command = self.parse_command(trailing_phrase)
            if command:
                await self.execute_command(command, "voice")
            else:
                print(f'[voice] heard after wake phrase but no command matched: "{trailing_phrase}"')
            return

        if time.monotonic() > self.activation_expires_at:
            return

        command = self.parse_command(normalized)
        if command:
            await self.execute_command(command, "voice")
            self.activation_expires_at = 0
            return

        print(f'[voice] active window ignored unmatched phrase: "{normalized}"')

    def _on_transcript(self, transcript: str) -> None:
        asyncio.run_coroutine_threadsafe(self.handle_recognition_result(transcript), self.loop)

    async def websocket_handler(self, websocket) -> None:
        print("Extension connected")
        self.client = websocket
        try:
            await websocket.wait_closed()
        finally:
            if self.client is websocket:
                self.client = None

    async def stdin_loop(self) -> None:
        while True:
            line = await asyncio.to_thread(sys.stdin.readline)
            if line == "":
                return
            command = self.parse_command(line)
            if not command:
                print("Unknown command")
                continue
            await self.execute_command(command, "typed")

    async def run(self) -> None:
        self.print_banner()
        self.reload_alias_config(announce_success=True)
        try:
            async with websockets.serve(self.websocket_handler, "127.0.0.1", self.ws_port):
                self.voice_controller.start()
                await self.stdin_loop()
        except OSError as error:
            raise RuntimeError(f"Failed to bind WebSocket server on 127.0.0.1:{self.ws_port}: {error}") from error

    def close(self) -> None:
        self.voice_controller.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Citrus YouTube Music controller")
    parser.add_argument("--env-file", default=".env", help="Path to the environment file")
    args = parser.parse_args()

    project_root = Path(__file__).resolve().parent
    env_path = Path(args.env_file).expanduser()
    if not env_path.is_absolute():
        env_path = project_root / env_path
    parse_env_file(env_path.resolve())

    loop = asyncio.new_event_loop()
    asyncio.set_event_loop(loop)
    app = CitrusApp(loop, project_root)
    try:
        loop.run_until_complete(app.run())
    except KeyboardInterrupt:
        pass
    except RuntimeError as error:
        print(str(error), file=sys.stderr)
        return 1
    finally:
        app.close()
        loop.run_until_complete(loop.shutdown_asyncgens())
        loop.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

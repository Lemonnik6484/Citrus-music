require('dotenv').config();

const WebSocket = require('ws');
const readline = require('readline');
const fs = require('fs');
const path = require('path');

const WAKE_PHRASE = normalizeText(process.env.VOSK_WAKE_PHRASE || 'music');
const ACTIVATION_MS = Number.parseInt(process.env.VOSK_ACTIVATION_MS || '8000', 10);
const SAMPLE_RATE = Number.parseInt(process.env.VOSK_SAMPLE_RATE || '16000', 10);
const VOCAB_PATH = path.resolve(process.cwd(), process.env.VOSK_VOCAB_PATH || 'speech-vocab.txt');
const ALIAS_PATH = path.resolve(process.cwd(), process.env.VOSK_ALIAS_PATH || 'song-aliases.json');
const MODEL_PATH = process.env.VOSK_MODEL_PATH;
const MIC_DEVICE = String(process.env.VOSK_MIC_DEVICE || 'default').trim() || 'default';
const MIC_DEBUG = process.env.VOSK_MIC_DEBUG === '1';
const WS_PORT = Number.parseInt(process.env.CITRUS_WS_PORT || '8989', 10);
const wss = new WebSocket.Server({ port: WS_PORT });

const COMMANDS = [
    { phrases: ['next', 'skip', 'skip song'], action: 'next' },
    { phrases: ['previous', 'back', 'previous song'], action: 'previous' },
    { phrases: ['pause', 'resume', 'play', 'unpause'], action: 'play_pause' },
    { phrases: ['restart', 'start over'], action: 'start_over' },
    { phrases: ['like', 'thumbs up'], action: 'like' },
    { phrases: ['dislike', 'thumbs down'], action: 'dislike' },
    { phrases: ['louder', 'volume up', 'turn it up'], action: 'louder' },
    { phrases: ['quieter', 'volume down', 'turn it down'], action: 'quieter' }
];

let client = null;
let activationExpiresAt = 0;
let playAliases = new Map();
let voiceController = null;

wss.on('connection', (ws) => {
    console.log("Extension connected");
    client = ws;
});

wss.on('error', (error) => {
    console.error(`WebSocket server error on port ${WS_PORT}: ${error.message}`);
});

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

console.log("Available commands:");
console.log(" - next");
console.log(" - previous");
console.log(" - pause");
console.log(" - play <song>");
console.log(" - restart");
console.log(" - like");
console.log(" - dislike");
console.log(" - louder");
console.log(" - quieter");
console.log(" - reload aliases");
console.log(`Voice wake phrase: "${WAKE_PHRASE}"`);

rl.on('line', (line) => {
    const command = parseCommand(line);
    if (!command) {
        console.log("Unknown command");
        return;
    }

    executeCommand(command, 'typed');
});

reloadAliasConfig({ announceSuccess: true });
voiceController = startVoiceControl();

function executeCommand(command, source) {
    if (command.action === 'reload_aliases') {
        reloadAliasConfig({ announceSuccess: true });
        if (voiceController) {
            try {
                voiceController.reload();
                logVoiceConfigSummary();
            } catch (error) {
                console.error(`Failed to reload voice grammar: ${error.message}`);
            }
        }
        console.log(`[${source}] -> reload aliases`);
        return;
    }

    dispatchCommand(command, source);
}

function dispatchCommand(command, source) {
    if (!client) {
        console.log(`No extension connected for ${source} command`);
        return;
    }

    client.send(JSON.stringify(command));
    const detail = command.query ? ` ${command.query}` : '';
    console.log(`[${source}] -> ${command.action}${detail}`);
}

function parseCommand(input) {
    const rawInput = String(input || '').trim();
    const normalized = normalizeText(rawInput);
    if (!normalized) {
        return null;
    }

    if (['reload aliases', 'reload alias', 'reload config'].includes(normalized)) {
        return { action: 'reload_aliases' };
    }

    if (normalized.startsWith('play ')) {
        const rawQuery = rawInput.slice(rawInput.indexOf(' ') + 1).trim();
        return {
            action: 'play_query',
            query: resolvePlayQuery(rawQuery)
        };
    }

    for (const command of COMMANDS) {
        if (command.phrases.includes(normalized)) {
            return { action: command.action };
        }
    }

    const aliasedQuery = playAliases.get(normalized);
    if (aliasedQuery) {
        return {
            action: 'play_query',
            query: aliasedQuery
        };
    }

    return null;
}

function startVoiceControl() {
    if (!MODEL_PATH) {
        console.log('Voice control disabled: set VOSK_MODEL_PATH to enable Vosk');
        return null;
    }

    let vosk;
    let mic;

    try {
        vosk = require('vosk');
        mic = require('mic');
    } catch (error) {
        console.error('Voice control disabled: install dependencies with npm install');
        console.error(error.message);
        return null;
    }

    if (!fs.existsSync(MODEL_PATH)) {
        console.error(`Voice control disabled: VOSK_MODEL_PATH does not exist: ${MODEL_PATH}`);
        return null;
    }

    vosk.setLogLevel(0);
    const model = new vosk.Model(MODEL_PATH);
    let recognizer = null;

    const microphoneOptions = {
        rate: String(SAMPLE_RATE),
        channels: '1',
        debug: MIC_DEBUG,
        fileType: 'raw',
        encoding: 'signed-integer',
        endian: 'little',
        bitwidth: '16'
    };

    if (process.platform === 'linux') {
        microphoneOptions.device = MIC_DEVICE;
    }

    const microphone = mic(microphoneOptions);

    const reload = () => {
        const customVocabulary = loadVocabulary(VOCAB_PATH);
        const grammar = buildGrammar(customVocabulary, playAliases);
        const nextRecognizer = new vosk.Recognizer({
            model,
            sampleRate: SAMPLE_RATE,
            grammar
        });

        if (recognizer) {
            recognizer.free();
        }

        recognizer = nextRecognizer;
        return customVocabulary.length;
    };

    try {
        reload();
    } catch (error) {
        console.error('Voice control disabled: failed to initialize recognizer grammar');
        console.error(error.message);
        model.free();
        return null;
    }

    const audioStream = microphone.getAudioStream();
    let microphoneExited = false;

    audioStream.on('data', (data) => {
        if (!recognizer) {
            return;
        }

        if (!recognizer.acceptWaveform(data)) {
            return;
        }

        handleRecognitionResult(parseRecognitionPayload(recognizer.result()));
    });

    audioStream.on('error', (error) => {
        console.error(`Microphone error: ${error.message}`);
    });

    const handleMicExit = () => {
        if (microphoneExited) {
            return;
        }

        microphoneExited = true;
        const deviceHint = process.platform === 'linux'
            ? ` Check VOSK_MIC_DEVICE (current: "${MIC_DEVICE}").`
            : '';
        console.error(`Microphone recorder exited unexpectedly.${deviceHint}`);
    };

    audioStream.on('audioProcessExitComplete', handleMicExit);
    audioStream.on('processExitComplete', handleMicExit);

    audioStream.on('startComplete', () => {
        console.log(`Voice control active. Wake phrase: "${WAKE_PHRASE}"`);
        if (process.platform === 'linux') {
            console.log(`Microphone device: "${MIC_DEVICE}"`);
        }
        logVoiceConfigSummary();
    });

    process.on('exit', () => {
        try {
            microphone.stop();
        } catch (error) {

        }
        if (recognizer) {
            recognizer.free();
        }
        model.free();
    });

    microphone.start();

    return { reload };
}

function handleRecognitionResult(payload) {
    const transcript = normalizeText(payload.text);
    if (!transcript) {
        return;
    }

    const wakeIndex = transcript.indexOf(WAKE_PHRASE);
    if (wakeIndex !== -1) {
        activationExpiresAt = Date.now() + ACTIVATION_MS;
        const trailingPhrase = transcript.slice(wakeIndex + WAKE_PHRASE.length).trim();
        console.log(`[voice] wake phrase detected: "${transcript}"`);

        if (!trailingPhrase) {
            return;
        }

        const command = parseCommand(trailingPhrase);
        if (command) {
            executeCommand(command, 'voice');
        } else {
            console.log(`[voice] heard after wake phrase but no command matched: "${trailingPhrase}"`);
        }
        return;
    }

    if (Date.now() > activationExpiresAt) {
        return;
    }

    const command = parseCommand(transcript);
    if (command) {
        executeCommand(command, 'voice');
        activationExpiresAt = 0;
        return;
    }

    console.log(`[voice] active window ignored unmatched phrase: "${transcript}"`);
}

function loadVocabulary(filePath) {
    if (!fs.existsSync(filePath)) {
        return [];
    }

    const contents = fs.readFileSync(filePath, 'utf8').trim();
    if (!contents) {
        return [];
    }

    if (path.extname(filePath).toLowerCase() === '.json') {
        const parsed = JSON.parse(contents);
        if (!Array.isArray(parsed)) {
            throw new Error(`Vocabulary file must be a JSON array: ${filePath}`);
        }

        return parsed.map((value) => normalizeText(String(value))).filter(Boolean);
    }

    return contents
        .split(/\r?\n/)
        .map((line) => line.replace(/#.*/, '').trim())
        .map(normalizeText)
        .filter(Boolean);
}

function loadAliases(filePath) {
    if (!fs.existsSync(filePath)) {
        return new Map();
    }

    const contents = fs.readFileSync(filePath, 'utf8').trim();
    if (!contents) {
        return new Map();
    }

    const parsed = JSON.parse(contents);
    const aliases = new Map();

    if (Array.isArray(parsed)) {
        for (const entry of parsed) {
            if (!entry || typeof entry !== 'object') {
                continue;
            }

            const alias = normalizeText(entry.alias);
            const query = String(entry.query || '').trim();
            if (alias && query) {
                aliases.set(alias, query);
            }
        }

        return aliases;
    }

    if (parsed && typeof parsed === 'object') {
        for (const [aliasKey, queryValue] of Object.entries(parsed)) {
            const alias = normalizeText(aliasKey);
            const query = String(queryValue || '').trim();
            if (alias && query) {
                aliases.set(alias, query);
            }
        }

        return aliases;
    }

    throw new Error(`Alias file must be a JSON object or array: ${filePath}`);
}

function buildGrammar(customVocabulary, aliases) {
    const phraseSet = new Set(['[unk]', WAKE_PHRASE]);

    for (const command of COMMANDS) {
        for (const phrase of command.phrases) {
            phraseSet.add(phrase);
            phraseSet.add(`${WAKE_PHRASE} ${phrase}`);
        }
    }

    for (const phrase of customVocabulary) {
        phraseSet.add(phrase);
        phraseSet.add(`play ${phrase}`);
        phraseSet.add(`${WAKE_PHRASE} play ${phrase}`);
    }

    for (const [alias, query] of aliases.entries()) {
        const normalizedQuery = normalizeText(query);
        phraseSet.add(alias);
        phraseSet.add(`play ${alias}`);
        phraseSet.add(`${WAKE_PHRASE} ${alias}`);
        phraseSet.add(`${WAKE_PHRASE} play ${alias}`);

        if (normalizedQuery) {
            phraseSet.add(normalizedQuery);
            phraseSet.add(`play ${normalizedQuery}`);
            phraseSet.add(`${WAKE_PHRASE} play ${normalizedQuery}`);
        }
    }

    return Array.from(phraseSet);
}

function reloadAliasConfig(options = {}) {
    try {
        playAliases = loadAliases(ALIAS_PATH);
        if (options.announceSuccess) {
            console.log(`Loaded ${playAliases.size} alias(es) from ${ALIAS_PATH}`);
        }
    } catch (error) {
        console.error(`Failed to load aliases from ${ALIAS_PATH}`);
        console.error(error.message);
    }
}

function resolvePlayQuery(rawQuery) {
    const normalizedQuery = normalizeText(rawQuery);
    return playAliases.get(normalizedQuery) || String(rawQuery || '').trim();
}

function logVoiceConfigSummary() {
    const vocabularyCount = loadVocabulary(VOCAB_PATH).length;
    if (vocabularyCount) {
        console.log(`Loaded ${vocabularyCount} custom vocabulary phrase(s) from ${VOCAB_PATH}`);
    }
    if (playAliases.size) {
        console.log(`Loaded ${playAliases.size} alias(es) from ${ALIAS_PATH}`);
    }
}

function parseRecognitionPayload(rawPayload) {
    if (!rawPayload) {
        return { text: '' };
    }

    if (typeof rawPayload === 'string') {
        try {
            rawPayload = JSON.parse(rawPayload);
        } catch (error) {
            return { text: rawPayload };
        }
    }

    return {
        text: rawPayload.text || rawPayload.partial || ''
    };
}

function normalizeText(value) {
    return String(value || '')
        .toLowerCase()
        .replace(/[^\w\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

import express from "express";
import fs from "fs-extra";
import path from "path";
import pino from "pino";
import { Boom } from "@hapi/boom";
import {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} from "@whiskeysockets/baileys";

const router = express.Router();

const AUTH_PATH = "./auth_info_baileys";
const CREDS_FILE = path.join(AUTH_PATH, "creds.json");
const BASE_PAIR_DIR = "./sessions_temp";
const logger = pino({ level: "silent" });

fs.ensureDirSync(AUTH_PATH);
fs.ensureDirSync(BASE_PAIR_DIR);

let sock = null;
let connecting = false;
let reconnectTimer = null;
let shuttingDown = false;

const state = {
    connected: false,
    connecting: false,
    lastError: null,
    lastConnected: null
};

async function getCredsInfo() {
    await fs.ensureDir(AUTH_PATH);
    const exists = await fs.pathExists(CREDS_FILE);
    if (!exists) {
        return {
            exists: false,
            path: CREDS_FILE,
            size: 0,
            updatedAt: null
        };
    }
    const stat = await fs.stat(CREDS_FILE);
    return {
        exists: true,
        path: CREDS_FILE,
        size: stat.size,
        updatedAt: stat.mtime.toISOString()
    };
}

function parseIncomingCreds(req) {
    if (Buffer.isBuffer(req.body)) {
        return JSON.parse(req.body.toString("utf8").trim());
    }
    if (typeof req.body === "string") {
        return JSON.parse(req.body.trim());
    }
    if (req.body && typeof req.body === "object") {
        if (typeof req.body.creds === "string") {
            return JSON.parse(req.body.creds);
        }
        if (req.body.creds && typeof req.body.creds === "object") {
            return req.body.creds;
        }
        if (Object.keys(req.body).length > 0) {
            return req.body;
        }
    }
    throw new Error("بيانات creds.json غير موجودة أو غير صالحة");
}

async function stopSocketInternal() {
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
    }

    if (sock) {
        try {
            sock.end(undefined);
        } catch {}
    }

    sock = null;
    state.connected = false;
    state.connecting = false;
    connecting = false;
}

async function startSocket() {
    if (connecting || shuttingDown) return;

    connecting = true;
    state.connecting = true;
    state.lastError = null;

    try {
        await fs.ensureDir(AUTH_PATH);
        const { state: authState, saveCreds } =
            await useMultiFileAuthState(AUTH_PATH);
        const { version } = await fetchLatestBaileysVersion();

        sock = makeWASocket({
            version,
            auth: {
                creds: authState.creds,
                keys: makeCacheableSignalKeyStore(
                    authState.keys,
                    logger
                )
            },
            logger,
            browser: Browsers.ubuntu("Chrome"),
            printQRInTerminal: false,
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            retryRequestDelayMs: 250,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000
        });

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === "connecting") {
                state.connected = false;
                state.connecting = true;
            }

            if (connection === "open") {
                state.connected = true;
                state.connecting = false;
                state.lastError = null;
                state.lastConnected = new Date().toISOString();
                connecting = false;
                console.log("WhatsApp connected");
            }

            if (connection === "close") {
                state.connected = false;
                state.connecting = false;
                connecting = false;

                const statusCode =
                    new Boom(lastDisconnect?.error)?.output?.statusCode ||
                    lastDisconnect?.error?.output?.statusCode;

                state.lastError =
                    lastDisconnect?.error?.message || "Connection closed";

                console.log("WhatsApp connection closed:", statusCode);

                if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === DisconnectReason.badSession
                ) {
                    console.log(
                        "Session is invalid or logged out. " +
                        "Manual re-authentication is required."
                    );
                    return;
                }

                scheduleReconnect();
            }
        });
    } catch (error) {
        connecting = false;
        state.connecting = false;
        state.connected = false;
        state.lastError = error.message;
        console.error("Socket startup error:", error.message);
        scheduleReconnect();
    }
}

function scheduleReconnect() {
    if (shuttingDown || reconnectTimer) return;

    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startSocket().catch((error) => {
            console.error("Reconnect error:", error.message);
        });
    }, 5000);
}

async function handlePairRequest(req, res) {
    const rawNum = req.query.number;
    const customMsg = req.query.msg
        ? decodeURIComponent(String(req.query.msg).replace(/\\n/g, "\n"))
        : null;

    if (!rawNum) {
        return res.status(400).send({
            error: "يرجى إدخال رقم الهاتف في الرابط ?number="
        });
    }

    const cleanNum = String(rawNum).replace(/[^0-9]/g, "");
    if (!cleanNum || cleanNum.length < 7) {
        return res.status(400).send({
            error: "رقم الهاتف غير صالح"
        });
    }

    const sessionDir = path.join(BASE_PAIR_DIR, `session_${cleanNum}_${Date.now()}`);
    await fs.ensureDir(sessionDir);

    let pairSock = null;
    let codeSent = false;
    let sessionSent = false;
    let completed = false;

    const cleanup = async () => {
        if (completed) return;
        completed = true;
        try {
            if (pairSock?.end) pairSock.end(undefined);
            else if (pairSock?.ws?.close) pairSock.ws.close();
        } catch {}
        await delay(1000);
        try {
            await fs.remove(sessionDir);
        } catch {}
    };

    const startPairSocket = async () => {
        const { state: pairState, saveCreds: savePairCreds } =
            await useMultiFileAuthState(sessionDir);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`📡 Pair WA Web v${version.join(".")}, isLatest: ${isLatest}`);

        pairSock = makeWASocket({
            version,
            auth: {
                creds: pairState.creds,
                keys: makeCacheableSignalKeyStore(
                    pairState.keys,
                    logger
                )
            },
            logger,
            browser: Browsers.ubuntu("Chrome"),
            printQRInTerminal: false,
            markOnlineOnConnect: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            retryRequestDelayMs: 250,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 30000
        });

        pairSock.ev.on("creds.update", savePairCreds);

        if (!pairSock.authState.creds.registered && !codeSent) {
            await delay(3000);
            try {
                const code = await pairSock.requestPairingCode(cleanNum);
                codeSent = true;
                if (!res.headersSent) {
                    res.send({ code });
                }
            } catch (pairErr) {
                console.log("❌ Pairing code error:", pairErr?.message || pairErr);
                if (!res.headersSent) {
                    res.status(500).send({
                        error: "تعذر توليد كود الربط، حاول مرة أخرى"
                    });
                }
                await cleanup();
                return;
            }
        }

        pairSock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
            if (connection === "open" && !sessionSent) {
                sessionSent = true;
                try {
                    console.log("✅ Paired successfully for:", cleanNum);
                    await delay(8000);

                    const authFile = path.join(sessionDir, "creds.json");
                    if (!await fs.pathExists(authFile)) {
                        throw new Error("creds.json not found");
                    }

                    const fileBuffer = await fs.readFile(authFile);
                    const targetJid =
                        pairSock?.user?.id
                            ? pairSock.user.id.split(":")[0] + "@s.whatsapp.net"
                            : `${cleanNum}@s.whatsapp.net`;

                    await pairSock.sendMessage(targetJid, {
                        document: fileBuffer,
                        mimetype: "application/json",
                        fileName: "creds.json"
                    });

                    const confirmMsg =
                        customMsg ||
                        "✅ تم الربط بنجاح\n📁 تم إرسال ملف الجلسة (creds.json) إلى خاصك\n⚠️ احتفظ بالملف في مكان آمن";

                    await pairSock.sendMessage(targetJid, { text: confirmMsg });
                    await delay(2000);
                    console.log("✅ creds.json sent to DM:", targetJid);
                } catch (err) {
                    console.log("❌ Error while sending creds.json:", err?.message || err);
                } finally {
                    await cleanup();
                }
            }

            if (connection === "close") {
                const statusCode =
                    new Boom(lastDisconnect?.error)?.output?.statusCode ||
                    lastDisconnect?.error?.output?.statusCode;

                if (statusCode === DisconnectReason.restartRequired && !sessionSent) {
                    console.log("🔄 Restart required after pairing, reconnecting...");
                    startPairSocket().catch((err) => {
                        console.log("❌ Pair reconnect error:", err?.message || err);
                    });
                } else if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === DisconnectReason.connectionClosed ||
                    statusCode === DisconnectReason.timedOut
                ) {
                    console.log("⚠️ Pair connection closed with status:", statusCode);
                    if (!res.headersSent && !codeSent) {
                        res.status(500).send({
                            error: "انقطع الاتصال قبل إرسال الكود"
                        });
                    }
                    if (!sessionSent) {
                        await cleanup();
                    }
                } else {
                    console.log("⚠️ Pair disconnected with status:", statusCode || "unknown");
                    if (!sessionSent) {
                        await cleanup();
                    }
                }
            }
        });
    };

    try {
        await startPairSocket();
        setTimeout(() => {
            if (!completed) {
                console.log("⏱️ Pair session timeout cleanup for:", cleanNum);
                cleanup();
            }
        }, 3 * 60 * 1000);
    } catch (err) {
        console.log("❌ Pair general error:", err?.message || err);
        if (!res.headersSent) {
            res.status(500).send({ error: "حاول مرة أخرى بعد قليل" });
        }
        await cleanup();
    }
}

router.get("/", async (req, res) => {
    if (req.query.number !== undefined) {
        return handlePairRequest(req, res);
    }

    const creds = await getCredsInfo();
    return res.status(200).json({
        status: "online",
        service: "Damon WhatsApp Service",
        message: "الخدمة تعمل",
        credsExists: creds.exists
    });
});

router.get("/pair-code", handlePairRequest);

router.get("/status", async (req, res) => {
    const creds = await getCredsInfo();
    return res.status(200).json({
        connected: state.connected,
        connecting: state.connecting,
        lastError: state.lastError,
        lastConnected: state.lastConnected,
        creds
    });
});

router.get("/creds", async (req, res) => {
    try {
        const creds = await getCredsInfo();
        return res.status(200).json({
            success: true,
            creds
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.get("/creds/download", async (req, res) => {
    try {
        const creds = await getCredsInfo();
        if (!creds.exists) {
            return res.status(404).json({
                success: false,
                error: "ملف creds.json غير موجود"
            });
        }
        return res.download(CREDS_FILE, "creds.json");
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.post(
    "/creds",
    express.raw({ type: ["application/json", "text/plain", "application/octet-stream"], limit: "5mb" }),
    async (req, res) => {
        try {
            const parsedCreds = parseIncomingCreds(req);
            await fs.ensureDir(AUTH_PATH);
            await fs.writeJson(CREDS_FILE, parsedCreds, { spaces: 2 });

            const wasActive = !shuttingDown && (state.connected || state.connecting || Boolean(sock));
            if (wasActive) {
                shuttingDown = false;
                await stopSocketInternal();
                await startSocket();
            }

            const creds = await getCredsInfo();
            return res.status(200).json({
                success: true,
                message: "تم حفظ ملف creds.json بنجاح",
                restarted: wasActive,
                creds
            });
        } catch (error) {
            return res.status(400).json({
                success: false,
                error: error.message || "تعذر قراءة ملف creds.json"
            });
        }
    }
);

router.delete("/creds", async (req, res) => {
    try {
        shuttingDown = true;
        await stopSocketInternal();

        const exists = await fs.pathExists(CREDS_FILE);
        if (exists) {
            await fs.remove(CREDS_FILE);
        }

        return res.status(200).json({
            success: true,
            message: exists ? "تم حذف ملف creds.json" : "ملف creds.json غير موجود مسبقًا"
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.post("/restart", async (req, res) => {
    if (connecting) {
        return res.status(409).json({
            error: "الاتصال قيد التشغيل بالفعل"
        });
    }

    try {
        shuttingDown = false;
        await stopSocketInternal();
        await startSocket();

        return res.json({
            success: true,
            message: "تمت محاولة إعادة تشغيل الاتصال"
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.post("/disconnect", async (req, res) => {
    try {
        shuttingDown = true;
        await stopSocketInternal();

        return res.json({
            success: true,
            message: "تم إيقاف الاتصال"
        });
    } catch (error) {
        return res.status(500).json({
            success: false,
            error: error.message
        });
    }
});

router.post("/resume", async (req, res) => {
    shuttingDown = false;

    if (connecting || state.connected) {
        return res.json({
            success: true,
            message: "الاتصال يعمل بالفعل"
        });
    }

    await startSocket();

    return res.json({
        success: true,
        message: "تمت محاولة تشغيل الاتصال"
    });
});

export default router;

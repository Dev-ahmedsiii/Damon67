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
const SESSIONS_DIR = "./sessions";

fs.ensureDirSync(SESSIONS_DIR);
fs.emptyDirSync(SESSIONS_DIR);

router.get("/", async (req, res) => {
    let num = req.query.number;
    const customMsg = req.query.msg
        ? decodeURIComponent(req.query.msg.replace(/\n/g, "
"))
        : null;

    if (!num) {
        return res.status(400).json({ error: "يرجى إدخال رقم الهاتف" });
    }

    num = num.replace(/[^0-9]/g, "");
    if (num.length < 8) {
        return res.status(400).json({ error: "رقم الهاتف غير صحيح" });
    }

    const sessionId = `${num}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const sessionPath = path.join(SESSIONS_DIR, sessionId);
    fs.ensureDirSync(sessionPath);

    let isDone = false;
    let pairingRequested = false;

    const cleanup = () => {
        if (fs.existsSync(sessionPath)) {
            fs.remove(sessionPath).catch(() => {});
        }
    };

    const timeoutGuard = setTimeout(() => {
        if (!isDone) {
            isDone = true;
            cleanup();
        }
    }, 3 * 60 * 1000);

    async function startSocket() {
        if (isDone) return;

        const { state, saveCreds } = await useMultiFileAuthState(sessionPath);

        try {
            const { version } = await fetchLatestBaileysVersion();

            const sock = makeWASocket({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(
                        state.keys,
                        pino({ level: "silent" })
                    )
                },
                printQRInTerminal: false,
                logger: pino({ level: "silent" }),
                browser: Browsers.ubuntu("Chrome"),
                syncFullHistory: false,
                markOnlineOnConnect: false,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 60000,
                keepAliveIntervalMs: 10000
            });

            sock.ev.on("creds.update", saveCreds);

            if (!sock.authState.creds.registered && !pairingRequested) {
                pairingRequested = true;
                await delay(2500);
                try {
                    const code = await sock.requestPairingCode(num, "DAMON512");
                    if (!res.headersSent) {
                        res.json({ code });
                    }
                } catch (err) {
                    isDone = true;
                    clearTimeout(timeoutGuard);
                    cleanup();
                    if (!res.headersSent) {
                        res.status(500).json({ code: "Service Unavailable" });
                    }
                    try { sock.end(undefined); } catch {}
                    return;
                }
            }

            sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
                if (connection === "open") {
                    try {
                        await delay(8000);
                        const authFile = path.join(sessionPath, "creds.json");

                        if (!fs.existsSync(authFile)) {
                            await delay(5000);
                        }

                        const userJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";
                        const fileBuffer = fs.readFileSync(authFile);

                        const media = {
                            document: fileBuffer,
                            mimetype: "application/json",
                            fileName: "creds.json"
                        };

                        await sock.sendMessage(userJid, media);
                        await delay(2000);

                        const confirmMsg =
                            customMsg ||
                            `✅ تم إنشاء الجلسة بنجاح
📁 تم إرسال ملف الجلسة (creds.json)
⚠️ احتفظ بالملف في مكان آمن`;

                        await sock.sendMessage(userJid, { text: confirmMsg });
                        await delay(3000);

                        isDone = true;
                        clearTimeout(timeoutGuard);
                        try { sock.logout(); } catch {}
                        try { sock.end(undefined); } catch {}
                        cleanup();
                    } catch (err) {
                        isDone = true;
                        clearTimeout(timeoutGuard);
                        cleanup();
                    }
                }

                if (connection === "close") {
                    const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;

                    if (isDone) {
                        cleanup();
                        return;
                    }

                    if (
                        statusCode === DisconnectReason.restartRequired ||
                        statusCode === DisconnectReason.connectionLost ||
                        statusCode === DisconnectReason.timedOut ||
                        statusCode === 515
                    ) {
                        await delay(1500);
                        startSocket().catch(() => {
                            isDone = true;
                            clearTimeout(timeoutGuard);
                            cleanup();
                        });
                    } else {
                        isDone = true;
                        clearTimeout(timeoutGuard);
                        cleanup();
                        if (!res.headersSent) {
                            res.status(500).json({ code: "Service Unavailable" });
                        }
                    }
                }
            });
        } catch (err) {
            isDone = true;
            clearTimeout(timeoutGuard);
            cleanup();
            if (!res.headersSent) {
                res.status(500).json({ code: "Service Unavailable" });
            }
        }
    }

    await startSocket();
});

export default router;

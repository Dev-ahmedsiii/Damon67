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
const BASE_AUTH_DIR = "./sessions_temp";
fs.ensureDirSync(BASE_AUTH_DIR);

router.get("/", async (req, res) => {
    const rawNum = req.query.number;
    const customMsg = req.query.msg
        ? decodeURIComponent(req.query.msg.replace(/\n/g, "
"))
        : null;

    if (!rawNum) {
        return res.status(400).send({ error: "يرجى إدخال رقم الهاتف في الرابط ?number=" });
    }

    const cleanNum = String(rawNum).replace(/[^0-9]/g, "");
    if (!cleanNum || cleanNum.length < 7) {
        return res.status(400).send({ error: "رقم الهاتف غير صالح" });
    }

    const sessionDir = path.join(BASE_AUTH_DIR, `session_${cleanNum}_${Date.now()}`);
    await fs.ensureDir(sessionDir);

    let sock = null;
    let codeSent = false;
    let completed = false;

    const cleanup = async () => {
        if (completed) return;
        completed = true;
        try {
            if (sock?.ws?.close) sock.ws.close();
        } catch {}
        await delay(1000);
        try {
            await fs.remove(sessionDir);
        } catch {}
    };

    const startSocket = async () => {
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`📡 Using WA Web v${version.join(".")}, isLatest: ${isLatest}`);

        sock = makeWASocket({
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
            markOnlineOnConnect: false,
            syncFullHistory: false,
            generateHighQualityLinkPreview: false
        });

        sock.ev.on("creds.update", saveCreds);

        if (!sock.authState.creds.registered && !codeSent) {
            await delay(3000);
            try {
                const code = await sock.requestPairingCode(cleanNum);
                codeSent = true;
                if (!res.headersSent) {
                    res.send({ code });
                }
            } catch (pairErr) {
                console.log("❌ Pairing code error:", pairErr?.message || pairErr);
                if (!res.headersSent) {
                    res.status(500).send({ error: "تعذر توليد كود الربط، حاول مرة أخرى" });
                }
                await cleanup();
                return;
            }
        }

        sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {
            if (connection === "open") {
                try {
                    console.log("✅ Connected successfully for:", cleanNum);
                    await delay(12000);

                    const authFile = path.join(sessionDir, "creds.json");
                    if (!fs.existsSync(authFile)) {
                        throw new Error("creds.json not found");
                    }

                    const userJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";
                    const fileBuffer = await fs.readFile(authFile);

                    await sock.sendMessage(userJid, {
                        document: fileBuffer,
                        mimetype: "application/json",
                        fileName: "creds.json"
                    });

                    const CONFIRM_MSG =
                        customMsg ||
                        `✅ تم إنشاء الجلسة بنجاح\n📁 تم إرسال ملف الجلسة (creds.json)\n⚠️ احتفظ بالملف في مكان آمن`;

                    await sock.sendMessage(userJid, { text: CONFIRM_MSG });
                    await delay(2000);
                    console.log("✅ Session sent successfully to:", userJid);
                } catch (err) {
                    console.log("❌ Error while sending file:", err?.message || err);
                } finally {
                    await cleanup();
                }
            }

            if (connection === "close") {
                const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;

                if (statusCode === DisconnectReason.restartRequired) {
                    console.log("🔄 Restart required, reconnecting session...");
                    startSocket().catch(err => console.log("❌ Reconnect error:", err));
                } else if (
                    statusCode === DisconnectReason.loggedOut ||
                    statusCode === DisconnectReason.connectionClosed ||
                    statusCode === DisconnectReason.timedOut
                ) {
                    console.log("⚠️ Connection closed with status:", statusCode);
                    if (!res.headersSent && !codeSent) {
                        res.status(500).send({ error: "انقطع الاتصال قبل إرسال الكود" });
                    }
                    await cleanup();
                } else {
                    console.log("⚠️ Disconnected with status:", statusCode || "unknown");
                    await cleanup();
                }
            }
        });
    };

    try {
        await startSocket();
        setTimeout(() => {
            if (!completed) {
                console.log("⏱️ Session timeout cleanup for:", cleanNum);
                cleanup();
            }
        }, 3 * 60 * 1000);
    } catch (err) {
        console.log("❌ General error:", err?.message || err);
        if (!res.headersSent) {
            res.status(500).send({ error: "حاول مرة أخرى بعد قليل" });
        }
        await cleanup();
    }
});

export default router;

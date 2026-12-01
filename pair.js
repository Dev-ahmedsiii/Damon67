import express from "express";
import fs from "fs-extra";
import pino from "pino";
import { Boom } from "@hapi/boom";
import {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    DisconnectReason,
    fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

const router = express.Router();
const AUTH_PATH = "./auth_info_baileys";

if (fs.existsSync(AUTH_PATH)) fs.emptyDirSync(AUTH_PATH);

router.get("/", async (req, res) => {
    let num = req.query.number;
    let customMsg = req.query.msg
        ? decodeURIComponent(req.query.msg.replace(/\\n/g, "\n"))
        : null;

    if (!num)
        return res.send({ error: "يرجى إدخال رقم الهاتف في الرابط ?number=" });

    let sessionDelivered = false;
    let reconnectAttempts = 0;
    const maxReconnectAttempts = 4;

    async function startSocket() {
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_PATH);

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
                browser: ["Ubuntu", "Chrome", "20.0.04"],
                syncFullHistory: false,
                markOnlineOnConnect: false,
                connectTimeoutMs: 60000,
                defaultQueryTimeoutMs: 60000,
                keepAliveIntervalMs: 10000,
                retryRequestDelayMs: 500
            });

            if (!sock.authState.creds.registered) {
                await delay(2000);
                num = num.replace(/[^0-9]/g, "");
                const code = await sock.requestPairingCode(num, "DAMON512");
                if (!res.headersSent) await res.send({ code });
            }

            sock.ev.on("creds.update", saveCreds);

            sock.ev.on("connection.update", async ({ connection, lastDisconnect }) => {

                if (connection === "open") {
                    try {
                        reconnectAttempts = 0;
                        console.log("✅ Connected successfully");

                        // ⏳ مهم جداً على Render
                        await delay(15000);

                        const authFile = `${AUTH_PATH}/creds.json`;

                        if (!fs.existsSync(authFile)) {
                            console.log("❌ creds.json not found yet");
                            return;
                        }

                        // 🔥 إصلاح JID
                        const user =
                            sock.user.id.split(":")[0] + "@s.whatsapp.net";

                        // 🔥 قراءة الملف كـ Buffer (أفضل لـ Render)
                        const fileBuffer = fs.readFileSync(authFile);

                        const media = {
                            document: fileBuffer,
                            mimetype: "application/json",
                            fileName: "creds.json"
                        };

                        // إرسال الملف 3 مرات
                        for (let i = 0; i < 3; i++) {
                            await sock.sendMessage(user, media);
                            await delay(2000);
                        }

                        const CONFIRM_MSG =
                            customMsg ||
                            `✅ تم إنشاء الجلسة بنجاح
📁 تم إرسال ملف الجلسة (creds.json)
⚠️ احتفظ بالملف في مكان آمن`;

                        await sock.sendMessage(user, { text: CONFIRM_MSG });

                        await delay(2000);

                        sessionDelivered = true;

                        // تنظيف مجلد الجلسة
                        fs.emptyDirSync(AUTH_PATH);

                        console.log("✅ Session sent successfully");

                    } catch (err) {
                        console.log("❌ Error while sending file:", err);
                    }
                }

                if (connection === "close") {
                    const statusCode =
                        new Boom(lastDisconnect?.error)?.output?.statusCode;

                    console.log("⚠️ Connection closed. statusCode:", statusCode);

                    if (sessionDelivered) {
                        fs.emptyDirSync(AUTH_PATH);
                        return;
                    }

                    if (statusCode === DisconnectReason.loggedOut) {
                        console.log("❌ Logged out, cleaning auth folder");
                        fs.emptyDirSync(AUTH_PATH);
                        return;
                    }

                    switch (statusCode) {
                        case DisconnectReason.connectionClosed:
                        case DisconnectReason.connectionLost:
                        case DisconnectReason.restartRequired:
                        case DisconnectReason.timedOut:
                        case 515:
                            if (reconnectAttempts < maxReconnectAttempts) {
                                reconnectAttempts += 1;
                                console.log(`🔄 Reconnecting (attempt ${reconnectAttempts}/${maxReconnectAttempts})...`);
                                await delay(1500);
                                startSocket().catch(console.log);
                            } else {
                                console.log("❌ Max reconnect attempts reached, cleaning auth folder");
                                fs.emptyDirSync(AUTH_PATH);
                            }
                            break;
                        default:
                            if (reconnectAttempts < maxReconnectAttempts) {
                                reconnectAttempts += 1;
                                console.log(`🔄 Retrying after close (${reconnectAttempts}/${maxReconnectAttempts})...`);
                                await delay(1500);
                                startSocket().catch(console.log);
                            } else {
                                console.log("Connection closed, cleaning auth folder");
                                fs.emptyDirSync(AUTH_PATH);
                            }
                    }
                }
            });

        } catch (err) {
            console.log("❌ General error:", err);
            if (!sessionDelivered && reconnectAttempts < maxReconnectAttempts) {
                reconnectAttempts += 1;
                await delay(1500);
                startSocket().catch(console.log);
                return;
            }
            fs.emptyDirSync(AUTH_PATH);
            if (!res.headersSent)
                await res.send({ code: "حاول مرة أخرى بعد قليل" });
        }
    }

    await startSocket();
});

export default router;

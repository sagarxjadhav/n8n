require("dotenv").config();
const fs = require("fs");
const express = require("express");
const qrcode = require("qrcode-terminal");
const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const axios = require("axios");
const fileType = require("file-type");

const PORT = process.env.PORT || 3000;
const N8N_WEBHOOK_URL = process.env.N8N_WEBHOOK_URL;
const N8N_SECRET = null;
// const N8N_SECRET = process.env.N8N_SECRET || null;
const REPLY_TIMEOUT_MS = parseInt(process.env.REPLY_TIMEOUT_MS || "20000");
const SESSION_FILE = process.env.SESSION_FILE || "session.json";

if (!N8N_WEBHOOK_URL) {
  console.error("ERROR: N8N_WEBHOOK_URL not set in .env. Exiting.");
  process.exit(1);
}

const client = new Client({
  authStrategy: new LocalAuth({ clientId: "wa-n8n-client" }),
  puppeteer: {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--unhandled-rejections=strict",
    ],
  },
});

const app = express();
app.use(express.json());

app.get("/health", (req, res) => res.json({ ok: true }));

app.get("/status", async (req, res) => {
  try {
    const info = await client.info;
    res.json({ connected: client.info && !!client.info.wid, info });
  } catch (e) {
    res.json({ connected: false, error: String(e) });
  }
});

app.listen(PORT, () => {
  console.log(`HTTP server running on port ${PORT}`);
});

async function callN8n(payload) {
  try {
    const headers = {
      "Content-Type": "application/json",
    };
    if (N8N_SECRET) headers["x-n8n-secret"] = N8N_SECRET;

    const source = axios.CancelToken.source();
    const timeout = setTimeout(
      () => source.cancel(`timeout ${REPLY_TIMEOUT_MS}ms`),
      REPLY_TIMEOUT_MS
    );

    const resp = await axios.post(N8N_WEBHOOK_URL, payload, {
      headers,
      cancelToken: source.token,
    });
    clearTimeout(timeout);
    return resp.data;
  } catch (err) {
    if (axios.isCancel(err)) {
      console.warn("n8n call canceled/timeout:", err.message);
    } else {
      console.error("Error calling n8n:", err?.response?.data || err.message);
    }
    return null;
  }
}

async function buildN8nPayload(message) {
  const chat = await message.getChat();
  const contact = await message.getContact();

  const payload = {
    messageId: message.id._serialized,
    from: message.from,
    author: message.author || message.from,
    isGroupMsg: message.isGroupMsg || false,
    timestamp: message.timestamp,
    body: message.body || "",
    chatName: chat?.name || null,
    contact: {
      id: contact?.id?._serialized || null,
      pushname: contact?.pushname || null,
      number: contact?.number || null,
    },
    hasMedia: false,
    media: null,
  };

  if (message.hasMedia) {
    try {
      const media = await message.downloadMedia();
      payload.hasMedia = true;
      payload.media = {
        data: media.data,
        mimetype: media.mimetype,
        filename: media.filename || null,
      };
    } catch (e) {
      console.warn("Failed to download media:", e.message);
    }
  }

  return payload;
}

async function sendReplyToChat(chatId, replyObj) {
  try {
    const chat = await client.getChatById(chatId);
    if (!chat) {
      console.warn("Chat not found for id", chatId);
      return;
    }

    if (!replyObj) return;

    if (replyObj.replyMediaBase64 && replyObj.replyMediaMime) {
      const media = new MessageMedia(
        replyObj.replyMediaMime,
        replyObj.replyMediaBase64,
        replyObj.replyFilename || undefined
      );
      await chat.sendMessage(media, {
        caption: replyObj.replyText || undefined,
      });
    } else if (replyObj.replyText) {
      await chat.sendMessage(replyObj.replyText);
    } else {
      console.warn("Reply object had no content to send.");
    }
  } catch (e) {
    console.error("Error sending reply to chat:", e.message);
  }
}

client.on("message_create", async (message) => {
  // message_create fires for messages from me as well. Filter to only incoming (not sent by me)
  if (message.fromMe) return;

  try {
    console.log("Incoming message:", {
      id: message.id._serialized,
      from: message.from,
      isGroup: message.isGroupMsg,
      bodySnippet: (message.body || "").slice(0, 100),
    });

    const payload = await buildN8nPayload(message);

    // Send to n8n and wait for reply
    const n8nResp = await callN8n(payload);

    // n8nResp expected format (example):
    // { replyText: "Hello!", replyMediaBase64: "...", replyMediaMime: "image/jpeg" }
    if (n8nResp) {
      if (typeof n8nResp.replyText === "string" || n8nResp.replyMediaBase64) {
        await sendReplyToChat(message.from, n8nResp);
        console.log("Replied to", message.from);
      } else {
        console.warn("n8n returned no replyText or media. Response:", n8nResp);
      }
    } else {
      console.log("No response from n8n (timed out or error).");
    }
  } catch (err) {
    console.error("Error in message_create handler:", err);
  }
});

client.on("message", (message) => {});

client.on("qr", (qr) => {
  console.log("QR received, scan with your phone:");
  qrcode.generate(qr, { small: true });
});

client.on("authenticated", (session) => {
  console.log("AUTHENTICATED");
});

client.on("auth_failure", (msg) => {
  console.error("AUTH FAILURE", msg);
});

client.on("ready", () => {
  console.log("Client is ready!");
});

client.on("disconnected", (reason) => {
  console.log("Client disconnected:", reason);
});

client.initialize();

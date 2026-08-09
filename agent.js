require('dotenv').config();
const { MongoClient } = require('mongodb');
const { makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const Groq = require('groq-sdk');
const axios = require('axios');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
// Configure static binary path
ffmpeg.setFfmpegPath(ffmpegPath);
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
const MONGO_URI = process.env.MONGO_URI || "mongodb://localhost:27017";
const DB_NAME = process.env.DB_NAME || "campaign_db";

let sock;

async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');

    sock = makeWASocket({
        auth: state,
        browser: ['Rocky Linux Agent', 'Chrome', '10.0'],
        syncFullHistory: false
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            console.log('\nScan this QR code with WhatsApp on your phone:');
            qrcode.generate(qr, { small: true });
        }

        if (connection === 'close') {
            const statusCode = lastDisconnect?.error?.output?.statusCode;
            const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
            console.log(`Connection closed (${statusCode}). Reconnecting: ${shouldReconnect}`);
            if (shouldReconnect) setTimeout(connectToWhatsApp, 3000);
        } else if (connection === 'open') {
            console.log('\n=========================================');
            console.log('✅ Connected to WhatsApp Web API (Powered by Groq)!');
            console.log('=========================================\n');
            runAgentWorkflow();
        }
    });
}

async function getPendingContact() {
    const client = new MongoClient(MONGO_URI);
    try {
        await client.connect();
        const db = client.db(DB_NAME);
        const collection = db.collection("contacts");

        const contact = await collection.findOne({ status: "PENDING" });
        return { client, collection, contact };
    } catch (error) {
        console.error("MongoDB Connection Error:", error);
        return { client, collection: null, contact: null };
    }
}

// 1. Generate text using Groq
async function generateAgentOutreach(contact) {
    const prompt = `
    You are an automated AI business representative reaching out over WhatsApp.
    Target Contact: ${contact.name}
    Background Context: ${contact.notes || 'Inquired on our website'}

    Generate a concise, friendly message (under 30 words) asking if they are free for a quick chat regarding their interest. Do not include quotes.
    `;

    const chatCompletion = await groq.chat.completions.create({
        messages: [{ role: 'user', content: prompt }],
        model: 'llama-3.3-70b-versatile',
    });

    return chatCompletion.choices[0]?.message?.content?.trim() || "";
}

// 2. Fetch raw MP3 and convert to WhatsApp Opus OGG format
async function generateVoiceBuffer(text) {
    const encodedText = encodeURIComponent(text);
    const ttsUrl = `https://translate.google.com/translate_tts?ie=UTF-8&q=${encodedText}&tl=en&client=tw-ob`;

    // Download MP3 stream from Google Translate
    const response = await axios.get(ttsUrl, { 
        responseType: 'arraybuffer',
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' }
    });

    const tempMp3 = path.join(__dirname, `temp_${Date.now()}.mp3`);
    const tempOgg = path.join(__dirname, `temp_${Date.now()}.ogg`);

    // Save temporary raw MP3
    fs.writeFileSync(tempMp3, Buffer.from(response.data));

    // Convert MP3 -> Opus OGG using FFmpeg
    await new Promise((resolve, reject) => {
        ffmpeg(tempMp3)
            .audioCodec('libopus')
            .toFormat('ogg')
            .on('end', resolve)
            .on('error', reject)
            .save(tempOgg);
    });

    const oggBuffer = fs.readFileSync(tempOgg);

    // Clean up temporary files
    if (fs.existsSync(tempMp3)) fs.unlinkSync(tempMp3);
    if (fs.existsSync(tempOgg)) fs.unlinkSync(tempOgg);

    return oggBuffer;
}

async function runAgentWorkflow() {
    const { client, collection, contact } = await getPendingContact();

    if (!contact) {
        console.log("No 'PENDING' contacts found in database. Standing by...");
        if (client) await client.close();
        return;
    }

    console.log(`🤖 Processing Lead: ${contact.name} (${contact.phone})`);

    try {
        const cleanPhone = contact.phone.replace(/[^0-9]/g, '');
        const jid = `${cleanPhone}@s.whatsapp.net`;

        // 1. Use the EXACT notes from the database document
        const outreachText = contact.notes || `Hello ${contact.name}, following up regarding your request.`;
        console.log(`💬 Exact Audio Script: "${outreachText}"`);

        // 2. Convert the exact text to a WhatsApp Voice Note
        console.log(`⚙️ Converting exact notes to WhatsApp Voice Note format...`);
        const audioBuffer = await generateVoiceBuffer(outreachText);

        // 3. Send Push-To-Talk WhatsApp Voice Note
        await sock.sendMessage(jid, {
            audio: audioBuffer,
            mimetype: 'audio/ogg; codecs=opus',
            ptt: true
        });

        console.log(`🎙️ Native Voice Note with exact notes sent to ${contact.name}`);

        // 4. Update database status
        await collection.updateOne(
            { _id: contact._id },
            { $set: { status: "CONTACTED", contactedAt: new Date(), lastMessage: outreachText } }
        );

    } catch (err) {
        console.error("❌ Error running outreach workflow:", err);
    } finally {
        if (client) await client.close();
    }
}

connectToWhatsApp();

import { createWriteStream } from "node:fs";
import { mkdir, readFile, stat, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import axios from "axios";
import pino from "pino";
import qrcode from "qrcode-terminal";
import makeWASocket, {
  DisconnectReason,
  downloadMediaMessage,
  prepareWAMessageMedia,
  proto,
  useMultiFileAuthState,
} from "baileys";

import { relayAudioSticker } from "./sticker-audio-patch.js";
import { generateBrat } from "./brat.js";

const execFileAsync = promisify(execFile);

const BOT_NAME = "GebeMD";
const AUTH_DIR = resolve("./auth_info");
const TMP_DIR = resolve("./tmp");
const PREFIX = ".";

const MAX_INPUT_BYTES = 8 * 1024 * 1024; // 8 MB
const MAX_IMAGE_STICKER_BYTES = 100 * 1024; // 100 KB
const MAX_VIDEO_STICKER_BYTES = 500 * 1024; // 500 KB
const MAX_AUDIO_BYTES = 950 * 1024; // 950 KB
const MAX_DURATION_SEC = 6;

const AI_COOLDOWN_MS = 10_000;
const AI_TIMEOUT_MS = 20_000;
const AI_MAX_REPLY_CHARS = 3500;
const GEMINI_INTERACTIONS_URL =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
const GEMINI_MODEL =
  process.env.GEMINI_MODEL?.trim() || "gemini-3.1-flash-lite";

const STICKER_FILTER =
  "scale=512:512:force_original_aspect_ratio=decrease,format=rgba,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,setsar=1";

const IMAGE_QUALITIES = [80, 65, 50, 35, 25, 15, 10];
const VIDEO_PROFILES = [
  { fps: 12, q: 55 },
  { fps: 12, q: 40 },
  { fps: 10, q: 35 },
  { fps: 10, q: 25 },
  { fps: 10, q: 15 },
  { fps: 10, q: 10 },
  { fps: 10, q: 5 },
];
const AUDIO_BITRATES = ["32k", "24k", "16k"];

const logger = pino({ level: "silent" });
const aiCooldowns = new Map();

let ffmpegAvailable = false;
let ffmpegQueue = Promise.resolve();
let reconnectTimer = null;
let currentSocket = null;
let shuttingDown = false;

function runInFfmpegQueue(task) {
  const run = ffmpegQueue.then(task, task);
  ffmpegQueue = run.catch(() => {});
  return run;
}

async function checkFfmpeg() {
  try {
    await execFileAsync("ffmpeg", ["-version"], { timeout: 5000 });
    return true;
  } catch {
    console.warn(
      `[${BOT_NAME}] Binary 'ffmpeg' tidak ditemukan. Perintah .s dan .ssound dinonaktifkan sampai ffmpeg tersedia.`
    );
    return false;
  }
}

async function safeUnlink(filePath) {
  if (!filePath) return;
  try {
    await unlink(filePath);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      console.warn(`[warn] Gagal hapus file sementara: ${err.message}`);
    }
  }
}

function parseFileLength(value) {
  if (value == null) return 0;
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "object" && typeof value.toNumber === "function") {
    return value.toNumber();
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < 5 && current; i++) {
    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
    } else if (current.viewOnceMessage?.message) {
      current = current.viewOnceMessage.message;
    } else if (current.viewOnceMessageV2?.message) {
      current = current.viewOnceMessageV2.message;
    } else if (current.viewOnceMessageV2Extension?.message) {
      current = current.viewOnceMessageV2Extension.message;
    } else if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
    } else {
      break;
    }
  }
  return current || null;
}

function getContextInfo(unwrapped) {
  return (
    unwrapped?.extendedTextMessage?.contextInfo ||
    unwrapped?.imageMessage?.contextInfo ||
    unwrapped?.videoMessage?.contextInfo ||
    null
  );
}

function normalizeJid(jid) {
  if (!jid || typeof jid !== "string") return "";
  const [userPart, domain] = jid.trim().split("@");
  if (!domain) return jid.trim();
  return `${userPart.split(":")[0]}@${domain}`;
}

function getJidDigits(jid) {
  return normalizeJid(jid).split("@")[0].replace(/\D/g, "");
}

function getOwnerNumbers() {
  const raw = process.env.OWNER_NUMBERS || process.env.OWNER_NUMBER || "";
  return new Set(
    raw
      .split(",")
      .map((item) => item.replace(/\D/g, ""))
      .filter(Boolean)
  );
}

function findParticipant(participants, jids) {
  const normalizedTargets = new Set(
    jids.map((j) => normalizeJid(j)).filter(Boolean)
  );
  if (normalizedTargets.size === 0) return null;
  return (
    participants.find((p) => {
      const candidates = [p?.id, p?.lid, p?.phoneNumber];
      return candidates.some((c) => c && normalizedTargets.has(normalizeJid(c)));
    }) || null
  );
}

function isGroupAdmin(participant) {
  return (
    participant?.admin === "admin" || participant?.admin === "superadmin"
  );
}

function isOwnerSender(senderJid, senderParticipant) {
  const owners = getOwnerNumbers();
  if (owners.size === 0) return false;
  const candidates = [
    senderJid,
    senderParticipant?.id,
    senderParticipant?.phoneNumber,
  ];
  return candidates.some((c) => {
    const digits = getJidDigits(c);
    return digits && owners.has(digits);
  });
}

function extractText(unwrapped) {
  if (!unwrapped) return "";
  return (
    unwrapped.conversation ||
    unwrapped.extendedTextMessage?.text ||
    unwrapped.imageMessage?.caption ||
    unwrapped.videoMessage?.caption ||
    ""
  );
}

function findMediaTarget(msg, unwrapped, allowedTypes) {
  for (const type of allowedTypes) {
    const key = `${type}Message`;
    if (unwrapped?.[key]) {
      return {
        targetMsg: { key: msg.key, message: unwrapped },
        mediaType: type,
        mediaObj: unwrapped[key],
      };
    }
  }

  const contextInfo = getContextInfo(unwrapped);

  if (!contextInfo?.quotedMessage) return null;

  const quotedUnwrapped = unwrapMessage(contextInfo.quotedMessage);
  for (const type of allowedTypes) {
    const key = `${type}Message`;
    if (quotedUnwrapped?.[key]) {
      return {
        targetMsg: {
          key: {
            remoteJid: msg.key.remoteJid,
            id: contextInfo.stanzaId,
            participant: contextInfo.participant,
            fromMe: false,
          },
          message: quotedUnwrapped,
        },
        mediaType: type,
        mediaObj: quotedUnwrapped[key],
      };
    }
  }

  return null;
}

async function downloadToTempFile(sock, targetMsg, mediaObj, outPath) {
  const declaredSize = parseFileLength(mediaObj?.fileLength);
  if (declaredSize > MAX_INPUT_BYTES) {
    const err = new Error("Ukuran media melebihi batas maksimal 8 MB.");
    err.code = "MEDIA_TOO_LARGE";
    throw err;
  }

  await mkdir(TMP_DIR, { recursive: true });

  const mediaStream = await downloadMediaMessage(
    targetMsg,
    "stream",
    {},
    { logger, reuploadRequest: sock.updateMediaMessage }
  );

  let downloaded = 0;
  const sizeLimiter = new Transform({
    transform(chunk, _encoding, callback) {
      downloaded += chunk.length;
      if (downloaded > MAX_INPUT_BYTES) {
        const err = new Error("Ukuran media melebihi batas maksimal 8 MB.");
        err.code = "MEDIA_TOO_LARGE";
        callback(err);
        return;
      }
      callback(null, chunk);
    },
  });

  await pipeline(mediaStream, sizeLimiter, createWriteStream(outPath));
  return downloaded;
}

async function probeMedia(filePath) {
  const { stdout } = await execFileAsync(
    "ffprobe",
    [
      "-v",
      "error",
      "-show_entries",
      "format=duration:stream=codec_type,duration",
      "-of",
      "json",
      filePath,
    ],
    { timeout: 10_000, maxBuffer: 256 * 1024 }
  );

  const parsed = JSON.parse(stdout || "{}");
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === "video");
  const audioStream = streams.find((s) => s.codec_type === "audio");

  const toDur = (val) => {
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  const formatDur = toDur(parsed.format?.duration);
  const videoDur = toDur(videoStream?.duration) || formatDur;
  const audioDur = toDur(audioStream?.duration) || formatDur;

  return {
    hasVideo: Boolean(videoStream),
    hasAudio: Boolean(audioStream),
    formatDur,
    videoDur,
    audioDur,
  };
}

async function convertImageToWebp(inputPath, outputPath) {
  for (const q of IMAGE_QUALITIES) {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-frames:v",
        "1",
        "-vf",
        STICKER_FILTER,
        "-vcodec",
        "libwebp",
        "-compression_level",
        "6",
        "-q:v",
        String(q),
        "-f",
        "webp",
        outputPath,
      ],
      { timeout: 45_000, maxBuffer: 512 * 1024 }
    );

    const { size } = await stat(outputPath);
    if (size <= MAX_IMAGE_STICKER_BYTES) {
      return readFile(outputPath);
    }
  }

  const err = new Error(
    "Gagal mengompres stiker gambar agar <= 100 KB. Coba gambar lain."
  );
  err.code = "OUTPUT_TOO_LARGE";
  throw err;
}

async function convertVideoToWebp(inputPath, outputPath, durationSec) {
  const durationStr = Math.min(durationSec, MAX_DURATION_SEC).toFixed(3);

  for (const { fps, q } of VIDEO_PROFILES) {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-t",
        durationStr,
        "-an",
        "-vf",
        `fps=${fps},${STICKER_FILTER}`,
        "-vcodec",
        "libwebp",
        "-loop",
        "0",
        "-preset",
        "default",
        "-compression_level",
        "6",
        "-q:v",
        String(q),
        "-f",
        "webp",
        outputPath,
      ],
      { timeout: 60_000, maxBuffer: 512 * 1024 }
    );

    const { size } = await stat(outputPath);
    if (size <= MAX_VIDEO_STICKER_BYTES) {
      return readFile(outputPath);
    }
  }

  const err = new Error(
    "Gagal mengompres stiker video agar <= 500 KB. Coba video lebih pendek/sederhana."
  );
  err.code = "OUTPUT_TOO_LARGE";
  throw err;
}

async function extractOggOpus(inputPath, outputPath, durationSec) {
  const durationStr = Math.min(durationSec, MAX_DURATION_SEC).toFixed(3);

  for (const bitrate of AUDIO_BITRATES) {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-nostdin",
        "-loglevel",
        "error",
        "-i",
        inputPath,
        "-t",
        durationStr,
        "-vn",
        "-ac",
        "1",
        "-ar",
        "48000",
        "-c:a",
        "libopus",
        "-b:a",
        bitrate,
        "-f",
        "ogg",
        outputPath,
      ],
      { timeout: 45_000, maxBuffer: 512 * 1024 }
    );

    const { size } = await stat(outputPath);
    if (size <= MAX_AUDIO_BYTES) {
      return readFile(outputPath);
    }
  }

  const err = new Error("Gagal mengompres audio Ogg/Opus agar <= 950 KB.");
  err.code = "OUTPUT_TOO_LARGE";
  throw err;
}

async function handleStickerCommand(sock, msg, unwrapped) {
  const jid = msg.key.remoteJid;
  if (!ffmpegAvailable) {
    await sock.sendMessage(
      jid,
      { text: "ffmpeg tidak tersedia di server, perintah .s tidak dapat digunakan." },
      { quoted: msg }
    );
    return;
  }

  const target = findMediaTarget(msg, unwrapped, ["image", "video"]);
  if (!target) {
    await sock.sendMessage(
      jid,
      { text: "Kirim atau reply gambar/video pendek dengan caption .s" },
      { quoted: msg }
    );
    return;
  }

  const id = randomUUID();
  const ext = target.mediaType === "image" ? "img" : "mp4";
  const inputPath = join(TMP_DIR, `s-in-${id}.${ext}`);
  const outputPath = join(TMP_DIR, `s-out-${id}.webp`);

  try {
    await downloadToTempFile(sock, target.targetMsg, target.mediaObj, inputPath);

    const webpBuffer = await runInFfmpegQueue(async () => {
      if (target.mediaType === "image") {
        return convertImageToWebp(inputPath, outputPath);
      }
      return convertVideoToWebp(inputPath, outputPath, MAX_DURATION_SEC);
    });

    await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg });
  } catch (err) {
    const reply =
      err?.code === "MEDIA_TOO_LARGE" || err?.code === "OUTPUT_TOO_LARGE"
        ? err.message
        : "Gagal membuat stiker dari media tersebut.";
    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
  } finally {
    await Promise.all([safeUnlink(inputPath), safeUnlink(outputPath)]);
  }
}

async function handleSoundStickerCommand(sock, msg, unwrapped) {
  const jid = msg.key.remoteJid;
  if (!ffmpegAvailable) {
    await sock.sendMessage(
      jid,
      {
        text: "ffmpeg tidak tersedia di server, perintah .ssound tidak dapat digunakan.",
      },
      { quoted: msg }
    );
    return;
  }

  const target = findMediaTarget(msg, unwrapped, ["video"]);
  if (!target) {
    await sock.sendMessage(
      jid,
      { text: "Kirim atau reply video bersuara dengan caption .ssound" },
      { quoted: msg }
    );
    return;
  }

  const id = randomUUID();
  const inputPath = join(TMP_DIR, `ss-in-${id}.mp4`);
  const webpPath = join(TMP_DIR, `ss-out-${id}.webp`);
  const audioPath = join(TMP_DIR, `ss-out-${id}.ogg`);

  try {
    await downloadToTempFile(sock, target.targetMsg, target.mediaObj, inputPath);

    const { webpBuffer, audioBuffer, audioSeconds } = await runInFfmpegQueue(
      async () => {
        const probe = await probeMedia(inputPath);
        if (!probe.hasAudio) {
          const err = new Error("Video tidak memiliki track audio.");
          err.code = "NO_AUDIO";
          throw err;
        }

        const rawDuration = Math.min(
          probe.videoDur || probe.formatDur || MAX_DURATION_SEC,
          probe.audioDur || probe.formatDur || MAX_DURATION_SEC
        );
        const sharedDuration = Math.min(
          Math.max(rawDuration, 0.2),
          MAX_DURATION_SEC
        );

        const webp = await convertVideoToWebp(
          inputPath,
          webpPath,
          sharedDuration
        );
        const audio = await extractOggOpus(
          inputPath,
          audioPath,
          sharedDuration
        );

        let finalSeconds = sharedDuration;
        try {
          const audioProbe = await probeMedia(audioPath);
          if (audioProbe.audioDur > 0) {
            finalSeconds = Math.min(audioProbe.audioDur, MAX_DURATION_SEC);
          }
        } catch {
          // Gunakan sharedDuration jika ffprobe gagal pada output
        }

        return {
          webpBuffer: webp,
          audioBuffer: audio,
          audioSeconds: Math.max(1, Math.round(finalSeconds)),
        };
      }
    );

    const stickerPrepared = await prepareWAMessageMedia(
      { sticker: webpBuffer },
      { upload: sock.waUploadToServer }
    );
    const audioPrepared = await prepareWAMessageMedia(
      {
        audio: audioBuffer,
        mimetype: "audio/ogg; codecs=opus",
        ptt: false,
        seconds: audioSeconds,
      },
      { upload: sock.waUploadToServer }
    );

    const uploadedSticker = stickerPrepared.stickerMessage;
    const uploadedAudio = audioPrepared.audioMessage;

    const stickerMessage = {
      ...uploadedSticker,
      mimetype: uploadedSticker.mimetype || "image/webp",
      width: 512,
      height: 512,
      isAnimated: true,
    };

    const audioMessage = {
      url: uploadedAudio.url,
      directPath: uploadedAudio.directPath,
      mediaKey: uploadedAudio.mediaKey,
      fileSha256: uploadedAudio.fileSha256,
      fileEncSha256: uploadedAudio.fileEncSha256,
      fileLength: uploadedAudio.fileLength ?? audioBuffer.length,
      mediaKeyTimestamp:
        uploadedAudio.mediaKeyTimestamp ?? Math.floor(Date.now() / 1000),
      mimetype: "audio/ogg; codecs=opus",
      seconds: audioSeconds,
      ...(uploadedAudio.streamingSidecar
        ? { streamingSidecar: uploadedAudio.streamingSidecar }
        : {}),
    };

    await relayAudioSticker(sock, jid, proto, stickerMessage, audioMessage);
  } catch (err) {
    const knownCodes = new Set([
      "MEDIA_TOO_LARGE",
      "OUTPUT_TOO_LARGE",
      "NO_AUDIO",
    ]);
    const reply = knownCodes.has(err?.code)
      ? err.message
      : "Gagal membuat stiker suara dari video tersebut.";
    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
  } finally {
    await Promise.all([
      safeUnlink(inputPath),
      safeUnlink(webpPath),
      safeUnlink(audioPath),
    ]);
  }
}

async function handleAiCommand(sock, msg, question) {
  const jid = msg.key.remoteJid;
  const apiKey = process.env.GEMINI_API_KEY?.trim();

  if (!apiKey) {
    await sock.sendMessage(
      jid,
      { text: "GEMINI_API_KEY belum diatur." },
      { quoted: msg }
    );
    return;
  }

  if (!question) {
    await sock.sendMessage(
      jid,
      { text: "Contoh: .ai jelaskan cara kerja DNS" },
      { quoted: msg }
    );
    return;
  }

  const senderId = msg.key.participant || msg.key.remoteJid || "unknown";
  const now = Date.now();
  const lastUsed = aiCooldowns.get(senderId) || 0;
  const elapsed = now - lastUsed;

  if (elapsed < AI_COOLDOWN_MS) {
    const waitSec = Math.ceil((AI_COOLDOWN_MS - elapsed) / 1000);
    await sock.sendMessage(
      jid,
      { text: `Tunggu ${waitSec} detik sebelum memakai .ai lagi.` },
      { quoted: msg }
    );
    return;
  }

  if (aiCooldowns.size > 500) {
    for (const [key, ts] of aiCooldowns) {
      if (now - ts >= AI_COOLDOWN_MS) {
        aiCooldowns.delete(key);
      }
    }
  }
  aiCooldowns.set(senderId, now);

  try {
    const { data } = await axios.post(
      GEMINI_INTERACTIONS_URL,
      {
        model: GEMINI_MODEL,
        input: question,
      },
      {
        headers: {
          "x-goog-api-key": apiKey,
          "Content-Type": "application/json",
        },
        timeout: AI_TIMEOUT_MS,
      }
    );

    const text = (data?.steps || [])
      .filter(
        (step) => step?.type === "model_output" && Array.isArray(step.content)
      )
      .flatMap((step) => step.content)
      .filter((part) => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("")
      .trim();

    if (!text) {
      await sock.sendMessage(
        jid,
        { text: "AI tidak mengembalikan teks balasan." },
        { quoted: msg }
      );
      return;
    }

    const reply =
      text.length > AI_MAX_REPLY_CHARS
        ? text.slice(0, AI_MAX_REPLY_CHARS)
        : text;

    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
  } catch (err) {
    const status = err?.response?.status;
    const isTimeout =
      err?.code === "ECONNABORTED" || err?.code === "ETIMEDOUT";
    const reply = isTimeout
      ? "Permintaan AI timeout (20 detik). Coba lagi."
      : status
        ? `Permintaan AI gagal (HTTP ${status}).`
        : "Gagal menghubungi layanan AI.";
    await sock.sendMessage(jid, { text: reply }, { quoted: msg });
  }
}

async function handleKickCommand(sock, msg, unwrapped) {
  const jid = msg.key.remoteJid;
  if (!jid.endsWith("@g.us")) {
    await sock.sendMessage(
      jid,
      { text: "Perintah .kick hanya bisa dipakai di dalam grup." },
      { quoted: msg }
    );
    return;
  }

  let metadata;
  try {
    metadata = await sock.groupMetadata(jid);
  } catch {
    await sock.sendMessage(
      jid,
      { text: "Gagal mengambil metadata grup." },
      { quoted: msg }
    );
    return;
  }

  const participants = Array.isArray(metadata?.participants)
    ? metadata.participants
    : [];
  const senderJid = msg.key.participant || "";
  const senderParticipant = findParticipant(participants, [senderJid]);
  const senderIsOwner = isOwnerSender(senderJid, senderParticipant);
  const senderIsAdmin = isGroupAdmin(senderParticipant);

  if (!senderIsAdmin && !senderIsOwner) {
    await sock.sendMessage(
      jid,
      { text: "Hanya admin grup atau owner yang bisa memakai .kick." },
      { quoted: msg }
    );
    return;
  }

  const botJids = [sock.user?.id, sock.user?.lid].filter(Boolean);
  const botParticipant = findParticipant(participants, botJids);
  if (!isGroupAdmin(botParticipant)) {
    await sock.sendMessage(
      jid,
      { text: `Jadikan ${BOT_NAME} sebagai admin grup terlebih dahulu.` },
      { quoted: msg }
    );
    return;
  }

  const contextInfo = getContextInfo(unwrapped);
  const mentioned = Array.isArray(contextInfo?.mentionedJid)
    ? contextInfo.mentionedJid.filter(Boolean)
    : [];
  const rawTargets =
    mentioned.length > 0
      ? mentioned
      : contextInfo?.participant
        ? [contextInfo.participant]
        : [];

  if (rawTargets.length === 0) {
    await sock.sendMessage(
      jid,
      {
        text: "Mention atau reply pesan target yang ingin dikeluarkan. Contoh: .kick @user",
      },
      { quoted: msg }
    );
    return;
  }

  const botNormSet = new Set(botJids.map((j) => normalizeJid(j)).filter(Boolean));
  const owners = getOwnerNumbers();
  const seen = new Set();
  const kickTargets = [];
  let blockedCount = 0;

  for (const rawTarget of rawTargets) {
    const targetNorm = normalizeJid(rawTarget);
    if (!targetNorm) continue;

    const targetParticipant = findParticipant(participants, [targetNorm]);
    if (!targetParticipant) continue;

    const resolvedId = targetParticipant.id;
    const resolvedNorm = normalizeJid(resolvedId);
    if (seen.has(resolvedNorm)) continue;
    seen.add(resolvedNorm);

    const targetCandidates = [
      targetParticipant.id,
      targetParticipant.lid,
      targetParticipant.phoneNumber,
    ];
    const isSelf = targetCandidates.some(
      (c) => c && botNormSet.has(normalizeJid(c))
    );
    const isTargetOwner =
      owners.size > 0 &&
      targetCandidates.some((c) => {
        const digits = getJidDigits(c);
        return digits && owners.has(digits);
      });

    if (isSelf || isTargetOwner) {
      blockedCount += 1;
      continue;
    }

    kickTargets.push(resolvedId);
  }

  if (kickTargets.length === 0) {
    await sock.sendMessage(
      jid,
      {
        text:
          blockedCount > 0
            ? "Tidak bisa mengeluarkan bot sendiri atau owner."
            : "Target tidak ditemukan di dalam grup.",
      },
      { quoted: msg }
    );
    return;
  }

  try {
    await sock.groupParticipantsUpdate(jid, kickTargets, "remove");
    const mentionList = kickTargets
      .map((id) => `@${normalizeJid(id).split("@")[0]}`)
      .join(", ");
    const note =
      blockedCount > 0
        ? "\n(Target bot/owner dilewati.)"
        : "";
    await sock.sendMessage(
      jid,
      {
        text: `Berhasil mengeluarkan ${mentionList}.${note}`,
        mentions: kickTargets,
      },
      { quoted: msg }
    );
  } catch {
    await sock.sendMessage(
      jid,
      { text: "Gagal mengeluarkan target dari grup." },
      { quoted: msg }
    );
  }
}

async function handleTagAllCommand(sock, msg, customMessage) {
  const jid = msg.key.remoteJid;
  if (!jid.endsWith("@g.us")) {
    await sock.sendMessage(
      jid,
      { text: "Perintah .tagall hanya bisa dipakai di dalam grup." },
      { quoted: msg }
    );
    return;
  }

  let metadata;
  try {
    metadata = await sock.groupMetadata(jid);
  } catch {
    await sock.sendMessage(
      jid,
      { text: "Gagal mengambil metadata grup." },
      { quoted: msg }
    );
    return;
  }

  const participants = Array.isArray(metadata?.participants)
    ? metadata.participants
    : [];
  const senderJid = msg.key.participant || "";
  const senderParticipant = findParticipant(participants, [senderJid]);
  const senderIsOwner = isOwnerSender(senderJid, senderParticipant);
  const senderIsAdmin = isGroupAdmin(senderParticipant);

  if (!senderIsAdmin && !senderIsOwner) {
    await sock.sendMessage(
      jid,
      { text: "Hanya admin grup atau owner yang bisa memakai .tagall." },
      { quoted: msg }
    );
    return;
  }

  const mentions = participants.map((p) => p?.id).filter(Boolean);
  if (mentions.length === 0) {
    await sock.sendMessage(
      jid,
      { text: "Daftar peserta grup kosong." },
      { quoted: msg }
    );
    return;
  }

  const lines = [`*${BOT_NAME} — Tag All*`];
  if (customMessage) {
    lines.push("", customMessage);
  }
  lines.push(
    "",
    ...mentions.map((id) => `@${normalizeJid(id).split("@")[0]}`)
  );

  await sock.sendMessage(
    jid,
    {
      text: lines.join("\n"),
      mentions,
    },
    { quoted: msg }
  );
}

async function handleBratCommand(sock, msg, text) {
  const jid = msg.key.remoteJid;
  if (!text) {
    await sock.sendMessage(
      jid,
      { text: "Contoh: .brat lagi ngoding" },
      { quoted: msg }
    );
    return;
  }

  try {
    const webpBuffer = await generateBrat(text);
    await sock.sendMessage(jid, { sticker: webpBuffer }, { quoted: msg });
  } catch {
    await sock.sendMessage(
      jid,
      { text: "Gagal membuat stiker brat." },
      { quoted: msg }
    );
  }
}

async function handleIncomingMessage(sock, msg) {
  if (!msg?.message || !msg.key?.remoteJid) return;
  if (msg.key.fromMe) return;
  if (msg.key.remoteJid === "status@broadcast") return;

  const unwrapped = unwrapMessage(msg.message);
  const rawText = extractText(unwrapped).trim();
  if (!rawText.startsWith(PREFIX)) return;

  const firstSpace = rawText.search(/\s/);
  const command = (
    firstSpace === -1 ? rawText : rawText.slice(0, firstSpace)
  ).toLowerCase();
  const argText =
    firstSpace === -1 ? "" : rawText.slice(firstSpace).trim();

  switch (command) {
    case ".ping": {
      const uptimeSec = Math.floor(process.uptime());
      await sock.sendMessage(
        msg.key.remoteJid,
        { text: `*${BOT_NAME}* — pong (${uptimeSec}s)` },
        { quoted: msg }
      );
      break;
    }
    case ".menu": {
      const menuText = [
        `*${BOT_NAME}* — Daftar Perintah`,
        "",
        ".ping - Cek status & uptime bot",
        ".menu - Tampilkan daftar perintah",
        ".s - Buat stiker dari gambar/video pendek (kirim/reply)",
        ".ssound - Buat stiker suara native dari video bersuara (kirim/reply)",
        ".brat <teks> - Buat stiker brat",
        ".ai <pertanyaan> - Tanya Gemini AI",
        ".kick - Keluarkan member grup (admin/owner, mention/reply)",
        ".tagall [pesan] - Mention semua member grup (admin/owner)",
        "",
        `_${BOT_NAME}_`,
      ].join("\n");
      await sock.sendMessage(
        msg.key.remoteJid,
        { text: menuText },
        { quoted: msg }
      );
      break;
    }
    case ".s":
      await handleStickerCommand(sock, msg, unwrapped);
      break;
    case ".ssound":
      await handleSoundStickerCommand(sock, msg, unwrapped);
      break;
    case ".ai":
      await handleAiCommand(sock, msg, argText);
      break;
    case ".kick":
      await handleKickCommand(sock, msg, unwrapped);
      break;
    case ".tagall":
      await handleTagAllCommand(sock, msg, argText);
      break;
    case ".brat":
      await handleBratCommand(sock, msg, argText);
      break;
    default:
      break;
  }
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    startBot().catch((err) => {
      console.error("[error] Gagal reconnect:", err?.message || err);
      scheduleReconnect();
    });
  }, 3000);
}

async function startBot() {
  await mkdir(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  const sock = makeWASocket({
    auth: state,
    logger,
    syncFullHistory: false,
  });
  currentSocket = sock;

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log(`[${BOT_NAME}] Scan QR berikut di WhatsApp > Linked Devices:`);
      qrcode.generate(qr, { small: true });
    }

    if (connection === "open") {
      console.log(`[${BOT_NAME}] Bot WhatsApp terhubung.`);
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.log(
          "[auth] Sesi loggedOut. Hapus folder ./auth_info lalu jalankan ulang untuk scan QR baru."
        );
        return;
      }
      console.log(
        `[conn] Koneksi tertutup (status=${statusCode ?? "unknown"}). Reconnect dalam 3 detik...`
      );
      scheduleReconnect();
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify" || !Array.isArray(messages)) return;
    for (const msg of messages) {
      try {
        await handleIncomingMessage(sock, msg);
      } catch (err) {
        console.error("[error] Gagal memproses pesan:", err?.message || err);
      }
    }
  });
}

function setupShutdown() {
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    try {
      currentSocket?.end?.(undefined);
    } catch {
      // Abaikan error saat menutup socket
    }
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

setupShutdown();
ffmpegAvailable = await checkFfmpeg();
await startBot();

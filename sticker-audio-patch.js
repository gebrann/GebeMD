/**
 * Minimal protobuf wire-format helper for WhatsApp native sound stickers.
 *
 * Wire layout:
 *   Message (field 134, len-delimited)
 *     -> sub-field 1 (len-delimited)
 *       -> field 26: StickerMessage (len-delimited)
 *         -> ...encoded StickerMessage fields
 *         -> field 26: AudioMessage (len-delimited)
 */

let relayLock = Promise.resolve();

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  return Buffer.alloc(0);
}

/**
 * Encode a non-negative integer or bigint as unsigned base-128 protobuf varint.
 */
export function encodeVarint(value) {
  let v = BigInt(value);
  if (v < 0n) {
    throw new RangeError("Protobuf varint must be non-negative");
  }
  const out = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
}

/**
 * Encode a protobuf field tag ((fieldNumber << 3) | wireType).
 */
export function encodeTag(fieldNumber, wireType) {
  if (!Number.isInteger(fieldNumber) || fieldNumber <= 0) {
    throw new RangeError(`Invalid protobuf field number: ${fieldNumber}`);
  }
  if (!Number.isInteger(wireType) || wireType < 0 || wireType > 7) {
    throw new RangeError(`Invalid protobuf wire type: ${wireType}`);
  }
  return encodeVarint((BigInt(fieldNumber) << 3n) | BigInt(wireType));
}

/**
 * Encode a varint field (wire type 0).
 */
export function encodeVarintField(fieldNumber, value) {
  return Buffer.concat([encodeTag(fieldNumber, 0), encodeVarint(value)]);
}

/**
 * Encode a length-delimited field (wire type 2).
 */
export function encodeLengthDelimited(fieldNumber, payload) {
  const bytes = toBuffer(payload);
  return Buffer.concat([
    encodeTag(fieldNumber, 2),
    encodeVarint(bytes.length),
    bytes,
  ]);
}

/**
 * Build raw protobuf wire bytes for a native sound sticker Message.
 */
export function encodeAudioStickerBytes(proto, stickerMessage, audioMessage) {
  // 1. Encode AudioMessage via Baileys proto schema
  const audioBytes = toBuffer(
    proto.Message.AudioMessage.encode(audioMessage).finish()
  );

  // 2. Encode StickerMessage and append field 26 (wire type 2) containing AudioMessage bytes
  const baseStickerBytes = toBuffer(
    proto.Message.StickerMessage.encode(stickerMessage).finish()
  );
  const patchedStickerBytes = Buffer.concat([
    baseStickerBytes,
    encodeLengthDelimited(26, audioBytes),
  ]);

  // 3. Wrap into Message field 134 -> sub-field 1 (wire type 2) -> field 26 (stickerMessage)
  const innerMessageBytes = encodeLengthDelimited(26, patchedStickerBytes);
  const subField1Bytes = encodeLengthDelimited(1, innerMessageBytes);
  const message134Bytes = encodeLengthDelimited(134, subField1Bytes);

  return {
    audioBytes,
    stickerBytes: patchedStickerBytes,
    messageBytes: message134Bytes,
  };
}

function bytesEqual(a, b) {
  if (!a || !b || b.length === 0) return false;
  const bufA = toBuffer(a);
  if (bufA.length !== b.length) return false;
  return bufA.equals(b);
}

/**
 * Relay a native sound sticker via sock.relayMessage by temporarily patching
 * proto.Message.encode so field 134 and StickerMessage field 26 are preserved
 * on the wire, then restoring proto.Message.encode in finally.
 */
export function relayAudioSticker(
  sock,
  jid,
  proto,
  stickerMessage,
  audioMessage,
  options = {}
) {
  const task = async () => {
    const { messageBytes: field134Bytes } = encodeAudioStickerBytes(
      proto,
      stickerMessage,
      audioMessage
    );

    const relayPayload = { stickerMessage };
    const targetSha256 = toBuffer(stickerMessage?.fileSha256);

    const isTargetMessage = (msg) => {
      if (!msg || typeof msg !== "object") return false;
      if (msg === relayPayload) return true;
      if (msg.stickerMessage === stickerMessage) return true;
      if (
        targetSha256.length > 0 &&
        bytesEqual(msg.stickerMessage?.fileSha256, targetSha256)
      ) {
        return true;
      }
      return false;
    };

    const originalEncode = proto.Message.encode;

    const encodePatchedMessage = (msg) => {
      const parts = [];
      if (msg.messageContextInfo) {
        parts.push(
          toBuffer(
            originalEncode.call(proto.Message, { messageContextInfo: msg.messageContextInfo }).finish()
          )
        );
      }
      parts.push(field134Bytes);
      return Buffer.concat(parts);
    };

    proto.Message.encode = (msg, writer) => {
      if (!writer && msg && typeof msg === "object") {
        if (isTargetMessage(msg)) {
          const out = encodePatchedMessage(msg);
          return { finish: () => out };
        }

        if (
          msg.deviceSentMessage?.message &&
          isTargetMessage(msg.deviceSentMessage.message)
        ) {
          const dsm = msg.deviceSentMessage;
          const dsmParts = [];
          if (typeof dsm.destinationJid === "string") {
            dsmParts.push(
              encodeLengthDelimited(1, Buffer.from(dsm.destinationJid, "utf8"))
            );
          }
          dsmParts.push(
            encodeLengthDelimited(2, encodePatchedMessage(dsm.message))
          );
          if (typeof dsm.phash === "string") {
            dsmParts.push(
              encodeLengthDelimited(3, Buffer.from(dsm.phash, "utf8"))
            );
          }

          const topParts = [];
          if (msg.messageContextInfo) {
            topParts.push(
              toBuffer(
                originalEncode.call(proto.Message, {
                  messageContextInfo: msg.messageContextInfo,
                }).finish()
              )
            );
          }
          topParts.push(encodeLengthDelimited(31, Buffer.concat(dsmParts)));
          const out = Buffer.concat(topParts);
          return { finish: () => out };
        }
      }

      return originalEncode.call(proto.Message, msg, writer);
    };

    try {
      return await sock.relayMessage(jid, relayPayload, options);
    } finally {
      proto.Message.encode = originalEncode;
    }
  };

  const run = relayLock.then(task, task);
  relayLock = run.catch(() => {});
  return run;
}

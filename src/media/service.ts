import { randomBytes } from "node:crypto";

export interface MediaBytes {
  mime: string;
  bytes: Buffer;
  /** Set for files: received ones download under this name (never inline); uploaded ones are sent to LINE under it. */
  filename?: string;
}

export type AvatarHost = "profile" | "obs";
/** Which kind of connection may send an upload: the browser page or an authenticated bot. */
export type UploadOwner = "page" | "bot";

/** The slice of the LINE adapter that media needs; keeps this module free of linejs types. */
export interface MediaSource {
  fetchSticker(stickerId: string, animated: boolean): Promise<MediaBytes | undefined>;
  /** `full` asks for the original picture instead of the small preview used in lists. */
  fetchAvatar(host: AvatarHost, hash: string, full: boolean): Promise<MediaBytes | undefined>;
  /** Tab icon of an owned sticker package. */
  fetchStickerPack(packageId: string): Promise<MediaBytes | undefined>;
  /** Image, video or audio attached to a message the adapter has seen; undefined when unknown or too large. */
  fetchMessageMedia(messageId: string): Promise<MediaBytes | undefined>;
  /** A file attached to a message the adapter has seen, served only as a download. */
  fetchMessageFile(messageId: string): Promise<MediaBytes | undefined>;
}

const STICKER_ID = /^sticker-(\d{1,12})(-a)?$/;
const STICKER_PACK_ID = /^stickerpack-(\d{1,12})$/;
// "avatarfull-" is the same picture at original size (for the enlarged view).
const AVATAR_ID = /^avatar(full)?-([po])-([A-Za-z0-9_-]{8,200})$/;
const MESSAGE_ID = /^msg-(\d{1,24})$/;
const FILE_ID = /^file-(\d{1,24})$/;

/** Maps the hash LINE reports for a picture to the id the browser may request. */
export function avatarMediaId(host: AvatarHost, hash: string | undefined): string | undefined {
  if (!hash) return undefined;
  const id = `avatar-${host === "profile" ? "p" : "o"}-${hash.replace(/^\//, "")}`;
  return AVATAR_ID.test(id) ? id : undefined;
}

/** Media ids that the server is willing to resolve; anything else is rejected before any lookup. */
export function isMediaId(id: string): boolean {
  return STICKER_ID.test(id) || STICKER_PACK_ID.test(id) || AVATAR_ID.test(id) || MESSAGE_ID.test(id) || FILE_ID.test(id);
}

/**
 * Byte-budgeted LRU in front of the LINE adapter. Concurrent requests for the same
 * id share one upstream fetch; failures are never cached.
 */
export class MediaService {
  private cache = new Map<string, MediaBytes>();
  private inflight = new Map<string, Promise<MediaBytes | undefined>>();
  private uploads = new Map<string, { media: MediaBytes; expires: number; owner: UploadOwner }>();
  private size = 0;

  constructor(private readonly maxBytes: number, private readonly source: MediaSource) {}

  async get(id: string): Promise<MediaBytes | undefined> {
    if (!isMediaId(id)) return undefined;
    const hit = this.cache.get(id);
    if (hit) {
      // Re-insert to mark as most recently used.
      this.cache.delete(id);
      this.cache.set(id, hit);
      return hit;
    }
    let pending = this.inflight.get(id);
    if (!pending) {
      const load = this.load(id).then((media) => {
        // Forgotten (the message was taken back) while downloading: hand the bytes to whoever was
        // already waiting, but never keep them. A later request starts from the adapter, which refuses.
        if (media && this.inflight.get(id) === load) this.remember(id, media);
        return media;
      }).finally(() => { if (this.inflight.get(id) === load) this.inflight.delete(id); });
      pending = load;
      this.inflight.set(id, load);
    }
    return pending;
  }

  private load(id: string): Promise<MediaBytes | undefined> {
    const sticker = STICKER_ID.exec(id);
    if (sticker) return this.source.fetchSticker(sticker[1]!, sticker[2] !== undefined);
    const pack = STICKER_PACK_ID.exec(id);
    if (pack) return this.source.fetchStickerPack(pack[1]!);
    const avatar = AVATAR_ID.exec(id);
    if (avatar) return this.source.fetchAvatar(avatar[2] === "p" ? "profile" : "obs", avatar[3]!, avatar[1] !== undefined);
    const file = FILE_ID.exec(id);
    if (file) return this.source.fetchMessageFile(file[1]!);
    return this.source.fetchMessageMedia(MESSAGE_ID.exec(id)![1]!);
  }

  private remember(id: string, media: MediaBytes): void {
    if (media.bytes.length > this.maxBytes) return;
    this.cache.set(id, media);
    this.size += media.bytes.length;
    for (const [oldest, entry] of this.cache) {
      if (this.size <= this.maxBytes) break;
      this.cache.delete(oldest);
      this.size -= entry.bytes.length;
    }
  }

  /** Holds an upload until `message:send` from the same kind of connection (page or bot) references it. */
  putUpload(media: MediaBytes, now = Date.now(), owner: UploadOwner = "page"): string {
    this.pruneUploads(now);
    // Make room for one more: oldest first (Map iterates in insertion order). Videos are held whole,
    // so the count alone would not bound memory.
    let held = 0;
    for (const entry of this.uploads.values()) held += entry.media.bytes.length;
    for (const [oldest, entry] of this.uploads) {
      if (this.uploads.size < MAX_PENDING_UPLOADS && held + media.bytes.length <= MAX_PENDING_UPLOAD_BYTES) break;
      this.uploads.delete(oldest);
      held -= entry.media.bytes.length;
    }
    const id = `upload-${randomBytes(16).toString("hex")}`;
    this.uploads.set(id, { media, expires: now + UPLOAD_TTL_MS, owner });
    return id;
  }

  /** A page cannot send a bot's upload and a bot cannot send a page's, even with a leaked id. */
  getUpload(id: string, now = Date.now(), owner: UploadOwner = "page"): MediaBytes | undefined {
    this.pruneUploads(now);
    const entry = this.uploads.get(id);
    return entry?.owner === owner ? entry.media : undefined;
  }

  dropUpload(id: string): void {
    this.uploads.delete(id);
  }

  private pruneUploads(now: number): void {
    for (const [id, entry] of this.uploads) if (entry.expires <= now) this.uploads.delete(id);
  }

  /** Drops one cached item, finished or still downloading (a message taken back must not stay downloadable). */
  forget(id: string): void {
    this.inflight.delete(id);
    const entry = this.cache.get(id);
    if (!entry) return;
    this.cache.delete(id);
    this.size -= entry.bytes.length;
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
    this.uploads.clear();
    this.size = 0;
  }
}

const UPLOAD_ID = /^upload-[a-f0-9]{32}$/;
const UPLOAD_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_UPLOADS = 8;
const MAX_PENDING_UPLOAD_BYTES = 256 * 1024 * 1024;

export function isUploadId(id: string): boolean {
  return UPLOAD_ID.test(id);
}

/** Trusts file contents, not the client's Content-Type: only formats LINE displays are accepted. */
export function sniffImage(bytes: Buffer): "image/png" | "image/jpeg" | "image/gif" | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString("latin1") === "GIF87a" || bytes.subarray(0, 6).toString("latin1") === "GIF89a")) return "image/gif";
  return undefined;
}

/** MP4 brands that are video (not HEIC/AVIF pictures, M4A audio or 3GP); "qt  " is QuickTime (.mov). */
const VIDEO_BRANDS = new Set(["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "mp41", "mp42", "avc1", "M4V ", "M4VH", "M4VP", "MSNV", "dash", "qt  "]);

/** Videos LINE plays: MP4 and QuickTime, recognised by the `ftyp` box of the bytes, never by the file name or Content-Type. */
export function sniffVideo(bytes: Buffer): "video/mp4" | "video/quicktime" | undefined {
  if (bytes.length < 12 || bytes.toString("latin1", 4, 8) !== "ftyp") return undefined;
  const brand = bytes.toString("latin1", 8, 12);
  if (!VIDEO_BRANDS.has(brand)) return undefined;
  return brand === "qt  " ? "video/quicktime" : "video/mp4";
}

/** What an upload may contain: the images and videos above. */
export type UploadMime = "image/png" | "image/jpeg" | "image/gif" | "video/mp4" | "video/quicktime";

export function sniffUpload(bytes: Buffer): UploadMime | undefined {
  return sniffImage(bytes) ?? sniffVideo(bytes);
}

export type BotUploadMime = UploadMime | "audio/mp4" | "audio/mpeg" | "application/pdf" | "text/plain";

/**
 * What a bot upload may contain: the page's images and videos, plus M4A audio, MP3, PDF and UTF-8
 * text. Binary signatures are checked before text so a file is never classified by its name.
 */
export function sniffBotUpload(bytes: Buffer): BotUploadMime | undefined {
  const media = sniffUpload(bytes);
  if (media) return media;
  if (bytes.length >= 12 && bytes.readUInt32BE(4) === 0x66747970 /* ftyp */ && bytes.readUInt32BE(8) === 0x4d344120 /* M4A */) return "audio/mp4";
  if (isMp3(bytes)) return "audio/mpeg";
  // "%PDF-" followed by a version digit.
  if (bytes.length >= 6 && bytes.readUInt32BE(0) === 0x25504446 && bytes[4] === 0x2d && bytes[5]! >= 0x30 && bytes[5]! <= 0x39) return "application/pdf";
  return isPlainText(bytes) ? "text/plain" : undefined;
}

/** An ID3v2 tag, or an MPEG-1/2/2.5 Layer III frame header without reserved fields. */
function isMp3(bytes: Buffer): boolean {
  if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33 && bytes[3]! >= 2 && bytes[3]! <= 4 && bytes[4] !== 0xff) {
    return (bytes[6]! | bytes[7]! | bytes[8]! | bytes[9]!) < 0x80;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || (bytes[1]! & 0xe0) !== 0xe0) return false;
  const version = (bytes[1]! >> 3) & 0x03;
  const layer = (bytes[1]! >> 1) & 0x03;
  const bitrate = bytes[2]! >> 4;
  const sampleRate = (bytes[2]! >> 2) & 0x03;
  return version !== 0x01 && layer === 0x01 && bitrate !== 0 && bitrate !== 0x0f && sampleRate !== 0x03;
}

/** Non-empty, well-formed UTF-8 with no control characters other than tab, line feed, form feed and carriage return. */
function isPlainText(bytes: Buffer): boolean {
  if (bytes.length === 0) return false;
  for (let at = 0; at < bytes.length;) {
    const first = bytes[at]!;
    if (first < 0x80) {
      if ((first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0c && first !== 0x0d) || first === 0x7f) return false;
      at += 1;
      continue;
    }
    const length = first >= 0xc2 && first <= 0xdf ? 2 : first >= 0xe0 && first <= 0xef ? 3 : first >= 0xf0 && first <= 0xf4 ? 4 : 0;
    if (length === 0 || at + length > bytes.length) return false;
    const second = bytes[at + 1]!;
    // Exclude overlong forms, UTF-16 surrogates and code points above U+10FFFF.
    const low = first === 0xe0 ? 0xa0 : first === 0xf0 ? 0x90 : 0x80;
    const high = first === 0xed ? 0x9f : first === 0xf4 ? 0x8f : 0xbf;
    if (second < low || second > high) return false;
    for (let index = 2; index < length; index += 1) {
      const next = bytes[at + index]!;
      if (next < 0x80 || next > 0xbf) return false;
    }
    // C1 controls (U+0080–U+009F) are control characters too.
    if (first === 0xc2 && second <= 0x9f) return false;
    at += length;
  }
  return true;
}

/**
 * Length of an MP4/MOV in milliseconds, read from the `moov/mvhd` box. LINE shows this number as
 * the clip length and does not work it out itself. Undefined when the file does not say.
 */
export function mp4DurationMs(bytes: Buffer): number | undefined {
  const find = (start: number, end: number, wanted: string): { body: number; end: number } | undefined => {
    let at = start;
    while (at + 8 <= end) {
      let size = bytes.readUInt32BE(at);
      let header = 8;
      if (size === 1) {
        if (at + 16 > end) return undefined;
        const large = bytes.readBigUInt64BE(at + 8);
        if (large > BigInt(end - at)) return undefined;
        size = Number(large);
        header = 16;
      } else if (size === 0) size = end - at;
      if (size < header || at + size > end) return undefined;
      if (bytes.toString("latin1", at + 4, at + 8) === wanted) return { body: at + header, end: at + size };
      at += size;
    }
    return undefined;
  };
  const moov = find(0, bytes.length, "moov");
  const mvhd = moov && find(moov.body, moov.end, "mvhd");
  if (!mvhd) return undefined;
  const version = bytes[mvhd.body];
  let timescale: number;
  let duration: number;
  if (version === 0 && mvhd.end - mvhd.body >= 20) {
    timescale = bytes.readUInt32BE(mvhd.body + 12);
    duration = bytes.readUInt32BE(mvhd.body + 16);
  } else if (version === 1 && mvhd.end - mvhd.body >= 32) {
    timescale = bytes.readUInt32BE(mvhd.body + 20);
    duration = Number(bytes.readBigUInt64BE(mvhd.body + 24));
  } else return undefined;
  if (timescale === 0) return undefined;
  const ms = Math.round((duration * 1000) / timescale);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
}

/**
 * Received media is shown inline, so the type is decided from the bytes (never from LINE or the
 * browser) and limited to formats that cannot run script: no SVG, no HTML.
 */
export function sniffMedia(bytes: Buffer): string | undefined {
  const image = sniffImage(bytes);
  if (image) return image;
  if (bytes.length >= 12 && bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 12 && bytes.toString("latin1", 4, 8) === "ftyp") {
    const brand = bytes.toString("latin1", 8, 12);
    return brand === "M4A " || brand === "M4B " ? "audio/mp4" : "video/mp4";
  }
  if (bytes.length >= 3 && bytes.toString("latin1", 0, 3) === "ID3") return "audio/mpeg";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return "audio/aac";
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return "audio/mpeg";
  return undefined;
}

// Adapted from dinhkarate/9router PR #5548, commit 03753fde62338efacf83deb9c8ecd18f651a110a (MIT).
import { isValidApiKey } from "../services/auth.js";
import { extractClientApiKey, getKeyAccessContext } from "../services/keyAccess.js";
import { handleImageGeneration } from "./imageGeneration.js";
import { errorResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";

export const IMAGE_EDIT_LIMITS = Object.freeze({
  images: 4,
  imageBytes: 4 * 1024 * 1024,
  requestBytes: 24 * 1024 * 1024,
  inFlight: 2,
  readTimeoutMs: 30_000,
});
const IMAGE_FIELDS = new Set(["image", "image[]", "images", "images[]"]);
const NUMBER_FIELDS = new Set(["n", "output_compression"]);
const OPTION_FIELDS = new Set(["model", "prompt", "n", "size", "quality", "response_format", "background", "output_format", "output_compression", "input_fidelity", "user", "moderation"]);
let inFlight = 0;
class ImageEditError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const badRequest = (message) => new ImageEditError(HTTP_STATUS.BAD_REQUEST, message);
const tooLarge = () => new ImageEditError(413, "Image edit exceeds upload limits (4 images, 4 MiB/image, 24 MiB/request)");

// Count actual stream bytes: Content-Length is only an early rejection hint.
// Parsing sees only the bounded buffer, including when the sender uses chunked encoding.
async function readBounded(request) {
  const length = request.headers.get("content-length");
  if (length !== null) {
    if (!/^\d+$/.test(length) || !Number.isSafeInteger(Number(length))) throw badRequest("Invalid Content-Length");
    if (Number(length) > IMAGE_EDIT_LIMITS.requestBytes) throw tooLarge();
  }
  if (!request.body) throw badRequest("Missing request body");
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      // A tee branch cancellation need not settle until the other branch stops.
      reject(new ImageEditError(408, "Image upload timed out"));
      void reader.cancel().catch(() => {});
    }, IMAGE_EDIT_LIMITS.readTimeoutMs);
    timer.unref?.();
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), timeout]);
      if (done) break;
      size += value.byteLength;
      if (size > IMAGE_EDIT_LIMITS.requestBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    if (error instanceof ImageEditError) throw error;
    throw badRequest("Unable to read image upload");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}

// Inspect raster signatures and minimum structural markers, never filenames or claimed MIME.
// This does not decode pixels; downstream providers remain responsible for full image decoding.
function sniffImageMime(bytes) {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 45 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) {
    let pos = 8;
    let first = true;
    let hasData = false;
    while (pos + 12 <= b.length) {
      const size = b.readUInt32BE(pos);
      const kind = b.toString("ascii", pos + 4, pos + 8);
      if (size > b.length - pos - 12) return null;
      if (first && (kind !== "IHDR" || size !== 13 || !b.readUInt32BE(pos+8) || !b.readUInt32BE(pos+12) || b.readUInt32BE(pos+8)>8192 || b.readUInt32BE(pos+12)>8192)) return null;
      first = false;
      if (kind === "IDAT") hasData = true;
      pos += size + 12;
      if (kind === "IEND") return size === 0 && hasData && pos === b.length ? "image/png" : null;
    }
    return null;
  }
  if (b.length >= 12 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && b[b.length-2] === 0xff && b[b.length-1] === 0xd9) return "image/jpeg";
  if (b.length >= 14 && /^(GIF87a|GIF89a)$/.test(b.toString("ascii", 0, 6)) && b.readUInt16LE(6)>0 && b.readUInt16LE(8)>0 && b.readUInt16LE(6)<=8192 && b.readUInt16LE(8)<=8192 && b[b.length-1]===0x3b) return "image/gif";
  if (b.length >= 20 && b.toString("ascii",0,4)==="RIFF" && b.toString("ascii",8,12)==="WEBP" && b.readUInt32LE(4)+8===b.length && /^(VP8 |VP8L|VP8X)$/.test(b.toString("ascii",12,16))) return "image/webp";
  return null;
}
function bytesToDataUrl(bytes) {
  if (bytes.byteLength > IMAGE_EDIT_LIMITS.imageBytes) throw tooLarge();
  const mime = sniffImageMime(bytes);
  if (!mime) throw badRequest("Unsupported or truncated image: use PNG, JPEG, WEBP or GIF");
  return 'data:' + mime + ';base64,' + Buffer.from(bytes).toString("base64");
}
function option(key, value) {
  if (!OPTION_FIELDS.has(key)) throw badRequest("Unsupported image edit field");
  if (NUMBER_FIELDS.has(key)) {
    if (!["string", "number"].includes(typeof value) || String(value).trim() === "") throw badRequest("Invalid numeric image option");
    const number = Number(value);
    if (!Number.isInteger(number) || (key === "n" ? number < 1 || number > 4 : number < 0 || number > 100)) throw badRequest("Invalid numeric image option");
    return number;
  }
  if (typeof value !== "string" || value.length > (key === "prompt" ? 16384 : 1024)) throw badRequest("Invalid image edit option");
  return value;
}
async function parseMultipart(request, raw) {
  let form;
  try { form = await new Response(raw, { headers: { "content-type": request.headers.get("content-type") } }).formData(); }
  catch { throw badRequest("Invalid multipart body"); }
  if (form.has("mask") || form.has("file_id")) throw badRequest("mask and file_id are not supported");
  const fields = Object.create(null);
  const files = [];
  for (const [key, value] of form.entries()) {
    if (IMAGE_FIELDS.has(key)) {
      if (typeof value === "string") throw badRequest("Image fields must be file uploads");
      if (files.length >= IMAGE_EDIT_LIMITS.images) throw badRequest("At most 4 images are allowed");
      files.push(value);
      if (value.size > IMAGE_EDIT_LIMITS.imageBytes) throw tooLarge();
    } else {
      if (typeof value !== "string" || Object.hasOwn(fields,key)) throw badRequest("Invalid or duplicate image edit field");
      fields[key] = option(key,value);
    }
  }
  const images = [];
  // Sequential conversion avoids concurrent per-file ArrayBuffer/base64 allocations.
  for (const file of files) images.push(bytesToDataUrl(new Uint8Array(await file.arrayBuffer())));
  return { fields, images };
}
function jsonImageRef(ref) {
  if (ref && typeof ref === "object" && Object.hasOwn(ref,"file_id")) throw badRequest("file_id references are not supported");
  const value = typeof ref === "string" ? ref : ref?.image_url?.url ?? ref?.image_url;
  if (typeof value !== "string") throw badRequest("Each image must be a data URL, HTTP(S) URL or { image_url }");
  if (value.startsWith("data:")) {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]*={0,2})$/.exec(value);
    if (!match || !match[2] || match[2].length > Math.ceil(IMAGE_EDIT_LIMITS.imageBytes/3)*4) throw (value.length > Math.ceil(IMAGE_EDIT_LIMITS.imageBytes/3)*4+40 ? tooLarge() : badRequest("Invalid image data URL"));
    const bytes = Buffer.from(match[2],"base64");
    if (bytes.toString("base64") !== match[2]) throw badRequest("Invalid base64 image");
    const normalized = bytesToDataUrl(bytes);
    if (!normalized.startsWith('data:'+match[1]+';')) throw badRequest("Image MIME does not match image bytes");
    return normalized;
  }
  if (value.length > 4096) throw badRequest("Image URL is too long");
  let url;
  try { url = new URL(value); } catch { throw badRequest("Invalid image reference"); }
  if (!["http:","https:"].includes(url.protocol) || url.username || url.password) throw badRequest("Only HTTP(S) image URLs without embedded credentials are supported");
  // No fetch here: pass references through the SAME existing generation adapters.
  return url.href;
}
function parseJson(raw) {
  let body;
  try { body = JSON.parse(new TextDecoder("utf-8",{ fatal: true }).decode(raw)); } catch { throw badRequest("Invalid JSON body"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("JSON body must be an object");
  if (Object.hasOwn(body,"mask") || Object.hasOwn(body,"file_id")) throw badRequest("mask and file_id are not supported");
  const fields = Object.create(null);
  for (const [key,value] of Object.entries(body)) if (key!=="image" && key!=="images") fields[key]=option(key,value);
  const refs = [];
  for (const key of ["images","image"]) {
    if (!Object.hasOwn(body,key)) continue;
    const value=body[key];
    if (Array.isArray(value)) {
      if (value.length > IMAGE_EDIT_LIMITS.images) throw badRequest("At most 4 images are allowed");
      for (const ref of value) refs.push(ref);
    } else refs.push(value);
    if (refs.length>IMAGE_EDIT_LIMITS.images) throw badRequest("At most 4 images are allowed");
  }
  return { fields, images: refs.map(jsonImageRef) };
}

export async function handleImageEdit(request) {
  // New upload endpoint always requires an existing active inference key, including loopback.
  // Model/combo permissions, quota, account selection and usage are still enforced by generations.
  const apiKey = extractClientApiKey(request);
  if (!apiKey) return errorResponse(HTTP_STATUS.UNAUTHORIZED,"Missing API key");
  if (!(await isValidApiKey(apiKey))) return errorResponse(HTTP_STATUS.UNAUTHORIZED,"Invalid API key");
  const access = await getKeyAccessContext(request);
  if (access?.denied) return access.denied;
  if (inFlight >= IMAGE_EDIT_LIMITS.inFlight) return errorResponse(429,"Too many image edit uploads; retry later");
  inFlight++;
  try {
    const type=(request.headers.get("content-type")||"").toLowerCase();
    if (!type.startsWith("multipart/form-data;") && !/^application\/json(?:;|$)/.test(type)) throw new ImageEditError(415,"Use multipart/form-data or application/json");
    if (request.headers.get("content-encoding") && request.headers.get("content-encoding") !== "identity") throw new ImageEditError(415,"Compressed uploads are not supported");
    const raw=await readBounded(request);
    const parsed=type.startsWith("multipart/form-data;") ? await parseMultipart(request,raw) : parseJson(raw);
    if (!parsed.images.length) throw badRequest("Missing required field: image");
    if (!parsed.fields.model?.trim()) throw badRequest("Missing model");
    if (!parsed.fields.prompt?.trim()) throw badRequest("Missing required field: prompt");
    const headers=new Headers(request.headers);
    headers.set("content-type","application/json");
    headers.set("authorization",'Bearer '+apiKey);
    headers.delete("content-length");headers.delete("content-encoding");
    const url=new URL(request.url);url.pathname="/v1/images/edits";url.searchParams.delete("key");
    const references=parsed.images.length===1 ? { image:parsed.images[0] } : { images:parsed.images };
    return await handleImageGeneration(new Request(url,{ method:"POST",headers,body:JSON.stringify({...parsed.fields,...references}) }));
  } catch (error) {
    if (error instanceof ImageEditError) return errorResponse(error.status,error.message);
    throw error;
  } finally { inFlight--; }
}

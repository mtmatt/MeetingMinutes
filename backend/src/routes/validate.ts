import type { Context } from "hono";
import type { z } from "zod";
import { httpError } from "../lib/util";

/** The largest JSON a signed-in person sends at once: an edited summary (500,000 characters) fits several times over. */
export const JSON_LIMIT_BYTES = 4 * 1024 * 1024;
/** Requests with one long text (a prompt or template of 20,000 characters, the terms of 50,000). */
export const TEXT_JSON_LIMIT_BYTES = 1024 * 1024;
/**
 * The default: a few short fields. Anything larger must ask for it (above).
 * A large body is costly before it is even looked at: buffering and parsing it,
 * and validating every element of an array before its length is checked.
 */
export const SMALL_JSON_LIMIT_BYTES = 64 * 1024;

/** The request body as bytes, refusing (413) as soon as it is known to be longer than `maxBytes`, or (408) if `timeoutMs` elapses. */
export async function readBytes(c: Context, maxBytes: number, timeoutMs?: number): Promise<Uint8Array> {
  const tooLarge = () => httpError(413, "The request is too large.", "too_large");
  const declared = Number(c.req.header("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) tooLarge();
  const stream = c.req.raw.body;
  if (!stream) return new Uint8Array(0);
  // The length a client declares is its own claim (and absent with chunked encoding): count what arrives.
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : null;
  try {
    for (;;) {
      let readRes: Awaited<ReturnType<typeof reader.read>>;
      if (deadline !== null) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          await reader.cancel().catch(() => {});
          httpError(408, "Request body timed out.", "timeout");
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          readRes = await Promise.race([
            reader.read(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("BODY_TIMEOUT")), remaining);
            }),
          ]);
        } catch (err) {
          if (err instanceof Error && err.message === "BODY_TIMEOUT") {
            await reader.cancel().catch(() => {});
            httpError(408, "Request body timed out.", "timeout");
          }
          throw err;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      } else {
        readRes = await reader.read();
      }
      const { done, value } = readRes;
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* already released */
    }
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** The request body as text, refusing (413) as soon as it is known to be longer than `maxBytes`, or (408) on timeout. */
export async function readText(c: Context, maxBytes: number, timeoutMs?: number): Promise<string> {
  return new TextDecoder().decode(await readBytes(c, maxBytes, timeoutMs));
}

/**
 * Parse and validate a JSON body, answering 422 with a readable message on
 * failure, and 413 when it is longer than `maxBytes`.
 */
export async function body<T extends z.ZodType>(c: Context, schema: T, maxBytes: number = SMALL_JSON_LIMIT_BYTES): Promise<z.infer<T>> {
  const text = await readText(c, maxBytes);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    httpError(400, "Request body must be JSON.", "bad_json");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    httpError(422, `${where}${issue?.message ?? "Invalid input."}`, "invalid_input");
  }
  return parsed.data;
}

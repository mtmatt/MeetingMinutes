import http from "node:http";
import https from "node:https";
import type { LookupAddress } from "node:dns";
import { resolveSafeAddresses, type SafeHostOptions } from "../services/summarySettings";

export interface SafeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/**
 * Outbound HTTP/HTTPS request pinned to DNS addresses validated once up front:
 * - Resolves DNS once and validates every IP (fail-closed) before opening a socket.
 * - Pins Node/Bun's `lookup` callback to those validated addresses (prevents DNS rebinding TOCTOU).
 * - Preserves Host header and TLS SNI/certificate verification for the original hostname.
 * - Never follows HTTP redirects.
 */
export async function safeFetch(url: string, init: SafeFetchInit = {}, opts: SafeHostOptions = {}): Promise<Response> {
  const addrs = await resolveSafeAddresses(url, opts);
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Refused: unsupported protocol ${parsed.protocol}`);
  }
  const signal = init.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
  }
  const lookupAddresses: LookupAddress[] = addrs.map((a) => ({ address: a.address, family: a.family }));
  const transport = parsed.protocol === "https:" ? https : http;
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  const payload = typeof init.body === "string" ? Buffer.from(init.body, "utf8") : init.body ? Buffer.from(init.body) : undefined;
  if (payload !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
    headers["Content-Length"] = String(payload.byteLength);
  }

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    };

    const req = transport.request(
      parsed,
      {
        method: init.method ?? "GET",
        headers,
        lookup: (_hostname, lookupOpts, cb) => {
          if (typeof lookupOpts === "object" && lookupOpts && "all" in lookupOpts && lookupOpts.all) {
            (cb as (err: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void)(null, lookupAddresses);
          } else {
            const first = lookupAddresses[0]!;
            (cb as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(null, first.address, first.family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (REDIRECT_STATUS.has(status) || (status >= 300 && status < 400 && res.headers.location)) {
          res.destroy();
          req.destroy();
          fail(new Error(`Refused: unexpected redirect (HTTP ${status}).`));
          return;
        }
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else {
            resHeaders.set(k, v);
          }
        }
        const noBody = status === 204 || status === 205 || status === 304 || (init.method ?? "GET").toUpperCase() === "HEAD";
        const body = noBody
          ? null
          : new ReadableStream<Uint8Array>({
              start(controller) {
                const onStreamAbort = () => {
                  const err = signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
                  res.destroy(err);
                  try {
                    controller.error(err);
                  } catch {
                    /* already closed */
                  }
                };
                signal?.addEventListener("abort", onStreamAbort, { once: true });
                res.on("data", (chunk: Buffer | Uint8Array) => {
                  try {
                    controller.enqueue(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
                  } catch {
                    res.destroy();
                  }
                });
                res.on("end", () => {
                  signal?.removeEventListener("abort", onStreamAbort);
                  try {
                    controller.close();
                  } catch {
                    /* already closed */
                  }
                });
                res.on("error", (err) => {
                  signal?.removeEventListener("abort", onStreamAbort);
                  try {
                    controller.error(err);
                  } catch {
                    /* already closed */
                  }
                });
              },
              cancel() {
                res.destroy();
              },
            });
        if (noBody) res.resume();
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        resolve(new Response(body, { status, statusText: res.statusMessage ?? "", headers: resHeaders }));
      },
    );

    const onAbort = () => {
      const err = signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError");
      req.destroy(err);
      fail(err);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    req.on("error", fail);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

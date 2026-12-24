// How a request that may take longer than five minutes reaches its server.
//
// Node's `fetch` gives up on a server that sends nothing for five minutes — no response headers, or
// no next piece of the body — and says only "fetch failed" (its cause: UND_ERR_HEADERS_TIMEOUT). The
// limit is its own: `BENCH_TIMEOUT_MS` cannot raise it, and nothing in the public API can. Ollama
// sends its headers with the first token, so a model that reads a 130,000-token prompt for seven
// minutes was cut off at five and reported as an endpoint that went away. `patientFetch` sends the
// same request over node:http(s), which has no limit of its own, so the client's timer is the only
// clock. The client uses it when its timeout is longer than what `fetch` would allow, and `fetch`
// for everything else.

import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";

/** How long `fetch` waits for a server that says nothing, in milliseconds. */
export const FETCH_SILENCE_MS = 300_000;

/** What went wrong under a failed request, for its message: "fetch failed" alone names no reason. */
export function causeOf(err) {
  const cause = err?.cause;
  const why = cause?.code ?? cause?.errors?.[0]?.code ?? cause?.message ?? null;
  return why && !String(err?.message ?? "").includes(why) ? String(why) : null;
}

// The words `fetch` fails with, the reason under them: what reads an error (runner.js's
// `errorKindOf`, a saved row) reads the same one whichever way the request went. node:http's own are
// not fit to print anyway — a name with two addresses that both refuse gives an empty message.
const failed = (cause) => new TypeError("fetch failed", { cause });

// A connection of its own, closed after the reply: a request that lasts minutes gains nothing from a
// pooled socket, and one the server has meanwhile closed would fail it. It is closed from this end:
// the request does not ask the server to (`Connection: close`), because a server that refuses a large
// body before it has read it all would then hang up on the rest, and the write that fails hides the
// refusal it had sent. The proxy settings, where Node was told to read them from the environment, are
// the global agent's.
function ownAgent(lib) {
  const agent = new lib.Agent({ keepAlive: true, proxyEnv: lib.globalAgent.options?.proxyEnv });
  agent.keepSocketAlive = () => false; // what an agent asks when a reply has ended: false closes the socket
  return agent;
}

/**
 * A POST as `fetch` would send it, answered with a real `Response` whose body streams. Rejects with
 * the signal's own reason when it is aborted, before the response or in the middle of its body, and
 * otherwise as `fetch` does: "fetch failed" when no reply came, "terminated" when one broke off,
 * with what node:http said as the cause. Two differences are meant: a redirect is not followed (it
 * comes back as the 3xx it is, which the client reports with its status), and the reply is asked
 * for uncompressed, since nothing here would unpack it.
 */
export function patientFetch(url, { method = "POST", headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const target = new URL(url);
    const lib = target.protocol === "https:" ? https : http;
    const payload = body === undefined || body === null ? null : Buffer.from(body);
    let reply = null;
    const onAbort = () => { (reply ?? request).destroy(signal.reason); reject(signal.reason); };
    const done = () => signal?.removeEventListener("abort", onAbort);
    const refuse = (why) => { done(); reject(signal?.aborted ? signal.reason : failed(why)); };

    const request = lib.request(target, {
      method,
      agent: ownAgent(lib),
      headers: { "User-Agent": "node", "Accept-Encoding": "identity", ...headers, ...(payload ? { "Content-Length": payload.length } : {}) },
    }, (message) => {
      reply = message;
      message.once("close", done);
      // The whole reply, and the request still not sent: the server refused it early and may never
      // read the rest, which would leave the connection, and the process, waiting for it.
      message.once("end", () => { if (!request.writableFinished) request.destroy(); });
      try { resolve(responseFrom(message, signal)); } catch (err) { message.destroy(); refuse(err); } // a status outside 200–599
    });
    // A server that wants another protocol has not answered this one.
    request.once("upgrade", (message, socket) => { socket.destroy(); refuse(new Error(`HTTP ${message.statusCode}: the server switched protocols`)); });
    request.on("error", refuse);
    // A silent connection can be dropped on the way by a router that thinks it idle.
    request.setSocketKeepAlive(true, 60_000);
    signal?.addEventListener("abort", onAbort, { once: true });
    request.end(payload ?? undefined);
  });
}

// The node:http message as the Response `fetch` would have made of it.
function responseFrom(message, signal) {
  const headers = Object.entries(message.headers).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]));
  const init = { status: message.statusCode, statusText: message.statusMessage, headers };
  if ([204, 205, 304].includes(message.statusCode)) { const res = new Response(null, init); message.resume(); return res; }
  let source = null;
  const res = new Response(new ReadableStream({
    async pull(controller) {
      try {
        const { value, done } = await source.read();
        if (done) controller.close(); else controller.enqueue(value);
      } catch (err) {
        controller.error(signal?.aborted ? signal.reason : new TypeError("terminated", { cause: err }));
      }
    },
    cancel(reason) { return source.cancel(reason); },
  }, { highWaterMark: 0 }), init);
  source = Readable.toWeb(message).getReader(); // only once the Response stands: it refuses some statuses
  return res;
}

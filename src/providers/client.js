// OpenAI-compatible chat completion client.
//
//   chat(messages, tools)                     — one round trip.
//   runWithTools(prompt, tools, system, opts) — the full loop: the model requests tools, we
//                                               execute their real `impl`s, feed the results
//                                               back, and repeat until it answers in prose.
//
// The distinction is the whole benchmark: harness mode only means anything if the tools
// actually run. What gets scored is the model's FINAL message, written after it has seen real
// tool output — never the arguments it passed in (those are the model's guess, not the answer).

import { parseJSONLoose } from "../json.js";
import { addUsage } from "../usage.js";
import { refusalIn } from "../failures.js";
import { causeOf, FETCH_SILENCE_MS, patientFetch } from "./transport.js";

// How long a timeout was, for its message: whole seconds, or milliseconds under one.
const span = (ms) => (ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`);

// How much of an unfinished reply's end is kept: enough to see what it was doing.
const CUT_OFF_TAIL = 600;

// How long a server may take to close a stream it has ended with [DONE]. The reply is whole by then;
// waiting for the close only gives the connection back for the next request.
const DONE_GRACE_MS = 1_000;

const errorText = (e) => String((e && typeof e === "object" ? e.error?.message ?? e.message ?? (typeof e.error === "string" ? e.error : null) ?? JSON.stringify(e) : e) ?? "").slice(0, 300);

/**
 * A provider's error as this client words it: "the provider reported an error mid-stream: <its text>",
 * or — where the error object says that it is the request that was turned down, and not the route that
 * failed (`refusalIn` in failures.js) — "the provider refused the prompt mid-stream (invalid_prompt): …"
 * and "the provider refused the request mid-stream (context_length_exceeded): …". The words are what a
 * row keeps, and what its error kind is read from.
 */
function describeProviderError(chunk, { midStream = false } = {}) {
  const e = chunk && typeof chunk === "object" && chunk.error && typeof chunk.error === "object" ? chunk.error : chunk;
  const refused = refusalIn(e), when = midStream ? " mid-stream" : "", said = errorText(chunk) || "error";
  return refused ? `the provider refused the ${refused === "flagged" ? "prompt" : "request"}${when}${e.code || e.type ? ` (${e.code || e.type})` : ""}: ${said}` : `the provider reported an error${when}: ${said}`;
}

/**
 * How far a reply had got when it was cut off: ms to its first token and to its first answer token
 * (null: nothing had come), the characters of reasoning and of answer so far, and the last of them.
 */
const newCutOff = () => ({ ttftMs: null, ttfaMs: null, reasoningChars: 0, answerChars: 0, tail: "" });

export class Client {
    /** @param {object} opts - Client configuration options */
    constructor(opts) {
        this.name = opts.name;
        this.model = opts.model;
        this.apiKey = opts.apiKey;
        this.url = opts.url;
        this.provider = opts.provider ?? "";
        this.timeoutMs = opts.timeoutMs ?? 120_000;
        this.modelParams = opts.modelParams ?? {};
        // `fetch` drops a server that says nothing for five minutes, whatever this client's timeout
        // is; a client allowed longer sends the same request through node:http (transport.js).
        this.fetchImpl = opts.fetchImpl ?? (this.timeoutMs > FETCH_SILENCE_MS ? patientFetch : fetch);
        // Streaming is the default: it is the only way to measure time-to-first-token, and every
        // OpenAI-compatible provider here speaks the same chunk format. `streamUsage` asks for the
        // trailing usage chunk (stream_options.include_usage); set it false for a provider that rejects it.
        this.stream = opts.stream ?? true;
        this.streamUsage = opts.streamUsage ?? true;

        const auth = opts.headers?.["Authorization"] ?? `Bearer ${opts.apiKey}`;
        this.headers = { "Content-Type": "application/json", "Accept": "application/json", Authorization: auth, ...(opts.headers ?? {}) };
    }

    /** Normalize user-friendly tool definitions to OpenAI-compatible format */
    normalizeTools(tools) {
        if (!tools || tools.length === 0) return [];
        return tools.map((t) => ({
            type: "function",
            function: { name: t.name, description: t.description ?? "", parameters: t.parameters }
        }));
    }

    /** Parse a single tool-call's arguments into an object */
    parseToolArgs(call) {
        return this.readToolArgs(call).arguments;
    }

    /**
     * A tool call's arguments as { arguments } — plus `rawArguments` (the text, capped) when it was
     * not a JSON object: a call cut off at the token limit, say. Such a call still reads as {} so
     * every consumer keeps its shape, but the loop does not run it: executing a tool with arguments
     * the model never finished would put a result on the row that no call asked for. An empty
     * string or null is a call with no arguments (some routes send that for a parameterless tool).
     */
    readToolArgs(call) {
        const args = call.function?.arguments ?? call.arguments ?? "{}";
        if (args && typeof args === "object" && !Array.isArray(args)) return { arguments: args };
        const text = typeof args === "string" ? args : JSON.stringify(args);
        if (!text.trim()) return { arguments: {} };
        let parsed;
        try { parsed = JSON.parse(text); } catch { return { arguments: {}, rawArguments: text.slice(0, 2000) }; }
        if (parsed === null) return { arguments: {} };
        return typeof parsed === "object" && !Array.isArray(parsed) ? { arguments: parsed } : { arguments: {}, rawArguments: text.slice(0, 2000) };
    }

    /** A whole (non-streamed) completion body in the shape chat() returns. */
    readCompletion(parsed) {
        const choice = parsed?.choices?.[0];
        if (!choice) throw new Error(`no choice returned from ${this.name}`);

        const toolCalls = [];
        if (Array.isArray(choice.message?.tool_calls)) {
            for (const tc of choice.message.tool_calls) {
                toolCalls.push({
                    id: tc.id ?? `call_${toolCalls.length}`,
                    name: tc.function?.name,
                    ...this.readToolArgs(tc),
                });
            }
        }

        return {
            text: choice.message?.content ?? "",
            toolCalls,
            finishReason: choice.finish_reason ?? "stop",
            usage: parsed.usage ?? null,
            ttftMs: null,
            ttfaMs: null,
            // How much thinking came back (a reasoning model's separate channel), in characters.
            reasoningChars: String(choice.message?.reasoning ?? choice.message?.reasoning_content ?? "").length,
        };
    }

    /**
     * Send a chat completion with optional tools. One round trip; no tool execution.
     * Returns { text, toolCalls, finishReason, usage, ttftMs, ttfaMs } — the two timings are
     * time to the first token of any kind (reasoning included) and to the first *answer* token
     * (content or a tool call); both null when the request was not streamed.
     *
     * A request that ran out of time, or whose stream broke off after its first token, throws with
     * `cutOff` on the error: how far the reply had got (see newCutOff). It is what tells a server
     * still reading the prompt from a model that would not stop writing, which one word, "timeout",
     * does not.
     */
    async chat(messages, tools, { signal, extraParams } = {}) {
        const normalizedTools = tools && tools.length ? this.normalizeTools(tools) : undefined;

        // `extraParams` are per-call additions a variant sends (the effort knob's translation);
        // they sit after the client's own params so the variant wins.
        const body = {
            model: this.model,
            messages,
            ...(normalizedTools ? { tools: normalizedTools } : {}),
            ...(this.stream ? { stream: true, ...(this.streamUsage ? { stream_options: { include_usage: true } } : {}) } : {}),
            ...(this.modelParams ?? {}),
            ...(extraParams ?? {}),
        };
        const t0 = performance.now();
        const cutOff = newCutOff();
        let late = false;

        const controller = new AbortController();
        // The client names itself here as it does in a failed connect: a task's own tool can time out
        // against the webserver, and the row has to say whose clock ran out.
        const timer = setTimeout(() => { late = true; controller.abort(new Error(`${this.name}: request timed out after ${span(this.timeoutMs)}`)); }, this.timeoutMs);
        const onAbort = () => controller.abort(signal?.reason ?? new Error("cancelled"));
        if (signal) {
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
        }

        try {
            let res;
            try {
                res = await this.fetchImpl(this.url, {
                    method: "POST",
                    headers: this.headers,
                    body: JSON.stringify(body),
                    signal: controller.signal,
                });
            } catch (err) {
                // Timeouts and cancellations carry their own reason; a bare "fetch failed" does not
                // say which endpoint was unreachable, which is the first thing anyone needs to know.
                if (controller.signal.aborted) throw err;
                const cause = causeOf(err);
                throw new Error(`${this.name}: ${err?.message ?? err}${cause ? ` (${cause})` : ""} — is ${this.url} reachable?`);
            }
            if (!res.ok) {
                const text = await res.text();
                let detail = text;
                // The status says that a request was refused; that its prompt was flagged, only the error object does.
                try { const said = JSON.parse(text); detail = refusalIn(said.error) === "flagged" ? describeProviderError(said) : said.error?.message ?? text; } catch { /* keep raw */ }
                throw new Error(`HTTP ${res.status} from ${this.name}: ${detail}`);
            }

            if (this.stream) {
                try {
                    return await this.readStream(res, t0, cutOff);
                } catch (err) {
                    // A stream cut off mid-answer arrives as a bare "terminated", and one that ends
                    // without finishing or carries the provider's error is refused by readStream;
                    // like a failed connect, say whose stream it was. Timeouts and cancellations
                    // keep their reason.
                    if (controller.signal.aborted) throw err;
                    throw new Error(`${this.name}: ${err?.message ?? err} — the stream from ${this.url} ended early`);
                }
            }

            return this.readCompletion(JSON.parse(await res.text()));
        } catch (err) {
            // Only a streamed reply says how far it got, and a cancelled one was cut by the bench.
            if (err && typeof err === "object" && body.stream === true && (late || (cutOff.ttftMs !== null && !controller.signal.aborted))) err.cutOff = cutOff;
            throw err;
        } finally {
            clearTimeout(timer);
            if (signal) signal.removeEventListener?.("abort", onAbort);
        }
    }

    /**
     * Assemble a streamed chat completion: SSE lines of `data: {chunk}`, ending with `data: [DONE]`.
     * Text deltas are concatenated; tool-call deltas are merged by index (OpenAI splits a call's
     * arguments across chunks; Ollama sends them whole); the trailing usage chunk, when present,
     * carries the token counts. Timings come from the wall clock at each first delta.
     *
     * A stream that did not finish is not an answer, and throws: one that carries the provider's
     * error (a `data:` chunk with `error`, an `event: error`, llama.cpp's own `error:` field), one
     * that closes with neither a finish_reason nor [DONE], and a 200 whose body is an error rather
     * than a stream. Returned as text they were scored as the model's miss — a half-written JSON
     * answer, an empty one — on a row no fill would ever run again. A route that really ended its
     * streams with neither marker would fail every trial here, and the preflight's ping, which
     * comes through this same path, refuses it before a run starts. A server that ignored
     * `stream: true` and sent the whole completion as JSON is read as that completion.
     */
    async readStream(res, t0, cutOff = newCutOff()) {
        const decoder = new TextDecoder();
        const reader = res.body.getReader();
        let buffered = "";
        let text = "";
        let finishReason = null;
        let usage = null;
        let ttftMs = null;
        let ttfaMs = null;
        let reasoningChars = 0;
        let sawData = false;
        let sawDone = false;
        let streamError = null;
        let event = null;      // the SSE event name the next data line belongs to
        let body = "";         // the reply so far, kept only until it proves to be a stream
        const calls = [];      // in order of appearance
        const slotAt = new Map(); // the provider's index → the call filling there
        const mark = () => Math.round(performance.now() - t0);
        // The reply so far, kept where chat() can still read it when this function never returns.
        const wrote = (piece, { answer = false } = {}) => {
            cutOff.ttftMs ??= mark();
            if (answer) cutOff.ttfaMs ??= mark();
            cutOff[answer ? "answerChars" : "reasoningChars"] += piece.length;
            cutOff.tail = (cutOff.tail + piece).slice(-CUT_OFF_TAIL);
        };
        const handle = (line) => {
            if (line === "") { event = null; return; }
            if (line.startsWith("event:")) { event = line.slice(6).trim(); return; }
            if (line.startsWith("error:")) {
                let e = line.slice(6).trim();
                try { e = JSON.parse(e); } catch { /* keep the text */ }
                if (!sawDone) streamError ??= describeProviderError(e, { midStream: true });
                return;
            }
            const data = line.startsWith("data:") ? line.slice(5).trim() : null;
            if (data === null) return;
            sawData = true;
            if (data === "[DONE]") { sawDone = true; return; }
            if (data === "") return;
            let chunk;
            try { chunk = JSON.parse(data); } catch { return; }
            if (chunk && (chunk.error || chunk.object === "error" || chunk.type === "error" || event === "error")) {
                if (!sawDone) streamError ??= describeProviderError(chunk, { midStream: true });
                return;
            }
            if (chunk.usage) usage = chunk.usage;
            const choice = chunk.choices?.[0];
            if (!choice) return;
            const delta = choice.delta ?? {};
            if (delta.reasoning || delta.reasoning_content) {
                if (ttftMs === null) ttftMs = mark();
                const thought = String(delta.reasoning ?? delta.reasoning_content ?? "");
                reasoningChars += thought.length;
                wrote(thought);
            }
            if (typeof delta.content === "string" && delta.content.length) {
                if (ttftMs === null) ttftMs = mark();
                if (ttfaMs === null) ttfaMs = mark();
                text += delta.content;
                wrote(delta.content, { answer: true });
            }
            for (const tc of delta.tool_calls ?? []) {
                if (ttftMs === null) ttftMs = mark();
                if (ttfaMs === null) ttfaMs = mark();
                const args = tc.function?.arguments ?? "";
                wrote(typeof args === "string" ? args : JSON.stringify(args), { answer: true });
                const idx = typeof tc.index === "number" ? tc.index : null;
                let entry = idx === null ? null : slotAt.get(idx) ?? null;
                // A route that sends whole calls may give every one of them index 0: a second id
                // arriving with a name is another call, not more of the first.
                if (entry && tc.id && entry.id && tc.id !== entry.id && tc.function?.name) entry = null;
                if (!entry) {
                    entry = { id: null, name: "", argsText: "" };
                    calls.push(entry);
                    if (idx !== null) slotAt.set(idx, entry);
                }
                if (tc.id) entry.id = tc.id;
                if (tc.function?.name) entry.name += tc.function.name;
                if (typeof tc.function?.arguments === "string") entry.argsText += tc.function.arguments;
                else if (tc.function?.arguments && typeof tc.function.arguments === "object") entry.argsText += JSON.stringify(tc.function.arguments);
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
        };

        // After [DONE] only the close is left to come, and a server that keeps the connection open, goes
        // on sending or drops it takes nothing from a reply that is whole. One wait for all of it.
        let grace = null, graceTimer = null;
        const closing = () => {
            grace ??= new Promise((resolve) => { graceTimer = setTimeout(resolve, DONE_GRACE_MS, { done: true }); });
            return Promise.race([reader.read().catch(() => ({ done: true })), grace]);
        };
        try {
            for (;;) {
                const { value, done } = await (sawDone ? closing() : reader.read());
                if (done) break;
                const piece = decoder.decode(value, { stream: true });
                if (!sawData) body += piece;
                buffered += piece;
                let nl;
                while ((nl = buffered.indexOf("\n")) !== -1) {
                    handle(buffered.slice(0, nl).trim());
                    buffered = buffered.slice(nl + 1);
                }
            }
            if (buffered.trim()) handle(buffered.trim());
        } finally {
            clearTimeout(graceTimer);
            // Nothing more is read, whichever way this ended: a chunk that could not be handled would
            // otherwise leave the server sending, and the process waiting for it.
            reader.cancel().catch(() => {});
        }

        if (streamError) throw new Error(streamError);
        if (!sawData) {
            // Not a stream at all: an error under a 200, a whole completion, or nothing.
            let parsed = null;
            try { parsed = JSON.parse(body); } catch { /* neither */ }
            if (parsed?.error) throw new Error(describeProviderError(parsed));
            if (parsed?.choices?.[0]) return this.readCompletion(parsed);
            throw new Error(body.trim() ? `no stream in the reply (it began ${JSON.stringify(body.trim().slice(0, 80))})` : "an empty reply");
        }
        if (finishReason === "error") throw new Error('finish_reason "error"');
        if (finishReason === null && !sawDone) throw new Error("no finish_reason and no [DONE]");

        const toolCalls = calls.map((c, i) => ({
            id: c.id ?? `call_${i}`,
            name: c.name,
            ...this.readToolArgs({ function: { arguments: c.argsText } }),
        }));
        return {
            text,
            toolCalls,
            finishReason: finishReason ?? (toolCalls.length ? "tool_calls" : "stop"),
            usage,
            ttftMs,
            ttfaMs,
            reasoningChars,
        };
    }

    /**
     * Run the model against real tools until it produces a final answer.
     *
     * Returns { text, structured, toolCalls, toolResults, rounds, finishReason, usage }.
     * `structured` is the final message parsed as JSON (tolerantly) — null if it wasn't JSON.
     */
    async runWithTools(initialPrompt, tools, systemMessage, { maxRounds = 4, signal, history = [] , extraParams } = {}) {
        let reasoningChars = 0;
        // `history` is the conversation so far (a scripted dialogue's earlier turns, tool calls and
        // results included); the loop continues it and hands it back grown as `messages`.
        const messages = [
            ...(systemMessage ? [{ role: "system", content: systemMessage }] : []),
            ...(Array.isArray(history) ? history : []),
            { role: "user", content: initialPrompt },
        ];
        const transcript = (finalText) => [...messages.filter((m) => m.role !== "system"), { role: "assistant", content: finalText ?? "" }];

        const allCalls = [];
        const allResults = [];
        let usage = null;
        let rounds = 0;
        let ttftMs = null;
        let ttfaMs = null;
        // One entry per model turn — what it said, which calls it made, and when — since the
        // messages array itself is not returned: the row's transcript of the loop.
        const turns = [];
        const t0 = performance.now();
        let retried = false;
        // A reply cut off in the loop says which request of it that was.
        const inRound = (round) => (err) => { if (err?.cutOff) err.cutOff.round = round; throw err; };

        while (rounds < maxRounds) {
            rounds += 1;
            const resp = await this.chat(messages, tools, { signal, extraParams }).catch(inRound(rounds));
            reasoningChars += resp.reasoningChars ?? 0;
            usage = addUsage(usage, resp.usage);
            if (rounds === 1) { ttftMs = resp.ttftMs ?? null; ttfaMs = resp.ttfaMs ?? null; }
            turns.push({ round: rounds, ms: Math.round(performance.now() - t0), text: resp.text ?? "", calls: resp.toolCalls.map((tc) => tc.id), finishReason: resp.finishReason ?? null, usage: resp.usage ?? null });

            // A reply that says it stopped for a tool call but carries none is a truncated or
            // malformed turn, not an answer (seen once from Haiku through the OpenAI-compatible
            // route): ask once more before taking it as final. The turn is marked as retried.
            if (!resp.toolCalls.length && resp.finishReason === "tool_calls" && !retried && (tools ?? []).length) {
                retried = true;
                turns[turns.length - 1].retried = true;
                messages.push({ role: "assistant", content: resp.text?.trim() ? resp.text : "(continuing)" });
                messages.push({ role: "user", content: "Your last message stopped for a tool call that never arrived. Make the call now, or give your final answer." });
                continue;
            }

            // No tool calls: this is the model's answer.
            if (!resp.toolCalls.length) {
                return {
                    text: resp.text ?? "",
                    structured: parseJSONLoose(resp.text),
                    toolCalls: allCalls,
                    toolResults: allResults,
                    rounds,
                    turns,
                    finishReason: resp.finishReason,
                    usage,
                    reasoningChars,
                    ttftMs,
                    ttfaMs,
                    messages: transcript(resp.text),
                };
            }

            allCalls.push(...resp.toolCalls);
            messages.push({
                role: "assistant",
                content: resp.text ?? "",
                tool_calls: resp.toolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) },
                })),
            });

            // Execute the real implementations — except for a call whose arguments never parsed.
            const results = await Promise.all(resp.toolCalls.map(async (tc) => {
                const fn = tools.find((t) => t.name === tc.name);
                if (!fn) return { id: tc.id, name: tc.name, ok: false, content: `unknown tool: ${tc.name}` };
                if (tc.rawArguments !== undefined) return { id: tc.id, name: tc.name, ok: false, arguments: {}, content: "tool error: the arguments were not valid JSON — send the call again with a complete JSON object" };
                try {
                    const out = await fn.impl(tc.arguments ?? {});
                    return {
                        id: tc.id,
                        name: tc.name,
                        ok: true,
                        arguments: tc.arguments ?? {},
                        content: typeof out === "string" ? out : JSON.stringify(out),
                    };
                } catch (err) {
                    return { id: tc.id, name: tc.name, ok: false, arguments: tc.arguments ?? {}, content: `tool error: ${err.message}` };
                }
            }));

            allResults.push(...results);
            for (const r of results) {
                messages.push({ role: "tool", tool_call_id: r.id, name: r.name, content: r.content });
            }
        }

        // Out of tool rounds. Ask once more *without* tools so the model has to commit to an
        // answer instead of looping — otherwise a chatty model scores as a non-answer.
        const finalResp = await this.chat(
            [...messages, { role: "user", content: "Now give your final answer. Do not call any more tools." }],
            undefined,
            { signal, extraParams },
        ).catch(inRound(rounds + 1));
        reasoningChars += finalResp.reasoningChars ?? 0;
        usage = addUsage(usage, finalResp.usage);
        turns.push({ round: rounds + 1, ms: Math.round(performance.now() - t0), text: finalResp.text ?? "", calls: [], finishReason: "max_rounds", usage: finalResp.usage ?? null, forced: true });

        return {
            text: finalResp.text ?? "",
            structured: parseJSONLoose(finalResp.text),
            toolCalls: allCalls,
            toolResults: allResults,
            rounds,
            turns,
            finishReason: "max_rounds",
            usage,
            reasoningChars,
            ttftMs,
            ttfaMs,
            messages: [...messages.filter((m) => m.role !== "system"), { role: "user", content: "Now give your final answer. Do not call any more tools." }, { role: "assistant", content: finalResp.text ?? "" }],
        };
    }
}

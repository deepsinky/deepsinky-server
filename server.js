// =====================================================================
//  VaeonAI server fix  (paste into your server file)
//  1) DELETE the old  callNvidia()  and  generateWithNvidia()  functions
//     and paste the "NVIDIA BLOCK" below in their place.
//  2) DELETE the old  app.post("/chat", ...)  route and paste the
//     "CHAT ROUTE" below in its place.
//  Everything else in your file stays exactly as it is.
// =====================================================================

// ---------------------- NVIDIA BLOCK ----------------------
const MAX_TOKENS = Number(process.env.MAX_TOKENS || 32768);       // was 8192 -> websites got cut
const NVIDIA_TOTAL_MS = Number(process.env.NVIDIA_TOTAL_MS || 280000); // max time for a whole reply
const NVIDIA_IDLE_MS = Number(process.env.NVIDIA_IDLE_MS || 60000);    // abort only if NO new text for 60s

// Streams from NVIDIA (tokens arrive continuously, so a long website is never "one slow request")
async function streamNvidia(chat, { think = false, maxTokens = MAX_TOKENS } = {}) {
  if (NVIDIA_KEY_LOOKS_FAKE) throw new Error("NVIDIA_API_KEY on Render is still the placeholder. Paste your real key (nvapi-...) from build.nvidia.com.");
  const ctrl = new AbortController();
  let idle;
  const bump = () => { clearTimeout(idle); idle = setTimeout(() => ctrl.abort(), NVIDIA_IDLE_MS); };
  const total = setTimeout(() => ctrl.abort(), NVIDIA_TOTAL_MS);
  bump();
  try {
    const body = {
      model: NVIDIA_MODEL,
      messages: chat,
      temperature: think ? 0.6 : 0.7,
      max_tokens: maxTokens,
      stream: true,
      chat_template_kwargs: { enable_thinking: !!think }   // thinking ON only for big/complex requests
    };
    const response = await fetch(`${NVIDIA_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "text/event-stream", Authorization: `Bearer ${NVIDIA_KEY}` },
      body: JSON.stringify(body),
      signal: ctrl.signal
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const e = new Error(data?.detail || data?.error?.message || data?.message || `NVIDIA request failed (${response.status})`);
      e.status = response.status;
      throw e;
    }
    let reply = "", reasoning = "", finish = "", buf = "";
    for await (const chunk of response.body) {
      bump();
      buf += chunk.toString("utf8");
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const d = line.slice(5).trim();
        if (!d || d === "[DONE]") continue;
        let j; try { j = JSON.parse(d); } catch { continue; }
        const ch = j?.choices?.[0] || {};
        const delta = ch.delta || {};
        if (delta.content) reply += delta.content;
        const r = delta.reasoning_content ?? delta.reasoning;
        if (r) reasoning += r;
        if (ch.finish_reason) finish = ch.finish_reason;
      }
    }
    // some templates put the thinking inside the text
    const m = reply.match(/^([\s\S]*?)<\/think>/i);
    if (m && !/<think>/i.test(m[1])) { reasoning += m[1]; reply = reply.slice(m[0].length); }
    else reply = reply.replace(/<think>([\s\S]*?)<\/think>/gi, (_, t) => { reasoning += t; return ""; });
    reply = reply.trim();
    if (finish === "length") console.warn("NVIDIA reply hit max_tokens (", maxTokens, ") - raise MAX_TOKENS");
    if (!reply) throw new Error("NVIDIA returned an empty response.");
    return { reply, reasoning: reasoning.trim(), finish };
  } catch (error) {
    if (error.name === "AbortError") throw new Error("NVIDIA stopped sending text (timeout).");
    throw error;
  } finally {
    clearTimeout(idle);
    clearTimeout(total);
  }
}

// if NVIDIA rejects a very large max_tokens (400/422), retry with smaller ones
async function generateWithNvidiaFull(chat, opts = {}) {
  const sizes = [...new Set([MAX_TOKENS, 16384, 8192])];
  let last;
  for (const maxTokens of sizes) {
    try { return await streamNvidia(chat, { ...opts, maxTokens }); }
    catch (error) {
      last = error;
      if (error.status !== 400 && error.status !== 422) throw error;
    }
  }
  throw last;
}

// kept for the other routes (image prompts, /v1/chat/completions): returns just the text
async function generateWithNvidia(chat) {
  return (await generateWithNvidiaFull(chat, { think: false })).reply;
}

// ---------------------- CHAT ROUTE ----------------------
app.post("/chat", async (req, res) => {
  // Long replies: send a tiny space every 15s so Render/Cloudflare never closes an "idle" connection.
  // (leading spaces are ignored by JSON parsing, so the app needs no change)
  let hb = null;
  const beat = () => {
    if (!res.headersSent) { res.status(200); res.setHeader("Content-Type", "application/json; charset=utf-8"); res.flushHeaders?.(); }
    res.write(" ");
  };
  const send = (obj, status = 200) => {
    clearInterval(hb);
    if (res.headersSent) return res.end(JSON.stringify(obj));
    return res.status(status).json(obj);
  };

  try {
    const message = req.body?.message;
    if (!message || typeof message !== "string") {
      return send({ reply: "Please enter a message.", error: "Please enter a message." }, 400);
    }
    console.log("USER:", message.slice(0, 200));

    const history = cleanHistory(req.body?.history);
    const extraSystem = typeof req.body?.system === "string" ? req.body.system.slice(0, 4000) : "";
    const useSearch = req.body?.web_search !== false;
    const heavy = req.body?.heavy === true;          // the app sets this for websites/apps/code or "Thinking deeper"

    hb = setInterval(beat, 15000);

    const searchContext = useSearch ? await getSearchContext(message.slice(0, 500)) : "";
    const systemText = buildSystemPrompt(searchContext) + (extraSystem ? `\n\n${extraSystem}` : "");
    const prompt = `${systemText}\n\n${messagesToPrompt([...history, { role: "user", content: message }])}\n\nA:\n`;
    const chat = [{ role: "system", content: systemText }, ...history, { role: "user", content: message }];

    let out = null;
    if (NVIDIA_KEY) {
      try { out = await generateWithNvidiaFull(chat, { think: heavy }); }
      catch (error) {
        console.error("NVIDIA failed:", error.message);
        if (heavy) throw error;     // never answer a website request with the weak free fallback (it cuts the code)
      }
    }
    if (!out) out = { reply: await generateWithVaeon(prompt, chat), reasoning: "" };

    console.log("AI:", out.reply.slice(0, 200));
    return send({ model: VAEON_MODEL, reply: out.reply, reasoning: out.reasoning || "", finish: out.finish || "" });
  } catch (error) {
    console.error("VAEON CHAT ERROR:", error);
    return send({ error: String(error.message || "VaeonAI server error.").slice(0, 200), reply: "" }, 500);
  }
});

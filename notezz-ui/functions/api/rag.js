// Notezz RAG API — POST /api/rag { "question": "...", "web": false }
// Runs behind functions/_middleware.js, so requests are already authenticated.
//
// Env vars (Cloudflare Pages secrets):
//   GEMINI_API_KEYS (or GEMINI_API_KEY)
//   Optional: TAVILY_API_KEY (for live web search when web=true)
//   Optional: GEMINI_MODEL (defaults to index.gen_model or gemini-3.5-flash-lite)

let cachedIndex = null;
let keyIdx = 0;

function pickKey(env) {
  const raw = env.GEMINI_API_KEYS || env.GEMINI_API_KEY || "";
  const keys = raw.split(",").map((k) => k.trim()).filter(Boolean);
  if (!keys.length) return "";
  return keys[(keyIdx++) % keys.length];
}

function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function normalize(vec) {
  let sq = 0;
  for (let i = 0; i < vec.length; i++) sq += vec[i] * vec[i];
  const n = Math.sqrt(sq) || 1;
  return vec.map((x) => x / n);
}

const STOP = new Set([
  "the", "and", "for", "that", "this", "with", "from", "are", "was", "were",
  "have", "has", "had", "not", "but", "what", "when", "where", "which", "who",
  "how", "can", "could", "would", "should", "about", "into", "some", "any",
  "you", "your", "our", "all", "more", "most", "out", "over", "just", "like",
]);

function queryTerms(q) {
  return [...new Set(
    q.toLowerCase().match(/[a-z0-9]{3,}/g) || []
  )].filter((t) => !STOP.has(t));
}

function keywordBoost(terms, chunk) {
  if (!terms.length) return 0;
  const title = (chunk.title || "").toLowerCase();
  const text = (chunk.text || "").toLowerCase();
  let hits = 0;
  for (const t of terms) {
    if (title.includes(t)) hits += 2;
    else if (text.includes(t)) hits += 1;
  }
  return Math.min(0.12, (hits / (terms.length * 2)) * 0.12);
}

function fixNotePath(path, title) {
  let p = String(path || "");
  // Quartz maps <folder>/<folder>.md -> /<folder>/
  p = p.replace(/^\/([^/#]+)\/\1(?=$|#)/i, "/$1/");
  if (!p.includes("#") && title) {
    const slug = String(title).toLowerCase().replace(/[^a-z0-9\s-]/g, "").trim().replace(/[\s-]+/g, "-");
    if (slug) p += `#${slug}`;
  }
  return p;
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function loadIndex(env, origin) {
  if (cachedIndex) return cachedIndex;
  const res = await env.ASSETS.fetch(new Request(`${origin}/static/rag_index.json`));
  if (!res.ok) throw new Error(`rag_index.json missing (${res.status})`);
  cachedIndex = await res.json();
  return cachedIndex;
}

async function tavilySearch(apiKey, query) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: 5,
      search_depth: "basic",
    }),
  });
  if (!res.ok) {
    const t = await res.text();
    throw new Error(`Web search failed (${res.status}): ${t.slice(0, 180)}`);
  }
  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: String(r.title || r.url || "Web result"),
    url: String(r.url || ""),
    content: String(r.content || "").slice(0, 600),
  })).filter((r) => r.url);
}

export async function onRequestPost(context) {
  const { request, env } = context;
  const apiKey = pickKey(env);
  if (!apiKey) {
    return json({ error: "GEMINI_API_KEY is not configured on Cloudflare Pages." }, 500);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }
  const question = String(body?.question || "").trim();
  const useWeb = Boolean(body?.web);
  const rawHistory = Array.isArray(body?.history) ? body.history : [];
  const history = rawHistory
    .slice(-10)
    .map((m) => ({
      role: m?.role === "assistant" ? "assistant" : "user",
      text: String(m?.text || "").trim().slice(0, 800),
    }))
    .filter((m) => m.text);
  if (!question) return json({ error: "Question is required." }, 400);
  if (question.length > 1000) return json({ error: "Question is too long." }, 400);

  if (useWeb && !env.TAVILY_API_KEY) {
    return json({
      error: "Web search is not configured yet. Run: npx wrangler pages secret put TAVILY_API_KEY --project-name notezz",
    }, 400);
  }

  const origin = new URL(request.url).origin;
  let index;
  try {
    index = await loadIndex(env, origin);
  } catch (err) {
    return json({ error: String(err.message || err) }, 500);
  }

  const embedModel = index.model || "gemini-embedding-001";
  const dim = index.dim || 768;
  const genModel = env.GEMINI_MODEL || index.gen_model || "gemini-3.5-flash-lite";

  // Rewrite follow-up questions into a standalone search query using Gemini
  // (avoids sending pronouns like "out of these..." straight to embeddings/Tavily).
  let searchQuery = question;
  if (history.length > 0) {
    try {
      const rwHist = history
        .slice(-6)
        .map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.text.slice(0, 600)}`)
        .join("\n");
      const rwPrompt =
        "Rewrite the user's latest message into ONE concise, standalone web/RAG search query (max 25 words).\n" +
        "Resolve pronouns like 'these', 'them', 'it', 'that' using the conversation history (include the actual titles/topics mentioned).\n" +
        "Return ONLY the search query text — no quotes, no explanation.\n\n" +
        `Conversation:\n${rwHist}\n\nLatest message: ${question}\n\nStandalone search query:`;
      const rwRes = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${genModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ contents: [{ parts: [{ text: rwPrompt }] }] }),
        }
      );
      if (rwRes.ok) {
        const rwData = await rwRes.json();
        const rwText = (rwData?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "")
          .trim()
          .replace(/^["']|["']$/g, "")
          .slice(0, 250);
        if (rwText) searchQuery = rwText;
      }
    } catch (_) {
      // Fallback safely to original question if rewrite fails
    }
  }

  // 1. Embed query + optional Tavily search in parallel
  const embedPromise = fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${embedModel}:embedContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        content: { parts: [{ text: searchQuery }] },
        taskType: "RETRIEVAL_QUERY",
        outputDimensionality: dim,
      }),
    }
  );
  const webPromise = useWeb
    ? tavilySearch(env.TAVILY_API_KEY, searchQuery)
    : Promise.resolve([]);

  let embedRes, webResults;
  try {
    [embedRes, webResults] = await Promise.all([embedPromise, webPromise]);
  } catch (err) {
    return json({ error: String(err.message || err) }, 502);
  }

  if (!embedRes.ok) {
    const t = await embedRes.text();
    return json({ error: `Embedding failed (${embedRes.status}): ${t.slice(0, 200)}` }, 502);
  }
  const embedData = await embedRes.json();
  const rawVec = embedData?.embedding?.values;
  if (!Array.isArray(rawVec)) return json({ error: "Invalid embedding response." }, 502);
  const qvec = normalize(rawVec);

  // 2. Hybrid search (cosine + keyword boost), top-8
  const terms = queryTerms(searchQuery);
  const topK = 8;
  const scored = index.chunks.map((c) => {
    const sem = cosine(qvec, c.vec);
    return { score: sem + keywordBoost(terms, c), sem, c };
  });
  scored.sort((a, b) => b.score - a.score);
  const hits = scored.slice(0, topK);

  // 3. Build prompt & call Gemini
  const noteCtx = hits
    .map((h, i) => `[${i + 1}] ${h.c.title} (${h.c.file})\n${h.c.text}`)
    .join("\n\n---\n\n");
  const histCtx = history.length
    ? "Conversation so far:\n" +
      history.map((m) => `${m.role === "assistant" ? "Assistant" : "User"}: ${m.text}`).join("\n") +
      "\n\n"
    : "";

  let prompt;
  if (useWeb && webResults.length) {
    const webCtx = webResults
      .map((w, i) => `[W${i + 1}] ${w.title} (${w.url})\n${w.content}`)
      .join("\n\n---\n\n");
    prompt =
      "You are a helpful assistant answering questions using the user's personal notes AND live web search results below.\n" +
      "Use the conversation history to resolve follow-up references (e.g. 'the 2nd one', 'that', 'compare them').\n" +
      "Prioritize the user's notes when relevant, and use web results to verify, enrich, or fill gaps (e.g. episode counts, genres, extra details).\n" +
      "Cite notes inline as [1], [2], etc. and web sources inline as [W1], [W2], etc. Keep it concise and specific.\n\n" +
      `${histCtx}Notes:\n${noteCtx}\n\nWeb Results:\n${webCtx}\n\nQuestion: ${question}\n\nAnswer:`;
  } else {
    prompt =
      "You are a helpful assistant answering questions using ONLY the user's personal notes below.\n" +
      "Use the conversation history to resolve follow-up references (e.g. 'the 2nd one', 'that', 'compare them').\n" +
      "Cite matching notes inline as [1], [2], etc. Keep it concise and specific. " +
      "If the notes don't cover the answer, say so clearly (and suggest turning on Web search).\n\n" +
      `${histCtx}Notes:\n${noteCtx}\n\nQuestion: ${question}\n\nAnswer:`;
  }

  const genRes = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${genModel}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
      }),
    }
  );
  if (!genRes.ok) {
    const t = await genRes.text();
    return json({ error: `Gemini generation failed (${genRes.status}): ${t.slice(0, 200)}` }, 502);
  }
  const genData = await genRes.json();
  const answer =
    genData?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("").trim() ||
    "No answer returned.";

  return json({
    answer,
    sources: hits.map((h) => ({
      title: h.c.title,
      collection: h.c.collection,
      file: h.c.file,
      path: fixNotePath(h.c.path, h.c.title),
      source: h.c.source || "",
      score: Math.round(h.sem * 1000) / 1000,
    })),
    webSources: webResults.map((w) => ({
      title: w.title,
      url: w.url,
    })),
  });
}

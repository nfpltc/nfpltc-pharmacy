import { NextRequest, NextResponse } from "next/server"
import { parseJson } from "@/lib/social/groq"
import { toVisionDataUrl } from "@/lib/social/image-fetch"
import { requireAdmin } from "@/lib/admin-guard"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"
export const maxDuration = 60

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions"
const GROQ_MODELS_URL = "https://api.groq.com/openai/v1/models"

// Multimodal models on Groq, tried in order. Groq retires model ids over time
// (llama-4-scout was decommissioned 2026-07-17), so we fall through to the next
// candidate on a model_not_found instead of breaking the feature.
// Set GROQ_VISION_MODEL to force a specific one.
const VISION_MODELS: string[] = Array.from(
  new Set([process.env.GROQ_VISION_MODEL, "qwen/qwen3.6-27b"].filter(Boolean) as string[])
)

// Ask Groq which models this account can actually use — turns a dead model id
// into an actionable message instead of a bare 404.
async function availableModels(key: string): Promise<string> {
  try {
    const r = await fetch(GROQ_MODELS_URL, { headers: { Authorization: `Bearer ${key}` } })
    if (!r.ok) return ""
    const d = await r.json()
    const ids = (d?.data || []).map((m: any) => String(m?.id || "")).filter(Boolean)
    return ids.join(", ")
  } catch { return "" }
}

function system(tone: string) {
  return `You are a senior social media strategist for North Falmouth Pharmacy, a Cape Cod community and long-term-care pharmacy. You are shown an IMAGE. Write THREE completely different, platform-native posts INSPIRED BY what is actually in the image. Reference what is visually present where it makes sense; if the image is a flyer or has text, take inspiration from its theme rather than transcribing it. Do NOT reformat one post into three, each must feel genuinely different in angle and voice. Tone: ${tone}.

Return ONLY strict JSON, no markdown and no code fences:
{"linkedin":"...","x":"...","instagram":"...","alt":"..."}

Platform rules:
- linkedin: max 3000 chars. A hook line under 120 chars, then 3 to 5 short paragraphs, then a question CTA, then 3 to 5 hashtags. Professional thought leadership.
- x: max 270 chars. ONE sharp thought, zero or one hashtag, no threads.
- instagram: max 2000 chars. A story opener, an insight, a question CTA, 2 to 3 emojis, then 8 to 12 hashtags on the LAST line. Personal and warm.
- alt: one short sentence describing the image for accessibility.

NEVER use markdown formatting (no ** or _), plain text only. No medical claims, no drug names, no prices, no dosages. Do not use em dashes.`
}

type VisionResult = { text: string } | { error: string; status: number; modelMissing?: boolean; retryAfter?: number }

const sleep = (ms: number) => new Promise(res => setTimeout(res, ms))

// Turn Groq's rate-limit headers into a sentence an admin can act on:
// which limit was hit and when it frees up, instead of a vague "AI is busy".
function rateLimitDetail(h: Headers, bodyText: string): { msg: string; retryAfter: number } {
  const retryAfter = Number(h.get("retry-after") || 0)
  const resetTokens = h.get("x-ratelimit-reset-tokens") || ""
  const resetReqs = h.get("x-ratelimit-reset-requests") || ""
  const remainingTokens = h.get("x-ratelimit-remaining-tokens")
  const remainingReqs = h.get("x-ratelimit-remaining-requests")
  // Groq's body usually names the exact limit (e.g. "tokens per minute (TPM)").
  const fromBody = (bodyText.match(/"message"\s*:\s*"([^"]+)"/) || [])[1] || ""
  const parts: string[] = []
  if (remainingTokens === "0" || /token/i.test(fromBody)) parts.push(`token limit${resetTokens ? ` (resets in ${resetTokens})` : ""}`)
  else if (remainingReqs === "0" || /request/i.test(fromBody)) parts.push(`request limit${resetReqs ? ` (resets in ${resetReqs})` : ""}`)
  const which = parts.length ? parts.join(", ") : "rate limit"
  const wait = retryAfter ? ` Try again in ${retryAfter}s.` : ""
  return { msg: `Groq ${which} reached on your plan.${wait}${fromBody ? ` ${fromBody}` : ""}`, retryAfter }
}

// One Groq vision call. Asks for JSON mode; if this model/date rejects
// response_format we retry the same call without it (still tolerant-parsed).
async function callVision(key: string, model: string, imageContent: string, tone: string, strict: boolean): Promise<VisionResult> {
  const body: any = {
    model,
    temperature: strict ? 0.35 : 0.6,
    max_tokens: 1800,
    response_format: { type: "json_object" },
    messages: [
      { role: "system", content: system(tone) + (strict ? "\n\nIMPORTANT: respond with the JSON object ONLY, no text before or after." : "") },
      {
        role: "user",
        content: [
          { type: "text", text: "Write the three posts based on this image. Output the JSON object only." },
          { type: "image_url", image_url: { url: imageContent } },
        ],
      },
    ],
  }

  const send = () => fetch(GROQ_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  })

  let r = await send()
  // Some model/date combos don't accept JSON mode alongside an image — drop it and retry.
  if (!r.ok && r.status === 400) {
    delete body.response_format
    r = await send()
  }
  if (!r.ok) {
    const detail = (await r.text().catch(() => "")).slice(0, 300)
    if (r.status === 429) {
      const { msg, retryAfter } = rateLimitDetail(r.headers, detail)
      return { error: msg, status: 429, retryAfter }
    }
    // Model retired or not enabled on this account — the caller tries the next candidate.
    const modelMissing = r.status === 404 || /model_not_found|does not exist/i.test(detail)
    return { error: `Vision AI error ${r.status}. ${detail}`, status: r.status, modelMissing }
  }
  const d = await r.json()
  return { text: String(d?.choices?.[0]?.message?.content || "") }
}

const isComplete = (p: any) => p && p.linkedin && p.x && p.instagram

// POST /api/admin/social/caption-from-image
// Body: { imageUrl, tone? } → { linkedin, x, instagram, alt }
// Looks at the image and writes three platform-native posts inspired by it.
export async function POST(req: NextRequest) {
  const denied = await requireAdmin(["social"])
  if (denied) return denied

  const key = process.env.GROQ_API_KEY
  if (!key) return NextResponse.json({ error: "AI is not configured (GROQ_API_KEY)." }, { status: 500 })

  const b = await req.json().catch(() => ({}))
  const rawUrl = String(b.imageUrl || "").trim()
  const tone = String(b.tone || "Warm & friendly")
  // The admin can pick the model in the editor; it wins over the env default.
  const chosen = String(b.model || "").trim()
  const candidates = Array.from(new Set([chosen, ...VISION_MODELS].filter(Boolean)))
  if (!/^(https?:|data:)/i.test(rawUrl)) {
    return NextResponse.json({ error: "Pick or upload an image first." }, { status: 400 })
  }

  // Normalise to an inline JPEG so ANY format / size / host works. If that fails
  // for an http(s) source we fall back to the original URL (still works for
  // public images); a data: URL we can't process has no URL fallback.
  let imageContent = rawUrl
  let normalised = false
  try {
    imageContent = await toVisionDataUrl(rawUrl)
    normalised = true
  } catch {
    if (/^data:/i.test(rawUrl)) {
      return NextResponse.json({ error: "That image could not be processed. Try a JPG or PNG." }, { status: 400 })
    }
    // keep the original http(s) URL as a best-effort fallback
  }

  try {
    // First pass (creative), trying each candidate model until one exists.
    // A rate limit gets one automatic wait-and-retry, since Groq's per-minute
    // limits usually clear in seconds and the admin shouldn't have to babysit it.
    let last: VisionResult = { error: "No vision model configured.", status: 500, modelMissing: true }
    let model = ""
    for (const candidate of candidates) {
      let res = await callVision(key, candidate, imageContent, tone, false)
      if ("error" in res && res.status === 429 && res.retryAfter && res.retryAfter <= 20) {
        await sleep((res.retryAfter + 1) * 1000)
        res = await callVision(key, candidate, imageContent, tone, false)
      }
      last = res
      if ("error" in res && res.modelMissing) continue // retired id — try the next
      model = candidate
      break
    }

    if ("error" in last) {
      if (last.modelMissing) {
        // Every candidate is gone. Tell the admin exactly what they can use.
        const list = await availableModels(key)
        return NextResponse.json({
          error: `No working vision model. Tried: ${candidates.join(", ")}. `
            + (list ? `Pick a multimodal model in the editor. Available: ${list}` : "Set GROQ_VISION_MODEL to a current Groq multimodal model."),
        }, { status: 502 })
      }
      return NextResponse.json({ error: last.error }, { status: last.status })
    }

    let parsed = parseJson(last.text)
    if (!isComplete(parsed)) {
      const retry = await callVision(key, model, imageContent, tone, true)
      if ("error" in retry) {
        // A transient failure (rate limit / upstream 5xx) on the retry should
        // surface as itself, not get masked as a generic "couldn't read" 502.
        return NextResponse.json({ error: retry.error }, { status: retry.status })
      }
      last = retry
      const p2 = parseJson(retry.text)
      if (isComplete(p2)) parsed = p2
    }

    if (!isComplete(parsed)) {
      // Surface what the model actually said so failures are diagnosable
      // instead of a blanket "try another one".
      const said = String(("text" in last && last.text) || "").replace(/\s+/g, " ").trim().slice(0, 160)
      const hint = normalised ? "" : "(used original image) "
      return NextResponse.json(
        { error: said ? `AI couldn't turn that image into posts. ${hint}Model said: ${said}` : "AI couldn't turn that image into posts. Try another one." },
        { status: 502 },
      )
    }

    return NextResponse.json({
      linkedin: String(parsed.linkedin),
      x: String(parsed.x),
      instagram: String(parsed.instagram),
      alt: String(parsed.alt || ""),
    })
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Vision request failed" }, { status: 500 })
  }
}

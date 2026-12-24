// PostageSync support chat — keeps the Anthropic API key server-side.
// Deploy:  supabase functions deploy ps-chat --no-verify-jwt
// Secrets: supabase secrets set ANTHROPIC_API_KEY=sk-ant-...   (SB_SERVICE_ROLE_KEY is already set for the webhook)
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const SYSTEM_PROMPT = `You are the PostageSync support assistant. PostageSync is a carrier invoice reconciliation tool for private mail centers (PMCs). You help users understand and use the app.

Key facts about PostageSync:
- It reconciles carrier invoices (UPS, FedEx, DHL, USPS) against PostalMate or ShipRite shipping software exports
- Users upload two files: a carrier invoice (.csv or .xlsx) and a PostalMate/ShipRite export
- The app auto-detects column headers and mapping — users confirm which column is tracking number and billed amount
- Column mappings are saved automatically for future runs
- Results show 5 statuses: Overcharge, Undercharge, Match OK, Adjustment, Not in software
- "Not in software" usually means the carrier invoice covers a different date range than the PostalMate export — fix by exporting PostalMate for a wider date window (60-90 days)
- Adjustment charges (e.g. UPS residential surcharges) are automatically detected and shown separately
- Users can generate dispute letters for overcharges and adjustments
- Basic plan: 1 carrier per run, 10 saved runs. Pro plan: multiple carriers per run, unlimited history, dispute letters and tracker, scorecards, and adjustment tips
- Click any summary card on the results page to filter the table; use the search box to find a tracking number
- Adjustment rows have a Tips button (Pro) explaining why the charge probably happened and how to avoid it
- Watchlist page: users add tracking numbers (for example a return label made for an envelope) and are alerted when one appears on a carrier bill
- The dashboard shows: days since last reconciliation, outstanding disputes total, most flagged carrier, total runs, avg match rate, overcharges found, credits recovered, open disputes, total adjustments
- Dispute letters are generated automatically with neutral language — users can add optional notes before generating
- History page lets users load past runs and delete runs
- Settings page has saved column mapping profiles and business name for dispute letters
- "Trouble signing in?" link resets the session if login gets stuck

Common issues and solutions:
- "No active subscription found" — must use exact email used at purchase
- All results show "Not in software" — wrong column mapped, or date range mismatch between carrier invoice and PostalMate export
- Headers not detected correctly — use the column mapping dropdowns to manually select the right columns
- Run button greyed out — need both files uploaded and mappings confirmed

Keep answers concise and friendly. If you cannot answer something, suggest the user email support@postagesync.com.`

const MODEL = Deno.env.get('CHAT_MODEL') ?? 'claude-haiku-5-5'
const MAX_MESSAGES = 12          // only the most recent turns are sent
const MAX_CHARS = 2000           // per message
const RATE_LIMIT = 30            // messages per user per hour (per function instance)
const hits = new Map<string, number[]>()

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

const supabase = createClient(
  Deno.env.get('SUPABASE_URL') ?? '',
  Deno.env.get('SB_SERVICE_ROLE_KEY') ?? ''
)

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  // 1. Must be a signed-in PostageSync user with an active plan
  const token = (req.headers.get('Authorization') ?? '').replace('Bearer ', '')
  const { data: { user } } = await supabase.auth.getUser(token)
  if (!user) return json({ error: 'Not signed in' }, 401)
  const { data: profile } = await supabase.from('profiles').select('status,plan').eq('id', user.id).single()
  if (!profile || profile.status !== 'active' || profile.plan === 'none') return json({ error: 'No active plan' }, 403)

  // 2. Simple per-user rate limit
  const now = Date.now()
  const recent = (hits.get(user.id) ?? []).filter((t) => now - t < 3600_000)
  if (recent.length >= RATE_LIMIT) return json({ content: [{ type: 'text', text: 'You have sent a lot of messages in the last hour. Please try again a little later, or email info@postagesync.com.' }] })
  recent.push(now); hits.set(user.id, recent)

  // 3. Clean the conversation
  let body: { messages?: { role: string; content: string }[] }
  try { body = await req.json() } catch { return json({ error: 'Bad request' }, 400) }
  const messages = (body.messages ?? [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-MAX_MESSAGES)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }))
  if (!messages.length || messages[messages.length - 1].role !== 'user') return json({ error: 'No question' }, 400)

  // 4. Ask Claude
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': Deno.env.get('ANTHROPIC_API_KEY') ?? '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model: MODEL, max_tokens: 700, system: SYSTEM_PROMPT, messages }),
  })
  if (!r.ok) {
    console.error('Anthropic error', r.status, await r.text())
    return json({ content: [{ type: 'text', text: 'Sorry, the assistant is unavailable right now. Please email info@postagesync.com.' }] })
  }
  const data = await r.json()
  return json({ content: data.content })
})

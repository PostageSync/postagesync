// PostageSync — event-notify
// Emails members about a community event (new event, or a reminder) through Resend.
// Deploy (dashboard): Edge Functions → Deploy a new function → name it  event-notify  → paste this file → turn OFF "Verify JWT".
// Uses the same secrets as community-notify (SB_SERVICE_ROLE_KEY, RESEND_API_KEY). No imports: plain fetch only.
//
// Safety: caller must be signed in AND a community admin. A "new" event email goes out once (notified_at).
// Pro-only events go to active Pro subscribers; open events go to all active subscribers.
// Members who turned off "Announcements & events" in Settings are skipped.

type Env = { SUPABASE_URL: string; SERVICE_KEY: string; RESEND_API_KEY: string; APP_URL: string; FROM: string; ALLOWED_ORIGIN: string }
type Row = Record<string, any>
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
const snippet = (s: string, n = 400) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n).trim() + '…' : t }
const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')

export function whenText(startsAt: string, tz = 'America/Denver') {
  return new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(startsAt))
}
export function calendarUrl(ev: Row, meet?: string) {
  const s = new Date(ev.starts_at), e = new Date(s.getTime() + (ev.duration_min || 60) * 60000)
  const q = new URLSearchParams({ action: 'TEMPLATE', text: ev.title, dates: `${stamp(s)}/${stamp(e)}`, details: (ev.description || '') + (meet ? `\nJoin: ${meet}` : ''), location: meet || 'PostageSync' })
  return 'https://calendar.google.com/calendar/render?' + q.toString()
}

export function renderEventEmail(o: { heading: string; intro: string; when: string; description: string; meet?: string; appUrl: string; calUrl: string; footer: string }) {
  const btn = (href: string, label: string, bg: string) => `<a href="${esc(href)}" style="background:${bg};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:14px;display:inline-block;margin:0 8px 8px 0">${esc(label)}</a>`
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4efe3;font-family:Arial,Helvetica,sans-serif;color:#1d1a17">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe3;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:28px">
<tr><td style="font-size:20px;font-weight:bold;padding-bottom:10px">${esc(o.heading)}</td></tr>
<tr><td style="font-size:14px;line-height:1.6;padding-bottom:14px">${esc(o.intro)}</td></tr>
<tr><td style="font-size:15px;font-weight:bold;background:#faf6ea;border-left:3px solid #8a6a33;padding:12px 14px">${esc(o.when)}</td></tr>
${o.description ? `<tr><td style="font-size:14px;line-height:1.6;padding:14px 0 0;color:#4a4540">${esc(o.description)}</td></tr>` : ''}
<tr><td style="padding:20px 0 4px">${o.meet ? btn(o.meet, 'Join with Google Meet', '#1d1a17') : ''}${btn(o.calUrl, 'Add to Google Calendar', '#8a6a33')}</td></tr>
<tr><td style="font-size:13px;padding:6px 0 0"><a href="${esc(o.appUrl)}" style="color:#8a6a33">See all events in PostageSync</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#8a8478;padding-top:18px;border-top:1px solid #eee5d0">${esc(o.footer)}</td></tr>
</table></td></tr></table></body></html>`
  const text = `${o.heading}\n\n${o.intro}\n\n${o.when}\n${o.description ? '\n' + o.description + '\n' : ''}\n${o.meet ? 'Join: ' + o.meet + '\n' : ''}Add to Google Calendar: ${o.calUrl}\nAll events: ${o.appUrl}\n\n${o.footer}`
  return { html, text }
}

export async function handle(req: Request, env: Env, f: typeof fetch = fetch): Promise<Response> {
  const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' }
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json(405, { error: 'POST only' })

  const svc = { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}` }
  const rest = async (path: string, init: RequestInit = {}) => {
    const r = await f(`${env.SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...svc, 'Content-Type': 'application/json', ...(init.headers || {}) } })
    if (!r.ok) throw new Error(`db ${r.status} on ${path.split('?')[0]}`)
    const t = await r.text(); return t ? JSON.parse(t) : []
  }
  let claimedId: string | null = null
  try {
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
    if (!token) return json(401, { error: 'Sign in required' })
    const ur = await f(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${token}` } })
    if (!ur.ok) return json(401, { error: 'Invalid session' })
    const caller: string = (await ur.json()).id
    if (!caller) return json(401, { error: 'Invalid session' })
    if (!(await rest(`community_admins?user_id=eq.${caller}&select=user_id`)).length) return json(403, { error: 'Only staff can send event emails' })

    let body: Row = {}
    try { body = await req.json() } catch { /* ignore */ }
    const kind = body.type, id = body.id
    if ((kind !== 'new' && kind !== 'reminder') || typeof id !== 'string' || !UUID.test(id)) return json(400, { error: 'Bad request' })

    const ev: Row | undefined = (await rest(`community_events?id=eq.${id}&select=*`))[0]
    if (!ev) return json(404, { error: 'Not found' })
    if (kind === 'new') {
      const claim = await rest(`community_events?id=eq.${id}&notified_at=is.null`, { method: 'PATCH', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ notified_at: new Date().toISOString() }) })
      if (!claim.length) return json(200, { sent: 0, reason: 'already sent' })
      claimedId = id
    }
    const meet: string | undefined = (await rest(`community_event_links?event_id=eq.${id}&select=meet_url`))[0]?.meet_url || undefined

    // Recipients: active subscribers (Pro only for Pro events), minus opt-outs
    const planFilter = ev.audience === 'pro' ? '&plan=eq.pro' : ''
    const ids: string[] = []
    for (let from = 0; ; from += 1000) {
      const page = await rest(`profiles?status=eq.active${planFilter}&select=id&order=id&limit=1000&offset=${from}`)
      ids.push(...page.map((r: Row) => r.id)); if (page.length < 1000) break
    }
    const optedOut = new Set<string>()
    for (let i = 0; i < ids.length; i += 100) {
      const c = ids.slice(i, i + 100)
      for (const r of await rest(`community_prefs?user_id=in.(${c.join(',')})&select=user_id,email_announcements`)) if (r.email_announcements === false) optedOut.add(r.user_id)
    }
    const want = new Set(ids.filter((u) => !optedOut.has(u)))
    if (!want.size) return json(200, { sent: 0 })

    const emails: string[] = []
    for (let page = 1; page <= 20; page++) {
      const r = await f(`${env.SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers: svc })
      if (!r.ok) throw new Error(`auth list ${r.status}`)
      const users: Row[] = (await r.json()).users || []
      for (const u of users) if (u.email && want.has(u.id)) emails.push(u.email)
      if (users.length < 1000) break
    }
    if (!emails.length) return json(200, { sent: 0 })

    const base = env.APP_URL.replace(/\/$/, '')
    const reminder = kind === 'reminder'
    const { html, text } = renderEventEmail({
      heading: reminder ? `Reminder: ${ev.title}` : ev.title,
      intro: reminder ? 'A reminder that this PostageSync event is coming up.' : (ev.audience === 'pro' ? 'A new live event for PostageSync Pro members.' : 'A new PostageSync community event.'),
      when: whenText(ev.starts_at), description: snippet(ev.description || ''), meet, appUrl: `${base}/#events`, calUrl: calendarUrl(ev, meet),
      footer: 'You are getting this because you are a PostageSync subscriber. You can turn these emails off any time in the app under Settings → Community emails.',
    })
    const subject = reminder ? `Reminder: ${snippet(ev.title, 70)}` : `New event: ${snippet(ev.title, 70)}`
    let sent = 0, failed = 0
    for (let i = 0; i < emails.length; i += 100) {
      const batch = emails.slice(i, i + 100).map((to) => ({ from: env.FROM, to: [to], subject, html, text }))
      const r = await f('https://api.resend.com/emails/batch', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(batch) })
      if (r.ok) sent += batch.length; else { failed += batch.length; console.error('Resend batch failed', r.status, (await r.text()).slice(0, 200)) }
    }
    if (sent === 0) {
      if (claimedId) await rest(`community_events?id=eq.${claimedId}`, { method: 'PATCH', body: JSON.stringify({ notified_at: null }) }).catch(() => {})
      return json(502, { error: 'Email service unavailable', sent, failed })
    }
    return json(200, { sent, failed })
  } catch (e) {
    if (claimedId) await rest(`community_events?id=eq.${claimedId}`, { method: 'PATCH', body: JSON.stringify({ notified_at: null }) }).catch(() => {})
    console.error('event-notify error:', (e as Error).message)
    return json(500, { error: 'Something went wrong' })
  }
}

declare const Deno: any
if (typeof Deno !== 'undefined' && Deno.serve) {
  Deno.serve((req: Request) => handle(req, {
    SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
    SERVICE_KEY: Deno.env.get('SB_SERVICE_ROLE_KEY') ?? '',
    RESEND_API_KEY: Deno.env.get('RESEND_API_KEY') ?? '',
    APP_URL: Deno.env.get('APP_URL') ?? 'https://app.postagesync.com',
    FROM: Deno.env.get('COMMUNITY_FROM') ?? 'PostageSync Community <noreply@postagesync.com>',
    ALLOWED_ORIGIN: Deno.env.get('ALLOWED_ORIGIN') ?? 'https://app.postagesync.com',
  }))
}

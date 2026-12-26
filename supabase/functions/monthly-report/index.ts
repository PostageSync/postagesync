// PostageSync — monthly-report
// Emails each subscriber a summary of last month's reconciliations (Pro: full results; Basic: short version + upgrade note).
// Also serves the one-click unsubscribe link inside those emails.
//
// Deploy (dashboard): Edge Functions → Deploy a new function → name it  monthly-report  → paste this file → turn OFF "Verify JWT".
// Secrets (Edge Functions → Secrets): add  CRON_SECRET  (any long random string). RESEND_API_KEY and SB_SERVICE_ROLE_KEY already exist.
// Schedule (dashboard): Integrations → Cron → Create job → type "Supabase Edge Function" → monthly-report, POST,
//   header  x-cron-secret: <your CRON_SECRET>,  schedule  0 16 1 * *  (16:00 UTC on the 1st = 9:00 am Mountain in winter, 10:00 am in summer).
// Test: the app's Settings page has a "Send me a test summary" button for the admin.
// No imports on purpose: plain fetch + Web Crypto, so the logic can be tested without a Deno runtime.

type Env = { SUPABASE_URL: string; SERVICE_KEY: string; RESEND_API_KEY: string; CRON_SECRET: string; APP_URL: string; FROM: string; PRO_URL: string; ALLOWED_ORIGIN?: string }
type Row = Record<string, any>
const TZ = 'America/Denver'
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
const money = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const CARRIER = (c: string) => ({ ups: 'UPS', fedex: 'FedEx', dhl: 'DHL', usps: 'USPS' } as Record<string, string>)[String(c).toLowerCase()] || String(c || 'Other')

export function previousMonth(now = new Date()): { year: number; month: number } {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric' }).formatToParts(now)
  const y = +p.find((x) => x.type === 'year')!.value, m = +p.find((x) => x.type === 'month')!.value
  return m === 1 ? { year: y - 1, month: 12 } : { year: y, month: m - 1 }
}
const fmtDay = (d: string, withYear = false) => new Intl.DateTimeFormat('en-US', { timeZone: TZ, month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}) }).format(new Date(d))
export function rangeText(a?: string | null, b?: string | null): { text: string; days: number } | null {
  if (!a || !b) return null
  const days = Math.max(1, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 864e5) + 1)
  return { text: fmtDay(a) + ' – ' + fmtDay(b, true), days }
}

async function hmac(key: string, msg: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(msg)))
  return [...sig].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 40)
}
const safeEq = (a: string, b: string) => { if (a.length !== b.length) return false; let r = 0; for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i); return r === 0 }

type Stat = Row
export function renderReport(o: { s: Stat; monthName: string; year: number; appUrl: string; proUrl: string; unsubUrl: string; nextEvent?: Row | null }) {
  const { s } = o, pro = s.plan === 'pro'
  const range = rangeText(s.date_min, s.date_max)
  const name = s.business_name ? String(s.business_name) : ''
  const cell = (label: string, val: string) => `<td style="width:33%;padding:10px 8px;text-align:center;background:#faf6ea;border-radius:6px"><div style="font-size:22px;font-weight:bold;color:#1d1a17">${esc(val)}</div><div style="font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8a8478;margin-top:2px">${esc(label)}</div></td>`
  const btn = (href: string, label: string, bg = '#1d1a17') => `<a href="${esc(href)}" style="background:${bg};color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:14px;display:inline-block">${esc(label)}</a>`
  const heading = `${o.monthName} results${name ? ' for ' + name : ''}`
  let body = '', textBody = ''
  const noRuns = !(+s.runs > 0)
  if (noRuns) {
    body = `<tr><td style="font-size:14px;line-height:1.6;padding-bottom:14px">You did not run a reconciliation in ${o.monthName}. Carriers keep billing every week, so billing mistakes can go unnoticed. Upload your latest invoices and PostageSync will check them in minutes.</td></tr>
<tr><td style="padding:6px 0 8px">${btn(o.appUrl, 'Run a reconciliation', '#8a6a33')}</td></tr>`
    textBody = `You did not run a reconciliation in ${o.monthName}. Upload your latest invoices and PostageSync will check them in minutes.\n${o.appUrl}`
  } else {
    const base = `<tr><td style="padding-bottom:14px"><table role="presentation" width="100%" cellspacing="6" cellpadding="0"><tr>${cell('Runs', String(s.runs))}${cell('Shipments checked', Number(s.shipments).toLocaleString('en-US'))}${pro ? cell('Net variance found', money(+s.net_variance)) : cell('Found', 'Pro')}</tr></table></td></tr>
${range ? `<tr><td style="font-size:13px;line-height:1.6;color:#4a4540;padding-bottom:12px"><b>Invoice dates covered:</b> ${esc(range.text)} (${range.days} day${range.days === 1 ? '' : 's'})${range.days < 10 ? '<br><span style="color:#8a8478">Tip: reconciling a full billing period at once gives the fullest picture of what carriers are charging you.</span>' : ''}</td></tr>` : ''}`
    textBody = `Runs: ${s.runs}\nShipments checked: ${s.shipments}\n` + (range ? `Invoice dates covered: ${range.text}\n` : '')
    if (pro) {
      const cars: Row[] = Array.isArray(s.carriers) ? s.carriers : []
      const rows = cars.map((c) => `<tr><td style="padding:7px 8px;border-top:1px solid #eee5d0;font-size:14px">${esc(CARRIER(c.carrier))}</td><td style="padding:7px 8px;border-top:1px solid #eee5d0;font-size:14px;text-align:right;color:#4a4540">${Number(c.shipments).toLocaleString('en-US')}</td><td style="padding:7px 8px;border-top:1px solid #eee5d0;font-size:14px;text-align:right;font-weight:bold">${esc(money(+c.variance))}</td></tr>`).join('')
      const disputes = `<tr><td style="font-size:14px;line-height:1.7;padding:14px 0 4px"><b>Disputes</b><br>Filed in ${o.monthName}: ${s.disputes_filed} (${esc(money(+s.disputes_amount))} disputed)<br>Credited back in ${o.monthName}: <b>${esc(money(+s.credits_amount))}</b>${+s.credits_count ? ` across ${s.credits_count} dispute${+s.credits_count === 1 ? '' : 's'}` : ''}</td></tr>`
      body = base + (rows ? `<tr><td style="padding-bottom:4px"><table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr><td style="padding:6px 8px;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8a8478">Carrier</td><td style="padding:6px 8px;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8a8478;text-align:right">Shipments</td><td style="padding:6px 8px;font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#8a8478;text-align:right">Net variance</td></tr>${rows}</table></td></tr>` : '') + disputes
      textBody += `Net variance found: ${money(+s.net_variance)}\n` + cars.map((c) => `  ${CARRIER(c.carrier)}: ${c.shipments} shipments, ${money(+c.variance)}`).join('\n') + `\nDisputes filed: ${s.disputes_filed} (${money(+s.disputes_amount)})\nCredited back: ${money(+s.credits_amount)}\n`
      if (o.nextEvent) {
        const when = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }).format(new Date(o.nextEvent.starts_at))
        body += `<tr><td style="font-size:13px;line-height:1.6;background:#faf6ea;border-left:3px solid #8a6a33;padding:10px 12px;margin-top:10px">Next live call: <b>${esc(o.nextEvent.title)}</b><br>${esc(when)}</td></tr>`
        textBody += `\nNext live call: ${o.nextEvent.title} - ${when}\n`
      }
      body += `<tr><td style="padding:18px 0 8px">${btn(o.appUrl, 'Open PostageSync', '#8a6a33')}</td></tr>`
    } else {
      body = base + `<tr><td style="font-size:14px;line-height:1.6;background:#faf6ea;border-left:3px solid #8a6a33;padding:12px 14px">Find out how much was found, the breakdown by carrier and the dispute credits you recovered by upgrading to Pro.</td></tr>
<tr><td style="padding:18px 0 8px">${btn(o.proUrl, 'Upgrade to Pro', '#8a6a33')}&nbsp;&nbsp;<a href="${esc(o.appUrl)}" style="font-size:13px;color:#8a6a33">Open PostageSync</a></td></tr>`
      textBody += `\nFind out how much was found, the breakdown by carrier and your dispute credits by upgrading to Pro: ${o.proUrl}\n`
    }
  }
  const footer = `You are getting this monthly summary because you are a PostageSync subscriber. You can turn it off in the app under Settings, or unsubscribe here: ${o.unsubUrl}`
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4efe3;font-family:Arial,Helvetica,sans-serif;color:#1d1a17">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe3;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:28px">
<tr><td style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#8a6a33;padding-bottom:6px">PostageSync monthly summary</td></tr>
<tr><td style="font-size:22px;font-weight:bold;padding-bottom:14px">${esc(heading)}</td></tr>
${body}
<tr><td style="font-size:12px;line-height:1.5;color:#8a8478;padding-top:18px;border-top:1px solid #eee5d0">You are getting this monthly summary because you are a PostageSync subscriber. You can turn it off in the app under Settings, or <a href="${esc(o.unsubUrl)}" style="color:#8a6a33">unsubscribe with one click</a>.</td></tr>
</table></td></tr></table></body></html>`
  return { subject: `Your PostageSync results for ${o.monthName}`, html, text: `${heading}\n\n${textBody}\n${footer}` }
}

export async function handle(req: Request, env: Env, f: typeof fetch = fetch): Promise<Response> {
  const url = new URL(req.url)
  const cors = { 'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || 'https://app.postagesync.com', 'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info, x-cron-secret', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Vary': 'Origin' }
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  const page = (status: number, title: string, msg: string, button?: string) => new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title><body style="font-family:Arial,sans-serif;background:#f4efe3;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center"><div style="background:#fff;max-width:420px;padding:28px;border-radius:8px;text-align:center"><h2 style="margin-top:0">${esc(title)}</h2><p style="line-height:1.6;color:#4a4540">${esc(msg)}</p>${button || ''}</div></body>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })
  const svc = { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}` }
  const rest = async (path: string, init: RequestInit = {}) => {
    const r = await f(`${env.SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...svc, 'Content-Type': 'application/json', ...(init.headers || {}) } })
    if (!r.ok) throw new Error(`db ${r.status} on ${path.split('?')[0]}`)
    const t = await r.text(); return t ? JSON.parse(t) : []
  }
  const unsubLink = async (uid: string) => `${env.SUPABASE_URL}/functions/v1/monthly-report?u=${uid}&t=${await hmac(env.SERVICE_KEY, 'unsub:' + uid)}`

  try {
    // ── One-click unsubscribe (GET shows a confirm button so mail scanners can't unsubscribe anyone; POST does it) ──
    const u = url.searchParams.get('u'), t = url.searchParams.get('t')
    if (u && t) {
      const okTok = /^[0-9a-f-]{36}$/i.test(u) && safeEq(t, await hmac(env.SERVICE_KEY, 'unsub:' + u))
      if (!okTok) return page(400, 'Link not valid', 'This unsubscribe link is not valid. You can turn the summary off in PostageSync under Settings.')
      if (req.method === 'GET') return page(200, 'Unsubscribe from the monthly summary?', 'You will no longer get the PostageSync monthly results email. You can turn it back on any time in Settings.', `<form method="POST" action="${esc(url.pathname + url.search)}"><button style="background:#1d1a17;color:#fff;border:0;padding:11px 22px;border-radius:6px;font-size:14px;cursor:pointer">Yes, unsubscribe me</button></form>`)
      if (req.method === 'POST') {
        await rest('community_prefs?on_conflict=user_id', { method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify({ user_id: u, email_monthly_report: false, updated_at: new Date().toISOString() }) })
        return page(200, 'You are unsubscribed', 'You will not get the monthly summary any more. You can turn it back on in PostageSync under Settings.')
      }
    }
    if (req.method !== 'POST') return json(405, { error: 'POST only' })

    // ── Who is asking? The schedule (secret header) or a signed-in admin sending themselves a test ──
    let testUser: string | null = null
    const cronOk = !!env.CRON_SECRET && safeEq(req.headers.get('x-cron-secret') || '', env.CRON_SECRET)
    if (!cronOk) {
      const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
      if (!token) return json(401, { error: 'Not allowed' })
      const ur = await f(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${token}` } })
      if (!ur.ok) return json(401, { error: 'Not allowed' })
      const caller: string = (await ur.json()).id
      if (!caller || !(await rest(`community_admins?user_id=eq.${caller}&select=user_id`)).length) return json(403, { error: 'Only staff can send test summaries' })
      testUser = caller
    }
    let body: Row = {}
    try { body = await req.json() } catch { /* ignore */ }
    let { year, month } = previousMonth()
    if (typeof body.month === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(body.month)) { year = +body.month.slice(0, 4); month = +body.month.slice(5) }
    const period = `${year}-${String(month).padStart(2, '0')}`

    const stats: Row[] = await rest('rpc/monthly_report_stats', { method: 'POST', body: JSON.stringify({ p_year: year, p_month: month }) })
    let targets = stats.filter((s) => s.email && (+s.lifetime_runs > 0))
    if (testUser) targets = targets.filter((s) => s.user_id === testUser)
    else targets = targets.filter((s) => s.wants_report !== false)
    if (!targets.length) return json(200, { period, sent: 0 })

    if (!testUser) {
      // Claim each person for this month so nobody gets it twice
      const claimed: Row[] = await rest('monthly_reports_sent?on_conflict=user_id,period', { method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' }, body: JSON.stringify(targets.map((s) => ({ user_id: s.user_id, period }))) })
      const ok = new Set(claimed.map((c) => c.user_id)); targets = targets.filter((s) => ok.has(s.user_id))
      if (!targets.length) return json(200, { period, sent: 0, reason: 'already sent' })
    }
    const nextEv: Row | undefined = (await rest(`community_events?starts_at=gt.${encodeURIComponent(new Date().toISOString())}&order=starts_at.asc&limit=1&select=title,starts_at,audience`).catch(() => []))[0]

    let sent = 0, failed = 0
    for (let i = 0; i < targets.length; i += 100) {
      const chunk = targets.slice(i, i + 100)
      const msgs = await Promise.all(chunk.map(async (s) => {
        const link = await unsubLink(s.user_id)
        const ev = nextEv && (s.plan === 'pro' || nextEv.audience === 'all') ? nextEv : null
        const m = renderReport({ s, monthName: MONTHS[month - 1], year, appUrl: env.APP_URL, proUrl: env.PRO_URL, unsubUrl: link, nextEvent: s.plan === 'pro' ? ev : null })
        return { from: env.FROM, to: [s.email], subject: (testUser ? '[Test] ' : '') + m.subject, html: m.html, text: m.text, headers: { 'List-Unsubscribe': `<${link}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } }
      }))
      const r = await f('https://api.resend.com/emails/batch', { method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' }, body: JSON.stringify(msgs) })
      if (r.ok) sent += msgs.length
      else {
        failed += msgs.length; console.error('Resend batch failed', r.status, (await r.text()).slice(0, 200))
        if (!testUser) await rest(`monthly_reports_sent?period=eq.${period}&user_id=in.(${chunk.map((s) => s.user_id).join(',')})`, { method: 'DELETE' }).catch(() => {})
      }
    }
    return json(sent ? 200 : 502, { period, sent, failed })
  } catch (e) {
    console.error('monthly-report error:', (e as Error).message)
    return json(500, { error: 'Something went wrong' })
  }
}

declare const Deno: any
if (typeof Deno !== 'undefined' && Deno.serve) {
  Deno.serve((req: Request) => handle(req, {
    SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
    SERVICE_KEY: Deno.env.get('SB_SERVICE_ROLE_KEY') ?? '',
    RESEND_API_KEY: Deno.env.get('RESEND_API_KEY') ?? '',
    CRON_SECRET: Deno.env.get('CRON_SECRET') ?? '',
    APP_URL: Deno.env.get('APP_URL') ?? 'https://app.postagesync.com',
    FROM: Deno.env.get('REPORT_FROM') ?? 'PostageSync <noreply@postagesync.com>',
    PRO_URL: Deno.env.get('PRO_URL') ?? 'https://buy.stripe.com/3cIaERaLMb8rasgdcu1sQ01',
  }))
}

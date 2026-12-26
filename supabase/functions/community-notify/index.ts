// PostageSync — community-notify
// Sends the community emails (replies, staff announcements, new posts for staff) through Resend.
// The app calls this right after someone posts. Deploy with:
//   supabase functions deploy community-notify --no-verify-jwt --project-ref ebvdqcqpkywrglmfjmyt
// Secrets:  supabase secrets set RESEND_API_KEY=re_XXXX --project-ref ebvdqcqpkywrglmfjmyt
// (SUPABASE_URL and SB_SERVICE_ROLE_KEY are already set for the stripe-webhook function.)
//
// Safety: the caller must be signed in, and can only trigger the email for a post or reply they wrote.
// Announcements can only be sent by community admins. Each post or reply is emailed once (ledger table).
// No imports on purpose: plain fetch only, so the logic can be tested without a Deno runtime.

type Env = {
  SUPABASE_URL: string
  SERVICE_KEY: string
  RESEND_API_KEY: string
  APP_URL: string
  FROM: string
  ALLOWED_ORIGIN: string
}
type Row = Record<string, any>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function esc(s: unknown): string {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))
}
function snippet(s: string, n = 280): string {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n).trim() + '…' : t
}

export function renderEmail(opts: { heading: string; intro: string; quote: string; buttonText: string; url: string; footer: string }) {
  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f4efe3;font-family:Arial,Helvetica,sans-serif;color:#352C2D">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe3;padding:24px 12px"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:8px;padding:28px">
<tr><td style="font-size:18px;font-weight:bold;padding-bottom:12px">${esc(opts.heading)}</td></tr>
<tr><td style="font-size:14px;line-height:1.6;padding-bottom:14px">${esc(opts.intro)}</td></tr>
<tr><td style="font-size:14px;line-height:1.6;background:#faf6ea;border-left:3px solid #AF9A70;padding:12px 14px;color:#4a3f40">${esc(opts.quote)}</td></tr>
<tr><td style="padding:20px 0 8px"><a href="${esc(opts.url)}" style="background:#765D51;color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:6px;font-size:14px;display:inline-block">${esc(opts.buttonText)}</a></td></tr>
<tr><td style="font-size:12px;line-height:1.5;color:#8a7e70;padding-top:18px;border-top:1px solid #eee5d0">${esc(opts.footer)}</td></tr>
</table></td></tr></table></body></html>`
  const text = `${opts.heading}\n\n${opts.intro}\n\n"${opts.quote}"\n\n${opts.buttonText}: ${opts.url}\n\n${opts.footer}`
  return { html, text }
}

export async function handle(req: Request, env: Env, f: typeof fetch = fetch): Promise<Response> {
  const cors = {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN,
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  }
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return json(405, { error: 'POST only' })

  const svc = { apikey: env.SERVICE_KEY, Authorization: `Bearer ${env.SERVICE_KEY}` }
  const rest = async (path: string, init: RequestInit = {}) => {
    const r = await f(`${env.SUPABASE_URL}/rest/v1/${path}`, { ...init, headers: { ...svc, 'Content-Type': 'application/json', ...(init.headers || {}) } })
    if (!r.ok) throw new Error(`db ${r.status} on ${path.split('?')[0]}`)
    const t = await r.text()
    return t ? JSON.parse(t) : []
  }

  try {
    // 1. Who is calling?
    const token = (req.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '')
    if (!token) return json(401, { error: 'Sign in required' })
    const ur = await f(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SERVICE_KEY, Authorization: `Bearer ${token}` } })
    if (!ur.ok) return json(401, { error: 'Invalid session' })
    const caller: string = (await ur.json()).id
    if (!caller) return json(401, { error: 'Invalid session' })

    // 2. What happened?
    let body: Row = {}
    try { body = await req.json() } catch { /* ignore */ }
    const kind = body.type, id = body.id
    if ((kind !== 'reply' && kind !== 'post') || typeof id !== 'string' || !UUID.test(id)) return json(400, { error: 'Bad request' })

    const table = kind === 'reply' ? 'community_replies' : 'community_posts'
    const rows = await rest(`${table}?id=eq.${id}&select=*`)
    const item: Row | undefined = rows[0]
    if (!item) return json(404, { error: 'Not found' })
    if (item.user_id !== caller) return json(403, { error: 'You can only send notifications for your own posts' })

    const isAdmin = async (uid: string) => (await rest(`community_admins?user_id=eq.${uid}&select=user_id`)).length > 0

    let post: Row = item
    if (kind === 'reply') {
      const p = await rest(`community_posts?id=eq.${item.post_id}&select=id,title,user_id,author_name,category`)
      post = p[0]
      if (!post) return json(404, { error: 'Post not found' })
    } else if (item.category === 'announcements' && !(await isAdmin(caller))) {
      return json(403, { error: 'Only staff can send announcements' })
    }

    // 3. Only once per post or reply
    const claim = await rest('community_notifications_sent', {
      method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=representation' },
      body: JSON.stringify({ kind, ref_id: id }),
    })
    if (!claim.length) return json(200, { sent: 0, reason: 'already sent' })

    // 4. Who should hear about it?
    let candidates: string[] = []
    let prefField: 'email_replies' | 'email_announcements' | 'email_new_posts' = 'email_replies'
    if (kind === 'reply') {
      const others = await rest(`community_replies?post_id=eq.${post.id}&select=user_id`)
      candidates = [post.user_id, ...others.map((r: Row) => r.user_id)]
    } else if (item.category === 'announcements') {
      prefField = 'email_announcements'
      let from = 0
      while (true) {
        const page = await rest(`profiles?status=eq.active&select=id&order=id&limit=1000&offset=${from}`)
        candidates.push(...page.map((r: Row) => r.id))
        if (page.length < 1000) break
        from += 1000
      }
    } else {
      prefField = 'email_new_posts'
      candidates = (await rest('community_admins?select=user_id')).map((r: Row) => r.user_id)
    }
    candidates = [...new Set(candidates)].filter((u) => u && u !== caller)
    if (!candidates.length) return json(200, { sent: 0 })

    const inList = (ids: string[]) => `in.(${ids.join(',')})`
    const chunks = <T,>(a: T[], n: number) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

    const active = new Set<string>()
    const optedOut = new Set<string>()
    for (const c of chunks(candidates, 100)) {
      for (const r of await rest(`profiles?id=${inList(c)}&status=eq.active&select=id`)) active.add(r.id)
      for (const r of await rest(`community_prefs?user_id=${inList(c)}&select=user_id,${prefField}`)) if (r[prefField] === false) optedOut.add(r.user_id)
    }
    const recipients = candidates.filter((u) => active.has(u) && !optedOut.has(u))
    if (!recipients.length) return json(200, { sent: 0 })

    const emailOf = new Map<string, string>()
    if (kind === 'post' && item.category === 'announcements') {
      for (let page = 1; page <= 20; page++) {
        const r = await f(`${env.SUPABASE_URL}/auth/v1/admin/users?page=${page}&per_page=1000`, { headers: svc })
        if (!r.ok) throw new Error(`auth list ${r.status}`)
        const users: Row[] = (await r.json()).users || []
        for (const u of users) if (u.email) emailOf.set(u.id, u.email)
        if (users.length < 1000) break
      }
    } else {
      for (const uid of recipients) {
        const r = await f(`${env.SUPABASE_URL}/auth/v1/admin/users/${uid}`, { headers: svc })
        if (r.ok) { const u = await r.json(); if (u.email) emailOf.set(uid, u.email) }
      }
    }

    // 5. Build and send
    const base = env.APP_URL.replace(/\/$/, '')
    const threadUrl = `${base}/#community/${kind === 'reply' ? post.id : item.id}`
    const settingsNote = 'You are getting this because you are a PostageSync subscriber. You can turn these emails off any time in the app under Settings → Community emails.'
    let heading: string, intro: string, subject: string, button: string
    if (kind === 'reply') {
      subject = `New reply: ${snippet(post.title, 70)}`
      heading = 'There is a new reply'
      intro = `${item.author_name}${item.is_staff ? ' (PostageSync staff)' : ''} replied to "${snippet(post.title, 90)}".`
      button = 'View the conversation'
    } else if (item.category === 'announcements') {
      subject = `PostageSync: ${snippet(item.title, 80)}`
      heading = item.title
      intro = 'A new announcement from PostageSync.'
      button = 'Read it in PostageSync'
    } else {
      subject = `New community post: ${snippet(item.title, 70)}`
      heading = 'A new community post'
      intro = `${item.author_name} posted "${snippet(item.title, 90)}" in ${item.category}.`
      button = 'Open the post'
    }
    const quote = snippet(item.body)
    const { html, text } = renderEmail({ heading, intro, quote, buttonText: button, url: threadUrl, footer: settingsNote })

    const messages = recipients.filter((u) => emailOf.has(u)).map((u) => ({
      from: env.FROM, to: [emailOf.get(u)], subject, html, text,
    }))
    let sent = 0, failed = 0
    for (const batch of chunks(messages, 100)) {
      const r = await f('https://api.resend.com/emails/batch', {
        method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(batch),
      })
      if (r.ok) sent += batch.length
      else { failed += batch.length; console.error('Resend batch failed', r.status, (await r.text()).slice(0, 200)) }
    }
    if (messages.length && sent === 0) {
      // Nothing went out: free the ledger row so a retry is possible
      await rest(`community_notifications_sent?kind=eq.${kind}&ref_id=eq.${id}`, { method: 'DELETE' }).catch(() => {})
      return json(502, { error: 'Email service unavailable', sent, failed })
    }
    return json(200, { sent, failed })
  } catch (e) {
    console.error('community-notify error:', (e as Error).message)
    return json(500, { error: 'Something went wrong' })
  }
}

// Deno entry point (ignored when this file is imported by tests)
declare const Deno: any
if (typeof Deno !== 'undefined' && Deno.serve) {
  Deno.serve((req: Request) =>
    handle(req, {
      SUPABASE_URL: Deno.env.get('SUPABASE_URL') ?? '',
      SERVICE_KEY: Deno.env.get('SB_SERVICE_ROLE_KEY') ?? '',
      RESEND_API_KEY: Deno.env.get('RESEND_API_KEY') ?? '',
      APP_URL: Deno.env.get('APP_URL') ?? 'https://app.postagesync.com',
      FROM: Deno.env.get('COMMUNITY_FROM') ?? 'PostageSync Community <noreply@postagesync.com>',
      ALLOWED_ORIGIN: Deno.env.get('ALLOWED_ORIGIN') ?? 'https://app.postagesync.com',
    }),
  )
}

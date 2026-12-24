require('dotenv').config();
const express = require('express');
const path = require('path');
const helmet = require('helmet');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { query, migrate } = require('./db');
const push = require('./push');
const { waitUntil } = require('@vercel/functions');
const sanitizeHtml = require('sanitize-html');


function schedulePushNotification(kind, notification, label) {
  const task = push.notifySubscribers(kind, notification).catch(error => {
    console.error(`${label} notification failed:`, error.message);
  });

  if (process.env.VERCEL) {
    waitUntil(task);
  }
}

const app = express();
const PORT = process.env.PORT || 3000;
if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required.');
if (process.env.NODE_ENV === 'production' && (!process.env.ADMIN_EMAIL || !process.env.ADMIN_PASSWORD)) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD are required in production.');
const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');

app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CORS_ORIGIN || false }));
app.use(express.json({ limit: '3mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));
app.get('/admin/dashboard.html', adminPageAuth, staff, (req, res) => {
  res.sendFile(
    path.join(__dirname, '../public/admin/dashboard.html')
  );
});

app.use(express.static(PUBLIC));
app.get('/favicon.ico', (req, res) => {
  res.type('image/jpeg');
  res.sendFile(path.join(PUBLIC, 'assets/naicts-logo.jpg'));
});

const hasCloudinary = Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
if (hasCloudinary) cloudinary.config({ cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET });
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 1
  },
  fileFilter: (req, file, cb) => {
    const allowed = /^image\/(jpeg|png|webp|gif)$/.test(file.mimetype);
    cb(null, allowed);
  }
});

const now = () => new Date().toISOString();
const slugify = s => String(s).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 90);

function isValidImageUrl(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2048) {
    return false;
  }

  try {
    const url = new URL(value.trim(), 'https://naictsinfohub.com.ng');
    return ['https:', 'http:'].includes(url.protocol);
  } catch {
    return false;
  }
}

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }

  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));

  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}
const publicStatuses = ['published'];
function getNaictsTokenFromCookie(req) {
  const cookies = req.headers.cookie || '';
  const match = cookies.match(/(?:^|;\s*)naicts_token=([^;]+)/);
  if (!match) return null;

  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

function adminPageAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const bearer = header.startsWith('Bearer ')
    ? header.slice(7)
    : null;

  const token = bearer || getNaictsTokenFromCookie(req);

  if (!token) {
    return res.redirect('/admin/');
  }

  try {
    req.user = jwt.verify(token, process.env.JWT_SECRET);
    next();
  } catch {
    return res.redirect('/admin/');
  }
}

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
  try { req.user = jwt.verify(h.slice(7), process.env.JWT_SECRET); next(); }
  catch { return res.status(401).json({ error: 'Invalid or expired session' }); }
}
function staff(req, res, next) { if (!['super_admin','admin','pro','editor'].includes(req.user.role)) return res.status(403).json({ error: 'Staff access required' }); next(); }
function canPublish(role) {
  return ['super_admin','admin','pro'].includes(role);
}
function canDelete(role) {
  return ['super_admin','admin','pro'].includes(role);
}
function requirePublisher(req, res, next) {
  if (!canPublish(req.user.role)) {
    return res.status(403).json({ error: 'Publishing permission required' });
  }
  next();
}
function requireDeletePermission(req, res, next) {
  if (!canDelete(req.user.role)) {
    return res.status(403).json({ error: 'Delete permission required' });
  }
  next();
}
function cleanContent(value) {
  return sanitizeHtml(String(value || '').trim(), {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      'h1',
      'h2',
      'img'
    ],
    allowedAttributes: {
      ...sanitizeHtml.defaults.allowedAttributes,
      a: ['href', 'name', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height', 'loading']
    },
    allowedSchemes: ['http', 'https', 'mailto'],
    allowedSchemesByTag: {
      img: ['https']
    },
    transformTags: {
      a: sanitizeHtml.simpleTransform('a', {
        target: '_blank',
        rel: 'noopener noreferrer'
      })
    }
  });
}

function notificationExcerpt(excerpt, content) {
  const text = String(excerpt || content || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;|&#160;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();

  return text.slice(0, 180) ||
    'A new article has been published on NAICTS InfoHub.';
}

app.get('/api/health', async (req, res) => { try { await query('SELECT 1'); res.json({ ok: true, name: 'NAICTS INFOHUB', database: 'postgresql', media: hasCloudinary ? 'cloudinary' : 'not_configured', time: now() }); } catch { res.status(503).json({ ok: false, error: 'Database unavailable' }); } });

const loginLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many login attempts. Please try again later.' } });

const pushLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many notification requests. Please try again later.' }
});
app.post('/api/auth/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
  const r = await query('SELECT * FROM users WHERE LOWER(email)=LOWER($1)', [email]);
  const u = r.rows[0];
  if (!u || !(await bcrypt.compare(password, u.password_hash))) return res.status(401).json({ error: 'Invalid email or password' });
  const token = jwt.sign({ id: u.id, name: u.name, email: u.email, role: u.role }, process.env.JWT_SECRET, { expiresIn: '8h' });
  res.cookie('naicts_token', token, {
    httpOnly: true,
    secure: req.secure,
    sameSite: 'lax',
    maxAge: 8 * 60 * 60 * 1000,
    path: '/'
  });

  res.json({ token, user: { id: u.id, name: u.name, email: u.email, role: u.role } });
});

app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('naicts_token', {
    httpOnly: true,
    secure: req.secure,
    sameSite: 'lax',
    path: '/'
  });

  res.json({ ok: true });
});

app.get('/api/auth/me', auth, async (req, res) => {
  try {
    const r = await query(
      'SELECT id, name, email, role FROM users WHERE id=$1',
      [req.user.id]
    );

    if (!r.rowCount) {
      return res.status(401).json({ error: 'User account not found' });
    }

    res.json({ user: r.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Unable to verify session' });
  }
});

app.get('/api/public/push/config', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    enabled: push.configured,
    publicKey: push.configured ? push.publicKey : null
  });
});

app.post('/api/public/push/subscribe', pushLimiter, async (req, res) => {
  if (!push.configured) {
    return res.status(503).json({ error: 'Notifications are not configured yet.' });
  }

  const { subscription, preferences } = req.body || {};
  if (!push.isValidSubscription(subscription)) {
    return res.status(400).json({ error: 'A valid push subscription is required.' });
  }

  try {
    await push.saveSubscription(subscription, preferences);
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error('Unable to save push subscription:', error.message);
    res.status(500).json({ error: 'Unable to save notification preferences.' });
  }
});

app.post('/api/public/push/preferences', pushLimiter, async (req, res) => {
  const endpoint = req.body?.endpoint;
  if (!push.isValidEndpoint(endpoint)) {
    return res.status(400).json({ error: 'A valid subscription endpoint is required.' });
  }

  try {
    const preferences = await push.getSubscriptionPreferences(endpoint);
    res.set('Cache-Control', 'no-store');
    res.json({
      subscribed: Boolean(preferences),
      preferences: preferences || { posts: true, events: true }
    });
  } catch (error) {
    console.error('Unable to load push preferences:', error.message);
    res.status(500).json({ error: 'Unable to load notification preferences.' });
  }
});

app.post('/api/public/push/unsubscribe', pushLimiter, async (req, res) => {
  const endpoint = req.body?.endpoint;

  if (typeof endpoint !== 'string' || endpoint.length > 4096) {
    return res.status(400).json({ error: 'A valid subscription endpoint is required.' });
  }

  try {
    const parsed = new URL(endpoint);
    if (parsed.protocol !== 'https:') {
      return res.status(400).json({ error: 'Invalid subscription endpoint.' });
    }

    await push.removeSubscription(endpoint);
    res.json({ ok: true });
  } catch (error) {
    if (error instanceof TypeError) {
      return res.status(400).json({ error: 'Invalid subscription endpoint.' });
    }

    console.error('Unable to remove push subscription:', error.message);
    res.status(500).json({ error: 'Unable to update notification subscription.' });
  }
});


app.get('/posts/:slug', async (req, res) => {
  try {
    const result = await query(
      "SELECT * FROM posts WHERE slug=$1 AND status='published'",
      [req.params.slug]
    );

    if (!result.rowCount) {
      return res.status(404).send(
        '<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Article not found | NAICTS INFOHUB</title></head><body><h1>Article not found</h1><p>This article may have been removed or is not published.</p><a href="/">Return to NAICTS INFOHUB</a></body></html>'
      );
    }

    const post = result.rows[0];
    const siteUrl = 'https://www.naictsinfohub.com.ng';
    const canonical = siteUrl + '/posts/' + encodeURIComponent(post.slug);

    const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[char]));

    const plainText = value => String(value || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim();

    const description = (plainText(post.excerpt) || plainText(post.content) || 'Official NAICTS information and updates.')
      .slice(0, 200);

    let image = siteUrl + '/assets/naicts-logo.jpg';
    try {
      const candidate = new URL(post.cover_image || '');
      if (candidate.protocol === 'https:') image = candidate.href;
    } catch {}

    const title = String(post.title || 'NAICTS INFOHUB');
    const author = String(post.author || 'NAICTS INFOHUB');
    const category = String(post.category || 'Update');
    const date = new Date(post.published_at || post.created_at);
    const displayDate = Number.isNaN(date.getTime())
      ? ''
      : date.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric' });

    const articleBody = cleanContent(post.content);

    res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#001f54">
<title>${escapeHtml(title)} | NAICTS INFOHUB</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="NAICTS INFOHUB">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:image" content="${escapeHtml(image)}">
<meta property="og:image:secure_url" content="${escapeHtml(image)}">
<meta property="og:image:alt" content="${escapeHtml(title)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
<meta property="article:author" content="${escapeHtml(author)}">
<meta property="article:section" content="${escapeHtml(category)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<meta name="twitter:image" content="${escapeHtml(image)}">
<link rel="stylesheet" href="/css/style.css">
<style>
.article-page{max-width:900px;margin:45px auto;padding:0 20px 60px}
.article-page h1{font-size:clamp(34px,6vw,58px);line-height:1.12;letter-spacing:-.04em;margin:15px 0}
.article-cover{width:100%;max-height:520px;object-fit:cover;border-radius:20px;margin:25px 0}
.article-body{font-size:17px;line-height:1.85;color:#35445b;overflow-wrap:anywhere}
.article-body h1,.article-body h2,.article-body h3{line-height:1.3;margin:28px 0 12px}
.article-body p{margin:0 0 18px}
.article-body img{max-width:100%;height:auto;border-radius:14px}
.article-body a{color:#0756ad;text-decoration:underline}
.article-body blockquote{border-left:4px solid #0756ad;padding:12px 20px;margin:22px 0;background:#f3f6fb}
.article-body ul,.article-body ol{padding-left:28px;margin:15px 0}
.article-share{display:inline-flex;margin-top:25px}
.article-brand{display:flex;align-items:center;gap:12px;text-decoration:none;color:inherit}
.article-brand img{width:48px;height:48px;object-fit:contain;border-radius:10px}
.article-meta{display:flex;gap:18px;flex-wrap:wrap;color:#65738a}
@media(max-width:600px){.article-page{margin:25px auto}.article-body{font-size:16px}}
</style>
</head>
<body>
<header class="topbar">
<a class="brand article-brand" href="/">
<img src="/assets/naicts-logo.jpg" alt="NAICTS">
<span><b>NAICTS INFOHUB</b><small>Information • Announcements • Updates</small></span>
</a>
<nav id="nav">
<a href="/">Home</a>
<a href="/updates.html">Updates</a>
<a href="/announcements.html">Announcements</a>
<a href="/pro.html">PRO Desk</a>
<a href="/events.html">Events</a>
<a href="/about.html">About</a>
</nav>
</header>
<main class="article-page">
<a class="back" href="/updates.html">← Back to publications</a>
<span class="eyebrow">${escapeHtml(category)}</span>
<h1>${escapeHtml(title)}</h1>
<div class="article-meta">
<span>${escapeHtml(author)}</span>
<span>${escapeHtml(displayDate)}</span>
</div>
<img class="article-cover" src="${escapeHtml(image)}" alt="${escapeHtml(title)}">
<article class="article-body">${articleBody}</article>
<a class="btn article-share" target="_blank" rel="noopener noreferrer"
href="https://wa.me/?text=${encodeURIComponent(title + ' — ' + canonical)}">Share on WhatsApp</a>
</main>
<script>
document.addEventListener('DOMContentLoaded', () => {
  fetch('/api/public/posts/' + encodeURIComponent(${JSON.stringify(post.slug)}), {headers:{Accept:'application/json'}}).catch(() => {});
});
</script>
</body>
</html>`);
  } catch (error) {
    console.error('Unable to render article:', error.message);
    res.status(500).send('Unable to load this article right now.');
  }
});


app.get('/events/:slug', async (req, res) => {
  try {
    const result = await query(
      'SELECT * FROM events WHERE slug=$1',
      [req.params.slug]
    );

    if (!result.rowCount) {
      return res.status(404).send(
        '<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Event not found | NAICTS INFOHUB</title></head><body><h1>Event not found</h1><p>This event may have been removed.</p><a href="/events.html">Return to Events</a></body></html>'
      );
    }

    const event = result.rows[0];
    const siteUrl = 'https://www.naictsinfohub.com.ng';
    const canonical = siteUrl + '/events/' + encodeURIComponent(event.slug);

    const escapeHtml = value => String(value ?? '').replace(/[&<>'"]/g, char => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      "'": '&#39;',
      '"': '&quot;'
    }[char]));

    const title = String(event.title || 'NAICTS Event');
    const description = String(event.description || 'Official NAICTS event information and announcements.')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);

    let image = '';
    try {
      const candidate = new URL(event.image || '');
      if (candidate.protocol === 'https:') image = candidate.href;
    } catch {}

    let displayDate = 'UPCOMING';
    if (event.date) {
      const parts = String(event.date).slice(0, 10).split('-').map(Number);
      const date = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
      if (parts.length === 3 && isValidDateOnly(String(event.date).slice(0, 10))) {
        displayDate = date.toLocaleDateString('en-NG', {
          day: 'numeric',
          month: 'long',
          year: 'numeric',
          timeZone: 'UTC'
        });
      }
    }

    const eventDescription = escapeHtml(event.description || 'More information about this event will be announced soon.')
      .replace(/\r\n|\r|\n/g, '<br>');

    res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#001f54">
<title>${escapeHtml(title)} | NAICTS INFOHUB</title>
<meta name="description" content="${escapeHtml(description)}">
<link rel="canonical" href="${escapeHtml(canonical)}">
<meta property="og:type" content="event">
<meta property="og:site_name" content="NAICTS INFOHUB">
<meta property="og:title" content="${escapeHtml(title)}">
<meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(canonical)}">
${image ? `<meta property="og:image" content="${escapeHtml(image)}">` : ''}
<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">
<meta name="twitter:title" content="${escapeHtml(title)}">
<meta name="twitter:description" content="${escapeHtml(description)}">
<link rel="stylesheet" href="/css/style.css">
<style>
.event-detail-page{max-width:900px;margin:42px auto;padding:0 22px 65px}
.event-detail-back{display:inline-block;margin-bottom:24px;color:#0756ad;text-decoration:none;font-weight:700}
.event-detail-status{display:inline-block;margin-bottom:12px;padding:7px 12px;border-radius:6px;background:#edf3fa;color:#0756ad;font-size:12px;font-weight:850;letter-spacing:.06em}
.event-detail-page h1{margin:8px 0 22px;color:#001f54;font-size:clamp(32px,6vw,54px);line-height:1.13;letter-spacing:-.04em}
.event-detail-meta{display:flex;flex-wrap:wrap;gap:12px 25px;margin-bottom:25px;padding:18px 0;border-top:1px solid #e6ebf2;border-bottom:1px solid #e6ebf2}
.event-detail-meta div{display:flex;flex-direction:column;gap:5px;color:#35445b;font-size:14px}
.event-detail-meta strong{color:#65748b;font-size:10px;letter-spacing:.08em;text-transform:uppercase}
.event-detail-cover{display:block;width:100%;max-height:490px;object-fit:cover;border-radius:16px;margin:24px 0}
.event-detail-description{color:#35445b;font-size:17px;line-height:1.9;overflow-wrap:anywhere}
.event-detail-share{display:inline-flex;margin-top:28px}
@media(max-width:600px){.event-detail-page{margin:25px auto;padding-left:18px;padding-right:18px}.event-detail-description{font-size:16px}}
</style>
</head>
<body>
<header class="topbar">
<a class="brand article-brand" href="/">
<img src="/assets/naicts-logo.jpg" alt="NAICTS">
<span><b>NAICTS INFOHUB</b><small>Information • Announcements • Updates</small></span>
</a>
<nav id="nav">
<a href="/">Home</a>
<a href="/updates.html">Updates</a>
<a href="/announcements.html">Announcements</a>
<a href="/pro.html">PRO Desk</a>
<a href="/events.html">Events</a>
<a href="/about.html">About</a>
</nav>
</header>
<main class="event-detail-page">
<a class="event-detail-back" href="/events.html">← Back to Events</a>
<div><span class="event-detail-status">${escapeHtml(displayDate)}</span></div>
<h1>${escapeHtml(title)}</h1>
<div class="event-detail-meta">
${event.time ? `<div><strong>Time</strong><span>${escapeHtml(event.time)}</span></div>` : ''}
${event.venue ? `<div><strong>Venue</strong><span>${escapeHtml(event.venue)}</span></div>` : ''}
<div><strong>Date</strong><span>${escapeHtml(displayDate)}</span></div>
</div>
${image ? `<img class="event-detail-cover" src="${escapeHtml(image)}" alt="${escapeHtml(title)}">` : ''}
<section class="event-detail-description">${eventDescription}</section>
<a class="btn event-detail-share" target="_blank" rel="noopener noreferrer"
href="https://wa.me/?text=${encodeURIComponent(title + ' — ' + canonical)}">Share on WhatsApp</a>
</main>
</body>
</html>`);
  } catch (error) {
    console.error('Unable to render event:', error.message);
    res.status(500).send('Unable to load this event right now.');
  }
});

app.get('/api/public/posts', async (req, res) => {
  const q = String(req.query.q || '').trim(); const cat = req.query.category;
  const args = []; const where = [`status = ANY($${args.length + 1})`]; args.push(publicStatuses);
  if (q) { args.push(`%${q}%`); where.push(`(title ILIKE $${args.length} OR excerpt ILIKE $${args.length} OR content ILIKE $${args.length})`); }
  if (cat) { args.push(cat); where.push(`category = $${args.length}`); }
  const r = await query(`SELECT id,title,slug,excerpt,content,category,cover_image,author,featured,views,published_at,created_at FROM posts WHERE ${where.join(' AND ')} ORDER BY featured DESC, published_at DESC NULLS LAST`, args);
  const posts = r.rows.map(post => ({
    ...post,
    content: cleanContent(post.content)
  }));
  res.json(posts);
});
app.get('/api/public/posts/:slug', async (req, res) => {
  const r = await query(
    `SELECT * FROM posts WHERE slug=$1 AND status='published'`,
    [req.params.slug]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'Post not found' });

  await query('UPDATE posts SET views=views+1 WHERE id=$1', [r.rows[0].id]);
  r.rows[0].views++;
  r.rows[0].content = cleanContent(r.rows[0].content);
  res.json(r.rows[0]);
});
app.get('/api/public/events', async (req, res) => { const r = await query('SELECT * FROM events ORDER BY date ASC NULLS LAST, time ASC, created_at DESC'); res.json(r.rows); });
app.get('/api/public/categories', async (req, res) => { const r = await query("SELECT category,COUNT(*)::int AS count FROM posts WHERE status='published' GROUP BY category ORDER BY count DESC"); res.json(r.rows); });

app.get('/api/admin/posts', auth, staff, async (req,res) => { const r=await query('SELECT * FROM posts ORDER BY created_at DESC'); res.json(r.rows); });
app.post('/api/admin/posts', auth, staff, async (req,res) => {
  let { title, excerpt='', content, category='News', author, status='draft', featured=false, cover_image='' } = req.body || {};
  if (!title || !content) return res.status(400).json({ error: 'Title and content are required' });
  if (status === 'published' && !canPublish(req.user.role)) return res.status(403).json({ error: 'Publishing permission required' });
  let slug = slugify(title) || `post-${Date.now()}`;
  const exists = await query('SELECT id FROM posts WHERE slug=$1',[slug]);
  if (exists.rowCount) slug += '-' + Date.now();
  const r = await query(`INSERT INTO posts(title,slug,excerpt,content,category,cover_image,author,status,featured,published_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $8='published' THEN NOW() ELSE NULL END) RETURNING *`, [title,slug,excerpt,cleanContent(content),category,cover_image,author||req.user.name,status,Boolean(featured)]);
  if (status === 'published') {
    schedulePushNotification('posts', {
      title: r.rows[0].title,
      body: notificationExcerpt(r.rows[0].excerpt, r.rows[0].content),
      image: r.rows[0].cover_image,
      url: `/posts/${encodeURIComponent(r.rows[0].slug)}`
    }, 'Post');
  }
  res.status(201).json(r.rows[0]);
});
app.put('/api/admin/posts/:id', auth, staff, async (req,res) => {
  const old = await query('SELECT * FROM posts WHERE id=$1',[req.params.id]); if(!old.rowCount) return res.status(404).json({error:'Post not found'});
  const p=old.rows[0], b=req.body||{};
  let status=b.status||p.status;
  if(status==='published'&&!canPublish(req.user.role)) return res.status(403).json({error:'Publishing permission required'});
  const slug = p.slug || `${slugify(b.title || p.title) || 'post'}-${p.id}`;
  const published=status==='published'?(p.published_at||now()):null;
  const r=await query(`UPDATE posts SET title=$1,slug=$2,excerpt=$3,content=$4,category=$5,cover_image=$6,author=$7,status=$8,featured=$9,published_at=$10,updated_at=NOW() WHERE id=$11 RETURNING *`,[b.title||p.title,slug,b.excerpt??p.excerpt,cleanContent(b.content ?? p.content),b.category||p.category,b.cover_image??p.cover_image,b.author||p.author,status,b.featured === undefined ? Boolean(p.featured) : Boolean(b.featured),published,p.id]);
  if (p.status !== 'published' && status === 'published') {
    schedulePushNotification('posts', {
      title: r.rows[0].title,
      body: notificationExcerpt(r.rows[0].excerpt, r.rows[0].content),
      image: r.rows[0].cover_image,
      url: `/posts/${encodeURIComponent(r.rows[0].slug)}`
    }, 'Post');
  }
  res.json(r.rows[0]);
});
app.delete('/api/admin/posts/:id',auth,staff,requireDeletePermission,async(req,res)=>{const r=await query('DELETE FROM posts WHERE id=$1',[req.params.id]);res.json({ok:r.rowCount>0});});

app.get('/api/admin/events', auth, staff, async (req, res) => {
  const r = await query('SELECT * FROM events ORDER BY date ASC NULLS LAST, created_at DESC');
  res.json(r.rows);
});

app.post('/api/admin/events', auth, staff, async (req, res) => {
  const b = req.body || {};
  if (!b.title || !String(b.title).trim()) {
    return res.status(400).json({ error: 'Event title is required' });
  }

  const title = String(b.title).trim();
  const date = b.date || null;

  if (date !== null && !isValidDateOnly(date)) {
    return res.status(400).json({ error: 'Event date must be a valid YYYY-MM-DD date' });
  }

  let slug = slugify(title) || `event-${Date.now()}`;
  const existing = await query('SELECT id FROM events WHERE slug=$1', [slug]);
  if (existing.rowCount) slug += '-' + Date.now();

  const r = await query(
    'INSERT INTO events(title,slug,description,date,time,venue,image) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
    [title, slug, b.description || '', date, b.time || '', b.venue || '', b.image || '']
  );

  schedulePushNotification('events', {
    title: r.rows[0].title,
    body: r.rows[0].description || 'A new event has been announced on NAICTS InfoHub.',
    image: r.rows[0].image,
    url: `/events/${encodeURIComponent(r.rows[0].slug)}`
  }, 'Event');

  res.status(201).json(r.rows[0]);
});

app.put('/api/admin/events/:id', auth, staff, async (req, res) => {
  const old = await query('SELECT * FROM events WHERE id=$1', [req.params.id]);
  if (!old.rowCount) return res.status(404).json({ error: 'Event not found' });

  const p = old.rows[0];
  const b = req.body || {};
  const title = b.title === undefined ? p.title : String(b.title).trim();

  if (!title) return res.status(400).json({ error: 'Event title is required' });

  const slug = p.slug || `${slugify(title) || 'event'}-${p.id}`;

  const date = b.date === undefined ? p.date : (b.date || null);

  if (date !== null && !isValidDateOnly(String(date).slice(0, 10))) {
    return res.status(400).json({ error: 'Event date must be a valid YYYY-MM-DD date' });
  }

  const r = await query(
    'UPDATE events SET title=$1, slug=$2, description=$3, date=$4, time=$5, venue=$6, image=$7 WHERE id=$8 RETURNING *',
    [
      title,
      slug,
      b.description ?? p.description,
      date,
      b.time ?? p.time,
      b.venue ?? p.venue,
      b.image ?? p.image,
      p.id
    ]
  );

  res.json(r.rows[0]);
});

app.delete('/api/admin/events/:id', auth, staff, requireDeletePermission, async (req, res) => {
  const r = await query('DELETE FROM events WHERE id=$1', [req.params.id]);
  res.json({ ok: r.rowCount > 0 });
});
app.get('/api/public/gallery', async (req,res) => {
  const r = await query(
    'SELECT * FROM gallery ORDER BY created_at DESC'
  );
  res.json(r.rows);
});

app.get('/api/admin/gallery', auth, staff, async (req,res) => {
  const r = await query(
    'SELECT * FROM gallery ORDER BY created_at DESC'
  );
  res.json(r.rows);
});

app.post('/api/admin/gallery', auth, staff, async (req,res) => {
  const b = req.body || {};
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const image = typeof b.image === 'string' ? b.image.trim() : '';
  const description = typeof b.description === 'string' ? b.description : '';
  const category = typeof b.category === 'string' && b.category.trim()
    ? b.category.trim()
    : 'General';

  if (!title || !image) {
    return res.status(400).json({
      error: 'Title and image are required'
    });
  }

  if (!isValidImageUrl(image)) {
    return res.status(400).json({
      error: 'Please provide a valid HTTP or HTTPS image URL.'
    });
  }

  const r = await query(
    `INSERT INTO gallery
      (title, description, image, category)
     VALUES ($1,$2,$3,$4)
     RETURNING *`,
    [title, description, image, category]
  );

  res.status(201).json(r.rows[0]);
});

app.put('/api/admin/gallery/:id', auth, staff, async (req,res) => {
  const b = req.body || {};
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  const description = typeof b.description === 'string' ? b.description : '';
  const category = typeof b.category === 'string' && b.category.trim()
    ? b.category.trim()
    : 'General';
  const image = typeof b.image === 'string' ? b.image.trim() : '';

  if (!title) {
    return res.status(400).json({ error: 'Photo title is required' });
  }

  if (image && !isValidImageUrl(image)) {
    return res.status(400).json({
      error: 'Please provide a valid HTTP or HTTPS image URL.'
    });
  }

  const r = await query(
    `UPDATE gallery
     SET title = $1,
         description = $2,
         category = $3,
         image = COALESCE(NULLIF($4, ''), image)
     WHERE id = $5
     RETURNING *`,
    [title, description, category, image, req.params.id]
  );

  if (!r.rowCount) {
    return res.status(404).json({ error: 'Gallery photo not found' });
  }

  res.json(r.rows[0]);
});

app.delete('/api/admin/gallery/:id', auth, staff, requireDeletePermission, async (req,res) => {
  const r = await query(
    'DELETE FROM gallery WHERE id=$1',
    [req.params.id]
  );

  res.json({
    ok: r.rowCount > 0
  });
});

app.post('/api/admin/upload', auth, staff, (req, res, next) => {
  upload.single('image')(req, res, err => {
    if (!err) return next();

    if (err instanceof multer.MulterError) {
      const messages = {
        LIMIT_FILE_SIZE: 'Image exceeds the 5 MB upload limit.',
        LIMIT_FILE_COUNT: 'Only one image can be uploaded at a time.',
        LIMIT_UNEXPECTED_FILE: 'Unexpected upload field. Please select an image.'
      };

      return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({
        error: messages[err.code] || 'Image upload was rejected.'
      });
    }

    console.error('Image upload middleware failed:', err.message);
    return res.status(400).json({ error: 'Unable to process the uploaded image.' });
  });
}, async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Please select a valid JPG, PNG, WEBP or GIF image.' });
  }

  if (!hasCloudinary) {
    return res.status(503).json({ error: 'Media storage is not configured.' });
  }

  try {
    const { fileTypeFromBuffer } = await import('file-type');
    const detected = await fileTypeFromBuffer(req.file.buffer);
    const allowedTypes = new Set(['jpg', 'png', 'webp', 'gif']);

    if (!detected || !allowedTypes.has(detected.ext)) {
      return res.status(400).json({ error: 'Invalid or unsupported image file.' });
    }

    const result = await new Promise((resolve, reject) => {
      const stream = cloudinary.uploader.upload_stream(
        {
          folder: 'naicts-infohub',
          resource_type: 'image'
        },
        (err, uploaded) => err ? reject(err) : resolve(uploaded)
      );
      stream.end(req.file.buffer);
    });

    return res.json({
      url: result.secure_url,
      public_id: result.public_id
    });
  } catch (err) {
    console.error('Cloudinary image upload failed:', err.message);
    return res.status(502).json({ error: 'Image storage upload failed. Please try again.' });
  }
});
app.get('/api/admin/stats',auth,staff,async(req,res)=>{const [a,b,c,d,e]=await Promise.all([query('SELECT COUNT(*)::int c FROM posts'),query("SELECT COUNT(*)::int c FROM posts WHERE status='published'"),query("SELECT COUNT(*)::int c FROM posts WHERE status<>'published'"),query('SELECT COALESCE(SUM(views),0)::bigint c FROM posts'),query('SELECT COUNT(*)::int c FROM events')]);res.json({posts:a.rows[0].c,published:b.rows[0].c,drafts:c.rows[0].c,views:d.rows[0].c,events:e.rows[0].c});});

app.get('/admin',(req,res)=>res.sendFile(path.join(PUBLIC,'admin.html')));
app.use((req,res,next)=>{ if(req.method==='GET' && !req.path.startsWith('/api/')) return res.sendFile(path.join(PUBLIC,'index.html')); next(); });

app.listen(PORT, '0.0.0.0', () => {
  console.log(`NAICTS INFOHUB running on port ${PORT}`);

  migrate()
    .then(() => {
      console.log('Migration ok');
    })
    .catch(err => {
      console.error('Migration failed:', err.message);
    });
});

// ---------------------------------------------------------------------------
// Admin "Growth" routes (Part 4). Mounted from routes/admin.js, so protect + adminOnly already apply.
//   Settings / channel-connect popup:
//     GET|PUT /api/admin/settings/channel-reminder      GET /api/admin/settings/channel-reminder/stats
//     PATCH   /api/admin/users/:id/channel-reminder     { mute }
//   Channel info sync:
//     POST /api/admin/channels/sync                     POST /api/admin/users/:id/sync-channel
//   Growth:
//     GET /api/admin/funnel?days=      GET /api/admin/segments?days=     GET /api/admin/segments/:key
//     GET /api/admin/campaigns         GET /api/admin/export/users?format=pdf&...
//     GET /api/admin/export/contacts?type=connected|not_connected&days=&notContacted=   (WhatsApp lists)
//     GET /api/admin/export/users?format=xlsx&type=...&columns=numbers|full   (same list as Excel, numbers stored as TEXT;
//                                                    columns=numbers -> only the WhatsApp numbers)
// ---------------------------------------------------------------------------
const express = require('express');
const mongoose = require('mongoose');
const User = require('../models/User');
const Video = require('../models/Video');
const Transaction = require('../models/Transaction');
const AppSetting = require('../models/AppSetting');
const { syncOneChannel } = require('../utils/channelSync');
const {
  DAY_MS, PAY_TYPES, DONE_VIDEO, HAS_MOBILE,
  istDayStart, channelCondition, latestPlans, getSubscribedUserIds, LITE_SELECT, enrichUsers
} = require('../utils/userLite');

const router = express.Router();

const isId = (id) => mongoose.Types.ObjectId.isValid(id);
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fail = (res, err, code = 500) => res.status(code).json({ success: false, message: err.message || String(err) });
const oid = (id) => new mongoose.Types.ObjectId(String(id));

const searchCondition = (search) => {
  const q = String(search || '').trim().slice(0, 100);
  if (!q) return null;
  const rx = new RegExp(escapeRegex(q), 'i');
  return { $or: [{ username: rx }, { email: rx }, { name: rx }, { mobile: rx }, { phone: rx }, { userId: rx }] };
};

// ===========================================================================
// 1) CHANNEL-CONNECT REMINDER POPUP  (settings + stats + per-user mute)
// ===========================================================================
const REMINDER_KEY = 'channelReminder';
const REMINDER_DEFAULT = { enabled: false, days: 7, title: '', message: '', buttonText: '' };

const readReminder = async () => {
  const doc = await AppSetting.findOne({ key: REMINDER_KEY }).lean();
  return { ...REMINDER_DEFAULT, ...(doc ? doc.value : {}), updatedAt: doc ? doc.updatedAt : undefined };
};

router.get('/settings/channel-reminder', async (req, res) => {
  try {
    res.json({ success: true, ...(await readReminder()) });
  } catch (err) {
    fail(res, err);
  }
});

router.put('/settings/channel-reminder', async (req, res) => {
  try {
    const b = req.body || {};
    const days = Number(b.days);
    const title = String(b.title ?? '').trim();
    const message = String(b.message ?? '').trim();
    const buttonText = String(b.buttonText ?? '').trim();
    const enabled = b.enabled === true;

    if (!Number.isInteger(days) || days < 1 || days > 60) return res.status(400).json({ success: false, message: 'Days must be a whole number from 1 to 60' });
    if (title.length > 60) return res.status(400).json({ success: false, message: 'Title can be at most 60 characters' });
    if (message.length > 240) return res.status(400).json({ success: false, message: 'Message can be at most 240 characters' });
    if (buttonText.length > 24) return res.status(400).json({ success: false, message: 'Button text can be at most 24 characters' });
    if (enabled && (!title || !message || !buttonText)) {
      return res.status(400).json({ success: false, message: 'Title, message and button text are needed to switch the popup on' });
    }

    await AppSetting.findOneAndUpdate(
      { key: REMINDER_KEY },
      { $set: { value: { enabled, days, title, message, buttonText } } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    res.json({ success: true, ...(await readReminder()) });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/settings/channel-reminder/stats', async (req, res) => {
  try {
    const { days } = await readReminder();
    const base = { role: 'user' };
    const windowStart = istDayStart(days - 1); // Day 1 = sign-up day
    const notConnected = channelCondition('not_connected');
    const connected = channelCondition('connected');

    const [usersInWindow, notConnectedTotal, connectedTotal, connectedAfterWindowStart] = await Promise.all([
      User.countDocuments({ ...base, ...notConnected, channelReminderMuted: { $ne: true }, createdAt: { $gte: windowStart } }),
      User.countDocuments({ ...base, ...notConnected }),
      User.countDocuments({ ...base, ...connected }),
      User.countDocuments({ ...base, ...connected, 'youtubeChannel.connectedAt': { $gte: windowStart } })
    ]);
    const total = notConnectedTotal + connectedTotal;
    res.json({
      success: true,
      usersInWindow,
      notConnectedTotal,
      connectedTotal,
      connectedPercent: total ? Math.round((connectedTotal / total) * 100) : 0,
      connectedAfterWindowStart
    });
  } catch (err) {
    fail(res, err);
  }
});

router.patch('/users/:id/channel-reminder', async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid user id' });
    if (typeof req.body.mute !== 'boolean') return res.status(400).json({ success: false, message: 'mute must be true or false' });
    const user = await User.findOneAndUpdate({ _id: req.params.id, role: 'user' }, { $set: { channelReminderMuted: req.body.mute } }, { new: true })
      .select('channelReminderMuted').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    res.json({ success: true, user: { _id: user._id, channelReminderMuted: !!user.channelReminderMuted } });
  } catch (err) {
    fail(res, err);
  }
});

// ===========================================================================
// 2) CHANNEL INFO SYNC
// ===========================================================================
let syncRunning = false;

router.post('/channels/sync', async (req, res) => {
  if (syncRunning) return res.status(409).json({ success: false, message: 'A channel sync is already running. Try again in a minute.' });
  syncRunning = true;
  try {
    const started = Date.now();
    const BUDGET_MS = 50 * 1000;   // stay under typical proxy timeouts
    const MAX_USERS = 300;

    // connected channel but handle / logo / name missing
    const missing = [{ 'youtubeChannel.customUrl': { $in: ['', null] } }, { 'youtubeChannel.thumbnail': { $in: ['', null] } }, { 'youtubeChannel.channelTitle': { $in: ['', null] } }];
    const users = await User.find({ role: 'user', 'youtubeChannel.channelId': { $exists: true, $nin: ['', null] }, $or: missing })
      .select('youtubeChannel')
      .limit(MAX_USERS)
      .lean();

    const out = { checked: 0, updated: 0, failed: 0, skipped: 0 };
    let cursor = 0;
    const worker = async () => {
      while (cursor < users.length && Date.now() - started < BUDGET_MS) {
        const u = users[cursor++];
        const r = await syncOneChannel(u);
        out.checked += 1;
        if (r.status === 'updated') out.updated += 1;
        else if (r.status === 'failed') out.failed += 1;
        else if (r.status === 'skipped') out.skipped += 1;
      }
    };
    await Promise.all([worker(), worker(), worker()]);

    const left = users.length - cursor;
    res.json({
      success: true,
      ...out,
      message: `Updated ${out.updated}, failed ${out.failed}, skipped ${out.skipped}${left > 0 ? ` - ${left} more left, tap Sync again` : ''}`
    });
  } catch (err) {
    fail(res, err);
  } finally {
    syncRunning = false;
  }
});

router.post('/users/:id/sync-channel', async (req, res) => {
  try {
    if (!isId(req.params.id)) return res.status(400).json({ success: false, message: 'Invalid user id' });
    const user = await User.findOne({ _id: req.params.id, role: 'user' }).select('youtubeChannel').lean();
    if (!user) return res.status(404).json({ success: false, message: 'User not found' });
    const r = await syncOneChannel(user);
    if (r.status === 'failed' || r.status === 'skipped') return res.status(400).json({ success: false, message: r.message });
    res.json({
      success: true,
      updated: r.status === 'updated',
      youtubeChannel: r.youtubeChannel,
      message: r.status === 'updated' ? 'Channel info updated' : 'Channel info is already up to date'
    });
  } catch (err) {
    fail(res, err);
  }
});

// ===========================================================================
// 3) SEGMENTS  (also used by funnel + PDF export)
// ===========================================================================
const SEGMENTS = {
  no_channel: 'Channel not connected',
  no_upload: 'No upload yet',
  free_finished: 'Free uploads finished',
  plan_expiring: 'Plan ending soon',
  plan_expired: 'Plan expired'
};
const CAMPAIGN_LABELS = { new_user: 'New users', ...SEGMENTS };

const clampDays = (v, fallback = 7) => Math.min(365, Math.max(1, parseInt(v, 10) || fallback));

// -> array of user _ids that belong to the segment
const segmentIds = async (key, days) => {
  const now = Date.now();
  const role = { role: 'user' };

  if (key === 'no_channel') return User.distinct('_id', { ...role, ...channelCondition('not_connected') });

  if (key === 'no_upload') {
    // signed up at least `days` days ago AND no finished upload in the last `days` days (includes "never uploaded")
    const cut = new Date(now - days * DAY_MS);
    const recent = await Video.distinct('user', { status: { $in: DONE_VIDEO }, updatedAt: { $gte: cut } });
    return User.distinct('_id', { ...role, createdAt: { $lte: cut }, _id: { $nin: recent } });
  }

  if (key === 'free_finished') {
    // used free/plan uploads, none left, never bought anything
    const [paid, used] = await Promise.all([
      Transaction.distinct('user', { type: { $in: PAY_TYPES }, status: 'approved' }),
      Video.distinct('user', { $or: [{ usedFreeUpload: true }, { status: { $in: DONE_VIDEO } }] })
    ]);
    return User.distinct('_id', { ...role, freeUploadsRemaining: { $lte: 0 }, _id: { $in: used, $nin: paid } });
  }

  if (key === 'plan_expiring' || key === 'plan_expired') {
    const plans = await latestPlans(null);
    const until = now + days * DAY_MS;
    const ids = [];
    plans.forEach((p, id) => {
      if (key === 'plan_expiring' && p.active && p.expiresAt.getTime() <= until) ids.push(id);
      if (key === 'plan_expired' && !p.active) ids.push(id);
    });
    if (!ids.length) return [];
    // only real, non-admin users
    return User.distinct('_id', { ...role, _id: { $in: ids.map(oid) } });
  }
  return null; // unknown key
};

router.get('/segments', async (req, res) => {
  try {
    const days = clampDays(req.query.days);
    const keys = Object.keys(SEGMENTS);
    const lists = await Promise.all(keys.map((k) => segmentIds(k, days)));
    res.json({ success: true, tiles: keys.map((key, i) => ({ key, label: SEGMENTS[key], count: (lists[i] || []).length })) });
  } catch (err) {
    fail(res, err);
  }
});

router.get('/segments/:key', async (req, res) => {
  try {
    const key = req.params.key;
    if (!SEGMENTS[key]) return res.status(404).json({ success: false, message: 'Unknown segment' });
    const days = clampDays(req.query.days);
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const PAGE = 50;

    const ids = await segmentIds(key, days);
    const and = [{ role: 'user' }, { _id: { $in: ids } }];
    const sc = searchCondition(req.query.search);
    if (sc) and.push(sc);
    const query = { $and: and };

    const [rows, total] = await Promise.all([
      User.find(query).select(LITE_SELECT).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * PAGE).limit(PAGE).lean(),
      User.countDocuments(query)
    ]);
    res.json({ success: true, key, label: SEGMENTS[key], items: await enrichUsers(rows), total, page, pages: Math.max(1, Math.ceil(total / PAGE)) });
  } catch (err) {
    fail(res, err);
  }
});

// ===========================================================================
// 4) FUNNEL  (each step = signups in the range that did that thing)
// ===========================================================================
router.get('/funnel', async (req, res) => {
  try {
    const days = Math.max(0, parseInt(req.query.days, 10) || 0); // 0 = all time
    const cohort = { role: 'user' };
    if (days > 0) cohort.createdAt = { $gte: istDayStart(days - 1) };

    const cohortIds = await User.distinct('_id', cohort);
    const [withMobile, connected, uploaders, buyers] = await Promise.all([
      User.countDocuments({ ...cohort, mobile: HAS_MOBILE }),
      User.countDocuments({ ...cohort, ...channelCondition('connected') }),
      Video.distinct('user', { user: { $in: cohortIds }, status: { $in: DONE_VIDEO } }),
      Transaction.distinct('user', { user: { $in: cohortIds }, type: 'subscription_charge', status: 'approved', cashfreeOrderId: /^TM/ })
    ]);

    res.json({
      success: true,
      days,
      steps: [
        { key: 'signups', label: 'Signed up', count: cohortIds.length },
        { key: 'with_mobile', label: 'Gave WhatsApp number', count: withMobile },
        { key: 'channel_connected', label: 'Connected channel', count: connected },
        { key: 'first_upload', label: 'Made first upload', count: uploaders.length },
        { key: 'subscribed', label: 'Bought ₹10 plan', count: buyers.length }
      ]
    });
  } catch (err) {
    fail(res, err);
  }
});

// ===========================================================================
// 5) CAMPAIGNS  (which WhatsApp message led to a purchase)
// ===========================================================================
router.get('/campaigns', async (req, res) => {
  try {
    const contacted = await User.find({ role: 'user', contacted: true, contactedAt: { $ne: null } })
      .select('contactedAt contactCampaign').lean();

    // last approved payment time per contacted user
    const lastPaid = new Map();
    if (contacted.length) {
      const rows = await Transaction.aggregate([
        { $match: { user: { $in: contacted.map((u) => u._id) }, type: { $in: PAY_TYPES }, status: 'approved' } },
        { $group: { _id: '$user', at: { $max: { $ifNull: ['$reviewedAt', '$createdAt'] } } } }
      ]);
      rows.forEach((r) => lastPaid.set(String(r._id), r.at));
    }

    const groups = new Map();
    contacted.forEach((u) => {
      const key = u.contactCampaign || 'untagged';
      const g = groups.get(key) || { campaign: key, label: CAMPAIGN_LABELS[key] || 'Not tagged', contacted: 0, convertedAfter: 0 };
      g.contacted += 1;
      const paidAt = lastPaid.get(String(u._id));
      if (paidAt && new Date(paidAt) > new Date(u.contactedAt)) g.convertedAfter += 1;
      groups.set(key, g);
    });

    const items = [...groups.values()]
      .map((g) => ({ ...g, conversionPercent: g.contacted ? Math.round((g.convertedAfter / g.contacted) * 1000) / 10 : 0 }))
      .sort((a, b) => b.contacted - a.contacted);
    res.json({ success: true, items });
  } catch (err) {
    fail(res, err);
  }
});

// ===========================================================================
// 6) PDF EXPORT  GET /api/admin/export/users?format=pdf&channel=&filter=&days=&segment=&search=
//    One card per user with ALL details. Streamed, so big lists do not fill memory.
//    Hindi / emoji names need a Unicode font: set env PDF_FONT_PATH (+ optional PDF_FONT_BOLD_PATH) to a .ttf.
//    Without it, characters the built-in font cannot draw are printed as "?".
// ===========================================================================
const istDate = (d) => (d ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(d)) : '');
const yn = (v) => (v ? 'Yes' : 'No');
const fullNumber = (m) => {
  let d = String(m || '').replace(/\D/g, '');
  if (!d) return '';
  if (d.length === 10) d = `91${d}`;
  return d;
};
const handleOf = (u) => {
  const c = u.youtubeChannel;
  if (!c || !c.customUrl) return '';
  return c.customUrl.startsWith('@') ? c.customUrl : `@${c.customUrl}`;
};

const PDF_LIMIT = 20000;

// ---------------------------------------------------------------------------
// WhatsApp contact lists (two separate lists):
//   type=connected      -> channel connected   AND has a WhatsApp number
//   type=not_connected  -> channel NOT connected AND has a WhatsApp number
// Numbers are ALWAYS strings (never numeric), exactly as saved.
// ---------------------------------------------------------------------------
const CONTACT_LIMIT = 50000;

const contactsFilter = (req) => {
  const type = String(req.query.type || '');
  if (!['connected', 'not_connected'].includes(type)) return { error: 'type must be "connected" or "not_connected"' };
  const days = Math.min(365, Math.max(0, parseInt(req.query.days, 10) || 0)); // 0 = all time
  const notContacted = String(req.query.notContacted) === 'true';
  const and = [{ role: 'user' }, { mobile: HAS_MOBILE }, channelCondition(type)];
  if (days > 0) and.push({ createdAt: { $gte: istDayStart(days - 1) } });
  if (notContacted) and.push({ contacted: { $ne: true } });
  return { type, days, notContacted, query: { $and: and } };
};

const loadContacts = async (f) => {
  const rows = await User.find(f.query)
    .select('userId name username email mobile createdAt youtubeChannel.channelId youtubeChannel.channelTitle youtubeChannel.customUrl')
    .sort({ createdAt: -1, _id: -1 })
    .limit(CONTACT_LIMIT)
    .lean();
  return rows
    .map((u) => ({
      userId: u.userId || String(u._id),
      username: u.username || u.name || '',
      email: u.email || '',
      channelName: (u.youtubeChannel && u.youtubeChannel.channelTitle) || '',
      handle: handleOf(u),
      mobile: String(u.mobile === null || u.mobile === undefined ? '' : u.mobile).trim(),
      createdAt: u.createdAt
    }))
    .filter((c) => c.mobile !== '');
};

router.get('/export/contacts', async (req, res) => {
  try {
    const f = contactsFilter(req);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const items = await loadContacts(f);
    res.json({
      success: true,
      type: f.type,
      total: items.length,
      generatedAt: new Date().toISOString(),
      items: items.map(({ createdAt, ...rest }) => rest)
    });
  } catch (err) {
    fail(res, err);
  }
});

// Excel copy of the same list. Every number is written as a TEXT cell (no 9.19E+11).
const sendContactsExcel = async (req, res) => {
  try {
    let ExcelJS;
    try { ExcelJS = require('exceljs'); } catch (_) {
      return res.status(501).json({ success: false, message: 'Excel library missing on the server. Run "npm install" (exceljs) and restart.' });
    }
    const f = contactsFilter(req);
    if (f.error) return res.status(400).json({ success: false, message: f.error });
    const items = await loadContacts(f);

    const wb = new ExcelJS.Workbook();
    const numbersOnly = String(req.query.columns) === 'numbers'; // only the WhatsApp numbers
    const ws = wb.addWorksheet(f.type === 'connected' ? 'Channel connected' : 'Channel not connected', { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = numbersOnly
      ? [
          { header: 'No.', key: 'no', width: 7 },
          { header: 'WhatsApp number', key: 'mobile', width: 20, style: { numFmt: '@' } }
        ]
      : [
          { header: 'No.', key: 'no', width: 7 },
          { header: 'Username', key: 'username', width: 22 },
          { header: 'Channel name', key: 'channelName', width: 26 },
          { header: 'Handle', key: 'handle', width: 20 },
          { header: 'Gmail', key: 'email', width: 30 },
          { header: 'WhatsApp number', key: 'mobile', width: 18, style: { numFmt: '@' } },
          { header: 'Joined date', key: 'joined', width: 13 }
        ];
    ws.getRow(1).font = { bold: true };
    items.forEach((c, i) => {
      const row = ws.addRow(numbersOnly
        ? { no: i + 1, mobile: String(c.mobile) }
        : { no: i + 1, username: c.username, channelName: c.channelName, handle: c.handle, email: c.email, mobile: String(c.mobile), joined: istDate(c.createdAt) });
      const cell = row.getCell('mobile');
      cell.value = String(c.mobile);   // string -> stored as text
      cell.numFmt = '@';               // text format, so Excel never shows scientific notation
    });

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="tubepilot_${f.type}${numbersOnly ? '_numbers' : ''}_${istDate(new Date())}.xlsx"`);
    res.setHeader('X-Total-Rows', String(items.length));
    res.setHeader('Access-Control-Expose-Headers', 'X-Total-Rows, Content-Disposition');
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) fail(res, err);
    else res.end();
  }
};

router.get('/export/users', async (req, res) => {
  try {
    if (req.query.format === 'xlsx') return sendContactsExcel(req, res);
    let PDFDocument;
    try { PDFDocument = require('pdfkit'); } catch (_) {
      return res.status(501).json({ success: false, message: 'PDF library missing on the server. Run "npm install" (pdfkit) and restart.' });
    }
    if (req.query.format && req.query.format !== 'pdf') return res.status(400).json({ success: false, message: 'format must be pdf or xlsx' });

    // ---- same filters as the lists on screen
    const and = [{ role: 'user' }];
    const segment = String(req.query.segment || '');
    let title = 'All users';
    if (segment) {
      if (!SEGMENTS[segment]) return res.status(400).json({ success: false, message: 'Unknown segment' });
      and.push({ _id: { $in: await segmentIds(segment, clampDays(req.query.days)) } });
      title = SEGMENTS[segment];
    } else {
      const days = Math.max(0, parseInt(req.query.days, 10) || 0);
      if (days > 0) and.push({ createdAt: { $gte: istDayStart(days - 1) } });
      const filter = String(req.query.filter || 'all');
      if (filter === 'with_mobile') and.push({ mobile: HAS_MOBILE });
      else if (filter === 'no_mobile') and.push({ $or: [{ mobile: { $exists: false } }, { mobile: null }, { mobile: '' }] });
      else if (filter === 'subscribed') and.push({ _id: { $in: await getSubscribedUserIds() } });
      else if (filter === 'not_subscribed') and.push({ _id: { $nin: await getSubscribedUserIds() } });
      else if (filter === 'not_contacted') and.push({ contacted: { $ne: true } });
    }
    const channel = String(req.query.channel || '');
    const cc = channelCondition(channel);
    if (cc) and.push(cc);
    const sc = searchCondition(req.query.search);
    if (sc) and.push(sc);

    const query = { $and: and };
    const total = await User.countDocuments(query);
    const rows = await User.find(query).select(LITE_SELECT).sort({ createdAt: -1, _id: -1 }).limit(PDF_LIMIT).lean();

    // ---- response headers first (the PDF is streamed)
    const stamp = istDate(new Date());
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="tubepilot_users_${stamp}.pdf"`);
    res.setHeader('X-Total-Rows', String(rows.length));
    res.setHeader('Access-Control-Expose-Headers', 'X-Total-Rows, Content-Disposition');
    if (total > PDF_LIMIT) res.setHeader('X-Truncated', 'true');

    // ---- document
    const doc = new PDFDocument({ size: 'A4', layout: 'landscape', margin: 28, info: { Title: `TubePilot users - ${title}` } });
    doc.pipe(res);

    let regular = 'Helvetica';
    let bold = 'Helvetica-Bold';
    let unicodeFont = false;
    try {
      const fs = require('fs');
      if (process.env.PDF_FONT_PATH && fs.existsSync(process.env.PDF_FONT_PATH)) {
        doc.registerFont('TP-Regular', process.env.PDF_FONT_PATH);
        regular = 'TP-Regular';
        bold = 'TP-Regular';
        unicodeFont = true;
        if (process.env.PDF_FONT_BOLD_PATH && fs.existsSync(process.env.PDF_FONT_BOLD_PATH)) {
          doc.registerFont('TP-Bold', process.env.PDF_FONT_BOLD_PATH);
          bold = 'TP-Bold';
        }
      }
    } catch (e) { console.error('[pdf] font load failed:', e.message); }

    // built-in fonts only draw Latin-1: anything else would print garbage
    const safe = (v) => {
      const t = String(v === null || v === undefined ? '' : v);
      return unicodeFont ? t : t.replace(/[^\x20-\x7E\u00A1-\u00FF]/g, '?');
    };
    const dash = (v) => (v === null || v === undefined || v === '' ? '-' : safe(v));
    // PDFKit does not cut long single-line text, so trim it ourselves to fit the column
    const fit = (text, width, font, size) => {
      doc.font(font).fontSize(size);
      let t = String(text);
      if (doc.widthOfString(t) <= width) return t;
      while (t.length > 1 && doc.widthOfString(`${t}...`) > width) t = t.slice(0, -1);
      return `${t}...`;
    };

    const M = 28;
    const PAGE_W = doc.page.width;
    const PAGE_H = doc.page.height;
    const CONTENT_W = PAGE_W - M * 2;
    const COL_W = CONTENT_W / 4;
    const TOP = 62;
    const BLOCK_H = 84;
    const INK = '#111111';
    const MUTED = '#666666';
    const RULE = '#cccccc';
    const filters = [
      segment ? `Segment: ${title}` : null,
      channel ? `Channel: ${channel.replace('_', ' ')}` : null,
      req.query.filter && req.query.filter !== 'all' ? `Filter: ${String(req.query.filter).replace('_', ' ')}` : null,
      Number(req.query.days) > 0 ? `Last ${Number(req.query.days)} day(s)` : null,
      req.query.search ? `Search: ${String(req.query.search).slice(0, 40)}` : null
    ].filter(Boolean).join('  |  ');

    let pageNo = 0;
    const drawHeader = () => {
      pageNo += 1;
      doc.font(bold).fontSize(14).fillColor(INK).text('TubePilot - Users', M, 24, { lineBreak: false });
      doc.font(regular).fontSize(8).fillColor(MUTED)
        .text(fit(`${safe(title)}  |  ${rows.length} user${rows.length === 1 ? '' : 's'}${total > PDF_LIMIT ? ` (first ${PDF_LIMIT} of ${total})` : ''}  |  ${stamp} (IST)${filters && !segment ? `  |  ${safe(filters)}` : ''}`, CONTENT_W - 70, regular, 8), M, 42, { width: CONTENT_W - 60, lineBreak: false });
      doc.text(`Page ${pageNo}`, PAGE_W - M - 60, 24, { width: 60, align: 'right', lineBreak: false });
      doc.moveTo(M, 56).lineTo(PAGE_W - M, 56).lineWidth(0.8).strokeColor(INK).stroke();
    };
    drawHeader();
    doc.on('pageAdded', drawHeader);

    const cell = (label, value, col, y, { bolder = false, size = 8.5, link = null } = {}) => {
      const x = M + col * COL_W;
      doc.font(regular).fontSize(6.5).fillColor(MUTED).text(label.toUpperCase(), x, y, { width: COL_W - 8, lineBreak: false });
      doc.font(bolder ? bold : regular).fontSize(size).fillColor(link ? '#1a56db' : INK)
        .text(fit(dash(value), COL_W - 10, bolder ? bold : regular, size), x, y + 8, { width: COL_W - 8, lineBreak: false, ...(link ? { link, underline: false } : {}) });
    };

    let y = TOP;
    let n = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const lite = await enrichUsers(rows.slice(i, i + 500));
      for (const u of lite) {
        n += 1;
        if (y + BLOCK_H > PAGE_H - M - 12) { doc.addPage(); y = TOP; }
        const c = u.youtubeChannel || {};

        // title line: username | gmail | joined
        doc.font(bold).fontSize(10).fillColor(INK)
          .text(fit(`${n}.  ${safe(u.username || u.name || '-')}`, COL_W * 1.5 - 10, bold, 10), M, y, { width: COL_W * 1.5, lineBreak: false });
        doc.font(regular).fontSize(9).fillColor(INK)
          .text(fit(safe(u.email || '-'), COL_W * 1.5 - 10, regular, 9), M + COL_W * 1.5, y + 1, { width: COL_W * 1.5, lineBreak: false });
        doc.font(regular).fontSize(8).fillColor(MUTED)
          .text(`Joined ${istDate(u.createdAt) || '-'}`, PAGE_W - M - 110, y + 1, { width: 110, align: 'right', lineBreak: false });

        const r1 = y + 16;
        const r2 = y + 37;
        const r3 = y + 58;
        const linkUrl = c.channelId ? `https://www.youtube.com/channel/${c.channelId}` : '';
        const campaign = CAMPAIGN_LABELS[u.campaign] || u.campaign || '';

        // row 1: contact + channel
        cell('WhatsApp number', u.mobile ? `${fullNumber(u.mobile)}${u.mobileIsWhatsapp ? '  (WhatsApp)' : ''}` : '', 0, r1, { bolder: true });
        cell('Channel name', c.channelTitle, 1, r1);
        cell('Channel handle', handleOf(u) || (u.channelConnected ? '' : 'Channel not connected'), 2, r1);
        cell('Channel link', linkUrl ? linkUrl.replace('https://www.', '') : '', 3, r1, { size: 6.8, link: linkUrl || null });
        // row 2: plan + balance
        cell('Channel connected', yn(u.channelConnected), 0, r2);
        cell('Subscribed', u.isSubscribed ? `Yes - plan ends ${istDate(u.planExpiresAt) || '-'}` : (u.planExpiresAt ? `No - plan ended ${istDate(u.planExpiresAt)}` : 'No'), 1, r2);
        cell('Diamonds', u.diamondBalance, 2, r2);
        cell('Free uploads left', u.freeUploadsRemaining, 3, r2);
        // row 3: activity + admin
        cell('Uploads done', `${u.uploadsDone}${u.lastUploadAt ? `  (last ${istDate(u.lastUploadAt)})` : ''}`, 0, r3);
        cell('Contacted', u.contacted ? `Yes${u.contactedAt ? ` - ${istDate(u.contactedAt)}` : ''}${campaign ? ` (${campaign})` : ''}` : 'No', 1, r3);
        cell('Active', yn(u.isActive), 2, r3);
        cell('User ID', u.userId || String(u._id), 3, r3);

        const lineY = y + BLOCK_H - 6;
        doc.moveTo(M, lineY).lineTo(PAGE_W - M, lineY).lineWidth(0.4).strokeColor(RULE).stroke();
        y += BLOCK_H;
      }
    }

    if (rows.length === 0) {
      doc.font(regular).fontSize(11).fillColor(MUTED).text('No users match these filters.', M, TOP + 10);
    }
    doc.end();
  } catch (err) {
    if (!res.headersSent) fail(res, err);
    else res.end();
  }
});

module.exports = router;
